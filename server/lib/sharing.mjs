// What a video's owner decides about sharing, apart from who can watch (see
// access.mjs): whether viewers may download and embed it, the call-to-action
// button, and what other websites learn when they ask how to embed it.

import { promises as fs } from 'node:fs';
import * as access from './access.mjs';
import * as auth from './auth.mjs';
import { get, run } from './db.mjs';
import { HttpError, escapeHtml, readJson } from './http.mjs';
import { limit } from './limits.mjs';
import { thumbFile, thumbSize, thumbVersion } from './thumbnails.mjs';
import { identify, readView } from './viewers.mjs';
import { current } from './workspace.mjs';

const MAX_LABEL = 40;
const MAX_ADDRESS = 2000;
const MAX_CLICKS = 50_000; // per video
const SMALL_BODY = 16 * 1024;
const EMBED_BOX = { width: 1280, height: 720 };
const MINUTE = 60 * 1000;

// ---------------------------------------------------------------- settings ---

/** The button's label and address, checked. Both empty takes the button away. */
function cleanCta(value) {
  const given = value && typeof value === 'object' ? value : {};
  const label = typeof given.label === 'string' ? given.label.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  const address = typeof given.url === 'string' ? given.url.trim() : '';
  if (!label && !address) return { cta_label: '', cta_url: '' };
  if (!label) throw new HttpError(400, 'Give the button a label.');
  if (label.length > MAX_LABEL) throw new HttpError(400, `Button labels can be at most ${MAX_LABEL} characters.`);
  if (!address) throw new HttpError(400, 'Give the button an address to open.');
  let url = null;
  try {
    url = new URL(address);
  } catch {
    url = null;
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || address.length > MAX_ADDRESS) {
    throw new HttpError(400, 'The button needs a web address that starts with http:// or https://.');
  }
  return { cta_label: label, cta_url: url.href };
}

function cleanSwitch(value) {
  if (typeof value !== 'boolean') throw new HttpError(400, 'A switch is either on or off.');
  return value;
}

/** The columns to change for the sharing fields in the body of PATCH /api/videos/:id. */
export async function changes(video, body) {
  const patch = await access.changes(video, body);
  if (body.allowDownload !== undefined) patch.allow_download = cleanSwitch(body.allowDownload);
  if (body.allowEmbed !== undefined) patch.allow_embed = cleanSwitch(body.allowEmbed);
  if (body.cta !== undefined) Object.assign(patch, cleanCta(body.cta));
  return patch;
}

const ctaOf = (video) => (video.cta_label && video.cta_url ? { label: video.cta_label, url: video.cta_url } : null);

/**
 * What the watch API adds about sharing: the link to pass on, the address of
 * the embedded player (null when embedding is off) and the button. The
 * settings themselves, and where the video is in the library, go to the owner only.
 */
export function watchExtras(video, user, base) {
  const extras = {
    access: 'ok',
    link: `${base}/v/${video.id}`,
    embed: video.allow_embed ? `${base}/embed/${video.id}` : null,
    cta: ctaOf(video),
  };
  if (user?.id !== video.owner_id) return extras;
  extras.sharing = {
    visibility: video.visibility,
    hasPassword: !!video.pass,
    allowDownload: !!video.allow_download,
    allowEmbed: !!video.allow_embed,
    customThumbnail: !!video.thumb_custom,
  };
  // Where the video sits in the owner's library.
  extras.library = { team: !!video.team, folderId: video.folder_id };
  return extras;
}

// ------------------------------------------------------------------ clicks ---

/**
 * POST /api/watch/:id/cta { view? }: someone pressed the button. The view
 * token, when sent, says who; it works where cookies do not. The owner's own
 * clicks are not counted.
 */
export async function clickRoute(req, video, user) {
  if (!(user && auth.usesToken(req))) auth.checkFormOrigin(req);
  if (!ctaOf(video)) throw new HttpError(404, 'Not found');
  const body = await readJson(req, SMALL_BODY);
  const token = readView(body.view, video.id);
  const known = token && token.access === video.access_rev ? token : null;
  const key = known ? known.key : identify(req, user).key;
  limit(`cta:${video.id}:${key}`, 10, MINUTE, 'That is a lot of clicks. Wait a moment.');
  limit(`cta:${video.id}`, 300, 10 * MINUTE, 'That is a lot of clicks. Wait a moment.');
  const byOwner = user?.id === video.owner_id || known?.userId === video.owner_id;
  const full = get('SELECT COUNT(*) AS n FROM cta_clicks WHERE video_id = ?', video.id).n >= MAX_CLICKS;
  if (!byOwner && !full) run('INSERT INTO cta_clicks (video_id, viewer_key, created_at) VALUES (?, ?, ?)', video.id, key, Date.now());
  return { body: { ok: true }, status: 201 };
}

