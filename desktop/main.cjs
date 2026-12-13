// The camera bubble over other apps. The server (server/lib/bubble.mjs) starts
// this small Electron app while a whole-screen recording wants it and stops it
// when the recording ends. It shows one frameless, transparent window that
// stays above every app: the round camera bubble, and the recording controls
// under it when the pointer is near.
//
// It talks to the server only over the channel Node gives a child process
// (process.send and 'message'). It opens no network port, its page loads only
// its own files and the extension's blur, and every other request is refused.
'use strict';

const { app, BrowserWindow, ipcMain, protocol, screen, session, systemPreferences } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCHEME = 'tapecast';
const PAGE = `${SCHEME}://app/desktop/bubble.html`;
// What the page may load: its own three files, and the blur with its engine from the extension.
const SERVED = [
  ...['bubble.html', 'bubble.css', 'bubble.js'].map((name) => path.join(__dirname, name)),
  path.join(ROOT, 'extension', 'lib', 'background-blur.js'),
  path.join(ROOT, 'extension', 'vendor', 'mediapipe'),
];
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};
const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:; connect-src 'self'; worker-src 'self' blob:";

const TEST = process.env.TAPECAST_BUBBLE_TEST === '1';
const DATA = process.env.TAPECAST_BUBBLE_DATA || path.join(app.getPath('temp'), 'camera-bubble');
const PLACE_FILE = path.join(DATA, 'place.json');
// The highest level that screen recordings still show. On Windows every level above 'normal' is "topmost".
const LEVEL = 'screen-saver';

// The bubble's sides are those of the bubble on a page. Around it is room for
// its ring and soft shadow; under it, the controls.
const SIDES = { s: 132, m: 196, l: 300 };
const PAD = 22;
const GAP = 10;
const PILL = { width: 296, height: 44 };
const EDGE = 12; // from the screen's edge, where it first appears

let win = null;
let settings = { withCamera: true, size: 'm', shape: 'circle', background: 'off', mirror: true, cameraLabel: '' };
let state = { status: 'preparing', elapsedBase: 0, runningSince: null, countdownEndsAt: null };
let shown = false;
let ignoring = null; // whether clicks go through the window, where the platform does it that way
let shape = null; // the window's shape, where the platform does it that way

const tell = (message) => process.connected && process.send(message);

// Only the server starts this, and it goes when the server does, however the server ends.
if (!process.send) app.exit(1);
process.on('disconnect', () => app.quit());

app.setPath('userData', path.join(DATA, 'profile'));
// The background blur needs WebGL. Where the graphics card is not usable, the
// browser draws it on the processor (SwiftShader) instead of refusing; the page
// only ever runs this app's own code, which is what makes that safe here.
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
if (TEST) app.commandLine.appendSwitch('use-fake-device-for-media-stream');
// The test sends everything that is not this computer to a proxy that counts and refuses it.
if (TEST && process.env.TAPECAST_BUBBLE_WALL) app.commandLine.appendSwitch('proxy-server', process.env.TAPECAST_BUBBLE_WALL);
// Chromium fetches spelling dictionaries for a new session unless it has no languages.
app.on('session-created', (created) => {
  created.setSpellCheckerEnabled(false);
  created.setSpellCheckerLanguages([]);
});
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// --------------------------------------------------------------- geometry ---

function layout() {
  const side = settings.withCamera ? SIDES[settings.size] || SIDES.m : 0;
  return {
    side,
    pad: PAD,
    gap: GAP,
    pill: PILL,
    width: Math.max(side, PILL.width) + PAD * 2,
    height: (side ? side + GAP : 0) + PILL.height + PAD * 2,
  };
}

function readPlace() {
  try {
    const place = JSON.parse(fs.readFileSync(PLACE_FILE, 'utf8'));
    return Number.isFinite(place.x) && Number.isFinite(place.y) ? place : null;
  } catch {
    return null;
  }
}

function savePlace() {
  if (!win) return;
  const [x, y] = win.getPosition();
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(PLACE_FILE, JSON.stringify({ x, y }));
}

