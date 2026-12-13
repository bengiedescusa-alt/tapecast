// The desktop bubble: the camera in a round window above every other app,
// shown while the whole screen is recorded. A browser can only open square
// windows with a title bar, so the server starts a small Electron app for it
// (desktop/main.cjs), on this computer, and only while a recording wants it.
//
//   GET  /api/bubble           can this extension use it?  { available, reason }
//   POST /api/bubble           open it for a recording. The answer is a stream of
//                              lines of JSON that stays open while the recording runs:
//                              { type: 'open', id }, { type: 'ready' }, { type: 'shown' },
//                              { type: 'camera', state, message }, { type: 'control', action },
//                              { type: 'ping' }, and last { type: 'closed', reason }.
//                              Ending the request closes the bubble.
//   POST /api/bubble/:id       { show, state, settings } for the open bubble
//   POST /api/bubble/:id/test  { do: 'inspect' | 'press' | 'hover', target } (TAPECAST_BUBBLE_TEST=1 only)
//
// Only the owner's extension on this computer may use it. The request must
// come in over the loopback interface, name this computer as its host, carry
// no proxy headers, carry the extension's token, and that token must be the
// owner's. A request from a web page always says which site it comes from,
// and only an extension page's origin is taken. A website can do none of
// that, so it can never make the bubble appear or turn the camera on.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as auth from './auth.mjs';
import { BUBBLE_TEST, DATA_DIR, DESKTOP_BUBBLE, SERVER_DIR } from './config.mjs';
import { API_HEADERS, HttpError, readJson, sendJson } from './http.mjs';
import { limit } from './limits.mjs';

const MAIN = path.resolve(SERVER_DIR, '../desktop/main.cjs');
const require = createRequire(import.meta.url);
const READY_MS = 20_000; // a first start on a slow computer
const PING_MS = 15_000;
const QUIT_MS = 3000; // after asking it to quit, before it is stopped
const ANSWER_MS = 5000; // for a test question
const MAX_FAILURES = 2; // starts that failed in a row before it is no longer offered for a while
const FAILURES_FORGOTTEN_MS = 5 * 60 * 1000; // then it is tried again
const BODY_BYTES = 4096;

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip'];
// Chrome and Edge give extension pages this origin; a website cannot send it.
// An extension with access to all sites sends no origin at all with a plain GET.
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

const SIZES = ['s', 'm', 'l'];
const SHAPES = ['circle', 'rounded'];
const BACKGROUNDS = ['off', 'light', 'strong'];
const STATUSES = ['preparing', 'countdown', 'recording', 'paused', 'finishing'];
const ACTIONS = ['toggle-pause', 'stop', 'restart', 'cancel', 'skip-countdown'];
const CAMERA_STATES = ['live', 'failed'];
const TEST_ACTIONS = ['inspect', 'press', 'hover', 'leave'];

const REASONS = {
  off: 'The camera bubble over other apps is turned off on this server.',
  missing: 'The camera bubble over other apps is not installed. Run npm install in the project folder, then start the server again.',
  downloading: 'The camera bubble over other apps is still being downloaded. Try again in a minute.',
  display: 'The server is not running in a desktop session, so it cannot show a window.',
  wayland: 'This desktop runs Wayland without X11 support (XWayland), where a window cannot stay above other apps. Install XWayland, or start the server from an X11 session.',
  failing: 'The camera bubble over other apps could not start on this computer. It is tried again in five minutes.',
};

let fetching = null; // the download of Electron's program, while it runs
let failures = 0;
let failedAt = 0;
let lastError = '';
let bubble = null; // the one open bubble

// ------------------------------------------------------------- electron ---

function electronFolder() {
  try {
    return path.dirname(require.resolve('electron/package.json'));
  } catch {
    return null;
  }
}

