// Accounts: passwords, sign-in sessions, extension tokens and invite links.

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { SETUP_CODE } from './config.mjs';
import { all, get, run } from './db.mjs';
import { HttpError, parseCookies } from './http.mjs';
import { limit, pace } from './limits.mjs';

const scrypt = promisify(crypto.scrypt);
const DAY = 24 * 60 * 60 * 1000;
const WEB_SESSION_MS = 30 * DAY;
const API_SESSION_MS = 365 * DAY;
const INVITE_MS = 7 * DAY;
const DEVICE_MS = 365 * DAY;
const DEVICES_PER_USER = 20;
export const COOKIE = 'tc_session';
const DEVICE_COOKIE = 'tc_device';
const DEVICE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const TOO_FAST = 'Too many sign-in attempts for this name just now. Wait a few seconds and try again.';

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const newSecret = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// -------------------------------------------------------------- passwords ---

// scrypt is slow on purpose, and runs on the small pool of threads that every
// file read uses too. However many passwords are sent at once, only two are
// worked on together, so pages and videos keep loading; a few more wait their
// turn, and the rest are refused at once, before any work is done for them.
// A sign-in from a browser that signed in to that account before waits in a
// line of its own, one per account at a time, and is not turned away: so a
// flood of guesses cannot keep the account's owner out. When both lines have
// someone waiting they take turns, so neither can keep the other waiting.
const HASHING_AT_ONCE = 2;
const HASHING_WAITING = 16;
let hashing = 0;
const lines = { normal: [], urgent: [] };
let urgentLast = false;
const urgentHeld = new Set(); // the keys with a check in the urgent line or under way

/** True when `key` already has a check in the urgent line: a second one waits like anyone else's. */
export const urgentBusy = (key) => urgentHeld.has(key);

function handOver() {
  const urgent = lines.urgent.length > 0 && (!lines.normal.length || !urgentLast);
  const next = urgent ? lines.urgent.shift() : lines.normal.shift();
  if (!next) {
    hashing -= 1;
    return;
  }
  urgentLast = urgent;
  next(); // the finishing one hands its place over
}

async function inTurn(work, urgentKey = '') {
  // At most one per account, so this line is never longer than the number of accounts.
  const urgent = !!urgentKey && !urgentHeld.has(urgentKey);
  if (urgent) urgentHeld.add(urgentKey);
  try {
    if (hashing < HASHING_AT_ONCE) hashing += 1;
    else if (urgent) await new Promise((resolve) => lines.urgent.push(resolve));
    else if (lines.normal.length >= HASHING_WAITING) throw new HttpError(429, 'Too many sign-ins at once. Try again in a moment.');
    else await new Promise((resolve) => lines.normal.push(resolve));
    try {
      return await work();
    } finally {
      handOver();
    }
  } finally {
    if (urgent) urgentHeld.delete(urgentKey);
  }
}

