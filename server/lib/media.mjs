// Everything that shells out to ffmpeg: reading file details, MP4 conversion,
// thumbnails, audio extraction, pause detection, applying cuts and joining clips.

import { execFile, spawn } from 'node:child_process';
import { promises as fs, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';

let ffmpeg = null; // { path, major }

async function tryBinary(binary) {
  return new Promise((resolve) => {
    const child = spawn(binary, ['-version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (data) => (out += data));
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const version = /ffmpeg version n?(\d+)/.exec(out);
      return resolve({ path: binary, major: version ? Number(version[1]) : 0, banner: out.split('\n')[0] });
    });
  });
}

/** Finds ffmpeg: the one on PATH first, then the copy installed with `npm install`. */
export async function findFfmpeg() {
  if (ffmpeg) return ffmpeg;
  ffmpeg = await tryBinary(process.env.FFMPEG_PATH || 'ffmpeg');
  if (!ffmpeg) {
    try {
      const bundled = (await import('ffmpeg-static')).default;
      if (bundled) ffmpeg = await tryBinary(bundled);
    } catch {
      ffmpeg = null;
    }
  }
  return ffmpeg;
}

const running = new Map(); // child -> its arguments
export function stopAll() {
  for (const child of running.keys()) child.kill('SIGKILL');
}

/** Stops the runs that write into a folder (or read from it, for runs that write nothing). */
export function stopWithin(dir) {
  for (const [child, args] of running) if (String(args[args.length - 1]).startsWith(dir + path.sep)) child.kill('SIGKILL');
}

// ffmpeg does not stop when the server is killed outright (a crash, kill -9),
// and would go on writing files that the next start works on again. So while
// it runs, each one is noted in a file with the last thing on its command
// line, which is unique to that run; the next start stops those still going.
const LEDGER = path.join(DATA_DIR, 'ffmpeg-running.json');
const noted = new Map(); // pid -> the last argument

function writeLedger() {
  try {
    writeFileSync(LEDGER, JSON.stringify([...noted]));
  } catch {
    // Without the note, a run cut short by a crash is still never put in place; it only goes on using the processor.
  }
}

/** The full command line of a running process; '' when it is gone or cannot be read. */
function commandOf(pid) {
  return new Promise((resolve) => {
    execFile('ps', ['-ww', '-o', 'args=', '-p', String(pid)], (error, stdout) => resolve(error ? '' : String(stdout)));
  });
}

/** Stops the ffmpeg runs a server that was killed outright left behind. Call before resuming work. */
export async function stopLeftovers() {
  let entries = [];
  try {
    entries = JSON.parse(await fs.readFile(LEDGER, 'utf8'));
  } catch {
    return;
  }
  for (const [pid, last] of entries) {
    // The process id may belong to something else by now; only the same ffmpeg run is stopped.
    const command = await commandOf(pid);
    if (!command.includes('ffmpeg') || !command.includes(last)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // It ended on its own in the meantime.
    }
  }
  await fs.rm(LEDGER, { force: true });
}

/** Runs ffmpeg and resolves with what it wrote to stderr. onTime gets the output position in seconds. */
async function run(args, { timeoutMs = 6 * 60 * 60 * 1000, onTime } = {}) {
  const binary = await findFfmpeg();
  if (!binary) throw new Error('ffmpeg is not installed');
  return new Promise((resolve, reject) => {
    const child = spawn(binary.path, ['-hide_banner', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    running.set(child, args);
    if (child.pid) {
      noted.set(child.pid, args[args.length - 1]);
      writeLedger();
    }
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    // Progress comes as lines; a chunk can hold several reports or end halfway through a line, so every whole line is read.
    let pending = '';
    const progress = (line) => {
      const match = /^out_time_(?:us|ms)=(\d+)\s*$/.exec(line);
      if (match) onTime(Number(match[1]) / 1e6);
    };
    child.stdout.on('data', (data) => {
      if (!onTime) return;
      const lines = (pending + data).split('\n');
      pending = lines.pop();
      lines.forEach(progress);
    });
    child.stderr.on('data', (data) => {
      stderr += data;
      if (stderr.length > 400_000) stderr = stderr.slice(-200_000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (onTime && pending) progress(pending);
      clearTimeout(timer);
      running.delete(child);
      if (noted.delete(child.pid)) writeLedger();
      resolve({ code, stderr });
    });
  });
}

/**
 * The arguments that open a file for reading. Only local files may be opened,
 * so nothing in a file can send ffmpeg to the network. A file someone sent is
 * always read as the one container its name says, which the server checked
 * against its first bytes: a recording (.webm) or an uploaded Matroska file
 * (.mkv) as Matroska/WebM, an uploaded MP4 or QuickTime file (.mov) as
 * QuickTime, without following references to other files. Left to guess,
 * ffmpeg would also take a playlist or manifest that names other files on this
 * computer. Every other input is a file this server wrote itself.
 */
const READ_AS = {
  '.webm': ['-f', 'matroska'],
  '.mkv': ['-f', 'matroska'],
  '.mov': ['-f', 'mov', '-enable_drefs', '0'],
};
function input(file) {
  // A file still arriving has not been checked at all, so it is never opened.
  if (path.extname(file) === '.part') throw new Error('This upload has not finished yet.');
  return ['-protocol_whitelist', 'file', ...(READ_AS[path.extname(file)] || []), '-i', file];
}

async function mustRun(args, options) {
  const result = await run(args, options);
  if (result.code !== 0) {
    const reason = result.stderr.trim().split('\n').slice(-3).join(' | ');
    throw new Error(`ffmpeg failed: ${reason || `exit ${result.code}`}`);
  }
  return result;
}

/** Length, picture size and whether there is sound. The length can be 0 for a file with no header length. */
export async function probe(file) {
  const { stderr } = await run(input(file));
  const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  // A cover picture stored with the sound is not a video.
  const pictures = stderr.split('\n').filter((line) => /^\s*Stream #\d+:\d+.*: Video: /.test(line) && !line.includes('(attached pic)'));
  const video = pictures.map((line) => /: Video: .*?\b(\d{2,5})x(\d{2,5})\b/.exec(line)).find(Boolean);
  return {
    duration: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : 0,
    width: video ? Number(video[1]) : 0,
    height: video ? Number(video[2]) : 0,
    hasVideo: !!video,
    hasAudio: /Stream #\d+:\d+.*: Audio:/.test(stderr),
  };
}

/**
 * How long a file's picture and sound run, read to the end without decoding:
 * the header may say less, or nothing. 0 when nothing could be read. `scratch`
 * names a file in the video's folder (nothing is written to it), so deleting
 * the video stops the run.
 */
export async function measure(file, scratch) {
  let seconds = 0;
  // Without the threshold, ffmpeg takes a jump of more than 30 hours between two frames for a mistake and hides it.
  const result = await run(['-dts_error_threshold', '1e9', ...input(file), '-map', '0:V:0', '-map', '0:a:0?', '-c', 'copy', '-f', 'null', '-progress', 'pipe:1', '-nostats', scratch], {
    timeoutMs: 10 * 60 * 1000,
    onTime: (time) => {
      seconds = Math.max(seconds, time);
    },
  });
  return result.code === 0 ? seconds : 0;
}

/** True when the first picture of a file can be decoded: for a file someone sent, before anything else is done with it. */
export async function decodes(file, scratch) {
  try {
    const result = await run(['-y', ...input(file), '-map', '0:V:0', '-frames:v', '1', '-an', '-f', 'mjpeg', scratch], { timeoutMs: 60_000 });
    const stat = await fs.stat(scratch).catch(() => null);
    return result.code === 0 && !!stat?.size;
  } finally {
    await fs.rm(scratch, { force: true });
  }
}

const VIDEO_OUT = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'];
const AUDIO_OUT = ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2'];
const MP4_OUT = ['-movflags', '+faststart', '-progress', 'pipe:1', '-nostats'];
const EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';

// Every render stops at the length it was checked to have, with a little to spare, whatever the file says in between.
const upTo = (seconds) => (Number.isFinite(seconds) && seconds > 0 ? ['-t', (seconds + 2).toFixed(3)] : []);

/** Converts a recording to an MP4 that plays everywhere and seeks instantly. `maxSeconds` is the length it was measured to have. */
export async function toMp4(source, target, { hasAudio, maxSeconds, onTime }) {
  await mustRun(
    [
      '-y', ...input(source), '-map', '0:V:0', ...(hasAudio ? ['-map', '0:a:0'] : []),
      '-vf', `fps=30,${EVEN}`, ...VIDEO_OUT, ...(hasAudio ? AUDIO_OUT : ['-an']), ...MP4_OUT, ...upTo(maxSeconds), target,
    ],
    { onTime },
  );
}

/**
 * Writes an MP4 holding only the given ranges of the recording, joined together.
 * kept: [[start, end], ...] in seconds.
 */
export async function toEditedMp4(source, target, { kept, hasAudio, onTime, scratchFile }) {
  const parts = [];
  const labels = [];
  kept.forEach(([start, end], index) => {
    parts.push(`[0:v:0]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[v${index}]`);
    labels.push(`[v${index}]`);
    if (hasAudio) {
      // A few milliseconds of fade on each side of a join hides the click.
      const length = end - start;
      const fade = Math.min(0.012, length / 4).toFixed(4);
      parts.push(
        `[0:a:0]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS,` +
          `afade=t=in:st=0:d=${fade},afade=t=out:st=${Math.max(0, length - Number(fade)).toFixed(4)}:d=${fade}[a${index}]`,
      );
      labels.push(`[a${index}]`);
    }
  });
  parts.push(`${labels.join('')}concat=n=${kept.length}:v=1:a=${hasAudio ? 1 : 0}[vc]${hasAudio ? '[ac]' : ''}`);
  parts.push(`[vc]fps=30,${EVEN}[vout]`);
  try {
    await mustRun(
      [
        '-y', ...input(source), ...(await graphArgs(parts.join(';\n'), scratchFile)), '-map', '[vout]', ...(hasAudio ? ['-map', '[ac]'] : []),
        ...VIDEO_OUT, ...(hasAudio ? AUDIO_OUT : ['-an']), ...MP4_OUT, ...upTo(kept.reduce((sum, [start, end]) => sum + (end - start), 0)), target,
      ],
      { onTime },
    );
  } finally {
    await fs.rm(scratchFile, { force: true });
  }
}

/** The arguments that hand ffmpeg a filter graph. Long graphs go through a file; the option for that was renamed in ffmpeg 7. */
async function graphArgs(graph, scratchFile) {
  if (graph.length <= 6000) return ['-filter_complex', graph];
  await fs.writeFile(scratchFile, graph);
  const binary = await findFfmpeg();
  return binary.major >= 7 ? ['-/filter_complex', scratchFile] : ['-filter_complex_script', scratchFile];
}

/**
 * Joins clips, one after the other, into one MP4.
 * clips: [{ file, duration, hasAudio }, ...]; size: { width, height } of the result.
 * Every picture is fitted inside that size and padded with black, at 30 frames
 * a second; every sound is brought to the same format, and a clip without
 * sound gets silence, so the pieces line up. With no sound in any clip the
 * result has none.
 */
export async function joinToMp4(clips, target, { size, onTime, scratchFile }) {
  const hasAudio = clips.some((clip) => clip.hasAudio);
  const { width, height } = size;
  const parts = [];
  const labels = [];
  clips.forEach((clip, index) => {
    parts.push(
      `[${index}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v${index}]`,
    );
    labels.push(`[v${index}]`);
    if (!hasAudio) return;
    const sound = clip.hasAudio
      ? `[${index}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS`
      : `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${clip.duration.toFixed(3)}`;
    parts.push(`${sound}[a${index}]`);
    labels.push(`[a${index}]`);
  });
  parts.push(`${labels.join('')}concat=n=${clips.length}:v=1:a=${hasAudio ? 1 : 0}[vout]${hasAudio ? '[aout]' : ''}`);
  try {
    await mustRun(
      [
        '-y', ...clips.flatMap((clip) => input(clip.file)), ...(await graphArgs(parts.join(';\n'), scratchFile)),
        '-map', '[vout]', ...(hasAudio ? ['-map', '[aout]'] : []), ...VIDEO_OUT, ...(hasAudio ? AUDIO_OUT : ['-an']), ...MP4_OUT,
        ...upTo(clips.reduce((sum, clip) => sum + clip.duration, 0)), target,
      ],
      { onTime },
    );
  } finally {
    await fs.rm(scratchFile, { force: true });
  }
}

/** Saves one representative frame as a JPEG. */
export async function thumbnail(source, target, duration) {
  const at = Math.min(Math.max(duration * 0.15, 0), 20);
  const result = await run([
    '-y', '-ss', at.toFixed(2), ...input(source), '-frames:v', '1', '-vf', 'thumbnail=30,scale=640:-2', '-q:v', '4', target,
  ]);
  if (result.code !== 0) {
    await mustRun(['-y', ...input(source), '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', target]);
  }
}

// Thumbnails people choose are at most this wide, and never scaled up.
const POSTER = "scale='min(1280,iw)':-2";
const POSTER_OUT = ['-frames:v', '1', '-vf', POSTER, '-pix_fmt', 'yuvj420p', '-map_metadata', '-1', '-q:v', '3', '-f', 'mjpeg'];
const IMAGE_READERS = { jpeg: 'jpeg_pipe', png: 'png_pipe', webp: 'webp_pipe' };
const MAX_IMAGE_PIXELS = 40_000_000;

/** Saves the frame shown at a moment of a video as a JPEG. False when there is no frame there. */
export async function frameAt(source, target, seconds) {
  const result = await run(['-y', '-ss', Math.max(0, seconds).toFixed(3), ...input(source), '-an', ...POSTER_OUT, target], { timeoutMs: 60_000 });
  const stat = await fs.stat(target).catch(() => null);
  return result.code === 0 && !!stat?.size;
}

/**
 * Decodes an uploaded picture and writes it again as a JPEG, so that only the
 * picture itself is kept: no location, camera or other details stored in the
 * file. ffmpeg is told which of the three formats to read and nothing else, so
 * a file that is not that kind of picture fails here. False when it fails.
 */
export async function imageToJpeg(source, target, format) {
  const result = await run(
    ['-y', '-f', IMAGE_READERS[format], '-max_pixels', String(MAX_IMAGE_PIXELS), '-i', source, '-an', ...POSTER_OUT, target],
    { timeoutMs: 30_000 },
  );
  const stat = await fs.stat(target).catch(() => null);
  return result.code === 0 && !!stat?.size;
}

/**
 * Decodes an uploaded logo and writes it again as a PNG that fits in the box,
 * never scaled up, keeping its transparency and nothing else stored in the
 * file. As for thumbnails, ffmpeg reads only the format it is told. False when it fails.
 */
export async function imageToPng(source, target, format, box) {
  const fit = `scale='min(${box.width},iw)':'min(${box.height},ih)':force_original_aspect_ratio=decrease`;
  const result = await run(
    [
      '-y', '-f', IMAGE_READERS[format], '-max_pixels', String(MAX_IMAGE_PIXELS), '-i', source, '-an', '-frames:v', '1', '-vf', fit,
      '-pix_fmt', 'rgba', '-map_metadata', '-1', '-c:v', 'png', '-f', 'image2', target,
    ],
    { timeoutMs: 30_000 },
  );
  const stat = await fs.stat(target).catch(() => null);
  return result.code === 0 && !!stat?.size;
}

/** Writes the sound as 16 kHz mono 32-bit float samples, the format the speech model reads. */
export async function extractSpeechAudio(source, target) {
  await mustRun(['-y', ...input(source), '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', target]);
}

/** Finds pauses. Returns [[start, end], ...] in seconds. */
export async function detectSilences(source, duration) {
  const { stderr } = await mustRun([
    ...input(source), '-vn', '-map', '0:a:0', '-af', 'silencedetect=noise=-34dB:d=0.5', '-f', 'null', '-',
  ]);
  const silences = [];
  let start = null;
  for (const line of stderr.split('\n')) {
    const begin = /silence_start: (-?[\d.]+)/.exec(line);
    const end = /silence_end: (-?[\d.]+)/.exec(line);
    if (begin) start = Math.max(0, Number(begin[1]));
    if (end && start !== null) {
      silences.push([start, Number(end[1])]);
      start = null;
    }
  }
  if (start !== null && duration > start) silences.push([start, duration]);
  return silences;
}
