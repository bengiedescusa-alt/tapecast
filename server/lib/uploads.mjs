// Video files people upload from their computer: an MP4, MOV, WebM or MKV
// file instead of a recording from the extension. The file arrives the way a
// recording does, in numbered chunks (PUT /api/videos/:id/chunks/:seq), into
// upload.part, which nothing reads while it grows.
//
//   POST /api/videos { upload: { name, size } }   starts an upload
//   POST /api/videos/:id/complete                 202: the file is checked next, in the queue
//
// The file is untrusted. Before anything else reads it, it must have arrived
// whole, start the way a QuickTime/MP4 or a Matroska/WebM file does, hold a
// picture ffmpeg can decode, and keep to the size and length limits (the
// length read from the file itself, not its header). It is kept as upload.mov
// or upload.mkv, names that make ffmpeg read it as that container and nothing
// else (media.mjs), and is converted, transcribed and summarized like a
// recording. A refused file is deleted; its video stays, failed, saying why.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MAX_VIDEO_BYTES } from './config.mjs';
import { get, getVideo, run, setStep, updateVideo } from './db.mjs';
import { clock } from './edits.mjs';
import { HttpError } from './http.mjs';
import * as jobs from './jobs.mjs';
import { limit } from './limits.mjs';
import * as media from './media.mjs';
import { cleanText, cleanTitle } from './text.mjs';
import { randomId } from './viewers.mjs';
import { newVideoColumns } from './workspace.mjs';

// Unfinished uploads per person at a time. One left behind (the page was closed) stops counting after half an hour.
const MAX_WAITING = 3;
const WAITING_MS = 30 * 60 * 1000;
const NAMED = Object.values(jobs.UPLOAD_EXTENSIONS).flat();
const NOT_A_VIDEO = 'This file is not an MP4, MOV, WebM or MKV video.';
const UNREADABLE = 'This file could not be read as a video. It may be damaged, or stored in a way this server cannot open.';

/** "4 GB", "500 MB", "90 KB": a size as people say it. */
export function sizeText(bytes) {
  const [unit, size] = [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]].find(([, step]) => bytes >= step) || ['KB', 1024];
  return `${Math.round((bytes / size) * 10) / 10} ${unit}`;
}

const extensionOf = (name) => path.extname(name).slice(1).toLowerCase();

// Cameras, phones and screen recorders name files themselves. Such a name says
// nothing about the video, so it is only a stand-in until the AI writes a title;
// any other file name was chosen by a person and is kept, like a typed title.
const MADE_BY_A_DEVICE = /\b(img|vid|mov|video|movie|pxl|dsc|dscn|dji|gopr|gh\d*|mvi|wa\d*|clip|untitled|screen ?recording|screen ?cast|screencast|recording|capture|export|output|at|am|pm|copy)\b/g;

/** Whether a file name (without its extension) looks chosen by a person rather than made by a device. */
export function nameWasChosen(base) {
  const words = base.toLowerCase().replace(/[_.\-()[\]]+/g, ' ').replace(MADE_BY_A_DEVICE, ' ');
  return (words.match(/\p{L}/gu) || []).length >= 3;
}

/** Starts an upload for POST /api/videos { upload: { name, size } }. Returns the new video's id. */
export async function create(user, upload) {
  if (!jobs.capabilities.ffmpeg) throw new HttpError(409, 'Uploading videos needs ffmpeg on the server.');
  const name = cleanText(upload?.name, 255).replace(/[\\/]+/g, ' ');
  const size = upload?.size;
  if (!name || !NAMED.includes(extensionOf(name))) throw new HttpError(400, 'Choose an MP4, MOV, WebM or MKV file.');
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, 'This file is empty.');
  if (size > MAX_VIDEO_BYTES) throw new HttpError(413, `Videos can be at most ${sizeText(MAX_VIDEO_BYTES)}. This file is ${sizeText(size)}.`);
  const waiting = get(
    "SELECT COUNT(*) AS n FROM videos WHERE owner_id = ? AND status = 'uploading' AND source_kind = 'file' AND created_at > ?",
    user.id, Date.now() - WAITING_MS,
  ).n;
  if (waiting >= MAX_WAITING) throw new HttpError(429, 'Finish or cancel your other uploads first, or try again in half an hour.');
  limit(`uploads:${user.id}`, 20, 60 * 60 * 1000, 'That is a lot of uploads in a short time. Wait a while and try again.');

  const base = name.slice(0, -(extensionOf(name).length + 1));
  const title = cleanTitle(base) || 'Video';
  const id = randomId(16);
  const columns = newVideoColumns(user);
  // The row goes in before anything is awaited, so that uploads started together each count the ones before them.
  run(
    `INSERT INTO videos (id, owner_id, title, title_source, created_at, status, source_kind, upload_name, upload_size,
       visibility, comments, allow_download, allow_embed, team)
     VALUES (?, ?, ?, ?, ?, 'uploading', 'file', ?, ?, ?, ?, ?, ?, ?)`,
    id, user.id, title, nameWasChosen(base) ? 'user' : 'default', Date.now(), name, size,
    columns.visibility, columns.comments, columns.allow_download, columns.allow_embed, columns.team,
  );
  try {
    await fs.mkdir(jobs.videoDir(id), { recursive: true });
    await fs.writeFile(jobs.files(id).part, '');
  } catch (error) {
    run('DELETE FROM videos WHERE id = ?', id);
    throw error;
  }
  return id;
}

