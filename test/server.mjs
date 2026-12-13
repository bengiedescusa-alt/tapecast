// Server test: accounts, uploads, MP4 conversion, the local AI pipeline, editing,
// views, comments, reactions, activity, sharing controls (who can watch,
// passwords, embeds, the button, thumbnails), the library (team library,
// folders, sorting, several videos at once, combining clips), cutting sections
// out, correcting the transcript, documents written from a video, uploading
// video files, the workspace's name, logo, colour and defaults, slowing down
// password guessing, the spoken language, and upgrading an older database.
//
//   node test/server.mjs
//
// Needs ffmpeg and ffprobe on PATH. The first run downloads the AI models
// (about 3 GB) unless MODELS_DIR already holds them. Useful settings:
//   TAPECAST_AI=0        skip the AI checks
//   SPEECH_WAV=file.wav  use your own narration instead of the bundled clip;
//                        with 60 seconds or more, chapters are checked too
//   LLM_MODEL, WHISPER_MODEL   as for the server
//
// The watch page is also driven in a real browser when Playwright is installed
// (see the README); without it those checks are skipped with a note.
//
// test/assets/speech-de.ogg is German speech made for this test with Piper TTS
// (voice de_DE-thorsten-medium, trained on the CC0 Thorsten-Voice dataset).
//
// test/assets/data-0.2.0 is a data folder written by version 0.2.0 itself (two
// accounts, "Olga" the owner and "Milan", one video each), kept to prove that
// newer versions upgrade it in place.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { KINDS as DOCUMENT_REQUESTS } from '../server/ai/documents.mjs';
import { tidy, toMarkdown } from '../server/lib/document-text.mjs';
import { buildCues, clock, computeCuts, findFillers, groupWords, keptRanges, remapTime, remapWords, sourceRanges, sourceTime, toSrt, toText } from '../server/lib/edits.mjs';
import { applyFixes, carryFixes, fixCount, fixLine, withChanges } from '../server/lib/fixes.mjs';
import { pageOnThisSite, parseStart } from '../server/web/common.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test/out/server');
const AI = process.env.TAPECAST_AI !== '0';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

function probe(file) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file,
  ]);
  const data = JSON.parse(raw.toString());
  return {
    duration: Number(data.format?.duration),
    video: data.streams.find((stream) => stream.codec_type === 'video'),
    audio: data.streams.find((stream) => stream.codec_type === 'audio'),
  };
}

// ----------------------------------------------------------- pure helpers ---

console.log('Cut and transcript math');
{
  const words = [
    { start: 0, end: 1, text: ' Hello' },
    { start: 1, end: 3.4, text: ' there.' }, // the model stretches a word into the pause after it
    { start: 4, end: 4.3, text: ' Um,' },
    { start: 4.4, end: 5, text: ' large' },
    { start: 5, end: 6, text: ' exports' },
  ];
  const fillers = findFillers(words);
  check('filler words are recognised', fillers.length === 1 && fillers[0].text === 'Um');
  check(
    'ordinary words are not mistaken for fillers',
    findFillers(['summer', 'her', 'are', 'a', 'error', 'human', 'ham'].map((text) => ({ start: 0, end: 1, text }))).length === 0,
  );
  const cuts = computeCuts({ removeSilences: true, removeFillers: true }, { duration: 6, silences: [[1.4, 3.9]], fillers });
  check('pauses keep breathing room and fillers are cut', JSON.stringify(cuts) === '[[1.7,3.6],[3.97,4.33]]', JSON.stringify(cuts));
  check('kept ranges are the complement', JSON.stringify(keptRanges(cuts, 6)) === '[[0,1.7],[3.6,3.97],[4.33,6]]');
  const mapped = remapWords(words, cuts);
  check('a word before a pause survives the cut', mapped.some((word) => word.text === ' there.'));
  check('the filler is gone and the next word opens the sentence', mapped.map((word) => word.text).join('') === ' Hello there. Large exports');
  check('times shift by what was removed', remapTime(5, cuts) === 2.74, String(remapTime(5, cuts)));
  const trimmed = computeCuts({ trimStart: 2, trimEnd: 5 }, { duration: 6 });
  check('trim becomes two cuts', JSON.stringify(trimmed) === '[[0,2],[5,6]]', JSON.stringify(trimmed));
  const two = [[2, 4], [10, 12]];
  check('a moment of the edited video maps back to the original', sourceTime(1, two) === 1 && sourceTime(2, two) === 4 && sourceTime(9, two) === 13 && remapTime(sourceTime(7.5, two), two) === 7.5);
  check('a watched stretch of the edited video maps back around the cuts', JSON.stringify(sourceRanges([1, 9], two)) === '[[1,2],[4,10],[12,13]]', JSON.stringify(sourceRanges([1, 9], two)));
  const lines = [{ start: 0.5, end: 2, text: 'First line.' }, { start: 2.1, end: 3661.25, text: 'Second --> line.' }, { start: 3670, end: 3671, text: 'After a pause.' }];
  check(
    'captions are written as SubRip: numbered, comma before the milliseconds',
    toSrt(lines) === '1\r\n00:00:00,500 --> 00:00:02,000\r\nFirst line.\r\n\r\n2\r\n00:00:02,100 --> 01:01:01,250\r\nSecond → line.\r\n\r\n3\r\n01:01:10,000 --> 01:01:11,000\r\nAfter a pause.\r\n',
    JSON.stringify(toSrt(lines)),
  );
  check('the plain-text transcript starts a new paragraph after a pause', toText(lines) === 'First line. Second --> line.\n\nAfter a pause.\n', JSON.stringify(toText(lines)));
  const starts = { 83: 83, '1m23s': 83, '1:23': 83, '1h2m3s': 3723, '90s': 90, '2m': 120, '': 0, soon: 0, '-5': 0, '1m23': 83 };
  const read = Object.keys(starts).map((text) => parseStart(text));
  check('a start time in a link reads as seconds, 1m23s or 1:23', JSON.stringify(read) === JSON.stringify(Object.values(starts)), JSON.stringify(read));
  const site = 'http://127.0.0.1:8787';
  const after = ['/v/abc?t=5#c', '/', '', null, '//evil.example/x', '/\\evil.example/login', '/\t/evil.example/x', ' /\\evil.example', 'https://evil.example/', 'javascript:alert(1)', `${site}/activity`, '/%5Cevil.example'];
  const went = after.map((next) => pageOnThisSite(next, site));
  check(
    'after signing in, only a page on this site is opened, however the address is written',
    JSON.stringify(went) === JSON.stringify(['/v/abc?t=5#c', '/', '/', '/', '/', '/', '/', '/', '/', '/', '/activity', '/%5Cevil.example']),
    JSON.stringify(went),
  );
}

console.log('\nSections, corrections and documents, as plain calculation');
{
  const sections = computeCuts({ trimStart: 1, sections: [[4, 5], [2, 3], [2.5, 3.5], [5.9, 9]] }, { duration: 6 });
  check('sections to cut out join the other cuts: sorted, merged where they overlap, held inside the video', JSON.stringify(sections) === '[[0,1],[2,3.5],[4,5],[5.9,6]]', JSON.stringify(sections));
  const withPause = computeCuts({ removeSilences: true, sections: [[1.5, 2]] }, { duration: 6, silences: [[1.4, 3.9]] });
  check('a section that touches a shortened pause becomes one cut with it', JSON.stringify(withPause) === '[[1.5,3.6]]', JSON.stringify(withPause));

  const heard = [' We', ' shipped', ' the', ' knew', ' building', ' dashboard.', ' Um,', ' it', ' works.'].map((text, index) => ({ start: index, end: index + 0.8, text }));
  let fixes = [];
  const shown = () => buildCues(applyFixes(heard, fixes)).map((cue) => `${cue.start} ${cue.text}`).join(' | ');
  const correct = (index, typed) => {
    fixes = withChanges(fixes, fixLine(groupWords(applyFixes(heard, fixes))[index], typed), heard);
  };
  correct(0, 'We shipped the new billing dashboard.');
  check(
    'a corrected line keeps its times, and only the words that changed are stored',
    shown() === '0 We shipped the new billing dashboard. | 6 Um, it works.' && fixCount(fixes) === 2 && fixes[0].words.map((word) => `${word.index}${word.was}>${word.text}`).join() === '3 knew> new,4 building> billing',
    JSON.stringify(fixes),
  );
  correct(1, 'It really works.');
  const corrected = applyFixes(heard, fixes);
  check('words can be taken out and put in; the line still starts when it was said', shown() === '0 We shipped the new billing dashboard. | 6 It really works.', shown());
  check('a filler word that a correction took out of the text is still found, so it can be cut from the video', findFillers(corrected).map((filler) => filler.text).join() === 'Um');
  check('the first transcript is never rewritten', heard.map((word) => word.text).join('') === ' We shipped the knew building dashboard. Um, it works.');
  const afterCut = buildCues(remapWords(corrected, [[0, 1.9]])).map((cue) => `${cue.start} ${cue.text}`).join(' | ');
  check('corrections stay with their words when the video is cut', afterCut === '0.1 The new billing dashboard. | 4.1 It really works.', afterCut);
  const again = heard.map((word) => ({ ...word, start: word.start + 0.1, end: word.end + 0.1 }));
  const changed = again.map((word, index) => (index === 3 ? { ...word, text: ' new' } : word));
  check(
    'after the transcript is made again, a correction is kept where the same words are heard at the same moment, and dropped where they are not',
    carryFixes(fixes, again).length === 2 && carryFixes(fixes, changed).length === 1 && carryFixes(fixes, changed)[0].words[0].was === ' Um,' &&
      carryFixes(fixes, again.map((word) => ({ ...word, start: word.start + 2 }))).length === 0,
  );
  correct(1, 'Um, it works.');
  correct(0, 'We shipped the knew building dashboard.');
  check('typing the first wording back removes the correction', fixes.length === 0 && shown() === '0 We shipped the knew building dashboard. | 6 Um, it works.', JSON.stringify(fixes));

  const lines = [{ start: 0.2, text: 'Open the export page and click Export.' }, { start: 65.5, text: 'We tested it with 50,000 invoices and it took about 40 seconds. Ask Priya about the fix by Thursday.' }];
  const about = { title: 'Fallback title', link: 'http://tapecast.test/v/abc' };
  const guide = tidy('guide', {
    title: 'Export invoices.',
    intro: 'How to *export*.',
    steps: [
      { time: '0:00', kind: 'step', action: 'click Export.', detail: 'It took 40 seconds for 50,000 invoices. It handles 2 million rows.' },
      { time: '0:30', kind: 'step', action: 'A step at a time nobody spoke at', detail: '' },
      { time: '1:05', kind: 'step', action: 'Ask Priya', detail: 'not mentioned' },
      { time: '1:05', kind: 'step', action: 'ask priya', detail: '' },
      { time: '1:05', kind: 'note', action: 'State of the fix', detail: 'Wait for the fix. Wait for the fix. Wait for the fi' },
      { time: '0:00', kind: 'note', action: 'Export is on the export page', detail: 'N/A' },
    ],
  }, lines);
  check(
    'a step must point at the start of a caption line, and is listed once',
    guide.steps.map((step) => `${step.at} ${step.action}`).join(' | ') === '0.2 Click Export | 65.5 Ask Priya', JSON.stringify(guide.steps),
  );
  check('a sentence with a number nobody said is dropped; "not mentioned" counts as empty', guide.steps[0].detail === 'It took 40 seconds for 50,000 invoices.' && guide.steps[1].detail === '', JSON.stringify(guide.steps));
  check(
    'what is good to know is kept apart from the steps, with its moment, and said once',
    JSON.stringify(guide.notes) === '[{"at":65.5,"text":"Wait for the fix."},{"at":0.2,"text":"Export is on the export page."}]', JSON.stringify(guide.notes),
  );
  const guideText = toMarkdown('guide', guide, about);
  check(
    'a guide is written as Markdown: numbered steps with their times, then what is good to know, ending with the link to the video',
    guideText === '# Export invoices\n\nHow to export.\n\n## Steps\n\n1. **Click Export** (0:00)\n   It took 40 seconds for 50,000 invoices.\n2. **Ask Priya** (1:05)\n\n## Good to know\n\n- Wait for the fix. (1:05)\n- Export is on the export page. (0:00)\n\nWatch the video: http://tapecast.test/v/abc\n',
    JSON.stringify(guideText),
  );
  const notes = tidy('notes', {
    title: 'Export test',
    overview: 'What was tested.',
    keyPoints: ['It took 40 seconds.', 'It costs 12 dollars.'],
    decisions: [],
    actionItems: [
      { kind: 'task', task: 'fix the bug.', owner: 'Priya', due: 'Thursday' }, { kind: 'how-to', task: 'Click Export', owner: '', due: '' },
      { task: 'Check totals', owner: 'Dana', due: '' }, { task: 'Tell everyone', owner: 'the team', due: 'March 3' },
    ],
  }, lines);
  const notesText = toMarkdown('notes', notes, about);
  check(
    'in notes, a person is named for a task only when the recording says the name, a date only as said, and a step of an explanation is no task',
    notesText.includes('## Key points\n\n- It took 40 seconds.\n\n## Action items\n\n- Fix the bug — Priya (Thursday)\n- Check totals\n- Tell everyone\n') && !notesText.includes('12 dollars') && !notesText.includes('## Decisions'),
    JSON.stringify(notesText),
  );
  const spoken = tidy('notes', { keyPoints: ['It handled 50,000 rows in 25 minutes.', 'That is 120 seconds for 3 files.', 'It cost 7 dollars.'] }, [
    { start: 0, text: 'It handled fifty thousand rows in twenty five minutes. That is a hundred and twenty seconds for three files.' },
  ]);
  check('numbers that were said in words count as said', JSON.stringify(spoken.keyPoints) === '["It handled 50,000 rows in 25 minutes.","That is 120 seconds for 3 files."]', JSON.stringify(spoken.keyPoints));
  const sorted = tidy('guide', {
    steps: [
      { time: '0:00', kind: 'skip', action: 'Say hello', detail: '' },
      { time: '0:00', kind: 'step', action: 'open the export page', detail: 'click Export' },
      { time: '1:05', kind: 'note', action: '', detail: 'Um, it took about 40 seconds' },
      { time: '1:05', kind: 'step', action: '', detail: '' },
    ],
  }, lines);
  check(
    'in a guide, a greeting is left out, a detail reads as a sentence without the "um" in front, and an entry with nothing to do is something to know',
    JSON.stringify(sorted.steps) === '[{"at":0.2,"action":"Open the export page","detail":"Click Export.","note":false}]' && JSON.stringify(sorted.notes) === '[{"at":65.5,"text":"It took about 40 seconds."}]',
    JSON.stringify(sorted),
  );
  const said = tidy('notes', { keyPoints: ['A point.'], actionItems: [{ task: 'Priya fixes the bug by Thursday', owner: 'Priya', due: 'Thursday' }] }, lines);
  check('a task that already names its person and day does not get them added again', toMarkdown('notes', said, about).includes('## Action items\n\n- Priya fixes the bug by Thursday\n\nWatch'), toMarkdown('notes', said, about));
  check(
    'when the model finds no problem in the recording, there is no bug report',
    toMarkdown('bug', tidy('bug', { found: 'no', title: 'Totals', summary: 'The total is wrong.', actual: 'It is wrong.' }, lines), about) === '' &&
      toMarkdown('bug', tidy('bug', { found: 'yes', title: 'Totals', summary: 'The total is wrong.', actual: 'It is wrong.' }, lines), about).startsWith('# Bug: Totals\n'),
  );
  const asked = DOCUMENT_REQUESTS.guide.whole(lines).schema.properties.steps;
  check(
    'the model may only give a time that begins a caption line, a guide has room for an entry for every line, and notes must hold a key point',
    JSON.stringify(asked.items.properties.time.enum) === '["0:00","1:05"]' && asked.maxItems >= lines.length && asked.minItems === 1 && DOCUMENT_REQUESTS.guide.linesPerRequest >= 10 &&
      DOCUMENT_REQUESTS.notes.whole(lines).schema.properties.keyPoints.minItems === 1,
    JSON.stringify(asked),
  );
  check(
    'a message that breaks off in the middle of a sentence ends at the sentence before',
    tidy('message', { message: 'I show the export page. It took about 40 seconds. The main idea is that exp' }, lines).message === 'I show the export page. It took about 40 seconds.' &&
      tidy('message', { message: 'I show the export page' }, lines).message === 'I show the export page',
  );
  const reproduced = toMarkdown('bug', tidy('bug', {
    found: 'yes', title: 'Totals', summary: 'The total is wrong.', actual: 'It is wrong.',
    steps: [{ time: '0:00', kind: 'skip', action: 'show the problem' }, { time: '0:00', kind: 'do', action: 'click Export' }, { time: '1:05', kind: 'do', action: 'look at the total' }],
  }, lines), about);
  check(
    'the steps to reproduce carry their times and leave out a line that only introduces the recording',
    reproduced.includes('## Steps to reproduce\n\n1. Click Export (0:00)\n2. Look at the total (1:05)\n\n## Expected'), JSON.stringify(reproduced),
  );
  const bug = toMarkdown('bug', tidy('bug', { title: 'Totals [wrong]', summary: 'The total is wrong.', steps: [], expected: '', actual: 'Unknown', environment: 'Not specified', notes: [] }, lines), about);
  check(
    'a bug report says what the video does not state instead of guessing, leaves out an environment nobody named, and keeps typed characters from turning into markup',
    bug === '# Bug: Totals \\[wrong\\]\n\nThe total is wrong.\n\n## Steps to reproduce\n\nNot stated in the video.\n\n## Expected\n\nNot stated in the video.\n\n## Actual\n\nNot stated in the video.\n\nWatch the video: http://tapecast.test/v/abc\n',
    JSON.stringify(bug),
  );
  check(
    'an answer with too little in it gives no document at all',
    toMarkdown('guide', tidy('guide', { title: 'Made up', steps: [] }, lines), about) === '' && toMarkdown('message', tidy('message', { message: 'none' }, lines), about) === '' &&
      toMarkdown('notes', tidy('notes', { keyPoints: ['It costs 12 dollars.'] }, lines), about) === '',
  );
}

// ------------------------------------------------------------------ setup ---

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// A stand-in for a browser recording: VP9 + Opus in WebM. By default the sound
// is a short public-domain speech clip, a three second pause, and the clip again.
const sample = path.join(OUT, 'sample.webm');
const custom = process.env.SPEECH_WAV;
const clip = path.join(ROOT, 'test/assets/jfk.wav');
const audioArgs = custom
  ? ['-i', custom]
  : ['-i', clip, '-i', clip, '-filter_complex', '[0:a]apad=pad_dur=3[a0];[a0][1:a]concat=n=2:v=0:a=1[a]', '-map', '[a]'];
const wav = path.join(OUT, 'sample.wav');
execFileSync('ffmpeg', ['-v', 'error', '-y', ...audioArgs, '-ar', '48000', wav]);
const sampleSeconds = probe(wav).duration;
execFileSync('ffmpeg', [
  '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-i', wav, '-t', String(sampleSeconds),
  '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '600k', '-c:a', 'libopus', '-b:a', '96k', sample,
]);
const sampleBytes = fs.readFileSync(sample);

// For the sharing checks: a short recording with no sound, so the AI has nothing
// to do with it, and a few pictures to try as thumbnails.
const silent = path.join(OUT, 'silent.webm');
const SILENT_SECONDS = 8;
execFileSync('ffmpeg', [
  '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-t', String(SILENT_SECONDS),
  '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '400k', '-an', silent,
]);
const picture = (name, size, source = 'smptebars') => {
  const file = path.join(OUT, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `${source}=size=${size}:rate=1`, '-frames:v', '1', file]);
  return file;
};
const pictures = { png: picture('big.png', '1920x1080'), webp: picture('small.webp', '320x180'), jpeg: picture('plain.jpg', '800x400') };

/** A JPEG with details hidden in it the way cameras do: a text and "turn this a quarter" (EXIF). */
function withCameraDetails(jpeg, text) {
  const note = Buffer.from(`${text}\0`);
  const tiff = Buffer.alloc(38);
  tiff.write('II');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8); // two entries: ImageDescription, then Orientation = 6
  for (const [at, tag, type, count, value] of [[10, 0x010e, 2, note.length, tiff.length], [22, 0x0112, 3, 1, 6]]) {
    tiff.writeUInt16LE(tag, at);
    tiff.writeUInt16LE(type, at + 2);
    tiff.writeUInt32LE(count, at + 4);
    tiff.writeUInt32LE(value, at + 8);
  }
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff, note]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1);
  head.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, exif, jpeg.subarray(2)]);
}

const port = 20000 + Math.floor(Math.random() * 2000);
const base = `http://127.0.0.1:${port}`;
const DATA = path.join(OUT, 'data');

/** Starts a server on its own port and data folder; resolves once it is listening. */
async function startServer(onPort, dataDir, extra = {}) {
  // The camera bubble over other apps has a test of its own (test/desktop.mjs); here only who may use it is checked.
  const env = { ...process.env, PORT: String(onPort), DATA_DIR: dataDir, SETUP_CODE: 'test-setup', TAPECAST_NO_ENV_FILE: '1', TAPECAST_DESKTOP_BUBBLE: '0', ...extra };
  if (!env.MODELS_DIR) env.MODELS_DIR = path.join(ROOT, 'server/data/models');
  delete env.PUBLIC_URL;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server/server.mjs')], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => /Tapecast is running/.test(String(data)) && resolve());
    child.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
  return child;
}

async function stopServer(child) {
  const gone = new Promise((resolve) => child.on('exit', resolve));
  child.kill();
  await gone;
}

const server = await startServer(port, DATA);

/** Reads or changes a server's database directly, for what the API does not show. */
function sql(dataDir, text, ...params) {
  const db = new DatabaseSync(path.join(dataDir, 'tapecast.db'));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const statement = db.prepare(text);
    return /^\s*(SELECT|PRAGMA)/i.test(text) ? statement.all(...params) : statement.run(...params);
  } finally {
    db.close();
  }
}

/** One client: either a browser (cookie + Origin) or the extension (token). */
function client({ cookie, token, origin, grant, at = base } = {}) {
  const state = { cookie, token, grant };
  const call = async (method, url, body, raw) => {
    const headers = {};
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (state.cookie) headers.Cookie = state.cookie;
    if (state.grant) headers['X-Tapecast-Grant'] = state.grant; // the proof of a video's password
    if (!state.token && method !== 'GET') headers.Origin = origin || at;
    if (body !== undefined && !raw) headers['Content-Type'] = 'application/json';
    const response = await fetch(at + url, { method, headers, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) state.cookie = setCookie.split(';')[0];
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    return { status: response.status, body: data, headers: response.headers };
  };
  return { call, state };
}

/** Waits until a test passes; false if it never does in time. */
async function until(test, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await test()) return true;
    if (Date.now() > end) return false;
    await sleep(150);
  }
}

/** The ffmpeg processes running now, as [pid, parent pid]. */
function ffmpegRuns() {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='])
    .toString()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((cells) => cells[2]?.includes('ffmpeg'))
    .map((cells) => [Number(cells[0]), Number(cells[1])]);
}

