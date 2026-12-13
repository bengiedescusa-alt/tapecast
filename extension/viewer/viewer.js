import { formatBytes, formatClock, isActive, loadSettings, send } from '../lib/common.js';
import * as db from '../lib/db.js';
import { setWebmDuration } from '../lib/webm.js';
import { Uploader, describeUploadError } from '../lib/uploader.js';

const $ = (id) => document.getElementById(id);
const video = $('video');

let recordings = [];
let selected = null;
let objectUrl = null;
let settings = await loadSettings();

function describe(recording) {
  const date = new Date(recording.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const length = recording.durationMs ? formatClock(recording.durationMs) : '';
  const state = recording.status === 'recording' ? 'recording now' : recording.status === 'recovered' ? 'recovered' : '';
  return [date, length, state].filter(Boolean).join(' · ');
}

function renderList() {
  const list = $('list');
  list.replaceChildren();
  for (const recording of recordings) {
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = recording.title;
    const sub = document.createElement('span');
    sub.className = 'sub';
    sub.textContent = describe(recording);
    const button = document.createElement('button');
    button.type = 'button';
    button.append(name, sub);
    button.setAttribute('aria-current', String(recording.id === selected?.id));
    button.addEventListener('click', () => select(recording.id));
    const item = document.createElement('li');
    item.append(button);
    list.append(item);
  }
  $('list-empty').hidden = recordings.length > 0;
  $('empty').hidden = recordings.length > 0;
  $('detail').hidden = !selected;
}

function renderDetail() {
  if (!selected) return;
  $('title').value = selected.title;
  const bits = [
    new Date(selected.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
    selected.durationMs ? formatClock(selected.durationMs) : null,
    selected.size ? formatBytes(selected.size) : null,
    'WebM',
  ];
  $('meta').textContent = bits.filter(Boolean).join(' · ');

  const notices = [];
  if (selected.status === 'recording') notices.push('This recording is still in progress.');
  if (selected.status === 'recovered') notices.push('This recording was interrupted. Everything captured before that was kept.');
  if (selected.storageError) notices.push('Part of this recording could not be written to disk and may be missing.');
  if (selected.uploadError && !selected.shareUrl) notices.push(`Upload did not finish: ${selected.uploadError}`);
  $('notice').hidden = notices.length === 0;
  $('notice').textContent = notices.join(' ');

  $('share').hidden = !selected.shareUrl;
  $('link').value = selected.shareUrl || '';
  if (selected.shareUrl) $('open').href = selected.shareUrl;
  $('copy').textContent = 'Copy link';
  $('upload').hidden = !!selected.shareUrl || !settings.serverUrl || !settings.serverToken || selected.status === 'recording';
  $('progress').textContent = '';
}

async function loadVideo(recording) {
  const blob = await db.getRecordingBlob(recording.id, recording.mimeType);
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(blob);
  video.src = objectUrl;
  const slug = recording.title.replace(/[^\p{L}\p{N} _.-]+/gu, '').trim().slice(0, 80) || 'recording';
  $('download').href = objectUrl;
  $('download').download = `${slug}.webm`;
  return blob;
}

/** An interrupted recording has no length in its header. Measure it and write it in. */
async function repairDuration(recording) {
  if (!Number.isFinite(video.duration)) {
    await new Promise((resolve) => {
      const finish = () => {
        if (!Number.isFinite(video.duration)) return;
        video.removeEventListener('durationchange', finish);
        resolve();
      };
      video.addEventListener('durationchange', finish);
      video.currentTime = 1e9; // makes the browser read to the end and learn the length
      setTimeout(resolve, 15_000);
    });
  }
  if (!Number.isFinite(video.duration) || selected?.id !== recording.id) return;
  const durationMs = Math.round(video.duration * 1000);
  const first = await db.getChunk(recording.id, 0);
  const fixed = setWebmDuration(new Uint8Array(await first.arrayBuffer()), durationMs);
  if (fixed.patched) await db.putChunk(recording.id, 0, new Blob([fixed.bytes], { type: first.type }));
  const blob = await db.getRecordingBlob(recording.id, recording.mimeType);
  Object.assign(recording, await db.updateRecording(recording.id, { durationMs, size: blob.size }));
  if (selected?.id === recording.id) {
    await loadVideo(recording);
    renderDetail();
    renderList();
  }
}

/** The server names a recording from what was said in it; show that name here too. */
async function adoptServerTitle(recording) {
  if (!recording.remoteId || !settings.serverUrl || recording.titleFromServer) return;
  try {
    // A video that is not open to everyone with the link only answers its owner, so the sign-in goes along.
    const headers = settings.serverToken ? { Authorization: `Bearer ${settings.serverToken}` } : {};
    const response = await fetch(`${settings.serverUrl}/api/watch/${recording.remoteId}`, { headers, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return;
    const remote = await response.json();
    if (remote.titleSource !== 'ai' || !remote.title || remote.title === recording.title) return;
    Object.assign(recording, await db.updateRecording(recording.id, { title: remote.title, titleFromServer: true }));
    renderList();
    if (selected?.id === recording.id) $('title').value = recording.title;
  } catch {
    // The server is optional; the local title stays.
  }
}

async function select(id) {
  selected = recordings.find((recording) => recording.id === id) || null;
  renderList();
  renderDetail();
  if (!selected) return;
  void adoptServerTitle(selected);
  history.replaceState(null, '', `?id=${encodeURIComponent(id)}`);
  const recording = selected;
  await loadVideo(recording);
  if (!recording.durationMs && recording.status !== 'recording') {
    video.addEventListener('loadedmetadata', () => repairDuration(recording), { once: true });
  }
}

async function patchSelected(patch) {
  Object.assign(selected, await db.updateRecording(selected.id, patch));
}

$('title').addEventListener('change', async () => {
  const title = $('title').value.trim() || selected.title;
  $('title').value = title;
  await patchSelected({ title, titleFromServer: true });
  renderList();
  if (selected.remoteId && settings.serverUrl) {
    new Uploader(settings.serverUrl, settings.serverToken)
      .request('PATCH', `/api/videos/${selected.remoteId}`, JSON.stringify({ title }), 'application/json')
      .catch(() => {});
  }
});

$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(selected.shareUrl);
    $('copy').textContent = 'Copied';
  } catch {
    $('link').select();
  }
});

$('upload').addEventListener('click', async () => {
  const recording = selected;
  $('upload').disabled = true;
  $('progress').textContent = 'Uploading…';
  try {
    const uploader = new Uploader(settings.serverUrl, settings.serverToken);
    uploader.begin({ title: recording.title, mimeType: recording.mimeType });
    for (const chunk of await db.getChunks(recording.id)) uploader.enqueue(chunk);
    const shareUrl = await uploader.complete({ durationMs: recording.durationMs, title: recording.title });
    Object.assign(
      recording,
      await db.updateRecording(recording.id, { shareUrl, remoteId: uploader.video.id, uploadError: null }),
    );
  } catch (error) {
    $('progress').textContent = describeUploadError(error);
    $('upload').disabled = false;
    return;
  }
  $('upload').disabled = false;
  if (selected?.id === recording.id) renderDetail();
});

$('delete').addEventListener('click', async () => {
  const recording = selected;
  const shared = recording.shareUrl ? ' Its share link will stop working.' : '';
  if (!confirm(`Delete "${recording.title}"?${shared}`)) return;
  if (recording.remoteId && settings.serverUrl) {
    await new Uploader(settings.serverUrl, settings.serverToken)
      .request('DELETE', `/api/videos/${recording.remoteId}`)
      .catch(() => {});
  }
  await db.deleteRecording(recording.id);
  recordings = recordings.filter((item) => item.id !== recording.id);
  video.removeAttribute('src');
  video.load();
  if (recordings.length) await select(recordings[0].id);
  else {
    selected = null;
    renderList();
  }
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area === 'local' && changes.settings) {
    settings = await loadSettings();
    renderDetail();
  }
});

async function init() {
  recordings = await db.listRecordings();
  const state = await send({ type: 'get-state' }).catch(() => null);
  if (!isActive(state?.session)) {
    // Takes still marked "recording" with nobody recording were interrupted.
    for (const recording of [...recordings]) {
      if (recording.status !== 'recording') continue;
      const first = await db.getChunk(recording.id, 0);
      if (first) Object.assign(recording, await db.updateRecording(recording.id, { status: 'recovered' }));
      else {
        await db.deleteRecording(recording.id);
        recordings = recordings.filter((item) => item.id !== recording.id);
      }
    }
  }
  const wanted = new URLSearchParams(location.search).get('id');
  const first = recordings.find((recording) => recording.id === wanted) || recordings[0];
  if (first) await select(first.id);
  else renderList();
}

init();
