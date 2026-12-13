// /media/:id/<name>: the files of a video. Everything here is behind the same
// check of who can watch (access.mjs); the download also has its own switch.

import path from 'node:path';
import { promises as fs } from 'node:fs';
import * as access from './access.mjs';
import { buildCues, remapWords, toSrt, toText, toVtt } from './edits.mjs';
import { HttpError, attachment, sendFile } from './http.mjs';
import * as jobs from './jobs.mjs';
import { thumbFile } from './thumbnails.mjs';

const LONG_CACHE = { 'Cache-Control': 'private, max-age=31536000, immutable' };
// Addresses of protected videos change every hour, so there is no use keeping their files longer.
const SHORT_CACHE = { 'Cache-Control': 'private, max-age=3600' };

const exists = (file) => fs.access(file).then(() => true, () => false);

/** The words of a video as they are after its cuts, with the owner's corrections to the wording. */
export async function effectiveWords(video) {
  return remapWords(await jobs.readWords(video.id), video.edit?.cuts || []);
}

/** What the addresses of captions and transcript files carry, so that they change when the cut or the wording does. */
export const textVersion = (video) => (video.text_rev ? `${video.version}.${video.text_rev}` : String(video.version));

/** A file name made from the video's title, safe on any computer. */
function fileName(video, extension) {
  const base = video.title.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'recording';
  return `${base}.${extension}`;
}

/** The extension the original carries: the uploaded file's own, when it fits what the file turned out to be. */
function originalExtension(video) {
  if (!jobs.isUpload(video)) return 'webm';
  const own = path.extname(video.upload_name).slice(1).toLowerCase();
  const fitting = jobs.UPLOAD_EXTENSIONS[video.source_kind] || [];
  return fitting.includes(own) ? own : video.source_kind;
}

const TEXTS = {
  'captions.vtt': { type: 'text/vtt', write: toVtt },
  'transcript.srt': { type: 'application/x-subrip', write: toSrt, extension: 'srt' },
  'transcript.txt': { type: 'text/plain', write: toText, extension: 'txt' },
};

/** Captions for the player, and the transcript as files to keep. */
async function sendText(req, res, video, name, cache) {
  const words = await effectiveWords(video);
  if (!words.length) throw new HttpError(404, 'Not found');
  const { type, write, extension } = TEXTS[name];
  const headers = { 'Content-Type': `${type}; charset=utf-8`, 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', ...cache };
  if (extension) headers['Content-Disposition'] = attachment(fileName(video, extension));
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : write(buildCues(words)));
}

export async function mediaRoute(req, res, url, video, name) {
  access.requireMedia(video, req, url);
  const file = jobs.files(video.id);
  const versioned = url.searchParams.has('v') && video.status !== 'uploading';
  const cache = !versioned ? {} : video.visibility === 'link' ? LONG_CACHE : SHORT_CACHE;
  const mp4 = jobs.currentMp4(video);

  if (name === 'video.mp4') return sendFile(req, res, mp4, cache);
  if (name === 'source.webm') return sendFile(req, res, file.source, cache);
  if (name === 'thumb.jpg') return sendFile(req, res, thumbFile(video), cache);
  if (TEXTS[name]) return sendText(req, res, video, name, cache);
  if (name === 'download') {
    // The switch is for viewers; the person who recorded the video can always have the file.
    if (!video.allow_download && !access.isOwner(video, req)) throw new HttpError(403, 'Downloading is turned off for this video.');
    // A video that could not be converted is handed over as it was sent: a recording as WebM, an uploaded file as it came.
    if (await exists(mp4)) return sendFile(req, res, mp4, { 'Content-Disposition': attachment(fileName(video, 'mp4')) });
    if (!jobs.hasOriginal(video)) throw new HttpError(404, 'Not found');
    return sendFile(req, res, jobs.sourceFile(video), { 'Content-Disposition': attachment(fileName(video, originalExtension(video))) });
  }
  throw new HttpError(404, 'Not found');
}
