// Documents written from a video by the local language model: a step-by-step
// guide, a bug report, notes, and a short message to send with the link.
//
// There is at most one document of each kind per video; asking again replaces
// it. The writing is a job in the processing queue (jobs.mjs), so it waits its
// turn behind other work. The owner can edit the text, and decides per
// document whether viewers may read it. When the video is cut or its
// transcript changes afterwards, the document is marked as possibly out of date.
//
//   GET    /api/watch/:id/documents          what this viewer may read (the owner: everything, and whether writing is possible)
//   POST   /api/videos/:id/documents {kind}  write it, or write it again
//   PATCH  /api/videos/:id/documents/:kind   { markdown } and/or { shown }
//   DELETE /api/videos/:id/documents/:kind

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { LLM_MODEL, MODELS_DIR } from './config.mjs';
import { all, get, getVideo, run } from './db.mjs';
import { KINDS, tidy, toMarkdown } from './document-text.mjs';
import { buildCues } from './edits.mjs';
import { effectiveWords } from './files.mjs';
import { HttpError, readJson } from './http.mjs';
import * as jobs from './jobs.mjs';
import { limit } from './limits.mjs';
import { languageName } from '../web/languages.js';

const MAX_MARKDOWN = 50_000;
const BODY_LIMIT = 256 * 1024;
const MIN_WORDS = 8; // the same floor as for a summary
const OPEN = ['waiting', 'running'];
const TOO_LITTLE = 'This video says too little to write that from.';
// What to say when the model's answer, once checked, holds no document of that kind.
const CAME_UP_EMPTY = { bug: 'No problem is shown or described in this video, so there is no bug report to write.' };

const find = (videoId, kind) => get('SELECT * FROM documents WHERE video_id = ? AND kind = ?', videoId, kind);
const isOpen = (step) => OPEN.includes(step?.state);

function requireKind(kind) {
  if (!KINDS.includes(kind)) throw new HttpError(400, 'A document can be a guide, a bug report, notes or a message.');
  return kind;
}

// ------------------------------------------------------------------- read ---

/** A document as its owner sees it. */
const ownerView = (row) => ({
  kind: row.kind,
  state: row.state,
  note: row.note,
  fraction: row.fraction,
  markdown: row.markdown,
  shown: !!row.shown,
  stale: !!row.stale,
  writtenAt: row.written_at,
  updatedAt: row.updated_at,
});

/** A document as a viewer sees it: the text, and whether the video changed after it was written. */
const viewerView = (row) => ({ kind: row.kind, markdown: row.markdown, stale: !!row.stale, updatedAt: row.updated_at });

/** True when the language model's file is already on this computer; otherwise the first document waits for its download. */
async function modelIsHere() {
  if (/\.gguf$/i.test(LLM_MODEL) && !/^(hf|https?):/i.test(LLM_MODEL)) return fs.access(LLM_MODEL).then(() => true, () => false);
  const names = await fs.readdir(path.join(MODELS_DIR, 'language')).catch(() => []);
  return names.some((name) => /\.gguf$/i.test(name));
}

/** Why a document cannot be written for this video right now: '' when it can, else 'off', 'busy' or 'silent'. */
async function obstacle(video) {
  if (!jobs.capabilities.language) return 'off';
  if (video.status !== 'ready' || isOpen(video.steps.transcript)) return 'busy';
  const words = await effectiveWords(video);
  return words.length < MIN_WORDS ? 'silent' : '';
}

/**
 * GET /api/watch/:id/documents. The caller has already been checked for access.
 * Viewers get the documents the owner opened to them; the owner gets every
 * document with its state, and what stands in the way of writing one.
 */
export async function readRoute(video, user) {
  const rows = all('SELECT * FROM documents WHERE video_id = ? ORDER BY id', video.id);
  if (user?.id !== video.owner_id) return { body: { documents: rows.filter((row) => row.shown && row.markdown).map(viewerView) } };
  return { body: { documents: rows.map(ownerView), kinds: KINDS, blocked: await obstacle(video), modelReady: await modelIsHere() } };
}

/** The kinds of document a viewer of this video can read; for the watch answer, so the page knows whether to offer them. */
export function shownKinds(video, isOwner) {
  const rows = all('SELECT kind, shown, markdown FROM documents WHERE video_id = ? ORDER BY id', video.id);
  return rows.filter((row) => isOwner || (row.shown && row.markdown)).map((row) => row.kind);
}

// ------------------------------------------------------------------ write ---

const REFUSALS = {
  off: 'AI features are turned off or not installed on this server.',
  busy: 'This video is still being worked on. Try again when its transcript is ready.',
  silent: TOO_LITTLE,
};

