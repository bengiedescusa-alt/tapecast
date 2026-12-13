// The workspace: the name, logo and accent colour that every page shows, and
// what new videos start with (who can watch, comments, downloads, embedding).
// Only the owner changes them; they are kept in the settings table, and the
// logo in DATA_DIR/brand.
//
//   GET    /api/workspace          the name, colour, logo address and defaults (signed in)
//   PATCH  /api/workspace          { name, accent, defaults } (owner)
//   PUT    /api/workspace/logo     a PNG, JPEG or WebP picture as the body (owner)
//   DELETE /api/workspace/logo     (owner)
//   GET    /assets/brand.css?v=    the colour, as CSS custom properties
//   GET    /assets/logo.png?v=     the logo
//
// Pages may not carry styles of their own (the content policy forbids them),
// so the colour reaches them only through that stylesheet.

import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { cleanHex, inkOn, textOn } from '../web/colors.js';
import { SETTINGS as COMMENT_SETTINGS } from './comments.mjs';
import { DATA_DIR } from './config.mjs';
import { get, run } from './db.mjs';
import { HttpError, escapeHtml, readBody, readJson, sendFile } from './http.mjs';
import * as jobs from './jobs.mjs';
import * as media from './media.mjs';
import { cleanText } from './text.mjs';
import { sniff } from './thumbnails.mjs';

const KEY = 'workspace';
// Without a name of its own the workspace shows none: no product name on any page.
const DEFAULT_NAME = '';
// What earlier versions stored when the owner had not chosen a name.
const OLD_DEFAULT_NAME = 'Tapecast';
const MAX_NAME = 40;
const MAX_LOGO_BYTES = 1024 ** 2;
const LOGO_BOX = { width: 1024, height: 256 };
const LOGO_FILE = path.join(DATA_DIR, 'brand', 'logo.png');
// New videos can start open to anyone with the link or to members; a password or "only me" is chosen per video.
const VISIBILITIES = ['link', 'members'];
// The panel colours of app.css, light and dark: what links in the accent colour are read on.
const PANELS = { light: '#ffffff', dark: '#1b1e26' };

const START = {
  name: DEFAULT_NAME,
  accent: '',
  logo: null, // { width, height } of the stored picture
  rev: 0, // counts changes, for the addresses of the stylesheet and the logo
  visibility: 'link',
  comments: 'anyone',
  allowDownload: true,
  allowEmbed: true,
};

let cached = null;

/** The workspace as stored, with defaults for whatever was never set. */
export function current() {
  if (cached) return cached;
  let stored = {};
  try {
    stored = JSON.parse(get('SELECT value FROM settings WHERE key = ?', KEY)?.value || '{}');
  } catch {
    stored = {};
  }
  cached = { ...START, ...stored };
  if (cached.name === OLD_DEFAULT_NAME) cached.name = DEFAULT_NAME;
  return cached;
}

function save(changes) {
  const next = { ...current(), ...changes, rev: current().rev + 1 };
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', KEY, JSON.stringify(next));
  cached = next;
  return next;
}

// ------------------------------------------------------------- new videos ---

/** The sharing columns a new recording or upload starts with: the workspace's defaults and the person's team library choice. */
export function newVideoColumns(user) {
  const space = current();
  return {
    visibility: space.visibility,
    comments: space.comments,
    allow_download: Number(space.allowDownload),
    allow_embed: Number(space.allowEmbed),
    team: user.team_default,
  };
}

// ------------------------------------------------------------------- views ---

const logoUrl = (space) => (space.logo ? `/assets/logo.png?v=${space.rev}` : null);
const cssUrl = (space) => `/assets/brand.css?v=${space.rev}`;

/** What every signed-in person may know: what the pages show and what new videos start with. */
export function view() {
  const space = current();
  return {
    name: space.name,
    accent: space.accent || null,
    logo: logoUrl(space),
    stylesheet: cssUrl(space),
    defaults: { visibility: space.visibility, comments: space.comments, allowDownload: space.allowDownload, allowEmbed: space.allowEmbed },
  };
}

/** The stylesheet that carries the accent colour. Empty when none was chosen: the pages' own colours apply. */
export function stylesheet() {
  const { accent } = current();
  if (!accent) return '/* The workspace uses the standard colours. */\n';
  const block = (panel) =>
    `--accent: ${accent}; --accent-text: ${textOn(accent)}; --accent-ink: ${inkOn(accent, panel)}; ` +
    `--accent-soft: color-mix(in srgb, ${accent} 16%, ${panel});`;
  return `:root { ${block(PANELS.light)} }\n@media (prefers-color-scheme: dark) {\n  :root { ${block(PANELS.dark)} }\n}\n`;
}

/**
 * What the server puts into every page: the workspace name, and the end it
 * gives page titles; the header's brand (the logo, or the icon and the name,
 * or the plain icon when the workspace has neither); the small brand of the
 * embedded player, if any; and the address of the brand stylesheet.
 */
