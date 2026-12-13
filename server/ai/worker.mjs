// Runs one AI task in its own process, so a slow or crashing model never takes
// the server down and its memory is returned when the task ends.
//
// The parent sends one message { task, ... } and receives
//   { type: 'progress', text, fraction? }   any number of times
//   { type: 'result', result }  or  { type: 'error', message }   once

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { clock, parseClock } from '../lib/edits.mjs';
import * as documents from './documents.mjs';

const progress = (text, fraction) => process.send({ type: 'progress', text, fraction });

function throttle(fn, ms = 700) {
  let last = 0;
  return (...args) => {
    const now = Date.now();
    if (now - last < ms) return;
    last = now;
    fn(...args);
  };
}

// ------------------------------------------------------------- transcribe ---

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 4;

/** Reads stretches of the recording's sound, [[from, to], ...] in seconds, as one run of samples. */
async function readSound(handle, stretches) {
  const parts = [];
  for (const [start, end] of stretches) {
    const samples = Math.max(0, Math.round((end - start) * SAMPLE_RATE));
    const buffer = Buffer.alloc(samples * BYTES_PER_SAMPLE);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, Math.round(start * SAMPLE_RATE) * BYTES_PER_SAMPLE);
    parts.push(new Float32Array(buffer.buffer, buffer.byteOffset, Math.floor(bytesRead / BYTES_PER_SAMPLE)));
  }
  const audio = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    audio.set(part, at);
    at += part.length;
  }
  return audio;
}

// Below this, the language heard is too uncertain to go by (it happens for music or noise), and English is used.
const SURE_ENOUGH = 0.5;

/**
 * Which language is spoken, the way Whisper itself tells: the model reads up
 * to 30 seconds of speech and takes one step of writing, where the first thing
 * it writes is a language. The language it rates likeliest wins.
 * Returns { language, probability }.
 */
async function detectLanguage(recognize, audio, Tensor) {
  const config = recognize.model.generation_config;
  const inputs = await recognize.processor(audio);
  const start = new Tensor('int64', BigInt64Array.of(BigInt(config.decoder_start_token_id)), [1, 1]);
  const { logits } = await recognize.model({ ...inputs, decoder_input_ids: start });
  const vocabulary = logits.dims.at(-1);
  const scores = logits.data.subarray(logits.data.length - vocabulary);
  const languages = Object.entries(config.lang_to_id).map(([token, id]) => [token.slice(2, -2), scores[id]]);
  const top = Math.max(...languages.map(([, score]) => score));
  const total = languages.reduce((sum, [, score]) => sum + Math.exp(score - top), 0);
  const [language] = languages.find(([, score]) => score === top);
  const probability = 1 / total; // the likeliest one's share: exp(top - top) / total
  return { language: probability >= SURE_ENOUGH ? language : 'en', probability: Math.round(probability * 1000) / 1000 };
}

async function transcribe({ pcmFile, windows, sample, model, language, modelsDir }) {
  const { pipeline, env, Tensor } = await import('@huggingface/transformers');
  env.cacheDir = path.join(modelsDir, 'speech');
  env.allowLocalModels = false;

  const reportDownload = throttle((info) => {
    if (info.status === 'progress_total' || info.status === 'progress') {
      if (info.total > 5_000_000) progress(`Downloading the speech model (first time only) ${Math.round(info.progress)}%`);
    }
  });
  progress('Loading the speech model');
  const recognize = await pipeline('automatic-speech-recognition', model, { dtype: 'q8', progress_callback: reportDownload });

  const handle = await fs.open(pcmFile, 'r');
  const words = [];
  let detected = null;
  try {
    if (language === 'auto') {
      progress('Listening for the language');
      detected = await detectLanguage(recognize, await readSound(handle, sample?.length ? sample : [[windows[0][0], windows[0][0] + 30]]), Tensor);
      language = detected.language;
    }
    const total = windows.reduce((sum, [start, end]) => sum + (end - start), 0) || 1;
    let done = 0;
    for (const [start, end] of windows) {
      progress('Transcribing', windows.length > 1 ? done / total : undefined);
      const audio = await readSound(handle, [[start, end]]);
      done += end - start;
      if (audio.length < SAMPLE_RATE / 4) continue;
      const output = await recognize(audio, {
        return_timestamps: 'word',
        chunk_length_s: 30,
        stride_length_s: 5,
        language,
        task: 'transcribe',
      });
      for (const chunk of output.chunks || []) {
        const [from, to] = chunk.timestamp || [];
        if (typeof from !== 'number' || !chunk.text?.trim()) continue;
        const wordStart = start + from;
        // The model sometimes puts a word it imagined in a short stretch past that stretch's end.
        if (wordStart >= end) continue;
        const wordEnd = start + (typeof to === 'number' && to >= from ? to : from + 0.3);
        words.push({ start: round(wordStart), end: round(Math.min(wordEnd, end)), text: chunk.text });
      }
    }
  } finally {
    await handle.close();
  }
  // Keep times in order; the model occasionally steps backwards across its 30 second chunks.
  for (let index = 1; index < words.length; index += 1) {
    if (words[index].start < words[index - 1].start) words[index].start = words[index - 1].start;
    if (words[index].end < words[index].start) words[index].end = words[index].start;
  }
  return { language, ...(detected ? { detected: detected.probability } : {}), words };
}