/** For the owner's insights: how often the button was pressed, and by how many people. */
export function clickStats(video) {
  const row = get('SELECT COUNT(*) AS clicks, COUNT(DISTINCT viewer_key) AS people FROM cta_clicks WHERE video_id = ?', video.id);
  return { label: video.cta_label, clicks: row.clicks, people: row.people };
}

/** Call right after an account is removed: their clicks stay in the numbers under a key no later account can share. */
export function forgetMember(from, to) {
  run('UPDATE cta_clicks SET viewer_key = ? WHERE viewer_key = ?', to, from);
  access.forgetMember();
}

// ------------------------------------------------------------------ oEmbed ---

/** The largest size with the video's shape that fits the box. */
function fit(video, box) {
  const shape = video.width && video.height ? video.width / video.height : 16 / 9;
  const width = Math.round(Math.min(box.width, box.height * shape));
  return { width, height: Math.round(width / shape) };
}

const positive = (value, fallback) => (/^\d{1,5}$/.test(value || '') && Number(value) > 0 ? Number(value) : fallback);

/** The iframe that embeds a video. The title is left out when it must not be told. */
export function embedHtml(base, video, size, title = '') {
  const label = title ? ` title="${escapeHtml(title)}"` : '';
  return `<iframe src="${escapeHtml(`${base}/embed/${video.id}`)}" width="${size.width}" height="${size.height}"${label} ` +
    'frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen></iframe>';
}

/**
 * GET /api/oembed?url=<a video's link>&format=json[&maxwidth=&maxheight=]
 * Tells another website how to embed a video. The title, author and thumbnail
 * are only told for videos that anyone with the link can watch.
 * `findVideo(id)` looks a video up or refuses with 404.
 */
export async function oembed(url, base, findVideo) {
  if ((url.searchParams.get('format') || 'json') !== 'json') throw new HttpError(501, 'Only the JSON format is available.');
  let target = null;
  try {
    target = new URL(url.searchParams.get('url') || '');
  } catch {
    throw new HttpError(404, 'Not found');
  }
  const path = /^\/(?:v|embed)\/([^/]+)\/?$/.exec(target.pathname);
  if (!path || !['http:', 'https:'].includes(target.protocol)) throw new HttpError(404, 'Not found');
  const video = findVideo(path[1]);
  if (video.visibility === 'private') throw new HttpError(401, 'This video is private.');
  if (!video.allow_embed) throw new HttpError(403, 'Embedding is turned off for this video.');

  const open = video.visibility === 'link';
  const size = fit(video, { width: positive(url.searchParams.get('maxwidth'), EMBED_BOX.width), height: positive(url.searchParams.get('maxheight'), EMBED_BOX.height) });
  const body = {
    version: '1.0',
    type: 'video',
    // Named only when the workspace has a name of its own.
    ...(current().name && { provider_name: current().name }),
    provider_url: base,
    html: embedHtml(base, video, size, open ? video.title : ''),
    width: size.width,
    height: size.height,
  };
  if (!open) return { body };
  body.title = video.title;
  body.author_name = get('SELECT name FROM users WHERE id = ?', video.owner_id)?.name || '';
  const picture = thumbSize(video);
  if (picture && (await fs.access(thumbFile(video)).then(() => true, () => false))) {
    body.thumbnail_url = `${base}/media/${video.id}/thumb.jpg?v=${thumbVersion(video)}`;
    body.thumbnail_width = picture.width;
    body.thumbnail_height = picture.height;
  }
  return { body };
}

// ------------------------------------------------------------------- pages ---

/**
 * What goes into the <head> of the watch page. A video that is not open to
 * everyone with the link gives away nothing here: the page is the same for
 * every visitor, whoever they are. Its title is then '', for the workspace's name.
 */
export function pageHead(video, base) {
  const link = `${base}/v/${video.id}`;
  if (video.visibility !== 'link') return { title: '', tags: `<meta property="og:url" content="${escapeHtml(link)}" />` };
  const tags = [
    ['og:title', video.title],
    ['og:description', video.summary.slice(0, 300)],
    ['og:image', `${base}/media/${video.id}/thumb.jpg?v=${thumbVersion(video)}`],
    ['og:url', link],
    ['og:type', 'video.other'],
  ].map(([name, value]) => `<meta property="${name}" content="${escapeHtml(value)}" />`);
  if (video.allow_embed) {
    const address = `${base}/api/oembed?url=${encodeURIComponent(link)}&format=json`;
    tags.push(`<link rel="alternate" type="application/json+oembed" href="${escapeHtml(address)}" title="${escapeHtml(video.title)}" />`);
  }
  return { title: video.title, tags: tags.join('\n    ') };
}
