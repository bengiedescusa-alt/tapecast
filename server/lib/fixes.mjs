// Corrections to the wording of a transcript, made by the video's owner.
//
// The transcript itself is never rewritten. A correction belongs to words: it
// says "the word heard at this moment, written down as X, should read Y".
// Timing stays as the speech model measured it, so captions keep their place,
// and when the video is cut afterwards each corrected word stays or goes with
// its own moment, like any other word.
//
// A correction is stored as { index, start, was, text }: the word's place in
// the transcript, when it starts, what the model wrote and what it should
// read ('' takes the word out of the text). Corrections made together, by
// fixing one caption line, are kept as one group: if the transcript is ever
// made again, a group is carried over only when every one of its words is
// heard again with the same wording at the same moment.
//
// Everything here is plain calculation; reading and writing the files is done
// by transcript.mjs.

const SAME_MOMENT_S = 0.3;

const norm = (token) => token.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Two pieces of text are the same word when they match apart from capitals and punctuation. */
const sameWord = (a, b) => (norm(a) || norm(b) ? norm(a) === norm(b) : a === b);

// ------------------------------------------------------------------ apply ---

/** The words of a transcript with corrections in place. Each word gets its `index`; a corrected one keeps the first wording in `was`. */
export function applyFixes(words, groups) {
  const out = words.map((word, index) => ({ ...word, index }));
  for (const group of groups) {
    for (const fix of group.words) {
      const word = out[fix.index];
      // A correction that no longer fits the word at its place is left alone rather than put on another word.
      if (word && word.text === fix.was) Object.assign(word, { text: fix.text, was: fix.was });
    }
  }
  return out;
}

/** True when a caption line holds a corrected word. */
export const isFixed = (line) => line.some((word) => word.was !== undefined);

/** A caption line as the speech model first wrote it. */
export const firstWording = (line) => line.map((word) => word.was ?? word.text).join('').trim();

// ------------------------------------------------------------- fix a line ---

/**
 * The pieces of a line as a reader sees them, each with the words behind it.
 * A word without a space in front belongs to the piece before it, and a word
 * taken out of the text stays with its neighbour so it can get text again.
 */
function piecesOf(line) {
  const pieces = [];
  let waiting = [];
  for (const word of line) {
    const shown = word.text.trim();
    const last = pieces[pieces.length - 1];
    if (!shown) {
      if (last) last.words.push(word);
      else waiting.push(word);
    } else if (last && !/^\s/.test(word.text)) {
      last.text += shown;
      last.words.push(word);
    } else {
      pieces.push({ text: shown, words: [...waiting, word] });
      waiting = [];
    }
  }
  return pieces;
}