const round = (value) => Math.round(value * 100) / 100;

// --------------------------------------------------------------- describe ---

const CONTEXT_TOKENS = 8192;
const ANSWER_TOKENS = 900;
const SYSTEM_PROMPT = [
  'You describe screen recordings for the person who made them, using only the transcript you are given.',
  'Rules:',
  '- Use only what is said in the transcript. Never add names, facts, causes or context that are not in it.',
  '- Do not name a speaker unless the transcript states the name.',
  '- Write in the language of the transcript.',
  '- Plain text only: no markdown, no quotation marks around titles, no emoji.',
].join('\n');

/** The system prompt, naming the language to write in when the transcript's language is known. */
const inLanguage = (prompt, language) =>
  language ? prompt.replace('- Write in the language of the transcript.', `- Write every field in ${language}, the language of the transcript, even where these instructions are in English.`) : prompt;

const titleRule = 'title: a specific title of at most 9 words that says what this recording is about. No final period.';
const summaryRule = 'summary: 2 to 4 sentences, present tense, saying what the recording covers and any conclusion or next step it states.';

function chapterTarget(duration) {
  if (duration < 60) return 0;
  return Math.min(10, Math.max(3, Math.round(duration / 75)));
}

function chapterRule(count) {
  return (
    `chapters: the ${count > 2 ? `${Math.max(2, count - 2)} to ${count}` : '2'} main sections in order. For each one, ` +
    '"start" is the time copied from the beginning of the transcript line where the section starts, and "title" is 2 to 6 words. ' +
    'The first chapter starts at 0:00.'
  );
}

/** Chapters may only start at a time that begins one of the given transcript lines. */
const chapterSchema = (maxItems, cues) => ({
  type: 'array',
  minItems: 1,
  maxItems,
  items: {
    type: 'object',
    properties: { start: { enum: [...new Set(cues.map((cue) => clock(cue.start)))] }, title: { type: 'string', maxLength: 80 } },
  },
});

/**
 * Loads the language model, runs `work` with it and lets go of it again.
 * `work` gets { ask(prompt, schema, options), countTokens(text), contextSize }:
 * ask() answers one request with JSON of the given shape, each time from a clean start.
 */
async function withModel({ model, modelsDir, contextTokens = CONTEXT_TOKENS }, systemPrompt, work) {
  const { getLlama, resolveModelFile, LlamaChatSession } = await import('node-llama-cpp');

  const reportDownload = throttle(({ totalSize, downloadedSize }) => {
    if (totalSize) progress(`Downloading the language model (first time only) ${Math.round((downloadedSize / totalSize) * 100)}%`);
  });
  const modelPath = await resolveModelFile(model, { directory: path.join(modelsDir, 'language'), cli: false, onProgress: reportDownload });

  progress('Loading the language model');
  const llama = await getLlama({ logLevel: 'error' });
  // On the processor alone, reading the file into memory uses about 2 GB less than mapping it.
  const loaded = await llama.loadModel({ modelPath, ...(llama.gpu ? {} : { useMmap: false }) });
  const context = await loaded.createContext({ contextSize: { max: Math.min(contextTokens, loaded.trainContextSize) } });
  const sequence = context.getSequence();
  const countTokens = (text) => loaded.tokenize(text).length;

  async function ask(prompt, schema, { maxTokens = ANSWER_TOKENS, onText } = {}) {
    const session = new LlamaChatSession({ contextSequence: sequence, systemPrompt, autoDisposeSequence: false });
    try {
      const grammar = await llama.createGrammarForJsonSchema(schema);
      const answer = await session.prompt(prompt, { grammar, maxTokens, temperature: 0.25, onTextChunk: onText });
      if (process.env.TAPECAST_DEBUG_AI) console.error(`--- prompt (${countTokens(prompt)} tokens) answer:\n${answer}`);
      return grammar.parse(answer);
    } finally {
      session.dispose();
      await sequence.clearHistory();
    }
  }

  const result = await work({ ask, countTokens, contextSize: context.contextSize });
  await context.dispose();
  await loaded.dispose();
  return result;
}

