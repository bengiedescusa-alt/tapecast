// A video's thumbnail. The automatic one (thumb.jpg) is made again whenever the
// video is converted, edited or restored. A thumbnail the owner chose lives in
// its own file (poster.jpg), so none of that replaces it.

import { promises as fs } from 'node:fs';
import { getVideo, updateVideo } from './db.mjs';
import { HttpError, readBody, readJson } from './http.mjs';
import * as jobs from './jobs.mjs';
import * as media from './media.mjs';

const MAX_UPLOAD_BYTES = 5 * 1024 ** 2;
const AUTO_WIDTH = 640; // what media.thumbnail() makes

const exists = (file) => fs.access(file).then(() => true, () => false);

/** The file to serve as this video's thumbnail. */
export function thumbFile(video) {
  const file = jobs.files(video.id);
  return video.thumb_custom ? file.poster : file.thumb;
}

/** The part of a thumbnail's address that changes when the picture does, so nothing shows a stale copy. */
export const thumbVersion = (video) => (video.thumb_rev ? `${video.version}.${video.thumb_rev}` : String(video.version));

/** Width and height of the thumbnail, for sites that ask before loading it. */
export function thumbSize(video) {
  if (video.thumb_custom && video.thumb_width) return { width: video.thumb_width, height: video.thumb_height };
  if (!video.width || !video.height) return null;
  return { width: AUTO_WIDTH, height: Math.round((AUTO_WIDTH * video.height) / video.width / 2) * 2 };
}

/** Which of the three accepted picture formats a file is, going by its first bytes; null for anything else. */
export function sniff(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

/** Puts a finished JPEG in place as the chosen thumbnail. */
async function adopt(video, made) {
  const file = jobs.files(video.id);
  const size = await media.probe(made);
  await fs.rename(made, file.poster);
  const latest = getVideo(video.id);
  if (!latest) return;
  updateVideo(video.id, { thumb_custom: true, thumb_rev: latest.thumb_rev + 1, thumb_width: size.width, thumb_height: size.height });
}

/** Uses the frame shown at `at` seconds of the video as it is now, cuts included. */
async function fromFrame(video, at) {
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) throw new HttpError(400, 'That is not a time in this video.');
  const file = jobs.files(video.id);
  const candidates = [jobs.currentMp4(video), jobs.sourceFile(video)];
  const source = (await exists(candidates[0])) ? candidates[0] : candidates[1];
  // The very end has no frame to grab, so stay a little inside the video.
  const length = video.duration_ms / 1000;
  const moment = length ? Math.min(at, Math.max(0, length - 0.2)) : at;
  const made = `${file.poster}.tmp`;
  try {
    if (!(await media.frameAt(source, made, moment))) throw new HttpError(409, 'No picture could be taken from that moment. Try another one.');
    await adopt(video, made);
  } finally {
    await fs.rm(made, { force: true });
  }
}

/** Reads the uploaded file, refusing one that is too big in words a person can act on. */
async function readUpload(req) {
  try {
    return await readBody(req, MAX_UPLOAD_BYTES);
  } catch (error) {
    throw error.status === 413 ? new HttpError(413, 'Pictures can be at most 5 MB.') : error;
  }
}

/** Uses an uploaded JPEG, PNG or WebP picture. */
async function fromUpload(video, bytes) {
  const format = sniff(bytes);
  const refuse = () => new HttpError(400, 'That file is not a JPEG, PNG or WebP picture.');
  if (!format) throw refuse();
  const file = jobs.files(video.id);
  const upload = `${file.poster}.upload`;
  const made = `${file.poster}.tmp`;
  await fs.writeFile(upload, bytes);
  try {
    if (!(await media.imageToJpeg(upload, made, format))) throw refuse();
    await adopt(video, made);
  } finally {
    await fs.rm(upload, { force: true });
    await fs.rm(made, { force: true });
  }
}

/** Goes back to the automatic thumbnail. */
async function restore(video) {
  await fs.rm(jobs.files(video.id).poster, { force: true });
  updateVideo(video.id, { thumb_custom: false, thumb_rev: video.thumb_rev + 1, thumb_width: 0, thumb_height: 0 });
}

/**
 * /api/videos/:id/thumbnail, for the video's owner (checked by the caller).
 *   POST with JSON { at: seconds }   use that frame
 *   POST with a picture as the body  use that picture
 *   DELETE                           back to the automatic one
 */
export async function route(req, video) {
  if (!jobs.capabilities.ffmpeg) throw new HttpError(409, 'Thumbnails need ffmpeg on the server.');
  if (req.method === 'DELETE') await restore(video);
  else if (req.method !== 'POST') throw new HttpError(404, 'Not found');
  else if (/^application\/json\b/i.test(req.headers['content-type'] || '')) await fromFrame(video, (await readJson(req)).at);
  else await fromUpload(video, await readUpload(req));
  return { body: { ok: true } };
}
