// Tapecast server: accounts, uploads, processing and the pages people watch on.
//
//   npm install        (once, in the project folder)
//   npm start
//
// Settings are environment variables; see lib/config.mjs.

import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { setWebmDuration } from '../extension/lib/webm.js';
import * as access from './lib/access.mjs';
import * as auth from './lib/auth.mjs';
import * as bubble from './lib/bubble.mjs';
import * as combine from './lib/combine.mjs';
import { SETTINGS as COMMENT_SETTINGS } from './lib/comments.mjs';
import * as config from './lib/config.mjs';
import { all, get, getVideo, run, setStep, updateVideo } from './lib/db.mjs';
import * as documents from './lib/documents.mjs';
import { buildCues, remapChapters } from './lib/edits.mjs';
import * as editing from './lib/editing.mjs';
import * as engagement from './lib/engagement.mjs';
import { effectiveWords, mediaRoute, textVersion } from './lib/files.mjs';
import { API_HEADERS, EMBED_HEADERS, HttpError, PAGE_HEADERS, escapeHtml, readBody, readJson, sendFile, sendJson } from './lib/http.mjs';
import * as jobs from './lib/jobs.mjs';
import * as library from './lib/library.mjs';
import { stopLeftovers } from './lib/media.mjs';
import * as pairing from './lib/pairing.mjs';
import * as sharing from './lib/sharing.mjs';
import { cleanText, cleanTitle } from './lib/text.mjs';
import * as thumbnails from './lib/thumbnails.mjs';
import { fixRoute, ownerCues } from './lib/transcript.mjs';
import * as uploads from './lib/uploads.mjs';
import { identify } from './lib/viewers.mjs';
import { insights } from './lib/views.mjs';
import * as workspace from './lib/workspace.mjs';
import { languageName } from './web/languages.js';

const MAX_CHUNK_BYTES = 64 * 1024 ** 2;
const HEAD_BYTES = 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

await fs.mkdir(config.VIDEOS_DIR, { recursive: true });
// Before any work is picked up again: what a crash left running would write into the same videos.
await stopLeftovers();
await jobs.detectCapabilities();
bubble.prepare();

// ---------------------------------------------------------------- helpers ---

function baseUrl(req) {
  if (config.PUBLIC_URL) return config.PUBLIC_URL;
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${proto}://${req.headers.host || `localhost:${config.PORT}`}`;
}

function findVideo(id) {
  const video = ID_PATTERN.test(String(id)) ? getVideo(id) : null;
  if (!video) throw new HttpError(404, 'Not found');
  return video;
}

function ownVideo(id, user) {
  const video = findVideo(id);
  if (video.owner_id !== user.id) throw new HttpError(404, 'Not found');
  return video;
}

// Requests for one video run one at a time so chunks cannot interleave.
const queues = new Map();
function serial(id, fn) {
  const next = (queues.get(id) || Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  queues.set(id, tail);
  tail.then(() => queues.get(id) === tail && queues.delete(id));
  return next;
}

/** Writes the real length into the WebM header; MediaRecorder leaves it out. */
async function writeDuration(file, durationMs) {
  const handle = await fs.open(file, 'r');
  let head;
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    head = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  const fixed = setWebmDuration(new Uint8Array(head), durationMs);
  if (!fixed.patched) return;
  const temp = `${file}.tmp`;
  const out = createWriteStream(temp);
  out.write(fixed.bytes);
  await pipeline(createReadStream(file, { start: head.length }), out);
  await fs.rename(temp, file);
}

const exists = (file) => fs.access(file).then(() => true, () => false);

/** The cookies of a browser that just signed in: its session, then its device cookie, which spares its later sign-ins any slowing down. */
const signedIn = (req, user) => [auth.sessionCookie(req, auth.createSession(user, 'web')), auth.rememberDevice(req, user)];

const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
/** True when a file starts the way every WebM recording does. */
async function looksLikeWebm(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    return bytesRead === 4 && buffer.equals(EBML_MAGIC);
  } finally {
    await handle.close();
  }
}

async function deleteVideo(id) {
  jobs.cancel(id);
  run('DELETE FROM videos WHERE id = ?', id);
  await fs.rm(jobs.videoDir(id), { recursive: true, force: true });
}