/** Splits a timed transcript into stretches that each fit in one request of `budget` tokens, and hold at most `maxLines` lines. */
function splitTranscript(cues, countTokens, budget, maxLines = Infinity) {
  const parts = [];
  let part = { lines: [], cues: [], tokens: 0, start: 0 };
  for (const cue of cues) {
    const line = `[${clock(cue.start)}] ${cue.text}`;
    const tokens = countTokens(line) + 1;
    if (part.lines.length && (part.tokens + tokens > budget || part.lines.length >= maxLines)) {
      parts.push(part);
      part = { lines: [], cues: [], tokens: 0, start: cue.start };
    }
    part.lines.push(line);
    part.cues.push(cue);
    part.tokens += tokens;
  }
  if (part.lines.length) parts.push(part);
  return parts;
}

const describe = (job) => withModel(job, inLanguage(SYSTEM_PROMPT, job.language), (llm) => describeWith(llm, job));

async function describeWith({ ask, countTokens, contextSize }, { cues, duration }) {
  const parts = splitTranscript(cues, countTokens, contextSize - ANSWER_TOKENS - 700);
  const lines = parts.flatMap((part) => part.lines);

  const wanted = chapterTarget(duration);
  let result;

  if (parts.length <= 1) {
    progress('Writing the title and summary', 0.3);
    const properties = { title: { type: 'string', maxLength: 120 }, summary: { type: 'string', maxLength: 900 } };
    const rules = [titleRule, summaryRule];
    if (wanted) {
      properties.chapters = chapterSchema(wanted, cues);
      rules.push(chapterRule(wanted));
    }
    result = await ask(
      `Transcript of a recording that is ${clock(duration)} long. Each line starts with its time.\n\n` +
        `${lines.join('\n')}\n\nWrite these as JSON:\n- ${rules.join('\n- ')}`,
      { type: 'object', properties },
    );
  } else {
    // Too long for one pass: describe each stretch, then combine.
    const notes = [];
    const chapters = [];
    const perPart = Math.max(1, Math.round(wanted / parts.length));
    for (const [index, current] of parts.entries()) {
      progress(`Reading the transcript, part ${index + 1} of ${parts.length}`, index / (parts.length + 1));
      const answer = await ask(
        `Part ${index + 1} of ${parts.length} of the transcript of one long recording. Each line starts with its time.\n\n` +
          `${current.lines.join('\n')}\n\nWrite these as JSON:\n` +
          '- summary: 2 to 3 sentences saying what this part covers.\n' +
          `- chapters: the ${perPart === 1 ? 'main section' : `${perPart} main sections`} of this part in order. For each one, "start" is the time ` +
          'copied from the beginning of the transcript line where the section starts, and "title" is 2 to 6 words.',
        { type: 'object', properties: { summary: { type: 'string', maxLength: 700 }, chapters: chapterSchema(perPart + 1, current.cues) } },
      );
      notes.push(`Part ${index + 1} (from ${clock(current.start)}): ${answer.summary}`);
      chapters.push(...(answer.chapters || []));
    }
    progress('Writing the title and summary', parts.length / (parts.length + 1));
    const overall = await ask(
      `These notes describe consecutive parts of one recording that is ${clock(duration)} long.\n\n${notes.join('\n')}\n\n` +
        `Write these as JSON:\n- ${titleRule}\n- ${summaryRule}`,
      { type: 'object', properties: { title: { type: 'string', maxLength: 120 }, summary: { type: 'string', maxLength: 900 } } },
    );
    result = { ...overall, chapters };
  }

  return {
    title: cleanLine(result.title).replace(/[.。]+$/, '').slice(0, 120),
    summary: cleanLine(result.summary).slice(0, 1200),
    chapters: cleanChapters(result.chapters, cues, duration),
  };
}

