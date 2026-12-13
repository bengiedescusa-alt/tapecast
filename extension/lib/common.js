// Shared constants and small helpers for every extension page and the service worker.

export const DEFAULT_SETTINGS = {
  mode: 'screen+cam', // 'screen+cam' | 'screen' | 'cam'
  source: 'tab', // 'tab' | 'desktop'  (ignored when mode === 'cam')
  micId: 'default', // deviceId, 'default' or 'none'
  camId: 'default', // deviceId or 'default'
  quality: '720', // '720' | '1080'
  captureAudio: true, // tab / system audio
  countdown: true,
  noiseSuppression: true, // the browser's own microphone clean-up
  echoCancellation: true,
  // When the whole screen is shared, show the camera and the controls above
  // every other app: in a round bubble that the server on this computer shows.
  floatOverApps: true,
  // Where that bubble cannot be shown, use a square window of the browser's
  // own instead, which needs one more click.
  floatWindow: false,
  serverUrl: '', // address of your video server; empty keeps recordings on this computer only
  serverToken: '', // sign-in token the server issued to this browser
  serverUser: '',
};

// What the recording toolbar's tools remember. The page overlay reads and writes
// the same 'tools' key directly, because injected scripts cannot import this file.
export const DEFAULT_TOOLS = {
  clickHighlight: false, // a ring pulses where the mouse is pressed
  penColor: '#ff3b30',
  keepStrokes: false, // drawings stay until cleared instead of fading
};

// How the camera looks. A change applies at once, also while recording: the
// camera bubble, the page overlay and the recorder tab all watch the 'camera' key.
export const DEFAULT_CAMERA = {
  background: 'off', // 'off' | 'light' | 'strong': how much what is behind you is blurred
  shape: 'circle', // 'circle' | 'rounded': the camera bubble's outline
  mirror: true, // show the camera like a mirror
};

// Where the camera bubble sits and how large it is. The page overlay writes
// this key as the bubble is moved.
export const DEFAULT_BUBBLE = { size: 'm', x: null, y: null }; // size: 's' | 'm' | 'l'

export const ACTIVE_STATUSES = new Set(['preparing', 'countdown', 'recording', 'paused', 'finishing']);

export const COUNTDOWN_MS = 3000;

/**
 * Whether this browser can open a window that floats over other applications
 * (Document Picture-in-Picture, Chrome 116 and newer). A policy or a browser
 * built without it leaves the camera and controls in browser tabs.
 */
export function canFloat() {
  return 'documentPictureInPicture' in globalThis;
}

/** True for a server on this computer, the only kind that can show the camera over other apps. */
export function isLocalServer(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?\/?$/i.test(String(url || ''));
}

export function isActive(session) {
  return !!session && ACTIVE_STATUSES.has(session.status);
}

async function load(key, defaults) {
  const stored = await chrome.storage.local.get(key);
  return { ...defaults, ...(stored[key] || {}) };
}

async function save(key, defaults, patch) {
  const next = { ...(await load(key, defaults)), ...patch };
  await chrome.storage.local.set({ [key]: next });
  return next;
}

export const loadSettings = () => load('settings', DEFAULT_SETTINGS);
export const saveSettings = (patch) => save('settings', DEFAULT_SETTINGS, patch);
export const loadTools = () => load('tools', DEFAULT_TOOLS);
export const saveTools = (patch) => save('tools', DEFAULT_TOOLS, patch);
export const loadCamera = () => load('camera', DEFAULT_CAMERA);
export const saveCamera = (patch) => save('camera', DEFAULT_CAMERA, patch);
export const loadBubble = () => load('bubble', DEFAULT_BUBBLE);
export const saveBubble = (patch) => save('bubble', DEFAULT_BUBBLE, patch);

/** Recorded time so far, excluding pauses. */
export function elapsedMs(session, now = Date.now()) {
  if (!session) return 0;
  return (session.elapsedBase || 0) + (session.runningSince ? now - session.runningSince : 0);
}

export function formatClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatBytes(bytes) {
  if (!bytes) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function send(message) {
  return chrome.runtime.sendMessage(message);
}

export function defaultTitle(date = new Date()) {
  const d = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const t = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return `Recording – ${d}, ${t}`;
}

/** Pages the browser refuses to capture or inject into. */
export function isRestrictedUrl(url) {
  if (!url) return true;
  return /^(chrome|chrome-extension|edge|about|devtools|view-source|chrome-search):/i.test(url) ||
    /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}