/** Salted scrypt. Also used for the passwords people put on videos. */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await inTurn(() => scrypt(password, salt, 64));
  return `s1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** `urgentKey` names the account of a browser known to belong to it: the check waits in the urgent line (see inTurn). */
export async function verifyPassword(password, stored, urgentKey = '') {
  const [scheme, salt, hash] = String(stored).split('$');
  if (scheme !== 's1' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await inTurn(() => scrypt(password, Buffer.from(salt, 'base64'), expected.length), urgentKey);
  return crypto.timingSafeEqual(actual, expected);
}

/** A stored value that no password matches; checking against it takes as long as a real check. */
export const NO_PASSWORD = `s1$${'A'.repeat(22)}==$${'A'.repeat(86)}==`;

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,31}$/u.test(name)) {
    throw new HttpError(400, 'Names are 2 to 32 letters, numbers, spaces, dots, dashes or underscores.');
  }
  return name;
}

function cleanPassword(value) {
  if (typeof value !== 'string' || value.length < 8) throw new HttpError(400, 'Passwords need at least 8 characters.');
  if (value.length > 200) throw new HttpError(400, 'That password is too long.');
  return value;
}

// ------------------------------------------------------------------ users ---

export const publicUser = (user) => (user ? { id: user.id, name: user.name, role: user.role } : null);
export const userCount = () => get('SELECT COUNT(*) AS n FROM users').n;
export const userById = (id) => get('SELECT * FROM users WHERE id = ?', id) || null;
export const listUsers = () => all('SELECT id, name, role, created_at FROM users ORDER BY created_at');

async function createUser(name, password, role) {
  const clean = cleanName(name);
  const pass = await hashPassword(cleanPassword(password));
  if (get('SELECT 1 FROM users WHERE name = ?', clean)) throw new HttpError(409, 'That name is already taken.');
  const { lastInsertRowid } = run(
    'INSERT INTO users (name, pass, role, created_at) VALUES (?, ?, ?, ?)',
    clean, pass, role, Date.now(),
  );
  return get('SELECT * FROM users WHERE id = ?', lastInsertRowid);
}

/** A new password; every other browser that signed in before loses the right to skip the slowing down (devices). */
export async function changePassword(user, current, next, req) {
  limit(`password:${user.id}`, 10, 15 * 60 * 1000);
  if (!(await verifyPassword(String(current || ''), user.pass))) throw new HttpError(403, 'The current password is wrong.');
  run('UPDATE users SET pass = ? WHERE id = ?', await hashPassword(cleanPassword(next)), user.id);
  run('DELETE FROM devices WHERE user_id = ? AND hash != ?', user.id, deviceHash(req));
}

export function removeUser(id) {
  const user = get('SELECT * FROM users WHERE id = ?', id);
  if (!user) throw new HttpError(404, 'Not found');
  if (user.role === 'owner') throw new HttpError(400, 'The owner account cannot be removed.');
  run('DELETE FROM users WHERE id = ?', id);
}

// ------------------------------------------------------------- first run ---

let setupCode = null;
/** The code that proves whoever creates the first account can read this server's terminal. */
export function getSetupCode() {
  if (userCount() > 0) return null;
  setupCode ||= SETUP_CODE || newSecret(9);
  return setupCode;
}

export async function setup({ code, name, password }) {
  limit('setup', 20, 15 * 60 * 1000);
  const expected = getSetupCode();
  if (!expected) throw new HttpError(409, 'This server is already set up.');
  if (!safeEqual(code || '', expected)) throw new HttpError(403, 'That setup code is wrong. Use the link printed by the server.');
  const user = await createUser(name, password, 'owner');
  setupCode = null;
  return user;
}

// ---------------------------------------------------------------- invites ---

export function createInvite(user) {
  const code = newSecret(18);
  const now = Date.now();
  run('DELETE FROM invites WHERE expires_at < ?', now);
  run('INSERT INTO invites (hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)', sha256(code), user.id, now, now + INVITE_MS);
  return { code, expiresAt: now + INVITE_MS };
}

export function inviteIsValid(code) {
  return !!get('SELECT 1 FROM invites WHERE hash = ? AND expires_at > ?', sha256(String(code || '')), Date.now());
}

export async function join({ code, name, password }) {
  limit('join', 30, 15 * 60 * 1000);
  if (!inviteIsValid(code)) throw new HttpError(403, 'This invite link has expired or was already used.');
  const user = await createUser(name, password, 'member');
  run('DELETE FROM invites WHERE hash = ?', sha256(String(code)));
  return user;
}

// --------------------------------------------------------------- sessions ---

export function createSession(user, kind) {
  const token = newSecret();
  const now = Date.now();
  run(
    'INSERT INTO sessions (hash, user_id, kind, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    sha256(token), user.id, kind, now, now, now + (kind === 'api' ? API_SESSION_MS : WEB_SESSION_MS),
  );
  return token;
}

// -------------------------------------------------------------- devices ---

/** The stored form of the device cookie a request carries; that of '' when it carries none. */
function deviceHash(req) {
  const token = parseCookies(req)[DEVICE_COOKIE];
  return sha256(DEVICE_PATTERN.test(token || '') ? token : '');
}

/** The accounts this browser signed in to before, by its device cookie: a set of user ids, empty for none. */
function knownAccounts(req) {
  // The same query runs whatever the cookie holds, so its answer cannot be timed.
  return new Set(all('SELECT user_id FROM devices WHERE hash = ?', deviceHash(req)).map((row) => row.user_id));
}

/**
 * Notes that this browser signed in to `user`, so that its sign-ins to that
 * account are not slowed down. Returns the cookie to set. Every sign-in gets a
 * new value, which takes over what the browser's old one stood for, so a
 * value someone else planted in the browser never becomes trusted. Only its
 * hash is stored.
 */
export function rememberDevice(req, user) {
  const token = newSecret();
  const now = Date.now();
  run('UPDATE devices SET hash = ? WHERE hash = ?', sha256(token), deviceHash(req));
  run(
    'INSERT INTO devices (hash, user_id, created_at, last_used) VALUES (?, ?, ?, ?) ON CONFLICT (hash, user_id) DO UPDATE SET last_used = excluded.last_used',
    sha256(token), user.id, now, now,
  );
  // Each account keeps its most recent browsers only.
  run(
    'DELETE FROM devices WHERE user_id = ? AND hash NOT IN (SELECT hash FROM devices WHERE user_id = ? ORDER BY last_used DESC LIMIT ?)',
    user.id, user.id, DEVICES_PER_USER,
  );
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${DEVICE_COOKIE}=${token}; Path=/api/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(DEVICE_MS / 1000)}${secure}`;
}