/** Keeps what can be seen of the window on a screen; the room for the shadow may go past the edge. */
function clamp({ x, y, width, height }) {
  const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
  return {
    x: Math.round(Math.min(Math.max(x, area.x - PAD), area.x + area.width - width + PAD)),
    y: Math.round(Math.min(Math.max(y, area.y - PAD), area.y + area.height - height + PAD)),
    width,
    height,
  };
}

/** Where the window goes: where it was left last time, or the lower left corner of the main screen. */
function startBounds() {
  const { width, height } = layout();
  const saved = readPlace();
  if (saved) return clamp({ ...saved, width, height });
  const area = screen.getPrimaryDisplay().workArea;
  return clamp({ x: area.x + EDGE - PAD, y: area.y + area.height - height - EDGE + PAD, width, height });
}

/** A new bubble size keeps the bubble's middle where it was. */
function resize(before) {
  const next = layout();
  const [x, y] = win.getPosition();
  const middle = { x: x + before.width / 2, y: y + PAD + before.side / 2 };
  win.setBounds(clamp({ x: middle.x - next.width / 2, y: middle.y - PAD - next.side / 2, width: next.width, height: next.height }));
}

// ----------------------------------------------------------------- window ---

function serve() {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    const file = path.resolve(ROOT, `.${decodeURIComponent(url.pathname)}`);
    const allowed = url.host === 'app' && SERVED.some((entry) => file === entry || file.startsWith(entry + path.sep));
    try {
      if (!allowed) throw new Error('not served');
      const body = await fs.promises.readFile(file);
      const type = TYPES[path.extname(file)] || 'application/octet-stream';
      return new Response(body, { headers: { 'Content-Type': type, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

/** Nothing leaves this computer: the page's own scheme only, and the camera, and nothing else. */
function lockDown() {
  const own = session.defaultSession;
  own.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(tapecast:|blob:|data:|devtools:)/.test(details.url) }));
  const isBubble = (contents) => !!win && contents === win.webContents;
  own.setPermissionRequestHandler((contents, permission, callback, details) => {
    const camera = permission === 'media' && (details.mediaTypes || []).every((type) => type === 'video');
    callback(isBubble(contents) && camera);
  });
  own.setPermissionCheckHandler((contents, permission) => permission === 'media' && isBubble(contents));
}

function createWindow() {
  win = new BrowserWindow({
    ...startBounds(),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false, // the page draws its own soft shadow, round like the bubble
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Clicking the bubble never takes the keyboard from the app being shown.
    focusable: false,
    alwaysOnTop: true,
    title: '',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, LEVEL);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // The bubble must be in screen recordings, so the window is never hidden from them.
  win.setContentProtection(false);
  win.on('page-title-updated', (event) => event.preventDefault());
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('did-finish-load', () => {
    if (process.platform !== 'linux') setIgnoring(true);
    send({ type: 'update', settings, state, layout: layout() });
    tell({ type: 'ready' });
  });
  win.on('closed', () => {
    win = null;
    app.quit();
  });
  win.loadURL(PAGE);
}

function send(message) {
  if (win && !win.isDestroyed()) win.webContents.send('host', message);
}

/** Windows and macOS: clicks go through the window, except over the bubble and its controls; the page says when the pointer is over them. */
function setIgnoring(value) {
  if (!win || ignoring === value) return;
  ignoring = value;
  win.setIgnoreMouseEvents(value, { forward: true });
}

/** Linux: the window is shaped like what can be seen of it, and clicks outside go to what is under it. */
function setShape(rects) {
  if (!win) return;
  shape = rects;
  win.setShape(rects);
}

async function show() {
  if (shown || !win) return;
  shown = true;
  if (process.platform === 'darwin' && settings.withCamera) await systemPreferences.askForMediaAccess('camera').catch(() => false);
  win.setBounds(startBounds());
  win.showInactive();
  win.setAlwaysOnTop(true, LEVEL);
  tell({ type: 'shown' });
}

// ------------------------------------------------------------- messages ---

/** From the server: what the recording is doing, how the bubble looks, and whether to show it now. */
function update(message) {
  const before = layout();
  if (message.settings) settings = { ...settings, ...message.settings };
  if (message.state) state = { ...state, ...message.state };
  const after = layout();
  if (win && (before.width !== after.width || before.height !== after.height)) resize(before);
  send({ type: 'update', settings, state, layout: after, show: message.show || shown });
  if (message.show) show();
}

process.on('message', (message) => {
  if (message?.type === 'update') update(message);
  else if (message?.type === 'quit') app.quit();
  else if (message?.type === 'test' && TEST) test(message).then((answer) => tell({ type: 'answer', id: message.id, answer }));
});

const ACTIONS = ['toggle-pause', 'stop', 'restart', 'cancel', 'skip-countdown'];
const round = (value) => Math.round(Number(value) || 0);

ipcMain.on('bubble', (event, message) => {
  if (!win || event.sender !== win.webContents) return;
  switch (message?.type) {
    case 'camera':
      tell({ type: 'camera', state: message.state, message: String(message.message || '') });
      break;
    case 'control':
      if (ACTIONS.includes(message.action)) tell({ type: 'control', action: message.action });
      break;
    case 'move': {
      const { width, height } = win.getBounds();
      win.setBounds(clamp({ x: round(message.x), y: round(message.y), width, height }));
      break;
    }
    case 'moved':
      savePlace();
      break;
    case 'hit':
      if (process.platform !== 'linux') setIgnoring(!message.value);
      break;
    case 'shape':
      if (process.platform === 'linux' && Array.isArray(message.rects)) {
        setShape(message.rects.slice(0, 40).map((rect) => ({ x: round(rect.x), y: round(rect.y), width: round(rect.width), height: round(rect.height) })));
      }
      break;
    default:
  }
});

// ------------------------------------------------------------- test mode ---

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The middle of one of the page's elements, by its id. */
function middleOf(id) {
  return win.webContents.executeJavaScript(
    `(() => { const box = document.getElementById(${JSON.stringify(id)})?.getBoundingClientRect(); return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`,
  );
}

/** Test mode only: describes the window, or moves the pointer and clicks in it the way a person would. */
async function test({ do: action, target }) {
  if (!win) return { error: 'no window' };
  const input = (type, at, extra = {}) => win.webContents.sendInputEvent({ type, x: round(at.x), y: round(at.y), ...extra });
  if (action === 'leave') {
    input('mouseMove', { x: 1, y: 1 });
    input('mouseLeave', { x: -10, y: -10 });
    return { ok: true };
  }
  const at = await middleOf(target || 'bubble');
  if (!at) return { error: `nothing called ${target}` };
  input('mouseMove', at);
  if (action === 'hover') return { ok: true };
  if (action === 'press') {
    await sleep(350); // the controls fade in first
    input('mouseDown', at, { button: 'left', clickCount: 1 });
    input('mouseUp', at, { button: 'left', clickCount: 1 });
    return { ok: true };
  }
  const page = await win.webContents.executeJavaScript('window.describeBubble ? window.describeBubble() : null');
  // A window that was never shown has no picture to take.
  const picture = win.isVisible() ? await win.webContents.capturePage() : null;
  return {
    bounds: win.getBounds(),
    visible: win.isVisible(),
    focusable: win.isFocusable(),
    alwaysOnTop: win.isAlwaysOnTop(),
    level: LEVEL,
    allWorkspaces: win.isVisibleOnAllWorkspaces(),
    resizable: win.isResizable(),
    windowShadow: win.hasShadow(),
    contentProtected: typeof win.isContentProtected === 'function' ? win.isContentProtected() : false,
    backgroundColor: win.getBackgroundColor(),
    title: win.getTitle(),
    frame: false,
    transparent: true,
    skipTaskbar: true,
    ignoring,
    shape,
    page,
    png: picture ? picture.toPNG().toString('base64') : '',
  };
}

// ------------------------------------------------------------------ start ---

app.on('window-all-closed', () => app.quit());
app.whenReady().then(() => {
  app.dock?.hide();
  serve();
  lockDown();
  createWindow();
  screen.on('display-removed', () => win?.setBounds(clamp(win.getBounds())));
});