/** Pairs of [old piece, new piece] that are the same word, as many as can be kept in order. */
function anchors(pieces, typed) {
  const rows = pieces.length;
  const columns = typed.length;
  const best = Array.from({ length: rows + 1 }, () => new Array(columns + 1).fill(0));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      best[i][j] = sameWord(pieces[i].text, typed[j]) ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (sameWord(pieces[i].text, typed[j])) pairs.push([i++, j++]);
    else if (best[i + 1][j] >= best[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

/** The space in front of a word, kept when its text changes. A word that had none gets one, unless it opens the line. */
function lead(word, line) {
  const written = word.text.trim() ? word.text : word.was ?? '';
  return /^\s+/.exec(written)?.[0] ?? (word === line[0] ? '' : ' ');
}

/** Words at the end of a piece that were taken out of the text earlier; they are the first to get text typed after that piece. */
function spare(piece) {
  const words = piece?.words || [];
  return words.slice(words.findLastIndex((word) => word.text.trim()) + 1);
}

/**
 * Works out which words of a caption line change when the owner retypes it.
 * line: the words of the line as shown, each { index, text, was? }.
 * typed: the new wording of the whole line.
 * Returns [{ index, text }, ...] for the words whose text changes. Words that
 * were not touched are not in it. New words take the place, and so the time, of
 * the words they replace; words typed where there were none join the word
 * before them.
 */
export function fixLine(line, typed) {
  const pieces = piecesOf(line);
  const wanted = typed.split(/\s+/).filter(Boolean);
  const texts = new Map(); // word index -> what it will read as, piece by piece
  const reading = (word) => texts.get(word.index) ?? (word.text.trim() ? [word.text.trim()] : []);
  const share = (words, tokens) => {
    for (const word of words) texts.set(word.index, []);
    tokens.forEach((text, index) => texts.get(words[Math.floor((index * words.length) / tokens.length)].index).push(text));
  };

  let before = null; // the last word with text so far
  let fromPiece = 0;
  let fromToken = 0;
  for (const [piece, token] of [...anchors(pieces, wanted), [pieces.length, wanted.length]]) {
    // Between two words that stayed: the old words share the new ones out, in order.
    let words = pieces.slice(fromPiece, piece).flatMap((entry) => entry.words);
    let tokens = wanted.slice(fromToken, token);
    if (!words.length && tokens.length) words = spare(pieces[fromPiece - 1]);
    if (words.length) {
      share(words, tokens);
      before = words.findLast((word) => texts.get(word.index).length) || before;
      tokens = [];
    } else if (tokens.length && before) {
      texts.set(before.index, [...reading(before), ...tokens]);
      tokens = [];
    }
    // What is left in `tokens` was typed in front of the first word that stayed, and goes in front of it.
    if (piece < pieces.length) {
      const shown = pieces[piece].words.filter((word) => word.text.trim());
      if (tokens.length || wanted[token] !== pieces[piece].text) {
        for (const word of shown) texts.set(word.index, []);
        texts.set(shown[0].index, [...tokens, wanted[token]]);
        before = shown[0];
      } else {
        before = shown.at(-1);
      }
    }
    fromPiece = piece + 1;
    fromToken = token + 1;
  }

  const changes = [];
  for (const word of line) {
    const tokens = texts.get(word.index);
    if (!tokens) continue;
    const text = tokens.length ? lead(word, line) + tokens.join(' ') : '';
    if (text !== word.text) changes.push({ index: word.index, text });
  }
  return changes;
}

// ------------------------------------------------------------------ store ---

/**
 * The groups after a line was fixed. `changes` is what fixLine returned (or
 * the first wording, to undo), `source` the transcript's words as the speech
 * model wrote them. A word given its first wording back has no correction left.
 */
export function withChanges(groups, changes, source) {
  const touched = new Set(changes.map((change) => change.index));
  const kept = groups
    .map((group) => ({ words: group.words.filter((fix) => !touched.has(fix.index)) }))
    .filter((group) => group.words.length);
  const fresh = changes
    .filter((change) => source[change.index] && change.text !== source[change.index].text)
    .map((change) => ({ index: change.index, start: source[change.index].start, was: source[change.index].text, text: change.text }));
  return fresh.length ? [...kept, { words: fresh }] : kept;
}

/**
 * The groups that still hold after the transcript was made again. A group is
 * kept when each of its words is found in the new transcript with the wording
 * it had, at the moment it had; its places are then the new ones.
 */
export function carryFixes(groups, words) {
  const taken = new Set();
  const find = (fix) => {
    let best = -1;
    words.forEach((word, index) => {
      if (word.text !== fix.was || taken.has(index) || Math.abs(word.start - fix.start) > SAME_MOMENT_S) return;
      if (best < 0 || Math.abs(word.start - fix.start) < Math.abs(words[best].start - fix.start)) best = index;
    });
    return best;
  };
  const carried = [];
  for (const group of groups) {
    const places = group.words.map(find);
    if (places.includes(-1) || new Set(places).size !== places.length) continue;
    for (const place of places) taken.add(place);
    carried.push({ words: group.words.map((fix, index) => ({ ...fix, index: places[index], start: words[places[index]].start })) });
  }
  return carried;
}

/** How many words are corrected. */
export const fixCount = (groups) => groups.reduce((sum, group) => sum + group.words.length, 0);