/** Electron's program, or null while it is not on this computer. Reading it never downloads anything, unlike require('electron'). */
function electronProgram(folder) {
  try {
    const file = path.join(folder, 'dist', readFileSync(path.join(folder, 'path.txt'), 'utf8').trim());
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

/**
 * The npm package of Electron fetches its program on first use. That is done
 * here, in the background when the server starts, so no recording waits for it.
 */
export function prepare() {
  const folder = DESKTOP_BUBBLE && electronFolder();
  if (!folder || electronProgram(folder) || fetching) return;
  console.log('Downloading the camera bubble for screen recordings (about 100 MB, once)...');
  fetching = spawn(process.execPath, [path.join(folder, 'install.js')], { stdio: 'ignore' });
  fetching.on('error', () => {});
  fetching.on('exit', (code) => {
    fetching = null;
    console.log(code === 0 && electronProgram(folder) ? 'The camera bubble is ready.' : 'The camera bubble could not be downloaded; recordings keep the camera in the browser.');
  });
}

/** Whether the bubble can be shown, and if not, why, in words for the person recording. */
export function availability() {
  if (!DESKTOP_BUBBLE) return { available: false, reason: REASONS.off };
  const folder = electronFolder();
  if (!folder) return { available: false, reason: REASONS.missing };
  if (!electronProgram(folder)) return { available: false, reason: fetching ? REASONS.downloading : REASONS.missing };
  // On Linux the bubble runs as an X11 window, through XWayland on a Wayland desktop: only X11 lets a window stay on top and be placed.
  if (process.platform === 'linux' && !process.env.DISPLAY) return { available: false, reason: process.env.WAYLAND_DISPLAY ? REASONS.wayland : REASONS.display };
  if (failures >= MAX_FAILURES && Date.now() - failedAt < FAILURES_FORGOTTEN_MS) return { available: false, reason: REASONS.failing };
  return { available: true, reason: '' };
}

/**
 * Chromium on Linux needs its sandbox helper to be set up by an administrator
 * (owned by root and setuid), which an npm install never does, and it refuses
 * to run as root with a sandbox. The bubble only ever shows its own local
 * files and cannot reach the network, so it runs without one there.
 */
function withoutSandbox(program) {
  if (process.platform !== 'linux') return false;
  if (process.getuid?.() === 0) return true;
  try {
    const helper = statSync(path.join(path.dirname(program), 'chrome-sandbox'));
    return !(helper.uid === 0 && helper.mode & 0o4000);
  } catch {
    return true;
  }
}

function launch() {
  const program = electronProgram(electronFolder());
  const env = { ...process.env, TAPECAST_BUBBLE_DATA: path.join(DATA_DIR, 'desktop') };
  // Either would turn Electron into a plain Node, or into one with this server's Node options.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const args = [...(withoutSandbox(program) ? ['--no-sandbox'] : []), ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []), MAIN];
  return spawn(program, args, { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
}

// --------------------------------------------------------------- checks ---

/** The owner's extension on this computer, or an HttpError that says what is missing. */
function caller(req) {
  const host = req.headers.host || '';
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress) || !LOOPBACK_HOST.test(host) || PROXY_HEADERS.some((name) => req.headers[name])) {
    throw new HttpError(403, 'The camera bubble only works with a server on this computer, reached as localhost.');
  }
  const { origin } = req.headers;
  if (origin !== undefined && !EXTENSION_ORIGIN.test(origin)) throw new HttpError(403, 'Only the recorder extension can show the camera bubble.');
  const user = auth.extensionUser(req);
  if (user.role !== 'owner') throw new HttpError(403, 'Only the account that owns this server can show the camera bubble on it.');
  return user;
}

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

function cleanSettings(value) {
  if (!value || typeof value !== 'object') return undefined;
  return {
    withCamera: value.withCamera !== false,
    size: pick(value.size, SIZES, 'm'),
    shape: pick(value.shape, SHAPES, 'circle'),
    background: pick(value.background, BACKGROUNDS, 'off'),
    mirror: value.mirror !== false,
    cameraLabel: typeof value.cameraLabel === 'string' ? value.cameraLabel.slice(0, 200) : '',
  };
}

function cleanState(value) {
  if (!value || typeof value !== 'object') return undefined;
  const time = (number) => (Number.isFinite(number) && number >= 0 ? number : null);
  return {
    status: pick(value.status, STATUSES, 'preparing'),
    elapsedBase: time(value.elapsedBase) ?? 0,
    runningSince: time(value.runningSince),
    countdownEndsAt: time(value.countdownEndsAt),
  };
}

// --------------------------------------------------------------- the bubble ---

/** One line of the recorder's stream. */
function tell(current, event) {
  if (!current.res.writableEnded) current.res.write(`${JSON.stringify(event)}\n`);
}

/** Hands a message to the bubble, or keeps it until the bubble has started. */
function toBubble(current, message) {
  if (current.ready && current.child.connected) current.child.send(message);
  else current.waiting.push(message);
}

/** Closes the bubble and its stream. Asks first, then stops it: it must never outlive its recording. */
function end(current, reason) {
  if (current.ended) return;
  current.ended = true;
  if (bubble === current) bubble = null;
  clearInterval(current.ping);
  clearTimeout(current.startTimer);
  for (const answer of current.questions.values()) answer({ error: 'closed' });
  tell(current, { type: 'closed', reason: reason || '' });
  current.res.end();
  const { child } = current;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.connected) child.send({ type: 'quit' });
  setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill('SIGKILL'), QUIT_MS).unref();
}

