// Documents written from a video: checking what the language model answered
// against what was said, and writing the result as Markdown.
//
// The model's answer is JSON of a fixed shape per kind (ai/documents.mjs). It
// is never trusted as it comes:
// - a time must be the start of a caption line, or the step is dropped;
// - a sentence that states a number nobody said is dropped;
// - a person is named for a task only when that name is in the transcript;
// - "not mentioned" and the like count as empty.
// Everything here is plain calculation, so it can be tested without a model.

import { clock } from './edits.mjs';

export const KINDS = ['guide', 'bug', 'notes', 'message'];

// Numbers as they are spoken. Counting words add up ("twenty five", "fifty thousand"), also when the last one says a
// place in a row ("twenty first", "fifteenth"); the loose ones stand alone.
const COUNT_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30,
  forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const ODD_PLACES = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
for (const [word, value] of Object.entries(COUNT_WORDS)) {
  if (value) COUNT_WORDS[ODD_PLACES[word] || (word.endsWith('y') ? `${word.slice(0, -1)}ieth` : `${word}th`)] = value;
}
const SCALE_WORDS = { thousand: 1000, million: 1_000_000, billion: 1_000_000_000 };
const LOOSE_NUMBERS = { a: 1, an: 1, once: 1, twice: 2, single: 1, both: 2, couple: 2 };
const NOTHING = /^(n\/?a|none|nothing|unknown|unspecified|not (mentioned|specified|stated|said|given|provided|named|applicable|shown|clear)|no \w+( \w+)? (is |are |was |were )?(mentioned|specified|stated|given|named|provided))\b[^.]*\.?$/i;
const NOBODY = /^(i|me|myself|we|us|you|they|them|someone|somebody|anyone|everyone|everybody|team|the team|teammates?|viewers?|the viewer|users?|the user|speaker|the speaker|presenter|the presenter|customers?|all)$/i;

// ------------------------------------------------------------------ check ---

const SENTENCES = /(?<=[.!?])\s+/;

/**
 * A small model can get stuck saying one sentence over and over until it runs
 * out of room. Each sentence is kept once; when there were repeats, the piece
 * that was cut off at the end goes too.
 */
