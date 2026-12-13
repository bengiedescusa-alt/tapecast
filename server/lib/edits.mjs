// Pure helpers for transcripts and cuts. Times are seconds on the original
// recording unless a name says otherwise.

const SILENCE_MIN_S = 1.2; // only pauses longer than this are shortened
const SILENCE_KEEP_S = 0.3; // breathing room left on each side of a shortened pause
const FILLER_PAD_S = 0.03;
const MIN_KEEP_S = 0.12; // slivers shorter than this are cut along with their neighbours

const FILLER = /^(u+h+m*|u+m+|uhm+|e+r+m*|a+h+|h+m+|m+h*m+|uh-huh|mm-hmm)$/i;

const bare = (text) => String(text).trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/**
 * A word whose wording the owner corrected carries the first wording in `was`.
 * It is a hesitation sound when it reads as one now, or when it did and the
 * owner took it out of the text: the sound is still in the recording.
 */
const fillerText = (word) => {
  const now = bare(word.text);
  if (FILLER.test(now)) return now;
  return !now && FILLER.test(bare(word.was || '')) ? bare(word.was) : '';
};

/** Hesitation sounds in a word list, as { start, end, text }. */
export function findFillers(words) {
  return words.filter(fillerText).map((word) => ({ start: word.start, end: word.end, text: fillerText(word) }));
}

