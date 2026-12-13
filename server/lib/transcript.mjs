// The owner's corrections to the wording of the transcript, one caption line
// at a time. What a correction is and how it is worked out is in fixes.mjs;
// this reads and writes the video's files.
//
//   PATCH /api/videos/:id/transcript { line, was, text }      the line should read `text`
//   PATCH /api/videos/:id/transcript { line, was, original: true }   back to the first wording
// `line` is the line's place among the caption lines the page was given and
// `was` its text there, so a page that is out of date changes nothing.
//
// The corrected wording is what captions, transcript files, search, the
// summary and documents use from then on. Timing is not touched.

import { promises as fs } from 'node:fs';
import { updateVideo } from './db.mjs';
import { groupWords, lineText, remapWords } from './edits.mjs';
import { applyFixes, firstWording, fixCount, fixLine, isFixed, withChanges } from './fixes.mjs';
import { HttpError, readJson } from './http.mjs';
import * as jobs from './jobs.mjs';

const MAX_LINE = 600;
const SMALL_BODY = 16 * 1024;
const OUT_OF_DATE = 'The transcript has changed since this page loaded. Reload the page and try again.';

function cleanLine(value) {
  const text = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!text) throw new HttpError(400, 'Write what this line should say. To take a moment out of the video, cut that section out instead.');
  if (text.length > MAX_LINE) throw new HttpError(400, `A caption line can be at most ${MAX_LINE} characters.`);
  return text;
}

/** Caption lines for the owner: a corrected line is marked and carries its first wording. */
export function ownerCues(words) {
  return groupWords(words).map((line) => ({
    start: line[0].start,
    end: line.reduce((end, word) => Math.max(end, word.end), line[0].end),
    text: lineText(line),
    ...(isFixed(line) ? { fixed: true, original: firstWording(line) } : {}),
  }));
}

/** PATCH /api/videos/:id/transcript, for the video's owner. Returns { body } for the caller to send. */
export async function fixRoute(req, video) {
  const body = await readJson(req, SMALL_BODY);
  const typed = body.original === true ? '' : cleanLine(body.text);
  if (['waiting', 'running'].includes(video.steps.transcript?.state)) throw new HttpError(409, 'The transcript is being made again. Try when that has finished.');
  const source = (await jobs.readTranscript(video.id))?.words || [];
  const { groups } = await jobs.readFixes(video.id);
  const lines = groupWords(remapWords(applyFixes(source, groups), video.edit?.cuts || []));
  const line = Number.isInteger(body.line) ? lines[body.line] : null;
  if (!line || lineText(line) !== body.was) throw new HttpError(409, OUT_OF_DATE);

  const changes = body.original === true
    ? line.filter((word) => word.was !== undefined).map((word) => ({ index: word.index, text: word.was }))
    : fixLine(line, typed);
  const next = withChanges(groups, changes, source);
  if (changes.length) {
    const file = jobs.files(video.id).fixes;
    if (next.length) await fs.writeFile(file, JSON.stringify({ groups: next }));
    else await fs.rm(file, { force: true });
    const text = applyFixes(source, next).map((word) => word.text).join('').trim();
    updateVideo(video.id, { transcript_text: text, text_rev: video.text_rev + 1 });
    jobs.contentChanged(video.id);
  }
  return { body: { ok: true, changed: changes.length > 0, corrected: fixCount(next) } };
}