function unrepeated(text) {
  const seen = new Set();
  const kept = text.split(SENTENCES).filter((sentence) => {
    const key = sentence.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const repeated = kept.length < text.split(SENTENCES).length;
  if (repeated && kept.length > 1 && !/[.!?]["')\]]?$/.test(kept.at(-1))) kept.pop();
  return kept.join(' ');
}

// A line copied from speech can open with the speaker's "Um," or "Ah,": the line then starts at the word after it.
const HESITATION = /^(?:u+h+m*|u+m+|e+r+m*|a+h+|h+m+)[,.…]*\s+(\S)/i;

/** One line of plain text: no markup characters, no line breaks, no quotes around it, no "um" in front, nothing said twice. */
function plain(value, max) {
  const text = String(typeof value === 'string' ? value : '')
    .replace(/[*`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(HESITATION, (found, first) => first.toUpperCase());
  return NOTHING.test(text) ? '' : unrepeated(text).slice(0, max);
}

/** The numbers in a text, written the same way whatever their punctuation: "50,000" and "50000" are one number. */
function numbersIn(text) {
  const found = String(text).match(/\d[\d.,]*\d|\d/g) || [];
  return found.map((number) => number.replace(/,(?=\d{3}\b)/g, ''));
}

/** The numbers that are said in words, as digits: each counting word on its own, and each run of them added up. */
function spokenNumbers(tokens) {
  const found = new Set();
  let total = 0; // what the run is worth so far, up to its last "thousand" or "million"
  let current = 0; // the part after that
  let running = false;
  const end = () => {
    if (running) found.add(String(total + current));
    total = 0;
    current = 0;
    running = false;
  };
  for (const token of tokens) {
    if (token in COUNT_WORDS) {
      found.add(String(COUNT_WORDS[token]));
      current += COUNT_WORDS[token];
      running = true;
    } else if (token === 'hundred') {
      current = (current || 1) * 100;
      running = true;
    } else if (token in SCALE_WORDS) {
      total += (current || 1) * SCALE_WORDS[token];
      current = 0;
      running = true;
    } else if (token !== 'and' || !running) {
      end();
      if (token in LOOSE_NUMBERS) found.add(String(LOOSE_NUMBERS[token]));
    }
  }
  end();
  return found;
}

/**
 * What a transcript says, for checking a document against it:
 * { numbers: Set, words: Set } of everything said, lower-cased.
 */
function saidIn(text) {
  const tokens = String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return { numbers: new Set([...numbersIn(text), ...spokenNumbers(tokens)]), words: new Set(tokens) };
}

/** The text without the sentences that state a number nobody said. */
function grounded(text, said) {
  if (!text) return '';
  const sentences = text.split(SENTENCES);
  return sentences.filter((sentence) => numbersIn(sentence).every((number) => said.numbers.has(number))).join(' ');
}

/** A person's name, only when every part of it is said in the recording and it is a name at all. */
function namedPerson(value, said) {
  const name = plain(value, 60);
  if (!name || NOBODY.test(name)) return '';
  const parts = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return parts.length && parts.every((part) => said.words.has(part)) ? name : '';
}

const lines = (value, max, said) => [...new Set((Array.isArray(value) ? value : []).map((item) => grounded(plain(item, max), said)).filter(Boolean))];

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A few sentences without a last one that breaks off: the model's answer stops
 * where its field is full, which can be in the middle of a sentence.
 */
function finished(text) {
  const sentences = text.split(SENTENCES);
  return sentences.length > 1 && !/[.!?…]["')\]]?$/.test(sentences.at(-1)) ? sentences.slice(0, -1).join(' ') : text;
}

/** A piece of text as a sentence: it opens with a capital and ends with a full stop, unless it already ends some other way. */
const sentence = (text) => (text && !/[.!?…]["')\]]?$/.test(text) ? `${capital(text)}.` : capital(text));

/**
 * Steps that point at real caption lines, without repeats. `cues` are the
 * lines the model was shown. An entry the model marked as a note keeps that
 * mark (`note: true`): it is something to know, not something to do. What it
 * marked "skip" (a greeting, a goodbye) is left out.
 */
function steps(value, cues, said) {
  const starts = new Map();
  for (const cue of cues) if (!starts.has(clock(cue.start))) starts.set(clock(cue.start), cue.start);
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    const action = capital(grounded(plain(item?.action, 200), said).replace(/[.。]+$/, ''));
    const stamp = String(item?.time || '').replace(/[[\]]/g, '');
    const at = starts.get(stamp) ?? null;
    const detail = sentence(grounded(plain(item?.detail, 400), said));
    if (at === null || item?.kind === 'skip' || (!action && !detail)) continue;
    if (action && out.some((step) => step.action.toLowerCase() === action.toLowerCase())) continue;
    // Without a few words to head it, an entry is only something to know.
    out.push({ at, action, detail, note: item?.kind === 'note' || !action });
  }
  return out;
}

/**
 * The model's answer for one kind of document, checked.
 * cues: the caption lines the model was given, { start, text }.
 */
export function tidy(kind, data, cues) {
  const said = saidIn(cues.map((cue) => cue.text).join(' '));
  const line = (value, max) => grounded(plain(value, max), said);
  const title = line(data?.title, 140).replace(/[.。]+$/, '');
  if (kind === 'guide') {
    const made = steps(data?.steps, cues, said);
    // What is good to know is told as a sentence: the note's own, or its few words when it has none.
    const notes = made.filter((step) => step.note).map((step) => ({ at: step.at, text: step.detail || sentence(step.action) }));
    return { title, intro: finished(line(data?.intro, 400)), steps: made.filter((step) => !step.note), notes };
  }
  if (kind === 'bug') {
    // Asked first whether the recording has a problem at all, the model can say no instead of making one up.
    if (data?.found === 'no') return { title: '', summary: '', steps: [], expected: '', actual: '', environment: '', notes: [] };
    return {
      title,
      summary: finished(line(data?.summary, 600)),
      steps: steps(data?.steps, cues, said),
      expected: line(data?.expected, 300),
      actual: line(data?.actual, 300),
      environment: line(data?.environment, 240),
      notes: lines(data?.notes, 300, said),
    };
  }
  if (kind === 'notes') {
    const actions = [];
    for (const item of Array.isArray(data?.actionItems) ? data.actionItems : []) {
      const task = capital(line(item?.task, 260).replace(/[.。]+$/, ''));
      // A step of an explanation is not something left to do.
      if (!task || item?.kind === 'how-to' || actions.some((action) => action.task.toLowerCase() === task.toLowerCase())) continue;
      actions.push({ task, owner: namedPerson(item?.owner, said), due: line(item?.due, 60) });
    }
    return { title, overview: finished(line(data?.overview, 500)), keyPoints: lines(data?.keyPoints, 300, said), decisions: lines(data?.decisions, 300, said), actionItems: actions };
  }
  return { message: finished(line(data?.message, 900)) };
}

// --------------------------------------------------------------- Markdown ---

/** Text that Markdown would read as markup is written so that it shows as typed. */
const escape = (text) => text.replace(/([\\*_`[\]<>#])/g, '\\$1');

const heading = (text) => `## ${text}`;
const bullets = (items) => items.map((item) => `- ${escape(item)}`).join('\n');
const numbered = (items) => items.map((item, index) => `${index + 1}. ${item}`).join('\n');
const NOT_SAID = 'Not stated in the video.';

function guideText(doc, title) {
  if (!doc.steps.length && !doc.notes.length) return '';
  const list = doc.steps.map((step) => `**${escape(step.action)}** (${clock(step.at)})${step.detail ? `\n   ${escape(step.detail)}` : ''}`);
  return [
    `# ${escape(doc.title || title)}`,
    doc.intro && escape(doc.intro),
    list.length && heading('Steps'),
    list.length && numbered(list),
    doc.notes.length && heading('Good to know'),
    doc.notes.length && doc.notes.map((note) => `- ${escape(note.text)} (${clock(note.at)})`).join('\n'),
  ];
}

function bugText(doc, title) {
  if (!doc.summary && !doc.actual) return '';
  return [
    `# Bug: ${escape(doc.title || title)}`,
    doc.summary && escape(doc.summary),
    heading('Steps to reproduce'),
    doc.steps.length ? numbered(doc.steps.map((step) => `${escape(step.action)} (${clock(step.at)})`)) : NOT_SAID,
    heading('Expected'),
    doc.expected ? escape(doc.expected) : NOT_SAID,
    heading('Actual'),
    doc.actual ? escape(doc.actual) : NOT_SAID,
    doc.environment && heading('Environment'),
    doc.environment && escape(doc.environment),
    doc.notes.length && heading('Notes'),
    doc.notes.length && bullets(doc.notes),
  ];
}

function notesText(doc, title) {
  if (!doc.keyPoints.length) return '';
  // The person and the date are added only where the task does not already say them.
  const says = (task, part) => task.toLowerCase().includes(part.toLowerCase());
  const actions = doc.actionItems.map(({ task, owner, due }) => `${task}${owner && !says(task, owner) ? ` — ${owner}` : ''}${due && !says(task, due) ? ` (${due})` : ''}`);
  return [
    `# ${escape(doc.title || title)}`,
    doc.overview && escape(doc.overview),
    heading('Key points'),
    bullets(doc.keyPoints),
    doc.decisions.length && heading('Decisions'),
    doc.decisions.length && bullets(doc.decisions),
    actions.length && heading('Action items'),
    actions.length && bullets(actions),
  ];
}

const messageText = (doc) => (doc.message ? [escape(doc.message)] : '');

const WRITERS = { guide: guideText, bug: bugText, notes: notesText, message: messageText };

/**
 * A checked answer as Markdown, ending with the link to the video. Empty when
 * the answer holds too little to be a document of that kind.
 * about: { title, link } of the video.
 */
export function toMarkdown(kind, doc, { title, link }) {
  const blocks = WRITERS[kind](doc, title);
  if (!blocks) return '';
  return `${[...blocks.filter(Boolean), `Watch the video: ${link}`].join('\n\n')}\n`;
}