/** Sorts ranges and joins the ones that touch or overlap. */
export function mergeRanges(ranges) {
  const sorted = ranges.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * Turns edit choices into the list of ranges to remove.
 * edit: { trimStart, trimEnd, removeSilences, removeFillers, sections }
 * `sections` are the stretches the owner cut out by hand: [[from, to], ...].
 */
export function computeCuts(edit, { duration, silences = [], fillers = [] }) {
  const cuts = [];
  const trimStart = Math.max(0, Number(edit.trimStart) || 0);
  const trimEnd = Math.min(duration, Number(edit.trimEnd) > 0 ? Number(edit.trimEnd) : duration);
  if (trimStart > 0) cuts.push([0, trimStart]);
  if (trimEnd < duration) cuts.push([trimEnd, duration]);
  for (const [from, to] of edit.sections || []) cuts.push([from, to]);
  if (edit.removeSilences) {
    for (const [start, end] of silences) {
      if (end - start < SILENCE_MIN_S) continue;
      // A pause at the very start or end has nothing before or after it to breathe.
      const from = start <= 0.05 ? 0 : start + SILENCE_KEEP_S;
      const to = end >= duration - 0.05 ? duration : end - SILENCE_KEEP_S;
      cuts.push([from, to]);
    }
  }
  if (edit.removeFillers) {
    for (const filler of fillers) cuts.push([Math.max(0, filler.start - FILLER_PAD_S), Math.min(duration, filler.end + FILLER_PAD_S)]);
  }
  let merged = mergeRanges(cuts.map(([start, end]) => [Math.max(0, start), Math.min(duration, end)]));
  // Remove kept slivers too short to be worth showing.
  const joined = [];
  for (const cut of merged) {
    const last = joined[joined.length - 1];
    if (last && cut[0] - last[1] < MIN_KEEP_S) last[1] = cut[1];
    else joined.push([...cut]);
  }
  merged = joined;
  if (merged.length && merged[0][0] < MIN_KEEP_S) merged[0][0] = 0;
  const tail = merged[merged.length - 1];
  if (tail && duration - tail[1] < MIN_KEEP_S) tail[1] = duration;
  return merged.map(([start, end]) => [round(start), round(end)]);
}

const round = (value) => Math.round(value * 1000) / 1000;

/** The ranges that stay after the cuts. */
export function keptRanges(cuts, duration) {
  const kept = [];
  let cursor = 0;
  for (const [start, end] of cuts) {
    if (start > cursor) kept.push([cursor, start]);
    cursor = Math.max(cursor, end);
  }
  if (cursor < duration) kept.push([cursor, duration]);
  return kept;
}

export const cutLength = (cuts) => cuts.reduce((sum, [start, end]) => sum + (end - start), 0);

/** Where a moment of the original lands after the cuts; a moment inside a cut lands at the cut. */
export function remapTime(time, cuts) {
  let removed = 0;
  for (const [start, end] of cuts) {
    if (time <= start) break;
    removed += Math.min(time, end) - start;
  }
  return round(time - removed);
}

/** Where a moment of the edited video sits in the original recording. */
export function sourceTime(time, cuts) {
  let at = time;
  for (const [start, end] of cuts) {
    if (at < start) break;
    at += end - start;
  }
  return round(at);
}

/** The stretches of the original recording that a stretch of the edited video shows. */
export function sourceRanges([from, to], cuts) {
  const out = [];
  let before = 0; // length of the edited video ahead of this kept stretch
  for (const [start, end] of keptRanges(cuts, Infinity)) {
    const a = Math.max(from, before);
    const b = Math.min(to, before + (end - start));
    if (b > a) out.push([round(start + a - before), round(start + b - before)]);
    before += end - start;
  }
  return out;
}

/**
 * Drops words that were cut out and shifts the rest. A word belongs to the moment
 * it starts: speech models stretch the end of a word into the pause after it.
 */
export function remapWords(words, cuts) {
  if (!cuts.length) return words;
  const out = [];
  let capitalizeNext = false;
  for (const word of words) {
    if (cuts.some(([start, end]) => word.start >= start && word.start < end)) {
      // Removing "Um," from the start of a sentence leaves the next word to open it.
      if (/^\s*\p{Lu}/u.test(word.text)) capitalizeNext = true;
      continue;
    }
    let text = word.text;
    if (capitalizeNext) text = text.replace(/^(\s*)(\p{Ll})/u, (match, space, letter) => space + letter.toUpperCase());
    capitalizeNext = false;
    const start = remapTime(word.start, cuts);
    out.push({ ...word, text, start, end: Math.max(start, remapTime(word.end, cuts)) });
  }
  return out;
}

export function remapChapters(chapters, cuts) {
  if (!cuts.length) return chapters;
  const out = [];
  for (const chapter of chapters) {
    const start = remapTime(chapter.start, cuts);
    const last = out[out.length - 1];
    if (last && start - last.start < 1) continue;
    out.push({ ...chapter, start });
  }
  return out;
}

/**
 * Groups words into caption lines: each line is the list of its words. Where a
 * line ends is decided by what was first heard (`was`), so correcting the
 * wording never moves a line or its times.
 */
export function groupWords(words) {
  const lines = [];
  let current = null;
  const flush = () => {
    if (current?.text.trim()) lines.push(current.words);
    current = null;
  };
  for (const word of words) {
    if (current && word.start - current.end > 1.0) flush();
    if (!current) current = { start: word.start, end: word.end, text: '', words: [] };
    const heard = word.was ?? word.text;
    current.words.push(word);
    current.text += heard;
    current.end = Math.max(current.end, word.end);
    const length = current.text.trim().length;
    const last = heard.trim();
    const sentenceEnd = /[.!?…]["')\]]?$/.test(last);
    const clauseEnd = /[,;:]$/.test(last);
    if ((sentenceEnd && length >= 20) || (clauseEnd && length >= 90) || length >= 130 || current.end - current.start >= 10) flush();
  }
  flush();
  return lines;
}

/** The text of a caption line. */
export const lineText = (line) => line.map((word) => word.text).join('').trim();

/** Caption lines as { start, end, text }. */
export function buildCues(words) {
  return groupWords(words).map((line) => ({
    start: line[0].start,
    end: line.reduce((end, word) => Math.max(end, word.end), line[0].end),
    text: lineText(line),
  }));
}

/** "00:01:02.345"; SubRip files write the same with a comma. */
function captionTime(seconds, separator = '.') {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = String(Math.floor(ms / 3_600_000)).padStart(2, '0');
  const m = String(Math.floor((ms % 3_600_000) / 60_000)).padStart(2, '0');
  const s = String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0');
  return `${h}:${m}:${s}${separator}${String(ms % 1000).padStart(3, '0')}`;
}

const captionText = (cue) => cue.text.replace(/-->/g, '→').replace(/\s*\n\s*/g, ' ');
const captionEnd = (cue) => Math.max(cue.end, cue.start + 0.3);

export function toVtt(cues) {
  const lines = ['WEBVTT', ''];
  for (const cue of cues) lines.push(`${captionTime(cue.start)} --> ${captionTime(captionEnd(cue))}`, captionText(cue), '');
  return lines.join('\n');
}

/** The captions as a SubRip (.srt) file, which most video tools read. */
export function toSrt(cues) {
  const lines = [];
  cues.forEach((cue, index) => {
    lines.push(String(index + 1), `${captionTime(cue.start, ',')} --> ${captionTime(captionEnd(cue), ',')}`, captionText(cue), '');
  });
  return lines.join('\r\n');
}

const PARAGRAPH_GAP_S = 2;

/** The transcript as plain text; a pause of a couple of seconds starts a new paragraph. */
export function toText(cues) {
  const paragraphs = [];
  let last = null;
  for (const cue of cues) {
    if (last && cue.start - last.end < PARAGRAPH_GAP_S) paragraphs[paragraphs.length - 1] += ` ${cue.text}`;
    else paragraphs.push(cue.text);
    last = cue;
  }
  return `${paragraphs.join('\n\n')}\n`;
}

export function clock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Reads "m:ss" or "h:mm:ss" (or plain seconds); returns null when it is not a time. */
export function parseClock(text) {
  const value = String(text).trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const parts = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(value);
  if (!parts) return null;
  return Number(parts[1] || 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
}