/** Which container a file's first bytes say it is: 'mov' (QuickTime and MP4), 'mkv' (Matroska and WebM), or null. */
async function container(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), 0, 12, 0);
    if (bytesRead < 12) return null;
    if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'mkv';
    // QuickTime and MP4 files are a series of boxes; the first is almost always "ftyp", in old QuickTime files one of the others.
    if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(buffer.toString('latin1', 4, 8))) return 'mov';
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Every check a file must pass before it is converted. Returns its length in
 * seconds, or refuses. The file is renamed for its container as soon as that is
 * known, so it is only ever read as that container, also after a restart.
 */
async function inspect(video) {
  const file = jobs.files(video.id);
  let kind = video.source_kind;
  if (kind === 'file') {
    kind = await container(file.part);
    if (!kind) throw new HttpError(400, NOT_A_VIDEO);
    await fs.rename(file.part, file[kind]);
    updateVideo(video.id, { source_kind: kind });
  }
  const info = await media.probe(file[kind]);
  if (!info.hasVideo) throw new HttpError(400, info.hasAudio ? 'This file has sound but no picture.' : UNREADABLE);
  if (!(await media.decodes(file[kind], `${file.thumb}.check`))) throw new HttpError(400, UNREADABLE);
  // The header can claim any length, and a browser's WebM claims none: the file is read to its end, and the longer one counts.
  const seconds = Math.max(info.duration, await media.measure(file[kind], `${file.thumb}.measure`));
  if (!seconds) throw new HttpError(400, UNREADABLE);
  if (seconds > jobs.MAX_VIDEO_SECONDS) throw new HttpError(400, `Videos can be at most ${jobs.MAX_VIDEO_SECONDS / 3600} hours long. This one is ${clock(seconds)}.`);
  return seconds;
}

/**
 * POST /api/videos/:id/complete for an upload, run in the video's own queue.
 * Answers at once: only whether the whole file arrived is checked here (what
 * arrived of one cut short is deleted with its video). The other checks can
 * take minutes for a large file, so they are a job in the queue.
 * `remove(id)` deletes a video.
 */
export async function complete(video, remove) {
  if (video.bytes !== video.upload_size) {
    await remove(video.id);
    throw new HttpError(409, `The upload was cut short: ${sizeText(video.bytes)} of ${sizeText(video.upload_size)} arrived. Upload the file again.`);
  }
  updateVideo(video.id, { status: 'processing', steps: { check: { state: 'waiting', text: 'Waiting to check the file' } } });
  jobs.enqueue(video.id, 'check');
}

/**
 * The job that checks an uploaded file, then hands it to the pipeline. A file
 * that fails is deleted; the video stays, failed, with the reason for its owner.
 */
async function check(id) {
  const video = getVideo(id);
  if (!video || !['waiting', 'running'].includes(video.steps.check?.state)) return;
  setStep(id, 'check', { state: 'running', text: 'Checking the file' });
  try {
    const seconds = await inspect(video);
    if (!getVideo(id)) return;
    updateVideo(id, { duration_ms: Math.round(seconds * 1000) });
    setStep(id, 'check', { state: 'done' });
    jobs.enqueue(id, 'process');
  } catch (error) {
    // Cut short by the server stopping: the step stays open, and the next start checks the file again.
    if (jobs.isStopping() || !getVideo(id)) return;
    const file = jobs.files(id);
    await Promise.all([file.part, file.mov, file.mkv].map((name) => fs.rm(name, { force: true })));
    // Anything but a refusal (ffmpeg crashed, say) could name files on this computer; the owner is told plainly.
    const reason = error instanceof HttpError ? error.message : UNREADABLE;
    updateVideo(id, { status: 'failed', source_kind: 'file', steps: { check: { state: 'failed', text: reason } } });
  }
}

jobs.addJob('check', check);
