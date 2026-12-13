// Who can watch a video.
//
// - 'link'      anyone who has the link (the default)
// - 'members'   people signed in to this server
// - 'password'  anyone who has the link and the password
// - 'private'   only the person who recorded it
// The person who recorded it can always watch. So can everyone signed in, for
// a video shown in the team library, whatever else is set; a private video is
// never in the team library.
//
// Two things are signed for viewers of a video that is not 'link':
// - a media token, put in the addresses of the video files, because players
//   cannot send headers and embedded pages get no cookies;
// - a grant, handed out for the right password and sent back in a header.
// Both carry the video's access count, which goes up whenever the owner changes
// who can watch or the password, so that change cuts off everything given out before.

import * as auth from './auth.mjs';
import { get, run } from './db.mjs';
import { HttpError } from './http.mjs';
import { pace } from './limits.mjs';
import { safeEqual, sign } from './viewers.mjs';

const VISIBILITIES = ['link', 'members', 'password', 'private'];
const GRANT_HEADER = 'x-tapecast-grant';
const HOUR = 60 * 60 * 1000;
const MEDIA_MS = 6 * HOUR;
const GRANT_MS = 12 * HOUR;
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 200;
const WRONG = 'That password is not right.';
const SLOW_DOWN = 'Too many tries for this video just now. Wait a few seconds and try again.';

// ----------------------------------------------------------------- tokens ---

/** "<expiry>.<signature>" over the kind of token, the video, its access count and the expiry. */
function seal(kind, video, expires) {
  const stamp = expires.toString(36);
  return `${stamp}.${sign(`${kind}|${video.id}|${video.access_rev}|${stamp}`)}`;
}

function sealed(kind, video, token) {
  if (typeof token !== 'string' || token.length > 120) return false;
  const [stamp, signature, extra] = token.split('.');
  if (!stamp || !signature || extra !== undefined || !/^[0-9a-z]{1,12}$/.test(stamp)) return false;
  return safeEqual(signature, sign(`${kind}|${video.id}|${video.access_rev}|${stamp}`)) && parseInt(stamp, 36) > Date.now();
}

/**
 * The token for a video's file addresses, good for six to seven hours. It ends
 * on a full hour so that addresses stay the same for a while and browsers can
 * reuse what they already loaded.
 */
function mediaToken(video) {
  const expires = Math.ceil(Date.now() / HOUR) * HOUR + MEDIA_MS;
  return { token: seal('m', video, expires), expiresIn: Math.floor((expires - Date.now()) / 1000) };
}

/**
 * The addresses of a video's files, for the watch API. A 'link' video has the
 * plain addresses it always had; any other gets the media token added.
 * Returns { url(name, version?), expiresIn: seconds or null }.
 */
export function mediaAddresses(video) {
  const signed = video.visibility === 'link' ? null : mediaToken(video);
  return {
    expiresIn: signed ? signed.expiresIn : null,
    url(name, version) {
      const query = [version === undefined ? '' : `v=${version}`, signed ? `k=${signed.token}` : ''].filter(Boolean).join('&');
      return `/media/${video.id}/${name}${query ? `?${query}` : ''}`;
    },
  };
}

const grantFor = (video) => seal('g', video, Date.now() + GRANT_MS);

// ----------------------------------------------------------------- access ---

/** 'ok', or what stands in the way: 'signin', 'password' or 'denied'. */
function accessOf(video, user, grant) {
  if (video.visibility === 'link' || (user && user.id === video.owner_id)) return 'ok';
  if (video.team && user) return 'ok';
  if (video.visibility === 'members') return user ? 'ok' : 'signin';
  if (video.visibility === 'password') return sealed('g', video, grant) ? 'ok' : 'password';
  return 'denied';
}

const REFUSALS = {
  signin: [401, 'Sign in to watch this video.'],
  password: [401, 'This video needs a password.'],
  denied: [403, 'This video is private.'],
};

/** The refusal to send for anything but 'ok'. The answer names what is needed, and nothing about the video. */
export function refusal(access, user) {
  const [status, message] = REFUSALS[access];
  return new HttpError(status, message, { access, me: user ? { name: user.name } : null });
}

/** For API routes under a video: returns the signed-in user (or null), or refuses. */
export function requireAccess(video, req) {
  const user = auth.authenticate(req);
  const access = accessOf(video, user, req.headers[GRANT_HEADER]);
  if (access !== 'ok') throw refusal(access, user);
  return user;
}

/**
 * For the files of a video. A 'link' video is open as it always was. Otherwise
 * the address must carry a media token, or the request a session that may watch.
 * Returns the signed-in user when the session was needed to tell, else null.
 */