// ------------------------------------------------------------- video views ---

async function watchView(video, user) {
  const isOwner = !!user && user.id === video.owner_id;
  const version = video.version;
  const hasMp4 = await exists(jobs.currentMp4(video));
  const words = await effectiveWords(video);
  const cuts = video.edit?.cuts || [];
  const owner = get('SELECT name FROM users WHERE id = ?', video.owner_id);
  const media = access.mediaAddresses(video);

  // Steps carry internal details; send only what the page shows.
  const steps = {};
  for (const [name, step] of Object.entries(video.steps)) {
    // Failure details can name files on this computer, so only the owner sees them.
    const text = step.state === 'failed' && !isOwner ? '' : step.text || '';
    steps[name] = { state: step.state, text, fraction: step.fraction ?? null };
  }

  const view = {
    id: video.id,
    title: video.title,
    titleSource: video.title_source,
    createdAt: video.created_at,
    status: video.status,
    durationMs: video.duration_ms,
    width: video.width,
    height: video.height,
    owner: owner?.name || '',
    isOwner,
    version,
    sources: {
      mp4: hasMp4 ? media.url('video.mp4', version) : null,
      // Only a recording plays as it was sent. A video joined from clips, or an uploaded file, has nothing to play until its MP4 is made.
      webm: video.source_kind === 'webm' ? media.url('source.webm', version) : null,
    },
    uploaded: jobs.isUpload(video),
    // Seconds until the addresses above stop working; null when they never do.
    mediaExpiresIn: media.expiresIn,
    poster: (await exists(thumbnails.thumbFile(video))) ? media.url('thumb.jpg', thumbnails.thumbVersion(video)) : null,
    captions: words.length ? media.url('captions.vtt', textVersion(video)) : null,
    transcripts: words.length ? { text: media.url('transcript.txt', textVersion(video)), srt: media.url('transcript.srt', textVersion(video)) } : null,
    download: (video.allow_download || isOwner) && (hasMp4 || jobs.hasOriginal(video)) ? media.url('download') : null,
    summary: video.summary,
    chapters: remapChapters(video.chapters, cuts),
    // The language the transcript is in, and whether it was heard, set on the server or chosen by the owner.
    language: languageName(video.language) ? { code: video.language, name: languageName(video.language), source: video.language_source } : null,
    // The owner's lines also say which ones were corrected, and how they first read.
    cues: isOwner ? ownerCues(words) : buildCues(words),
    steps,
    edited: !!video.edit,
    // The kinds of document this viewer can read; the texts come from their own route.
    documents: documents.shownKinds(video, isOwner),
  };

  if (isOwner) view.editor = await editing.editorView(video);
  return view;
}

// -------------------------------------------------------------- API routes ---

