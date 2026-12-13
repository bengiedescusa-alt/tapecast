// Who is watching. A viewer is known by a key that stays the same between
// visits: the account for people who are signed in, otherwise a hash of a random
// cookie. No network address or browser detail is ever part of it.
//
// The watch page also gets a signed "view token" that carries the key, so the
// player can report what was watched from places where cookies are not sent.

import crypto from 'node:crypto';
import { setting } from './db.mjs';
import { parseCookies } from './http.mjs';

export const VIEWER_COOKIE = 'tc_viewer';
const COOKIE_SECONDS = 365 * 24 * 60 * 60;
const COOKIE_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
const TOKEN_MS = 24 * 60 * 60 * 1000;
const MAX_TOKEN_LENGTH = 600;

export const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');

export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// ------------------------------------------------------------------- keys ---

/** Only this hash of the cookie is stored, so the database cannot be used to pose as a viewer. */
const guestKey = (cookie) => `g:${crypto.createHash('sha256').update(cookie).digest('base64url').slice(0, 32)}`;

export const memberKey = (userId) => `u:${userId}`;

function viewerCookie(req, value) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${VIEWER_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_SECONDS}${secure}`;
}

/**
 * The viewer behind a request: { key, user, setCookie }.
 * A browser that sent no cookie gets a fresh key and a cookie to keep it;
 * where cookies are refused, that key simply lasts for one page load.
 */
export function identify(req, user) {
  if (user) return { key: memberKey(user.id), user, setCookie: null };
  const cookie = parseCookies(req)[VIEWER_COOKIE];
  if (cookie && COOKIE_PATTERN.test(cookie)) return { key: guestKey(cookie), user: null, setCookie: null };
  const fresh = randomId(24);
  return { key: guestKey(fresh), user: null, setCookie: viewerCookie(req, fresh) };
}

// ----------------------------------------------------------------- tokens ---

let secret = null;
/** The server's signature on a piece of text. The secret is made once and kept in the database. */
export function sign(text) {
  secret ||= setting('view_secret', () => randomId(32));
  return crypto.createHmac('sha256', secret).update(text).digest('base64url');
}

/** A cut of a video, named briefly: times in a token only make sense on the cut they were made on. */
export function cutKey(video) {
  const cuts = video.edit?.cuts || [];
  return cuts.length ? crypto.createHash('sha256').update(JSON.stringify(cuts)).digest('base64url').slice(0, 8) : '';
}

/**
 * Signs a view token: which video, which viewer, which view record. It also
 * carries the video's access count, so a token handed out before the owner
 * changed who can watch stops being accepted.
 */
export function signView({ video, viewer, viewId }) {
  const payload = { v: video.id, i: viewId, k: viewer.key, u: viewer.user?.id || 0, c: cutKey(video), a: video.access_rev, t: Date.now() };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** Returns { viewId, key, userId, cut, access, issuedAt } for a valid, unexpired token of this video; null otherwise. */
export function readView(token, videoId) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined || !safeEqual(signature, sign(body))) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (payload.v !== videoId || !(Date.now() - payload.t <= TOKEN_MS)) return null;
  // Tokens made before videos had an access count read as count 0.
  return { viewId: payload.i, key: payload.k, userId: payload.u, cut: payload.c, access: payload.a || 0, issuedAt: payload.t };
}
