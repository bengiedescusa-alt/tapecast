// The processing pipeline. One video is worked on at a time:
//   MP4 + thumbnail  ->  transcript  ->  title, summary and chapters
// and, on request, re-rendering a video with cuts applied. A video made by
// joining clips starts with that joining instead of a conversion. Other
// modules add kinds of work to the same queue with addJob (documents.mjs).

import crypto from 'node:crypto';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AI_ENABLED, LLM_MODEL, MODELS_DIR, VIDEOS_DIR, WHISPER_LANGUAGE, WHISPER_MODEL } from './config.mjs';
import { all, getVideo, setStep, updateVideo } from './db.mjs';
import { buildCues, computeCuts, findFillers, keptRanges } from './edits.mjs';
import { applyFixes, carryFixes } from './fixes.mjs';
import * as media from './media.mjs';
import { languageName } from '../web/languages.js';

const WORKER = fileURLToPath(new URL('../ai/worker.mjs', import.meta.url));
const WORKER_SILENCE_MS = 30 * 60 * 1000;
const WINDOW_S = 240;
/** An edit must leave at least this much of the video. */
export const MIN_LEFT_S = 1;
/** Longer videos are not converted (an uploaded one is refused). Combining has the same limit. */
export const MAX_VIDEO_SECONDS = 4 * 60 * 60;

// ------------------------------------------------------------------ files ---

export const videoDir = (id) => path.join(VIDEOS_DIR, id);
export const files = (id) => {
  const dir = videoDir(id);
  return {
    dir,
    source: path.join(dir, 'source.webm'),
    joined: path.join(dir, 'source.mp4'),
    // A file someone uploaded: while it arrives, then as the container it turned out to be (uploads.mjs).
    part: path.join(dir, 'upload.part'),
    mov: path.join(dir, 'upload.mov'),
    mkv: path.join(dir, 'upload.mkv'),
    mp4: path.join(dir, 'video.mp4'),
    edit: path.join(dir, 'edit.mp4'),
    thumb: path.join(dir, 'thumb.jpg'),
    poster: path.join(dir, 'poster.jpg'),
    transcript: path.join(dir, 'transcript.json'),
    fixes: path.join(dir, 'fixes.json'),
    analysis: path.join(dir, 'analysis.json'),
    pcm: path.join(dir, 'speech.pcm'),
    graph: path.join(dir, 'edit-graph.txt'),
  };
};

// A recording's original is the uploaded WebM, and video.mp4 is made from it.
// A video joined from clips has one file for both: it is written as a finished
// MP4, so converting it again would only cost time and quality. A video file
// someone uploaded is kept as it came ('file' while it arrives, then 'mov' or
// 'mkv' for its container) and converted like a recording.
export const isJoined = (video) => video.source_kind === 'mp4';
export const isUpload = (video) => ['file', 'mov', 'mkv'].includes(video.source_kind);

/** Whether the original can be handed over as it is: a recording, or an uploaded file once it has arrived whole and been checked. */
export const hasOriginal = (video) => ['webm', 'mov', 'mkv'].includes(video.source_kind);

/** The file name extensions an uploaded file of each container may have. */
export const UPLOAD_EXTENSIONS = { mov: ['mp4', 'mov', 'm4v'], mkv: ['mkv', 'webm'] };

const SOURCES = { webm: 'source', mp4: 'joined', file: 'part', mov: 'mov', mkv: 'mkv' };

/** The original of a video: what transcripts are made from and what edits are cut from. */
export const sourceFile = (video) => files(video.id)[SOURCES[video.source_kind] || 'source'];

/** The MP4 of the whole video, without cuts. */
export const fullMp4 = (video) => (isJoined(video) ? files(video.id).joined : files(video.id).mp4);

/** The MP4 that plays now: the cut one when the video is edited. */
export const currentMp4 = (video) => (video.edit ? files(video.id).edit : fullMp4(video));

const exists = (file) => fs.access(file).then(() => true, () => false);

/**
 * Where a run writes before its result is put in place. The name is new for
 * every run, so an ffmpeg left running by a crash can never write into the
 * file a later run puts in place.
 */
const tempFor = (target) => `${target}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp.mp4`;

