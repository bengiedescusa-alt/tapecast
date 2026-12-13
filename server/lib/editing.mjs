// The owner's edits to a video. Four things can be chosen together: trimming
// the start and end, shortening long pauses, removing filler words, and
// cutting out any number of sections by hand. All of them become one list of
// ranges to remove (edits.mjs), which a job in the queue renders (jobs.mjs).
// The full recording is kept, so an edit can always be undone.
//
//   POST   /api/videos/:id/edit            apply; ?preview=1 only says what it would remove
//   DELETE /api/videos/:id/edit            back to the full recording
//
// Times are seconds on the full recording: the editor is only offered while
// the video is not edited.

import { WHISPER_LANGUAGE } from './config.mjs';
import { setStep } from './db.mjs';
import { cutLength } from './edits.mjs';
import { HttpError, readJson } from './http.mjs';
import * as jobs from './jobs.mjs';

const MAX_SECTIONS = 100;
const MIN_SECTION_S = 0.1;
const END_SLACK_S = 0.5; // a player's "now" at the very end can lie a little past the length on record

const round = (value) => Math.round(value * 1000) / 1000;
const tenths = (value) => Math.round(value * 10) / 10;

/** The sections to cut out, checked: [[from, to], ...] inside the video, each with a start and a later end. */
function readSections(value, duration) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'The sections to cut out must be a list.');
  if (value.length > MAX_SECTIONS) throw new HttpError(400, `At most ${MAX_SECTIONS} sections can be cut out of one video.`);
  return value.map((section) => {
    const [from, to] = Array.isArray(section) && section.length === 2 ? section : [];
    const real = typeof from === 'number' && typeof to === 'number' && Number.isFinite(from) && Number.isFinite(to);
    if (!real || from < 0 || to > duration + END_SLACK_S || to - from < MIN_SECTION_S) {
      throw new HttpError(400, 'Each section to cut out needs a start and a later end, both inside the video.');
    }
    return [round(from), round(Math.min(to, duration))];
  });
}

function readRequest(body, duration) {
  const number = (value) => (Number.isFinite(Number(value)) ? Math.min(duration, Math.max(0, Number(value))) : 0);
  const request = {
    trimStart: number(body.trimStart),
    trimEnd: number(body.trimEnd),
    removeSilences: !!body.removeSilences,
    removeFillers: !!body.removeFillers,
    sections: readSections(body.sections, duration),
  };
  if (request.trimEnd && request.trimEnd <= request.trimStart) throw new HttpError(400, 'The end must come after the start.');
  return request;
}

async function apply(req, url, video) {
  const body = await readJson(req);
  if (video.status !== 'ready' || !video.source_ms) throw new HttpError(409, 'This video is not ready to edit yet.');
  if (!jobs.capabilities.ffmpeg) throw new HttpError(409, 'Editing needs ffmpeg on the server.');
  const duration = video.source_ms / 1000;
  const request = readRequest(body, duration);
  const plan = await jobs.planEdit(video, request);
  const remaining = duration - cutLength(plan.cuts);
  if (remaining < jobs.MIN_LEFT_S) throw new HttpError(400, 'These edits would leave almost nothing of the video.');
  if (url.searchParams.get('preview') === '1') {
    return { body: { cuts: plan.cuts.length, removedSeconds: tenths(cutLength(plan.cuts)), remainingSeconds: tenths(remaining) } };
  }
  if (!plan.cuts.length) {
    if (video.edit) await jobs.revertEdit(video.id);
    return { body: { ok: true, changed: !!video.edit } };
  }
  setStep(video.id, 'edit', { state: 'waiting', text: 'Waiting to apply your edits', request });
  jobs.enqueue(video.id, 'edit');
  return { body: { ok: true, changed: true }, status: 202 };
}

async function restore(video) {
  if (['waiting', 'running'].includes(video.steps.edit?.state)) throw new HttpError(409, 'An edit is being applied. Try again when it finishes.');
  await jobs.revertEdit(video.id);
  return { body: { ok: true } };
}

/** /api/videos/:id/edit, for the video's owner. Returns { body, status } for the caller to send. */
export async function route(req, url, video) {
  if (req.method === 'POST') return apply(req, url, video);
  if (req.method === 'DELETE') return restore(video);
  throw new HttpError(404, 'Not found');
}

/**
 * What the owner's editor shows: the edit in place, if any, and what could be
 * removed, with where each pause and filler word lies so the page can draw them.
 */
export async function editorView(video) {
  const plan = await jobs.planEdit(video, { removeSilences: true, removeFillers: true });
  const silenceCuts = (await jobs.planEdit(video, { removeSilences: true })).cuts;
  const fillerCuts = (await jobs.planEdit(video, { removeFillers: true })).cuts;
  const { edit } = video;
  return {
    sourceMs: video.source_ms,
    current: edit
      ? {
          trimStart: edit.trimStart || 0,
          trimEnd: edit.trimEnd || 0,
          removeSilences: !!edit.removeSilences,
          removeFillers: !!edit.removeFillers,
          sections: edit.sections || [],
        }
      : null,
    silences: { count: silenceCuts.length, seconds: Math.round(cutLength(silenceCuts)), ranges: silenceCuts },
    fillers: { count: plan.fillers.length, seconds: tenths(cutLength(fillerCuts)), ranges: fillerCuts },
    canEdit: jobs.capabilities.ffmpeg && video.source_ms > 0,
    canRegenerate: jobs.capabilities.speech && !!video.has_audio,
    // What the transcript's language follows unless the owner picks one: 'auto' (heard in each video) or a language code.
    speechLanguage: WHISPER_LANGUAGE,
  };
}
