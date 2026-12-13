// Connecting the recorder extension without typing. The extension opens
// /connect on this server; the signed-in person presses "Connect this
// extension" there, which asks for a pairing code here. The page hands the
// code to that one extension (by its id), and the extension trades it for the
// same kind of token a sign-in with name and password gives it.
//
//   POST /api/pair           { extension }  -> { code }   (signed in, from this server's own page)
//   POST /api/pair/exchange  { code }       -> { token, user }   (from that extension's pages only)
//
// A code works once, for two minutes, and only for the extension it was made
// for: the exchange must come from that extension's own origin, which no
// website can send. Codes are kept in memory, as hashes.

import crypto from 'node:crypto';
import * as auth from './auth.mjs';
import { HttpError, readJson } from './http.mjs';
import { limit } from './limits.mjs';

const CODE_MS = 2 * 60 * 1000;
const MAX_CODES = 100;
const EXTENSION_ID = /^[a-p]{32}$/;

const codes = new Map(); // sha256 of a code -> { userId, extension, expiresAt }
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function forgetOld(now) {
  for (const [hash, entry] of codes) if (entry.expiresAt < now) codes.delete(hash);
}

/** A new code for the signed-in person's extension with this id. */
function create(user, body) {
  limit(`pair:${user.id}`, 20, 10 * 60 * 1000, 'Too many connections were started just now. Wait a few minutes and try again.');
  const extension = String(body.extension || '');
  if (!EXTENSION_ID.test(extension)) throw new HttpError(400, 'This link does not name an extension. Start again from the extension.');
  const now = Date.now();
  forgetOld(now);
  if (codes.size >= MAX_CODES) throw new HttpError(429, 'Too many connections are waiting. Try again in two minutes.');
  const code = crypto.randomBytes(32).toString('base64url');
  codes.set(sha256(code), { userId: user.id, extension, expiresAt: now + CODE_MS });
  return { code, expiresIn: CODE_MS / 1000 };
}

/**
 * Trades a code for an extension token. Any wrong detail uses the code up, so
 * it cannot be tried again. Only misses count towards the limit: whatever
 * anyone else sends, a right code still works.
 */
function exchange(req, body) {
  const hash = sha256(String(body.code || ''));
  const entry = codes.get(hash);
  codes.delete(hash);
  const fromExtension = entry && req.headers.origin === `chrome-extension://${entry.extension}`;
  const user = fromExtension && entry.expiresAt > Date.now() && auth.userById(entry.userId);
  if (!user) {
    limit('pair:misses', 60, 10 * 60 * 1000);
    throw new HttpError(403, 'This connection has expired or was already used. Start again from the extension.');
  }
  return { token: auth.createSession(user, 'api'), user: auth.publicUser(user) };
}

/** /api/pair... Returns { body, status } for the caller to send. */
export async function route(req, rest) {
  const what = `${req.method} ${rest.join('/')}`;
  if (what === 'POST exchange') return { body: exchange(req, await readJson(req, 1024)) };
  if (what !== 'POST ') throw new HttpError(404, 'Not found');
  // The cookie of this server's own page; the same-origin check is part of authenticate().
  const user = auth.requireUser(req);
  if (auth.usesToken(req)) throw new HttpError(403, 'Connect the extension from this server\'s page.');
  return { body: create(user, await readJson(req, 1024)), status: 201 };
}