/** Removes what earlier runs on a video left half written. Only one job runs at a time, so none is in use. */
async function clearTemps(id) {
  const dir = videoDir(id);
  const names = await fs.readdir(dir).catch(() => []);
  await Promise.all(names.filter((name) => name.endsWith('.tmp.mp4')).map((name) => fs.rm(path.join(dir, name), { force: true })));
}

/** The file to join a clip from: the MP4 that plays now, or the recording itself where no MP4 was ever made. */
export async function clipFile(video) {
  for (const file of video.edit ? [currentMp4(video)] : [currentMp4(video), sourceFile(video)]) {
    if (await exists(file)) return file;
  }
  return null;
}

async function readJsonFile(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export const readTranscript = (id) => readJsonFile(files(id).transcript, null);
export const readAnalysis = (id) => readJsonFile(files(id).analysis, { silences: [] });
/** The owner's corrections to the transcript's wording (fixes.mjs), as { groups }. */
export const readFixes = (id) => readJsonFile(files(id).fixes, { groups: [] });

/** The words of the whole recording with the owner's corrections in place; each carries its `index` in the transcript. */
export async function readWords(id) {
  const [transcript, fixes] = await Promise.all([readTranscript(id), readFixes(id)]);
  return applyFixes(transcript?.words || [], fixes.groups);
}

// What was written from a video (documents) needs to hear when the video's cut or its transcript changes.
const listeners = [];
export const onContentChange = (listener) => listeners.push(listener);
export function contentChanged(id) {
  for (const listener of listeners) listener(id);
}

// ------------------------------------------------------------- capability ---

const require = createRequire(import.meta.url);
function installed(name) {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
}

export const capabilities = {
  ffmpeg: false,
  ffmpegVersion: '',
  speech: AI_ENABLED && installed('@huggingface/transformers'),
  language: AI_ENABLED && installed('node-llama-cpp'),
};

export async function detectCapabilities() {
  const binary = await media.findFfmpeg();
  capabilities.ffmpeg = !!binary;
  capabilities.ffmpegVersion = binary?.banner || '';
  return capabilities;
}

// ------------------------------------------------------------------ queue ---

const queue = [];
let busy = false;
let current = null; // the job being worked on
let currentWorker = null;
// Set when the server shuts down, so that work it cuts short is not taken for work that failed.
let stopping = false;

// Kinds of work that other modules add: kind -> async (id, detail).
const added = new Map();
export const addJob = (kind, work) => added.set(kind, work);

/** Puts work in the queue. `detail` tells apart several jobs of one kind for one video. */
export function enqueue(id, kind, detail = '') {
  if (queue.some((job) => job.id === id && job.kind === kind && job.detail === detail)) return;
  queue.push({ id, kind, detail });
  void drain();
}

/** True once the server is shutting down: work that is cut short then has not failed. */
export const isStopping = () => stopping;

async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    current = job;
    try {
      if (!getVideo(job.id)) continue;
      if (job.kind === 'process') await processVideo(job.id);
      else if (job.kind === 'ai') await describeVideo(job.id);
      else if (job.kind === 'edit') await renderEdit(job.id);
      else if (job.kind === 'combine') await combineClips(job.id);
      else await added.get(job.kind)?.(job.id, job.detail);
    } catch (error) {
      console.error(`[job ${job.kind} ${job.id}]`, error);
    }
  }
  current = null;
  busy = false;
}

/**
 * Drops all work on a video that is being deleted, and stops what runs for it
 * now, so the queue moves on at once. Call before its row is removed: the
 * stopped job then finds the video gone and ends without a word.
 */
export function cancel(id) {
  for (let index = queue.length - 1; index >= 0; index -= 1) if (queue[index].id === id) queue.splice(index, 1);
  if (current?.id !== id) return;
  media.stopWithin(videoDir(id));
  currentWorker?.kill('SIGKILL');
}

