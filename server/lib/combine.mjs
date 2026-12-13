// POST /api/videos/combine { ids, title }: a new video made by joining some of
// the caller's own videos, in the order given. This checks the request and
// creates the new video; the joining itself is a job in the queue (jobs.mjs).
// The clips are not changed.

import { promises as fs } from 'node:fs';
import { run } from './db.mjs';
import { clock } from './edits.mjs';
import { HttpError } from './http.mjs';
import * as jobs from './jobs.mjs';
import { ownVideos } from './library.mjs';
import { limit } from './limits.mjs';
import { cleanTitle } from './text.mjs';
import { randomId } from './viewers.mjs';

const MIN_CLIPS = 2;
const MAX_CLIPS = 20;
const MAX_TOTAL_MS = 4 * 60 * 60 * 1000;
const DEFAULT_TITLE = 'Combined video';

/** Refuses a clip that cannot be joined right now, in words that say which one and why. */
async function requireReady(clip) {
  if (clip.status === 'failed') throw new HttpError(409, `"${clip.title}" could not be made, so it cannot be combined.`);
  const editing = ['waiting', 'running'].includes(clip.steps.edit?.state);
  if (clip.status !== 'ready' || editing) throw new HttpError(409, `"${clip.title}" is still being worked on. Try again when it has finished.`);
  if (!(await jobs.clipFile(clip))) throw new HttpError(409, `"${clip.title}" has nothing to play, so it cannot be combined.`);
}

/**
 * Who may watch the new video, and what they may do with it: never more than
 * the most restricted clip allows, so nothing kept private, behind a password
 * or for members gets out by being joined to something else. A password stays
 * only when the clips that have one share it, and nothing is for members only;
 * otherwise the new video is private. Joining ordinary link videos gives an
 * ordinary link video, listed for the team as the person chose for new videos.
 */
function sharingOf(clips, user) {
  const has = (visibility) => clips.some((clip) => clip.visibility === visibility);
  const passwords = new Set(clips.filter((clip) => clip.visibility === 'password').map((clip) => clip.pass));
  let visibility = 'link';
  if (has('private') || (has('password') && (passwords.size > 1 || has('members')))) visibility = 'private';
  else if (has('password')) visibility = 'password';
  else if (has('members')) visibility = 'members';
  // Members can watch a clip that is for them, open to anyone, or in the team library.
  const membersMayWatch = clips.every((clip) => ['link', 'members'].includes(clip.visibility) || clip.team);
  return {
    visibility,
    pass: visibility === 'password' ? [...passwords][0] : '',
    team: visibility !== 'private' && membersMayWatch ? user.team_default : 0,
    allow_download: clips.every((clip) => clip.allow_download) ? 1 : 0,
    allow_embed: clips.every((clip) => clip.allow_embed) ? 1 : 0,
  };
}

/** Creates the new video and queues the joining. Returns its id. */
export async function request(user, body) {
  if (!jobs.capabilities.ffmpeg) throw new HttpError(409, 'Combining videos needs ffmpeg on the server.');
  const { ids } = body;
  if (!Array.isArray(ids) || ids.length < MIN_CLIPS) throw new HttpError(400, 'Pick at least two videos to combine.');
  if (ids.length > MAX_CLIPS) throw new HttpError(400, `At most ${MAX_CLIPS} videos can be combined into one.`);
  const clips = ownVideos(user, ids, MAX_CLIPS);
  for (const clip of clips) await requireReady(clip);
  const total = clips.reduce((sum, clip) => sum + clip.duration_ms, 0);
  if (total > MAX_TOTAL_MS) throw new HttpError(400, `A combined video can be at most 4 hours long. These add up to ${clock(total / 1000)}.`);
  limit(`combine:${user.id}`, 10, 10 * 60 * 1000, 'That is a lot of combining. Wait a few minutes and try again.');

  const id = randomId(16);
  // A title the person typed is kept; without one, the AI may write it from what is said.
  const title = cleanTitle(body.title);
  const sharing = sharingOf(clips, user);
  await fs.mkdir(jobs.videoDir(id), { recursive: true });
  run(
    `INSERT INTO videos (id, owner_id, title, title_source, created_at, status, source_kind, team, steps, visibility, pass, allow_download, allow_embed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, user.id, title || DEFAULT_TITLE, title ? 'user' : 'default', Date.now(), 'processing', 'mp4', sharing.team, JSON.stringify(jobs.combineSteps(ids)),
    sharing.visibility, sharing.pass, sharing.allow_download, sharing.allow_embed,
  );
  jobs.enqueue(id, 'combine');
  return id;
}