async function settle(viewer, id, timeoutMs = 25 * 60 * 1000) {
  const started = Date.now();
  let last = '';
  for (;;) {
    const { body } = await viewer.call('GET', `/api/watch/${id}`);
    const steps = Object.entries(body.steps);
    const line = steps.map(([name, step]) => `${name}: ${step.text || step.state}`).join(', ');
    if (line !== last && /Downloading|Loading|part/.test(line)) console.log(`      … ${line}`);
    last = line;
    if (body.status === 'ready' && !steps.some(([, step]) => ['waiting', 'running'].includes(step.state))) return body;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for processing: ${line}`);
    await sleep(1500);
  }
}

try {
  // -------------------------------------------------------------- accounts ---
  console.log('\nAccounts');
  const browser = client();
  check('a fresh server asks for setup', (await browser.call('GET', '/api/state')).body.setupNeeded === true);
  check('the library needs a sign-in', (await browser.call('GET', '/api/videos')).status === 401);
  check('setup needs the code from the terminal', (await browser.call('POST', '/api/setup', { code: 'nope', name: 'Owner', password: 'owner password' })).status === 403);
  check('short passwords are refused', (await browser.call('POST', '/api/setup', { code: 'test-setup', name: 'Owner', password: 'short' })).status === 400);
  const owner = await browser.call('POST', '/api/setup', { code: 'test-setup', name: 'Owner', password: 'owner password' });
  check('owner account is created and signed in', owner.status === 201 && /HttpOnly/.test(owner.headers.get('set-cookie') || ''));
  check('setup cannot be run twice', (await client().call('POST', '/api/setup', { code: 'test-setup', name: 'Other', password: 'other password' })).status === 409);

  const forged = client({ cookie: browser.state.cookie, origin: 'https://evil.example' });
  check('a request from another website is refused despite the cookie', (await forged.call('POST', '/api/invites')).status === 403);
  check('a wrong password is refused', (await client().call('POST', '/api/auth/login', { name: 'Owner', password: 'wrong password' })).status === 401);

  const login = await client().call('POST', '/api/auth/login', { name: 'owner', password: 'owner password', client: 'extension' });
  check('the extension signs in and gets a token', login.status === 200 && login.body.token?.length > 30);
  const extension = client({ token: login.body.token });

  const invite = await browser.call('POST', '/api/invites');
  check('the owner can create an invite link', invite.status === 201 && invite.body.url.startsWith(`${base}/join/`));
  const code = invite.body.url.split('/join/')[1];
  const memberBrowser = client();
  const joined = await memberBrowser.call('POST', '/api/join', { code, name: 'Member', password: 'member password' });
  check('an invited person can join', joined.status === 201 && joined.body.user.role === 'member');
  check('an invite works only once', (await client().call('POST', '/api/join', { code, name: 'Third', password: 'third password' })).status === 403);
  check('members cannot invite', (await memberBrowser.call('POST', '/api/invites')).status === 403);

  // ------------------------------------------- connecting the extension ---
  console.log('\nConnecting the extension without typing');
  {
    const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
    const pair = (who, body) => who.call('POST', '/api/pair', body);
    const exchange = async (secret, origin = `chrome-extension://${extensionId}`) => {
      const response = await fetch(`${base}/api/pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ code: secret }) });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    check('someone whose extension never signed in is told it is not connected', (await memberBrowser.call('GET', '/api/me')).body.extension.connected === false);
    check(
      'a connection code is only for someone signed in, on this server\'s own page',
      (await pair(client(), { extension: extensionId })).status === 401 && (await pair(forged, { extension: extensionId })).status === 403 && (await pair(extension, { extension: extensionId })).status === 403,
    );
    check('a code names the extension it is for, by its id', (await pair(browser, { extension: 'not an id' })).status === 400);
    const made = await pair(browser, { extension: extensionId });
    const fromWebsite = await exchange(made.body.code, 'https://evil.example');
    const afterThat = await exchange(made.body.code);
    const otherOne = await exchange((await pair(browser, { extension: 'ponmlkjihgfedcbaponmlkjihgfedcba' })).body.code);
    check(
      'a code works only from the extension it was made for, and a wrong try uses it up',
      made.status === 201 && made.body.code.length > 40 && made.body.expiresIn === 120 && fromWebsite.status === 403 && afterThat.status === 403 && otherOne.status === 403,
      `${fromWebsite.status} ${afterThat.status} ${otherOne.status}`,
    );
    const fresh = await pair(browser, { extension: extensionId });
    const traded = await exchange(fresh.body.code);
    const twice = await exchange(fresh.body.code);
    const paired = client({ token: traded.body?.token });
    check(
      'the extension trades the code for a token of its own, once',
      traded.status === 200 && traded.body.user.name === 'Owner' && !traded.body.user.pass && twice.status === 403 && (await paired.call('GET', '/api/me')).body.user.name === 'Owner',
    );
    // Junk from any page, sent where a code goes, uses up the limit for wrong codes, but never a right one.
    const junk = [];
    for (let index = 0; index < 61; index += 1) {
      junk.push((await fetch(`${base}/api/pair/exchange`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ code: `junk-${index}` }) })).status);
    }
    const afterJunk = await exchange((await pair(browser, { extension: extensionId })).body.code);
    check('wrong codes are limited, and a right code still works after any number of them', junk.at(-1) === 429 && afterJunk.status === 200, `${junk.at(-1)}, then ${afterJunk.status}`);
    check('the server then says the extension is connected, to that person only', (await browser.call('GET', '/api/me')).body.extension.connected === true && (await memberBrowser.call('GET', '/api/me')).body.extension.connected === false);
    const connectPage = await fetch(`${base}/connect?ext=${extensionId}&state=x`);
    check('the page that confirms the connection is served under the content policy', connectPage.ok && /script-src 'self'/.test(connectPage.headers.get('content-security-policy')) && (await connectPage.text()).includes('Connect this extension'));
  }

  // ---------------------------------------- the camera bubble: who may use it ---
  console.log('\nThe camera bubble over other apps: who may use it');
  {
    const extensionOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const memberToken = (await client().call('POST', '/api/auth/login', { name: 'Member', password: 'member password', client: 'extension' })).body.token;
    const bubble = async (method, { token, origin = extensionOrigin, headers = {} } = {}) => {
      const response = await fetch(`${base}/api/bubble`, {
        method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json', ...headers }, body: method === 'POST' ? '{}' : undefined,
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    const ownerCheck = await bubble('GET', { token: login.body.token });
    const ownerOpen = await bubble('POST', { token: login.body.token });
    check(
      'the owner\'s extension on this computer gets past every check (this test server has the bubble turned off, so it says so)',
      ownerCheck.body.available === false && /turned off/.test(ownerCheck.body.reason) && ownerOpen.status === 409,
      ownerCheck.body.reason,
    );
    const refused = {
      'signed out': await bubble('POST'),
      member: await bubble('POST', { token: memberToken }),
      'a website': await bubble('POST', { token: login.body.token, origin: base }),
      'an empty origin': await bubble('POST', { token: login.body.token, headers: { Origin: '' } }),
      'a browser cookie': await bubble('POST', { origin: base, headers: { Cookie: browser.state.cookie } }),
      'through a proxy': await bubble('POST', { token: login.body.token, headers: { 'X-Forwarded-For': '198.51.100.4' } }),
    };
    check(
      'everyone else is refused before anything starts',
      Object.values(refused).every((answer) => [401, 403].includes(answer.status)),
      Object.entries(refused).map(([who, answer]) => `${who}: ${answer.status}`).join(', '),
    );
    const memberCheck = await bubble('GET', { token: memberToken });
    check('a member is told only the owner may use it', memberCheck.body.available === false && /owns this server/.test(memberCheck.body.reason), memberCheck.body.reason);
    const checks = [];
    for (let index = 0; index < 305; index += 1) checks.push((await bubble('GET', { token: memberToken })).status);
    const ownerAfter = await bubble('GET', { token: login.body.token });
    check(
      'asking whether it is there is rate limited for those refused, and never for the owner because of them',
      checks.slice(0, 290).every((status) => status === 200) && checks.at(-1) === 429 && ownerAfter.status === 200 && ownerAfter.body.available === false,
      `${checks.filter((status) => status === 429).length} refused; owner ${ownerAfter.status}`,
    );
  }

  // Every sign-in runs a deliberately slow password check. A flood of them under made-up names must not stall the server.
  {
    const loadPage = async () => {
      const from = Date.now();
      const response = await fetch(`${base}/login`);
      await response.text();
      return Date.now() - from;
    };
    const flood = Array.from({ length: 400 }, () => client().call('POST', '/api/auth/login', { name: `n${crypto.randomBytes(6).toString('hex')}`, password: 'some password' }));
    const during = await loadPage();
    const answers = (await Promise.all(flood)).map((answer) => answer.status);
    const tally = answers.reduce((counts, status) => ({ ...counts, [status]: (counts[status] || 0) + 1 }), {});
    const again = [];
    for (let index = 0; index < 12; index += 1) again.push((await client().call('POST', '/api/auth/login', { name: 'Member', password: 'member password' })).status);
    check(
      'a flood of sign-ins under made-up names leaves pages loading at once: only a few passwords are checked at a time and the rest are turned away',
      during < 1500 && answers.every((status) => status === 401 || status === 429) && tally[429] > 300,
      `page took ${during} ms, answers ${JSON.stringify(tally)}`,
    );
    check('signing in often is never taken for guessing: only wrong passwords count towards a lockout', again.every((status) => status === 200), again.join(' '));
  }

  // ---------------------------------------------------------------- upload ---
  console.log('\nUpload and conversion');
  const created = await extension.call('POST', '/api/videos', { title: 'Recording – test' });
  const id = created.body.id;
  check('a video is created with a share link', created.status === 201 && created.body.watchUrl === `${base}/v/${id}`);
  const half = Math.floor(sampleBytes.length / 2);
  check('chunks out of order are refused', (await extension.call('PUT', `/api/videos/${id}/chunks/1`, sampleBytes.subarray(half), true)).status === 409);
  check("another person cannot add to someone's upload", (await memberBrowser.call('PUT', `/api/videos/${id}/chunks/0`, sampleBytes.subarray(0, half), true)).status === 404);
  await extension.call('PUT', `/api/videos/${id}/chunks/0`, sampleBytes.subarray(0, half), true);
  await extension.call('PUT', `/api/videos/${id}/chunks/0`, sampleBytes.subarray(0, half), true); // a retry must not duplicate
  await extension.call('PUT', `/api/videos/${id}/chunks/1`, sampleBytes.subarray(half), true);
  const done = await extension.call('POST', `/api/videos/${id}/complete`, { durationMs: Math.round(sampleSeconds * 1000) });
  check('upload completes', done.status === 200);

  const anonymous = client();
  const started = Date.now();
  let view = await settle(extension, id);
  console.log(`      processing took ${Math.round((Date.now() - started) / 1000)} s for a ${Math.round(sampleSeconds)} s video`);
  check('conversion finished', view.steps.video.state === 'done', JSON.stringify(view.steps.video));
  const mp4 = path.join(OUT, 'video.mp4');
  fs.writeFileSync(mp4, Buffer.from(await (await fetch(base + view.sources.mp4)).arrayBuffer()));
  let info = probe(mp4);
  check(
    'MP4 is H.264 + AAC with the full length',
    info.video?.codec_name === 'h264' && info.audio?.codec_name === 'aac' && Math.abs(info.duration - sampleSeconds) < 0.5,
    `${info.video?.codec_name} + ${info.audio?.codec_name}, ${info.duration}s of ${sampleSeconds}s`,
  );
  check('MP4 starts with its index so it can seek at once', fs.readFileSync(mp4).subarray(0, 4096).includes('moov'));
  check('thumbnail exists', (await fetch(base + view.poster)).headers.get('content-type') === 'image/jpeg');
  const download = await fetch(base + view.download);
  check('download is offered as an MP4 file', /attachment; filename=".+\.mp4"/.test(download.headers.get('content-disposition') || ''));
  await download.arrayBuffer();
  check('anyone with the link can watch', (await anonymous.call('GET', `/api/watch/${id}`)).body.isOwner === false);
  check('viewers do not receive editing details', (await anonymous.call('GET', `/api/watch/${id}`)).body.editor === undefined);
  const page = await fetch(`${base}/v/${id}`);
  check('watch page is served with a strict content policy', page.ok && /script-src 'self'/.test(page.headers.get('content-security-policy') || ''));
  check("another person cannot rename or delete someone's video",
    (await memberBrowser.call('PATCH', `/api/videos/${id}`, { title: 'Mine now' })).status === 404 &&
    (await memberBrowser.call('DELETE', `/api/videos/${id}`)).status === 404);
  check("a member's library does not list other people's videos", (await memberBrowser.call('GET', '/api/videos')).body.videos.length === 0);

  // An upload that is really a DASH manifest would have ffmpeg read whatever file or address it names.
  {
    const asked = [];
    const inside = http.createServer((req, res) => {
      asked.push(req.url);
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => inside.listen(0, '127.0.0.1', resolve));
    const manifest = (address) =>
      '<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT1S">' +
      `<Period><AdaptationSet mimeType="video/webm"><Representation id="1" bandwidth="1000" width="320" height="240"><BaseURL>${address}</BaseURL></Representation></AdaptationSet></Period></MPD>\n`;
    const toFile = manifest(`file://${silent}`);
    const toNetwork = manifest(`http://127.0.0.1:${inside.address().port}/internal?x=1`);
    const fake = await memberBrowser.call('POST', '/api/videos', { title: 'Not a recording' });
    await memberBrowser.call('PUT', `/api/videos/${fake.body.id}/chunks/0`, Buffer.from(toFile), true);
    const refused = await memberBrowser.call('POST', `/api/videos/${fake.body.id}/complete`, { durationMs: 4000 });
    await memberBrowser.call('DELETE', `/api/videos/${fake.body.id}`);
    // Behind that refusal, ffmpeg itself reads a recording only as WebM and opens no addresses.
    const dir = path.join(OUT, 'manifests');
    fs.mkdirSync(dir, { recursive: true });
    // The module notes its runs in the data folder it is given, never the project's own.
    const kept = { DATA_DIR: process.env.DATA_DIR, TAPECAST_NO_ENV_FILE: process.env.TAPECAST_NO_ENV_FILE };
    Object.assign(process.env, { DATA_DIR: dir, TAPECAST_NO_ENV_FILE: '1' });
    const media = await import('../server/lib/media.mjs');
    for (const [name, value] of Object.entries(kept)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const read = [];
    for (const [name, text] of [['file', toFile], ['network', toNetwork]]) {
      const file = path.join(dir, `${name}.webm`);
      fs.writeFileSync(file, text);
      read.push((await media.probe(file)).hasVideo);
      read.push(await media.toMp4(file, path.join(dir, `${name}.mp4`), { hasAudio: false }).then(() => true, () => false));
    }
    inside.close();
    check(
      'an upload that is not a WebM recording is refused, and ffmpeg reads a recording only as WebM, never opening the files or addresses inside it',
      refused.status === 400 && read.every((made) => made === false) && asked.length === 0,
      `${refused.status} ${JSON.stringify(read)} ${JSON.stringify(asked)}`,
    );
  }

  // -------------------------------------------------------------------- AI ---
  if (AI) {
    console.log('\nTranscript, title, summary, chapters (all on this machine)');
    const text = view.cues.map((cue) => cue.text).join(' ');
    check('transcript step finished', view.steps.transcript.state === 'done', JSON.stringify(view.steps.transcript));
    if (!custom) check('transcript has the spoken words', /ask not what your country can do for you/i.test(text), text.slice(0, 160));
    else check('transcript has text', text.length > 40, text.slice(0, 160));
    check('caption lines are timed and in order', view.cues.every((cue, index) => cue.end >= cue.start && (index === 0 || cue.start >= view.cues[index - 1].start)));
    const vtt = await (await fetch(base + view.captions)).text();
    check('captions are served as WebVTT', vtt.startsWith('WEBVTT') && /\d\d:\d\d:\d\d\.\d{3} --> /.test(vtt));
    check('describe step finished', view.steps.describe.state === 'done', JSON.stringify(view.steps.describe));
    check('title was written from the transcript', view.titleSource === 'ai' && view.title.length > 3 && view.title !== 'Recording – test', view.title);
    check('summary was written', view.summary.length > 30, view.summary);
    if (sampleSeconds >= 60) {
      const starts = view.chapters.map((chapter) => chapter.start);
      check('chapters start at zero, in order, inside the video',
        starts.length >= 2 && starts[0] === 0 && starts.every((start, index) => start < sampleSeconds && (index === 0 || start > starts[index - 1])),
        JSON.stringify(view.chapters));
    }
    console.log(`      title:   ${view.title}`);
    console.log(`      summary: ${view.summary}`);
    if (view.chapters.length) console.log(`      chapters: ${view.chapters.map((chapter) => `${Math.round(chapter.start)}s ${chapter.title}`).join(' | ')}`);
    const word = custom ? view.cues[0].text.split(/\s+/).find((part) => part.length > 4).replace(/\W/g, '') : 'country';
    check('search finds a video by what was said in it', (await extension.call('GET', `/api/videos?q=${encodeURIComponent(word)}`)).body.videos.some((item) => item.id === id), word);
    check('search finds nothing for other words', (await extension.call('GET', '/api/videos?q=zebracrossing')).body.videos.length === 0);

    await extension.call('PATCH', `/api/videos/${id}`, { title: 'My own title' });
    await extension.call('POST', `/api/videos/${id}/regenerate`);
    view = await settle(extension, id);
    check('redoing the AI keeps a title the person typed', view.title === 'My own title' && view.steps.describe.state === 'done', view.title);
  }

  // ----------------------------------------------------------------- views ---
  console.log('\nViews and insights');
  const dur = view.durationMs / 1000;
  const watchUrl = `/api/watch/${id}`;
  // Reports carry no cookie: the signed token is all the server gets.
  const beat = (token, ranges, video = id) => client().call('POST', `/api/watch/${video}/heartbeat`, { view: token, ranges });
  const insightsOf = async () => (await browser.call('GET', `/api/videos/${id}/insights`)).body;
  const second = (await extension.call('POST', '/api/videos', { title: 'Second video' })).body.id;
  await extension.call('PUT', `/api/videos/${second}/chunks/0`, sampleBytes.subarray(0, 100_000), true);

  const guestA = client();
  const firstVisit = await guestA.call('GET', watchUrl);
  const tokenA = firstVisit.body.viewToken;
  const viewerCookie = firstVisit.headers.get('set-cookie') || '';
  check(
    'the watch API gives a view token and a long-lived viewer cookie',
    typeof tokenA === 'string' && /^tc_viewer=[\w-]{32,}; .*HttpOnly; SameSite=Lax; Max-Age=31536000/.test(viewerCookie),
    viewerCookie.replace(/=[\w-]+/, '=…'),
  );
  check('a browser that has the cookie is not given another', !(await guestA.call('GET', watchUrl)).headers.get('set-cookie'));
  check('a report without a token is refused', (await beat(undefined, [[0, 3]])).status === 401);
  const [tokenBody, tokenSignature] = tokenA.split('.');
  const forgedBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(tokenBody, 'base64url')), u: 1 })).toString('base64url');
  check('a token that was changed is refused', (await beat(`${forgedBody}.${tokenSignature}`, [[0, 3]])).status === 401 && (await beat(`${tokenBody}.${'A'.repeat(tokenSignature.length)}`, [[0, 3]])).status === 401);
  check('a token for another video is refused', (await beat((await client().call('GET', `/api/watch/${second}`)).body.viewToken, [[0, 3]])).status === 401);
  check('a report is accepted from the token alone, without cookies', (await beat(tokenA, [[0, 3]])).status === 200);
  let stats = await insightsOf();
  check('three seconds of playing is not a view yet', stats.views === 0 && stats.people.length === 0, JSON.stringify(stats));
  await beat(tokenA, [[3, 6.5], [5, 3], ['x', 2], [1, 2, 3], null, [-4, 1]]);
  stats = await insightsOf();
  check(
    'after five seconds it is a view; malformed ranges are dropped',
    stats.views === 1 && stats.viewers === 1 && Math.abs(stats.people[0].watchedSeconds - 6.5) < 0.05 && stats.people[0].name === null && !stats.people[0].finished,
    JSON.stringify(stats.people),
  );

  const guestB = client();
  const tokenB = (await guestB.call('GET', watchUrl)).body.viewToken;
  if (dur > 22) {
    await beat(tokenB, [[0, dur + 500]]);
    check('more video than could have been played in the time is ignored', (await insightsOf()).views === 1);
  }
  for (let from = 0; from < dur; from += 15) await beat(tokenB, [[from, from + 15]]);
  stats = await insightsOf();
  check(
    'a second viewer who plays it all has finished it; times past the end are clipped',
    stats.views === 2 && stats.viewers === 2 && stats.people[0].finished && stats.people[0].share === 1 && Math.abs(stats.completionRate - 0.5) < 0.01,
    JSON.stringify(stats.people),
  );
  check('the average share watched is reported', Math.abs(stats.averageShare - (1 + 6.5 / dur) / 2) < 0.02, String(stats.averageShare));
  const curve = stats.retention;
  check(
    'the retention curve has at most 100 slices and shows where viewers stopped',
    curve.seen.length <= 100 && curve.seen.length >= Math.min(100, Math.floor(dur)) && curve.viewers === 2 && curve.seen[0] === 2 && curve.seen[Math.floor((3 / dur) * curve.seen.length)] === 2 && curve.seen.at(-1) === 1,
    JSON.stringify(curve),
  );

  const ownerVisit = (await browser.call('GET', watchUrl)).body;
  check('the watch API says who is signed in', ownerVisit.me?.name === 'Owner' && firstVisit.body.me === null);
  check("the owner's own plays are accepted and never counted", (await beat(ownerVisit.viewToken, [[0, 12]])).status === 200 && (await insightsOf()).views === 2);
  await beat((await memberBrowser.call('GET', watchUrl)).body.viewToken, [[0, 8]]);
  stats = await insightsOf();
  check('a member who watches is listed by name, a guest is not named', stats.views === 3 && stats.people[0].name === 'Member' && stats.people[1].name === null, JSON.stringify(stats.people));

  check('the same viewer coming back soon continues the same view', (await beat((await guestA.call('GET', watchUrl)).body.viewToken, [[6.5, 7]])).status === 200 && (await insightsOf()).views === 3);
  // Thirty quiet minutes later (the clock is turned back in the database) ...
  sql(DATA, 'UPDATE views SET last_seen = last_seen - ? WHERE video_id = ?', 31 * 60 * 1000, id);
  await beat((await guestA.call('GET', watchUrl)).body.viewToken, [[0, 6]]);
  stats = await insightsOf();
  check('a viewer who returns after a long gap starts a new view but is still one viewer', stats.views === 4 && stats.viewers === 3, `${stats.views} views, ${stats.viewers} viewers`);
  const late = await beat(tokenA, [[6, 8]]);
  check('a page left open across the gap joins the current view and is handed its token', late.status === 200 && typeof late.body.viewToken === 'string' && (await insightsOf()).views === 4);

  check('insights are for the owner only', (await client().call('GET', `/api/videos/${id}/insights`)).status === 401 && (await memberBrowser.call('GET', `/api/videos/${id}/insights`)).status === 404);
  check('no network address is kept with a view', !sql(DATA, 'PRAGMA table_info(views)').some((column) => /ip|addr|agent/i.test(column.name)));
  check('a report with too many ranges is refused', (await beat(tokenB, Array.from({ length: 61 }, (_, index) => [index, index + 0.5]))).status === 400);
  check('an oversized report is refused', (await beat(tokenB, [[0, 1]].concat(Array.from({ length: 20 }, () => 'x'.repeat(1000))))).status === 413);
  const eager = (await client().call('GET', watchUrl)).body.viewToken;
  let lastBeat = null;
  for (let index = 0; index < 61; index += 1) lastBeat = await beat(eager, []);
  check('reports that come too fast are refused', lastBeat.status === 429);

  // -------------------------------------------------------------- comments ---
  console.log('\nComments');
  const commentsUrl = `/api/watch/${id}/comments`;
  const feedOf = async (who) => (await who.call('GET', commentsUrl)).body;
  const post = (who, body) => who.call('POST', commentsUrl, body);
  const edit = (who, commentId, text) => who.call('PATCH', `${commentsUrl}/${commentId}`, { text });
  const remove = (who, commentId) => who.call('DELETE', `${commentsUrl}/${commentId}`);
  const react = (who, body, video = id) => who.call('POST', `/api/watch/${video}/reactions`, body);
  const setComments = (who, value) => who.call('PATCH', `/api/videos/${id}`, { comments: value });

  let feed = await feedOf(client());
  check('a video starts open to comments from anyone, with none yet', feed.comments.length === 0 && firstVisit.body.comments === 'anyone' && firstVisit.body.canComment === true);
  check('asking again with the same revision sends nothing', (await client().call('GET', `${commentsUrl}?since=${encodeURIComponent(feed.rev)}`)).body.unchanged === true);
  check('a guest must give a name', (await post(guestA, { text: 'Hello' })).status === 400);
  check('a guest name over 40 characters is refused', (await post(guestA, { text: 'Hello', name: 'x'.repeat(41) })).status === 400);
  check('an empty comment is refused', (await post(guestA, { text: '  \n ', name: 'Gus' })).status === 400);
  check('a comment over 2000 characters is refused', (await post(guestA, { text: 'x'.repeat(2001), name: 'Gus' })).status === 400);
  check('a time that is not a number is refused', (await post(guestA, { text: 'Hi', name: 'Gus', at: 'soon' })).status === 400);
  const offSite = client({ cookie: guestA.state.cookie, origin: 'https://evil.example' });
  check('a comment sent from another website is refused', (await post(offSite, { text: 'Hi', name: 'Gus' })).status === 403);

  const markup = 'Look at this <img src=x onerror=alert(1)> https://example.com/a?b=1';
  const byGuest = (await post(guestA, { text: markup, name: '  Gus   Guest ', at: 5 })).body.comment;
  check(
    'a guest can comment with a name and the video time; the text is kept as plain text',
    byGuest?.author === 'Gus Guest' && byGuest.guest === true && byGuest.at === 5 && byGuest.text === markup && byGuest.canDelete === true && byGuest.canEdit === false,
    JSON.stringify(byGuest),
  );
  const stored = sql(DATA, 'SELECT guest_key FROM comments WHERE id = ?', byGuest.id)[0].guest_key;
  const viewerSecret = guestA.state.cookie.split('=')[1];
  check(
    'only a hash of the viewer cookie is stored',
    stored.length > 20 && !stored.includes(viewerSecret) && !['tapecast.db', 'tapecast.db-wal'].some((file) => fs.readFileSync(path.join(DATA, file)).includes(viewerSecret)),
  );
  const byMember = (await post(memberBrowser, { text: 'From a member', at: dur + 100, name: 'Someone else' })).body.comment;
  check(
    'a member comments under their account name; a time past the end is pulled back',
    byMember?.author === 'Member' && byMember.guest === false && Math.abs(byMember.at - dur) < 0.01 && byMember.canEdit === true,
    JSON.stringify(byMember),
  );
  const byOwner = (await post(browser, { text: 'Thanks!', parentId: byMember.id })).body.comment;
  const nested = (await post(guestA, { text: 'Me too', name: 'Gus Guest', parentId: byOwner.id })).body.comment;
  check('replies go one level deep', byOwner.parentId === byMember.id && nested.parentId === byMember.id && byOwner.byOwner === true && byOwner.at === null);
  check('a reply to a comment that does not exist is refused', (await post(browser, { text: 'Hello?', parentId: 999999 })).status === 404);
  const byExtension = await post(extension, { text: 'Sent with the extension token' });
  check('the extension token can comment without a browser', byExtension.status === 201 && byExtension.body.comment.author === 'Owner');
  await remove(extension, byExtension.body.comment.id);

  check('a member can edit their own comment', (await edit(memberBrowser, byMember.id, 'From a member, edited')).body.comment?.edited === true);
  check(
    'nobody else can edit it, not even the video owner',
    (await edit(browser, byMember.id, 'Changed')).status === 403 && (await edit(guestA, byMember.id, 'Changed')).status === 403 && (await edit(client(), byMember.id, 'Changed')).status === 403,
  );
  check('guests cannot edit, only delete', (await edit(guestA, byGuest.id, 'Changed')).status === 403);
  check('an edit cannot empty a comment', (await edit(memberBrowser, byMember.id, ' ')).status === 400);
  feed = await feedOf(guestB);
  check('everyone sees the comments; other people see no edit or delete on them', feed.comments.length === 4 && feed.comments.every((comment) => !comment.canDelete && !comment.canEdit));
  feed = await feedOf(browser);
  check('the video owner may delete every comment but edit only their own', feed.comments.every((comment) => comment.canDelete && comment.canEdit === (comment.author === 'Owner')));

  check(
    "nobody else can delete a guest's comment",
    (await remove(guestB, byGuest.id)).status === 403 && (await remove(client(), byGuest.id)).status === 403 && (await remove(memberBrowser, byGuest.id)).status === 403,
  );
  check('a delete sent from another website is refused', (await remove(offSite, byGuest.id)).status === 403);
  check('a guest can delete their own comment from the same browser', (await remove(guestA, nested.id)).status === 200);
  check('the video owner can delete any comment', (await remove(browser, byMember.id)).status === 200);
  feed = await feedOf(client());
  const placeholder = feed.comments.find((comment) => comment.id === byMember.id);
  check(
    'a deleted comment that has replies leaves a placeholder and keeps the replies',
    placeholder?.deleted === true && placeholder.text === '' && placeholder.author === '' && feed.comments.some((comment) => comment.id === byOwner.id),
    JSON.stringify(placeholder),
  );
  await remove(browser, byOwner.id);
  feed = await feedOf(client());
  check('the placeholder goes when its last reply is deleted', feed.comments.length === 1 && feed.comments[0].id === byGuest.id, JSON.stringify(feed.comments.map((comment) => comment.id)));
  check('a comment that is gone cannot be deleted again', (await remove(browser, byMember.id)).status === 404);

  // These two stay for the checks further down.
  const keeper = (await post(memberBrowser, { text: 'This one stays', at: 5 })).body.comment;
  const answer = (await post(browser, { text: 'Answering the member', parentId: keeper.id })).body.comment;

  check('only the owner can change who may comment', (await setComments(memberBrowser, 'off')).status === 404 && (await setComments(client(), 'off')).status === 401);
  check('an unknown comments setting is refused', (await setComments(browser, 'everyone')).status === 400);
  await setComments(browser, 'members');
  check(
    'with members only, guests cannot comment or react',
    (await post(guestA, { text: 'Hi', name: 'Gus' })).status === 401 && (await react(guestA, { emoji: '👍', at: 1 })).status === 401 && (await guestA.call('GET', watchUrl)).body.canComment === false,
  );
  const membersOnly = await post(memberBrowser, { text: 'Members only' });
  check('members still can, and guests can still read', membersOnly.status === 201 && (await feedOf(client())).comments.length === 4);
  await setComments(browser, 'off');
  check('with comments off nothing is accepted, even from the owner', (await post(memberBrowser, { text: 'Hi' })).status === 403 && (await react(browser, { emoji: '👍', at: 1 })).status === 403);
  feed = await feedOf(browser);
  check('with comments off nothing is shown', feed.comments.length === 0 && Object.keys(feed.reactions.counts).length === 0 && (await client().call('GET', watchUrl)).body.comments === 'off');
  await setComments(browser, 'anyone');
  check('turning comments back on brings the earlier ones back', (await feedOf(client())).comments.length === 4);

  const chatty = client();
  let lastPost = null;
  for (let index = 0; index < 7; index += 1) lastPost = await post(chatty, { text: `Again ${index}`, name: 'Chatty' });
  check('a guest who posts too fast is slowed down', lastPost.status === 429 && (await feedOf(client())).comments.length === 10);

  // ------------------------------------------------------------- reactions ---
  console.log('\nReactions');
  check('the watch API lists the reactions on offer', firstVisit.body.reactions.join(' ') === '👍 ❤️ 😂 😮 🎉 👏');
  check('an emoji outside the set is refused', (await react(guestA, { emoji: '💩', at: 1 })).status === 400);
  check('a reaction needs a time', (await react(guestA, { emoji: '👍' })).status === 400 && (await react(guestA, { emoji: '👍', at: -3 })).status === 400);
  check('a reaction sent from another website is refused', (await react(offSite, { emoji: '👍', at: 1 })).status === 403);
  check('a guest can react at a moment of the video', (await react(guestA, { emoji: '👍', at: 4 })).status === 201);
  await react(memberBrowser, { emoji: '🎉', at: 9999 });
  feed = await feedOf(client());
  check(
    'reactions are counted and placed on the timeline, inside the video',
    feed.reactions.counts['👍'] === 1 && feed.reactions.counts['🎉'] === 1 && feed.reactions.marks.some((mark) => mark.emoji === '👍' && mark.at === 4) && feed.reactions.marks.some((mark) => mark.emoji === '🎉' && Math.abs(mark.at - dur) < 0.01),
    JSON.stringify(feed.reactions),
  );
  let lastReaction = null;
  for (let index = 0; index < 50; index += 1) lastReaction = await react(memberBrowser, { emoji: '👏', at: index % 20 });
  feed = await feedOf(client());
  check('each viewer has 50 reactions per video', lastReaction.status === 409 && feed.reactions.counts['👏'] === 49, `${lastReaction.status}, ${feed.reactions.counts['👏']}`);
  for (let index = 0; index < 11; index += 1) lastReaction = await react(memberBrowser, { emoji: '👍', at: 0 }, second);
  check('reacting very fast is slowed down', lastReaction.status === 429);

  // -------------------------------------------------------------- activity ---
  console.log('\nActivity');
  check('the activity feed needs a sign-in', (await client().call('GET', '/api/activity')).status === 401 && (await client().call('GET', '/api/activity/unread')).status === 401);
  const ownerFeed = (await browser.call('GET', '/api/activity')).body;
  const about = (items, kind) => items.filter((item) => item.kind === kind && item.videoId === id);
  check(
    'the owner hears about a comment: who wrote it, on which video, at what time',
    about(ownerFeed.items, 'comment').some((item) => item.actor === 'Gus Guest' && item.guest && item.at === 5 && item.title === view.title && item.detail === markup && item.commentId === byGuest.id),
    JSON.stringify(about(ownerFeed.items, 'comment')[0]),
  );
  const run = about(ownerFeed.items, 'reaction').filter((item) => item.actor === 'Member');
  check('a run of reactions from one viewer is one item', run.length === 1 && run[0].count === 50 && run[0].detail === '🎉 👏', JSON.stringify(run));
  check(
    'new viewers and people who finish are reported once each',
    about(ownerFeed.items, 'finished').length === 1 && about(ownerFeed.items, 'view').length === 2 && about(ownerFeed.items, 'view').some((item) => item.actor === 'Member' && !item.guest),
    JSON.stringify([...about(ownerFeed.items, 'finished'), ...about(ownerFeed.items, 'view')].map((item) => `${item.kind} ${item.actor}`)),
  );
  check("the owner's own comments, reactions and plays make no items", !ownerFeed.items.some((item) => item.actor === 'Owner'));
  check('items about a deleted comment are gone', !ownerFeed.items.some((item) => item.detail === 'Me too' || item.commentId === byMember.id));
  const memberFeed = (await memberBrowser.call('GET', '/api/activity')).body;
  check(
    "a member hears about a reply to their comment on someone else's video, and nothing else",
    memberFeed.items.length === 1 && memberFeed.items[0].kind === 'reply' && memberFeed.items[0].actor === 'Owner' && memberFeed.items[0].videoId === id && memberFeed.items[0].commentId === answer.id && memberFeed.unread === 1,
    JSON.stringify(memberFeed.items),
  );
  const unread = ownerFeed.unread;
  check('unread items are counted', unread > 5 && unread === ownerFeed.items.filter((item) => !item.read).length && (await browser.call('GET', '/api/activity/unread')).body.unread === unread);
  const forgedRead = client({ cookie: browser.state.cookie, origin: 'https://evil.example' });
  check('marking as read from another website is refused', (await forgedRead.call('POST', '/api/activity/read', {})).status === 403);
  check('one item can be marked as read', (await browser.call('POST', '/api/activity/read', { id: ownerFeed.items[0].id })).body.unread === unread - 1);
  check(
    "one person cannot mark another's items",
    (await memberBrowser.call('POST', '/api/activity/read', { id: ownerFeed.items[1].id })).body.unread === 1 && (await browser.call('GET', '/api/activity/unread')).body.unread === unread - 1,
  );
  const allRead = await browser.call('POST', '/api/activity/read', {});
  check('everything can be marked as read', allRead.body.unread === 0 && (await browser.call('GET', '/api/activity')).body.items.every((item) => item.read));

  const card = (await browser.call('GET', '/api/videos')).body.videos.find((item) => item.id === id);
  check('library cards carry view and comment counts', card.views === 4 && card.comments === 10, `${card.views} views, ${card.comments} comments`);

  // --------------------------------------------------------------- editing ---
  console.log('\nEditing');
  const before = view.durationMs / 1000;
  const request = { trimStart: 1, removeSilences: AI, removeFillers: AI };
  const plan = (await extension.call('POST', `/api/videos/${id}/edit?preview=1`, request)).body;
  if (AI && !custom) check('the long pause was found', plan.removedSeconds > 3 && plan.removedSeconds < 5.5, JSON.stringify(plan));
  check('removing everything is refused', (await extension.call('POST', `/api/videos/${id}/edit`, { trimStart: before - 0.1 })).status === 400);
  const openedBeforeEdit = (await client().call('GET', watchUrl)).body.viewToken;
  check('applying an edit is accepted', (await extension.call('POST', `/api/videos/${id}/edit`, request)).status === 202);
  view = await settle(extension, id);
  check('the edit was applied', view.edited === true && view.steps.edit.state === 'done', JSON.stringify(view.steps.edit));
  // The first second was trimmed away, so what was at 0:05 is now at 0:04.
  const moved = (await feedOf(client())).comments.find((comment) => comment.id === keeper.id);
  check('comment and reaction times move with the edit', custom ? moved.at < 5 : Math.abs(moved.at - 4) < 0.05, String(moved.at));
  stats = await insightsOf();
  check(
    'viewing numbers survive the edit and the curve follows the new cut',
    stats.views === 4 && stats.viewers === 3 && stats.retention.seen[0] === 3 && stats.retention.seen.length === Math.min(100, Math.round(view.durationMs / 1000)),
    JSON.stringify(stats.retention),
  );
  check('a report from a page opened before the edit is refused, so old times are not misread', (await beat(openedBeforeEdit, [[0, 2]])).status === 409);
  const edited = path.join(OUT, 'edited.mp4');
  fs.writeFileSync(edited, Buffer.from(await (await fetch(base + view.sources.mp4)).arrayBuffer()));
  info = probe(edited);
  check('the edited video is shorter by what the preview promised',
    Math.abs(info.duration - plan.remainingSeconds) < 0.4 && info.duration < before - 0.5,
    `${info.duration}s, promised ${plan.remainingSeconds}s, was ${before}s`);
  check('the edited video still has sound', !!info.audio);
  if (AI) check('transcript times moved with the cuts', view.cues.length > 0 && view.cues.at(-1).start < info.duration, `${view.cues.at(-1)?.start}`);
  check('restoring is accepted', (await extension.call('DELETE', `/api/videos/${id}/edit`)).status === 200);
  view = (await extension.call('GET', `/api/watch/${id}`)).body;
  check('the full recording is back', view.edited === false && Math.abs(view.durationMs / 1000 - before) < 0.05, `${view.durationMs}`);
  check('comment times are back where they were', (await feedOf(client())).comments.find((comment) => comment.id === keeper.id).at === 5);
  // A second edit applied while the first is still being made replaces it, rather than being dropped.
  const firstAsked = await extension.call('POST', `/api/videos/${id}/edit`, { trimStart: 1 });
  const secondAsked = await extension.call('POST', `/api/videos/${id}/edit`, { trimStart: 2 });
  view = await settle(extension, id);
  check(
    'an edit applied while another is being made is the one that ends up in place',
    firstAsked.status === 202 && secondAsked.status === 202 && view.steps.edit.state === 'done' && view.editor.current?.trimStart === 2 && Math.abs(view.durationMs / 1000 - (before - 2)) < 0.2,
    `${JSON.stringify(view.editor.current)}, ${view.durationMs} ms of ${before} s`,
  );
  await extension.call('DELETE', `/api/videos/${id}/edit`);
  view = (await extension.call('GET', `/api/watch/${id}`)).body;

  // --------------------------------------------------------------- sharing ---
  console.log('\nSharing: who can watch');
  const teammate = client();
  const teammateInvite = (await browser.call('POST', '/api/invites')).body.url.split('/join/')[1];
  await teammate.call('POST', '/api/join', { code: teammateInvite, name: 'Teammate', password: 'teammate password' });
  const shareTitle = 'Plans for "next" <quarter>';
  const share = (await extension.call('POST', '/api/videos', { title: shareTitle })).body.id;
  await extension.call('PUT', `/api/videos/${share}/chunks/0`, fs.readFileSync(silent), true);
  await extension.call('POST', `/api/videos/${share}/complete`, { durationMs: SILENT_SECONDS * 1000 });
  await settle(extension, share);
  // The recording has no sound, so its transcript is put there by hand: two sentences with a pause between them.
  const said = [['These', 'are', 'the', 'secret', 'plans.'], ['We', 'begin', 'with', 'numbers.']].flatMap((words, line) =>
    words.map((text, index) => ({ start: 0.5 + line * 4.5 + index * 0.4, end: 0.8 + line * 4.5 + index * 0.4, text: ` ${text}` })));
  fs.writeFileSync(path.join(DATA, 'videos', share, 'transcript.json'), JSON.stringify({ words: said }));

  const shareWatch = `/api/watch/${share}`;
  const sharePatch = (body, who = browser) => who.call('PATCH', `/api/videos/${share}`, body);
  const shareInsights = async () => (await browser.call('GET', `/api/videos/${share}/insights`)).body;
  const offSiteOwner = () => client({ cookie: browser.state.cookie, origin: 'https://evil.example' });
  const statusOf = async (url, headers) => {
    const response = await fetch(base + url, { headers });
    await response.arrayBuffer();
    return response.status;
  };
  const statusesOf = async (urls) => {
    const out = [];
    for (const url of urls) out.push(await statusOf(url));
    return out.join(' ');
  };
  await sharePatch({ summary: 'Summary only for people who may watch.' });

  let mine = (await browser.call('GET', shareWatch)).body;
  let theirs = (await client().call('GET', shareWatch)).body;
  check(
    'a new video is open to anyone with the link, and can be downloaded and embedded',
    JSON.stringify(mine.sharing) === JSON.stringify({ visibility: 'link', hasPassword: false, allowDownload: true, allowEmbed: true, customThumbnail: false }) &&
      theirs.access === 'ok' && theirs.sharing === undefined && theirs.link === `${base}/v/${share}` && theirs.embed === `${base}/embed/${share}` && theirs.cta === null,
    JSON.stringify(mine.sharing),
  );
  check(
    'its file addresses are the plain ones, with nothing in them that runs out',
    theirs.sources.mp4 === `/media/${share}/video.mp4?v=${theirs.version}` && theirs.sources.webm === `/media/${share}/source.webm?v=${theirs.version}` &&
      theirs.poster === `/media/${share}/thumb.jpg?v=${theirs.version}` && theirs.captions === `/media/${share}/captions.vtt?v=${theirs.version}` &&
      theirs.download === `/media/${share}/download` && theirs.mediaExpiresIn === null,
    JSON.stringify([theirs.sources, theirs.poster, theirs.captions, theirs.download, theirs.mediaExpiresIn]),
  );

  const textFile = await fetch(base + theirs.transcripts.text);
  const asText = await textFile.text();
  check(
    'the transcript downloads as plain text, named after the video',
    textFile.headers.get('content-type') === 'text/plain; charset=utf-8' && (textFile.headers.get('content-disposition') || '').startsWith('attachment; filename="Plans for next quarter.txt"') &&
      asText === 'These are the secret plans.\n\nWe begin with numbers.\n',
    JSON.stringify([textFile.headers.get('content-disposition'), asText]),
  );
  const srtFile = await fetch(base + theirs.transcripts.srt);
  const asSrt = await srtFile.text();
  check(
    'the transcript downloads as subtitles (.srt)',
    srtFile.headers.get('content-type') === 'application/x-subrip; charset=utf-8' && (srtFile.headers.get('content-disposition') || '').startsWith('attachment; filename="Plans for next quarter.srt"') &&
      asSrt.startsWith('1\r\n00:00:00,500 --> ') && asSrt.includes('\r\nThese are the secret plans.\r\n\r\n2\r\n00:00:05,000 --> ') && asSrt.endsWith('We begin with numbers.\r\n'),
    JSON.stringify([srtFile.headers.get('content-disposition'), asSrt]),
  );

  check(
    'only the owner can change who can watch',
    (await sharePatch({ visibility: 'private' }, teammate)).status === 404 && (await sharePatch({ visibility: 'private' }, client())).status === 401 &&
      (await sharePatch({ visibility: 'private' }, offSiteOwner())).status === 403 && (await browser.call('GET', shareWatch)).body.sharing.visibility === 'link',
  );
  check('an unknown choice of who can watch is refused', (await sharePatch({ visibility: 'public' })).status === 400);
  check(
    'password protection needs a password of at least 6 characters',
    (await sharePatch({ visibility: 'password' })).status === 400 && (await sharePatch({ visibility: 'password', password: '12345' })).status === 400 &&
      (await sharePatch({ visibility: 'password', password: 7654321 })).status === 400 && (await browser.call('GET', shareWatch)).body.sharing.visibility === 'link',
  );
  check('a switch is either on or off', (await sharePatch({ allowDownload: 'no' })).status === 400 && (await sharePatch({ allowEmbed: 1 })).status === 400);

  // ---- the button, set before the round below so that pressing it can be tried too
  const badButtons = [
    { label: 'x'.repeat(41), url: 'https://example.com' },
    { label: 'Go', url: 'javascript:alert(1)' },
    { label: 'Go', url: 'data:text/html,hello' },
    { label: 'Go', url: 'ftp://example.com/file' },
    { label: 'Go', url: 'example.com' },
    { label: 'Go', url: '' },
    { label: '', url: 'https://example.com' },
    { label: 'Go', url: `https://example.com/${'x'.repeat(2000)}` },
  ];
  const buttonAnswers = [];
  for (const cta of badButtons) buttonAnswers.push((await sharePatch({ cta })).status);
  check(
    'a button needs a label of at most 40 characters and an http or https address',
    buttonAnswers.every((status) => status === 400) && (await client().call('GET', shareWatch)).body.cta === null && (await sharePatch({ cta: { label: 'x'.repeat(40), url: 'http://example.com' } })).status === 200,
    buttonAnswers.join(' '),
  );
  check('only the owner can set the button', (await sharePatch({ cta: { label: 'Mine', url: 'https://example.com' } }, teammate)).status === 404);
  await sharePatch({ cta: { label: '  Book   a call ', url: 'https://example.com/book?x=1' } });
  theirs = (await client().call('GET', shareWatch)).body;
  check('viewers get the button: its label tidied, its address as given', theirs.cta?.label === 'Book a call' && theirs.cta.url === 'https://example.com/book?x=1', JSON.stringify(theirs.cta));

  // ---- every way of sharing, against every kind of visitor, on every route
  const FILES = ['video.mp4', 'source.webm', 'thumb.jpg', 'captions.vtt', 'transcript.txt', 'transcript.srt', 'download'];
  /** Everything a visitor can try on the video, and how the server answered each. */
  async function reach(who) {
    const got = {};
    const watch = await who.call('GET', shareWatch);
    got.watch = watch.status === 200 ? '200 ok' : `${watch.status} ${watch.body?.access}`;
    for (const name of FILES) got[name] = (await who.call('GET', `/media/${share}/${name}`)).status;
    got.comments = (await who.call('GET', `${shareWatch}/comments`)).status;
    got.comment = (await who.call('POST', `${shareWatch}/comments`, { text: 'Hello', name: 'Visitor' })).status;
    got.reaction = (await who.call('POST', `${shareWatch}/reactions`, { emoji: '👍', at: 1 })).status;
    got.button = (await who.call('POST', `${shareWatch}/cta`, {})).status;
    got.embedded = (await who.call('GET', `${shareWatch}?embed=1`)).status;
    return got;
  }
  const everyFile = (status) => Object.fromEntries(FILES.map((name) => [name, status]));
  const allowed = { watch: '200 ok', ...everyFile(200), comments: 200, comment: 201, reaction: 201, button: 201, embedded: 200 };
  const refused = (status, access) => ({ watch: `${status} ${access}`, ...everyFile(403), comments: status, comment: status, reaction: status, button: status, embedded: status });
  const EXPECTED = {
    link: { 'the owner': allowed, 'another member': allowed, 'a signed-out visitor': allowed },
    members: { 'the owner': allowed, 'another member': allowed, 'a signed-out visitor': refused(401, 'signin') },
    password: { 'the owner': allowed, 'another member': refused(401, 'password'), 'a signed-out visitor': refused(401, 'password'), 'a visitor with the password': allowed },
    private: { 'the owner': allowed, 'another member': refused(403, 'denied'), 'a signed-out visitor': refused(403, 'denied') },
  };
  const tells = (text) => /Plans for|quarter|Summary only|thumb\.jpg/.test(text);
  const escapedTitle = 'Plans for &quot;next&quot; &lt;quarter&gt;';
  const oembedOf = (query) => client().call('GET', `/api/oembed?${query}`);
  const shareLink = encodeURIComponent(`${base}/v/${share}`);
  const heldByMode = {};

  for (const [mode, visitors] of Object.entries(EXPECTED)) {
    const set = await sharePatch(mode === 'password' ? { visibility: mode, password: 'open sesame' } : { visibility: mode });
    const people = { 'the owner': browser, 'another member': teammate, 'a signed-out visitor': client() };
    if (mode === 'password') {
      const unlocked = await client().call('POST', `${shareWatch}/unlock`, { password: 'open sesame' });
      people['a visitor with the password'] = client({ grant: unlocked.body.grant });
    }
    for (const [who, expected] of Object.entries(visitors)) {
      const got = await reach(people[who]);
      const wrong = Object.keys(expected).filter((key) => got[key] !== expected[key]).map((key) => `${key}: ${got[key]}, expected ${expected[key]}`);
      const outcome = expected === allowed ? 'can watch, comment, react, press the button and get every file' : `is refused everywhere (${expected.watch})`;
      check(`${mode}: ${who} ${outcome}`, set.status === 200 && wrong.length === 0, wrong.join('; '));
    }
    heldByMode[mode] = (await people['the owner'].call('GET', shareWatch)).body;

    const html = await (await fetch(`${base}/v/${share}`)).text();
    const embedHtml = await (await fetch(`${base}/embed/${share}`)).text();
    const details = await oembedOf(`url=${shareLink}&format=json`);
    if (mode === 'link') {
      check(
        'link: the page names the video for link previews, safely escaped, and points to its embed details',
        html.includes(`<title>${escapedTitle}</title>`) && html.includes(`<meta property="og:title" content="${escapedTitle}" />`) &&
          html.includes('<meta property="og:description" content="Summary only for people who may watch." />') &&
          html.includes(`<meta property="og:image" content="${base}/media/${share}/thumb.jpg?v=`) && !html.includes('<quarter>') &&
          html.includes(`<link rel="alternate" type="application/json+oembed" href="${base}/api/oembed?url=${shareLink}&amp;format=json"`) &&
          embedHtml.includes(`<title>${escapedTitle}</title>`),
      );
      check(
        'link: embed details give an iframe, its size, the title, the author and the thumbnail',
        details.status === 200 && details.body.type === 'video' && details.body.version === '1.0' && details.body.width === 1280 && details.body.height === 720 &&
          details.body.html.startsWith(`<iframe src="${base}/embed/${share}" width="1280" height="720" title="${escapedTitle}"`) && details.body.title === shareTitle &&
          details.body.author_name === 'Owner' && details.body.thumbnail_url === `${base}${heldByMode.link.poster}` && details.body.thumbnail_width === 640 && details.body.thumbnail_height === 360,
        JSON.stringify(details.body),
      );
      // "$'" and its kind mean something special to a string replacement; in a title they are only characters.
      await people['the owner'].call('PATCH', `/api/videos/${share}`, { title: "Q3 plan $' end $& $` $$" });
      const dollars = await (await fetch(`${base}/v/${share}`)).text();
      const embedDollars = await (await fetch(`${base}/embed/${share}`)).text();
      await people['the owner'].call('PATCH', `/api/videos/${share}`, { title: shareTitle });
      const shown = 'Q3 plan $&#39; end $&amp; $` $$';
      check(
        'a title with dollar signs is shown as typed in the page head and in link previews',
        dollars.includes(`<title>${shown}</title>`) && dollars.includes(`<meta property="og:title" content="${shown}" />`) && embedDollars.includes(`<title>${shown}</title>`) &&
          !/__TITLE__|__HEAD__/.test(dollars + embedDollars),
        /<title>.*<\/title>/.exec(dollars)?.[0],
      );
    } else {
      const quiet = mode === 'private'
        ? details.status === 401
        : details.status === 200 && details.body.html.includes(`/embed/${share}"`) && details.body.title === undefined && details.body.author_name === undefined && details.body.thumbnail_url === undefined;
      check(
        `${mode}: the watch page, the embed page and the embed details give away no title, summary or thumbnail`,
        !tells(html) && !tells(embedHtml) && html.includes('<title>Video</title>') && !html.includes('oembed') && quiet && !tells(JSON.stringify(details.body)),
        JSON.stringify(details.body),
      );
    }
  }

  // ---- signed addresses
  console.log('\nSharing: signed addresses, passwords and cutting off');
  await sharePatch({ visibility: 'members' });
  const held = (await teammate.call('GET', shareWatch)).body;
  const heldAddresses = [held.sources.mp4, held.sources.webm, held.poster, held.captions, held.transcripts.text, held.transcripts.srt, held.download];
  check(
    'a video that is not open to everyone gets file addresses with a signed token that runs out in six to seven hours',
    heldAddresses.every((address) => /[?&]k=[0-9a-z]+\.[\w-]{43}$/.test(address)) && held.mediaExpiresIn > 6 * 3600 - 10 && held.mediaExpiresIn <= 7 * 3600,
    `${held.sources.mp4.replace(/\.[\w-]{43}$/, '.…')} for ${held.mediaExpiresIn} s`,
  );
  check('those addresses work with no cookie at all, as a player inside a frame needs', (await statusesOf(heldAddresses)) === '200 200 200 200 200 200 200');
  const mediaToken = new URL(base + held.sources.mp4).searchParams.get('k');
  const flipped = mediaToken.slice(0, -1) + (mediaToken.endsWith('A') ? 'B' : 'A');
  check(
    'a token that was changed, emptied or made up is refused',
    (await statusesOf([flipped, '', 'x'.repeat(500), `${mediaToken}.extra`].map((token) => `/media/${share}/video.mp4?k=${token}`))) === '403 403 403 403',
  );
  // The checks on time need tokens made for other moments; the test signs them the way the server does, with the secret from its database.
  const serverSecret = sql(DATA, "SELECT value FROM settings WHERE key = 'view_secret'")[0].value;
  const seal = (kind, expires, videoId = share) => {
    const stamp = Math.floor(expires).toString(36);
    const count = sql(DATA, 'SELECT access_rev FROM videos WHERE id = ?', videoId)[0].access_rev;
    return `${stamp}.${crypto.createHmac('sha256', serverSecret).update(`${kind}|${videoId}|${count}|${stamp}`).digest('base64url')}`;
  };
  const soon = () => Date.now() + 60_000;
  const past = () => Date.now() - 1000;
  check(
    'a token works until its time is up and not after',
    (await statusOf(`/media/${share}/video.mp4?k=${seal('m', soon())}`)) === 200 && (await statusOf(`/media/${share}/video.mp4?k=${seal('m', past())}`)) === 403,
  );
  await extension.call('PATCH', `/api/videos/${second}`, { visibility: 'password', password: 'second password' });
  check(
    'a token is for one video only',
    (await statusOf(`/media/${second}/source.webm?k=${mediaToken}`)) === 403 && (await statusOf(`/media/${second}/source.webm?k=${seal('m', soon(), second)}`)) === 200,
  );

  check('the view token of someone who may watch is accepted', (await beat(held.viewToken, [[0, 2]], share)).status === 200);
  await sharePatch({ password: 'a new password' });
  check(
    'changing the password or who can watch cuts off the addresses and view tokens handed out before',
    (await statusesOf(heldAddresses)) === '403 403 403 403 403 403 403' && (await beat(held.viewToken, [[2, 4]], share)).status === 401,
  );
  const renewed = (await teammate.call('GET', shareWatch)).body;
  check(
    'someone who may still watch gets fresh addresses by asking again',
    renewed.sources.mp4 !== held.sources.mp4 && (await statusOf(renewed.sources.mp4)) === 200 && (await beat(renewed.viewToken, [[2, 4]], share)).status === 200 &&
      (await statusOf(held.sources.mp4, { Cookie: teammate.state.cookie })) === 200,
  );

  // ---- passwords
  const unlock = (who, password, video = share) => who.call('POST', `/api/watch/${video}/unlock`, { password });
  await sharePatch({ visibility: 'password', password: 'open sesame' });
  const storedPass = sql(DATA, 'SELECT pass FROM videos WHERE id = ?', share)[0].pass;
  check(
    'the video password is kept as a salted scrypt hash, like account passwords',
    /^s1\$[^$]+\$[^$]+$/.test(storedPass) && !['tapecast.db', 'tapecast.db-wal'].some((file) => fs.readFileSync(path.join(DATA, file)).includes('open sesame')),
  );
  const wrongTry = await unlock(client(), 'not the password');
  const noPassword = await unlock(client(), 'open sesame', id);
  const emptyTry = await unlock(client(), undefined);
  check(
    'a wrong password, no password, and a video that has none all get the same answer',
    wrongTry.status === 403 && noPassword.status === 403 && emptyTry.status === 403 && new Set([wrongTry, noPassword, emptyTry].map((answer) => JSON.stringify(answer.body))).size === 1,
    JSON.stringify(wrongTry.body),
  );
  check('a password sent from another website is refused', (await unlock(client({ origin: 'https://evil.example' }), 'open sesame')).status === 403);
  const opened = await unlock(client(), 'open sesame');
  check('the right password gives a signed grant for twelve hours', opened.status === 200 && /^[0-9a-z]+\.[\w-]{43}$/.test(opened.body.grant) && opened.body.expiresIn === 12 * 3600, JSON.stringify(opened.body));
  const withGrant = client({ grant: opened.body.grant });
  const letIn = (await withGrant.call('GET', shareWatch)).body;
  check(
    'the grant, sent in a header, opens the video; its files come with signed addresses',
    letIn.access === 'ok' && letIn.title === shareTitle && letIn.isOwner === false && /[?&]k=/.test(letIn.sources.mp4) && (await statusOf(letIn.sources.mp4)) === 200,
  );
  check('a grant is for one video only', (await client({ grant: opened.body.grant }).call('GET', `/api/watch/${second}`)).status === 401);
  check(
    'a grant works until its time is up and not after',
    (await client({ grant: seal('g', soon()) }).call('GET', shareWatch)).status === 200 && (await client({ grant: seal('g', past()) }).call('GET', shareWatch)).status === 401,
  );
  check(
    'a file token does not pass as a grant, nor a grant as a file token',
    (await client({ grant: seal('m', soon()) }).call('GET', shareWatch)).status === 401 && (await statusOf(`/media/${share}/video.mp4?k=${opened.body.grant}`)) === 403,
  );
  await sharePatch({ password: 'changed again' });
  check(
    'changing the password ends the grants and addresses given for the old one',
    (await withGrant.call('GET', shareWatch)).status === 401 && (await statusOf(letIn.sources.mp4)) === 403 && (await beat(letIn.viewToken, [[0, 2]], share)).status === 401 &&
      (await unlock(client(), 'open sesame')).status === 403,
  );
  const laterGrant = (await unlock(client(), 'changed again')).body.grant;
  await sharePatch({ visibility: 'members' });
  await sharePatch({ visibility: 'password' });
  check(
    'so does changing who can watch, even there and back; the password itself is kept',
    (await client({ grant: laterGrant }).call('GET', shareWatch)).status === 401 && (await browser.call('GET', shareWatch)).body.sharing.hasPassword === true && (await unlock(client(), 'changed again')).status === 200,
  );

  // Wrong tries are made on another video, so that this one stays quick for the checks below. Guessing is slowed
  // down per video, but never shuts anyone out for long, and never someone who opened the video before.
  // (Before 0.4 this was a lockout: five wrong tries shut a browser out, twenty shut out everyone.)
  const regular = client();
  const regularOpened = await unlock(regular, 'second password', second);
  const guessed = [];
  let guessing = true;
  const guessAway = async () => {
    for (let index = 0; guessing; index += 1) {
      const from = Date.now();
      guessed.push({ status: (await unlock(client(), `guess ${index}`, second)).status, ms: Date.now() - from });
    }
  };
  const guessers = [guessAway(), guessAway(), guessAway()];
  await sleep(4500);
  const regularFrom = Date.now();
  const regularAgain = await unlock(regular, 'second password', second);
  const regularMs = Date.now() - regularFrom;
  await sleep(2500);
  guessing = false;
  await Promise.all(guessers);
  const tried = guessed.filter((answer) => answer.status === 403).length;
  check(
    'guessing a video password from many browsers is slowed down: a few tries at once, then one every few seconds, the rest turned away at once',
    tried >= 5 && tried <= 11 && guessed.some((answer) => answer.status === 429) && guessed.every((answer) => [403, 429].includes(answer.status) && answer.ms < 4000),
    `${tried} checked of ${guessed.length}, slowest ${Math.max(...guessed.map((answer) => answer.ms))} ms`,
  );
  check(
    'meanwhile a browser that opened the video before gets in again at once',
    regularOpened.status === 200 && regularAgain.status === 200 && regularMs < 1500 && sql(DATA, 'SELECT COUNT(*) AS n FROM unlocks WHERE video_id = ?', second)[0].n === 1,
    `${regularAgain.status} in ${regularMs} ms`,
  );
  const newcomerFrom = Date.now();
  let newcomer = await unlock(client(), 'second password', second);
  if (newcomer.status === 429) newcomer = await sleep(3000).then(() => unlock(client(), 'second password', second));
  check('once the guessing stops, anyone with the password gets in within a few seconds: nobody is locked out', newcomer.status === 200 && Date.now() - newcomerFrom < 7000, `${newcomer.status} after ${Date.now() - newcomerFrom} ms`);

  // ---- downloads
  console.log('\nSharing: downloads, embeds and the button');
  await sharePatch({ visibility: 'link', allowDownload: false });
  theirs = (await client().call('GET', shareWatch)).body;
  check(
    'with downloads off, viewers get no download address and the download is refused',
    theirs.download === null && (await statusOf(`/media/${share}/download`)) === 403 && (await statusOf(`/media/${share}/download`, { Cookie: teammate.state.cookie })) === 403 && (await statusOf(theirs.sources.mp4)) === 200,
  );
  check(
    'the owner can always download',
    (await browser.call('GET', shareWatch)).body.download === `/media/${share}/download` && (await statusOf(`/media/${share}/download`, { Cookie: browser.state.cookie })) === 200,
  );
  await sharePatch({ visibility: 'members' });
  const noDownload = (await teammate.call('GET', shareWatch)).body;
  check(
    'a signed address does not get around the switch',
    noDownload.download === null && (await statusOf(`/media/${share}/download?k=${new URL(base + noDownload.sources.mp4).searchParams.get('k')}`)) === 403,
  );
  await sharePatch({ visibility: 'link', allowDownload: true });
  check('turning downloads back on brings the download back', (await statusOf((await client().call('GET', shareWatch)).body.download)) === 200);

  // ---- embeds
  const policyOf = async (url) => {
    const response = await fetch(base + url);
    await response.arrayBuffer();
    return { status: response.status, policy: response.headers.get('content-security-policy') || '', frameOptions: response.headers.get('x-frame-options') };
  };
  const embedPolicy = await policyOf(`/embed/${share}`);
  const otherPolicies = [];
  for (const url of [`/v/${share}`, '/', '/login', '/settings', '/activity']) otherPolicies.push((await policyOf(url)).policy);
  check(
    'only the embedded player may be framed by other websites; every other page refuses',
    embedPolicy.status === 200 && /frame-ancestors \*$/.test(embedPolicy.policy) && embedPolicy.frameOptions === null && /script-src 'self'; style-src 'self'/.test(embedPolicy.policy) &&
      otherPolicies.every((policy) => /frame-ancestors 'none'$/.test(policy)),
    embedPolicy.policy,
  );
  check('a video that does not exist has no embed page', (await policyOf(`/embed/${'A'.repeat(22)}`)).status === 404);
  const framed = (await client().call('GET', `${shareWatch}?embed=1`)).body;
  const viewsBeforeEmbed = (await shareInsights()).views;
  const framedBeat = await beat(framed.viewToken, [[0, 6]], share);
  check('plays inside an embed are counted through the view token, with no cookie', framedBeat.status === 200 && (await shareInsights()).views === viewsBeforeEmbed + 1);

  const small = (await oembedOf(`url=${shareLink}&maxwidth=320`)).body;
  const flat = (await oembedOf(`url=${encodeURIComponent(`${base}/embed/${share}`)}&maxwidth=1000&maxheight=90`)).body;
  check(
    'embed details fit the size asked for and keep the shape of the video',
    small.width === 320 && small.height === 180 && small.html.includes('width="320" height="180"') && flat.width === 160 && flat.height === 90,
    JSON.stringify([small.width, small.height, flat.width, flat.height]),
  );
  const badDetails = [];
  for (const query of [`url=${shareLink}&format=xml`, 'url=not-a-link', `url=${encodeURIComponent(`${base}/settings`)}`, `url=${encodeURIComponent(`${base}/v/${'A'.repeat(22)}`)}`, '']) {
    badDetails.push((await oembedOf(query)).status);
  }
  check('embed details are refused for other formats, other addresses and videos that do not exist', badDetails.join(' ') === '501 404 404 404 404', badDetails.join(' '));

  await sharePatch({ allowEmbed: false });
  const embedOff = await client().call('GET', `${shareWatch}?embed=1`);
  const plain = await client().call('GET', shareWatch);
  check(
    'with embedding off the embedded player is told so, the owner included, while the watch page works as before',
    embedOff.status === 403 && embedOff.body.access === 'noembed' && embedOff.body.title === undefined && (await browser.call('GET', `${shareWatch}?embed=1`)).status === 403 &&
      plain.status === 200 && plain.body.embed === null,
    JSON.stringify(embedOff.body),
  );
  check(
    'and other websites are given no embed details',
    (await oembedOf(`url=${shareLink}`)).status === 403 && !(await (await fetch(`${base}/v/${share}`)).text()).includes('oembed'),
  );
  await sharePatch({ allowEmbed: true });

  // ---- the button
  const pressesBefore = (await shareInsights()).cta;
  const clicker = client();
  const clickerVisit = (await clicker.call('GET', shareWatch)).body;
  const press = (who, body = {}) => who.call('POST', `${shareWatch}/cta`, body);
  check('pressing the button is recorded', (await press(clicker, { view: clickerVisit.viewToken })).status === 201);
  await press(clicker, { view: clickerVisit.viewToken });
  await press(client(), { view: framed.viewToken }); // from inside a frame: the view token alone says who
  await press(browser);
  const presses = (await shareInsights()).cta;
  check(
    "the owner's insights count the presses and the people behind them; the owner's own are left out",
    presses.label === 'Book a call' && presses.clicks === pressesBefore.clicks + 3 && presses.people === pressesBefore.people + 2,
    `${JSON.stringify(pressesBefore)} then ${JSON.stringify(presses)}`,
  );
  check('a press sent from another website is refused', (await press(client({ origin: 'https://evil.example' }))).status === 403);
  let lastPress = null;
  for (let index = 0; index < 9; index += 1) lastPress = await press(clicker, { view: clickerVisit.viewToken });
  check('presses that come too fast are refused', lastPress.status === 429, String(lastPress.status));
  const removed = await sharePatch({ cta: { label: '', url: '' } });
  const withoutButton = (await shareInsights()).cta;
  check(
    'emptying both fields takes the button away; earlier presses stay counted',
    removed.status === 200 && (await client().call('GET', shareWatch)).body.cta === null && (await press(client())).status === 404 && withoutButton.label === '' && withoutButton.clicks === presses.clicks + 8,
    JSON.stringify(withoutButton),
  );

  // ---- thumbnails
  console.log('\nSharing: thumbnails');
  const thumbnailUrl = `/api/videos/${share}/thumbnail`;
  const ownerView = async () => (await browser.call('GET', shareWatch)).body;
  const bytesAt = async (url) => Buffer.from(await (await fetch(base + url)).arrayBuffer());
  const pictureSize = (bytes) => {
    const file = path.join(OUT, 'served.jpg');
    fs.writeFileSync(file, bytes);
    const { video } = probe(file);
    return `${video.codec_name} ${video.width}x${video.height}`;
  };
  const uploadPicture = (bytes, who = browser) => who.call('POST', thumbnailUrl, bytes, true);
  const automatic = await ownerView();
  const automaticBytes = await bytesAt(automatic.poster);
  check(
    'only the owner can change the thumbnail',
    (await teammate.call('POST', thumbnailUrl, { at: 1 })).status === 404 && (await client().call('POST', thumbnailUrl, { at: 1 })).status === 401 &&
      (await offSiteOwner().call('POST', thumbnailUrl, { at: 1 })).status === 403 && (await uploadPicture(fs.readFileSync(pictures.png), teammate)).status === 404 &&
      (await teammate.call('DELETE', thumbnailUrl)).status === 404 && (await ownerView()).poster === automatic.poster,
  );
  check(
    'the moment for a thumbnail must be a time',
    (await browser.call('POST', thumbnailUrl, { at: 'soon' })).status === 400 && (await browser.call('POST', thumbnailUrl, { at: -1 })).status === 400 && (await browser.call('POST', thumbnailUrl, {})).status === 400,
  );
  const fromFrame = await browser.call('POST', thumbnailUrl, { at: 6 });
  const framePick = await ownerView();
  const frameBytes = await bytesAt(framePick.poster);
  check(
    'the owner can use a frame of the video; the address changes so that no stored copy shows the old one',
    fromFrame.status === 200 && framePick.poster !== automatic.poster && framePick.sharing.customThumbnail === true && pictureSize(frameBytes) === 'mjpeg 640x360' && !frameBytes.equals(automaticBytes) &&
      (await browser.call('GET', '/api/videos')).body.videos.find((item) => item.id === share).thumb === framePick.poster,
    `${automatic.poster} then ${framePick.poster}`,
  );
  const fromPng = await uploadPicture(fs.readFileSync(pictures.png));
  const pngPick = await ownerView();
  const pngResponse = await fetch(base + pngPick.poster);
  const pngBytes = Buffer.from(await pngResponse.arrayBuffer());
  check(
    'an uploaded PNG is stored again as a JPEG at most 1280 pixels wide',
    fromPng.status === 200 && pngPick.poster !== framePick.poster && pngResponse.headers.get('content-type') === 'image/jpeg' && pictureSize(pngBytes) === 'mjpeg 1280x720',
    pictureSize(pngBytes),
  );
  const pngDetails = (await oembedOf(`url=${shareLink}`)).body;
  check(
    'embed details carry the chosen thumbnail and its size',
    pngDetails.thumbnail_url === `${base}${pngPick.poster}` && pngDetails.thumbnail_width === 1280 && pngDetails.thumbnail_height === 720,
    JSON.stringify(pngDetails),
  );
  const fromWebp = await uploadPicture(fs.readFileSync(pictures.webp));
  check('a small WebP is accepted and not enlarged', fromWebp.status === 200 && pictureSize(await bytesAt((await ownerView()).poster)) === 'mjpeg 320x180');
  const cameraJpeg = withCameraDetails(fs.readFileSync(pictures.jpeg), 'SECRET-PLACE-52.5N-13.4E');
  const fromJpeg = await uploadPicture(cameraJpeg);
  const jpegBytes = await bytesAt((await ownerView()).poster);
  check(
    'details a camera hides in a JPEG are dropped, and the picture is turned the way they say',
    fromJpeg.status === 200 && cameraJpeg.includes('SECRET-PLACE') && !jpegBytes.includes('SECRET-PLACE') && !jpegBytes.includes('Exif') && pictureSize(jpegBytes) === 'mjpeg 400x800',
    pictureSize(jpegBytes),
  );
  const chosen = await ownerView();
  const notPictures = {
    'plain text': Buffer.from('just some text, not a picture at all'),
    'a video': fs.readFileSync(silent),
    'a web page': Buffer.from('<!doctype html><script>alert(1)</script>'),
    'a PNG start with rubbish after it': Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(4000)]),
    'a JPEG start with rubbish after it': Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(4000)]),
    'a WebP start with rubbish after it': Buffer.concat([Buffer.from('RIFF\u0010\u0010\u0000\u0000WEBPVP8 ', 'latin1'), crypto.randomBytes(4000)]),
    nothing: Buffer.alloc(0),
  };
  const refusals = [];
  for (const [what, bytes] of Object.entries(notPictures)) refusals.push(`${what}: ${(await uploadPicture(bytes)).status}`);
  check(
    'a file that is not a picture is refused and the thumbnail stays as it was',
    refusals.every((line) => line.endsWith(': 400')) && (await ownerView()).poster === chosen.poster && (await bytesAt(chosen.poster)).equals(jpegBytes),
    refusals.join(', '),
  );
  const tooBig = await uploadPicture(Buffer.concat([fs.readFileSync(pictures.png), Buffer.alloc(5 * 1024 * 1024)]));
  check('a picture over 5 MB is refused', tooBig.status === 413 && /5 MB/.test(tooBig.body.error), JSON.stringify(tooBig.body));
  check('no upload is left behind in the video folder', !fs.readdirSync(path.join(DATA, 'videos', share)).some((name) => /\.(upload|tmp)$/.test(name)), fs.readdirSync(path.join(DATA, 'videos', share)).join(' '));

  check('an edit of a video with a chosen thumbnail is accepted', (await extension.call('POST', `/api/videos/${share}/edit`, { trimStart: 1 })).status === 202);
  const cut = await settle(extension, share);
  check(
    'a chosen thumbnail survives an edit',
    cut.edited === true && cut.sharing.customThumbnail === true && cut.poster !== chosen.poster && (await bytesAt(cut.poster)).equals(jpegBytes),
  );
  // In the cut, 0:02 shows what the full recording shows at 0:03.
  const cutFrame = await browser.call('POST', thumbnailUrl, { at: 2 });
  const cutBytes = await bytesAt((await ownerView()).poster);
  const lateFrame = await browser.call('POST', thumbnailUrl, { at: 9999 });
  check(
    'a frame is taken from the video as it is now, and a time past the end is pulled back inside',
    cutFrame.status === 200 && pictureSize(cutBytes) === 'mjpeg 640x360' && !cutBytes.equals(frameBytes) && lateFrame.status === 200 && !(await bytesAt((await ownerView()).poster)).equals(cutBytes),
  );
  await uploadPicture(cameraJpeg);
  await extension.call('DELETE', `/api/videos/${share}/edit`);
  let afterwards = await ownerView();
  check('and survives restoring the full recording', afterwards.edited === false && afterwards.sharing.customThumbnail === true && (await bytesAt(afterwards.poster)).equals(jpegBytes));
  if (AI) {
    await extension.call('POST', `/api/videos/${share}/regenerate`);
    afterwards = await settle(extension, share);
    check('and survives redoing the transcript and summary', afterwards.sharing.customThumbnail === true && (await bytesAt(afterwards.poster)).equals(jpegBytes));
  }
  const backToAutomatic = await browser.call('DELETE', thumbnailUrl);
  const restoredView = await ownerView();
  check(
    'the automatic thumbnail can be brought back',
    backToAutomatic.status === 200 && restoredView.sharing.customThumbnail === false && restoredView.poster !== afterwards.poster && pictureSize(await bytesAt(restoredView.poster)) === 'mjpeg 640x360' &&
      !fs.existsSync(path.join(DATA, 'videos', share, 'poster.jpg')),
  );

  // --------------------------------------------------------------- library ---
  console.log('\nTeam library');
  // Clips unlike the samples above: a small one with the first words of the speech, and a smaller one with no sound.
  const clipFile = (name, inputs) => {
    const file = path.join(OUT, name);
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...inputs, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '300k', file]);
    return file;
  };
  const OPENING_SECONDS = 3.1;
  const QUIET_SECONDS = 5;
  const LONG_SECONDS = 180;
  const openingFile = clipFile('opening.webm', ['-f', 'lavfi', '-i', 'smptebars=size=480x270:rate=25', '-t', String(OPENING_SECONDS), '-i', clip, '-t', String(OPENING_SECONDS), '-c:a', 'libopus', '-b:a', '64k']);
  const quietFile = clipFile('quiet.webm', ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-t', String(QUIET_SECONDS), '-an']);
  // Long enough that joining it takes a few seconds, so its progress can be watched and the server stopped in the middle.
  const longFile = clipFile('long.webm', ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', String(LONG_SECONDS), '-an']);
  /** Uploads a whole recording in one piece and waits until it is ready. */
  async function record(who, title, file, seconds) {
    const made = (await who.call('POST', '/api/videos', { title })).body.id;
    await who.call('PUT', `/api/videos/${made}/chunks/0`, fs.readFileSync(file), true);
    await who.call('POST', `/api/videos/${made}/complete`, { durationMs: seconds * 1000 });
    await settle(who, made);
    return made;
  }
  const watchOf = async (who, video) => (await who.call('GET', `/api/watch/${video}`)).body;
  const libraryOf = async (who, query = '') => (await who.call('GET', `/api/videos${query}`)).body.videos;
  const teamOf = (who, more = '') => libraryOf(who, `?scope=team${more}`);
  const idsOf = (videos) => videos.map((video) => video.id).join(' ');
  const patchVideo = (video, body, who = browser) => who.call('PATCH', `/api/videos/${video}`, body);
  const elsewhereAs = (who) => client({ cookie: who.state.cookie, origin: 'https://evil.example' });
  /** What someone gets of a video: the watch answer, a file asked for directly, a comment, and a file at the address they were handed. */
  async function reachOf(who, video) {
    const watch = await who.call('GET', `/api/watch/${video}`);
    const file = (await who.call('GET', `/media/${video}/video.mp4`)).status;
    const comment = (await who.call('POST', `/api/watch/${video}/comments`, { text: 'Hello', name: 'Visitor' })).status;
    const handed = watch.status === 200 ? await statusOf(watch.body.sources.mp4) : 'nothing';
    return `${watch.status} ${watch.body?.access} ${file} ${comment} ${handed}`;
  }
  const WATCHES = '200 ok 200 201 200';

  const opening = await record(extension, 'Opening words', openingFile, OPENING_SECONDS);
  const quiet = await record(extension, 'Quiet part', quietFile, QUIET_SECONDS);
  const mateVideo = await record(teammate, 'Support call', quietFile, QUIET_SECONDS);
  check(
    'nothing is in the team library until someone lists a video there',
    (await teamOf(teammate)).length === 0 && (await teamOf(browser)).length === 0 && (await watchOf(browser, opening)).library.team === false &&
      (await browser.call('GET', '/api/me')).body.settings.teamDefault === false,
  );
  check('the team library needs a sign-in', (await client().call('GET', '/api/videos?scope=team')).status === 401);
  check(
    'only its owner can list a video in the team library, and the switch is either on or off',
    (await patchVideo(opening, { team: true }, teammate)).status === 404 && (await patchVideo(opening, { team: true }, client())).status === 401 &&
      (await patchVideo(opening, { team: true }, elsewhereAs(browser))).status === 403 && (await patchVideo(opening, { team: 'yes' })).status === 400 && (await teamOf(teammate)).length === 0,
  );
  const listing = await patchVideo(opening, { team: true });
  const forMate = (await teamOf(teammate)).find((video) => video.id === opening);
  const forOwner = (await teamOf(browser)).find((video) => video.id === opening);
  check(
    "a listed video shows in everyone's team library with its owner's name, and stays out of their own lists",
    listing.status === 200 && forMate?.owner === 'Owner' && forMate.mine === false && forMate.team === true && forMate.title === 'Opening words' && forMate.durationMs > 2500 &&
      forOwner?.mine === true && (await watchOf(browser, opening)).library.team === true && (await libraryOf(teammate)).every((video) => video.id !== opening),
    JSON.stringify(forMate),
  );
  const mateWatch = await watchOf(teammate, opening);
  check(
    'what only the owner may know stays with the owner: views, comments, who can watch, the folder, the editing tools',
    forMate.views === null && forMate.comments === null && forMate.visibility === null && forMate.folderId === null && forOwner.views === 0 && forOwner.visibility === 'link' &&
      mateWatch.isOwner === false && mateWatch.library === undefined && mateWatch.sharing === undefined && mateWatch.editor === undefined,
    JSON.stringify(forMate),
  );

  const locked = await patchVideo(opening, { visibility: 'password', password: 'open sesame' });
  const lockedForMate = await watchOf(teammate, opening);
  check(
    'a listed video with a password: signed-in people watch it without the password, visitors still need it',
    locked.status === 200 && (await watchOf(browser, opening)).library.team === true && (await reachOf(teammate, opening)) === WATCHES &&
      (await reachOf(client(), opening)) === '401 password 403 401 nothing' && (await teamOf(teammate)).some((video) => video.id === opening),
    `${await reachOf(teammate, opening)} | ${await reachOf(client(), opening)}`,
  );
  const unlisted = await patchVideo(opening, { team: false });
  check(
    'taking it off the list shuts them out again, at once, and what they were handed stops working',
    unlisted.status === 200 && (await statusOf(lockedForMate.sources.mp4)) === 403 && (await reachOf(teammate, opening)) === '401 password 403 401 nothing' && (await teamOf(teammate)).length === 0,
    await reachOf(teammate, opening),
  );
  await patchVideo(opening, { visibility: 'link', team: true });
  const privateAndListed = await patchVideo(opening, { visibility: 'private', team: true });
  check(
    'a video cannot be made private and listed in one go',
    privateAndListed.status === 400 && /only you can watch/.test(privateAndListed.body.error) && (await watchOf(browser, opening)).sharing.visibility === 'link',
    JSON.stringify(privateAndListed.body),
  );
  const madePrivate = await patchVideo(opening, { visibility: 'private' });
  check(
    'making a listed video private takes it off the team list, and members can no longer watch it',
    madePrivate.status === 200 && (await watchOf(browser, opening)).library.team === false && (await teamOf(teammate)).length === 0 && (await reachOf(teammate, opening)) === '403 denied 403 403 nothing',
    await reachOf(teammate, opening),
  );
  check(
    'a private video cannot be listed, and opening it up again does not list it by itself',
    (await patchVideo(opening, { team: true })).status === 400 && (await patchVideo(opening, { visibility: 'link' })).status === 200 && (await watchOf(browser, opening)).library.team === false &&
      (await teamOf(teammate)).length === 0,
  );

  const setDefault = (value, who = teammate) => who.call('PATCH', '/api/me', { teamDefault: value });
  check(
    'the setting for new videos is a switch that only the person themselves can change',
    (await setDefault('yes')).status === 400 && (await setDefault(true, client())).status === 401 && (await setDefault(true, elsewhereAs(teammate))).status === 403 &&
      (await teammate.call('GET', '/api/me')).body.settings.teamDefault === false,
  );
  const turnedOn = await setDefault(true);
  const autoListed = await record(teammate, 'Refund flow', quietFile, QUIET_SECONDS);
  check(
    "with it on, a person's new videos start out in the team library; the ones they had stay as they were",
    turnedOn.status === 200 && turnedOn.body.settings.teamDefault === true && (await teammate.call('GET', '/api/me')).body.settings.teamDefault === true &&
      (await watchOf(teammate, autoListed)).library.team === true && (await watchOf(teammate, mateVideo)).library.team === false &&
      (await teamOf(browser)).some((video) => video.id === autoListed && video.owner === 'Teammate' && video.mine === false) &&
      (await browser.call('GET', '/api/me')).body.settings.teamDefault === false,
  );
  await setDefault(false);
  const stillTheirs = [
    (await patchVideo(autoListed, { title: 'Mine now' })).status,
    (await patchVideo(autoListed, { team: false })).status,
    (await browser.call('POST', `/api/videos/${autoListed}/edit`, { trimStart: 1 })).status,
    (await browser.call('GET', `/api/videos/${autoListed}/insights`)).status,
    (await browser.call('POST', '/api/videos/move', { ids: [autoListed], folderId: null })).status,
    (await browser.call('POST', '/api/videos/delete', { ids: [autoListed] })).status,
    (await browser.call('DELETE', `/api/videos/${autoListed}`)).status,
  ];
  check(
    "a listed video is for watching: nobody but its owner can change, move, measure or delete it",
    stillTheirs.every((status) => status === 404) && (await reachOf(browser, autoListed)) === WATCHES && (await watchOf(teammate, autoListed)).title === 'Refund flow',
    stillTheirs.join(' '),
  );

  await patchVideo(opening, { team: true });
  check(
    'search works in the team library, over listed videos only',
    idsOf(await teamOf(teammate, '&q=OPENING')) === opening && idsOf(await teamOf(browser, '&q=refund')) === autoListed && (await teamOf(browser, '&q=support')).length === 0 &&
      idsOf(await libraryOf(teammate, '?q=support')) === mateVideo && (await teamOf(browser, '&q=100%25')).length === 0,
  );
  if (AI && !custom) check('and finds a listed video by what is said in it', idsOf(await teamOf(teammate, '&q=fellow')) === opening);
  check(
    'the team library sorts by newest, oldest and title',
    idsOf(await teamOf(teammate)) === `${autoListed} ${opening}` && idsOf(await teamOf(teammate, '&sort=oldest')) === `${opening} ${autoListed}` &&
      idsOf(await teamOf(teammate, '&sort=title')) === `${opening} ${autoListed}`,
  );
  check(
    'it cannot be sorted by views, which only owners know; unknown lists and orders are refused',
    (await teammate.call('GET', '/api/videos?scope=team&sort=views')).status === 400 && (await teammate.call('GET', '/api/videos?scope=everyone')).status === 400 &&
      (await teammate.call('GET', '/api/videos?sort=random')).status === 400,
  );
  const newestFirst = await libraryOf(browser);
  const byTitle = (await libraryOf(browser, '?sort=title')).map((video) => video.title.toLowerCase());
  const byViews = await libraryOf(browser, '?sort=views');
  check(
    'your own videos sort by newest, oldest, most viewed and title',
    newestFirst.length >= 4 && newestFirst.every((video, index) => index === 0 || video.createdAt <= newestFirst[index - 1].createdAt) &&
      idsOf(await libraryOf(browser, '?sort=oldest')) === idsOf([...newestFirst].reverse()) && byTitle.join('|') === [...byTitle].sort().join('|') &&
      byViews[0].id === id && byViews[0].views > 0 && byViews.every((video, index) => index === 0 || video.views <= byViews[index - 1].views),
    byTitle.join(' | '),
  );

  // ---- folders
  console.log('\nFolders');
  const foldersOf = async (who = browser) => (await who.call('GET', '/api/folders')).body;
  const newFolder = (name, who = browser) => who.call('POST', '/api/folders', { name });
  const ownCount = newestFirst.length;
  check(
    'folders need a sign-in, and there are none to begin with',
    (await client().call('GET', '/api/folders')).status === 401 && (await newFolder('Demos', client())).status === 401 && (await newFolder('Demos', elsewhereAs(browser))).status === 403 &&
      JSON.stringify(await foldersOf()) === JSON.stringify({ folders: [], total: ownCount, unfiled: ownCount }),
    JSON.stringify(await foldersOf()),
  );
  const demos = await newFolder('  Demos   2026 ');
  const drafts = await newFolder('Drafts');
  check(
    'a folder is made with a tidy name',
    demos.status === 201 && demos.body.folder.name === 'Demos 2026' && demos.body.folder.videos === 0 && Number.isInteger(demos.body.folder.id) && drafts.status === 201,
    JSON.stringify(demos.body),
  );
  const badNames = [(await newFolder('')).status, (await newFolder('   ')).status, (await newFolder('x'.repeat(61))).status, (await newFolder(42)).status, (await newFolder('demos 2026')).status];
  check('a folder needs a name of at most 60 characters that is not taken, whatever its capitals', badNames.join(' ') === '400 400 400 400 409', badNames.join(' '));
  const demosId = demos.body.folder.id;
  const draftsId = drafts.body.folder.id;
  const moveTo = (ids, folderId, who = browser) => who.call('POST', '/api/videos/move', { ids, folderId });
  const firstMove = await moveTo([opening, quiet], demosId);
  let shelves = await foldersOf();
  check(
    'videos move into a folder, and every folder shows how many it holds',
    firstMove.status === 200 && firstMove.body.moved === 2 && JSON.stringify(shelves.folders) === JSON.stringify([{ id: demosId, name: 'Demos 2026', videos: 2 }, { id: draftsId, name: 'Drafts', videos: 0 }]) &&
      shelves.total === ownCount && shelves.unfiled === ownCount - 2,
    JSON.stringify(shelves),
  );
  check(
    'the library can be narrowed to a folder, or to the videos in no folder, together with a search',
    idsOf(await libraryOf(browser, `?folder=${demosId}&sort=oldest`)) === `${opening} ${quiet}` && (await libraryOf(browser, `?folder=${draftsId}`)).length === 0 &&
      (await libraryOf(browser, '?folder=none')).length === ownCount - 2 && (await libraryOf(browser, '?folder=none')).every((video) => video.folderId === null) &&
      idsOf(await libraryOf(browser, `?folder=${demosId}&q=quiet`)) === quiet && (await libraryOf(browser)).find((video) => video.id === opening).folderId === demosId &&
      (await watchOf(browser, opening)).library.folderId === demosId,
  );
  const oneMoved = await patchVideo(quiet, { folderId: draftsId });
  const takenOut = await patchVideo(quiet, { folderId: null });
  shelves = await foldersOf();
  check(
    'one video can be moved to another folder, or out of its folder',
    oneMoved.status === 200 && takenOut.status === 200 && shelves.folders[0].videos === 1 && shelves.folders[1].videos === 0 && shelves.unfiled === ownCount - 1,
    JSON.stringify(shelves),
  );
  const mateFolder = await newFolder('Demos 2026', teammate);
  const mateFolderId = mateFolder.body.folder.id;
  const notTheirs = [
    (await teammate.call('PATCH', `/api/folders/${demosId}`, { name: 'Taken' })).status,
    (await teammate.call('DELETE', `/api/folders/${demosId}`)).status,
    (await teammate.call('GET', `/api/videos?folder=${demosId}`)).status,
    (await moveTo([mateVideo], demosId, teammate)).status,
    (await patchVideo(mateVideo, { folderId: demosId }, teammate)).status,
    (await moveTo([quiet], mateFolderId)).status,
    (await moveTo([quiet, mateVideo], draftsId)).status,
    (await moveTo([opening], demosId, client())).status,
    (await moveTo([opening], draftsId, elsewhereAs(browser))).status,
  ];
  check(
    "folders are each person's own: another person's folder cannot be seen, changed or filled, and two people can use the same name",
    mateFolder.status === 201 && mateFolderId !== demosId && notTheirs.join(' ') === '404 404 404 404 404 404 404 401 403' && (await foldersOf(teammate)).folders[0].videos === 0 &&
      (await foldersOf()).folders[0].name === 'Demos 2026' && (await libraryOf(browser)).find((video) => video.id === quiet).folderId === null,
    notTheirs.join(' '),
  );
  const badMoves = [
    (await moveTo([], demosId)).status, (await moveTo('all', demosId)).status, (await moveTo([opening, opening], demosId)).status, (await moveTo([opening], 'Demos 2026')).status,
    (await moveTo([opening], 999999)).status, (await browser.call('POST', '/api/videos/move', { ids: [opening] })).status, (await moveTo([opening, 'no-such-video'], draftsId)).status,
  ];
  check(
    'a move needs videos, each named once, and a folder or "no folder"; a bad one moves nothing',
    badMoves.join(' ') === '400 400 400 400 404 400 404' && (await foldersOf()).folders[0].videos === 1 && (await foldersOf()).folders[1].videos === 0,
    badMoves.join(' '),
  );
  const renamed = await browser.call('PATCH', `/api/folders/${demosId}`, { name: 'demos' });
  check(
    'a folder can be renamed, but not to a name already taken',
    renamed.status === 200 && renamed.body.folder.name === 'demos' && (await browser.call('PATCH', `/api/folders/${draftsId}`, { name: 'DEMOS' })).status === 409 &&
      (await browser.call('PATCH', `/api/folders/${demosId}`, { name: '' })).status === 400 && (await foldersOf()).folders.map((folder) => folder.name).join(' ') === 'demos Drafts',
  );
  await moveTo([opening, quiet], draftsId);
  const dropped = await browser.call('DELETE', `/api/folders/${draftsId}`);
  shelves = await foldersOf();
  check(
    'deleting a folder deletes no videos: they go back to "no folder"',
    dropped.status === 200 && shelves.folders.length === 1 && shelves.folders[0].videos === 0 && shelves.total === ownCount && shelves.unfiled === ownCount &&
      (await watchOf(browser, opening)).library.folderId === null && (await watchOf(browser, quiet)).status === 'ready' && (await browser.call('DELETE', `/api/folders/${draftsId}`)).status === 404,
    JSON.stringify(shelves),
  );
  await moveTo([opening], demosId);

  // ---- combining
  console.log('\nCombining clips');
  const combine = (body, who = browser) => who.call('POST', '/api/videos/combine', body);
  const filesOf = (video) => fs.readdirSync(path.join(DATA, 'videos', video)).sort().join(' ');
  const waitFor = (video, status) => until(async () => (await watchOf(browser, video)).status === status, 120000);
  // The quiet clip is cut first: a combined video is made of the clips as they play now.
  await extension.call('POST', `/api/videos/${quiet}/edit`, { trimStart: 1 });
  const parts = [await watchOf(browser, opening), await settle(extension, quiet), await watchOf(browser, id)];
  const partsSeconds = parts.map((part) => part.durationMs / 1000);
  const wholeSeconds = partsSeconds.reduce((sum, seconds) => sum + seconds, 0);
  const unfinished = (await extension.call('POST', '/api/videos', { title: 'Still uploading' })).body.id;
  await extension.call('PUT', `/api/videos/${unfinished}/chunks/0`, sampleBytes.subarray(0, 100_000), true);
  const libraryBefore = idsOf(await libraryOf(browser));

  const refusedCombines = {
    'signed out': [await combine({ ids: [opening, quiet] }, client()), 401],
    'from another website': [await combine({ ids: [opening, quiet] }, elsewhereAs(browser)), 403],
    'one clip': [await combine({ ids: [opening] }), 400],
    'no list of clips': [await combine({ ids: opening }), 400],
    '21 clips': [await combine({ ids: Array.from({ length: 21 }, (unused, index) => `clip-${index}`) }), 400],
    'a clip twice': [await combine({ ids: [opening, opening] }), 400],
    "another person's clip": [await combine({ ids: [opening, autoListed] }), 404],
    "another person's clips, by that person's teammate": [await combine({ ids: [opening, quiet] }, teammate), 404],
    'a clip that does not exist': [await combine({ ids: [opening, 'no-such-video'] }), 404],
    'a clip still uploading': [await combine({ ids: [opening, unfinished] }), 409],
  };
  for (const [what, [answer, expected]] of Object.entries(refusedCombines)) {
    check(`combining is refused: ${what}`, answer.status === expected && (expected === 401 || answer.body.error.length > 5), `${answer.status} ${answer.body?.error}`);
  }
  sql(DATA, 'UPDATE videos SET duration_ms = ? WHERE id = ?', 4 * 60 * 60 * 1000, opening);
  const tooLong = await combine({ ids: [opening, quiet] });
  sql(DATA, 'UPDATE videos SET duration_ms = ? WHERE id = ?', parts[0].durationMs, opening);
  check(
    'combining is refused: more than 4 hours in total',
    tooLong.status === 400 && /at most 4 hours/.test(tooLong.body.error) && (await watchOf(browser, opening)).durationMs === parts[0].durationMs,
    JSON.stringify(tooLong.body),
  );
  check('a refused request makes no video', idsOf(await libraryOf(browser)) === libraryBefore);

  const asked = await combine({ ids: [opening, quiet, id], title: '  Both   halves ' });
  const whole = asked.body.id;
  const early = await watchOf(browser, whole);
  check(
    'combining is accepted and makes a new video at once, with a Combining step while the clips are joined',
    asked.status === 202 && asked.body.watchUrl === `${base}/v/${whole}` && early.status === 'processing' && ['waiting', 'running'].includes(early.steps.combine.state) &&
      /combin/i.test(early.steps.combine.text),
    JSON.stringify(early.steps.combine),
  );
  check(
    'until it is made there is nothing to play or download, for anyone',
    early.sources.mp4 === null && early.sources.webm === null && early.download === null && early.title === 'Both halves' && early.steps.combine.request === undefined &&
      (await watchOf(client(), whole)).sources.mp4 === null,
    JSON.stringify(early.sources),
  );
  let made = await settle(browser, whole);
  check(
    'the combined video is ready, as long as its clips together, in the frame of the first clip',
    made.steps.combine.state === 'done' && Math.abs(made.durationMs / 1000 - wholeSeconds) < 0.6 && made.width === 480 && made.height === 270 && made.titleSource === 'user' &&
      Math.abs(partsSeconds[1] - (QUIET_SECONDS - 1)) < 0.3,
    `${made.durationMs} ms of ${partsSeconds.join(' + ')} s, ${made.width}x${made.height}`,
  );
  const wholeFile = path.join(OUT, 'combined.mp4');
  fs.writeFileSync(wholeFile, await bytesAt(made.sources.mp4));
  info = probe(wholeFile);
  check(
    'its file is H.264 + AAC, seekable at once, with the full length',
    info.video?.codec_name === 'h264' && info.video.width === 480 && info.video.height === 270 && info.audio?.codec_name === 'aac' && Math.abs(info.duration - wholeSeconds) < 0.6 &&
      fs.readFileSync(wholeFile).subarray(0, 4096).includes('moov'),
    `${info.video?.codec_name} ${info.video?.width}x${info.video?.height} + ${info.audio?.codec_name}, ${info.duration}s of ${wholeSeconds}s`,
  );
  // The middle clip has no sound and the last one starts with speech: the sound must be silent, then loud, at the right moments.
  const loudness = (from, seconds) => {
    const { stderr } = spawnSync('ffmpeg', ['-v', 'info', '-nostats', '-ss', String(from), '-t', String(seconds), '-i', wholeFile, '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
    return Number(/max_volume: (-?[\d.]+) dB/.exec(String(stderr))?.[1]);
  };
  const levels = [loudness(0.3, 2.5), loudness(partsSeconds[0] + 0.5, partsSeconds[1] - 1), loudness(partsSeconds[0] + partsSeconds[1] + 0.3, 5)];
  check('the clip without sound is silent in it, between two that are heard', levels[0] > -30 && levels[1] < -60 && levels[2] > -30, levels.join(' dB, '));
  const saved = await fetch(base + made.download);
  check(
    'it has a thumbnail and downloads as an MP4 named after it; there is no WebM of it',
    made.sources.webm === null && pictureSize(await bytesAt(made.poster)).startsWith('mjpeg ') && /attachment; filename="Both halves\.mp4"/.test(saved.headers.get('content-disposition') || '') &&
      (await saved.arrayBuffer()).byteLength === fs.statSync(wholeFile).size && (await statusOf(`/media/${whole}/source.webm`)) === 404,
    saved.headers.get('content-disposition'),
  );
  check('its folder holds the finished file and nothing half-made', /(^| )source\.mp4( |$)/.test(filesOf(whole)) && !/tmp|webm|graph/.test(filesOf(whole)), filesOf(whole));
  const partsAfter = [await watchOf(browser, opening), await watchOf(browser, quiet), await watchOf(browser, id)];
  check(
    'the clips stay as they were, and the new video joins them in the library',
    partsAfter.every((part, index) => part.status === 'ready' && part.durationMs === parts[index].durationMs && part.version === parts[index].version) &&
      idsOf(await libraryOf(browser)) === `${whole} ${libraryBefore}` && (await foldersOf()).total === ownCount + 1,
  );
  if (AI) {
    const spoken = made.cues.map((cue) => ({ at: cue.start, text: cue.text }));
    const lastStarts = partsSeconds[0] + partsSeconds[1];
    const heard = (pattern, from, to) => spoken.some((cue) => pattern.test(cue.text) && cue.at >= from && cue.at < to);
    check('the usual steps run on it: a transcript and a summary', made.steps.transcript.state === 'done' && made.steps.describe.state === 'done' && made.summary.length > 30, JSON.stringify(made.steps));
    check(
      'the transcript covers the first clip and the last, each at its place, and nothing is heard in the silent one',
      custom
        ? heard(/\w/, 0, partsSeconds[0]) && heard(/\w/, lastStarts - 0.5, wholeSeconds)
        : heard(/fellow|americans/i, 0, partsSeconds[0]) && heard(/country/i, lastStarts - 0.5, wholeSeconds) && !heard(/country/i, 0, lastStarts - 0.5) &&
            !spoken.some((cue) => cue.at > partsSeconds[0] + 0.5 && cue.at < lastStarts - 0.5),
      spoken.map((cue) => `${cue.at.toFixed(1)} ${cue.text}`).join(' | ').slice(0, 400),
    );
    check('a title the person typed is kept', made.title === 'Both halves');
    check('search finds the combined video by what is said in it', (await libraryOf(browser, '?q=country')).some((video) => video.id === whole) || !!custom);
  } else {
    check('with the AI off, its transcript and summary steps are off', made.steps.transcript.state === 'off' && made.steps.describe.state === 'off');
  }

  // Everything a recording can do, on the combined video.
  const visit = await watchOf(client(), whole);
  const wholeBeat = await beat(visit.viewToken, [[0, 9]], whole);
  const wholeComment = await teammate.call('POST', `/api/watch/${whole}/comments`, { text: 'Nice cut', at: 2 });
  const inLibrary = (await libraryOf(browser)).find((video) => video.id === whole);
  check(
    'anyone with the link can watch it, and views and comments are counted as for any video',
    visit.access === 'ok' && visit.isOwner === false && (await statusOf(visit.sources.mp4)) === 200 && wholeBeat.status === 200 && wholeComment.status === 201 &&
      (await browser.call('GET', `/api/videos/${whole}/insights`)).body.views === 1 && inLibrary.views === 1 && inLibrary.comments === 1 && inLibrary.durationMs === made.durationMs,
    JSON.stringify(inLibrary),
  );
  const embedHtml = await (await fetch(`${base}/embed/${whole}`)).text();
  const wholeOembed = await client().call('GET', `/api/oembed?url=${encodeURIComponent(`${base}/v/${whole}`)}&format=json`);
  check(
    'it embeds like any video, in its own shape',
    embedHtml.includes('<title>Both halves</title>') && wholeOembed.status === 200 && wholeOembed.body.title === 'Both halves' && wholeOembed.body.width / wholeOembed.body.height === 480 / 270,
    JSON.stringify(wholeOembed.body),
  );
  if (AI && !custom) {
    const pauses = (await browser.call('POST', `/api/videos/${whole}/edit?preview=1`, { removeSilences: true })).body;
    check('pauses are found in it, the silent clip among them', pauses.removedSeconds > partsSeconds[1] - 1 && pauses.removedSeconds < wholeSeconds / 2, JSON.stringify(pauses));
  }
  const shortened = await browser.call('POST', `/api/videos/${whole}/edit`, { trimStart: 2, trimEnd: wholeSeconds - 1 });
  made = await settle(browser, whole);
  fs.writeFileSync(wholeFile, await bytesAt(made.sources.mp4));
  check(
    'it can be edited: a trim makes it shorter',
    shortened.status === 202 && made.edited === true && made.steps.edit.state === 'done' && Math.abs(made.durationMs / 1000 - (wholeSeconds - 3)) < 0.6 && Math.abs(probe(wholeFile).duration - (wholeSeconds - 3)) < 0.6,
    `${shortened.status}, ${made.durationMs} ms`,
  );
  const frameSet = await browser.call('POST', `/api/videos/${whole}/thumbnail`, { at: 1 });
  check(
    'a frame of it can be the thumbnail',
    frameSet.status === 200 && (await watchOf(browser, whole)).sharing.customThumbnail === true && pictureSize(await bytesAt((await watchOf(browser, whole)).poster)) === 'mjpeg 480x270' &&
      (await browser.call('DELETE', `/api/videos/${whole}/thumbnail`)).status === 200,
  );
  const restored = await browser.call('DELETE', `/api/videos/${whole}/edit`);
  made = await watchOf(browser, whole);
  check(
    'and restored to its full length',
    restored.status === 200 && made.edited === false && Math.abs(made.durationMs / 1000 - wholeSeconds) < 0.6 && (await statusOf(made.sources.mp4)) === 200 && !/edit\.mp4|tmp/.test(filesOf(whole)),
    `${made.durationMs} ms, ${filesOf(whole)}`,
  );
  if (AI) {
    const again = await browser.call('POST', `/api/videos/${whole}/regenerate`);
    made = await settle(browser, whole);
    check(
      'its transcript and summary can be made again',
      again.status === 202 && made.steps.transcript.state === 'done' && made.steps.describe.state === 'done' && made.cues.length > 0 && made.title === 'Both halves' && made.summary.length > 30,
      JSON.stringify(made.steps),
    );
  }
  check(
    'who can watch works on it as on any video: private shuts everyone else out',
    (await patchVideo(whole, { visibility: 'private' })).status === 200 && (await reachOf(client(), whole)) === '403 denied 403 403 nothing' && (await statusOf(visit.sources.mp4)) === 403 &&
      (await patchVideo(whole, { visibility: 'link' })).status === 200 && (await watchOf(client(), whole)).access === 'ok' && (await statusOf(visit.sources.mp4)) === 200,
  );

  // Clips without any sound, by someone whose new videos go to the team library: the result has no sound either, and is listed.
  await setDefault(true, browser);
  const shareNow = await watchOf(browser, share);
  const silentAsked = await combine({ ids: [quiet, share] });
  await setDefault(false, browser);
  const mute = await settle(browser, silentAsked.body.id);
  const muteFile = path.join(OUT, 'combined-silent.mp4');
  fs.writeFileSync(muteFile, await bytesAt(mute.sources.mp4));
  info = probe(muteFile);
  check(
    'clips without sound combine into a video without sound, named "Combined video" when no title is given',
    silentAsked.status === 202 && mute.title === 'Combined video' && mute.titleSource === 'default' && mute.width === 320 && mute.height === 240 && info.video?.codec_name === 'h264' && !info.audio &&
      Math.abs(info.duration - (partsSeconds[1] + shareNow.durationMs / 1000)) < 0.6 && mute.cues.length === 0,
    `${info.duration}s, audio: ${info.audio?.codec_name}`,
  );
  check(
    "a combined video follows its maker's setting for the team library",
    mute.library.team === true && (await teamOf(teammate)).some((video) => video.id === mute.id && video.owner === 'Owner') && (await watchOf(browser, whole)).library.team === false,
  );

  // Joining never shares the clips more widely than they were: the new video takes the most restricted settings among them.
  const combinedSharing = async (ids) => {
    await setDefault(true, browser);
    const asked = await combine({ ids });
    await setDefault(false, browser);
    const seen = await watchOf(browser, asked.body.id);
    return { id: asked.body.id, ...seen.sharing, team: seen.library.team };
  };
  const listedBefore = { [opening]: (await watchOf(browser, opening)).library.team, [quiet]: (await watchOf(browser, quiet)).library.team };
  await patchVideo(quiet, { visibility: 'private' });
  await patchVideo(opening, { visibility: 'private' });
  const fromPrivate = await combinedSharing([opening, quiet]);
  const privateReach = [await reachOf(client(), fromPrivate.id), await reachOf(teammate, fromPrivate.id)];
  const privateListed = (await teamOf(teammate)).some((video) => video.id === fromPrivate.id);
  await patchVideo(quiet, { visibility: 'password', password: 'quiet secret' });
  await patchVideo(opening, { visibility: 'link', allowDownload: false });
  const fromPassword = await combinedSharing([opening, quiet]);
  const passwordGrant = (await client().call('POST', `/api/watch/${fromPassword.id}/unlock`, { password: 'quiet secret' })).body?.grant;
  const passwordReach = [
    (await client({ grant: passwordGrant }).call('GET', `/api/watch/${fromPassword.id}`)).status, (await client().call('GET', `/api/watch/${fromPassword.id}`)).status,
    (await teammate.call('GET', `/api/watch/${fromPassword.id}`)).status,
  ];
  await patchVideo(opening, { visibility: 'password', password: 'opening secret', allowDownload: true });
  const fromTwoPasswords = await combinedSharing([opening, quiet]);
  for (const clip of [opening, quiet]) await patchVideo(clip, { visibility: 'link', team: listedBefore[clip] });
  const shapes = [fromPrivate, fromPassword, fromTwoPasswords].map((made) => `${made.visibility} ${made.team} ${made.allowDownload}`);
  check(
    'a combined video is shared no more widely than its most private clip: private clips stay private and out of the team library, a password and a switched-off download carry over',
    shapes.join(', ') === 'private false true, password false false, private false true' && privateListed === false &&
      privateReach.join(' | ') === '403 denied 403 403 nothing | 403 denied 403 403 nothing' && fromPassword.hasPassword && passwordReach.join(' ') === '200 401 401' &&
      (await watchOf(browser, opening)).sharing.visibility === 'link' && (await watchOf(browser, quiet)).sharing.visibility === 'link',
    `${shapes.join(', ')}; ${privateReach.join(' | ')}; ${passwordReach}`,
  );
  await browser.call('POST', '/api/videos/delete', { ids: [fromPrivate.id, fromPassword.id, fromTwoPasswords.id] });

  // A failure: one clip's file is broken on the disk.
  const doomed = await record(extension, 'Doomed clip', quietFile, QUIET_SECONDS);
  fs.writeFileSync(path.join(DATA, 'videos', doomed, 'video.mp4'), 'not a video at all');
  const failing = await combine({ ids: [quiet, doomed], title: 'Will not work' });
  const broken = failing.body.id;
  const gaveUp = await waitFor(broken, 'failed');
  const brokenMine = await watchOf(browser, broken);
  const brokenTheirs = await watchOf(client(), broken);
  check(
    'when a clip cannot be read, the new video says so to its owner in plain words',
    failing.status === 202 && gaveUp && brokenMine.steps.combine.state === 'failed' && brokenMine.steps.combine.text === '"Doomed clip" cannot be played.' &&
      brokenMine.steps.transcript.state === 'off' && brokenMine.steps.describe.state === 'off',
    JSON.stringify(brokenMine.steps),
  );
  check(
    'a failed video has nothing to play, leaves no files, and tells visitors no details',
    brokenMine.sources.mp4 === null && brokenMine.sources.webm === null && brokenMine.download === null && filesOf(broken) === '' && brokenTheirs.status === 'failed' &&
      brokenTheirs.steps.combine.text === '' && (await statusOf(`/media/${broken}/video.mp4`)) === 404 && (await statusOf(`/media/${broken}/download`)) === 404,
    `files: "${filesOf(broken)}"`,
  );
  const reuse = await combine({ ids: [quiet, broken] });
  check(
    'it is listed as failed, cannot be edited or used as a clip, and the clips are untouched',
    (await libraryOf(browser)).find((video) => video.id === broken)?.status === 'failed' && reuse.status === 409 && /could not be made/.test(reuse.body.error) &&
      (await browser.call('POST', `/api/videos/${broken}/edit`, { trimStart: 1 })).status === 409 && (await watchOf(browser, quiet)).status === 'ready',
    JSON.stringify(reuse.body),
  );
  await patchVideo(broken, { team: true });
  check(
    "listed for the team, a failed video shows only in its owner's team library",
    (await teamOf(browser)).some((video) => video.id === broken) && (await teamOf(teammate)).every((video) => video.id !== broken) && (await patchVideo(broken, { team: false })).status === 200,
  );

  // One at a time: a second request waits its turn. A combined video can itself be a clip; a clip deleted while waiting stops the join.
  const longTake = await record(extension, 'Long take', longFile, LONG_SECONDS);

  // Viewing numbers measure what is in the video as it is now: what a viewer saw of a part that was cut away does not count.
  const longInsights = async () => (await browser.call('GET', `/api/videos/${longTake}/insights`)).body;
  const longViews = () => sql(DATA, 'SELECT id, ranges, watched_ms, counted_at, finished_at FROM views WHERE video_id = ? ORDER BY started_at', longTake);
  const earlyViewer = client();
  await beat((await earlyViewer.call('GET', `/api/watch/${longTake}`)).body.viewToken, [[0, 12]], longTake);
  await extension.call('POST', `/api/videos/${longTake}/edit`, { trimStart: 100, trimEnd: 110 });
  await settle(extension, longTake);
  await beat((await earlyViewer.call('GET', `/api/watch/${longTake}`)).body.viewToken, [[0, 1]], longTake);
  const afterCut = { stats: await longInsights(), row: longViews()[0] };
  await extension.call('DELETE', `/api/videos/${longTake}/edit`);
  const afterRestore = await longInsights();
  check(
    'after an edit, only what was watched of the video as it is now counts: a viewer who saw a part that was cut away has not finished it',
    Math.abs(afterCut.stats.durationSeconds - 10) < 0.2 && afterCut.stats.views === 1 && afterCut.row.finished_at === null && afterCut.row.watched_ms === 1000 &&
      Math.abs(afterCut.stats.averageShare - 0.1) < 0.01 && afterCut.stats.completionRate === 0 && afterCut.stats.people[0].watchedSeconds === 1 && !afterCut.stats.people[0].finished &&
      Math.abs(afterRestore.averageShare - 13 / LONG_SECONDS) < 0.01 && afterRestore.completionRate === 0 && afterRestore.people[0].watchedSeconds === 13,
    `${JSON.stringify(afterCut)} | ${JSON.stringify(afterRestore.people)}`,
  );

  // Anyone with the link can report what they played, so what is kept of it is bounded.
  const viewsBefore = longViews().length;
  const tokenFor = async () => (await client().call('GET', `/api/watch/${longTake}`)).body.viewToken;
  const crumbs = await beat(await tokenFor(), Array.from({ length: 60 }, (unused, index) => [index * 1.5, index * 1.5 + 0.0012]), longTake);
  const crumbsKept = longViews().length - viewsBefore;
  const roundToken = await tokenFor();
  await beat(roundToken, [[0.123, 0.987], [1.54, 1.56], [2, 2.3], [3.01, 4.26]], longTake);
  const rounded = longViews().at(-1).ranges;
  const skipper = await tokenFor();
  for (let part = 0; part < 3; part += 1) await beat(skipper, Array.from({ length: 20 }, (unused, index) => [(part * 20 + index) * 2, (part * 20 + index) * 2 + 0.6]), longTake);
  const skipped = JSON.parse(longViews().at(-1).ranges).length;
  // Thirty quiet minutes later, a view that never counted is over, and is cleared when the next one starts.
  sql(DATA, 'UPDATE views SET last_seen = last_seen - ? WHERE video_id = ?', 31 * 60 * 1000, longTake);
  await beat(await tokenFor(), [[0, 6]], longTake);
  const remaining = longViews();
  check(
    'what a viewer reports is kept to a tenth of a second, without crumbs, in at most 50 stretches, and a view that never counted is cleared once it is over',
    crumbs.status === 200 && crumbsKept === 0 && rounded === '[[0.1,1],[3,4.3]]' && skipped <= 50 && skipped >= 40 && remaining.length === viewsBefore + 2 &&
      remaining.every((row) => row.counted_at !== null),
    `${crumbsKept} kept from crumbs, ${rounded}, ${skipped} stretches, ${remaining.length} views of ${viewsBefore + 3}`,
  );

  const firstInLine = await combine({ ids: [mute.id, longTake], title: 'Twice over' });
  const secondInLine = await combine({ ids: [quiet, doomed], title: 'Too late' });
  const inLine = (await watchOf(browser, secondInLine.body.id)).steps.combine;
  const doomedGone = await extension.call('DELETE', `/api/videos/${doomed}`);
  const fractions = [];
  await until(async () => {
    const { status, steps } = await watchOf(browser, firstInLine.body.id);
    const { state, text, fraction } = steps.combine;
    if (state === 'running' && text === 'Combining the clips' && typeof fraction === 'number' && fraction !== fractions.at(-1)) fractions.push(fraction);
    return status !== 'processing';
  }, 180000);
  check(
    'the Combining step reports how far it is, going up while the clips are joined',
    fractions.some((fraction) => fraction > 0 && fraction < 1) && fractions.every((fraction, index) => index === 0 || fraction > fractions[index - 1]),
    fractions.map((fraction) => `${Math.round(fraction * 100)}%`).join(', '),
  );
  const twice = await settle(browser, firstInLine.body.id);
  check(
    'a combined video can be a clip of another one',
    firstInLine.status === 202 && twice.width === 320 && twice.height === 240 && Math.abs(twice.durationMs - mute.durationMs - LONG_SECONDS * 1000) < 800,
    `${twice.durationMs} ms`,
  );
  const tooLate = (await waitFor(secondInLine.body.id, 'failed')) && (await watchOf(browser, secondInLine.body.id));
  check(
    'a request waits its turn in the queue, and fails with a clear message when one of its clips is deleted meanwhile',
    secondInLine.status === 202 && inLine.state === 'waiting' && inLine.text === 'Waiting to combine the clips' && doomedGone.status === 200 &&
      tooLate && tooLate.steps.combine.text === 'One of the clips was deleted first.' && filesOf(secondInLine.body.id) === '',
    JSON.stringify(tooLate && tooLate.steps.combine),
  );

  // ---- several videos at once
  const pick = (ids, who = browser) => who.call('POST', '/api/videos/delete', { ids });
  const badDeletes = [
    (await pick([broken, autoListed])).status, (await pick([broken, 'no-such-video'])).status, (await pick([])).status, (await pick('everything')).status, (await pick([broken, broken])).status,
    (await pick([broken], teammate)).status, (await pick([broken], client())).status, (await pick([broken], elsewhereAs(browser))).status,
  ];
  check(
    'deleting several videos is all or nothing: one that is not yours, or a bad list, deletes none',
    badDeletes.join(' ') === '404 404 400 400 400 404 401 403' && (await watchOf(browser, broken)).status === 'failed' && (await watchOf(teammate, autoListed)).status === 'ready',
    badDeletes.join(' '),
  );
  // Deleting a video while it is being made stops the work on it, so whatever waits behind it in the queue goes ahead at once.
  const doomedJoin = await combine({ ids: [longTake, mute.id], title: 'Deleted while joining' });
  const joining = await until(async () => (await watchOf(browser, doomedJoin.body.id)).steps.combine?.fraction > 0, 60000);
  const joiners = ffmpegRuns().filter(([, parent]) => parent === server.pid).map(([pid]) => pid);
  const behind = (await browser.call('POST', '/api/videos', { title: 'Waiting behind' })).body.id;
  await browser.call('PUT', `/api/videos/${behind}/chunks/0`, fs.readFileSync(quietFile), true);
  await browser.call('POST', `/api/videos/${behind}/complete`, { durationMs: QUIET_SECONDS * 1000 });
  const deletedAt = Date.now();
  const joinGone = await browser.call('DELETE', `/api/videos/${doomedJoin.body.id}`);
  const joinersStopped = await until(() => !ffmpegRuns().some(([pid]) => joiners.includes(pid)), 3000);
  const behindReady = await until(async () => (await watchOf(browser, behind)).steps.video?.state === 'done', 15000);
  const behindAfter = Date.now() - deletedAt;
  await browser.call('DELETE', `/api/videos/${behind}`);
  check(
    'deleting a video while its clips are being joined stops the joining, and the next video in the queue is made at once',
    doomedJoin.status === 202 && joining && joiners.length > 0 && joinGone.status === 200 && joinersStopped && behindReady && behindAfter < 10000 &&
      !fs.existsSync(path.join(DATA, 'videos', doomedJoin.body.id)),
    `${joiners} joining, stopped ${joinersStopped}, next ready after ${behindAfter} ms`,
  );
  const cleared = await pick([secondInLine.body.id, twice.id, longTake]);
  check(
    'several videos are deleted at once, failed and combined ones too, with their files',
    cleared.status === 200 && cleared.body.deleted === 3 && [secondInLine.body.id, twice.id, longTake].every((video) => !fs.existsSync(path.join(DATA, 'videos', video))) &&
      (await fetch(`${base}/v/${twice.id}`)).status === 404 && (await statusOf(twice.sources.mp4)) === 404 && (await watchOf(browser, whole)).status === 'ready',
  );
  const muteGone = await browser.call('DELETE', `/api/videos/${mute.id}`);
  check(
    'a combined video is deleted like any other, and leaves the team library with it',
    muteGone.status === 200 && !fs.existsSync(path.join(DATA, 'videos', mute.id)) && (await teamOf(teammate)).every((video) => video.id !== mute.id) && (await watchOf(browser, quiet)).status === 'ready',
  );

  // ------------------------------------------------- sections, wording, documents ---
  console.log('\nCutting sections out');
  const craft = await record(browser, 'Craft', silent, SILENT_SECONDS);
  // No sound, so the transcript is put there by hand: a sentence with a misheard word, a pause, a sentence that opens with a filler word.
  const craftWords = [[0.5, ['We', 'shipped', 'the', 'knew', 'dashboard.']], [4, ['Um,', 'totals', 'are', 'wrong', 'for', 'mixed', 'currencies.']]].flatMap(([from, words]) =>
    words.map((text, index) => ({ start: Math.round((from + index * 0.4) * 10) / 10, end: Math.round((from + index * 0.4 + 0.3) * 10) / 10, text: ` ${text}` })));
  fs.writeFileSync(path.join(DATA, 'videos', craft, 'transcript.json'), JSON.stringify({ words: craftWords }));
  const craftWatch = `/api/watch/${craft}`;
  const HEARD = ['We shipped the knew dashboard.', 'Um, totals are wrong for mixed currencies.'];
  const editCraft = (body, who = browser, more = '') => who.call('POST', `/api/videos/${craft}/edit${more}`, body);
  const sectionPlan = await editCraft({ sections: [[2.6, 3.8]] }, browser, '?preview=1');
  check('a section to cut out is counted in the preview', sectionPlan.status === 200 && sectionPlan.body.cuts === 1 && sectionPlan.body.removedSeconds === 1.2 && sectionPlan.body.remainingSeconds === 6.8, JSON.stringify(sectionPlan.body));
  const manySections = Array.from({ length: 101 }, (unused, index) => [index * 0.05, index * 0.05 + 0.01]);
  const badSections = [];
  for (const sections of ['everything', [[3, 2]], [[1, 99]], [[2]], [['1', '2']], [[2, 2.05]], [[-1, 2]], manySections]) badSections.push((await editCraft({ sections })).status);
  check('sections that are not a start and a later end inside the video, or too many of them, are refused', badSections.join(' ') === '400 400 400 400 400 400 400 400', badSections.join(' '));
  const almostAll = await editCraft({ sections: [[0, 3.6], [3.9, 7.6]] });
  check('cuts that would leave almost nothing are refused', almostAll.status === 400 && /almost nothing/.test(almostAll.body.error), JSON.stringify(almostAll.body));
  const strangersCut = [(await editCraft({ sections: [[1, 2]] }, teammate)).status, (await editCraft({ sections: [[1, 2]] }, client())).status, (await editCraft({ sections: [[1, 2]] }, elsewhereAs(browser))).status];
  check('only the owner can cut sections out, and not from another website', strangersCut.join(' ') === '404 401 403' && (await watchOf(browser, craft)).edited === false, strangersCut.join(' '));
  const beforeCut = await watchOf(browser, craft);
  check(
    'the owner is told where pauses and filler words lie, and viewers are not',
    Array.isArray(beforeCut.editor.silences.ranges) && beforeCut.editor.fillers.count === 1 && Math.abs(beforeCut.editor.fillers.ranges[0][0] - 4) < 0.1 && beforeCut.editor.current === null &&
      (await watchOf(client(), craft)).editor === undefined,
    JSON.stringify(beforeCut.editor),
  );

  console.log('\nCorrecting the transcript');
  const fixCraft = (body, who = browser) => who.call('PATCH', `/api/videos/${craft}/transcript`, body);
  const linesOf = async (who = browser) => (await watchOf(who, craft)).cues;
  const writtenFilesOf = async (view) => {
    const out = [];
    for (const url of [view.captions, view.transcripts.srt, view.transcripts.text]) out.push(await (await fetch(base + url)).text());
    return out;
  };
  check(
    'a transcript that was never corrected has no marks, and its captions keep the plain address they always had',
    (await linesOf()).map((cue) => `${cue.text}${cue.fixed ? ' (fixed)' : ''}`).join(' | ') === HEARD.join(' | ') && beforeCut.captions === `/media/${craft}/captions.vtt?v=${beforeCut.version}`,
    beforeCut.captions,
  );
  const NIFTY = 'We shipped the nifty new dashboard.';
  const badFixes = [
    (await fixCraft({ line: 0, was: 'Something else.', text: NIFTY })).status, (await fixCraft({ line: 7, was: HEARD[0], text: NIFTY })).status, (await fixCraft({ line: '0', was: HEARD[0], text: NIFTY })).status,
    (await fixCraft({ line: 0, was: HEARD[0], text: '  ' })).status, (await fixCraft({ line: 0, was: HEARD[0] })).status, (await fixCraft({ line: 0, was: HEARD[0], text: 'word '.repeat(121) })).status,
  ];
  check('a correction for a line that is not there (any more), an empty one or an overlong one is refused', badFixes.join(' ') === '409 409 409 400 400 400', badFixes.join(' '));
  const strangersFix = [
    (await fixCraft({ line: 0, was: HEARD[0], text: NIFTY }, teammate)).status, (await fixCraft({ line: 0, was: HEARD[0], text: NIFTY }, client())).status,
    (await fixCraft({ line: 0, was: HEARD[0], text: NIFTY }, elsewhereAs(browser))).status,
  ];
  check('only the owner can correct the transcript, and not from another website', strangersFix.join(' ') === '404 401 403' && (await linesOf())[0].text === HEARD[0], strangersFix.join(' '));
  const fixedOnce = await fixCraft({ line: 0, was: HEARD[0], text: NIFTY });
  const ownerLines = await linesOf();
  const guestLines = await linesOf(client());
  check(
    'the owner corrects a line: the new wording shows, the line keeps its times, and the first wording is kept for the owner alone',
    fixedOnce.status === 200 && fixedOnce.body.changed === true && fixedOnce.body.corrected === 1 && ownerLines[0].text === NIFTY && ownerLines[0].fixed === true && ownerLines[0].original === HEARD[0] &&
      ownerLines[0].start === 0.5 && ownerLines[0].end === beforeCut.cues[0].end && ownerLines[1].fixed === undefined &&
      JSON.stringify(guestLines[0]) === JSON.stringify({ start: 0.5, end: beforeCut.cues[0].end, text: NIFTY }),
    JSON.stringify([fixedOnce.body, ownerLines[0], guestLines[0]]),
  );
  const fixedView = await watchOf(client(), craft);
  const [fixedVtt, fixedSrt, fixedTxt] = await writtenFilesOf(fixedView);
  check(
    'captions, subtitles and the text download carry the correction, at an address that changed so no old copy is shown',
    fixedVtt.includes(`00:00:00.500 --> 00:00:02.400\n${NIFTY}\n`) && fixedSrt.includes(`\r\n${NIFTY}\r\n`) && fixedTxt === `${NIFTY} ${HEARD[1]}\n` && !`${fixedVtt}${fixedSrt}${fixedTxt}`.includes('knew') &&
      fixedView.captions !== beforeCut.captions && fixedView.transcripts.text !== beforeCut.transcripts.text && fixedView.sources.mp4 === beforeCut.sources.mp4,
    JSON.stringify([fixedView.captions, beforeCut.captions, fixedTxt]),
  );
  check(
    'search finds the video by the corrected words',
    (await libraryOf(browser, '?q=nifty')).some((video) => video.id === craft) && !(await libraryOf(browser, '?q=knew')).some((video) => video.id === craft),
  );
  check('sending the same wording again changes nothing', (await fixCraft({ line: 0, was: NIFTY, text: NIFTY })).body.changed === false && (await watchOf(client(), craft)).captions === fixedView.captions);
  check('the words as first heard stay on disk untouched', JSON.parse(fs.readFileSync(path.join(DATA, 'videos', craft, 'transcript.json'), 'utf8')).words[3].text === ' knew' && fs.existsSync(path.join(DATA, 'videos', craft, 'fixes.json')));

  console.log('\nDocuments');
  const docsUrl = `/api/videos/${craft}/documents`;
  const docsOf = async (who = browser, video = craft) => (await who.call('GET', `/api/watch/${video}/documents`)).body;
  const askFor = (kind, who = browser) => who.call('POST', docsUrl, { kind });
  const mineDocs = await docsOf();
  check(
    'the owner is told which documents can be written and what stands in the way',
    mineDocs.documents.length === 0 && mineDocs.kinds.join(' ') === 'guide bug notes message' && mineDocs.blocked === (AI ? '' : 'off') && typeof mineDocs.modelReady === 'boolean' &&
      JSON.stringify(await docsOf(client())) === '{"documents":[]}',
    JSON.stringify(mineDocs),
  );
  const strangersAsk = [(await askFor('guide', teammate)).status, (await askFor('guide', client())).status, (await askFor('guide', elsewhereAs(browser))).status, (await askFor('poem')).status, (await askFor()).status];
  check('only the owner can ask for a document, not from another website, and only for a kind there is', strangersAsk.join(' ') === '404 401 403 400 400' && (await docsOf()).documents.length === 0, strangersAsk.join(' '));
  if (!AI) {
    const refusedOff = await askFor('guide');
    check('with AI turned off, asking for a document is refused with the reason', refusedOff.status === 409 && /turned off/.test(refusedOff.body.error) && (await docsOf()).documents.length === 0, JSON.stringify(refusedOff.body));
  }
  const tooQuiet = await browser.call('POST', `/api/videos/${quiet}/documents`, { kind: 'notes' });
  check('a video in which nothing is said gets no document', tooQuiet.status === 409 && (!AI || (/too little/.test(tooQuiet.body.error) && (await docsOf(browser, quiet)).blocked === 'silent')), JSON.stringify(tooQuiet.body));
  // Asked by the teammate about their own silent video, so the owner's allowance stays whole for the writing further down.
  const hush = await record(teammate, 'Hush', silent, SILENT_SECONDS);
  const askedAgain = [];
  for (let round = 0; round < 22; round += 1) askedAgain.push((await teammate.call('POST', `/api/videos/${hush}/documents`, { kind: 'message' })).status);
  check('asking for documents over and over is slowed down', askedAgain.slice(0, 20).every((status) => status === 409) && askedAgain[20] === 429 && askedAgain[21] === 429, askedAgain.join(' '));
  await teammate.call('DELETE', `/api/videos/${hush}`);
  // Writing needs the language model, which is tried further down on a video with real speech. Here two finished documents are put in place by hand.
  const GUIDE_TEXT = '# See the dashboard\n\n## Steps\n\n1. **Open the dashboard** (0:04)\n   It is *new*. See [the notes](https://example.com/notes) or [this](javascript:alert(1)).\n2. **Check totals** (9:59)\n\n<img src=x onerror="window.hacked=1">\n\nWatch the video: https://example.com/v/craft\n';
  for (const [kind, text] of [['guide', GUIDE_TEXT], ['notes', '# Notes\n\n- One point\n']]) {
    sql(DATA, "INSERT INTO documents (video_id, kind, markdown, state, note, written_at, updated_at) VALUES (?, ?, ?, 'done', '', ?, ?)", craft, kind, text, Date.now(), Date.now());
  }
  const patchDoc = (kind, body, who = browser) => who.call('PATCH', `${docsUrl}/${kind}`, body);
  const hidden = await docsOf(client());
  check(
    'a document is for the owner alone until it is shown to viewers',
    (await docsOf()).documents.map((doc) => `${doc.kind} ${doc.state} ${doc.shown} ${doc.stale}`).join(' | ') === 'guide done false false | notes done false false' && hidden.documents.length === 0 &&
      (await watchOf(client(), craft)).documents.length === 0 && (await watchOf(browser, craft)).documents.join(' ') === 'guide notes',
    JSON.stringify(hidden),
  );
  const strangersShow = [(await patchDoc('guide', { shown: true }, teammate)).status, (await patchDoc('guide', { shown: true }, client())).status, (await patchDoc('guide', { shown: true }, elsewhereAs(browser))).status];
  check('only the owner can show a document to viewers, and not from another website', strangersShow.join(' ') === '404 401 403' && (await docsOf(teammate)).documents.length === 0, strangersShow.join(' '));
  const shownNow = await patchDoc('guide', { shown: true });
  const forGuests = await docsOf(client());
  check(
    'once shown, viewers who can watch the video can read that document, and only that one',
    shownNow.status === 200 && shownNow.body.document.shown === true && forGuests.documents.length === 1 && forGuests.documents[0].kind === 'guide' && forGuests.documents[0].markdown === GUIDE_TEXT &&
      forGuests.documents[0].state === undefined && (await watchOf(client(), craft)).documents.join(' ') === 'guide' && (await docsOf(teammate)).documents.length === 1,
    JSON.stringify(forGuests),
  );
  await patchVideo(craft, { visibility: 'private' });
  const shutOut = [(await client().call('GET', `${craftWatch}/documents`)).status, (await teammate.call('GET', `${craftWatch}/documents`)).status, (await browser.call('GET', `${craftWatch}/documents`)).status];
  await patchVideo(craft, { visibility: 'password', password: 'craft secret' });
  const lockedOut = (await client().call('GET', `${craftWatch}/documents`)).status;
  const craftGrant = (await client().call('POST', `${craftWatch}/unlock`, { password: 'craft secret' })).body.grant;
  const withPassword = await client({ grant: craftGrant }).call('GET', `${craftWatch}/documents`);
  await patchVideo(craft, { visibility: 'link' });
  check(
    'a shown document is still only for people who may watch: a private video keeps it to its owner, a password must be given first',
    shutOut.join(' ') === '403 403 200' && lockedOut === 401 && withPassword.status === 200 && withPassword.body.documents.length === 1,
    `${shutOut.join(' ')}, ${lockedOut}, ${withPassword.status}`,
  );
  const badDocs = [
    (await patchDoc('guide', { markdown: ' \n ' })).status, (await patchDoc('guide', { markdown: 'x'.repeat(50_001) })).status, (await patchDoc('guide', { markdown: 12 })).status, (await patchDoc('guide', { shown: 'yes' })).status,
    (await patchDoc('poem', { shown: true })).status, (await patchDoc('message', { shown: true })).status, (await browser.call('PATCH', docsUrl, { shown: true })).status,
  ];
  check('an empty or overlong text, a switch that is not on or off, and a document that does not exist are refused', badDocs.join(' ') === '400 400 400 400 400 404 404' && (await docsOf(client())).documents[0].markdown === GUIDE_TEXT, badDocs.join(' '));

  // The cut also takes the pause between the two sentences out, so the second one moves 1.2 seconds earlier.
  check('cutting a section out is accepted', (await editCraft({ sections: [[2.6, 3.8]] })).status === 202);
  let cutView = await settle(browser, craft);
  const cutFile = path.join(OUT, 'craft-cut.mp4');
  fs.writeFileSync(cutFile, Buffer.from(await (await fetch(base + cutView.sources.mp4)).arrayBuffer()));
  check(
    'the section is gone from the video, and the editor remembers it',
    cutView.edited === true && Math.abs(probe(cutFile).duration - 6.8) < 0.3 && Math.abs(cutView.durationMs - 6800) < 300 && JSON.stringify(cutView.editor.current.sections) === '[[2.6,3.8]]',
    `${probe(cutFile).duration}s, ${JSON.stringify(cutView.editor.current)}`,
  );
  check(
    'the transcript follows the cut and keeps its correction',
    cutView.cues.length === 2 && cutView.cues[0].text === NIFTY && cutView.cues[0].fixed === true && Math.abs(cutView.cues[1].start - 2.8) < 0.01 && cutView.cues[1].text === HEARD[1],
    JSON.stringify(cutView.cues),
  );
  const staleNow = await docsOf();
  check(
    'documents written before an edit are marked as possibly out of date, for the owner and for viewers',
    staleNow.documents.every((doc) => doc.stale === true) && (await docsOf(client())).documents[0].stale === true,
    JSON.stringify(staleNow.documents.map((doc) => doc.stale)),
  );
  const OFF = 'Um, totals are off for mixed currencies.';
  const fixedWhileCut = await fixCraft({ line: 1, was: HEARD[1], text: OFF });
  const rewritten = await patchDoc('guide', { markdown: '# By hand\r\n\r\nSee (0:02).' });
  check(
    'the owner can edit a document as text, which also clears the mark',
    rewritten.status === 200 && rewritten.body.document.markdown === '# By hand\n\nSee (0:02).\n' && rewritten.body.document.stale === false && rewritten.body.document.shown === true &&
      (await docsOf(client())).documents[0].markdown === '# By hand\n\nSee (0:02).\n' && (await docsOf()).documents[1].stale === true,
    JSON.stringify(rewritten.body),
  );
  check('restoring after a section cut is accepted', (await browser.call('DELETE', `/api/videos/${craft}/edit`)).status === 200);
  cutView = await watchOf(browser, craft);
  const [, , restoredTxt] = await writtenFilesOf(cutView);
  check(
    'the full recording is back with every correction in place, also the one made while it was cut',
    fixedWhileCut.status === 200 && cutView.edited === false && Math.abs(cutView.durationMs - SILENT_SECONDS * 1000) < 100 && cutView.editor.current === null &&
      cutView.cues.map((cue) => `${cue.start} ${cue.text} ${cue.fixed}`).join(' | ') === `0.5 ${NIFTY} true | 4 ${OFF} true` && restoredTxt === `${NIFTY} ${OFF}\n`,
    JSON.stringify(cutView.cues),
  );
  check('restoring marks a document that the owner edited as possibly out of date again', (await docsOf()).documents[0].stale === true);
  const undone = await fixCraft({ line: 1, was: OFF, original: true });
  check(
    'a correction can be taken back, which brings the first wording back everywhere',
    undone.status === 200 && undone.body.corrected === 1 && (await linesOf())[1].fixed === undefined && (await linesOf(client()))[1].text === HEARD[1] &&
      (await writtenFilesOf(await watchOf(client(), craft)))[2] === `${NIFTY} ${HEARD[1]}\n`,
    JSON.stringify(undone.body),
  );
  const hiddenAgain = await patchDoc('guide', { shown: false });
  check('a document can be hidden from viewers again', hiddenAgain.body.document.shown === false && (await docsOf(client())).documents.length === 0 && (await watchOf(client(), craft)).documents.length === 0);
  const removeDoc = (kind, who = browser) => who.call('DELETE', `${docsUrl}/${kind}`);
  const strangersRemove = [(await removeDoc('notes', teammate)).status, (await removeDoc('notes', client())).status, (await removeDoc('notes', elsewhereAs(browser))).status, (await removeDoc('poem')).status];
  check('only the owner can delete a document', strangersRemove.join(' ') === '404 401 403 400' && (await docsOf()).documents.length === 2, strangersRemove.join(' '));
  check('the owner deletes a document', (await removeDoc('notes')).status === 200 && (await docsOf()).documents.map((doc) => doc.kind).join() === 'guide');

  if (AI) {
    console.log('\nDocuments written by the language model, and redoing the transcript');
    const heardFirst = (await watchOf(browser, id)).cues[0];
    const firstWord = heardFirst.text.split(' ')[0];
    const corrected = `Indeed ${heardFirst.text.split(' ').slice(1).join(' ')}`;
    const fixMain = (body) => browser.call('PATCH', `/api/videos/${id}/transcript`, body);
    check('a line of a real transcript is corrected', (await fixMain({ line: 0, was: heardFirst.text, text: corrected })).body.changed === true && (await watchOf(client(), id)).cues[0].text === corrected, corrected);
    await extension.call('POST', `/api/videos/${id}/regenerate`);
    check('the transcript cannot be corrected while it is being made again', (await fixMain({ line: 0, was: corrected, text: heardFirst.text })).status === 409);
    const redone = await settle(extension, id);
    check(
      'redoing the transcript keeps a correction where the same words are heard at the same moment',
      redone.steps.transcript.state === 'done' && redone.cues[0].text === corrected && redone.cues[0].fixed === true && redone.cues[0].original === heardFirst.text,
      JSON.stringify(redone.cues[0]),
    );

    const mainDocs = async () => (await browser.call('GET', `/api/watch/${id}/documents`)).body.documents;
    const write = (kind) => browser.call('POST', `/api/videos/${id}/documents`, { kind });
    const asked = [await write('notes'), await write('message'), await write('notes')];
    check(
      'documents are queued one after the other, and one that is being written is not asked for twice',
      asked.map((answer) => answer.status).join(' ') === '202 202 409' && ['waiting', 'running'].includes(asked[0].body.document.state) && asked[1].body.document.state === 'waiting' && (await mainDocs()).length === 2,
      JSON.stringify(asked.map((answer) => answer.body)),
    );
    check('a document cannot be edited or shown while it is being written',
      (await browser.call('PATCH', `/api/videos/${id}/documents/message`, { markdown: 'Mine' })).status === 409 && (await browser.call('PATCH', `/api/videos/${id}/documents/message`, { shown: true })).status === 409);
    const seen = new Set();
    const writingStarted = Date.now();
    const written = await until(async () => {
      const docs = await mainDocs();
      for (const doc of docs) if (doc.state === 'running' && doc.note) seen.add(doc.note.replace(/\d+/g, 'N'));
      if (docs.filter((doc) => doc.state === 'running').length > 1) seen.add('two at once');
      return docs.every((doc) => ['done', 'failed'].includes(doc.state));
    }, 20 * 60 * 1000);
    console.log(`      writing two documents took ${Math.round((Date.now() - writingStarted) / 1000)} s`);
    const [notesDoc, messageDoc] = await mainDocs();
    check('both documents were written', written && notesDoc.state === 'done' && messageDoc.state === 'done', JSON.stringify([notesDoc.state, notesDoc.note, messageDoc.state, messageDoc.note]));
    check('progress was shown while they were written, one at a time', [...seen].some((note) => /Writing the (notes|message)/.test(note)) && !seen.has('two at once'), [...seen].join(' | '));
    const linkLine = `\n\nWatch the video: ${base}/v/${id}\n`;
    check(
      'notes come back as Markdown with key points, ending with the link to the video',
      notesDoc.markdown.startsWith('# ') && notesDoc.markdown.includes('\n## Key points\n\n- ') && notesDoc.markdown.endsWith(linkLine) && notesDoc.stale === false && notesDoc.shown === false,
      JSON.stringify(notesDoc.markdown),
    );
    const messageBody = messageDoc.markdown.slice(0, -linkLine.length);
    check('the message is a few sentences, ending with the link to the video', messageDoc.markdown.endsWith(linkLine) && messageBody.length > 30 && messageBody.length <= 900 && !messageBody.includes('\n#'), JSON.stringify(messageDoc.markdown));
    if (!custom) {
      const mentioned = `${notesDoc.markdown} ${messageDoc.markdown}`.toLowerCase();
      check('what they say comes from the recording', /country/.test(mentioned) && !/\d{2,}/.test(mentioned.replaceAll(`${base}/v/${id}`.toLowerCase(), '')), mentioned.slice(0, 200));
    }
    console.log(`      notes:\n${notesDoc.markdown.replace(/^/gm, '        ')}`);
    console.log(`      message:\n${messageDoc.markdown.replace(/^/gm, '        ')}`);
    // A guide points into the video. A recording this short may give nothing to guide anyone through, which is said plainly.
    await write('guide');
    const guideOf = async () => (await mainDocs()).find((doc) => doc.kind === 'guide');
    await until(async () => ['done', 'failed'].includes((await guideOf()).state), 10 * 60 * 1000);
    const guideDoc = await guideOf();
    const lineStarts = new Set((await watchOf(browser, id)).cues.map((cue) => clock(cue.start)));
    const guideTimes = [...guideDoc.markdown.matchAll(/\((\d+:\d\d)\)/g)].map((match) => match[1]);
    check(
      'every moment a guide names is the start of a caption line',
      guideDoc.state === 'done'
        ? guideDoc.markdown.startsWith('# ') && guideDoc.markdown.endsWith(linkLine) && guideTimes.length > 0 && guideTimes.every((time) => lineStarts.has(time))
        : /says too little/.test(guideDoc.note) && guideDoc.markdown === '',
      JSON.stringify(guideDoc),
    );
    console.log(`      guide:\n${(guideDoc.markdown || guideDoc.note).replace(/^/gm, '        ')}`);
    check('viewers do not see documents that were not shown to them', (await client().call('GET', `/api/watch/${id}/documents`)).body.documents.length === 0);
    const back = await fixMain({ line: 0, was: corrected, original: true });
    check(
      'correcting the transcript afterwards marks the documents as possibly out of date',
      back.body.changed === true && (await watchOf(client(), id)).cues[0].text.startsWith(firstWord) && (await mainDocs()).every((doc) => doc.stale === !!doc.markdown),
    );
  }

  // --------------------------------------------------------------- browser ---
  console.log('\nThe watch page in a browser');
  let chromium = null;
  try {
    ({ chromium } = createRequire(import.meta.url)('playwright'));
  } catch {
    console.log('      skipped: Playwright is not installed');
  }
  if (chromium) {
    // The browser gets no way out to the network, so anything a page tried to load from elsewhere would fail.
    // "localhost" stays reachable too: it stands in for another website that embeds a video.
    // The headless browser ignores --no-proxy-server when the environment names a proxy, so it is not told of one.
    const withoutProxy = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));
    const chrome = await chromium.launch({ env: withoutProxy, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    try {
      const problems = [];
      // `refusals`: the page is expected to be told no by the server (a password is needed, a file was cut off, a
      // bad entry was sent on purpose); the browser notes each of those in its console.
      const open = async (cookie, width, url = `/v/${id}`, { refusals = false, height = 800 } = {}) => {
        const context = await chrome.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        if (cookie) await context.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base }]);
        const tab = await context.newPage();
        const expected = (text) => refusals && /the server responded with a status of 40[013] /.test(text);
        tab.on('console', (message) => message.type() === 'error' && !expected(message.text()) && problems.push(message.text()));
        tab.on('pageerror', (error) => problems.push(String(error)));
        tab.on('request', (request) => request.url().startsWith(base) || /^(blob|data):/.test(request.url()) || problems.push(`loaded ${request.url()}`));
        tab.on('dialog', (dialog) => dialog.accept());
        await tab.goto(base + url);
        return tab;
      };
      const fits = (tab) => tab.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
      const viewsBefore = (await insightsOf()).views;
      const thumbsBefore = (await feedOf(client())).reactions.counts['👍'];

      const guest = await open(null, 1280);
      await guest.waitForFunction(() => document.getElementById('video').readyState >= 2, null, { timeout: 20000 });
      check(
        'a guest sees the player, the reaction bar, the strip and the tabs, but not the insights',
        (await guest.isVisible('#reactions .react')) && (await guest.isVisible('#strip')) && (await guest.isVisible('#tab-comments')) && !(await guest.isVisible('#tab-insights')),
      );
      await guest.evaluate(() => {
        const player = document.getElementById('video');
        player.muted = true;
        return player.play();
      });
      await guest.waitForFunction(() => document.getElementById('video').currentTime > 6.2, null, { timeout: 30000 });
      await guest.evaluate(() => document.getElementById('video').pause());
      check('the player reports what was played, and it becomes a view', await until(async () => (await insightsOf()).views === viewsBefore + 1));

      const thumbs = guest.locator('#reactions .react').first();
      await thumbs.click();
      check('a reaction floats up over the player', await until(async () => (await guest.locator('#floaters .floater', { hasText: '👍' }).count()) > 0, 2000));
      check('it is counted on its button and marked on the strip', (await until(async () => (await thumbs.locator('.n').textContent()) === String(thumbsBefore + 1))) && (await guest.locator('#strip-reactions .mark').count()) > 0);

      await guest.click('#tab-comments');
      check('a guest is asked for a name', await guest.isVisible('#guest-name'));
      await guest.fill('#guest-name', 'Browser guest');
      await guest.fill('#comment-text', 'See https://example.com/page. <img src=x onerror="window.hacked=1">');
      await guest.click('#comment-post');
      const mine = guest.locator('.comment', { hasText: 'Browser guest' });
      await mine.waitFor();
      check(
        'a comment shows its link as a safe link and its markup as plain text',
        (await mine.locator('a[href="https://example.com/page"][rel="noopener noreferrer"][target="_blank"]').count()) === 1 &&
          (await guest.locator('#comments-list img').count()) === 0 &&
          (await guest.evaluate(() => window.hacked)) === undefined &&
          (await mine.locator('.said').textContent()).includes('<img src=x'),
      );
      check('the comment is marked on the strip', (await guest.locator('#strip-comments .mark').count()) > 0);
      await guest.evaluate(() => (document.getElementById('video').currentTime = 0));
      await mine.locator('.at').click();
      check('clicking the time on a comment jumps there', await until(() => guest.evaluate(() => document.getElementById('video').currentTime > 5)));
      await guest.evaluate(() => document.getElementById('video').pause());
      await post(browser, { text: 'Posted from elsewhere' });
      check("someone else's comment shows up without reloading", await until(async () => (await guest.locator('.comment', { hasText: 'Posted from elsewhere' }).count()) === 1, 25000));
      await mine.locator('button', { hasText: 'Delete' }).click();
      check('a guest can delete their own comment on the page', await until(async () => (await guest.locator('.comment', { hasText: 'Browser guest' }).count()) === 0));

      const mineTab = await open(browser.state.cookie, 1280);
      await mineTab.click('#tab-insights');
      await mineTab.waitForSelector('#insights-panel svg.chart path.line');
      check('the owner sees the numbers, the retention curve and the viewers', (await mineTab.locator('#insights-panel .stat').count()) === 4 && (await mineTab.locator('#insights-panel .people li').count()) === viewsBefore + 1);
      await mineTab.click('#share');
      check('the owner can choose who may comment, in the Share dialog', (await mineTab.isVisible('#comments-setting')) && (await mineTab.inputValue('#comments-setting')) === 'anyone');
      await mineTab.keyboard.press('Escape');
      check('the header shows unread activity', await until(async () => (await mineTab.isVisible('#activity-count')) && Number(await mineTab.textContent('#activity-count')) >= 2));
      // All five tabs, one with a comment count, stay on one row, wide and narrow; where they do not fit, the row scrolls sideways.
      const mineSlim = await open(browser.state.cookie, 390);
      await mineSlim.waitForSelector('#tab-insights:not([hidden])');
      await mineSlim.click('#tab-insights');
      const tabRows = async (tab) =>
        tab.evaluate(() => {
          for (const name of ['transcript', 'chapters', 'comments', 'documents', 'insights']) document.getElementById(`tab-${name}`).hidden = false;
          document.getElementById('tab-comments').textContent = 'Comments (12)';
          return new Set([...document.querySelectorAll('.side .tabs button')].map((button) => button.getBoundingClientRect().top)).size;
        });
      const rowsWide = await tabRows(mineTab);
      const rowsNarrow = await tabRows(mineSlim);
      check('the five tabs beside the video stay on one row at 1280 and at 390 pixels', rowsWide === 1 && rowsNarrow === 1 && (await fits(mineSlim)), `${rowsWide} and ${rowsNarrow} rows`);

      const library = await open(browser.state.cookie, 390, '/');
      await library.waitForSelector('.tile');
      check('library cards show views and comments', /\d+ views? · \d+ comments?/.test(await library.locator('.tile', { hasText: view.title }).textContent()));

      const feedTab = await open(browser.state.cookie, 390, '/activity');
      await feedTab.waitForSelector('.feed .item');
      check('the activity page lists what happened, unread items marked', (await feedTab.locator('.item.unread').count()) >= 2 && (await feedTab.locator('.feed').textContent()).includes('A guest watched'));
      const narrow = await open(null, 390);
      await narrow.waitForSelector('#reactions .react');
      await narrow.click('#tab-comments');
      check('nothing runs off the side at 390 pixels wide', (await fits(narrow)) && (await fits(feedTab)) && (await fits(library)));

      // Who may comment changes while a guest has the page open: the page follows at its next check of the comments.
      const setComments = async (value, ...tabs) => {
        await browser.call('PATCH', `/api/videos/${id}`, { comments: value });
        for (const tab of tabs) await tab.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      };
      const talkState = (tab) =>
        tab.evaluate(() => {
          const shown = (name) => !document.getElementById(name).hidden;
          return [shown('tab-comments'), shown('composer'), shown('engage'), document.getElementById('comments-note').textContent, document.getElementById('comment-text').value].join(' | ');
        });
      await narrow.fill('#guest-name', 'Half way');
      await narrow.fill('#comment-text', 'Half typed');
      await setComments('off', narrow);
      const offShown = await until(async () => (await talkState(narrow)) === 'true | false | false | Comments and reactions have been turned off for this video. | Half typed');
      const offState = await talkState(narrow);
      const openedWhileOff = await open(null, 390);
      await openedWhileOff.waitForSelector('#video');
      await until(async () => (await openedWhileOff.evaluate(() => !!document.querySelector('#meta').textContent)));
      const noTabWhileOff = await openedWhileOff.isHidden('#tab-comments');
      await setComments('members', narrow, openedWhileOff);
      const membersShown = await until(async () => /^true \| false \| (true|false) \| Only people signed in to this server can comment/.test(await talkState(narrow)));
      const tabBack = await until(async () => (await openedWhileOff.isVisible('#tab-comments')));
      await setComments('anyone', narrow);
      const openAgain = await until(async () => /^true \| true \| true \| .*\| Half typed$/.test(await talkState(narrow)));
      check(
        'a change to who may comment reaches pages already open: turned off, the composer goes and the page says so, keeping what was typed; turned on, the Comments tab comes back',
        offShown && noTabWhileOff && membersShown && tabBack && openAgain,
        `${offState} || ${await talkState(narrow)}`,
      );
      await feedTab.click('#read-all');
      check(
        'marking all as read clears the unread marks',
        (await until(async () => (await feedTab.locator('.item.unread').count()) === 0)) && (await browser.call('GET', '/api/activity/unread')).body.unread === 0,
      );

      // ---- sharing
      console.log('\nSharing in a browser');
      const stateOf = async () => (await browser.call('GET', shareWatch)).body;
      const playable = (tab) => tab.waitForFunction(() => document.getElementById('video').readyState >= 2, null, { timeout: 20000 });
      const nowAt = (tab) => tab.evaluate(() => document.getElementById('video').currentTime);
      const playing = (tab) => tab.evaluate(() => document.getElementById('video').currentSrc);
      const focusedId = (tab) => tab.evaluate(() => document.activeElement.id);
      const clipboard = (tab) => tab.evaluate(() => navigator.clipboard.readText());
      const says = (tab, selector, text) => until(async () => (await tab.textContent(selector)) === text);
      const shareAddress = `${base}/v/${share}`;

      // The dialog: a proper one, for the keyboard too.
      const sharer = await open(browser.state.cookie, 1280, `/v/${share}`, { refusals: true });
      await playable(sharer);
      await sharer.evaluate(() => (document.getElementById('video').currentTime = 5.4));
      await sharer.focus('#share');
      await sharer.keyboard.press('Enter');
      const modal = () => sharer.evaluate(() => document.getElementById('share-dialog').matches(':modal'));
      check('Share opens a dialog over the page, with the focus on its first action', (await modal()) && (await focusedId(sharer)) === 'share-copy');
      const stops = new Set();
      let inside = true;
      for (let presses = 0; presses < 40; presses += 1) {
        await sharer.keyboard.press('Tab');
        inside &&= await sharer.evaluate(() => document.getElementById('share-dialog').contains(document.activeElement));
        stops.add(await focusedId(sharer));
      }
      check(
        'Tab goes round inside the dialog and never out to the page behind it',
        inside && ['share-close', 'share-link', 'share-download', 'comments-setting', 'share-embed-code', 'share-cta-url'].every((stop) => stops.has(stop)),
        [...stops].join(' '),
      );
      await sharer.focus('#share-close');
      await sharer.keyboard.press('Shift+Tab');
      check('Shift+Tab from the first control goes to the last', await sharer.evaluate(() => document.activeElement.matches('#share-cta button[type="submit"]')));
      await sharer.keyboard.press('Escape');
      check('Escape closes the dialog and the focus goes back to the Share button', !(await modal()) && (await focusedId(sharer)) === 'share');

      await sharer.click('#share');
      await sharer.click('#share-copy');
      const plainLink = await clipboard(sharer);
      await sharer.check('#share-at');
      await sharer.click('#share-copy');
      check(
        'the link is copied as it is, or starting at the moment the player is at',
        plainLink === shareAddress && (await sharer.textContent('#share-at-text')) === 'Start at 0:05' && (await clipboard(sharer)) === `${shareAddress}?t=5` && (await sharer.textContent('#share-copy-state')) === 'Link copied',
        `${plainLink} then ${await clipboard(sharer)}`,
      );
      // On a plain http address that is not this computer, browsers give pages no clipboard; the page then copies the old way.
      await sharer.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new Error('not offered'))));
      await sharer.uncheck('#share-at');
      await sharer.click('#share-copy');
      check('copying also works where the browser offers pages no clipboard', (await clipboard(sharer)) === shareAddress && (await focusedId(sharer)) === 'share-copy', await clipboard(sharer));

      const embedCode = () => sharer.inputValue('#share-embed-code');
      const fixedCode = await embedCode();
      await sharer.selectOption('#share-embed-size', '1280');
      const largeCode = await embedCode();
      await sharer.selectOption('#share-embed-size', 'fluid');
      const fluidCode = await embedCode();
      await sharer.click('#share-embed-copy');
      check(
        'the embed code comes in fixed sizes and in one that follows the page it is on',
        fixedCode === `<iframe src="${base}/embed/${share}" title="${escapedTitle}" width="640" height="360" frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen></iframe>` &&
          largeCode.includes(' width="1280" height="720" ') && fluidCode.startsWith('<div style="position:relative;padding-bottom:56.25%;height:0;"><iframe ') && (await clipboard(sharer)) === fluidCode,
        fixedCode,
      );

      await sharer.fill('#share-cta-label', 'Book a call');
      await sharer.fill('#share-cta-url', 'javascript:alert(1)');
      await sharer.click('#share-cta button[type="submit"]');
      const badAddress = await until(async () => /http/.test(await sharer.textContent('#share-cta-state')));
      const stillNone = (await stateOf()).cta === null;
      await sharer.fill('#share-cta-url', 'https://example.com/book');
      await sharer.click('#share-cta button[type="submit"]');
      check(
        'the owner adds a button in the dialog; an address that is not a web address is refused',
        badAddress && stillNone && (await says(sharer, '#share-cta-state', 'Button saved')) && (await stateOf()).cta?.url === 'https://example.com/book' && (await sharer.isVisible('#share-cta-remove')),
        await sharer.textContent('#share-cta-state'),
      );

      await sharer.uncheck('#share-download');
      const downloadsOff = await until(async () => (await stateOf()).sharing.allowDownload === false);
      await sharer.uncheck('#share-embed');
      const embedsOff = await until(async () => (await stateOf()).sharing.allowEmbed === false && !(await sharer.isVisible('#share-embed-part')));
      await sharer.check('#share-embed');
      const embedsOn = await until(async () => (await stateOf()).sharing.allowEmbed === true && (await sharer.isVisible('#share-embed-code')));
      check('the switches for downloading and embedding are saved as they are flipped', downloadsOff && embedsOff && embedsOn && (await sharer.textContent('#share-switch-state')) === 'Saved');
      await sharer.selectOption('#comments-setting', 'members');
      const commentsLimited = await until(async () => (await stateOf()).comments === 'members');
      await sharer.selectOption('#comments-setting', 'anyone');
      check('who may comment is chosen here too', commentsLimited && (await until(async () => (await stateOf()).comments === 'anyone')));

      await sharer.check('input[name="visibility"][value="password"]');
      await sharer.fill('#share-password', 'browser password');
      await sharer.click('#share-access-save');
      check(
        'who can watch and the password are set in the dialog; the embed code then leaves the title out',
        (await says(sharer, '#share-access-state', 'Saved')) && (await stateOf()).sharing.visibility === 'password' && (await unlock(client(), 'browser password')).status === 200 &&
          (await sharer.inputValue('#share-password')) === '' && (await sharer.textContent('#share-embed-note')) === 'The embedded player asks for the password.' && !(await embedCode()).includes('title='),
        await sharer.textContent('#share-access-state'),
      );
      await sharer.keyboard.press('Escape');
      const titleButton = sharer.locator('a#cta');
      check(
        'the button shows next to the title and opens its address in a new tab that cannot reach back',
        (await titleButton.isVisible()) && (await titleButton.textContent()) === 'Book a call' && (await titleButton.getAttribute('href')) === 'https://example.com/book' &&
          (await titleButton.getAttribute('target')) === '_blank' && (await titleButton.getAttribute('rel')) === 'noopener noreferrer',
      );
      const phone = await open(browser.state.cookie, 390, `/v/${share}`);
      await playable(phone);
      await phone.click('#share');
      const dialogFits = await phone.evaluate(() => {
        const box = document.getElementById('share-dialog').getBoundingClientRect();
        const body = document.querySelector('#share-dialog .dialog-body');
        return box.left >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight && body.scrollWidth <= body.clientWidth;
      });
      check('the dialog fits a phone screen', dialogFits && (await fits(phone)));
      const shelfTab = await open(browser.state.cookie, 1280, '/');
      const shareTile = shelfTab.locator('.tile', { hasText: shareTitle });
      await shareTile.waitFor();
      check(
        "the owner's library says who can watch a video that is not open to everyone, and still shows its thumbnail",
        / · Password$/.test(await shareTile.locator('.small').textContent()) && !/Password|Private|Members only/.test(await shelfTab.locator('.tile', { hasText: view.title }).locator('.small').textContent()) &&
          (await until(async () => (await shareTile.locator('img').count()) === 1 && (await shareTile.locator('img').evaluate((image) => image.complete && image.naturalWidth > 0)))),
        await shareTile.locator('.small').textContent(),
      );

      // The password page.
      const locked = await open(null, 390, `/v/${share}`, { refusals: true });
      const asked = [];
      locked.on('request', (request) => asked.push(request.url()));
      await locked.waitForSelector('#gate-password');
      check(
        'a video with a password shows a password form and nothing about the video',
        (await locked.title()) === 'Video' && !(await locked.isVisible('#watch')) && !tells(await locked.content()) && (await focusedId(locked)) === 'gate-password' && (await fits(locked)),
      );
      await locked.fill('#gate-password', 'not the password');
      await locked.keyboard.press('Enter');
      const wrongShown = await says(locked, '.gate-form .state', 'That password is not right.');
      await locked.fill('#gate-password', 'browser password');
      await locked.keyboard.press('Enter');
      await playable(locked);
      check(
        'a wrong password is answered plainly; the right one opens the video',
        wrongShown && (await locked.isVisible('#watch')) && !(await locked.isVisible('#gate')) && (await locked.title()) === shareTitle && (await locked.textContent('#title')) === shareTitle && (await fits(locked)),
      );
      const proof = await locked.evaluate((key) => sessionStorage.getItem(key), `tapecast-grant:${share}`);
      check(
        'the proof of the password is kept for this tab only; the password is in no address',
        /^[0-9a-z]+\.[\w-]{43}$/.test(proof || '') && !(await locked.evaluate((kept) => JSON.stringify({ ...localStorage }).includes(kept) || document.cookie.includes(kept), proof)) &&
          locked.url() === shareAddress && !asked.some((url) => /browser|password=/.test(url)) && /[?&]k=/.test(await playing(locked)),
      );
      await locked.click('#share');
      check(
        'a viewer gets the link in the Share dialog and none of the owner\'s settings; with downloads off there is no Download button',
        (await locked.inputValue('#share-link')) === shareAddress && !(await locked.isVisible('#share-owner')) && !(await locked.isVisible('#download')) && (await locked.isVisible('a#cta')) && (await fits(locked)),
      );
      await locked.keyboard.press('Escape');
      await locked.reload();
      await playable(locked);
      check('reloading the tab does not ask for the password again', !(await locked.isVisible('#gate')));
      await sharePatch({ password: 'changed in between' });
      check(
        'when the owner changes the password, a page that is open asks for it again',
        (await until(() => locked.isVisible('#gate-password'), 25000)) && !(await locked.isVisible('#watch')) && (await locked.title()) === 'Video' &&
          (await locked.evaluate((key) => sessionStorage.getItem(key), `tapecast-grant:${share}`)) === null,
      );

      // Addresses that stop working. First: the page is handed addresses that were cut off a moment before.
      await sharePatch({ visibility: 'members' });
      const colleague = await open(teammate.state.cookie, 1280, '/', { refusals: true });
      let cutOff = null;
      await colleague.route(`**/api/watch/${share}`, async (route) => {
        const response = await route.fetch();
        if (!cutOff) {
          cutOff = (await response.json()).sources.mp4;
          await sharePatch({ password: 'changed once more' });
        }
        await route.fulfill({ response });
      });
      await colleague.goto(`${base}/v/${share}?t=5`);
      const settledAt = (tab, old, at) => until(() => tab.evaluate(([before, moment]) => {
        const player = document.getElementById('video');
        return player.currentSrc !== before && /[?&]k=/.test(player.currentSrc) && player.readyState >= 2 && Math.abs(player.currentTime - moment) < 0.3;
      }, [old, at]), 15000);
      check(
        'when the server refuses a file, the player asks for fresh addresses and starts where it was meant to',
        (await settledAt(colleague, base + cutOff, 5)) && (await statusOf(cutOff)) === 403,
        `${await nowAt(colleague)} s`,
      );
      // Then: the clock of the page is moved to shortly before its addresses run out.
      const patient = await open(teammate.state.cookie, 1280, '/', { refusals: true });
      await patient.clock.install();
      await patient.goto(`${base}/v/${share}`);
      await playable(patient);
      await patient.evaluate(() => new Promise((resolve) => {
        const player = document.getElementById('video');
        player.addEventListener('seeked', resolve, { once: true });
        player.currentTime = 6;
      }));
      const firstFile = await playing(patient);
      await sharePatch({ password: 'and changed again' });
      await patient.clock.fastForward('07:00:00');
      check(
        'shortly before its addresses run out, the player gets fresh ones and carries on from the same moment',
        await settledAt(patient, firstFile, 6),
        `${await nowAt(patient)} s`,
      );

      // The embedded player on someone else's website: a page of another site with the player in one frame and the watch page in another.
      const elsewhere = http.createServer((req, res) => {
        const framed = new URL(req.url, 'http://elsewhere').searchParams.get('show');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (!framed) return res.end('<!doctype html><title>Booking</title>');
        res.end(`<!doctype html><title>Another website</title><iframe src="${base}${framed}" width="640" height="360" allow="fullscreen"></iframe><iframe src="${shareAddress}" width="640" height="300"></iframe>`);
      });
      await new Promise((resolve) => elsewhere.listen(port + 2, '127.0.0.1', resolve));
      try {
        // "localhost" and "127.0.0.1" are different sites to a browser, as two unrelated domains are.
        const otherSite = `http://localhost:${port + 2}`;
        const sameSite = `http://127.0.0.1:${port + 2}`;
        const onSite = async (site, framed, { cookie, noStorage } = {}) => {
          const context = await chrome.newContext({ viewport: { width: 800, height: 760 }, deviceScaleFactor: 1 });
          if (cookie) await context.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base, httpOnly: true, sameSite: 'Lax' }]);
          // Some browsers let a frame from another site store nothing at all.
          if (noStorage) await context.addInitScript(() => Object.defineProperty(window, 'sessionStorage', { get: () => { throw new DOMException('Storage is off', 'SecurityError'); } }));
          const tab = await context.newPage();
          const sent = { requests: 0, withCookie: 0 };
          tab.on('request', async (request) => {
            if (!request.url().startsWith(base)) return;
            sent.requests += 1;
            if ((await request.allHeaders().catch(() => ({}))).cookie) sent.withCookie += 1;
          });
          tab.on('pageerror', (error) => problems.push(String(error)));
          await tab.goto(`${site}/?show=${encodeURIComponent(framed)}`);
          return { tab, sent, frame: tab.frames().find((frame) => frame.url().includes('/embed/')) };
        };
        const framePlayable = (frame) => frame.waitForFunction(() => document.getElementById('video').readyState >= 2, null, { timeout: 20000 });
        const gateOf = (frame) => frame.evaluate(() => {
          const link = document.querySelector('.gate-card a');
          return [document.title, document.querySelector('.gate-card h1').textContent, link?.textContent, link?.href, link?.target].join(' | ');
        });

        await sharePatch({ visibility: 'link', cta: { label: 'Book a call', url: `${otherSite}/booking` } });
        sql(DATA, 'UPDATE videos SET chapters = ? WHERE id = ?', JSON.stringify([{ start: 0, title: 'Opening' }, { start: 4.5, title: 'Numbers' }]), share);
        const before = await shareInsights();
        const outside = await onSite(otherSite, `/embed/${share}?t=2`, { cookie: teammate.state.cookie });
        await framePlayable(outside.frame);
        const top = await outside.frame.evaluate(() => {
          const link = document.getElementById('title');
          const chapters = document.getElementById('chapters');
          return { at: document.getElementById('video').currentTime, title: link.textContent, href: link.href, target: link.target, chapters: [...chapters.options].map((option) => option.textContent), shown: !chapters.hidden };
        });
        check(
          'on another website the player loads in a frame, starts where its address says, and names the video with a link to its page',
          Math.abs(top.at - 2) < 0.3 && top.title === shareTitle && top.href === shareAddress && top.target === '_blank' && top.shown && top.chapters.join(' | ') === 'Chapters | 0:00 Opening | 0:04 Numbers',
          JSON.stringify(top),
        );
        check(
          'the embedded player has no comments, reactions or owner tools',
          (await outside.frame.locator('#comments-list, #composer, #reactions, #owner-card, #share').count()) === 0,
        );
        check(
          'the watch page itself cannot be put in a frame',
          (await until(() => outside.tab.frames().some((frame) => frame.url().startsWith('chrome-error:')), 5000)) && !outside.tab.frames().some((frame) => frame.url().includes('/v/')),
          outside.tab.frames().map((frame) => frame.url()).join(' '),
        );
        await outside.frame.selectOption('#chapters', '4.5');
        check('choosing a chapter jumps there', await until(async () => Math.abs((await outside.frame.evaluate(() => document.getElementById('video').currentTime)) - 5) < 0.6));
        await outside.frame.evaluate(() => {
          const player = document.getElementById('video');
          player.muted = true;
          player.currentTime = 0;
          return player.play();
        });
        await outside.frame.waitForFunction(() => document.getElementById('video').ended, null, { timeout: 30000 });
        const endButton = outside.frame.locator('a#cta-ended');
        check(
          'when the video ends, the button and "Watch again" show over the player',
          (await endButton.isVisible()) && (await endButton.textContent()) === 'Book a call' && (await endButton.getAttribute('href')) === `${otherSite}/booking` &&
            (await endButton.getAttribute('rel')) === 'noopener noreferrer' && (await outside.frame.isVisible('#replay')),
        );
        check('a play inside the frame becomes a view', await until(async () => (await shareInsights()).views === before.views + 1), `${(await shareInsights()).views} views, ${before.views} before`);
        const [popup] = await Promise.all([outside.tab.waitForEvent('popup'), endButton.click()]);
        await popup.waitForLoadState();
        check(
          'pressing the button opens its address in a new tab that cannot reach back or tell where it came from, and the press is counted',
          popup.url() === `${otherSite}/booking` && (await popup.evaluate(() => window.opener === null && document.referrer === '')) &&
            (await until(async () => (await shareInsights()).cta.clicks === before.cta.clicks + 1)),
          popup.url(),
        );
        await popup.close();
        check(
          'the browser sends none of this the sign-in cookie, and the player needs none',
          outside.sent.requests > 5 && outside.sent.withCookie === 0,
          JSON.stringify(outside.sent),
        );

        await sharePatch({ visibility: 'members' });
        const shut = await onSite(otherSite, `/embed/${share}`, { cookie: teammate.state.cookie });
        await shut.frame.waitForSelector('.gate-card a');
        check(
          'a members-only video on another website cannot see the sign-in; the frame sends the visitor to the watch page and tells nothing',
          (await gateOf(shut.frame)) === `Video | Sign in to watch | Open the video page | ${shareAddress} | _blank` && !tells(await shut.frame.content()) && shut.sent.withCookie === 0,
          await gateOf(shut.frame),
        );
        const near = await onSite(sameSite, `/embed/${share}`, { cookie: teammate.state.cookie });
        await framePlayable(near.frame);
        check(
          'on a page of the same site at another address, the sign-in does reach the frame and the video plays',
          near.sent.withCookie > 0 && (await near.frame.textContent('#title')) === shareTitle,
          JSON.stringify(near.sent),
        );

        await sharePatch({ visibility: 'password', password: 'frame password' });
        const walled = await onSite(otherSite, `/embed/${share}`, { noStorage: true });
        await walled.frame.waitForSelector('#gate-password');
        const pulledFocus = await walled.frame.evaluate(() => document.activeElement.id === 'gate-password');
        const quiet = !tells(await walled.frame.content());
        await walled.frame.fill('#gate-password', 'frame password');
        await walled.frame.press('#gate-password', 'Enter');
        await framePlayable(walled.frame);
        check(
          'a video with a password asks for it inside the frame, and plays even where the frame may store nothing',
          !pulledFocus && quiet && (await walled.frame.textContent('#title')) === shareTitle && /[?&]k=/.test(await walled.frame.evaluate(() => document.getElementById('video').currentSrc)) &&
            walled.sent.withCookie === 0 && (await walled.frame.evaluate(() => { try { return !!sessionStorage; } catch { return false; } })) === false,
          JSON.stringify(walled.sent),
        );

        await sharePatch({ visibility: 'link', allowEmbed: false });
        const off = await onSite(otherSite, `/embed/${share}`);
        await off.frame.waitForSelector('.gate-card a');
        check(
          'with embedding off, the frame says so and offers the watch page',
          (await gateOf(off.frame)) === `${shareTitle} | This video cannot be embedded | Open the video page | ${shareAddress} | _blank`,
          await gateOf(off.frame),
        );
        await sharePatch({ allowEmbed: true });
      } finally {
        elsewhere.close();
        elsewhere.closeAllConnections();
      }
      const slim = await open(null, 390, `/embed/${share}`, { height: 220 });
      await playable(slim);
      check('the embedded player fits a small frame', (await fits(slim)) && (await slim.isVisible('#title')) && (await slim.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)));

      // Start times, transcript files, the thumbnail and the button's numbers.
      const later = await open(null, 1280, `/v/${share}?t=3`);
      await playable(later);
      const briefly = await open(null, 1280, `/v/${share}?t=0m4s`);
      await playable(briefly);
      check(
        'a link can start the video at a moment, written as seconds or as minutes and seconds',
        (await until(async () => Math.abs((await nowAt(later)) - 3) < 0.3)) && (await until(async () => Math.abs((await nowAt(briefly)) - 4) < 0.3)),
        `${await nowAt(later)} and ${await nowAt(briefly)}`,
      );
      const savedFiles = [];
      for (const link of ['#transcript-text', '#transcript-srt']) {
        const [file] = await Promise.all([later.waitForEvent('download'), later.click(link)]);
        savedFiles.push(file.suggestedFilename());
      }
      check('the transcript downloads as text and as subtitles from the watch page', savedFiles.join(' | ') === 'Plans for next quarter.txt | Plans for next quarter.srt', savedFiles.join(' | '));

      await sharer.evaluate(() => (document.getElementById('video').currentTime = 6));
      await sharer.click('#thumb-frame');
      const frameShown = await says(sharer, '#thumb-state', 'Now showing the frame at 0:06');
      const withFrame = await stateOf();
      check(
        'the owner can make the frame the player is at the thumbnail',
        frameShown && withFrame.sharing.customThumbnail === true && (await sharer.getAttribute('#thumb-now', 'src')) === withFrame.poster && (await sharer.getAttribute('#video', 'poster')) === withFrame.poster && (await sharer.isVisible('#thumb-auto')),
        await sharer.textContent('#thumb-state'),
      );
      await sharer.setInputFiles('#thumb-file', pictures.png);
      const pictureShown = await says(sharer, '#thumb-state', 'Now showing your picture');
      const withPicture = await stateOf();
      await sharer.setInputFiles('#thumb-file', { name: 'notes.png', mimeType: 'image/png', buffer: Buffer.from('notes, not a picture at all') });
      const notesRefused = await says(sharer, '#thumb-state', 'That file is not a JPEG, PNG or WebP picture.');
      await sharer.setInputFiles('#thumb-file', silent);
      const videoRefused = await says(sharer, '#thumb-state', 'Choose a JPEG, PNG or WebP picture.');
      check(
        'or upload a picture; a file that is not a picture is refused and the thumbnail stays',
        pictureShown && withPicture.poster !== withFrame.poster && notesRefused && videoRefused && (await stateOf()).poster === withPicture.poster,
        await sharer.textContent('#thumb-state'),
      );
      await sharer.click('#thumb-auto');
      check(
        'and go back to the automatic thumbnail',
        (await says(sharer, '#thumb-state', 'Back to the automatic thumbnail')) && (await stateOf()).sharing.customThumbnail === false && !(await sharer.isVisible('#thumb-auto')),
      );
      await sharer.click('#tab-insights');
      await sharer.waitForSelector('#cta-clicks');
      check("the owner's insights say how often the button was pressed", /^The "Book a call" button was clicked \d+ times by \d+ people\.$/.test(await sharer.textContent('#cta-clicks')), await sharer.textContent('#cta-clicks'));
      // ---- the library: the Team tab, folders, picking several videos, combining
      console.log('\nThe library in a browser');
      const questions = [];
      const names = (tab) => tab.locator('.tile .name').allTextContents();
      const chipOf = (folder) => `#folder-${folder}`;
      const isModal = (tab, dialog) => tab.evaluate((name) => document.getElementById(name).matches(':modal'), dialog);
      const ownNow = (await libraryOf(browser)).length;
      // Someone whose extension is not connected sees how to set it up, and can put that away for good in this browser.
      const mateLibrary = await open(teammate.state.cookie, 390, '/');
      await mateLibrary.waitForSelector('#start:not([hidden])');
      const setUpSays = await mateLibrary.textContent('#start');
      await mateLibrary.click('#start-close');
      await mateLibrary.reload();
      await mateLibrary.waitForSelector('#grid');
      await sleep(800);
      const ownerLibrary = await open(browser.state.cookie, 1280, '/');
      await ownerLibrary.waitForSelector('#grid');
      await sleep(800);
      check(
        'the library shows how to set up recording until the extension is connected; "Not now" puts it away in this browser',
        /Set up recording/.test(setUpSays) && !/tapecast\/extension/.test(setUpSays) && !(await mateLibrary.isVisible('#start')) && !(await ownerLibrary.isVisible('#start')),
        setUpSays,
      );
      await mateLibrary.context().close();
      await ownerLibrary.context().close();
      const libTab = await open(browser.state.cookie, 1280, '/');
      libTab.on('dialog', (dialog) => questions.push(dialog.message()));
      await libTab.waitForSelector('.tile');
      check(
        'the library opens on your own videos, each with a checkbox, and shows the folders with their counts',
        (await libTab.textContent('#heading')) === 'Your videos' && (await libTab.getAttribute('#tab-mine', 'aria-selected')) === 'true' && (await names(libTab)).length === ownNow &&
          (await libTab.locator('.tile .pick input').count()) === ownNow && (await libTab.getAttribute('#folder-all', 'aria-label')) === `All videos, ${ownNow} videos` &&
          (await libTab.textContent(chipOf(demosId))) === 'demos1' && (await libTab.getAttribute(chipOf(demosId), 'aria-label')) === 'demos, 1 video' &&
          (await libTab.getAttribute('#folder-all', 'aria-pressed')) === 'true',
        await libTab.textContent('#folders'),
      );
      check(
        'a video that could not be made is marked on its card',
        /Could not be made/.test(await libTab.locator('.tile', { hasText: 'Will not work' }).textContent()) && (await libTab.locator('.tile', { hasText: 'Will not work' }).locator('img').count()) === 0,
      );

      await libTab.focus('#tab-mine');
      await libTab.keyboard.press('ArrowRight');
      await libTab.waitForFunction(() => document.getElementById('heading').textContent === 'Team library' && document.querySelectorAll('.tile').length === 2);
      const teamCards = await libTab.locator('.tile').allTextContents();
      check(
        "the right arrow goes to the Team tab: listed videos under their owners' names, with nothing to pick, no folders and no sorting by views",
        (await focusedId(libTab)) === 'tab-team' && (await libTab.getAttribute('#tab-team', 'aria-selected')) === 'true' && /Refund flow.*Teammate · /.test(teamCards[0]) &&
          /Opening words.*Owner · /.test(teamCards[1]) && !/views|comments/.test(teamCards.join(' ')) && (await libTab.locator('.tile .pick').count()) === 0 && !(await libTab.isVisible('#folders')) &&
          !(await libTab.isVisible('#bulk')) && (await libTab.evaluate(() => document.getElementById('sort-views').disabled)) && libTab.url().endsWith('/?tab=team'),
        teamCards.join(' | '),
      );
      await libTab.fill('#search', 'refund');
      const foundInTeam = await until(async () => (await names(libTab)).join('|') === 'Refund flow');
      await libTab.fill('#search', 'zebracrossing');
      const nothingInTeam = await until(async () => (await libTab.isVisible('#empty')) && (await libTab.textContent('#empty-heading')) === 'Nothing matches that search');
      await libTab.fill('#search', '');
      check('search works in the Team tab, and says so when nothing matches', foundInTeam && nothingInTeam && (await until(async () => (await names(libTab)).length === 2)));
      await libTab.keyboard.press('Tab');
      await libTab.focus('#tab-team');
      await libTab.keyboard.press('ArrowLeft');
      await libTab.waitForFunction((cards) => document.getElementById('heading').textContent === 'Your videos' && document.querySelectorAll('.tile').length === cards, ownNow);
      await libTab.fill('#search', 'quiet');
      const foundInMine = await until(async () => (await names(libTab)).join('|') === 'Quiet part');
      await libTab.fill('#search', '');
      await until(async () => (await names(libTab)).length === ownNow);
      await libTab.selectOption('#sort', 'title');
      const titleOrder = await until(async () => {
        const shown = (await names(libTab)).map((name) => name.toLowerCase());
        return libTab.url().includes('sort=title') && shown.length === ownNow && shown.join('|') === [...shown].sort().join('|') && shown[0] !== shown.at(-1);
      });
      await libTab.selectOption('#sort', 'views');
      const mostViewed = (await watchOf(browser, id)).title;
      const viewsOrder = await until(async () => libTab.url().includes('sort=views') && (await names(libTab))[0] === mostViewed);
      await libTab.selectOption('#sort', 'newest');
      check('the left arrow goes back; your videos can be searched, and sorted by title or most viewed, which the address remembers', foundInMine && titleOrder && viewsOrder);

      await libTab.click(chipOf(demosId));
      const narrowed = await until(async () => (await names(libTab)).join('|') === 'Opening words');
      check(
        'choosing a folder shows only its videos and offers to rename or delete it',
        narrowed && (await libTab.getAttribute(chipOf(demosId), 'aria-pressed')) === 'true' && (await libTab.isVisible('#rename-folder')) && (await libTab.isVisible('#delete-folder')) &&
          libTab.url().includes(`folder=${demosId}`),
      );
      await libTab.fill('#search', 'quiet');
      const saysFolder = await until(async () => (await libTab.isVisible('#empty')) && (await libTab.textContent('#empty-heading')) === 'Nothing in "demos" matches that search');
      const offersAll = (await libTab.textContent('#empty-text')) === 'Search looked only in this folder.' && (await libTab.isVisible('#empty-search-all'));
      await libTab.click('#empty-search-all');
      const searchedAll = await until(async () => (await names(libTab)).join('|') === 'Quiet part' && (await libTab.getAttribute('#folder-all', 'aria-pressed')) === 'true');
      check(
        'a search made in a folder says it looked only there, and offers to search all videos, which finds what is elsewhere',
        saysFolder && offersAll && searchedAll && (await libTab.inputValue('#search')) === 'quiet' && (await focusedId(libTab)) === 'search',
        `${await libTab.textContent('#empty-heading')} | ${await libTab.textContent('#empty-text')}`,
      );
      await libTab.fill('#search', '');
      await until(async () => (await names(libTab)).length === ownNow);
      await libTab.focus('#new-folder');
      await libTab.keyboard.press('Enter');
      const askedForName = (await isModal(libTab, 'folder-dialog')) && (await focusedId(libTab)) === 'folder-name';
      await libTab.keyboard.type('Clips');
      await libTab.keyboard.press('Enter');
      const folderMade = await says(libTab, '#library-state', 'Folder "Clips" created. Select videos and choose Move to put them in it.');
      const clipsId = (await foldersOf()).folders.find((folder) => folder.name === 'Clips')?.id;
      check(
        'a folder is made from the keyboard: a dialog asks for its name, and the focus returns to the button that opened it',
        askedForName && folderMade && !(await isModal(libTab, 'folder-dialog')) && (await focusedId(libTab)) === 'new-folder' && (await libTab.textContent(chipOf(clipsId))) === 'Clips0',
        `${await focusedId(libTab)}, ${await libTab.textContent('#library-state')}`,
      );

      await libTab.click('#folder-all');
      await until(async () => (await names(libTab)).length === ownNow);
      await libTab.focus('#select-all');
      await libTab.keyboard.press('Space');
      const allPicked = (await libTab.textContent('#picked-count')) === `${ownNow} selected` && (await libTab.locator('.tile .pick input:checked').count()) === ownNow && (await libTab.isVisible('#bulk-actions'));
      await libTab.keyboard.press('Space');
      const nonePicked = (await libTab.locator('.tile .pick input:checked').count()) === 0 && !(await libTab.isVisible('#bulk-actions'));
      await libTab.focus(`#pick-${quiet}`);
      await libTab.keyboard.press('Space');
      await libTab.check(`#pick-${opening}`);
      const somePicked = (await libTab.textContent('#picked-count')) === '2 selected' && (await libTab.evaluate(() => document.getElementById('select-all').indeterminate));
      await libTab.selectOption('#move-to', String(clipsId));
      await libTab.click('#move');
      const movedTogether = await says(libTab, '#library-state', '2 videos moved to "Clips".');
      check(
        'videos are picked with their checkboxes or with Select all, from the keyboard too, and moved to a folder together',
        allPicked && nonePicked && somePicked && movedTogether && (await libTab.textContent(chipOf(clipsId))) === 'Clips2' && (await libTab.textContent(chipOf(demosId))) === 'demos0' &&
          !(await libTab.isVisible('#bulk-actions')) && (await watchOf(browser, quiet)).library.folderId === clipsId && (await watchOf(browser, opening)).library.folderId === clipsId,
        await libTab.textContent('#library-state'),
      );
      await libTab.click(chipOf(clipsId));
      await libTab.click('#rename-folder');
      const oldName = await libTab.inputValue('#folder-name');
      await libTab.fill('#folder-name', 'Parts');
      await libTab.click('#folder-save');
      const folderRenamed = (await says(libTab, '#library-state', 'Folder renamed to "Parts".')) && (await libTab.textContent(chipOf(clipsId))) === 'Parts2';
      await libTab.click('#delete-folder');
      const folderDeleted = await says(libTab, '#library-state', 'Folder "Parts" deleted. No videos were deleted.');
      check(
        'a folder is renamed in the same dialog, and deleted after a question that says its videos are kept',
        oldName === 'Clips' && folderRenamed && folderDeleted && questions.at(-1) === 'Delete the folder "Parts"? Its 2 videos will not be deleted; they go back to "No folder".' &&
          (await libTab.locator(chipOf(clipsId)).count()) === 0 && (await until(async () => (await names(libTab)).length === ownNow)) && (await watchOf(browser, quiet)).library.folderId === null,
        questions.at(-1),
      );

      await libTab.check(`#pick-${broken}`);
      await libTab.check(`#pick-${opening}`);
      await libTab.click('#combine');
      const failedRefused = await says(libTab, '#library-state', '"Will not work" could not be made, so it cannot be combined.');
      await libTab.uncheck(`#pick-${broken}`);
      await libTab.click('#combine');
      const oneRefused = await says(libTab, '#library-state', 'Select at least two videos to combine.');
      await libTab.check(`#pick-${quiet}`);
      await libTab.focus('#combine');
      await libTab.keyboard.press('Enter');
      const clipOrder = async () => (await libTab.locator('#combine-list .name').allTextContents()).join(' | ');
      const combineOpened = (await isModal(libTab, 'combine-dialog')) && (await clipOrder()) === 'Opening words | Quiet part' && (await libTab.textContent('#combine-total')) === '2 videos, 0:07 in total.';
      await libTab.focus('#clip-down-0');
      await libTab.keyboard.press('Enter');
      const movedDown = (await clipOrder()) === 'Quiet part | Opening words' && (await focusedId(libTab)) === 'clip-up-1' && (await libTab.textContent('#combine-state')) === '"Opening words" is now number 2 of 2.';
      await libTab.keyboard.press('Enter');
      const movedUp = (await clipOrder()) === 'Opening words | Quiet part' && (await focusedId(libTab)) === 'clip-down-0' && (await libTab.isDisabled('#clip-up-0')) && (await libTab.isDisabled('#clip-down-1'));
      check(
        'Combine needs two or more finished videos; its dialog lists them oldest first, and Up and Down change the order, from the keyboard too',
        failedRefused && oneRefused && combineOpened && movedDown && movedUp && (await libTab.getAttribute('#clip-down-0', 'aria-label')) === 'Move "Opening words" down',
        `${await clipOrder()}, ${await libTab.textContent('#combine-total')}`,
      );
      // Two short clips are joined in a moment. So that the page can be seen while that happens, the first two
      // answers it gets about the new video are replaced by those of a video that is half-way through.
      let halfWay = 0;
      await libTab.route('**/api/watch/*', async (route) => {
        if (halfWay >= 2) return route.continue();
        halfWay += 1;
        const answer = await route.fetch();
        const real = await answer.json();
        const steps = { ...real.steps, combine: { state: 'running', text: 'Combining the clips', fraction: 0.42 } };
        return route.fulfill({ response: answer, json: { ...real, status: 'processing', durationMs: 0, sources: { mp4: null, webm: null }, download: null, steps } });
      });
      await libTab.fill('#combine-title', 'Made in the browser');
      await libTab.keyboard.press('Enter');
      await libTab.waitForURL(/\/v\/[\w-]+$/);
      const browserMade = libTab.url().split('/v/')[1];
      const beingMade = await until(async () => (await libTab.isVisible('#player-note')) && (await libTab.textContent('#status')).includes('Combining the clips… 42%'), 10000);
      const noteShown = (await libTab.textContent('#player-note')) === 'This video is being put together. It will play here when it is ready.' && !(await libTab.isVisible('#video')) && (await libTab.isVisible('#status .bar'));
      const composerOf = () => libTab.evaluate(() => `${document.getElementById('composer').hidden} | ${document.getElementById('comments-note').textContent}`);
      const composerWhileMade = await composerOf();
      await playable(libTab);
      const browserView = await watchOf(browser, browserMade);
      check(
        "starting it opens the new video's page, which shows the Combining step and its progress, and then the video itself",
        beingMade && noteShown && !(await libTab.isVisible('#player-note')) && (await libTab.isVisible('#video')) && (await libTab.textContent('#title')) === 'Made in the browser' &&
          (await playing(libTab)).includes('/video.mp4') && browserView.status === 'ready' && Math.abs(browserView.durationMs - (await watchOf(browser, opening)).durationMs - (await watchOf(browser, quiet)).durationMs) < 600,
        `${browserView.durationMs} ms`,
      );
      check(
        'while there is nothing to play yet, the page offers no comment form pinned to 0:00, and offers it once the video plays',
        composerWhileMade === 'true | Comments can be added once the video is ready to play.' && (await until(async () => (await composerOf()).startsWith('false'), 5000)),
        `${composerWhileMade} || ${await composerOf()}`,
      );
      await libTab.unroute('**/api/watch/*');

      const brokenTab = await open(browser.state.cookie, 1280, `/v/${broken}`);
      await brokenTab.waitForSelector('#player-note:not([hidden])');
      const brokenGuest = await open(null, 390, `/v/${broken}`);
      await brokenGuest.waitForSelector('#player-note:not([hidden])');
      check(
        'the page of a video that could not be made says so; its owner also reads why, and can delete it',
        (await brokenTab.textContent('#player-note')) === 'This video could not be made.' && (await brokenTab.textContent('#status')) === 'The clips could not be combined: "Doomed clip" cannot be played.' &&
          !(await brokenTab.isVisible('#video')) && (await brokenTab.isVisible('#delete')) && (await brokenGuest.textContent('#player-note')) === 'This video could not be made.' &&
          !(await brokenGuest.isVisible('#status')) && (await fits(brokenGuest)),
        await brokenTab.textContent('#status'),
      );

      await libTab.goto(`${base}/`);
      await libTab.waitForSelector(`#pick-${browserMade}`);
      await libTab.check(`#pick-${browserMade}`);
      await libTab.check(`#pick-${broken}`);
      await libTab.click('#delete-selected');
      const deletedTogether = await says(libTab, '#library-state', '2 videos deleted.');
      check(
        'Delete asks first, saying how many videos will go, and then removes them',
        deletedTogether && questions.at(-1) === 'Delete 2 videos? Their links will stop working. This cannot be undone.' && (await names(libTab)).length === ownNow - 1 &&
          (await browser.call('GET', `/api/watch/${browserMade}`)).status === 404 && (await browser.call('GET', `/api/watch/${broken}`)).status === 404 && (await watchOf(browser, quiet)).status === 'ready',
        questions.at(-1),
      );

      const slimLib = await open(browser.state.cookie, 390, '/');
      await slimLib.waitForSelector('.tile');
      await slimLib.check('#select-all');
      const barFits = (await slimLib.isVisible('#delete-selected')) && (await fits(slimLib));
      await slimLib.click('#combine');
      await slimLib.waitForFunction(() => document.getElementById('combine-dialog').matches(':modal'));
      const combineFits = (await fits(slimLib)) && (await slimLib.evaluate(() => {
        const box = document.getElementById('combine-dialog').getBoundingClientRect();
        return box.left >= 0 && box.right <= window.innerWidth && document.getElementById('combine-list').children.length > 3;
      }));
      await slimLib.keyboard.press('Escape');
      await slimLib.click('#tab-team');
      await slimLib.waitForFunction(() => document.getElementById('heading').textContent === 'Team library' && document.querySelectorAll('.tile').length === 2);
      check('the library, its selection bar, the Combine dialog and the Team tab fit a window 390 pixels wide', barFits && combineFits && (await fits(slimLib)));

      await patchVideo(opening, { visibility: 'password', password: 'open sesame' });
      const mateTab = await open(teammate.state.cookie, 1280, '/?tab=team');
      const thumbsLoad = await until(() => mateTab.evaluate(() => [...document.querySelectorAll('.tile img')].filter((image) => image.naturalWidth > 0).length === 2));
      await mateTab.click(`#open-${opening}`);
      await playable(mateTab);
      check(
        'a member sees its thumbnail in the Team tab, opens a password-protected video from there and it plays, with no password asked',
        thumbsLoad && (await mateTab.isVisible('#video')) && (await mateTab.locator('input[type="password"]:visible').count()) === 0 && (await mateTab.textContent('#title')) === 'Opening words' &&
          !(await mateTab.isVisible('#owner-card')),
      );
      await patchVideo(opening, { visibility: 'link' });

      // The teammate has unread activity by now, so the header carries a count as well.
      const prefs = await open(teammate.state.cookie, 390, '/settings');
      await prefs.waitForLoadState('networkidle');
      const offToBegin = !(await prefs.isChecked('#team-default'));
      await prefs.focus('#team-default');
      await prefs.keyboard.press('Space');
      const savedOn = (await says(prefs, '#team-state', 'Saved. Your new videos will be in the team library.')) && (await teammate.call('GET', '/api/me')).body.settings.teamDefault === true;
      await prefs.reload();
      await prefs.waitForLoadState('networkidle');
      const keptOn = await prefs.isChecked('#team-default');
      await prefs.uncheck('#team-default');
      const savedOff = (await says(prefs, '#team-state', 'Saved. Your new videos will not be in the team library.')) && (await teammate.call('GET', '/api/me')).body.settings.teamDefault === false;
      check(
        'Settings has the switch "List my new videos in the team library": off to begin with, saved as soon as it is changed, from the keyboard too',
        offToBegin && savedOn && keptOn && savedOff && (await prefs.locator('label', { hasText: 'List my new videos in the team library' }).count()) === 1,
        await prefs.textContent('#team-state'),
      );
      check('the settings page fits a narrow window, also with an unread count in its header', (await prefs.isVisible('#activity-count')) && (await prefs.isVisible('#signout')) && (await fits(prefs)));
      // On a server others can reach, the page says links are open at first, and that each video can be shared less widely.
      await prefs.route('**/api/system', async (route) => {
        const answer = await route.fetch();
        return route.fulfill({ response: answer, json: { ...(await answer.json()), shareBase: 'https://videos.example.com', publicUrlSet: true } });
      });
      await prefs.reload();
      await prefs.waitForLoadState('networkidle');
      const sharingText = await prefs.textContent('#sharing-text');
      check(
        'Settings does not promise that every link is open to anyone: it names the Share dialog choices',
        sharingText.startsWith('Links start with https://videos.example.com.') && /members/.test(sharingText) && /password/.test(sharingText) && /private/.test(sharingText),
        sharingText,
      );

      const wholeTab = await open(browser.state.cookie, 1280, `/v/${whole}`);
      await playable(wholeTab);
      const wholePlays = (await playing(wholeTab)).includes(`/media/${whole}/video.mp4`) && (await wholeTab.isVisible('#owner-card'));
      await wholeTab.click('#share');
      const unlistedToBegin = !(await wholeTab.isChecked('#share-team')) && (await wholeTab.locator('#share-access label', { hasText: 'Show in team library' }).count()) === 1;
      await wholeTab.check('#share-team');
      await wholeTab.click('#share-access-save');
      const listedFromDialog = await until(async () => (await watchOf(browser, whole)).library.team === true);
      await wholeTab.check('#share-access input[value="private"]');
      const outOfReach = (await wholeTab.isDisabled('#share-team')) && !(await wholeTab.isChecked('#share-team')) && (await wholeTab.textContent('#share-team-hint')) === 'Not for a video that only you can watch.';
      await wholeTab.click('#share-access-save');
      const unlistedByPrivate = await until(async () => {
        const now = await watchOf(browser, whole);
        return now.sharing.visibility === 'private' && now.library.team === false;
      });
      await wholeTab.check('#share-access input[value="link"]');
      const inReachAgain = !(await wholeTab.isDisabled('#share-team')) && !(await wholeTab.isChecked('#share-team'));
      await wholeTab.click('#share-access-save');
      check(
        'a combined video plays on its page, and the Share dialog lists it in the team library; "Only me" switches that off and puts it out of reach',
        wholePlays && unlistedToBegin && listedFromDialog && outOfReach && unlistedByPrivate && inReachAgain && (await until(async () => (await watchOf(browser, whole)).sharing.visibility === 'link')) &&
          (await watchOf(browser, whole)).library.team === false,
      );
      // ---- sections, wording and documents
      console.log('\nSections, wording and documents in a browser');
      await patchDoc('guide', { markdown: GUIDE_TEXT });
      const desk = await open(browser.state.cookie, 1280, `/v/${craft}`);
      await playable(desk);
      await desk.click('#tab-documents');
      await desk.waitForSelector('#doc-body .doc h2');
      const doc = desk.locator('#doc-body .doc');
      check(
        'a document shows as a heading, a numbered list, bold and emphasis',
        (await doc.locator('h2').textContent()) === 'See the dashboard' && (await doc.locator('ol > li').count()) === 2 && (await doc.locator('ol strong').first().textContent()) === 'Open the dashboard' &&
          (await doc.locator('em').textContent()) === 'new',
        await doc.textContent(),
      );
      check(
        'only http and https links in a document become links, opened safely; anything else stays plain text',
        (await doc.locator('a[href="https://example.com/notes"][rel="noopener noreferrer"][target="_blank"]').count()) === 1 && (await doc.locator('a').count()) === 2 &&
          (await doc.locator('a[href="https://example.com/v/craft"]').count()) === 1 && (await doc.locator('img').count()) === 0 && (await desk.evaluate(() => window.hacked)) === undefined &&
          (await doc.textContent()).includes('<img src=x') && (await doc.textContent()).includes('javascript:alert(1)'),
        await doc.textContent(),
      );
      await doc.locator('button.at').first().click();
      check('a time in a document jumps the player there; a time past the end of the video is left as text',
        (await until(async () => Math.abs((await nowAt(desk)) - 4) < 0.5)) && (await doc.locator('button.at').count()) === 1 && (await doc.textContent()).includes('(9:59)'));
      await desk.locator('#doc-body button', { hasText: 'Copy' }).click();
      check('a document is copied as Markdown', await until(async () => (await desk.evaluate(() => navigator.clipboard.readText())) === GUIDE_TEXT, 3000));
      const [savedDoc] = await Promise.all([desk.waitForEvent('download'), desk.locator('#doc-body button', { hasText: 'Download' }).click()]);
      check('and downloaded as a .md file named after the video', savedDoc.suggestedFilename() === 'Craft - guide.md' && fs.readFileSync(await savedDoc.path(), 'utf8') === GUIDE_TEXT, savedDoc.suggestedFilename());
      await desk.locator('#doc-body button', { hasText: 'Edit' }).click();
      check('editing a document puts the cursor in its text', await desk.evaluate(() => document.activeElement.id === 'doc-text' && document.activeElement.value.startsWith('# See the dashboard')));
      await desk.fill('#doc-text', '# Edited here\n\n- A point with `code` in it\n');
      await desk.click('#doc-body button[type=submit]');
      check(
        'the owner edits a document as text on the page',
        (await until(async () => (await doc.locator('h2').textContent().catch(() => '')) === 'Edited here')) && (await doc.locator('ul > li code').textContent()) === 'code' &&
          (await docsOf()).documents[0].markdown === '# Edited here\n\n- A point with `code` in it\n',
      );
      await desk.locator('#doc-kinds .chip', { hasText: 'Bug report' }).click();
      check(
        AI ? 'a kind that is not written yet is offered, with a word on what it is' : 'with AI turned off, the tab explains why nothing can be written instead of failing',
        AI ? (await desk.textContent('#doc-write')) === 'Write the bug report' : /turned off/.test(await desk.textContent('#doc-blocked')) && (await desk.locator('#doc-write').count()) === 0,
        await desk.textContent('#doc-body'),
      );
      await desk.locator('#doc-kinds .chip', { hasText: 'Guide' }).click();
      const passerBy = await open(null, 1280, `/v/${craft}`);
      await playable(passerBy);
      check('viewers get no Documents tab while nothing is shown to them', (await passerBy.isVisible('#tab-transcript')) && !(await passerBy.isVisible('#tab-documents')));
      await desk.check('#doc-shown');
      check('the owner switches "Show to viewers" on', (await until(async () => (await docsOf(client())).documents.length === 1)) && (await until(async () => /Everyone who can watch/.test(await desk.textContent('#doc-shown-hint')), 5000)));
      const justSaid = await desk.textContent('#doc-state');
      await desk.click('#tab-transcript');
      await desk.click('#tab-documents');
      check(
        'the line under a document says what was just done, and is gone on coming back to the tab',
        justSaid === 'Viewers can read this now' && (await until(async () => (await desk.textContent('#doc-state').catch(() => null)) === '', 3000)),
        `${justSaid} | ${await desk.textContent('#doc-state').catch(() => null)}`,
      );
      const reader = await open(null, 390, `/v/${craft}`);
      await reader.click('#tab-documents');
      await reader.waitForSelector('#doc-body .doc h2');
      check(
        'a viewer reads the shown document, can copy and download it, and has nothing to change it with',
        (await reader.locator('#doc-body .doc h2').textContent()) === 'Edited here' && (await reader.locator('#doc-body button', { hasText: 'Copy' }).count()) === 1 &&
          (await reader.locator('#doc-body button', { hasText: 'Download' }).count()) === 1 && (await reader.locator('#doc-shown, #doc-write, #doc-text').count()) === 0 &&
          (await reader.locator('#doc-body button').count()) === 2 && !(await reader.isVisible('#doc-kinds')) && !(await reader.isVisible('#fix-toggle')),
        await reader.textContent('#doc-body'),
      );

      await desk.click('#tab-transcript');
      check('fixing the wording is offered to the owner only', (await desk.isVisible('#fix-toggle')) && (await desk.getAttribute('#fix-toggle', 'aria-pressed')) === 'false');
      await desk.click('#fix-toggle');
      check('lines that were corrected are marked while fixing', (await desk.getAttribute('#fix-toggle', 'aria-pressed')) === 'true' && (await desk.locator('#panel .line .tag').count()) === 1);
      const trackBefore = await desk.evaluate(() => [document.querySelector('#video track')?.getAttribute('src'), document.getElementById('video').currentSrc]);
      await desk.locator('#panel .line').nth(1).click();
      check('picking a line opens it for typing, with what was heard', (await desk.inputValue('#panel .fix textarea')) === HEARD[1] && (await desk.evaluate(() => document.activeElement.tagName)) === 'TEXTAREA');
      await desk.fill('#panel .fix textarea', 'Um, totals are off for mixed currencies.');
      await desk.keyboard.press('Enter');
      check(
        'a corrected line shows its new wording on the page at once',
        (await until(async () => (await desk.locator('#panel .line').nth(1).textContent()).includes('totals are off'))) && (await desk.locator('#panel .line .tag').count()) === 2 &&
          (await linesOf(client()))[1].text === 'Um, totals are off for mixed currencies.',
        await desk.textContent('#panel'),
      );
      const trackAfter = await desk.evaluate(() => [document.querySelector('#video track')?.getAttribute('src'), document.getElementById('video').currentSrc]);
      check(
        'the captions are loaded again with the correction, without the video starting over',
        trackAfter[0] !== trackBefore[0] && trackAfter[0] === (await watchOf(browser, craft)).captions && trackAfter[1] === trackBefore[1],
        JSON.stringify([trackBefore, trackAfter]),
      );
      await desk.locator('#panel .line').nth(1).click();
      check('a corrected line shows how it was first written', (await desk.textContent('#panel .fix')).includes(`First written as: ${HEARD[1]}`));
      await desk.locator('#panel .fix button', { hasText: 'Use the first wording' }).click();
      check('and can be put back to that', (await until(async () => (await linesOf())[1].fixed === undefined)) && (await until(async () => (await desk.locator('#panel .line .tag').count()) === 1)));
      await desk.click('#fix-toggle');
      await desk.locator('#panel .line').nth(1).click();
      check('with fixing done, picking a line jumps there again', (await until(async () => Math.abs((await nowAt(desk)) - 4) < 0.5)) && (await desk.locator('#panel .fix').count()) === 0);

      const cutList = desk.locator('#cut-list li');
      check('the strip in the editor marks the filler word that was found', (await desk.locator('#cut-strip .zone.filler').count()) === 1 && /1 filler word/.test(await desk.getAttribute('#cut-strip', 'aria-label')));
      await desk.fill('#cut-from', '0:02.6');
      await desk.fill('#cut-to', '0:03.8');
      await desk.click('#cut-add');
      check(
        'a typed section is listed, drawn on the strip and counted in the preview',
        (await cutList.count()) === 1 && (await cutList.first().textContent()).includes('0:02.6 to 0:03.8 · 1.2 s') && (await desk.locator('#cut-strip .zone.section').count()) === 1 &&
          (await until(async () => /^Removes 0:01, leaving 0:07/.test(await desk.textContent('#preview')))),
        `${await desk.textContent('#cut-list')} | ${await desk.textContent('#preview')}`,
      );
      await desk.evaluate(() => (document.getElementById('video').currentTime = 5));
      await desk.click('#cut-from-now');
      await desk.evaluate(() => (document.getElementById('video').currentTime = 6));
      await desk.click('#cut-to-now');
      check('the buttons take the time the player is at', (await desk.inputValue('#cut-from')) === '0:05' && (await desk.inputValue('#cut-to')) === '0:06');
      await desk.click('#cut-add');
      await desk.fill('#cut-from', '0:07');
      await desk.fill('#cut-to', '0:01');
      await desk.click('#cut-add');
      check('a section that ends before it starts is not added, and the page says why', (await cutList.count()) === 2 && (await desk.textContent('#cut-state')).length > 10 && (await desk.locator('#cut-state.bad').count()) === 1, await desk.textContent('#cut-state'));
      await cutList.nth(1).locator('button', { hasText: 'Remove' }).click();
      check('a section can be taken off the list again', (await cutList.count()) === 1 && (await desk.locator('#cut-strip .zone.section').count()) === 1);
      // A comment 5 seconds in: once 1.2 seconds before it are cut out, the page must show it at 0:03 straight away.
      const craftComment = (await memberBrowser.call('POST', `/api/watch/${craft}/comments`, { text: 'Look here', at: 5 })).body.comment;
      await desk.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      const commentShown = await until(async () => (await desk.textContent(`#comment-${craftComment.id} .at`).catch(() => '')) === '0:05');
      await desk.click('#apply');
      check(
        'applying cuts the section out, and the page says so',
        (await until(async () => (await watchOf(browser, craft)).edited === true, 60000)) && (await until(() => desk.isVisible('#edited'), 15000)) && /1 section cut out/.test(await desk.textContent('#edited-text')) &&
          JSON.stringify((await watchOf(browser, craft)).editor.current.sections) === '[[2.6,3.8]]',
        await desk.textContent('#edited-text'),
      );
      check(
        'when an edit is in place, the times of comments on the page move with it at once, not at the next check',
        commentShown && (await until(async () => (await desk.textContent(`#comment-${craftComment.id} .at`).catch(() => '')) === '0:03', 3000)),
        await desk.textContent(`#comment-${craftComment.id} .at`).catch(() => 'missing'),
      );
      await desk.click('#rework');
      check(
        '"Change these edits" brings the full recording back with the cuts still listed, ready to adjust',
        (await until(async () => (await watchOf(browser, craft)).edited === false, 30000)) && (await until(async () => (await desk.isVisible('#editor')) && (await cutList.count()) === 1, 15000)) &&
          (await cutList.first().textContent()).includes('0:02.6 to 0:03.8'),
      );

      const pocket = await open(browser.state.cookie, 390, `/v/${craft}`);
      await pocket.click('#tab-documents');
      await pocket.waitForSelector('#doc-body .doc h2');
      const docFits = await fits(pocket);
      await pocket.click('#tab-transcript');
      await pocket.click('#fix-toggle');
      await pocket.locator('#panel .line').first().click();
      await pocket.fill('#cut-from', '0:01');
      await pocket.fill('#cut-to', '0:02');
      await pocket.click('#cut-add');
      check('documents, fixing and cutting fit a window 390 pixels wide', docFits && (await fits(pocket)) && (await fits(reader)) && (await pocket.locator('#cut-list li').count()) === 1);
      await desk.click('#tab-documents');
      await desk.locator('#doc-body button', { hasText: 'Delete' }).click();
      check('the owner deletes a document on the page', (await until(async () => (await docsOf()).documents.length === 0)) && (await until(async () => (await desk.locator('#doc-write, #doc-blocked').count()) === 1)));

      check('the pages raise no script or content policy errors and load nothing from elsewhere', problems.length === 0, problems.join(' | '));
    } finally {
      await chrome.close();
    }
  }

  sql(DATA, "INSERT OR REPLACE INTO documents (video_id, kind, markdown, state, note, updated_at) VALUES (?, 'notes', '# Kept until the video goes', 'done', '', ?)", craft, Date.now());
  check(
    'deleting a video takes its documents and corrections with it',
    (await browser.call('DELETE', `/api/videos/${craft}`)).status === 200 && sql(DATA, 'SELECT COUNT(*) AS n FROM documents WHERE video_id = ?', craft)[0].n === 0 &&
      !fs.existsSync(path.join(DATA, 'videos', craft)) && (await browser.call('GET', `${craftWatch}/documents`)).status === 404,
  );

  // Uploads, the workspace, slowing down guesses and the spoken language: their names stay in this block.
  {
    // --------------------------------------------------------------- uploads ---
    console.log('\nUploading video files');
    // Files of the kinds people have on their computers, made here. `video(name, inputs, output)` writes one.
    const fileOf = (name, args) => {
      const file = path.join(OUT, name);
      execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, file]);
      return file;
    };
    const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
    // A phone video: stored sideways, with a note that it is to be shown turned a quarter (as phones do).
    const flat = fileOf('flat.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000', '-t', '4', ...H264, '-c:a', 'aac']);
    const phoneFile = fileOf('IMG_4021.MP4', ['-display_rotation', '90', '-i', flat, '-c', 'copy']);
    const muteFile = fileOf('Quarterly numbers.mov', ['-f', 'lavfi', '-i', 'smptebars=size=480x270:rate=25', '-t', '3', ...H264, '-an']);
    // Frames come at uneven moments, and the file is written as a stream, the way a browser's WebM is: its header has no length.
    const vfrFile = path.join(OUT, 'uneven.webm');
    fs.writeFileSync(vfrFile, execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000', '-t', '5',
      '-vf', "select='not(mod(n\\,3))+not(mod(n\\,7))'", '-fps_mode', 'vfr', '-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '300k', '-c:a', 'libopus', '-f', 'webm', 'pipe:1',
    ], { maxBuffer: 1 << 26 }));
    const coverArt = fileOf('cover.png', ['-f', 'lavfi', '-i', 'color=c=red:size=64x64', '-frames:v', '1']);
    const songFile = fileOf('song.mp4', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-i', coverArt, '-map', '0', '-map', '1', '-c:a', 'aac', '-c:v', 'png', '-disposition:v', 'attached_pic']);
    const tooLongFile = fileOf('marathon.mkv', ['-f', 'lavfi', '-i', 'color=size=64x64:rate=1', '-frames:v', '2', '-vf', 'setpts=N*14500/TB', '-fps_mode', 'passthrough', ...H264]);
    const slowFile = fileOf('slow.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '40', ...H264, '-crf', '35']);
    // Two frames a hundred hours apart, with a header that says the file is two seconds long.
    const liar = (name, codec) => {
      const file = fileOf(name, ['-f', 'lavfi', '-i', 'color=size=64x64:rate=1', '-frames:v', '2', '-vf', 'setpts=N*360000/TB', '-fps_mode', 'passthrough', ...codec]);
      const bytes = fs.readFileSync(file);
      const at = bytes.indexOf(Buffer.from([0x44, 0x89])); // the Duration element, in milliseconds
      if ((bytes[at + 2] & 0x7f) === 8) bytes.writeDoubleBE(2000, at + 3);
      else bytes.writeFloatBE(2000, at + 3);
      fs.writeFileSync(file, bytes);
      return file;
    };
    const lyingUpload = liar('lying.mkv', H264);
    const lyingRecording = liar('lying.webm', ['-c:v', 'libvpx', '-deadline', 'realtime']);

    const sendFile = async (who, file, { name = path.basename(file), bytes = fs.readFileSync(file), size = bytes.length, piece = 64 * 1024 } = {}) => {
      const made = await who.call('POST', '/api/videos', { upload: { name, size } });
      if (made.status !== 201) return { made };
      for (let from = 0, seq = 0; from < bytes.length; from += piece, seq += 1) await who.call('PUT', `/api/videos/${made.body.id}/chunks/${seq}`, bytes.subarray(from, from + piece), true);
      return { made, id: made.body.id, done: await who.call('POST', `/api/videos/${made.body.id}/complete`, {}) };
    };
    const rowOf = (video) => sql(DATA, 'SELECT * FROM videos WHERE id = ?', video)[0];
    const leftover = (video) => !rowOf(video) && !fs.existsSync(path.join(DATA, 'videos', video)) ? 'gone' : 'kept';
    /** Waits until a video is made or refused; returns its watch answer. */
    const outcome = async (who, video) => {
      let view = null;
      await until(async () => {
        view = await watchOf(who, video);
        return ['ready', 'failed'].includes(view.status) && !Object.values(view.steps).some((step) => ['waiting', 'running'].includes(step.state));
      }, 120000);
      return view;
    };
    /** For a refused upload: the reason its owner is shown, and whether its row stays with none of the file left. */
    const refusalOf = async (sent) => {
      const view = await outcome(browser, sent.id);
      const left = fs.existsSync(path.join(DATA, 'videos', sent.id)) ? fs.readdirSync(path.join(DATA, 'videos', sent.id)).filter((name) => name.startsWith('upload.')) : [];
      return { reason: view.status === 'failed' ? view.steps.check?.text : null, kept: sent.done.status === 202 && rowOf(sent.id)?.status === 'failed' && left.length === 0 };
    };

    const phone = await sendFile(browser, phoneFile);
    check(
      'a signed-in person starts an upload with the file name and size, and sends it in pieces like a recording',
      phone.made.status === 201 && phone.made.body.watchUrl === `${base}/v/${phone.id}` && phone.done.status === 202,
      JSON.stringify(phone.done.body),
    );
    let phoneView = await settle(browser, phone.id);
    const phoneMp4 = path.join(OUT, 'phone.mp4');
    fs.writeFileSync(phoneMp4, Buffer.from(await (await fetch(base + phoneView.sources.mp4)).arrayBuffer()));
    info = probe(phoneMp4);
    check(
      'an MP4 from a phone is converted standing up, as the phone showed it, with its sound',
      phoneView.status === 'ready' && phoneView.width === 360 && phoneView.height === 640 && info.video?.width === 360 && info.video?.height === 640 && info.audio?.codec_name === 'aac' &&
        Math.abs(info.duration - 4) < 0.3 && phoneView.uploaded === true && phoneView.sources.webm === null,
      `${phoneView.width}x${phoneView.height}, ${info.duration}s`,
    );
    check(
      'the original is kept as it came, under a name that makes ffmpeg read it as QuickTime only; nothing half-sent is left',
      fs.readdirSync(path.join(DATA, 'videos', phone.id)).filter((name) => !name.endsWith('.json')).sort().join(' ') === 'thumb.jpg upload.mov video.mp4' &&
        fs.readFileSync(path.join(DATA, 'videos', phone.id, 'upload.mov')).equals(fs.readFileSync(phoneFile)) && rowOf(phone.id).source_kind === 'mov',
      fs.readdirSync(path.join(DATA, 'videos', phone.id)).join(' '),
    );
    check(
      'a name a camera gave the file is only a stand-in title, which the AI may replace',
      phoneView.title === 'IMG_4021' && phoneView.titleSource === 'default' && (await libraryOf(browser)).some((video) => video.id === phone.id && video.title === 'IMG_4021'),
    );
    const mute = await sendFile(browser, muteFile);
    const muteView = await settle(browser, mute.id);
    check(
      'a MOV with no sound plays as an MP4 without sound; a file name a person chose is kept as the title like a typed one',
      muteView.status === 'ready' && muteView.title === 'Quarterly numbers' && muteView.titleSource === 'user' && muteView.width === 480 && !probe(path.join(DATA, 'videos', mute.id, 'video.mp4')).audio &&
        (!AI || muteView.steps.transcript.state === 'skipped'),
      JSON.stringify(muteView.steps),
    );
    const uneven = await sendFile(browser, vfrFile, { name: 'screen capture.webm' });
    const unevenView = await settle(browser, uneven.id);
    const unevenInfo = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=avg_frame_rate,nb_read_frames:format=duration', '-of', 'json', path.join(DATA, 'videos', uneven.id, 'video.mp4')]));
    check(
      'a WebM with frames at uneven moments and no length in its header is measured, and becomes an even 30 frames a second for its whole length',
      uneven.done.status === 202 && unevenView.status === 'ready' && rowOf(uneven.id).source_kind === 'mkv' && unevenInfo.streams[0].avg_frame_rate === '30/1' &&
        Math.abs(Number(unevenInfo.format.duration) - 5) < 0.3 && Math.abs(Number(unevenInfo.streams[0].nb_read_frames) - 150) <= 3,
      JSON.stringify(unevenInfo),
    );

    // Files that are not what they say, or not whole.
    const textFile = path.join(OUT, 'notes.mp4');
    fs.writeFileSync(textFile, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n');
    const renamed = await sendFile(browser, textFile);
    const renamedChecking = await watchOf(browser, renamed.id);
    const song = await sendFile(browser, songFile);
    const tooLong = await sendFile(browser, tooLongFile);
    const lying = await sendFile(browser, lyingUpload);
    const phoneBytes = fs.readFileSync(phoneFile);
    // The whole size is sent, but the file itself ends early: its index, at the end, is missing.
    const broken = await sendFile(browser, phoneFile, { name: 'broken.mp4', bytes: phoneBytes.subarray(0, 20_000) });
    const refused = { renamed: await refusalOf(renamed), song: await refusalOf(song), tooLong: await refusalOf(tooLong), lying: await refusalOf(lying), broken: await refusalOf(broken) };
    check(
      'finishing an upload is answered at once; the file is checked in the queue, and the video says so meanwhile',
      // The check can finish before the video is looked at; then it has already failed.
      renamed.done.status === 202 &&
        ((renamedChecking.status === 'processing' && ['waiting', 'running'].includes(renamedChecking.steps.check?.state)) ||
          (renamedChecking.status === 'failed' && renamedChecking.steps.check?.state === 'failed')),
      JSON.stringify(renamedChecking.steps),
    );
    check(
      'a file that is not a video (here a playlist naming a file on this computer) is refused by its first bytes; the video says why, and none of the file is kept',
      refused.renamed.reason === 'This file is not an MP4, MOV, WebM or MKV video.' && refused.renamed.kept && (await libraryOf(browser)).find((video) => video.id === renamed.id)?.status === 'failed' &&
        (await watchOf(teammate, renamed.id)).steps.check?.text === '',
      JSON.stringify(refused.renamed),
    );
    check(
      'a sound file with a cover picture is not taken for a video; one over four hours is refused, also when its header claims two seconds',
      refused.song.reason === 'This file has sound but no picture.' && refused.song.kept &&
        /^Videos can be at most 4 hours long\. This one is 4:0\d:\d\d\.$/.test(refused.tooLong.reason) && refused.tooLong.kept &&
        /^Videos can be at most 4 hours long\. This one is 100:00:0\d\.$/.test(refused.lying.reason) && refused.lying.kept,
      JSON.stringify(refused),
    );
    // The same trick in a recording: it is never converted for a hundred hours, and stays playable as it was sent.
    const lyingRecorded = (await extension.call('POST', '/api/videos', { title: 'Long story' })).body.id;
    await extension.call('PUT', `/api/videos/${lyingRecorded}/chunks/0`, fs.readFileSync(lyingRecording), true);
    await extension.call('POST', `/api/videos/${lyingRecorded}/complete`, { durationMs: 2000 });
    const lyingFrom = Date.now();
    const lyingView = await outcome(extension, lyingRecorded);
    check(
      'a recording whose frames run past four hours is not converted (in seconds, not hours) and plays as it was sent',
      lyingView.status === 'ready' && lyingView.steps.video.text === 'Videos over 4 hours are not converted.' && lyingView.sources.webm !== null && Date.now() - lyingFrom < 30000,
      JSON.stringify(lyingView.steps.video),
    );
    await extension.call('DELETE', `/api/videos/${lyingRecorded}`);
    const cutShort = await browser.call('POST', '/api/videos', { upload: { name: 'half.mp4', size: phoneBytes.length } });
    await browser.call('PUT', `/api/videos/${cutShort.body.id}/chunks/0`, phoneBytes.subarray(0, 30_000), true);
    const halfListed = (await libraryOf(browser)).some((video) => video.id === cutShort.body.id);
    const halfDone = await browser.call('POST', `/api/videos/${cutShort.body.id}/complete`, {});
    check(
      'a file cut short mid-upload is never listed; finishing it is refused, saying how much arrived, and what arrived is deleted',
      !halfListed && halfDone.status === 409 && /^The upload was cut short: 29\.3 KB of [\d.]+ KB arrived\. Upload the file again\.$/.test(halfDone.body.error) && leftover(cutShort.body.id) === 'gone',
      JSON.stringify(halfDone.body),
    );
    check(
      'a file whose end is missing cannot be read, and is refused the same way',
      /could not be read as a video/.test(refused.broken.reason) && refused.broken.kept,
      JSON.stringify(refused.broken),
    );
    for (const sent of [renamed, song, tooLong, lying, broken]) await browser.call('DELETE', `/api/videos/${sent.id}`);
    const extra = await browser.call('POST', '/api/videos', { upload: { name: 'extra.mp4', size: 10 } });
    const tooMuch = await browser.call('PUT', `/api/videos/${extra.body.id}/chunks/0`, Buffer.alloc(11), true);
    await browser.call('DELETE', `/api/videos/${extra.body.id}`);
    check(
      'an upload must be named as one of the four kinds, be smaller than the limit, and bring no more than it said',
      (await browser.call('POST', '/api/videos', { upload: { name: 'clip.avi', size: 100 } })).status === 400 &&
        (await browser.call('POST', '/api/videos', { upload: { name: 'huge.mp4', size: 5 * 1024 ** 3 } })).body.error === 'Videos can be at most 4 GB. This file is 5 GB.' &&
        (await browser.call('POST', '/api/videos', { upload: { name: 'empty.mp4', size: 0 } })).status === 400 && tooMuch.status === 413,
    );
    check(
      'uploading needs a sign-in; nobody else can send to, finish or delete someone else\'s upload',
      (await client().call('POST', '/api/videos', { upload: { name: 'x.mp4', size: 10 } })).status === 401 &&
        (await elsewhereAs(browser).call('POST', '/api/videos', { upload: { name: 'x.mp4', size: 10 } })).status === 403 &&
        (await teammate.call('PUT', `/api/videos/${phone.id}/chunks/9`, Buffer.alloc(4), true)).status === 404 &&
        (await teammate.call('POST', `/api/videos/${phone.id}/complete`, {})).status === 404 && (await teammate.call('DELETE', `/api/videos/${phone.id}`)).status === 404,
    );

    // Deleted while it is still being converted: the conversion stops at once and nothing is left behind.
    const slow = await sendFile(browser, slowFile, { piece: 4 * 1024 ** 2 });
    const converting = await until(async () => (await watchOf(browser, slow.id)).steps.video?.fraction > 0, 30000);
    const removed = await browser.call('DELETE', `/api/videos/${slow.id}`);
    await until(() => !ffmpegRuns().some(([, parent]) => parent === server.pid), 3000);
    check(
      'an upload deleted before it is converted stops its conversion, and leaves no files, no row and no running ffmpeg',
      converting && removed.status === 200 && leftover(slow.id) === 'gone' && !ffmpegRuns().some(([, parent]) => parent === server.pid) && (await fetch(`${base}/v/${slow.id}`)).status === 404,
    );

    // Everywhere a recording goes.
    const editAsked = await browser.call('POST', `/api/videos/${phone.id}/edit`, { trimStart: 1 });
    phoneView = await settle(browser, phone.id);
    const editedInfo = probe(path.join(DATA, 'videos', phone.id, 'edit.mp4'));
    const thumbAsked = await browser.call('POST', `/api/videos/${phone.id}/thumbnail`, { at: 1 });
    const restored = await browser.call('DELETE', `/api/videos/${phone.id}/edit`);
    const afterRestore = await watchOf(browser, phone.id);
    check(
      'an uploaded video is edited from its original, standing up, and restored; its thumbnail can be a frame of it',
      editAsked.status === 202 && phoneView.edited && Math.abs(phoneView.durationMs - 3000) < 300 && editedInfo.video?.width === 360 && editedInfo.video?.height === 640 &&
        thumbAsked.status === 200 && restored.status === 200 && !afterRestore.edited && Math.abs(afterRestore.durationMs - 4000) < 300 && (await statusOf(afterRestore.poster)) === 200,
      `${phoneView.durationMs} ms, ${editedInfo.video?.width}x${editedInfo.video?.height}`,
    );
    const fileDownload = await fetch(base + afterRestore.download);
    await fileDownload.arrayBuffer();
    await patchVideo(phone.id, { visibility: 'members' });
    check(
      'it is shared like a recording, and downloads as an MP4 named after its title',
      /filename="IMG_4021\.mp4"/.test(fileDownload.headers.get('content-disposition') || '') && (await client().call('GET', `/api/watch/${phone.id}`)).status === 401 &&
        (await teammate.call('GET', `/api/watch/${phone.id}`)).status === 200,
    );
    await patchVideo(phone.id, { visibility: 'link' });
    // By someone new, since the owner has used up their combining for these minutes above.
    const joinerInvite = (await browser.call('POST', '/api/invites')).body.url.split('/join/')[1];
    const joiner = client();
    await joiner.call('POST', '/api/join', { code: joinerInvite, name: 'Joiner', password: 'joiner password' });
    const clipsToJoin = [(await sendFile(joiner, phoneFile)).id, (await sendFile(joiner, muteFile)).id];
    for (const clipId of clipsToJoin) await settle(joiner, clipId);
    const joinedUploads = await joiner.call('POST', '/api/videos/combine', { ids: clipsToJoin, title: 'Phone and numbers' });
    const joinedView = joinedUploads.status === 202 ? await settle(joiner, joinedUploads.body.id) : {};
    check(
      'uploaded videos can be combined like recordings',
      joinedUploads.status === 202 && joinedView.status === 'ready' && Math.abs(joinedView.durationMs - 7000) < 500 && joinedView.width === 360 && joinedView.height === 640,
      `${joinedUploads.status} ${JSON.stringify(joinedUploads.body)} ${joinedView.durationMs} ms ${joinedView.width}x${joinedView.height}`,
    );
    // Had its conversion failed, the file is handed over as it came, under the extension it was sent with.
    fs.rmSync(path.join(DATA, 'videos', uneven.id, 'video.mp4'));
    const asSent = await fetch(`${base}/media/${uneven.id}/download`);
    const sentBack = Buffer.from(await asSent.arrayBuffer());
    check(
      'without its MP4, an uploaded video downloads as the file that was sent',
      asSent.status === 200 && /filename="screen capture\.webm"/.test(asSent.headers.get('content-disposition') || '') && sentBack.equals(fs.readFileSync(vfrFile)) &&
        (await watchOf(browser, uneven.id)).sources.webm === null,
    );
    check(
      'with AI off, redoing an uploaded video\'s transcript is refused plainly; documents say why they cannot be written',
      AI || ((await browser.call('POST', `/api/videos/${phone.id}/regenerate`)).status === 409 && (await docsOf(browser, phone.id)).blocked === 'off'),
    );

    // How many uploads one person may start.
    const lotsInvite = (await browser.call('POST', '/api/invites')).body.url.split('/join/')[1];
    const lots = client();
    await lots.call('POST', '/api/join', { code: lotsInvite, name: 'Lots', password: 'lots password' });
    const started = [];
    for (let index = 0; index < 4; index += 1) started.push(await lots.call('POST', '/api/videos', { upload: { name: `part ${index}.mp4`, size: 1000 } }));
    // One of them was left half an hour ago: it no longer stands in the way.
    sql(DATA, 'UPDATE videos SET created_at = created_at - ? WHERE id = ?', 31 * 60 * 1000, started[0].body.id);
    started.push(await lots.call('POST', '/api/videos', { upload: { name: 'after a while.mp4', size: 1000 } }));
    for (const answer of started.filter((made) => made.status === 201)) await lots.call('DELETE', `/api/videos/${answer.body.id}`);
    const more = [];
    for (let index = 0; index < 17; index += 1) {
      const answer = await lots.call('POST', '/api/videos', { upload: { name: `more ${index}.mp4`, size: 1000 } });
      more.push(answer.status);
      if (answer.status === 201) await lots.call('DELETE', `/api/videos/${answer.body.id}`);
    }
    // Several started at the same moment are counted one by one.
    const racerInvite = (await browser.call('POST', '/api/invites')).body.url.split('/join/')[1];
    const racer = client();
    await racer.call('POST', '/api/join', { code: racerInvite, name: 'Racer', password: 'racer password' });
    const raced = await Promise.all(Array.from({ length: 8 }, (_, index) => racer.call('POST', '/api/videos', { upload: { name: `race ${index}.mp4`, size: 100 } })));
    for (const answer of raced.filter((made) => made.status === 201)) await racer.call('DELETE', `/api/videos/${answer.body.id}`);
    check('uploads started all at once still stop at three under way', raced.filter((answer) => answer.status === 201).length === 3 && raced.filter((answer) => answer.status === 429).length === 5, raced.map((answer) => answer.status).join(' '));
    check(
      'one person has at most three uploads under way (one left for half an hour stops counting), and starts at most twenty an hour',
      started.map((answer) => answer.status).join(' ') === '201 201 201 429 201' && started[3].body.error === 'Finish or cancel your other uploads first, or try again in half an hour.' &&
        more.slice(0, 16).every((status) => status === 201) && more[16] === 429 && (await lots.call('POST', '/api/videos', { title: 'A recording' })).status === 201,
      `${started.map((answer) => answer.status).join(' ')} | ${more.join(' ')}`,
    );

    // ------------------------------------------------------------- workspace ---
    console.log('\nWorkspace: name, logo, colour and defaults');
    const spaceOf = async (who = browser) => (await who.call('GET', '/api/workspace')).body;
    const changeSpace = (body, who = browser) => who.call('PATCH', '/api/workspace', body);
    const pageText = async (address) => (await fetch(base + address)).text();
    const startSpace = await spaceOf();
    check(
      'a workspace starts with no name, the standard colour, no logo, and videos open to anyone with the link',
      startSpace.name === '' && startSpace.accent === null && startSpace.logo === null && JSON.stringify(startSpace.defaults) === '{"visibility":"link","comments":"anyone","allowDownload":true,"allowEmbed":true}' &&
        (await pageText('/assets/brand.css')).startsWith('/*') && (await pageText('/login')).includes('<title>Sign in</title>'),
      JSON.stringify(startSpace),
    );
    {
      // Without a name or logo of its own, no page a viewer sees carries a product name: the header has a plain mark, titles say what the page is.
      const seenPages = await Promise.all(['/login', '/', `/v/${muteView.id}`, `/embed/${muteView.id}`, `/v/${second}`].map(pageText));
      const plain = (await client().call('GET', `/api/oembed?url=${encodeURIComponent(`${base}/v/${muteView.id}`)}`)).body;
      check(
        'with no name or logo, pages show no product name: a plain mark in the header, the video title or "Video" as the title, and no provider in oEmbed',
        seenPages.every((html) => !/Tapecast/.test(html)) && seenPages[0].includes('<a class="brand" href="/"><img src="/assets/icon.png" alt="Home" /></a>') &&
          seenPages[3].includes('<span class="embed-brand"></span>') && seenPages[4].includes('<title>Video</title>') && plain.provider_name === undefined,
        seenPages[0].match(/<a class="brand".*?<\/a>/)?.[0],
      );
    }
    check(
      'only the owner changes the workspace: members are refused, so are visitors and other websites',
      (await changeSpace({ name: 'Mine' }, teammate)).status === 403 && (await teammate.call('PUT', '/api/workspace/logo', fs.readFileSync(pictures.png), true)).status === 403 &&
        (await teammate.call('DELETE', '/api/workspace/logo')).status === 403 && (await changeSpace({ name: 'Mine' }, client())).status === 401 &&
        (await changeSpace({ name: 'Mine' }, elsewhereAs(browser))).status === 403 && (await spaceOf(teammate)).name === '',
    );
    check(
      'a colour must be a hex code, a name at most 40 characters, and new videos can start only open to the link or to members',
      (await changeSpace({ accent: 'red' })).status === 400 && (await changeSpace({ accent: 'url(x)' })).status === 400 && (await changeSpace({ name: 'x'.repeat(41) })).status === 400 &&
        (await changeSpace({ defaults: { visibility: 'password' } })).status === 400 && (await changeSpace({ defaults: { visibility: 'private' } })).status === 400 &&
        (await changeSpace({ defaults: { comments: 'everyone' } })).status === 400 && (await changeSpace({ defaults: { allowDownload: 'yes' } })).status === 400 && (await spaceOf()).name === '',
    );
    const named = await changeSpace({ name: '  Acme <b>&</b>  Co  ', accent: '#FD0' });
    const brandCss = await pageText(named.body.stylesheet);
    check(
      'the owner names the workspace and picks a colour; a light colour gets dark text, and links in it are darkened until they read on white',
      named.status === 200 && named.body.name === 'Acme <b>&</b> Co' && named.body.accent === '#ffdd00' && /--accent: #ffdd00; --accent-text: #17181c; --accent-ink: #([0-9a-f]{6});/.test(brandCss) &&
        !/--accent-ink: #ffdd00;/.test(brandCss.split('@media')[0]) && brandCss.includes('@media (prefers-color-scheme: dark)'),
      brandCss,
    );
    check(
      'a dark colour gets white text',
      /--accent-text: #ffffff/.test(await pageText((await changeSpace({ accent: '#1d4ed8' })).body.stylesheet)),
    );
    const loginHtml = await pageText('/login');
    const loginPage = await fetch(`${base}/login`);
    check(
      'every page shows the name, safely written, in its header and title, and loads the colour from the server\'s stylesheet: the content policy is as strict as before',
      loginHtml.includes('<title>Sign in · Acme &lt;b&gt;&amp;&lt;/b&gt; Co</title>') && loginHtml.includes('<img src="/assets/icon.png" alt="" />Acme &lt;b&gt;&amp;&lt;/b&gt; Co</a>') &&
        /<link rel="stylesheet" href="\/assets\/brand\.css\?v=\d+" \/>/.test(loginHtml) && !/style=/.test(loginHtml) &&
        (await pageText('/settings')).includes('<title>Settings · Acme &lt;b&gt;&amp;&lt;/b&gt; Co</title>') &&
        (loginPage.headers.get('content-security-policy') || '').includes("style-src 'self';") && !(loginPage.headers.get('content-security-policy') || '').includes('unsafe-inline'),
    );
    const bigLogo = Buffer.concat([fs.readFileSync(pictures.png), Buffer.alloc(1024 ** 2)]);
    const cameraLogo = withCameraDetails(fs.readFileSync(pictures.jpeg), 'SECRET-PLACE-52.5N-13.4E');
    check(
      'a logo is a PNG, JPEG or WebP picture of at most 1 MB',
      (await browser.call('PUT', '/api/workspace/logo', bigLogo, true)).body.error === 'Logos can be at most 1 MB.' &&
        (await browser.call('PUT', '/api/workspace/logo', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), true)).body.error === 'That file is not a PNG, JPEG or WebP picture.',
    );
    const logoSet = await browser.call('PUT', '/api/workspace/logo', cameraLogo, true);
    const logoAnswer = await fetch(base + logoSet.body.logo);
    const logoBytes = Buffer.from(await logoAnswer.arrayBuffer());
    fs.writeFileSync(path.join(OUT, 'logo.png'), logoBytes);
    const logoInfo = probe(path.join(OUT, 'logo.png'));
    const watchHtml = await pageText(`/v/${muteView.id}`);
    check(
      'a logo is drawn again by ffmpeg as a PNG at most 256 pixels tall, turned the way the camera said, without anything else it stored, and shown on every page with the name as its text',
      logoSet.status === 200 && logoAnswer.headers.get('content-type') === 'image/png' && logoInfo.video?.codec_name === 'png' && logoInfo.video.height === 256 && logoInfo.video.width === 128 &&
        !logoBytes.includes('SECRET-PLACE') && watchHtml.includes(`<img class="logo" src="${logoSet.body.logo}" alt="Acme &lt;b&gt;&amp;&lt;/b&gt; Co" width="128" height="256" />`) &&
        (await pageText(`/embed/${muteView.id}`)).includes(`<span class="embed-brand"><img class="logo" src="${logoSet.body.logo}"`),
      `${logoInfo.video?.width}x${logoInfo.video?.height}`,
    );
    const privateHtml = await pageText(`/v/${second}`);
    const oembedName = (await client().call('GET', `/api/oembed?url=${encodeURIComponent(`${base}/v/${muteView.id}`)}`)).body.provider_name;
    check(
      'a video that cannot be named in its page title gets the workspace name there instead; oEmbed names the workspace as the provider',
      privateHtml.includes('<title>Acme &lt;b&gt;&amp;&lt;/b&gt; Co</title>') && watchHtml.includes('<title>Quarterly numbers</title>') && oembedName === 'Acme <b>&</b> Co',
    );

    // Defaults for new videos: recordings and uploads, but not what exists already.
    await changeSpace({ defaults: { visibility: 'members', comments: 'off', allowDownload: false, allowEmbed: false } });
    await teammate.call('PATCH', '/api/me', { teamDefault: true });
    const recorded = (await extension.call('POST', '/api/videos', { title: 'Under the defaults' })).body.id;
    const uploadedByMate = await sendFile(teammate, muteFile, { name: 'mate.mov' });
    const sharingOf = (video) => {
      const row = rowOf(video);
      return `${row.visibility} ${row.comments} ${row.allow_download} ${row.allow_embed} ${row.team}`;
    };
    check(
      'new recordings and uploads start with the workspace\'s defaults, and an uploader\'s own team library choice; videos made before keep theirs',
      sharingOf(recorded) === 'members off 0 0 0' && sharingOf(uploadedByMate.id) === 'members off 0 0 1' && sharingOf(phone.id) === 'link anyone 1 1 0' &&
        (await client().call('GET', `/api/watch/${uploadedByMate.id}`)).status === 401,
      `${sharingOf(recorded)} | ${sharingOf(uploadedByMate.id)} | ${sharingOf(phone.id)}`,
    );
    await teammate.call('PATCH', '/api/me', { teamDefault: false });
    await browser.call('DELETE', `/api/videos/${recorded}`);

    // ---------------------------------------------------------- sign-in pace ---
    console.log('\nSigning in: slowed down, never locked out');
    const pacerInvite = (await browser.call('POST', '/api/invites')).body.url.split('/join/')[1];
    await client().call('POST', '/api/join', { code: pacerInvite, name: 'Pacer', password: 'pacer password' });
    /** Signs in from a browser with the given cookies; returns { status, body, ms, cookies }. */
    const signIn = async (name, password, cookies = '') => {
      const from = Date.now();
      const response = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookies }, body: JSON.stringify({ name, password }) });
      return { status: response.status, body: await response.json(), ms: Date.now() - from, cookies: response.headers.getSetCookie() };
    };
    const usual = await signIn('Pacer', 'pacer password');
    const deviceCookie = usual.cookies.find((cookie) => cookie.startsWith('tc_device='));
    const deviceToken = deviceCookie?.split(';')[0].split('=')[1] || '';
    check(
      'a browser that signs in keeps a long-lived device cookie; only its hash is stored',
      usual.status === 200 && usual.cookies[0].startsWith('tc_session=') && /HttpOnly; SameSite=Lax; Max-Age=31536000/.test(deviceCookie || '') && deviceToken.length === 43 &&
        sql(DATA, "SELECT COUNT(*) AS n FROM devices d JOIN users u ON u.id = d.user_id WHERE u.name = 'Pacer' AND d.hash = ?", crypto.createHash('sha256').update(deviceToken).digest('hex'))[0].n === 1 &&
        !['tapecast.db', 'tapecast.db-wal'].some((file) => fs.readFileSync(path.join(DATA, file)).includes(deviceToken)),
    );
    // Someone who knows the name guesses as fast as they can, from three places at once.
    const attempts = [];
    let attacking = true;
    const attack = async () => {
      for (let index = 0; attacking; index += 1) attempts.push(await signIn('Pacer', `guess number ${index}`));
    };
    const attackers = [attack(), attack(), attack()];
    await sleep(4500);
    const fromUsual = await signIn('Pacer', 'pacer password', `tc_device=${deviceToken}`);
    const fromNew = await signIn('Pacer', 'pacer password');
    await sleep(2500);
    attacking = false;
    await Promise.all(attackers);
    const guessedPasswords = attempts.filter((answer) => answer.status === 401).length;
    check(
      'guessing at a name is slowed down: a few tries at once, then one every few seconds, and the rest turned away at once; no try waits longer than a few seconds',
      guessedPasswords >= 5 && guessedPasswords <= 11 && attempts.some((answer) => answer.status === 429) && attempts.every((answer) => answer.ms < 4000),
      `${guessedPasswords} checked of ${attempts.length}, slowest ${Math.max(...attempts.map((answer) => answer.ms))} ms`,
    );
    check(
      'meanwhile the person signs in at once from the browser they use',
      fromUsual.status === 200 && fromUsual.ms < 1500,
      `${fromUsual.status} in ${fromUsual.ms} ms; a new browser got ${fromNew.status} in ${fromNew.ms} ms`,
    );
    let afterwards = await signIn('Pacer', 'pacer password');
    if (afterwards.status === 429) afterwards = await sleep(3000).then(() => signIn('Pacer', 'pacer password'));
    check('once the guessing stops, a new browser signs in within a few seconds: the name was never locked', afterwards.status === 200, String(afterwards.status));
    // A wrong name and a wrong password are answered alike, and slowed alike.
    const timerInvite = (await browser.call('POST', '/api/invites')).body.url.split('/join/')[1];
    await client().call('POST', '/api/join', { code: timerInvite, name: 'Timer', password: 'timer password' });
    const wrongName = [];
    const wrongPassword = [];
    // One name after the other: tries are spaced from the one before, so tries at another name in between would hide the wait.
    for (let index = 0; index < 7; index += 1) wrongName.push(await signIn('Nobody At All', `try ${index}`));
    for (let index = 0; index < 7; index += 1) wrongPassword.push(await signIn('Timer', `try ${index}`));
    check(
      'a name that does not exist gets the same answer as a wrong password, slowed down the same way',
      wrongName.every((answer, index) => answer.status === 401 && JSON.stringify(answer.body) === JSON.stringify(wrongPassword[index].body) && Math.abs(answer.ms - wrongPassword[index].ms) < 250) &&
        wrongName[6].ms >= 400 && wrongPassword[6].ms >= 400 && wrongName[3].ms < 250,
      `${wrongName.map((answer) => answer.ms).join(' ')} | ${wrongPassword.map((answer) => answer.ms).join(' ')}`,
    );
    check(
      'the extension still signs in with a token',
      (await client().call('POST', '/api/auth/login', { name: 'Timer', password: 'timer password', client: 'extension' })).body.token?.length > 30,
    );

    // The device cookie: a new value at every sign-in, never one the browser brought, and gone with a password change.
    const deviceOf = (answer) => answer.cookies.find((cookie) => cookie.startsWith('tc_device='))?.split(';')[0].split('=')[1] || '';
    const rowsFor = (token) => sql(DATA, 'SELECT COUNT(*) AS n FROM devices WHERE hash = ?', crypto.createHash('sha256').update(token).digest('hex'))[0].n;
    const planted = 'P'.repeat(43);
    const fromPlanted = await signIn('Timer', 'timer password', `tc_device=${planted}`);
    const timerDevice = deviceOf(fromPlanted);
    const pacerDevice = deviceOf(fromUsual);
    check(
      'a device cookie a browser brings is never taken on: every sign-in gets a new one, which takes over what the old one stood for',
      fromPlanted.status === 200 && timerDevice.length === 43 && timerDevice !== planted && rowsFor(planted) === 0 && rowsFor(timerDevice) === 1 &&
        pacerDevice.length === 43 && pacerDevice !== deviceToken && rowsFor(deviceToken) === 0 && rowsFor(pacerDevice) === 1,
    );
    // A browser that signed in before keeps guessing wrong, ten tries at a time. Only one of its tries at a time skips
    // the slowing down; the others are slowed like anyone's, and nobody else is kept waiting.
    let flooding = true;
    const flooded = [];
    const flood = async () => {
      while (flooding) flooded.push((await signIn('Pacer', 'not it', `tc_device=${pacerDevice}`)).status);
    };
    const flooders = Array.from({ length: 10 }, flood);
    await sleep(1500);
    const [otherKnown, otherNew] = await Promise.all([signIn('Timer', 'timer password', `tc_device=${timerDevice}`), signIn('Joiner', 'joiner password')]);
    flooding = false;
    await Promise.all(flooders);
    check(
      'a browser that signed in before cannot crowd out other sign-ins by sending many at once',
      otherKnown.status === 200 && otherKnown.ms < 1500 && [200, 429].includes(otherNew.status) && otherNew.ms < 4000 && flooded.includes(429),
      `${otherKnown.status} in ${otherKnown.ms} ms; a new browser: ${otherNew.status} in ${otherNew.ms} ms; the flood got ${[...new Set(flooded)].join(' ')}`,
    );
    const otherPacer = deviceOf(afterwards);
    const pacerSession = fromUsual.cookies[0].split(';')[0];
    const changed = await fetch(`${base}/api/me/password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: `${pacerSession}; tc_device=${pacerDevice}` },
      body: JSON.stringify({ current: 'pacer password', next: 'pacer password 2' }),
    });
    check(
      'changing the password takes the slowing-down exemption from every other browser of that account, and keeps it for this one',
      changed.status === 200 && otherPacer.length === 43 && rowsFor(otherPacer) === 0 && rowsFor(pacerDevice) === 1 &&
        sql(DATA, "SELECT COUNT(*) AS n FROM devices d JOIN users u ON u.id = d.user_id WHERE u.name = 'Pacer'")[0].n === 1,
    );

    // The same, inside the server: the line that password checks wait in, and the memory of names being guessed.
    {
      const kept = { DATA_DIR: process.env.DATA_DIR, TAPECAST_NO_ENV_FILE: process.env.TAPECAST_NO_ENV_FILE };
      Object.assign(process.env, { DATA_DIR: path.join(OUT, 'checks'), TAPECAST_NO_ENV_FILE: '1' });
      const auth = await import('../server/lib/auth.mjs');
      const limits = await import('../server/lib/limits.mjs');
      for (const [name, value] of Object.entries(kept)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      const stored = await auth.hashPassword('right password');
      const crowd = async (keys) => {
        let going = true;
        const loop = async (index) => {
          while (going) await auth.verifyPassword('wrong', stored, `user:${index % keys}`).catch(() => sleep(1));
        };
        const loops = Array.from({ length: 70 }, (_, index) => loop(index));
        await sleep(300);
        const from = Date.now();
        const timed = (promise) => promise.then((ok) => `${ok} after ${Date.now() - from} ms`, (error) => `${error.status} after ${Date.now() - from} ms`);
        const answers = await Promise.race([
          Promise.all([timed(auth.verifyPassword('right password', stored, 'user:owner')), timed(auth.verifyPassword('right password', stored))]),
          sleep(6000).then(() => ['still waiting', 'still waiting']),
        ]);
        going = false;
        await Promise.all(loops);
        return answers;
      };
      const oneKey = await crowd(1);
      const manyKeys = await crowd(70);
      const quick = (answer, ms, statuses) => new RegExp(`^(${statuses}) after (\\d+) ms$`).exec(answer) && Number(/(\d+) ms/.exec(answer)[1]) < ms;
      check(
        'seventy checks kept going for known browsers, of one account or of seventy, never keep the owner\'s own check or anyone else\'s waiting for long',
        quick(oneKey[0], 1000, 'true') && quick(oneKey[1], 5000, 'true|429') && quick(manyKeys[0], 5000, 'true') && quick(manyKeys[1], 5000, 'true|429'),
        `${oneKey.join(', ')} | ${manyKeys.join(', ')}`,
      );
      for (let index = 0; index < 7; index += 1) await limits.pace('login:target', 'slow');
      const junk = [];
      for (let index = 0; index <= limits.PACE_MAX_KEYS; index += 1) junk.push(limits.pace(`login:junk ${index}`, 'slow').catch(() => {}));
      await Promise.all(junk);
      const from = Date.now();
      await limits.pace('login:target', 'slow');
      await limits.pace('login:target', 'slow');
      check('a flood of made-up names cannot wipe out the count of a name being guessed', Date.now() - from >= 1500, `${Date.now() - from} ms`);
    }

    // -------------------------------------------------------------- language ---
    console.log('\nThe spoken language');
    const languageBefore = `${rowOf(phone.id).language}|${rowOf(phone.id).language_source}`;
    check(
      'a transcript can only be redone in a language the speech model knows, and only by the owner',
      (await browser.call('POST', `/api/videos/${phone.id}/regenerate`, { language: 'xx' })).status === 400 &&
        (await browser.call('POST', `/api/videos/${phone.id}/regenerate`, { language: 'German' })).status === 400 &&
        (await teammate.call('POST', `/api/videos/${phone.id}/regenerate`, { language: 'de' })).status === 404 &&
        `${rowOf(phone.id).language}|${rowOf(phone.id).language_source}` === languageBefore,
    );
    let german = null;
    if (AI) {
      const germanFile = fileOf('VID_20240301_102211.mp4', [
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-i', path.join(ROOT, 'test/assets/speech-de.ogg'), '-shortest', ...H264, '-c:a', 'aac',
      ]);
      german = (await sendFile(browser, germanFile)).id;
      let spoken = await settle(browser, german);
      const said = spoken.cues.map((cue) => cue.text).join(' ');
      console.log(`      heard:   ${said.slice(0, 140)}`);
      console.log(`      title:   ${spoken.title}`);
      console.log(`      summary: ${spoken.summary}`);
      check(
        'the language is heard in each video: German speech is transcribed in German, and English in English',
        spoken.language?.code === 'de' && spoken.language.name === 'German' && spoken.language.source === 'auto' && /Rechnung|exportier/i.test(said) &&
          (await watchOf(browser, id)).language?.code === 'en',
        JSON.stringify(spoken.language),
      );
      const germanWords = (text) => (text.match(/\b(der|die|das|und|den|dem|ist|wie|ein|eine|im|zu|mit|von|für|sie|werden|wird)\b/gi) || []).length;
      check(
        'the title and summary are written in the language spoken, and the camera\'s file name gives way to the title',
        spoken.titleSource === 'ai' && spoken.title !== 'VID_20240301_102211' && germanWords(spoken.summary) >= 3 && !/\b(the|and|this|video)\b/i.test(spoken.summary),
        spoken.summary,
      );
      const toEnglish = await browser.call('POST', `/api/videos/${german}/regenerate`, { language: 'en' });
      spoken = await settle(browser, german);
      check(
        'the owner can choose the language and redo the transcript in it; the choice is kept',
        toEnglish.status === 202 && spoken.language?.code === 'en' && spoken.language.source === 'user' && rowOf(german).language_source === 'user',
        JSON.stringify(spoken.language),
      );
      const backToHeard = await browser.call('POST', `/api/videos/${german}/regenerate`, { language: null });
      spoken = await settle(browser, german);
      check('going back to the server\'s setting hears the language again', backToHeard.status === 202 && spoken.language?.code === 'de' && spoken.language.source === 'auto', JSON.stringify(spoken.language));
    }

    // ---------------------------------------------- uploads and workspace, in a browser ---
    if (chromium) {
      console.log('\nUploads and the workspace in a browser');
      const withoutProxy = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));
      const chrome = await chromium.launch({ env: withoutProxy, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
      try {
        const problems = [];
        const open = async (cookie, width, url, { refusals = false, scheme = 'light' } = {}) => {
          const context = await chrome.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: 1, colorScheme: scheme });
          if (cookie) await context.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=')[1], url: base }]);
          const tab = await context.newPage();
          const expected = (text) => refusals && /the server responded with a status of 4\d\d /.test(text);
          tab.on('console', (message) => message.type() === 'error' && !expected(message.text()) && problems.push(message.text()));
          tab.on('pageerror', (error) => problems.push(String(error)));
          tab.on('request', (request) => request.url().startsWith(base) || /^(blob|data):/.test(request.url()) || problems.push(`loaded ${request.url()}`));
          tab.on('dialog', (dialog) => dialog.accept());
          await tab.goto(base + url);
          return tab;
        };
        const fits = (tab) => tab.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
        const says = (tab, selector, text) => until(async () => (await tab.textContent(selector)) === text, 20000);
        const shot = (tab, name) => tab.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });

        const shelf = await open(browser.state.cookie, 1280, '/', { refusals: true });
        await shelf.waitForSelector('.tile');
        await shelf.setInputFiles('#upload-file', { name: 'Team update.mp4', mimeType: 'video/mp4', buffer: fs.readFileSync(muteFile) });
        const uploadedShown = await says(shelf, '#upload-state', 'Uploaded. It is being prepared and appears below.');
        const tileShown = await until(() => shelf.isVisible('.tile .name >> text="Team update"'), 20000);
        check(
          'on the library page, "Upload a video" sends a chosen file with its progress, and the video appears in the list',
          uploadedShown && tileShown && (await shelf.getAttribute('#upload-progress', 'value')) === '1' && (await shelf.isVisible('#upload-close')) && !(await shelf.isVisible('#upload-cancel')),
        );
        await shelf.setInputFiles('#upload-file', { name: 'notes.mp4', mimeType: 'video/mp4', buffer: fs.readFileSync(textFile) });
        const refusedShown = await says(shelf, '#upload-state', 'This file is not an MP4, MOV, WebM or MKV video.');
        check('a file that is not a video is refused on the page in plain words', refusedShown && (await shelf.getAttribute('#upload-state', 'class')) === 'state bad');
        // The second piece of a large file is held back, so the upload can be cancelled in the middle.
        let held = null;
        await shelf.route('**/chunks/1', (route) => {
          held = route;
        });
        await shelf.setInputFiles('#upload-file', { name: 'Large take.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(9 * 1024 ** 2) });
        const midway = await until(async () => held !== null && /^Uploading… \d+%$/.test(await shelf.textContent('#upload-state')), 20000);
        await shelf.click('#upload-cancel');
        const cancelled = await says(shelf, '#upload-state', 'Upload cancelled.');
        await held?.abort().catch(() => {});
        await shelf.unroute('**/chunks/1');
        const goneAfterCancel = await until(() => sql(DATA, "SELECT COUNT(*) AS n FROM videos WHERE upload_name = 'Large take.mp4'")[0].n === 0);
        check('an upload can be cancelled half way; what had arrived is deleted', midway && cancelled && goneAfterCancel);
        // Files dropped anywhere on the page are uploaded, one after another.
        const dropped = fs.readFileSync(muteFile).toString('base64');
        const hintShown = await shelf.evaluate((bytes) => {
          const transfer = new DataTransfer();
          for (const name of ['Dropped one.mov', 'Dropped two.mov']) transfer.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], name, { type: 'video/quicktime' }));
          document.querySelector('main').dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: transfer }));
          const shown = !document.getElementById('drop').hidden;
          document.querySelector('main').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
          return shown && document.getElementById('drop').hidden;
        }, dropped);
        const bothDropped = await until(async () => (await shelf.locator('.tile .name', { hasText: /^Dropped (one|two)$/ }).count()) === 2, 30000);
        check('dropping files onto the page shows where they go, and uploads each of them', hintShown && bothDropped);
        await shot(shelf, 'upload-1280');
        const narrowShelf = await open(browser.state.cookie, 390, '/', { scheme: 'dark' });
        await narrowShelf.waitForSelector('.tile');
        await narrowShelf.setInputFiles('#upload-file', { name: 'Narrow.mp4', mimeType: 'video/mp4', buffer: fs.readFileSync(muteFile) });
        await says(narrowShelf, '#upload-state', 'Uploaded. It is being prepared and appears below.');
        await shot(narrowShelf, 'upload-390-dark');
        check('the upload button and progress fit a narrow window', (await fits(narrowShelf)) && (await narrowShelf.isVisible('#upload-box')) && (await narrowShelf.isVisible('#upload')));

        // The workspace, from the owner's settings.
        const settings = await open(browser.state.cookie, 1280, '/settings');
        await settings.waitForSelector('#workspace:not([hidden])');
        await settings.fill('#ws-name', 'Acme Studio');
        await settings.fill('#ws-accent', '#0a7d45');
        const sampleText = await settings.evaluate(() => getComputedStyle(document.getElementById('ws-sample')).color);
        await settings.click('#workspace button[type="submit"]');
        const saved = await says(settings, '#ws-state', 'Saved');
        const primary = await until(async () => (await settings.evaluate(() => getComputedStyle(document.querySelector('#workspace .btn.primary[type="submit"]')).backgroundColor)) === 'rgb(10, 125, 69)');
        check(
          'the owner names the workspace and picks its colour in Settings; the sample shows the text colour it gets, and the page takes both at once',
          saved && primary && sampleText === 'rgb(255, 255, 255)' && (await settings.title()) === 'Settings · Acme Studio' &&
            (await settings.getAttribute('.top .brand img.logo', 'alt')) === 'Acme Studio' && (await spaceOf()).accent === '#0a7d45',
          sampleText,
        );
        await settings.click('#ws-logo-remove');
        const nameShown = await says(settings, '.top .brand', 'Acme Studio');
        await settings.setInputFiles('#ws-logo-file', pictures.webp);
        const logoShown = await until(() => settings.isVisible('.top .brand img.logo'));
        check('the logo is removed and uploaded from Settings, and the header follows', nameShown && logoShown && (await settings.isVisible('#ws-logo')) && (await settings.textContent('#ws-logo-state')) === 'Logo saved');
        await shot(settings, 'workspace-1280');
        const narrowSettings = await open(browser.state.cookie, 390, '/settings', { scheme: 'dark' });
        await narrowSettings.waitForSelector('#workspace:not([hidden])');
        await shot(narrowSettings, 'workspace-390-dark');
        check('the workspace settings fit a narrow window', await fits(narrowSettings));
        const memberSettings = await open(teammate.state.cookie, 1280, '/settings');
        await memberSettings.waitForSelector('#team-default');
        check('members do not get the workspace settings', !(await memberSettings.isVisible('#workspace')));
        const signInPage = await open(null, 390, '/login', { scheme: 'dark' });
        await signInPage.waitForSelector('#form:not([hidden])');
        const signButton = await signInPage.evaluate(() => getComputedStyle(document.getElementById('submit')).backgroundColor);
        await shot(signInPage, 'sign-in-390-dark');
        const embedded = await open(null, 1280, `/embed/${muteView.id}`);
        await embedded.waitForSelector('#player:not([hidden])');
        const watching = await open(null, 1280, `/v/${muteView.id}`);
        await watching.waitForSelector('#watch:not([hidden])');
        check(
          'the sign-in page, the watch page and the embedded player show the workspace\'s logo and colour',
          (await signInPage.title()) === 'Sign in · Acme Studio' && (await signInPage.getAttribute('.brand img.logo', 'alt')) === 'Acme Studio' && signButton === 'rgb(10, 125, 69)' &&
            (await fits(signInPage)) && (await embedded.isVisible('.embed-brand img.logo')) && (await watching.isVisible('.top .brand img.logo')),
        );
        if (german) {
          const germanPage = await open(browser.state.cookie, 1280, `/v/${german}`);
          await germanPage.waitForSelector('#watch:not([hidden])');
          const firstChoice = await germanPage.textContent('#language option:first-child');
          await shot(germanPage, 'language-1280');
          check(
            'the watch page names the spoken language; its owner can pick another and redo the transcript',
            (await germanPage.textContent('#meta')).endsWith('· German') && firstChoice === 'Detect automatically (German)' && (await germanPage.inputValue('#language')) === '' &&
              (await germanPage.locator('#language option').count()) === 100,
            `${await germanPage.textContent('#meta')} | ${firstChoice}`,
          );
        }
        check('these pages raise no script or content policy errors and load nothing from elsewhere', problems.length === 0, problems.join(' | '));
      } finally {
        await chrome.close();
      }
    }

    // Back to the standard workspace, for what follows.
    await changeSpace({ name: '', accent: null, defaults: { visibility: 'link', comments: 'anyone', allowDownload: true, allowEmbed: true } });
    await browser.call('DELETE', '/api/workspace/logo');
  }

  // ---------------------------------------------------------------- people ---
  console.log('\nRemoving people and videos');
  const memberVideo = await memberBrowser.call('POST', '/api/videos', { title: 'Member video' });
  await memberBrowser.call('PUT', `/api/videos/${memberVideo.body.id}/chunks/0`, sampleBytes.subarray(0, 200_000), true);
  const members = (await browser.call('GET', '/api/members')).body.members;
  const member = members.find((entry) => entry.name === 'Member');
  const views = { before: (await insightsOf()).views, viewers: (await insightsOf()).viewers };
  await sharePatch({ visibility: 'members' });
  const handedToMember = (await memberBrowser.call('GET', shareWatch)).body.sources.mp4;
  const membersCanWatch = (await statusOf(handedToMember)) === 200;
  // The member also has a finished video, in a folder and listed for the team behind a password, and was handed a listed video of the owner's.
  const memberClip = await record(memberBrowser, 'Member clip', quietFile, QUIET_SECONDS);
  const memberFolder = (await newFolder('Member things', memberBrowser)).body.folder.id;
  await patchVideo(memberClip, { folderId: memberFolder, team: true, visibility: 'password', password: 'member secret' }, memberBrowser);
  await patchVideo(opening, { team: true, visibility: 'password', password: 'open sesame' });
  const listedForMember = (await watchOf(memberBrowser, opening)).sources.mp4;
  const memberCouldWatch = (await statusOf(listedForMember)) === 200 && (await reachOf(teammate, memberClip)) === WATCHES;
  check('a member cannot remove people', (await memberBrowser.call('DELETE', `/api/members/${member.id}`)).status === 403);
  check('the owner can remove a member', (await browser.call('DELETE', `/api/members/${member.id}`)).status === 200);
  check('a removed member is signed out', (await memberBrowser.call('GET', '/api/me')).status === 401);
  check(
    'what a removed member was handed for members-only videos stops working; people who stay get fresh addresses',
    membersCanWatch && (await statusOf(handedToMember)) === 403 && (await memberBrowser.call('GET', shareWatch)).status === 401 &&
      (await statusOf((await teammate.call('GET', shareWatch)).body.sources.mp4)) === 200,
  );
  const kept = (await feedOf(client())).comments.find((comment) => comment.id === keeper.id);
  check("a removed member's comments stay under their name", kept?.author === 'Member' && kept.guest === false && (await feedOf(browser)).comments.find((comment) => comment.id === keeper.id).canDelete === true);
  stats = await insightsOf();
  check("a removed member's views stay in the numbers, no longer named", stats.views === views.before && stats.viewers === views.viewers && stats.people.every((person) => person.name !== 'Member'), JSON.stringify(stats.people));
  const inherited = (await libraryOf(browser)).find((video) => video.id === memberClip);
  check(
    "a removed member's team-listed video moves to the owner and stays listed; their folder goes, the video stays, in no folder",
    memberCouldWatch && inherited?.mine === true && inherited.team === true && inherited.folderId === null && inherited.visibility === 'password' &&
      (await teamOf(teammate)).some((video) => video.id === memberClip && video.owner === 'Owner') && (await reachOf(teammate, memberClip)) === WATCHES &&
      sql(DATA, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', memberFolder)[0].n === 0 && (await foldersOf()).folders.every((folder) => folder.name !== 'Member things'),
    JSON.stringify(inherited),
  );
  check(
    'what a removed member was handed for a team-listed video with a password stops working; people who stay get fresh addresses',
    (await statusOf(listedForMember)) === 403 && (await memberBrowser.call('GET', `/api/watch/${opening}`)).status === 401 && (await reachOf(teammate, opening)) === WATCHES,
  );
  check('the owner account cannot be removed', (await browser.call('DELETE', `/api/members/${members.find((entry) => entry.role === 'owner').id}`)).status === 400);

  const left = () => sql(DATA, `SELECT (SELECT COUNT(*) FROM comments WHERE video_id = :id) + (SELECT COUNT(*) FROM reactions WHERE video_id = :id) +
    (SELECT COUNT(*) FROM views WHERE video_id = :id) + (SELECT COUNT(*) FROM activity WHERE video_id = :id) AS n`, { id })[0].n;
  const leftBefore = left();
  check('deleting a video is accepted', (await extension.call('DELETE', `/api/videos/${id}`)).status === 200);
  check('its comments, reactions, views and activity go with it', leftBefore > 20 && left() === 0 && !(await browser.call('GET', '/api/activity')).body.items.some((item) => item.videoId === id), `${leftBefore} rows before`);
  check('its link stops working', (await fetch(`${base}/v/${id}`)).status === 404 && (await fetch(base + view.sources.mp4)).status === 404);
  check('its files are removed', !fs.existsSync(path.join(OUT, 'data/videos', id)));
  const wholeLeft = await watchOf(browser, whole);
  check(
    'a video combined from it is not touched: it still plays in full',
    wholeLeft.status === 'ready' && Math.abs(wholeLeft.durationMs / 1000 - wholeSeconds) < 0.6 && (await statusOf(wholeLeft.sources.mp4)) === 200 && (await statusOf(wholeLeft.poster)) === 200,
  );

  await browser.call('POST', '/api/auth/logout');
  check('signing out ends the session', (await browser.call('GET', '/api/me')).status === 401);

  // --------------------------------------------------------------- upgrade ---
  console.log('\nUpgrading a data folder made by version 0.2.0');
  const oldData = path.join(OUT, 'upgrade');
  fs.cpSync(path.join(ROOT, 'test/assets/data-0.2.0'), oldData, { recursive: true });
  const columns = () => sql(oldData, 'PRAGMA table_info(videos)').map((column) => column.name);
  check(
    'the kept folder really is from 0.2.0',
    sql(oldData, 'PRAGMA user_version')[0].user_version === 0 && !columns().includes('comments') && sql(oldData, 'SELECT COUNT(*) AS n FROM videos')[0].n === 2,
  );
  const oldBase = `http://127.0.0.1:${port + 1}`;
  let upgraded = await startServer(port + 1, oldData, { TAPECAST_AI: '0' });
  try {
    const olga = client({ at: oldBase });
    const milan = client({ at: oldBase });
    check(
      'its accounts still sign in',
      (await olga.call('POST', '/api/auth/login', { name: 'Olga', password: 'owner password' })).body.user?.role === 'owner' &&
        (await milan.call('POST', '/api/auth/login', { name: 'Milan', password: 'member password' })).body.user?.role === 'member',
    );
    const shelf = (await olga.call('GET', '/api/videos')).body.videos;
    check(
      'its videos are still in their libraries, with titles, summaries and lengths',
      shelf.length === 1 && shelf[0].title === 'Quarterly numbers walkthrough' && shelf[0].summary.startsWith('A short look') && shelf[0].durationMs > 11000 &&
        (await milan.call('GET', '/api/videos')).body.videos[0]?.title === 'How to file an expense',
      JSON.stringify(shelf),
    );
    const old = (await client({ at: oldBase }).call('GET', `/api/watch/${shelf[0].id}`)).body;
    const media = await Promise.all([old.sources.webm, old.poster].map(async (url) => (await fetch(oldBase + url)).arrayBuffer()));
    check('an old video still plays and is open to comments by default', old.status === 'ready' && old.comments === 'anyone' && old.canComment === true && media[0].byteLength > 50000 && media[1].byteLength > 1000);
    const visitor = client({ at: oldBase });
    const said = await visitor.call('POST', `/api/watch/${old.id}/comments`, { text: 'Still works', name: 'Visitor', at: 3 });
    const played = await visitor.call('POST', `/api/watch/${old.id}/heartbeat`, { view: old.viewToken, ranges: [[0, 8]] });
    check(
      'comments, views and activity work on it',
      said.status === 201 && played.status === 200 && (await olga.call('GET', `/api/videos/${old.id}/insights`)).body.views === 1 && (await olga.call('GET', '/api/activity')).body.unread === 2,
    );
    check('the database records that it was upgraded', sql(oldData, 'PRAGMA user_version')[0].user_version >= 1 && columns().includes('comments'));
    const oldMine = (await olga.call('GET', `/api/watch/${old.id}`)).body;
    check(
      'an old video is open to anyone with the link, can be downloaded and embedded, and keeps the plain addresses it had',
      sql(oldData, 'PRAGMA user_version')[0].user_version >= 2 && ['visibility', 'pass', 'access_rev', 'allow_download', 'allow_embed', 'cta_url', 'thumb_custom'].every((name) => columns().includes(name)) &&
        JSON.stringify(oldMine.sharing) === JSON.stringify({ visibility: 'link', hasPassword: false, allowDownload: true, allowEmbed: true, customThumbnail: false }) &&
        old.sources.webm === `/media/${old.id}/source.webm?v=${old.version}` && old.poster === `/media/${old.id}/thumb.jpg?v=${old.version}` && old.mediaExpiresIn === null && old.cta === null &&
        (await fetch(`${oldBase}${old.download}`)).status === 200,
      JSON.stringify(oldMine.sharing),
    );
    const protect = await olga.call('PATCH', `/api/videos/${old.id}`, { visibility: 'password', password: 'kept safe', cta: { label: 'Read more', url: 'https://example.com/more' } });
    const oldGrant = (await visitor.call('POST', `/api/watch/${old.id}/unlock`, { password: 'kept safe' })).body?.grant;
    check(
      'sharing can be changed on it: a password shuts out visitors until they give it',
      protect.status === 200 && (await visitor.call('GET', `/api/watch/${old.id}`)).body.access === 'password' && (await fetch(oldBase + old.sources.webm)).status === 403 &&
        (await client({ at: oldBase, grant: oldGrant }).call('GET', `/api/watch/${old.id}`)).body.cta?.label === 'Read more',
    );
    await stopServer(upgraded);
    upgraded = await startServer(port + 1, oldData, { TAPECAST_AI: '0' });
    const after = (await olga.call('GET', '/api/videos')).body.videos;
    check('starting again keeps everything', after.length === 1 && after[0].views === 1 && after[0].comments === 1 && sql(oldData, 'SELECT COUNT(*) AS n FROM videos')[0].n === 2);
    check(
      'and the password still holds, with the grant given before the restart',
      (await client({ at: oldBase }).call('GET', `/api/watch/${old.id}`)).status === 401 && (await client({ at: oldBase, grant: oldGrant }).call('GET', `/api/watch/${old.id}`)).status === 200,
    );

    // ---- documents and corrections, on the old folder
    const oldDocs = await olga.call('GET', `/api/watch/${old.id}/documents`);
    check(
      'the upgrade adds documents and transcript corrections without touching what was there',
      sql(oldData, 'PRAGMA user_version')[0].user_version >= 4 && columns().includes('text_rev') && sql(oldData, 'SELECT COUNT(*) AS n FROM videos WHERE text_rev != 0')[0].n === 0 &&
        sql(oldData, 'SELECT COUNT(*) AS n FROM documents')[0].n === 0 && oldDocs.status === 200 && oldDocs.body.documents.length === 0 && oldDocs.body.blocked === 'off' &&
        old.captions === null && old.documents.length === 0 &&
        (await olga.call('POST', `/api/videos/${old.id}/documents`, { kind: 'notes' })).status === 409,
      JSON.stringify(oldDocs.body),
    );

    // ---- uploads, the spoken language and sign-in pacing, on the old folder
    const oldWatch = await olga.call('GET', `/api/watch/${old.id}`);
    check(
      'the upgrade adds uploads, the spoken language and the tables that spare known browsers any slowing down, without touching what was there',
      sql(oldData, 'PRAGMA user_version')[0].user_version >= 5 && ['upload_name', 'upload_size', 'language', 'language_source'].every((name) => columns().includes(name)) &&
        sql(oldData, "SELECT COUNT(*) AS n FROM videos WHERE upload_name != '' OR upload_size != 0 OR language != '' OR language_source != '' OR source_kind != 'webm'")[0].n === 0 &&
        sql(oldData, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('devices', 'unlocks')")[0].n === 2 &&
        oldWatch.body.uploaded === false && oldWatch.body.language === null && oldWatch.body.sources.webm !== null,
      JSON.stringify({ uploaded: oldWatch.body.uploaded, language: oldWatch.body.language }),
    );

    // ---- the library, on the old folder
    const upgradedShelf = (await olga.call('GET', '/api/videos')).body.videos[0];
    check(
      'the upgrade adds folders and the team library without touching what was there: nothing is listed or filed, and nobody lists new videos',
      sql(oldData, 'PRAGMA user_version')[0].user_version >= 3 && ['team', 'folder_id', 'source_kind'].every((name) => columns().includes(name)) &&
        sql(oldData, "SELECT COUNT(*) AS n FROM videos WHERE team != 0 OR folder_id IS NOT NULL OR source_kind != 'webm'")[0].n === 0 &&
        sql(oldData, 'SELECT COUNT(*) AS n FROM users WHERE team_default != 0')[0].n === 0 && (await olga.call('GET', '/api/folders')).body.folders.length === 0 &&
        (await milan.call('GET', '/api/videos?scope=team')).body.videos.length === 0 && upgradedShelf.team === false && upgradedShelf.folderId === null && upgradedShelf.mine === true,
      JSON.stringify(upgradedShelf),
    );
    const keptFolder = (await olga.call('POST', '/api/folders', { name: 'Kept' })).body.folder;
    const filed = await olga.call('PATCH', `/api/videos/${old.id}`, { team: true, folderId: keptFolder.id });
    check(
      'an old video can be put in a folder and listed for the team, who then watch it without its password',
      filed.status === 200 && (await olga.call('GET', `/api/videos?folder=${keptFolder.id}`)).body.videos[0]?.id === old.id &&
        (await milan.call('GET', '/api/videos?scope=team')).body.videos[0]?.owner === 'Olga' && (await milan.call('GET', `/api/watch/${old.id}`)).body.access === 'ok' &&
        (await client({ at: oldBase }).call('GET', `/api/watch/${old.id}`)).status === 401,
    );
    // The old recording never got an MP4, and can still be a clip. The server is stopped in the middle of the joining.
    const fresh = await record(olga, 'Long take', longFile, LONG_SECONDS);
    const pending = await olga.call('POST', '/api/videos/combine', { ids: [fresh, old.id], title: 'New and old' });
    const underWay = await until(async () => (await olga.call('GET', `/api/watch/${pending.body.id}`)).body.steps.combine.fraction > 0, 60000);
    await stopServer(upgraded);
    const cutShort = sql(oldData, 'SELECT status, steps FROM videos WHERE id = ?', pending.body.id)[0];
    upgraded = await startServer(port + 1, oldData, { TAPECAST_AI: '0' });
    const resumed = await settle(olga, pending.body.id);
    const resumedFiles = fs.readdirSync(path.join(oldData, 'videos', pending.body.id)).sort().join(' ');
    check(
      'a joining cut short by stopping the server is not taken for a failure: the next start does it again, to the end',
      pending.status === 202 && underWay && cutShort.status === 'processing' && JSON.parse(cutShort.steps).combine.state === 'running' && resumed.steps.combine.state === 'done' &&
        Math.abs(resumed.durationMs - old.durationMs - LONG_SECONDS * 1000) < 800 && resumed.width === 320 && resumed.height === 240 && resumedFiles === 'source.mp4 thumb.jpg' &&
        (await fetch(oldBase + resumed.sources.mp4)).status === 200,
      `${JSON.stringify(cutShort)}, ${resumed.durationMs} ms, ${resumedFiles}`,
    );

    // Killed outright in the middle of an edit: the ffmpeg it started must not go on writing beside the one the next start runs.
    const editing = await olga.call('POST', `/api/videos/${fresh}/edit`, { trimStart: 10, sections: [[50, 60]] });
    const rendering = await until(async () => (await olga.call('GET', `/api/watch/${fresh}`)).body.steps.edit?.fraction > 0, 60000);
    const left = ffmpegRuns().filter(([, parent]) => parent === upgraded.pid).map(([pid]) => pid);
    const killed = new Promise((resolve) => upgraded.on('exit', resolve));
    upgraded.kill('SIGKILL');
    await killed;
    upgraded = await startServer(port + 1, oldData, { TAPECAST_AI: '0' });
    // A process that was killed can linger for a moment until it is reaped.
    await until(() => !ffmpegRuns().some(([pid]) => left.includes(pid)), 3000);
    const survivors = ffmpegRuns().filter(([pid]) => left.includes(pid));
    const reEdited = await settle(olga, fresh);
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-i', path.join(oldData, 'videos', fresh, 'edit.mp4'), '-f', 'null', '-']);
    const editFiles = fs.readdirSync(path.join(oldData, 'videos', fresh)).filter((name) => name.includes('.tmp'));
    check(
      'an edit cut short by the server being killed is done again from the start: what the killed server ran is stopped, and the result plays without errors',
      editing.status === 202 && rendering && left.length > 0 && survivors.length === 0 && reEdited.steps.edit.state === 'done' &&
        Math.abs(reEdited.durationMs - (LONG_SECONDS - 20) * 1000) < 800 && decoded.status === 0 && String(decoded.stderr).trim() === '' && editFiles.length === 0,
      `${left} left, ${survivors.length} still running, ${reEdited.durationMs} ms, ${String(decoded.stderr).split('\n').length} error lines, ${editFiles}`,
    );
  } finally {
    await stopServer(upgraded);
  }
} catch (error) {
  check(`test run aborted: ${error.message.split('\n')[0]}`, false);
  console.error(error);
} finally {
  server.kill();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