async function api(req, res, url, parts) {
  const { method } = req;
  const route = `${method} /${parts.slice(1).join('/')}`;
  const ok = (value = { ok: true }, status = 200, headers) => sendJson(res, status, value, headers);
  const answer = ({ body, status, headers }) => ok(body, status, headers);

  // ---- no account needed
  if (route === 'GET /health') return ok({ ok: true, name: 'tapecast' });

  if (route === 'GET /state') {
    return ok({
      setupNeeded: auth.userCount() === 0,
      user: auth.publicUser(auth.authenticate(req)),
    });
  }

  if (route === 'POST /setup') {
    auth.checkFormOrigin(req);
    const user = await auth.setup(await readJson(req));
    return ok({ user: auth.publicUser(user) }, 201, { 'Set-Cookie': signedIn(req, user) });
  }

  if (route === 'POST /auth/login') {
    const body = await readJson(req);
    // The extension gets a token to keep; browsers get a cookie.
    if (body.client === 'extension') {
      const user = await auth.login(body, req);
      return ok({ token: auth.createSession(user, 'api'), user: auth.publicUser(user) });
    }
    auth.checkFormOrigin(req);
    const user = await auth.login(body, req);
    return ok({ user: auth.publicUser(user) }, 200, { 'Set-Cookie': signedIn(req, user) });
  }

  if (route === 'POST /auth/logout') {
    auth.endSession(req);
    return ok({ ok: true }, 200, { 'Set-Cookie': auth.sessionCookie(req, '') });
  }

  if (parts[1] === 'invites' && parts.length === 3 && method === 'GET') {
    return ok({ valid: auth.inviteIsValid(parts[2]) });
  }

  if (route === 'POST /join') {
    auth.checkFormOrigin(req);
    const user = await auth.join(await readJson(req));
    return ok({ user: auth.publicUser(user) }, 201, { 'Set-Cookie': signedIn(req, user) });
  }

  // The extension's own routes, which check who asks themselves: connecting it, and its camera bubble.
  if (parts[1] === 'pair') return answer(await pairing.route(req, parts.slice(2)));
  if (parts[1] === 'bubble') return bubble.route(req, res, parts.slice(2));

  if (route === 'GET /oembed') return answer(await sharing.oembed(url, baseUrl(req), findVideo));

  if (parts[1] === 'watch' && parts.length >= 3) {
    const video = findVideo(parts[2]);
    const rest = parts.slice(3);
    const what = `${method} ${rest.join('/')}`;
    // These two are for people who cannot watch yet, or who prove that they can with a signed token.
    if (what === 'POST unlock') {
      auth.checkFormOrigin(req);
      // The cookie is set even on a wrong try, so that tries from one browser are counted together.
      const viewer = identify(req, null);
      const result = await access.unlock(video, viewer, await readJson(req, 4096));
      return ok(result.body, result.status, viewer.setCookie ? { 'Set-Cookie': viewer.setCookie } : undefined);
    }
    if (what === 'POST heartbeat') return answer(await engagement.watchRoute(req, url, video, rest));

    if (url.searchParams.get('embed') === '1' && !video.allow_embed) {
      throw new HttpError(403, 'Embedding is turned off for this video.', { access: 'noembed' });
    }
    const user = access.requireAccess(video, req);
    if (what === 'GET ') {
      const viewer = identify(req, user);
      const view = { ...(await watchView(video, user)), ...engagement.watchExtras(video, viewer), ...sharing.watchExtras(video, user, baseUrl(req)) };
      return ok(view, 200, viewer.setCookie ? { 'Set-Cookie': viewer.setCookie } : undefined);
    }
    if (what === 'POST cta') return answer(await sharing.clickRoute(req, video, user));
    if (what === 'GET documents') return answer(await documents.readRoute(video, user));
    return answer(await engagement.watchRoute(req, url, video, rest));
  }

  // ---- signed in
  const user = auth.requireUser(req);
  const isOwner = user.role === 'owner';

  if (route === 'GET /me') return ok({ user: auth.publicUser(user), settings: library.settingsOf(user), extension: auth.extensionStatus(user) });
  if (route === 'PATCH /me') return ok({ settings: library.changeSettings(user, await readJson(req)) });

  if (route === 'POST /me/password') {
    const body = await readJson(req);
    await auth.changePassword(user, body.current, body.next, req);
    auth.endOtherSessions(user, req);
    return ok();
  }

  if (route === 'GET /members') {
    return ok({
      members: auth.listUsers().map((member) => ({
        id: member.id,
        name: member.name,
        role: member.role,
        videos: get("SELECT COUNT(*) AS n FROM videos WHERE owner_id = ? AND status != 'uploading'", member.id).n,
      })),
    });
  }

  if (route === 'POST /invites') {
    if (!isOwner) throw new HttpError(403, 'Only the owner can invite people.');
    const invite = auth.createInvite(user);
    return ok({ url: `${baseUrl(req)}/join/${invite.code}`, expiresAt: invite.expiresAt }, 201);
  }

  if (parts[1] === 'members' && parts.length === 3 && method === 'DELETE') {
    if (!isOwner) throw new HttpError(403, 'Only the owner can remove people.');
    const id = Number(parts[2]);
    // Their videos move to the owner so links that were shared keep working.
    run('UPDATE videos SET owner_id = ? WHERE owner_id = ?', user.id, id);
    auth.removeUser(id);
    engagement.forgetMember(id);
    return ok();
  }

  if (route === 'GET /system') {
    const capabilities = jobs.capabilities;
    return ok({
      ffmpeg: capabilities.ffmpeg,
      ffmpegVersion: capabilities.ffmpegVersion,
      speech: capabilities.speech,
      language: capabilities.language,
      aiEnabled: config.AI_ENABLED,
      speechModel: config.WHISPER_MODEL,
      speechLanguage: config.WHISPER_LANGUAGE,
      languageModel: config.LLM_MODEL,
      shareBase: baseUrl(req),
      publicUrlSet: !!config.PUBLIC_URL,
      // Where things are on this computer, for its owner only.
      ...(isOwner && { extensionFolder: path.resolve(config.SERVER_DIR, '../extension'), desktopBubble: { ...bubble.availability(), lastError: bubble.lastFailure() } }),
    });
  }

  if (route === 'GET /videos') return ok(library.list(user, url.searchParams));

  if (parts[1] === 'folders') return answer(await library.foldersRoute(req, user, parts.slice(2)));

  if (parts[1] === 'activity') return answer(await engagement.activityRoute(req, user, parts.slice(2)));

  if (parts[1] === 'workspace') return answer(await workspace.route(req, user, parts.slice(2)));

  if (route === 'POST /videos') {
    const body = await readJson(req);
    // A file from the person's computer, or a recording from the extension.
    if (body.upload !== undefined) {
      const id = await uploads.create(user, body.upload);
      return ok({ id, watchUrl: `${baseUrl(req)}/v/${id}`, chunkBytes: MAX_CHUNK_BYTES }, 201);
    }
    const id = crypto.randomBytes(16).toString('base64url');
    const title = cleanTitle(body.title);
    const columns = workspace.newVideoColumns(user);
    await fs.mkdir(jobs.videoDir(id), { recursive: true });
    await fs.writeFile(jobs.files(id).source, '');
    run(
      `INSERT INTO videos (id, owner_id, title, title_source, created_at, status, team, visibility, comments, allow_download, allow_embed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, user.id, title || 'Recording', 'default', Date.now(), 'uploading', columns.team,
      columns.visibility, columns.comments, columns.allow_download, columns.allow_embed,
    );
    return ok({ id, watchUrl: `${baseUrl(req)}/v/${id}` }, 201);
  }

  if (route === 'POST /videos/combine') {
    const id = await combine.request(user, await readJson(req));
    return ok({ id, watchUrl: `${baseUrl(req)}/v/${id}` }, 202);
  }

  if (route === 'POST /videos/move') return ok(library.move(user, await readJson(req)));

  if (route === 'POST /videos/delete') {
    const videos = library.ownVideos(user, (await readJson(req)).ids);
    for (const video of videos) await serial(video.id, () => deleteVideo(video.id));
    return ok({ deleted: videos.length });
  }

  if (parts[1] !== 'videos' || !parts[2]) throw new HttpError(404, 'Not found');
  const id = parts[2];
  const action = parts[3] || '';

  if (action === 'chunks' && method === 'PUT') {
    const seq = Number(parts[4]);
    if (!Number.isInteger(seq) || seq < 0) throw new HttpError(400, 'Bad chunk number');
    const body = await readBody(req, MAX_CHUNK_BYTES);
    return serial(id, async () => {
      const video = ownVideo(id, user);
      if (video.status !== 'uploading') throw new HttpError(409, 'Video is already complete');
      if (seq < video.next_seq) return ok({ ok: true, duplicate: true }); // a retried request
      if (seq > video.next_seq) throw new HttpError(409, `Expected chunk ${video.next_seq}`);
      if (video.bytes + body.length > config.MAX_VIDEO_BYTES) throw new HttpError(413, 'Video is too large');
      if (jobs.isUpload(video) && video.bytes + body.length > video.upload_size) throw new HttpError(413, 'More arrived than the file holds.');
      await fs.appendFile(jobs.sourceFile(video), body);
      updateVideo(id, { next_seq: video.next_seq + 1, bytes: video.bytes + body.length });
      return ok();
    });
  }

  if (action === 'complete' && method === 'POST') {
    const body = await readJson(req);
    return serial(id, async () => {
      const video = ownVideo(id, user);
      if (video.status === 'uploading' && jobs.isUpload(video)) {
        // The file is checked in the queue; the page follows that on the video.
        await uploads.complete(video, deleteVideo);
        return ok({ ok: true, watchUrl: `${baseUrl(req)}/v/${id}` }, 202);
      }
      if (video.status === 'uploading') {
        if (!video.next_seq) throw new HttpError(409, 'No video data was uploaded');
        // Only recordings are accepted; anything else would be handed to ffmpeg as if it were one.
        if (!(await looksLikeWebm(jobs.files(id).source))) throw new HttpError(400, 'This upload is not a WebM recording.');
        const durationMs = Math.round(Number(body.durationMs)) || 0;
        if (durationMs > 0) await writeDuration(jobs.files(id).source, durationMs);
        const patch = { status: 'processing', duration_ms: Math.max(0, durationMs) };
        const title = cleanTitle(body.title);
        if (title) patch.title = title;
        updateVideo(id, patch);
        jobs.enqueue(id, 'process');
      }
      return ok({ ok: true, watchUrl: `${baseUrl(req)}/v/${id}` });
    });
  }

  if (!action && method === 'PATCH') {
    const body = await readJson(req);
    const video = ownVideo(id, user);
    const patch = {};
    if (typeof body.title === 'string') {
      const title = cleanTitle(body.title);
      if (!title) throw new HttpError(400, 'A title cannot be empty.');
      if (title !== video.title) Object.assign(patch, { title, title_source: 'user' });
    }
    if (typeof body.summary === 'string') patch.summary = cleanText(body.summary, 4000);
    if (body.comments !== undefined) {
      if (!COMMENT_SETTINGS.includes(body.comments)) throw new HttpError(400, 'Comments can be open to anyone, to members, or off.');
      patch.comments = body.comments;
    }
    if (body.folderId !== undefined) patch.folder_id = library.folderFor(user, body.folderId);
    Object.assign(patch, await sharing.changes(video, body));
    updateVideo(id, patch);
    return ok();
  }

  if (!action && method === 'DELETE') {
    return serial(id, async () => {
      ownVideo(id, user);
      await deleteVideo(id);
      return ok();
    });
  }

  if (action === 'insights' && method === 'GET') {
    const video = ownVideo(id, user);
    return ok({ ...insights(video), cta: sharing.clickStats(video) });
  }

  if (action === 'thumbnail') return serial(id, async () => answer(await thumbnails.route(req, ownVideo(id, user))));

  if (action === 'edit') return answer(await editing.route(req, url, ownVideo(id, user)));

  if (action === 'transcript' && method === 'PATCH') return serial(id, async () => answer(await fixRoute(req, ownVideo(id, user))));

  if (action === 'documents') return answer(await documents.ownerRoute(req, ownVideo(id, user), user, parts.slice(4), `${baseUrl(req)}/v/${id}`));

  if (action === 'regenerate' && method === 'POST') {
    const video = ownVideo(id, user);
    const { language } = await readJson(req);
    // The spoken language can be chosen at the same time: a language code, or null for the server's setting.
    if (language !== undefined && language !== null && !languageName(language)) throw new HttpError(400, 'Choose one of the languages in the list.');
    if (!jobs.capabilities.speech) throw new HttpError(409, 'AI features are turned off on this server.');
    if (video.status !== 'ready') throw new HttpError(409, 'This video is still being processed.');
    if (language !== undefined) updateVideo(id, language ? { language, language_source: 'user' } : { language_source: '' });
    setStep(id, 'transcript', { state: 'waiting' });
    setStep(id, 'describe', { state: jobs.capabilities.language ? 'waiting' : 'off' });
    jobs.enqueue(id, 'ai');
    return ok({ ok: true }, 202);
  }

  throw new HttpError(404, 'Not found');
}

// ------------------------------------------------------------------- pages ---

const PAGES = {
  '/': 'library.html', '/login': 'auth.html', '/setup': 'auth.html', '/settings': 'settings.html', '/activity': 'activity.html', '/connect': 'connect.html',
};
const ASSET = /^[a-z0-9-]+\.(css|js|svg|png)$/;

async function page(res, method, name, replacements = {}, headers = PAGE_HEADERS) {
  const template = await fs.readFile(path.join(config.WEB_DIR, name), 'utf8');
  const values = { ...workspace.pageParts(), ...replacements };
  // One pass, so that text put in (a title, the workspace's name) is never read again for more placeholders.
  const html = template.replace(/__[A-Z_]+__/g, (key) => values[key] ?? key);
  res.writeHead(200, headers);
  res.end(method === 'HEAD' ? undefined : html);
}

async function routeRequest(req, res) {
  const url = new URL(req.url, 'http://local');
  const parts = url.pathname.split('/').filter(Boolean);
  const { method } = req;

  if (parts[0] === 'api') {
    if (method === 'OPTIONS') {
      res.writeHead(204, API_HEADERS);
      return res.end();
    }
    return api(req, res, url, parts);
  }

  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');

  if (parts[0] === 'media' && parts.length === 3) return mediaRoute(req, res, url, findVideo(parts[1]), parts[2]);

  // The workspace's colour and logo are made by the server; everything else under /assets is a file of server/web.
  if (parts[0] === 'assets' && parts.length === 2 && ['brand.css', 'logo.png'].includes(parts[1])) return workspace.asset(req, res, url, parts[1]);

  if (parts[0] === 'assets' && parts.length === 2 && ASSET.test(parts[1])) {
    return sendFile(req, res, path.join(config.WEB_DIR, parts[1]), { 'Cache-Control': 'no-cache' });
  }

  // Both pages are the same for every visitor, so they only name a video that anyone with the link can watch.
  if (parts[0] === 'v' && parts.length === 2) {
    const head = sharing.pageHead(findVideo(parts[1]), baseUrl(req));
    return page(res, method, 'watch.html', { __TITLE__: escapeHtml(head.title || workspace.current().name || 'Video'), __HEAD__: head.tags });
  }

  if (parts[0] === 'embed' && parts.length === 2) {
    const head = sharing.pageHead(findVideo(parts[1]), baseUrl(req));
    return page(res, method, 'embed.html', { __TITLE__: escapeHtml(head.title || workspace.current().name || 'Video') }, EMBED_HEADERS);
  }

  if (parts[0] === 'join' && parts.length === 2) return page(res, method, 'auth.html');
  if (PAGES[url.pathname]) return page(res, method, PAGES[url.pathname]);

  throw new HttpError(404, 'Not found');
}

const server = http.createServer((req, res) => {
  routeRequest(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) console.error(error);
    if (res.headersSent) return res.destroy();
    if (req.url.startsWith('/api/')) return sendJson(res, status, { error: status === 500 ? 'Server error' : error.message, ...error.details });
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return res.end(status === 404 ? 'This page or video does not exist, or was deleted.' : 'Something went wrong.');
  });
});

// Uploads that were abandoned mid-recording are cleared after a day.
async function sweep() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const { id } of all("SELECT id FROM videos WHERE status = 'uploading' AND created_at < ?", cutoff)) await deleteVideo(id);
}
setInterval(() => sweep().catch(() => {}), 60 * 60 * 1000).unref();

server.listen(config.PORT, config.HOST, () => {
  const local = `http://localhost:${config.PORT}`;
  const capabilities = jobs.capabilities;
  console.log(`Tapecast is running at ${local}`);
  if (config.PUBLIC_URL) console.log(`Share links start with ${config.PUBLIC_URL}/v/`);
  console.log(`Data folder: ${config.DATA_DIR}`);
  console.log(`MP4 conversion and editing: ${capabilities.ffmpeg ? 'on' : 'OFF (ffmpeg not found; run npm install or install ffmpeg)'}`);
  console.log(`Transcripts: ${capabilities.speech ? `on (${config.WHISPER_MODEL}, language ${config.WHISPER_LANGUAGE})` : 'off'}`);
  console.log(`Titles, summaries, chapters, documents: ${capabilities.language ? `on (${config.LLM_MODEL})` : 'off'}`);
  const code = auth.getSetupCode();
  if (code) {
    console.log('');
    console.log('First run. Create the owner account here:');
    console.log(`  ${local}/setup?code=${code}`);
  }
  jobs.resumeUnfinished();
  documents.resumeUnfinished();
  sweep().catch(() => {});
});

function shutdown() {
  jobs.stop();
  bubble.closeAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