export function pageParts() {
  const space = current();
  const name = escapeHtml(space.name);
  const logo = logoUrl(space);
  let picture = `<img src="/assets/icon.png" alt="Home" />`;
  if (logo) picture = `<img class="logo" src="${logo}" alt="${name || 'Home'}" width="${space.logo.width}" height="${space.logo.height}" />`;
  else if (name) picture = `<img src="/assets/icon.png" alt="" />${name}`;
  let small = '';
  if (logo) small = `<img class="logo" src="${logo}" alt="${name}" />`;
  else if (name) small = `<span>${name}</span>`;
  return {
    __WORKSPACE__: name,
    __SUFFIX__: name ? ` · ${name}` : '',
    __BRAND__: picture,
    __BRAND_SMALL__: small,
    __BRAND_CSS__: cssUrl(space),
  };
}

// ----------------------------------------------------------------- changes ---

function cleanName(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'The workspace name must be text.');
  const name = cleanText(value, MAX_NAME + 1).replace(/\s+/g, ' ');
  if (name.length > MAX_NAME) throw new HttpError(400, `The workspace name can be at most ${MAX_NAME} characters.`);
  return name;
}

function cleanAccent(value) {
  if (value === null || value === '') return '';
  const hex = cleanHex(value);
  if (!hex) throw new HttpError(400, 'Choose the colour as a hex code, like #e8492a.');
  return hex;
}

function cleanDefaults(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Defaults must be a set of choices.');
  const changes = {};
  if (value.visibility !== undefined) {
    if (!VISIBILITIES.includes(value.visibility)) {
      throw new HttpError(400, 'New videos can start open to anyone with the link or to members. A password or "only me" is chosen per video.');
    }
    changes.visibility = value.visibility;
  }
  if (value.comments !== undefined) {
    if (!COMMENT_SETTINGS.includes(value.comments)) throw new HttpError(400, 'Comments can be open to anyone, to members, or off.');
    changes.comments = value.comments;
  }
  for (const key of ['allowDownload', 'allowEmbed']) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'boolean') throw new HttpError(400, 'A switch is either on or off.');
    changes[key] = value[key];
  }
  return changes;
}

function change(body) {
  const changes = {};
  if (body.name !== undefined) changes.name = cleanName(body.name);
  if (body.accent !== undefined) changes.accent = cleanAccent(body.accent);
  if (body.defaults !== undefined) Object.assign(changes, cleanDefaults(body.defaults));
  if (Object.keys(changes).length) save(changes);
  return view();
}

/** Reads, checks and stores an uploaded logo: re-drawn by ffmpeg as a PNG at most 256 pixels tall, so nothing else in the file is kept. */
async function setLogo(req) {
  if (!jobs.capabilities.ffmpeg) throw new HttpError(409, 'Logos need ffmpeg on the server.');
  let bytes;
  try {
    bytes = await readBody(req, MAX_LOGO_BYTES);
  } catch (error) {
    throw error.status === 413 ? new HttpError(413, 'Logos can be at most 1 MB.') : error;
  }
  const format = sniff(bytes);
  const refuse = () => new HttpError(400, 'That file is not a PNG, JPEG or WebP picture.');
  if (!format) throw refuse();
  await fs.mkdir(path.dirname(LOGO_FILE), { recursive: true });
  const stamp = crypto.randomBytes(4).toString('hex');
  const upload = `${LOGO_FILE}.${stamp}.upload`;
  const made = `${LOGO_FILE}.${stamp}.tmp.png`;
  await fs.writeFile(upload, bytes);
  try {
    if (!(await media.imageToPng(upload, made, format, LOGO_BOX))) throw refuse();
    const size = await media.probe(made);
    await fs.rename(made, LOGO_FILE);
    save({ logo: { width: size.width, height: size.height } });
  } finally {
    await fs.rm(upload, { force: true });
    await fs.rm(made, { force: true });
  }
  return view();
}

async function removeLogo() {
  await fs.rm(LOGO_FILE, { force: true });
  save({ logo: null });
  return view();
}

/** /api/workspace..., for anyone signed in to read and the owner to change. Returns { body } for the caller to send. */
export async function route(req, user, rest) {
  const what = `${req.method} ${rest.join('/')}`;
  if (what === 'GET ') return { body: view() };
  if (!['PATCH ', 'PUT logo', 'DELETE logo'].includes(what)) throw new HttpError(404, 'Not found');
  if (user.role !== 'owner') throw new HttpError(403, 'Only the owner can change the workspace.');
  if (what === 'PATCH ') return { body: change(await readJson(req, 16 * 1024)) };
  if (what === 'PUT logo') return { body: await setLogo(req) };
  return { body: await removeLogo() };
}

// ------------------------------------------------------------------ assets ---

/** /assets/brand.css and /assets/logo.png. An address with the current version can be kept for good. */
export async function asset(req, res, url, name) {
  const space = current();
  const cache = url.searchParams.get('v') === String(space.rev) ? 'public, max-age=31536000, immutable' : 'no-cache';
  if (name === 'logo.png') {
    if (!space.logo) throw new HttpError(404, 'Not found');
    return sendFile(req, res, LOGO_FILE, { 'Cache-Control': cache });
  }
  const css = stylesheet();
  res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
  res.end(req.method === 'HEAD' ? undefined : css);
  return undefined;
}