/** Picks up work that was cut short when the server last stopped. */
export function resumeUnfinished() {
  for (const { id, status, steps } of all("SELECT id, status, steps FROM videos WHERE status != 'uploading'")) {
    let parsed = {};
    try {
      parsed = JSON.parse(steps || '{}');
    } catch {
      parsed = {};
    }
    const open = (name) => ['waiting', 'running'].includes(parsed[name]?.state);
    if (open('combine')) enqueue(id, 'combine');
    else if (open('check')) enqueue(id, 'check');
    else if (status === 'processing' || open('video')) enqueue(id, 'process');
    else if (open('transcript') || open('describe')) enqueue(id, 'ai');
    if (open('edit')) enqueue(id, 'edit');
  }
}

export function stop() {
  stopping = true;
  queue.length = 0;
  currentWorker?.kill('SIGKILL');
  media.stopAll();
}

// ---------------------------------------------------------------- workers ---

/** Runs one task in the AI process. onProgress gets { text, fraction } as it goes. */
export function runWorker(job, onProgress) {
  return new Promise((resolve, reject) => {
    const child = fork(WORKER, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    currentWorker = child;
    let settled = false;
    let stderr = '';
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => child.kill('SIGKILL'), WORKER_SILENCE_MS);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (currentWorker === child) currentWorker = null;
      fn(value);
    };
    child.stderr.on('data', (data) => {
      stderr = (stderr + data).slice(-4000);
    });
    child.on('message', (message) => {
      arm();
      if (message.type === 'progress') onProgress?.(message);
      else if (message.type === 'result') finish(resolve, message.result);
      else if (message.type === 'error') finish(reject, new Error(message.message));
    });
    child.on('error', (error) => finish(reject, error));
    child.on('exit', (code, signal) => {
      const detail = stderr.trim().split('\n').slice(-2).join(' ');
      finish(reject, new Error(`The AI process stopped unexpectedly (${signal || code})${detail ? `: ${detail}` : ''}`));
    });
    arm();
    child.send(job);
  });
}

const stepProgress = (id, name) => (message) =>
  setStep(id, name, { state: 'running', text: message.text, fraction: message.fraction ?? null });

// ------------------------------------------------------------ the pipeline ---

async function processVideo(id) {
  const file = files(id);
  let video = getVideo(id);
  const source = sourceFile(video);
  updateVideo(id, { status: 'processing', steps: { video: { state: 'running', text: 'Converting' }, ...aiSteps() } });

  let info = { duration: 0, width: 0, height: 0, hasAudio: false, hasVideo: true };
  const temp = tempFor(file.mp4);
  try {
    await clearTemps(id);
    if (!capabilities.ffmpeg) throw new Error('ffmpeg is not installed, so this video stays in its original format.');
    info = await media.probe(source);
    if (!info.hasVideo) throw new Error('The upload has no picture.');
    // A header can claim any length: the file is read to its end first, and the conversion never runs past that.
    const expected = Math.max(info.duration, await media.measure(source, `${file.thumb}.measure`));
    if (expected > MAX_VIDEO_SECONDS) throw new Error(`Videos over ${MAX_VIDEO_SECONDS / 3600} hours are not converted.`);
    let last = 0;
    await media.toMp4(source, temp, {
      hasAudio: info.hasAudio,
      maxSeconds: expected || MAX_VIDEO_SECONDS,
      onTime: (seconds) => {
        if (!expected || Date.now() - last < 1000) return;
        last = Date.now();
        setStep(id, 'video', { state: 'running', text: 'Converting', fraction: Math.min(0.99, seconds / expected) });
      },
    });
    await fs.rename(temp, file.mp4);
    const made = await media.probe(file.mp4);
    await media.thumbnail(file.mp4, file.thumb, made.duration).catch(() => {});
    video = getVideo(id);
    if (!video) return;
    updateVideo(id, {
      status: 'ready',
      duration_ms: Math.round(made.duration * 1000),
      source_ms: Math.round(made.duration * 1000),
      width: made.width,
      height: made.height,
      has_audio: info.hasAudio,
      version: video.version + 1,
    });
    setStep(id, 'video', { state: 'done' });
  } catch (error) {
    await fs.rm(temp, { force: true });
    // Cut short by the server stopping: the video stays as it was, and the next start converts it again.
    if (stopping || !getVideo(id)) return;
    // A recording still plays in the browser as it was sent. An uploaded file
    // may be in a format browsers cannot play, so without its MP4 it is not made.
    const playsAsSent = !isUpload(video);
    updateVideo(id, { status: playsAsSent ? 'ready' : 'failed', has_audio: info.hasAudio });
    setStep(id, 'video', { state: 'failed', text: error.message });
    if (!capabilities.ffmpeg || !playsAsSent) {
      setStep(id, 'transcript', { state: 'off' });
      setStep(id, 'describe', { state: 'off' });
      return;
    }
  }
  await describeVideo(id);
}