const cleanLine = (text) =>
  String(text || '')
    .replace(/[*_#`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');

/** Keeps chapters that point at real moments, in order, far enough apart, starting at zero. */
function cleanChapters(raw, cues, duration) {
  if (!Array.isArray(raw) || !cues.length) return [];
  const chapters = [];
  for (const item of raw) {
    const title = cleanLine(item?.title).replace(/[.。]+$/, '').slice(0, 60);
    let start = parseClock(String(item?.start || '').replace(/[[\]]/g, ''));
    if (!title || start === null || start > duration - 5) continue;
    // Snap to the caption line that begins nearest to the stated time.
    const nearest = cues.reduce((best, cue) => (Math.abs(cue.start - start) < Math.abs(best.start - start) ? cue : best));
    if (Math.abs(nearest.start - start) <= 12) start = nearest.start;
    chapters.push({ start, title });
  }
  chapters.sort((a, b) => a.start - b.start);
  const spaced = [];
  for (const chapter of chapters) {
    const last = spaced[spaced.length - 1];
    if (last && chapter.start - last.start < 20) continue;
    spaced.push(chapter);
  }
  if (spaced.length < 2) return [];
  // A first chapter that begins just after the opening words covers the opening too.
  if (spaced[0].start <= Math.max(15, duration * 0.05)) spaced[0].start = 0;
  return spaced;
}

// --------------------------------------------------------------- document ---

const DOCUMENT_TOKENS = 2000;
const WRITING = { guide: 'Writing the guide', bug: 'Writing the bug report', notes: 'Writing the notes', message: 'Writing the message' };

/**
 * Writes one kind of document from the timed transcript and returns the model's
 * answer as { data }: plain fields, checked and turned into Markdown by the
 * server. `kind` is one of the keys of documents.KINDS.
 */
const document = (job) => withModel(job, inLanguage(documents.SYSTEM_PROMPT, job.language), (llm) => documentWith(llm, job));

async function documentWith({ ask, countTokens, contextSize }, { kind, cues, duration }) {
  const recipe = documents.KINDS[kind];
  if (!recipe) throw new Error(`Unknown kind of document: ${kind}`);
  const parts = splitTranscript(cues, countTokens, contextSize - DOCUMENT_TOKENS - 800, recipe.linesPerRequest);

  /** One request, reporting how much has been written so far while the answer comes in. */
  const write = (prompt, schema, label, fraction) => {
    let written = '';
    const report = throttle(() => {
      const words = written.split(/\s+/).filter(Boolean).length;
      progress(`${label}: ${words} ${words === 1 ? 'word' : 'words'} so far`, fraction);
    }, 1500);
    progress(label, fraction);
    return ask(prompt, schema, {
      maxTokens: DOCUMENT_TOKENS,
      onText: (chunk) => {
        written += chunk;
        report();
      },
    });
  };

  if (parts.length <= 1) {
    const { ask: request, schema } = recipe.whole(cues);
    const intro = `Transcript of a recording that is ${clock(duration)} long. Each line starts with its time.`;
    return { data: await write(`${intro}\n\n${parts[0].lines.join('\n')}\n\n${request}`, schema, WRITING[kind]) };
  }

  // Too long for one pass: take the lists from each stretch, then write what describes the whole.
  const answers = [];
  for (const [index, part] of parts.entries()) {
    const { ask: request, schema } = recipe.part(part.cues);
    const intro = `Part ${index + 1} of ${parts.length} of the transcript of one long recording. Each line starts with its time.`;
    const label = `Reading the transcript, part ${index + 1} of ${parts.length}`;
    answers.push(await write(`${intro}\n\n${part.lines.join('\n')}\n\n${request}`, schema, label, index / (parts.length + 1)));
  }
  const gathered = recipe.gather(answers);
  const last = recipe.overall(gathered);
  if (!last) return { data: gathered };
  const overall = await write(last.ask, last.schema, WRITING[kind], parts.length / (parts.length + 1));
  return { data: { ...gathered, ...overall } };
}

// ------------------------------------------------------------------- main ---

const tasks = { transcribe, describe, document };

// The server is gone (killed outright, or crashed): nobody is left to take the result.
process.on('disconnect', () => process.exit(1));

process.once('message', async (job) => {
  try {
    const result = await tasks[job.task](job);
    process.send({ type: 'result', result }, () => process.exit(0));
  } catch (error) {
    process.send({ type: 'error', message: error?.message || String(error) }, () => process.exit(1));
  }
});