export function requireMedia(video, req, url) {
  if (video.visibility === 'link' || sealed('m', video, url.searchParams.get('k'))) return null;
  const user = auth.authenticate(req);
  if (accessOf(video, user, req.headers[GRANT_HEADER]) !== 'ok') throw new HttpError(403, 'Not allowed');
  return user;
}

/** True when this request comes from the person who recorded the video. */
export const isOwner = (video, req) => auth.authenticate(req)?.id === video.owner_id;

// --------------------------------------------------------------- password ---

/** Whether this viewer typed the video's current password before: such a viewer is not slowed down. */
const openedBefore = (video, viewer) =>
  !!get('SELECT 1 FROM unlocks WHERE video_id = ? AND viewer_key = ? AND access_rev = ?', video.id, viewer.key, video.access_rev);

// The viewers whose unpaced try is being checked now: one at a time each; another sent alongside is paced like anyone's.
const checking = new Set();

/**
 * POST /api/watch/:id/unlock { password }: a grant for the right password.
 * Every other case gets the same answer, after the same amount of work.
 * Tries are paced per video (limits.mjs), however many browsers they come
 * from, so guessing stays slow while nobody is ever locked out for long. A
 * viewer who opened the video with its current password before is not paced,
 * one try at a time, but waits in the same line for the password check as
 * everyone else. Returns { status, body } for the caller to send.
 */
export async function unlock(video, viewer, body) {
  const known = `${video.id}|${viewer.key}`;
  const trusted = !checking.has(known) && openedBefore(video, viewer);
  if (trusted) checking.add(known);
  try {
    const forgive = trusted ? null : await pace(`unlock:${video.id}`, SLOW_DOWN);
    const typed = typeof body.password === 'string' ? body.password.slice(0, MAX_PASSWORD) : '';
    const locked = video.visibility === 'password' && !!video.pass;
    const right = await auth.verifyPassword(typed, locked ? video.pass : auth.NO_PASSWORD).catch((error) => {
      forgive?.(); // turned away for being busy: no password was tried
      throw error;
    });
    if (!locked || !right) return { status: 403, body: { error: WRONG } };
    forgive?.();
    run(
      'INSERT INTO unlocks (video_id, viewer_key, access_rev, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (video_id, viewer_key) DO UPDATE SET access_rev = excluded.access_rev, created_at = excluded.created_at',
      video.id, viewer.key, video.access_rev, Date.now(),
    );
    return { status: 200, body: { grant: grantFor(video), expiresIn: Math.floor(GRANT_MS / 1000) } };
  } finally {
    if (trusted) checking.delete(known);
  }
}

// ---------------------------------------------------------------- changes ---

function cleanPassword(value) {
  if (typeof value !== 'string' || value.length < MIN_PASSWORD) throw new HttpError(400, `Video passwords need at least ${MIN_PASSWORD} characters.`);
  if (value.length > MAX_PASSWORD) throw new HttpError(400, 'That password is too long.');
  return value;
}

/**
 * Whether the video is shown in the team library after this change. Making a
 * video private takes it out; asking for both at once is refused.
 */
function teamAfter(video, body, visibility) {
  if (body.team !== undefined && typeof body.team !== 'boolean') throw new HttpError(400, 'A switch is either on or off.');
  if (visibility !== 'private') return body.team ?? !!video.team;
  if (body.team) throw new HttpError(400, 'A video that only you can watch cannot be in the team library. Change who can watch first.');
  return false;
}

/**
 * The columns to change for a new visibility, password and/or team library
 * switch, from the body of PATCH /api/videos/:id. A change that can shut
 * someone out raises the access count.
 */
export async function changes(video, body) {
  const patch = {};
  if (body.visibility !== undefined) {
    if (!VISIBILITIES.includes(body.visibility)) throw new HttpError(400, 'A video can be open to anyone with the link, to members, to people with a password, or private.');
    if (body.visibility !== video.visibility) patch.visibility = body.visibility;
  }
  if (body.password !== undefined) patch.pass = await auth.hashPassword(cleanPassword(body.password));
  if (patch.visibility === 'password' && !patch.pass && !video.pass) throw new HttpError(400, 'Choose a password for this video first.');
  const team = teamAfter(video, body, patch.visibility || video.visibility);
  if (team !== !!video.team) patch.team = team;
  if (patch.visibility || patch.pass || patch.team === false) patch.access_rev = video.access_rev + 1;
  return patch;
}

/** When a member is removed, what they were handed for videos that members can watch must stop working too. */
export function forgetMember() {
  run("UPDATE videos SET access_rev = access_rev + 1 WHERE visibility = 'members' OR (team = 1 AND visibility != 'link')");
}