/** POST: queues the writing. What is there stays readable until the new text replaces it. */
async function request(video, user, body, link) {
  const kind = requireKind(body.kind);
  // Every request counts, also one that is refused below: writing is the heaviest work this server does.
  limit(`documents:${user.id}`, 20, 10 * 60 * 1000, 'That is a lot of writing at once. Wait a few minutes and try again.');
  const blocked = await obstacle(video);
  if (blocked) throw new HttpError(409, REFUSALS[blocked]);
  if (isOpen(find(video.id, kind))) throw new HttpError(409, 'That document is already being written.');
  const now = Date.now();
  run(
    `INSERT INTO documents (video_id, kind, state, note, request, updated_at) VALUES (?, ?, 'waiting', '', ?, ?)
     ON CONFLICT (video_id, kind) DO UPDATE SET state = 'waiting', note = '', fraction = NULL, request = excluded.request`,
    video.id, kind, JSON.stringify({ link }), now,
  );
  jobs.enqueue(video.id, 'document', kind);
  return { body: { document: ownerView(find(video.id, kind)) }, status: 202 };
}

function cleanMarkdown(value) {
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim() : '';
  if (!text) throw new HttpError(400, 'A document cannot be empty. Delete it instead.');
  if (text.length > MAX_MARKDOWN) throw new HttpError(400, `Documents can be at most ${MAX_MARKDOWN.toLocaleString('en')} characters.`);
  return `${text}\n`;
}

/** PATCH: the owner's own wording, and the switch that shows the document to viewers. */
function change(video, kind, body) {
  const row = find(video.id, requireKind(kind));
  if (!row) throw new HttpError(404, 'That document does not exist.');
  if (body.shown !== undefined && typeof body.shown !== 'boolean') throw new HttpError(400, 'A switch is either on or off.');
  if (body.markdown !== undefined) {
    if (isOpen(row)) throw new HttpError(409, 'This document is being written. Edit it when that has finished.');
    // Text the owner has gone over is theirs: it is no longer marked as possibly out of date.
    run('UPDATE documents SET markdown = ?, stale = 0, updated_at = ? WHERE id = ?', cleanMarkdown(body.markdown), Date.now(), row.id);
  }
  if (body.shown !== undefined) {
    if (body.shown && !row.markdown) throw new HttpError(409, 'There is nothing to show yet.');
    run('UPDATE documents SET shown = ? WHERE id = ?', Number(body.shown), row.id);
  }
  return { body: { document: ownerView(find(video.id, kind)) } };
}

/**
 * /api/videos/:id/documents..., for the video's owner. `rest` is what follows
 * "documents" in the address, `link` the video's share link.
 * Returns { body, status } for the caller to send.
 */
export async function ownerRoute(req, video, user, rest, link) {
  const route = `${req.method} ${rest.length === 1 ? ':kind' : rest.join('/')}`;
  if (route === 'POST ') return request(video, user, await readJson(req, BODY_LIMIT), link);
  if (route === 'PATCH :kind') return change(video, rest[0], await readJson(req, BODY_LIMIT));
  if (route === 'DELETE :kind') {
    run('DELETE FROM documents WHERE video_id = ? AND kind = ?', video.id, requireKind(rest[0]));
    return { body: { ok: true } };
  }
  throw new HttpError(404, 'Not found');
}

// -------------------------------------------------------------------- job ---

/** Writes one document. The row keeps the request until this has run, so a restart picks it up again. */
async function write(videoId, kind) {
  const row = find(videoId, kind);
  const video = getVideo(videoId);
  if (!row || !video || !isOpen(row)) return;
  const note = (state, text, fraction = null) => run('UPDATE documents SET state = ?, note = ?, fraction = ? WHERE id = ?', state, text, fraction, row.id);
  try {
    note('running', 'Starting');
    const { link } = JSON.parse(row.request || '{}');
    const cues = buildCues(await effectiveWords(video)).map((cue) => ({ start: cue.start, text: cue.text }));
    if (!jobs.capabilities.language) throw new Error(REFUSALS.off);
    if (!cues.length) throw new Error(TOO_LITTLE);
    const result = await jobs.runWorker(
      { task: 'document', kind, cues, duration: video.duration_ms / 1000, language: languageName(video.language), model: LLM_MODEL, modelsDir: MODELS_DIR },
      (message) => note('running', message.text, message.fraction ?? null),
    );
    const markdown = toMarkdown(kind, tidy(kind, result.data, cues), { title: video.title, link });
    if (!markdown) throw new Error(CAME_UP_EMPTY[kind] || TOO_LITTLE);
    // The video may have been cut, or its transcript corrected, while this was being written.
    const latest = getVideo(videoId);
    const stale = !latest || latest.version !== video.version || latest.text_rev !== video.text_rev;
    const now = Date.now();
    run(
      "UPDATE documents SET markdown = ?, state = 'done', note = '', fraction = NULL, request = '', stale = ?, written_at = ?, updated_at = ? WHERE id = ?",
      markdown, Number(stale), now, now, row.id,
    );
  } catch (error) {
    // Cut short by the server stopping: the row stays open, and the next start writes it.
    if (jobs.isStopping()) return;
    note('failed', error.message);
  }
}

jobs.addJob('document', write);

// A document describes the video as it was when it was written.
jobs.onContentChange((videoId) => run("UPDATE documents SET stale = 1 WHERE video_id = ? AND markdown != ''", videoId));

/** Queues again what was being written when the server last stopped. */
export function resumeUnfinished() {
  for (const row of all("SELECT video_id, kind FROM documents WHERE state IN ('waiting', 'running')")) jobs.enqueue(row.video_id, 'document', row.kind);
}