/** The steps a video starts with after its picture is made: the AI ones wait, or are off. */
const aiSteps = () => ({
  transcript: { state: capabilities.speech ? 'waiting' : 'off' },
  describe: { state: capabilities.speech && capabilities.language ? 'waiting' : 'off' },
});

/** The steps of a video that waits to be joined from clips. `ids` are the clips, in order. */
export const combineSteps = (ids) => ({ combine: { state: 'waiting', text: 'Waiting to combine the clips', request: { ids } }, ...aiSteps() });

/** A clip as it is now, ready to be joined: its current cut, length and whether it has sound. */
async function readClip(clipId) {
  const clip = getVideo(clipId);
  if (!clip) throw new Error('One of the clips was deleted first.');
  const file = clip.status === 'ready' ? await clipFile(clip) : null;
  const info = file ? await media.probe(file).catch(() => null) : null;
  // An old recording can lack its length in the file; the length the server noted for it is used then.
  const duration = info?.duration || clip.duration_ms / 1000;
  if (!info?.hasVideo || !duration) throw new Error(`"${clip.title}" cannot be played.`);
  return { file, ...info, duration };
}

/**
 * Makes a new video by joining clips. The list of clips waits in the step
 * until the work is done, so it survives a restart. A failure leaves the video
 * with a message and no files.
 */
async function combineClips(id) {
  const file = files(id);
  const request = getVideo(id)?.steps.combine?.request;
  if (!request) return;
  const step = (value) => setStep(id, 'combine', { ...value, request });
  const temp = tempFor(file.joined);
  try {
    await clearTemps(id);
    step({ state: 'running', text: 'Combining the clips' });
    if (!capabilities.ffmpeg) throw new Error('ffmpeg is not installed.');
    const clips = [];
    for (const clipId of request.ids) clips.push(await readClip(clipId));
    const total = clips.reduce((sum, clip) => sum + clip.duration, 0);
    let last = 0;
    await media.joinToMp4(clips, temp, {
      // The first clip decides the frame; H.264 needs even numbers.
      size: { width: Math.floor(clips[0].width / 2) * 2, height: Math.floor(clips[0].height / 2) * 2 },
      scratchFile: file.graph,
      onTime: (seconds) => {
        if (Date.now() - last < 1000) return;
        last = Date.now();
        step({ state: 'running', text: 'Combining the clips', fraction: Math.min(0.99, seconds / total) });
      },
    });
    const made = await media.probe(temp);
    if (!made.hasVideo || !made.duration) throw new Error('The result came out empty.');
    await fs.rename(temp, file.joined);
    await media.thumbnail(file.joined, file.thumb, made.duration).catch(() => {});
    const video = getVideo(id);
    if (!video) return;
    updateVideo(id, {
      status: 'ready',
      duration_ms: Math.round(made.duration * 1000),
      source_ms: Math.round(made.duration * 1000),
      width: made.width,
      height: made.height,
      has_audio: made.hasAudio,
      version: video.version + 1,
    });
    setStep(id, 'combine', { state: 'done' });
  } catch (error) {
    await fs.rm(temp, { force: true });
    // Cut short by the server stopping: the step stays open, so the next start begins the joining again.
    if (stopping || !getVideo(id)) return;
    updateVideo(id, { status: 'failed', steps: { combine: { state: 'failed', text: error.message }, transcript: { state: 'off' }, describe: { state: 'off' } } });
    return;
  }
  await describeVideo(id);
}