/**
 * Checks a name and password. Wrong guesses are paced per name (limits.mjs):
 * the same for a name that exists and one that does not, so neither the answer
 * nor its timing tells them apart. A browser that signed in to this account
 * before is not slowed down and waits in the urgent line, one sign-in at a
 * time, so someone guessing at a name cannot keep its owner out.
 */
export async function login({ name, password }, req) {
  const typed = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 64);
  const user = get('SELECT * FROM users WHERE name = ?', typed);
  const known = knownAccounts(req);
  // One sign-in at a time per account skips the slowing down; a second one sent alongside is slowed like anyone's.
  const urgentKey = user && known.has(user.id) && !urgentBusy(`user:${user.id}`) ? `user:${user.id}` : '';
  const forgive = urgentKey ? null : await pace(`login:${typed.toLowerCase()}`, TOO_FAST);
  // Hash even when the name is unknown so both cases take the same time.
  const ok = await verifyPassword(String(password || ''), user?.pass || NO_PASSWORD, urgentKey).catch((error) => {
    forgive?.(); // turned away for being busy: no password was tried
    throw error;
  });
  if (!user || !ok) throw new HttpError(401, 'Wrong name or password.');
  forgive?.();
  return user;
}

/** True when the request carries the extension's token rather than relying on a cookie. */
export const usesToken = (req) => /^Bearer\s+\S+$/i.test(req.headers.authorization || '');

function readToken(req) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (bearer) return { token: bearer[1], via: 'bearer' };
  const cookie = parseCookies(req)[COOKIE];
  return cookie ? { token: cookie, via: 'cookie' } : null;
}

/** Requests that change something and rely on a cookie must come from this site's own pages. */
function checkSameOrigin(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site request refused');
  const origin = req.headers.origin;
  if (!origin) {
    if (site) return;
    throw new HttpError(403, 'Cross-site request refused');
  }
  let host = '';
  try {
    host = new URL(origin).host;
  } catch {
    host = '';
  }
  if (!host || host !== req.headers.host) throw new HttpError(403, 'Cross-site request refused');
}

/** Returns the signed-in user, or null. */
export function authenticate(req) {
  const found = readToken(req);
  if (!found) return null;
  const now = Date.now();
  const session = get('SELECT * FROM sessions WHERE hash = ? AND expires_at > ?', sha256(found.token), now);
  if (!session) return null;
  if (found.via === 'cookie') checkSameOrigin(req);
  if (now - session.last_seen > 60 * 60 * 1000) {
    const life = session.kind === 'api' ? API_SESSION_MS : WEB_SESSION_MS;
    run('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE hash = ?', now, now + life, session.hash);
  }
  return get('SELECT * FROM users WHERE id = ?', session.user_id) || null;
}

/**
 * The signed-in user of a request that carries the extension's own token: a
 * Bearer token of the kind the extension is given. A browser's session cookie
 * does not count, even when sent as a token.
 */
export function extensionUser(req) {
  const found = readToken(req);
  const session = found?.via === 'bearer' && get('SELECT kind FROM sessions WHERE hash = ? AND expires_at > ?', sha256(found.token), Date.now());
  const user = session?.kind === 'api' ? authenticate(req) : null;
  if (!user) throw new HttpError(401, 'Sign in first.');
  return user;
}

/** Whether this person's extension is signed in. */
export function extensionStatus(user) {
  const row = get("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND kind = 'api' AND expires_at > ?", user.id, Date.now());
  return { connected: row.n > 0 };
}

export function requireUser(req) {
  const user = authenticate(req);
  if (!user) throw new HttpError(401, 'Sign in first.');
  return user;
}

export function endSession(req) {
  const found = readToken(req);
  if (found) run('DELETE FROM sessions WHERE hash = ?', sha256(found.token));
}

export function endOtherSessions(user, req) {
  const found = readToken(req);
  run('DELETE FROM sessions WHERE user_id = ? AND hash != ?', user.id, found ? sha256(found.token) : '');
}

export function sessionCookie(req, token) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const age = token ? Math.floor(WEB_SESSION_MS / 1000) : 0;
  return `${COOKIE}=${token || ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
}

/** Sign-in pages set a cookie, so they must also be posted from this site. */
export const checkFormOrigin = checkSameOrigin;

setInterval(() => run('DELETE FROM sessions WHERE expires_at < ?', Date.now()), 6 * 60 * 60 * 1000).unref();