function heard(current, message) {
  switch (message?.type) {
    case 'ready':
      current.ready = true;
      failures = 0;
      clearTimeout(current.startTimer);
      for (const waiting of current.waiting.splice(0)) current.child.send(waiting);
      return tell(current, { type: 'ready' });
    case 'shown':
      return tell(current, { type: 'shown' });
    case 'camera':
      if (!CAMERA_STATES.includes(message.state)) return undefined;
      return tell(current, { type: 'camera', state: message.state, message: String(message.message || '').slice(0, 300) });
    case 'control':
      return ACTIONS.includes(message.action) ? tell(current, { type: 'control', action: message.action }) : undefined;
    case 'answer':
      current.questions.get(message.id)?.(message.answer);
      return current.questions.delete(message.id);
    default:
      return undefined;
  }
}

function startFailed(current, error) {
  if (current.ended) return; // closed on purpose before it was ready, which is no failure
  failures += 1;
  failedAt = Date.now();
  lastError = String(error).slice(0, 300);
  console.error(`The camera bubble could not start: ${lastError}`);
  end(current, REASONS.failing);
}

async function open(req, res, user) {
  limit(`bubble:open:${user.id}`, 30, 10 * 60 * 1000, 'The camera bubble was opened too often just now. Wait a minute and try again.');
  const body = await readJson(req, BODY_BYTES);
  const { available, reason } = availability();
  if (!available) throw new HttpError(409, reason);
  if (bubble) end(bubble, 'Another recording opened the camera bubble.');

  const current = {
    id: crypto.randomBytes(16).toString('base64url'),
    userId: user.id,
    res,
    child: launch(),
    ready: false,
    ended: false,
    waiting: [{ type: 'update', settings: cleanSettings(body.settings || {}), state: cleanState(body.state) }],
    questions: new Map(),
    stderr: '',
  };
  bubble = current;
  res.writeHead(200, { ...API_HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  tell(current, { type: 'open', id: current.id });
  current.ping = setInterval(() => tell(current, { type: 'ping' }), PING_MS);
  current.startTimer = setTimeout(() => startFailed(current, 'it did not start in time'), READY_MS);
  // The recorder tab ended the request, closed, or crashed: the bubble goes with it.
  res.on('close', () => end(current, ''));

  const { child } = current;
  child.stderr.on('data', (data) => {
    current.stderr = (current.stderr + data).slice(-2000);
  });
  child.on('message', (message) => heard(current, message));
  child.on('error', (error) => startFailed(current, error.message));
  child.on('exit', (code, signal) => {
    if (!current.ready) startFailed(current, `it stopped at once (${signal || `exit code ${code}`}): ${current.stderr.trim().split('\n').slice(-3).join(' ')}`);
    else end(current, 'The camera bubble was closed.');
  });
}

function find(id, user) {
  // A test may name the open bubble without knowing its id.
  const named = bubble && (bubble.id === id || (BUBBLE_TEST && id === 'current'));
  if (!named || bubble.userId !== user.id) throw new HttpError(404, 'This camera bubble is closed.');
  return bubble;
}

function update(current, body) {
  const message = { type: 'update', show: body.show === true, state: cleanState(body.state), settings: cleanSettings(body.settings) };
  toBubble(current, message);
}

/** Test mode: asks the bubble about its window, or has it press one of its controls. */
function ask(current, body) {
  if (!TEST_ACTIONS.includes(body.do)) throw new HttpError(400, 'Unknown test action');
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: 'no answer' }), ANSWER_MS);
    current.questions.set(id, (answer) => {
      clearTimeout(timer);
      resolve(answer);
    });
    toBubble(current, { type: 'test', id, do: body.do, target: String(body.target || '').slice(0, 40) });
  });
}

/** /api/bubble... Answers itself, because opening it answers with a stream. */
export async function route(req, res, rest) {
  const what = `${req.method} ${rest.length > 1 ? `:id/${rest.slice(1).join('/')}` : rest.length ? ':id' : ''}`;
  if (what === 'GET ') {
    // Only refusals count towards the shared limit, so others' requests can never hold up the owner's own.
    let user;
    try {
      user = caller(req);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      limit('bubble:refused', 300, 60 * 1000);
      return sendJson(res, 200, { available: false, reason: error.message });
    }
    limit(`bubble:check:${user.id}`, 120, 60 * 1000);
    return sendJson(res, 200, availability());
  }
  const user = caller(req);
  if (what === 'POST ') return open(req, res, user);
  if (what === 'POST :id') {
    limit(`bubble:update:${user.id}`, 600, 60 * 1000);
    update(find(rest[0], user), await readJson(req, BODY_BYTES));
    return sendJson(res, 200, { ok: true });
  }
  if (what === 'POST :id/test' && BUBBLE_TEST) return sendJson(res, 200, await ask(find(rest[0], user), await readJson(req, BODY_BYTES)));
  throw new HttpError(404, 'Not found');
}

/** When the server stops, so does the bubble. */
export function closeAll() {
  if (bubble) end(bubble, 'The server stopped.');
}

/** What went wrong the last time it could not start, for the owner's settings page. */
export const lastFailure = () => lastError;