/** Splits the recording into stretches of a few minutes, breaking in pauses, and skips silent ones. */
function planWindows(duration, silences) {
  const bounds = [0];
  for (let mark = WINDOW_S; mark < duration - 30; mark += WINDOW_S) {
    let best = mark;
    let distance = 45;
    for (const [start, end] of silences) {
      const middle = (start + end) / 2;
      if (Math.abs(middle - mark) < distance && middle > bounds[bounds.length - 1] + 30) {
        best = middle;
        distance = Math.abs(middle - mark);
      }
    }
    bounds.push(best);
  }
  bounds.push(duration);
  const windows = [];
  for (let index = 0; index < bounds.length - 1; index += 1) {
    const [from, to] = [bounds[index], bounds[index + 1]];
    const quiet = silences.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(end, to) - Math.max(start, from)), 0);
    if (to - from - quiet >= 0.4) windows.push([from, to]);
  }
  return windows;
}

/** Up to `seconds` of speech from the start of the windows, skipping pauses: what the speech model listens to for the language. */
function speechSample(windows, silences, seconds = 30) {
  const sample = [];
  let left = seconds;
  for (const [from, to] of windows) {
    let at = from;
    for (const [start, end] of [...silences.filter(([, end]) => end > from && end <= to), [to, to]]) {
      const stretch = Math.min(start, to) - at;
      if (stretch > 0.2 && left > 0) {
        const take = Math.min(stretch, left);
        sample.push([at, at + take]);
        left -= take;
      }
      at = Math.max(at, end);
    }
  }
  return sample;
}

/** The language to transcribe a video in: the owner's choice, otherwise the server's setting ('auto' to hear it). */
const languageFor = (video) => (video.language_source === 'user' && video.language ? video.language : WHISPER_LANGUAGE);

/** Transcript, then title, summary and chapters. Safe to run again to regenerate them. */
async function describeVideo(id) {
  const file = files(id);
  let video = getVideo(id);
  if (!video) return;
  const duration = (video.source_ms || video.duration_ms) / 1000;
  const skip = (text) => {
    setStep(id, 'transcript', { state: 'skipped', text });
    setStep(id, 'describe', { state: 'skipped' });
  };
  if (!capabilities.speech) return;
  if (!video.has_audio) return skip('This video has no sound.');
  if (!duration) return skip('The length of this recording is unknown.');

  // Transcript
  let words = [];
  try {
    setStep(id, 'transcript', { state: 'running', text: 'Listening for speech' });
    const source = sourceFile(video);
    const silences = await media.detectSilences(source, duration);
    await fs.writeFile(file.analysis, JSON.stringify({ silences }));
    const windows = planWindows(duration, silences);
    if (!windows.length) {
      await fs.rm(file.transcript, { force: true });
      await fs.rm(file.fixes, { force: true });
      updateVideo(id, { transcript_text: '', text_rev: video.text_rev + 1 });
      contentChanged(id);
      return skip('No speech was found.');
    }
    await media.extractSpeechAudio(source, file.pcm);
    const language = languageFor(video);
    const result = await runWorker(
      { task: 'transcribe', pcmFile: file.pcm, windows, sample: speechSample(windows, silences), model: WHISPER_MODEL, language, modelsDir: MODELS_DIR },
      stepProgress(id, 'transcript'),
    );
    video = getVideo(id);
    if (!video) return;
    await fs.writeFile(file.transcript, JSON.stringify(result));
    const chosen = video.language_source === 'user' ? 'user' : language === 'auto' ? 'auto' : 'server';
    video.language = result.language;
    // Corrections made to an earlier transcript are kept where the same words are heard again at the same moments.
    const groups = carryFixes((await readFixes(id)).groups, result.words);
    if (groups.length) await fs.writeFile(file.fixes, JSON.stringify({ groups }));
    else await fs.rm(file.fixes, { force: true });
    words = applyFixes(result.words, groups);
    updateVideo(id, { transcript_text: words.map((word) => word.text).join('').trim(), text_rev: video.text_rev + 1, language: result.language, language_source: chosen });
    contentChanged(id);
    setStep(id, 'transcript', words.length ? { state: 'done' } : { state: 'skipped', text: 'No speech was found.' });
  } catch (error) {
    if (!getVideo(id)) return;
    setStep(id, 'transcript', { state: 'failed', text: error.message });
    setStep(id, 'describe', { state: 'skipped' });
    return;
  } finally {
    await fs.rm(file.pcm, { force: true });
  }

  // Title, summary, chapters
  if (!capabilities.language) return;
  if (words.length < 8) {
    setStep(id, 'describe', { state: 'skipped', text: 'Too little speech to summarize.' });
    return;
  }
  try {
    setStep(id, 'describe', { state: 'running', text: 'Starting' });
    const cues = buildCues(words).map((cue) => ({ start: cue.start, text: cue.text }));
    const result = await runWorker(
      { task: 'describe', cues, duration, language: languageName(video.language), model: LLM_MODEL, modelsDir: MODELS_DIR },
      stepProgress(id, 'describe'),
    );
    video = getVideo(id);
    if (!video) return;
    const patch = { summary: result.summary, chapters: result.chapters };
    // A title the person typed is never replaced.
    if (video.title_source !== 'user' && result.title) Object.assign(patch, { title: result.title, title_source: 'ai' });
    updateVideo(id, patch);
    setStep(id, 'describe', { state: 'done' });
  } catch (error) {
    if (getVideo(id)) setStep(id, 'describe', { state: 'failed', text: error.message });
  }
}

/** What an edit would remove, without rendering anything. */
export async function planEdit(video, edit) {
  const duration = video.source_ms / 1000;
  const [{ silences }, words] = await Promise.all([readAnalysis(video.id), readWords(video.id)]);
  const fillers = findFillers(words);
  return { duration, silences, fillers, cuts: computeCuts(edit, { duration, silences, fillers }) };
}

async function renderEdit(id) {
  const file = files(id);
  const video = getVideo(id);
  // The requested edit waits in the step until it has been rendered.
  const request = video?.steps.edit?.request;
  if (!request) return;
  // The owner may ask for another edit while this one renders. It waits in the
  // step and in the queue, so from then on this one leaves the step alone.
  const superseded = () => JSON.stringify(getVideo(id)?.steps.edit?.request) !== JSON.stringify(request);
  const step = (value) => superseded() || setStep(id, 'edit', { ...value, request });
  const temp = tempFor(file.edit);
  try {
    await clearTemps(id);
    step({ state: 'running', text: 'Applying your edits' });
    const { duration, cuts } = await planEdit(video, request);
    if (!cuts.length) {
      if (!superseded()) await revertEdit(id);
      return;
    }
    const kept = keptRanges(cuts, duration);
    const length = kept.reduce((sum, [start, end]) => sum + (end - start), 0);
    if (length < MIN_LEFT_S) throw new Error('These edits would leave almost nothing of the video.');
    let last = 0;
    await media.toEditedMp4(sourceFile(video), temp, {
      kept,
      hasAudio: !!video.has_audio,
      scratchFile: file.graph,
      onTime: (seconds) => {
        if (Date.now() - last < 1000) return;
        last = Date.now();
        step({ state: 'running', text: 'Applying your edits', fraction: Math.min(0.99, seconds / length) });
      },
    });
    if (superseded()) {
      await fs.rm(temp, { force: true });
      return;
    }
    await fs.rename(temp, file.edit);
    const made = await media.probe(file.edit);
    await media.thumbnail(file.edit, file.thumb, made.duration).catch(() => {});
    const latest = getVideo(id);
    if (!latest) return;
    // The video says what plays now, even when a newer edit is already waiting to replace it.
    updateVideo(id, { edit: { ...request, cuts }, duration_ms: Math.round(made.duration * 1000), version: latest.version + 1 });
    if (!superseded()) setStep(id, 'edit', { state: 'done' });
    contentChanged(id);
  } catch (error) {
    await fs.rm(temp, { force: true });
    // Whatever version was playing before stays in place.
    if (getVideo(id) && !superseded()) setStep(id, 'edit', { state: 'failed', text: error.message });
  }
}

/** Goes back to the full recording. */
export async function revertEdit(id) {
  const file = files(id);
  const video = getVideo(id);
  if (!video) return;
  await fs.rm(file.edit, { force: true });
  if (video.source_ms) await media.thumbnail(fullMp4(video), file.thumb, video.source_ms / 1000).catch(() => {});
  updateVideo(id, { edit: null, duration_ms: video.source_ms || video.duration_ms, version: video.version + 1 });
  setStep(id, 'edit', { state: 'off' });
  contentChanged(id);
}
