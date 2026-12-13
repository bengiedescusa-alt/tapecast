// End-to-end test: loads the extension into Chromium, makes real recordings with
// fake camera and microphone devices, and checks the files, the sign-in to the
// server, the page a recording is shared on, the tools used while recording
// (pen, click rings, blur, speaker notes, restart, cancel) and the camera's
// background blur and bubble options, and the window that floats the camera and
// controls over other apps. The AI steps are switched off here; test/server.mjs
// covers them. The browser is started so that it can reach nothing but this
// computer, and the test fails if a page asks for anything else.
//
//   xvfb-run -a node test/e2e.mjs      (Linux without a display)
//   node test/e2e.mjs                  (anywhere with a display)
//
// Needs Playwright (`npm i -D playwright && npx playwright install chromium`) and
// ffmpeg and ffprobe on PATH.

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test/out/e2e');
const EXT = path.join(OUT, 'ext');
const ACCOUNT = { name: 'Tester', password: 'e2e password' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks `test` again and again until it gives something true, for at most `timeout` ms; returns its last answer. */
async function until(test, timeout = 10000) {
  const started = Date.now();
  for (;;) {
    const value = await test();
    if (value || Date.now() - started > timeout) return value;
    await sleep(100);
  }
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

function probe(file) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file,
  ]);
  const data = JSON.parse(raw.toString());
  return {
    duration: Number(data.format?.duration),
    video: data.streams.find((stream) => stream.codec_type === 'video'),
    audio: data.streams.find((stream) => stream.codec_type === 'audio'),
  };
}

/** Average brightness (0-255) of the first frame. */
function firstFrameBrightness(file) {
  const pixels = execFileSync('ffmpeg', [
    '-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=32:18,format=gray', '-f', 'rawvideo', '-',
  ]);
  return pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
}

// ------------------------------------------------------------------ setup ---

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// By default the extension is tested exactly as shipped. ALL_SITES=1 adds the
// optional "all sites" access to the test copy, because granting it for real is
// a browser prompt that automation cannot click.
const ALL_SITES = process.env.ALL_SITES === '1';
fs.cpSync(path.join(ROOT, 'extension'), EXT, { recursive: true });
if (ALL_SITES) {
  const manifestFile = path.join(EXT, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.host_permissions = ['<all_urls>'];
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
}

const demo = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(ROOT, 'test/demo-page.html')));
});
await new Promise((resolve) => demo.listen(0, '127.0.0.1', resolve));
const demoUrl = `http://127.0.0.1:${demo.address().port}/`;

const sharePort = 18000 + Math.floor(Math.random() * 2000);
const shareUrl = `http://127.0.0.1:${sharePort}`;
// SERVER_ROOT points the test at another copy of the project's server, which
// helps while the server in this folder is being changed.
const serverRoot = process.env.SERVER_ROOT || ROOT;
const share = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(serverRoot, 'server/server.mjs')], {
  env: {
    ...process.env,
    PORT: String(sharePort),
    PUBLIC_URL: shareUrl,
    DATA_DIR: path.join(OUT, 'server-data'),
    SETUP_CODE: 'e2e-setup',
    TAPECAST_AI: '0',
    TAPECAST_NO_ENV_FILE: '1',
    // The camera bubble over other apps gets a fake camera, as this browser does.
    TAPECAST_BUBBLE_TEST: '1',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve, reject) => {
  share.stdout.on('data', (data) => /Tapecast is running/.test(String(data)) && resolve());
  share.on('exit', (code) => reject(new Error(`share server exited with ${code}`)));
});

// The browser calls home on its own now and then (update checks and the like),
// and would use the system's proxy for it. The test must neither depend on the
// outside world nor touch it, so the browser is given this "proxy" for every
// address that is not on this computer. It hangs up at once.
const turnedAway = [];
const wall = net.createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', (data) => {
    turnedAway.push(String(data).split('\r\n')[0]);
    socket.destroy();
  });
});
await new Promise((resolve) => wall.listen(0, '127.0.0.1', resolve));

const pageErrors = [];
const has = (tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;
/** The processes of the camera bubble over other apps, which the test server starts. */
const bubbleProcesses = () =>
  spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.includes('/electron/dist/') || line.includes('desktop/main.cjs'));
const electronInstalled = fs.existsSync(path.join(ROOT, 'node_modules/electron/path.txt'));
// Every address a page or frame in the test browsers asked for that is neither
// the extension itself nor one of the test's own servers.
const strayRequests = [];
const localServers = [demoUrl, `${shareUrl}/`];
// The extension's pages look for a server on this computer at its usual address, which is not the test's.
const lookingForServer = ['http://localhost:8787/api/health', 'http://127.0.0.1:8787/api/health'];

/**
 * Starts Chromium with a copy of the extension loaded and returns what the test
 * drives it with. Most of the test uses one browser; a few checks at the end
 * need a browser of their own (another camera picture, a damaged copy, the
 * back/forward cache that Playwright normally switches off).
 */
async function openBrowser(extensionDir, extraArgs = [], ignoreDefaultArgs = [], { sizedWindows = true, share = 'Entire screen' } = {}) {
  // Chrome derives an unpacked extension's id from its folder path. Knowing it up
  // front lets the test profile start with camera and microphone already allowed
  // for the extension, which stands in for the user clicking Allow on the setup page.
  const expectedId = [...crypto.createHash('sha256').update(extensionDir).digest('hex').slice(0, 32)]
    .map((digit) => String.fromCharCode(97 + parseInt(digit, 16)))
    .join('');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tapecast-e2e-'));
  const allowed = { [`chrome-extension://${expectedId}/,*`]: { setting: 1 } };
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({
      profile: { content_settings: { exceptions: { media_stream_mic: allowed, media_stream_camera: allowed } } },
    }),
  );

  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: null,
    ignoreDefaultArgs,
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      // Fake camera and microphone hardware. Do not add --use-fake-ui-for-media-stream:
      // it makes Chrome refuse tab capture.
      '--use-fake-device-for-media-stream',
      // What the system picker chooses by itself: the screen, or a tab or window by its title.
      `--auto-select-desktop-capture-source=${share}`,
      '--enable-unsafe-extension-debugging', // lets the test press the toolbar button
      // Chrome gives every new window this size, the floating window included,
      // so the part that checks that window leaves it out.
      ...(sizedWindows ? ['--window-size=1280,800'] : []),
      // Addresses on this computer are reached directly; everything else meets the wall.
      `--proxy-server=http://127.0.0.1:${wall.address().port}`,
      ...extraArgs,
    ],
  });
  context.on('request', (request) => {
    const url = request.url();
    const own = url.startsWith(`chrome-extension://${expectedId}/`) || url.startsWith(`blob:chrome-extension://${expectedId}/`);
    if (own || /^(data|about):/.test(url) || localServers.some((server) => url.startsWith(server)) || lookingForServer.includes(url)) return;
    let asker = 'a page that was still loading';
    try {
      asker = request.frame().url();
    } catch {
      // A request that opens a page has no frame yet.
    }
    strayRequests.push(`${url} (asked for by ${asker})`);
  });
  context.on('page', (page) => {
    page.on('pageerror', (error) => pageErrors.push(`${page.url()}: ${error.message}`));
    if (process.env.DEBUG) page.on('console', (entry) => console.log(`  [${path.basename(page.url())}] ${entry.text()}`));
  });

  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker', { timeout: 15000 }));
  const extensionId = new URL(worker.url()).host;
  if (extensionId !== expectedId) throw new Error(`Extension id ${extensionId} differs from the predicted ${expectedId}`);
  const cdp = await context.browser().newBrowserCDPSession();

  // The setup page opens on install; it doubles as the page the test talks to the worker from.
  await sleep(800);
  const helper =
    context.pages().find((page) => page.url().includes('setup/setup.html')) ||
    (await context.waitForEvent('page', (page) => page.url().includes('setup/setup.html')));
  const message = (msg) => helper.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const getState = async () => (await message({ type: 'get-state' }));

  async function waitForStatus(wanted, timeout = 20000) {
    const started = Date.now();
    for (;;) {
      const state = await getState();
      const status = state.session?.status || 'idle';
      if ([].concat(wanted).includes(status)) return state;
      if (Date.now() - started > timeout) {
        throw new Error(`Timed out waiting for ${wanted}; status is ${status}; last error: ${state.lastError || 'none'}`);
      }
      await sleep(150);
    }
  }

  /** Presses the toolbar button on a page, which is what grants tab capture. */
  async function pressToolbarButton(page) {
    await page.bringToFront();
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const target = targetInfos.find((info) => info.url === page.url());
    await cdp.send('Extensions.triggerAction', { id: extensionId, targetId: target.targetId });
  }

  async function tabIdOf(page) {
    await page.bringToFront();
    return helper.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab ? { id: tab.id, windowId: tab.windowId } : null;
    });
  }

  async function start(settings, target) {
    // Floating over other apps waits for a click in the recorder tab, so it is
    // off unless a check asks for it.
    const base = {
      mode: 'screen+cam', source: 'tab', micId: 'default', camId: 'default', quality: '720',
      captureAudio: true, countdown: false, floatOverApps: false, floatWindow: false, serverUrl: '', serverToken: '',
    };
    return message({ type: 'popup:start', settings: { ...base, ...settings }, tabId: target?.id, windowId: target?.windowId });
  }

  /** Waits for a take that began after the given moment, which is how a restart shows. Returns the last state seen. */
  async function waitForTakeSince(moment, timeout = 15000) {
    const started = Date.now();
    let state = await getState();
    while (!(state.session?.status === 'recording' && state.session.runningSince > moment) && Date.now() - started < timeout) {
      await sleep(100);
      state = await getState();
    }
    return state;
  }

  async function stopAndOpenViewer() {
    const viewerPromise = context.waitForEvent('page', { predicate: (page) => page.url().includes('viewer/viewer.html'), timeout: 30000 });
    await message({ type: 'control', action: 'stop' });
    const viewer = await viewerPromise;
    await viewer.waitForFunction(() => document.getElementById('video').readyState >= 1, null, { timeout: 15000 });
    return viewer;
  }

  const recorderTabs = () => helper.evaluate(async () => (await chrome.tabs.query({})).filter((tab) => (tab.url || '').includes('recorder/recorder.html')));
  /** One of the extension's remembered settings, as it is stored. */
  const stored = (key) => helper.evaluate(async (name) => (await chrome.storage.local.get(name))[name], key);

  async function close() {
    await context.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true });
  }

  return {
    context, extensionId, helper, message, getState, waitForStatus, waitForTakeSince, pressToolbarButton, tabIdOf, start,
    stopAndOpenViewer, recorderTabs, stored, close,
  };
}

/**
 * A stand-in for the user's server that answers everything at once except a
 * delete, which takes six seconds. Returns what it was asked and its address.
 */
async function slowDeleteServer() {
  const log = { started: [], deleted: [], completed: [] };
  let url = '';
  const server = http.createServer((req, res) => {
    const answer = (body) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on('end', async () => {
      const id = /^\/api\/videos\/(\w+)/.exec(req.url)?.[1];
      if (req.method === 'POST' && req.url === '/api/videos') {
        log.started.push(`v${log.started.length + 1}`);
        return answer({ id: log.started.at(-1), watchUrl: `${url}v/${log.started.at(-1)}` });
      }
      if (req.method === 'DELETE') {
        await sleep(6000);
        log.deleted.push(id);
      }
      if (req.method === 'POST' && req.url.endsWith('/complete')) log.completed.push(id);
      return answer({ watchUrl: `${url}v/${id}` });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/`;
  localServers.push(url);
  return { log, url, server };
}

async function json(response) {
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function exportFromViewer(viewer, file) {
  const base64 = await viewer.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch(document.getElementById('video').src)).arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  });
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
}

/**
 * The overlay sits in a closed shadow root, which page scripts cannot open. The
 * browser's debugging protocol can, so the test finds the real buttons there and
 * presses them with the real mouse. Open it again for every new recording.
 */
async function openOverlay(page) {
  const session = await page.context().newCDPSession(page);
  const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (node) => (node.localName === 'tapecast-overlay' ? node : (node.children || []).map(find).find(Boolean));
  const { object: shadow } = await session.send('DOM.resolveNode', { nodeId: find(root).shadowRoots[0].nodeId });
  /** Runs a function inside the page with the overlay's shadow root as `this`. */
  const run = async (fn, ...args) => {
    const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
      objectId: shadow.objectId,
      functionDeclaration: String(fn),
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const overlay = {
    run,
    count: (selector) => run(function count(query) { return this.querySelectorAll(query).length; }, selector),
    /** How many of them are on screen. */
    shown: (selector) => run(function shown(query) { return [...this.querySelectorAll(query)].filter((node) => node.getClientRects().length).length; }, selector),
    text: (selector) => run(function text(query) { return this.querySelector(query).textContent; }, selector),
    /** On screen: present, not hidden, and with a size. */
    visible: (selector) => run(function visible(query) { return !!this.querySelector(query)?.getClientRects().length; }, selector),
    box: (selector) =>
      run(function box(query) {
        const rect = this.querySelector(query).getBoundingClientRect();
        return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      }, selector),
    /** A visible button found the way a person finds it: by its label. */
    button: (name) =>
      run(function button(label) {
        const found = [...this.querySelectorAll('button')].find(
          (node) => node.getClientRects().length && (node.getAttribute('aria-label') || node.textContent.trim()) === label,
        );
        if (!found) return null;
        const rect = found.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          on: (found.getAttribute('aria-pressed') || found.getAttribute('aria-checked')) === 'true',
          disabled: found.disabled,
        };
      }, name),
    async press(name) {
      const button = await overlay.button(name);
      if (!button) throw new Error(`No "${name}" button is showing in the overlay`);
      await page.mouse.click(button.x, button.y);
    },
    async waitFor(selector) {
      for (let tries = 0; tries < 50 && !(await overlay.visible(selector)); tries += 1) await sleep(100);
      return overlay.visible(selector);
    },
    /** One pixel of the drawing canvas as [r, g, b, a], at a point given in page pixels. */
    ink: (x, y) =>
      run(function pixel(px, py) {
        const canvas = this.querySelector('.ink');
        const ratio = canvas.width / canvas.clientWidth;
        return Array.from(canvas.getContext('2d').getImageData(Math.round(px * ratio), Math.round(py * ratio), 1, 1).data);
      }, x, y),
    close: () => session.detach().catch(() => {}),
  };
  return overlay;
}

/** Drags the real mouse through the points, like a hand-drawn stroke. */
async function drag(page, points) {
  await page.mouse.move(points[0][0], points[0][1]);
  await page.mouse.down();
  for (const [x, y] of points.slice(1)) await page.mouse.move(x, y, { steps: 6 });
  await page.mouse.up();
}

/** Share of a video frame's pixels that are the pen's blue, at a time in seconds. */
function blueShare(file, seconds) {
  const pixels = execFileSync('ffmpeg', [
    '-v', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-vf', 'scale=320:180', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ]);
  let blue = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] < 110 && pixels[i + 1] > 80 && pixels[i + 1] < 190 && pixels[i + 2] > 180) blue += 1;
  }
  return blue / (pixels.length / 3);
}

/**
 * Share of the pixels in part of a video frame at a time in seconds that pass
 * `test(r, g, b)`. The part is [left, top, width, height] as fractions of the picture.
 */
function colourShare(file, seconds, [left, top, width, height], test) {
  const crop = `crop=iw*${width}:ih*${height}:iw*${left}:ih*${top}`;
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-vf', crop, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  let hits = 0;
  for (let i = 0; i < pixels.length; i += 3) if (test(pixels[i], pixels[i + 1], pixels[i + 2])) hits += 1;
  return hits / (pixels.length / 3);
}

const libraryCount = (viewer) => viewer.locator('#list li').count();

/**
 * How sharp a grey picture is: the mean squared difference between neighbouring
 * pixels. Blurring a picture lowers it steeply; moving things around in it does not.
 */
function sharpness(pixels, width, height) {
  let sum = 0;
  for (let y = 0; y < height - 1; y += 1) {
    for (let x = 0; x < width - 1; x += 1) {
      const here = pixels[y * width + x];
      sum += (here - pixels[y * width + x + 1]) ** 2 + (here - pixels[(y + 1) * width + x]) ** 2;
    }
  }
  return sum / ((width - 1) * (height - 1));
}

/** Sharpness of a video file's picture at a time in seconds. */
function frameSharpness(file, seconds) {
  const [width, height] = [320, 180];
  const pixels = execFileSync('ffmpeg', [
    '-v', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:${height},format=gray`, '-f', 'rawvideo', '-',
  ]);
  return sharpness(pixels, width, height);
}

/**
 * How much light and dark differ within a part of a video's picture at a time
 * in seconds: the standard deviation of its grey values. Type that can be read
 * has a lot of it; a smear has little. The part is [left, top, width, height]
 * as fractions of the picture.
 */
function frameContrast(file, seconds, [left, top, width, height]) {
  const crop = `crop=iw*${width}:ih*${height}:iw*${left}:ih*${top}`;
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', file, '-frames:v', '1', '-vf', `${crop},format=gray`, '-f', 'rawvideo', '-']);
  const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
  return Math.sqrt(pixels.reduce((sum, value) => sum + (value - mean) ** 2, 0) / pixels.length);
}

/**
 * Sharpness of the camera picture inside the camera bubble's frame: `plain` is
 * the camera as it arrives, `shown` is what the bubble shows (the blurred
 * canvas while blur is on). Both are measured at the size the bubble draws at.
 * The region is [left, top, right, bottom] as fractions of the picture.
 */
async function cameraSharpness(frame, region = [0, 0, 1, 1]) {
  const grey = await frame.evaluate(([x0, y0, x1, y1]) => {
    const video = document.getElementById('video');
    const blurred = document.getElementById('blurred');
    const sized = blurred.width > 1;
    const width = sized ? blurred.width : 320;
    const height = sized ? blurred.height : Math.round((320 * video.videoHeight) / video.videoWidth);
    const [left, top] = [Math.round(x0 * width), Math.round(y0 * height)];
    const [w, h] = [Math.round((x1 - x0) * width), Math.round((y1 - y0) * height)];
    const read = (source) => {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(source, 0, 0, width, height);
      const { data } = ctx.getImageData(left, top, w, h);
      const out = [];
      for (let i = 0; i < data.length; i += 4) out.push(Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]));
      return out;
    };
    return { width: w, height: h, plain: read(video), shown: read(blurred.hidden ? video : blurred) };
  }, region);
  const plain = sharpness(grey.plain, grey.width, grey.height);
  const shown = sharpness(grey.shown, grey.width, grey.height);
  return { plain, shown, ratio: shown / plain };
}

/**
 * The same, averaged over most of a second. The fake camera's test pattern
 * moves, and how much of it a blur leaves changes with it, so a single picture
 * is not enough to tell two blur strengths apart.
 */
async function cameraSharpnessOverTime(frame, samples = 8) {
  let [plain, shown] = [0, 0];
  for (let taken = 0; taken < samples; taken += 1) {
    const one = await cameraSharpness(frame);
    plain += one.plain / samples;
    shown += one.shown / samples;
    await sleep(110);
  }
  return { plain, shown, ratio: shown / plain };
}

/** When a stream's first and last packets are, in seconds, and how many there are. */
function streamTimes(file, kind) {
  const times = execFileSync('ffprobe', ['-v', 'error', '-select_streams', kind, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
    .toString().split('\n').filter(Boolean).map(Number).filter(Number.isFinite);
  return { first: Math.min(...times), last: Math.max(...times), count: times.length };
}

/** Waits until a status read by `read` satisfies `done`; returns the last status either way. */
async function waitForBlur(read, done, timeout = 20000) {
  const started = Date.now();
  let status = await read();
  while (!done(status) && Date.now() - started < timeout) {
    await sleep(200);
    status = await read();
  }
  return status;
}

const main = await openBrowser(EXT);
const {
  context, extensionId, helper, message, getState, waitForStatus, waitForTakeSince, pressToolbarButton, tabIdOf, start,
  stopAndOpenViewer, recorderTabs, stored,
} = main;

try {
  const demoPage = await context.newPage();
  await demoPage.goto(demoUrl);
  const demoTab = await tabIdOf(demoPage);

  // -------------------------------------------------- 0. account + sign-in ---
  console.log('\n0. First-run setup and signing the extension in');
  const wrongCode = await json(await fetch(`${shareUrl}/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: shareUrl },
    body: JSON.stringify({ code: 'guess', ...ACCOUNT }),
  }));
  check('setup refuses a wrong setup code', wrongCode.status === 403, String(wrongCode.status));
  const created = await json(await fetch(`${shareUrl}/api/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: shareUrl },
    body: JSON.stringify({ code: 'e2e-setup', ...ACCOUNT }),
  }));
  check('owner account created with the setup code', created.status === 201 && created.body?.user?.role === 'owner', JSON.stringify(created.body));

  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options/options.html`);
  await options.fill('#url', shareUrl);
  await options.fill('#name', ACCOUNT.name);
  await options.fill('#password', 'not the password');
  await options.click('#submit');
  await options.waitForFunction(() => document.getElementById('sign-in-result').textContent.length > 12);
  check('extension sign-in refuses a wrong password', /wrong/i.test(await options.locator('#sign-in-result').textContent()));
  await options.fill('#password', ACCOUNT.password);
  await options.click('#submit');
  await options.waitForSelector('#signed-in:not([hidden])', { timeout: 10000 });
  await options.click('#test');
  await options.waitForFunction(() => document.getElementById('result').textContent === 'Connected', null, { timeout: 10000 });
  check('extension is signed in and connected', true);
  await options.screenshot({ path: path.join(OUT, '0-settings.png') });
  const TOKEN = await options.evaluate(async () => (await chrome.storage.local.get('settings')).settings.serverToken);
  await options.close();

  // ------------------------------------------ 0b. connecting without typing ---
  // A browser of its own, never signed in to the server: the extension finds the
  // server, the person confirms on the server's page, and nothing is typed but
  // the sign-in that browser needs anyway.
  console.log('\n0b. Connecting the extension to the server on this computer with two clicks');
  const pairer = await openBrowser(EXT);
  try {
    const setup = pairer.helper;
    // The usual address is localhost:8787; this test's server is elsewhere, so the extension is told where it is, but not signed in.
    await setup.evaluate((url) => chrome.storage.local.set({ settings: { serverUrl: url } }), shareUrl);
    await setup.reload();
    await setup.waitForSelector('#connect:not([hidden])', { timeout: 10000 });
    const offer = await setup.locator('#server-text').textContent();
    await setup.screenshot({ path: path.join(OUT, '0b-setup-found.png'), fullPage: true });
    check('the setup page finds the server on this computer and offers to connect with one click', /running on this computer \(127\.0\.0\.1:\d+\)/.test(offer), offer);

    const connectPromise = pairer.context.waitForEvent('page', { predicate: (found) => found.url().startsWith(shareUrl), timeout: 10000 });
    await setup.click('#connect');
    const connectPage = await connectPromise;
    const { state } = (await setup.evaluate(() => chrome.storage.session.get('pairing'))).pairing;
    // Another local web app tries to slip its own code in with the right state, before the person confirms.
    const other = await pairer.context.newPage();
    await other.goto(demoUrl);
    const sneaked = await other.evaluate(([id, pairingState]) => new Promise((resolve) => {
      chrome.runtime.sendMessage(id, { type: 'pair', code: 'from-somewhere-else', state: pairingState }, (reply) => resolve(chrome.runtime.lastError ? { lastError: true } : reply));
    }), [pairer.extensionId, state]);
    await other.close();
    check(
      'another web app on this computer cannot connect the extension to itself, even with the right state',
      sneaked?.ok === false && !(await pairer.stored('settings')).serverToken && (await setup.evaluate(() => chrome.storage.session.get('pairing'))).pairing,
      JSON.stringify(sneaked),
    );

    await connectPage.waitForSelector('#name', { timeout: 10000 });
    check('the server\'s page asks this browser to sign in first, then comes back', connectPage.url().includes('/login?next=%2Fconnect'), connectPage.url());
    await connectPage.fill('#name', ACCOUNT.name);
    await connectPage.fill('#password', ACCOUNT.password);
    await connectPage.click('#submit');
    await connectPage.waitForSelector('#ask:not([hidden])', { timeout: 10000 });
    await connectPage.screenshot({ path: path.join(OUT, '0b-connect-ask.png') });
    check(
      'the server\'s page asks to connect this extension, with the keyboard on the button',
      (await connectPage.locator('#ask-text').textContent()).includes(ACCOUNT.name) && (await connectPage.evaluate(() => document.activeElement.id)) === 'connect',
      await connectPage.locator('#ask-text').textContent(),
    );
    const closed = connectPage.waitForEvent('close', { timeout: 10000 }).then(() => true, () => false);
    await connectPage.click('#connect');
    await connectPage.waitForSelector('#notice:not([hidden])', { timeout: 10000 });
    const said = await connectPage.locator('#notice-heading').textContent();
    await connectPage.screenshot({ path: path.join(OUT, '0b-connect-done.png') });
    const settings = await pairer.stored('settings');
    const me = await json(await fetch(`${shareUrl}/api/me`, { headers: { Authorization: `Bearer ${settings.serverToken}` } }));
    check(
      'one click there connects the extension: it gets its own token for that server',
      said === 'Extension connected ✓' && settings.serverUrl === shareUrl && me.status === 200 && me.body.user.name === ACCOUNT.name && settings.serverUser === ACCOUNT.name,
      `${said}; ${settings.serverUrl}; ${me.status}`,
    );
    check('that tab closes by itself and the setup page says it is connected', (await closed) && /Connected to 127\.0\.0\.1:\d+ as Tester ✓/.test(await setup.locator('#server-state').textContent()), await setup.locator('#server-state').textContent());
    await setup.screenshot({ path: path.join(OUT, '0b-setup-connected.png'), fullPage: true });
    const replay = await setup.evaluate(async ([id]) => (await chrome.storage.session.get('pairing')).pairing || null, [pairer.extensionId]);
    check('the connection can only be finished once', replay === null);
  } finally {
    await pairer.close();
  }

  // ------------------------------------------- 1. tab + camera + share link ---
  console.log('\n1. Tab with camera bubble, countdown, pause, upload');
  await pressToolbarButton(demoPage);
  let reply = await start({ countdown: true, serverUrl: shareUrl, serverToken: TOKEN }, demoTab);
  check('start accepted', reply?.ok, JSON.stringify(reply));
  await waitForStatus('countdown');
  await demoPage.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
  check('overlay injected into the recorded tab', true);
  await demoPage.screenshot({ path: path.join(OUT, '1-countdown.png') });
  await waitForStatus('recording');
  const [recorderTab] = await recorderTabs();
  check('recorder runs in a pinned background tab', recorderTab?.pinned && !recorderTab.active);
  check('user is on the recorded tab', await demoPage.evaluate(() => document.visibilityState === 'visible'));
  const cameraFrame = demoPage.frames().find((frame) => frame.url().includes('camera/camera.html'));
  const cameraLive = cameraFrame
    ? await cameraFrame.waitForFunction(() => document.getElementById('video').srcObject?.active, null, { timeout: 5000 }).then(() => true, () => false)
    : false;
  check('camera bubble shows a live camera', cameraLive);
  await sleep(3500);
  await demoPage.screenshot({ path: path.join(OUT, '1-recording.png') });
  await message({ type: 'control', action: 'toggle-pause' });
  const paused = await waitForStatus('paused');
  await sleep(1500);
  const stillPaused = await getState();
  check('timer holds while paused', paused.session.elapsedBase === stillPaused.session.elapsedBase && !stillPaused.session.runningSince);
  await demoPage.screenshot({ path: path.join(OUT, '1-paused.png') });
  await message({ type: 'control', action: 'toggle-pause' });
  await waitForStatus('recording');
  await sleep(2500);
  let viewer = await stopAndOpenViewer();
  await viewer.screenshot({ path: path.join(OUT, '1-viewer.png') });
  check('overlay removed after stop', (await demoPage.locator('tapecast-overlay').count()) === 0);
  check('recorder tab closed after stop', (await recorderTabs()).length === 0);
  const tabFile = path.join(OUT, '1-tab.webm');
  await exportFromViewer(viewer, tabFile);
  let info = probe(tabFile);
  check('tab recording has video and audio', info.video && info.audio, `${info.video?.codec_name} ${info.video?.width}x${info.video?.height} + ${info.audio?.codec_name}`);
  check('duration is in the file header and excludes the pause', info.duration > 4.5 && info.duration < 8, `${info.duration}s`);
  // The demo page is light; the countdown dims it to mid grey.
  const brightness = firstFrameBrightness(tabFile);
  check('recording does not open on the countdown', brightness > 150, `first frame brightness ${brightness.toFixed(0)}`);
  const link = await viewer.locator('#link').inputValue();
  check('share link shown in the library', link.startsWith(`${shareUrl}/v/`), link);
  const videoId = link.split('/v/')[1];
  const watch = await fetch(link);
  const watchHtml = await watch.text();
  check('share page loads', watch.ok && watchHtml.includes('<video'));

  // The server converts each upload to MP4 in the background.
  let remote = null;
  for (let tries = 0; tries < 120; tries += 1) {
    remote = (await json(await fetch(`${shareUrl}/api/watch/${videoId}`))).body;
    if (remote?.status === 'ready' && remote.steps.video?.state !== 'running') break;
    await sleep(500);
  }
  check('server converted the upload to MP4', remote?.steps.video?.state === 'done' && !!remote.sources.mp4, JSON.stringify(remote?.steps));
  const mp4Url = `${shareUrl}${remote.sources.mp4}`;
  const mp4File = path.join(OUT, '1-remote.mp4');
  fs.writeFileSync(mp4File, Buffer.from(await (await fetch(mp4Url)).arrayBuffer()));
  info = probe(mp4File);
  check(
    'MP4 is H.264 with AAC sound and the full length',
    info.video?.codec_name === 'h264' && info.audio?.codec_name === 'aac' && info.duration > 4.5 && info.duration < 8,
    `${info.video?.codec_name} + ${info.audio?.codec_name}, ${info.duration}s`,
  );
  const remoteFile = path.join(OUT, '1-remote.webm');
  fs.writeFileSync(remoteFile, Buffer.from(await (await fetch(`${shareUrl}${remote.sources.webm}`)).arrayBuffer()));
  info = probe(remoteFile);
  check('original upload is complete', info.video && info.audio && info.duration > 4.5 && info.duration < 8, `${info.duration}s`);
  const ranged = await fetch(mp4Url, { headers: { Range: 'bytes=100-199' } });
  check('server answers range requests', ranged.status === 206 && (await ranged.arrayBuffer()).byteLength === 100);
  const thumb = await fetch(`${shareUrl}${remote.poster}`);
  check('thumbnail was made', thumb.ok && thumb.headers.get('content-type') === 'image/jpeg');
  const unauthorized = await fetch(`${shareUrl}/api/videos`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } });
  check('server rejects a wrong token', unauthorized.status === 401);
  const listed = (await json(await fetch(`${shareUrl}/api/videos`, { headers: { Authorization: `Bearer ${TOKEN}` } }))).body;
  check('video is in the account library', listed?.videos?.some((item) => item.id === videoId));

  // A viewer without an account opens the link in a browser.
  const watchPage = await context.newPage();
  await watchPage.goto(link);
  await watchPage.waitForFunction(() => document.getElementById('video').readyState >= 1, null, { timeout: 15000 });
  const playing = await watchPage.evaluate(() => {
    const player = document.getElementById('video');
    return { source: player.currentSrc, duration: player.duration, owner: !document.getElementById('owner-card').hidden };
  });
  check('watch page plays the MP4 for a signed-out viewer', /video\.mp4/.test(playing.source) && playing.duration > 4.5, JSON.stringify(playing));
  check('signed-out viewer gets no owner tools', playing.owner === false);
  await watchPage.screenshot({ path: path.join(OUT, '1-watch.png') });
  await watchPage.close();
  await viewer.close();

  // ------------------------------------------------ 2. whole screen, silent ---
  console.log('\n2. Entire screen, no camera, no microphone');
  await pressToolbarButton(demoPage);
  reply = await start({ mode: 'screen', source: 'desktop', micId: 'none', captureAudio: false }, demoTab);
  check('start accepted', reply?.ok, JSON.stringify(reply));
  await waitForStatus('recording');
  await demoPage.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
  check('controls shown on the page the user came from', true);
  if (ALL_SITES) {
    const second = await context.newPage();
    await second.goto(`${demoUrl}?second`);
    await second.bringToFront();
    const followed = await second.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 }).then(() => true, () => false);
    check('controls follow the user to another tab', followed);
    await sleep(2000);
    await second.close();
    await demoPage.bringToFront();
  }
  await sleep(4000);
  viewer = await stopAndOpenViewer();
  const screenFile = path.join(OUT, '2-screen.webm');
  await exportFromViewer(viewer, screenFile);
  info = probe(screenFile);
  check('screen recording is video only', info.video && !info.audio, `${info.video?.codec_name} ${info.video?.width}x${info.video?.height}`);
  check('screen recording has its duration', info.duration > 3 && info.duration < 9, `${info.duration}s`);
  await viewer.close();

  // ------------------------------------------------------- 3. camera only ---
  console.log('\n3. Camera only, then restart, then stop');
  reply = await start({ mode: 'cam' }, demoTab);
  await waitForStatus('recording');
  const [camTab] = await recorderTabs();
  check('camera-only stage is the active tab', camTab?.active);
  const recorderPage = context.pages().find((page) => page.url().includes('recorder/recorder.html'));
  await sleep(1500);
  await recorderPage.screenshot({ path: path.join(OUT, '3-camera.png') });
  await sleep(1500);
  // The recorder tab's own Restart button deletes the take too, so it wants a second click.
  const beforeClick = (await getState()).session.runningSince;
  await recorderPage.click('#restart');
  await sleep(300);
  check(
    'recorder tab asks for a second click before restarting',
    /again/i.test(await recorderPage.locator('#restart').textContent()) && (await getState()).session.runningSince === beforeClick,
    await recorderPage.locator('#restart').textContent(),
  );
  const restartSent = Date.now();
  await message({ type: 'control', action: 'restart' });
  // A new take shows as a recording with a start time after the restart was asked for.
  const restarted = await waitForTakeSince(restartSent);
  check(
    'restart begins a fresh take',
    restarted.session?.status === 'recording' && restarted.session.runningSince > restartSent && restarted.session.elapsedBase === 0,
    JSON.stringify(restarted.session),
  );
  await sleep(3000);
  viewer = await stopAndOpenViewer();
  const camFile = path.join(OUT, '3-camera.webm');
  await exportFromViewer(viewer, camFile);
  info = probe(camFile);
  check('camera recording has video and audio', info.video && info.audio, `${info.video?.width}x${info.video?.height}`);
  check('restart discarded the first take', info.duration > 2 && info.duration < 4.5, `${info.duration}s`);
  check('library lists three recordings', (await libraryCount(viewer)) === 3, String(await libraryCount(viewer)));
  await viewer.close();

  // -------------------------------------------------------------- 4. cancel ---
  console.log('\n4. Cancel discards the take');
  await start({ mode: 'cam' }, demoTab);
  await waitForStatus('recording');
  await sleep(1500);
  await message({ type: 'control', action: 'cancel' });
  await waitForStatus('idle');
  await sleep(500);
  check('recorder tab closed after cancel', (await recorderTabs()).length === 0);

  // --------------------------------------- 5. tab capture without the click ---
  console.log('\n5. Tab capture is refused without a toolbar click on that tab');
  const other = await context.newPage();
  await other.goto(`${demoUrl}?other`);
  const otherTab = await tabIdOf(other);
  await start({ mode: 'screen', micId: 'none' }, otherTab);
  await waitForStatus('idle');
  await sleep(500);
  const errorState = await getState();
  check('the failure is reported', /could not|would not/i.test(errorState.lastError || ''), errorState.lastError || 'no error');
  const errorPage = context.pages().find((page) => page.url().includes('recorder/recorder.html'));
  check('recorder tab stays open to explain', !!errorPage);
  if (errorPage) {
    await errorPage.screenshot({ path: path.join(OUT, '5-error.png') });
    await errorPage.close();
  }
  await message({ type: 'clear-error' });
  await other.close();

  // ------------------------------------------------ 6. interrupted recording ---
  console.log('\n6. Closing the recorder tab mid-recording keeps the footage');
  await start({ mode: 'cam' }, demoTab);
  await waitForStatus('recording');
  await sleep(7000);
  const doomed = context.pages().find((page) => page.url().includes('recorder/recorder.html'));
  await doomed.close();
  await waitForStatus('idle');
  viewer = await context.newPage();
  await viewer.goto(`chrome-extension://${extensionId}/viewer/viewer.html`);
  // The library measures an interrupted take's length and writes it into the file.
  await viewer.waitForFunction(
    () => /\d:\d\d/.test(document.querySelector('#list button[aria-current="true"] .sub')?.textContent || ''),
    null,
    { timeout: 30000 },
  );
  check('library lists the recovered take', (await libraryCount(viewer)) === 4, String(await libraryCount(viewer)));
  check('recovered take is labelled', /interrupted/i.test(await viewer.locator('#notice').textContent()));
  const recoveredFile = path.join(OUT, '6-recovered.webm');
  await exportFromViewer(viewer, recoveredFile);
  info = probe(recoveredFile);
  check('recovered take plays and has a repaired duration', info.video && info.duration > 2.5 && info.duration < 8, `${info.duration}s`);
  await viewer.screenshot({ path: path.join(OUT, '6-recovered.png') });

  // ------------------------------------------------------------ 7. the popup ---
  console.log('\n7. Popup renders');
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 340, height: 600 }); // Chrome lets a popup grow to 600 px
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await popup.waitForSelector('#idle:not([hidden])');
  await popup.screenshot({ path: path.join(OUT, '7-popup.png') });
  check('popup lists the fake camera and microphone', (await popup.locator('#cam option').count()) >= 1 && (await popup.locator('#mic option').count()) >= 2);
  check('popup refuses to tab-record a browser page', await popup.locator('#start').isDisabled());
  await popup.check('input[name="source"][value="desktop"]', { force: true });
  check('popup allows window or screen from a browser page', !(await popup.locator('#start').isDisabled()));

  // The camera frame is embeddable by any page; it must stay dark when nothing is recording.
  const idleCamera = await context.newPage();
  await idleCamera.goto(`chrome-extension://${extensionId}/camera/camera.html`);
  await sleep(1500);
  check('camera frame stays off when not recording', await idleCamera.evaluate(() => !document.getElementById('video').srcObject));

  // ------------------------------------------- 8. tools on the recorded page ---
  console.log('\n8. Restart, pen, click rings and blur on a recorded tab');
  await demoPage.bringToFront();
  // What the extension could have left behind on the page. An empty style
  // attribute is ignored: the test's own "page script" below leaves one.
  const pageState = () => demoPage.evaluate(() => {
    const attributes = (element) => [...element.attributes].filter((item) => item.name !== 'style' || item.value).map((item) => `${item.name}=${item.value}`).join();
    return {
      secret: attributes(document.getElementById('secret')),
      figure: attributes(document.getElementById('figure')),
      card: attributes(document.getElementById('card')),
      heading: attributes(document.querySelector('h1')),
      root: attributes(document.documentElement),
      sheets: document.adoptedStyleSheets.length,
      hosts: document.querySelectorAll('tapecast-overlay').length,
    };
  });
  const filterOf = (id) => demoPage.evaluate((name) => getComputedStyle(document.getElementById(name)).filter, id);
  const centerOf = (id) => demoPage.evaluate((name) => {
    const rect = document.getElementById(name).getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }, id);
  const presses = () => demoPage.evaluate(() => Number(document.getElementById('presses').textContent));
  const elapsedNow = async () => {
    const { session } = await getState();
    return (session.elapsedBase + (session.runningSince ? Date.now() - session.runningSince : 0)) / 1000;
  };
  const untouched = await pageState();

  await helper.evaluate(() => chrome.storage.local.remove('tools'));

  // Cancel deletes the take. One of a few seconds goes at once; a longer one is asked about further down.
  await pressToolbarButton(demoPage);
  await start({ mode: 'screen', micId: 'none', captureAudio: false }, demoTab);
  await waitForStatus('recording');
  // Paused straight away, so the take stays under three seconds however slowly the test runs.
  await message({ type: 'control', action: 'toggle-pause' });
  await waitForStatus('paused');
  await demoPage.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
  const quick = await openOverlay(demoPage);
  await quick.waitFor('.bar');
  await quick.press('Cancel and delete recording');
  const cancelledAtOnce = await waitForStatus('idle', 5000).then(() => true, () => false);
  check('a take of under three seconds is cancelled from the toolbar without a question', cancelledAtOnce, (await getState()).session?.status || 'idle');
  await quick.close();
  await sleep(500);

  await pressToolbarButton(demoPage);
  reply = await start({ mode: 'screen', micId: 'none', captureAudio: false }, demoTab);
  check('start accepted', reply?.ok, JSON.stringify(reply));
  const firstTake = await waitForStatus('recording');
  await demoPage.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
  let overlay = await openOverlay(demoPage);
  await overlay.waitFor('.bar');
  // A recording without the camera has no camera button, so eight buttons show.
  check('toolbar has the pen, click, blur and notes tools', (await overlay.shown('.bar button')) === 8, `${await overlay.shown('.bar button')} buttons`);
  await sleep(2000);

  // Restart asks first; "Keep recording" leaves the take alone.
  await overlay.press('Restart recording');
  check('restart asks before deleting the take', (await overlay.visible('.tray')) && /start over/i.test(await overlay.text('.tray')), await overlay.text('.tray'));
  await demoPage.screenshot({ path: path.join(OUT, '8-restart-confirm.png') });
  await overlay.press('Keep recording');
  await sleep(300);
  let state = await getState();
  check(
    'declining the restart keeps the take',
    !(await overlay.visible('.tray')) && state.session.status === 'recording' && state.session.runningSince === firstTake.session.runningSince,
  );
  await overlay.press('Restart recording');
  const startedOver = Date.now();
  await overlay.press('Start over');
  // Between the takes nothing is recorded; the new take shows as a recording with a new start time.
  const secondTake = await waitForTakeSince(startedOver);
  check(
    'confirming the restart begins a fresh take',
    secondTake.session?.status === 'recording' && secondTake.session.runningSince > firstTake.session.runningSince && secondTake.session.elapsedBase === 0,
    JSON.stringify(secondTake.session),
  );
  await sleep(1200);
  const tClean = await elapsedNow();

  // The pen. With drawing off the page gets the mouse as usual.
  const button = await centerOf('details');
  await demoPage.evaluate(() => {
    window.pageClicks = 0;
    document.addEventListener('click', () => { window.pageClicks += 1; });
  });
  const pageClicks = () => demoPage.evaluate(() => window.pageClicks);
  await demoPage.mouse.click(button.x, button.y);
  check('page receives clicks while drawing is off', (await presses()) === 1 && (await pageClicks()) === 1, `${await presses()} presses`);
  await overlay.press('Draw on the page');
  check('pen button turns drawing on', (await overlay.button('Draw on the page')).on && !!(await overlay.button('Blue')));
  await overlay.press('Blue');
  const [viewWidth, viewHeight] = await demoPage.evaluate(() => [innerWidth, innerHeight]);
  // A wide zigzag, kept clear of the toolbar in the bottom left corner.
  const zigzag = [];
  for (let i = 0; i <= 12; i += 1) zigzag.push([Math.round(viewWidth * (0.25 + 0.045 * i)), Math.round(viewHeight * (i % 2 ? 0.7 : 0.12))]);
  const probe1 = zigzag[0];
  await drag(demoPage, zigzag);
  const tDrawn = await elapsedNow();
  let ink = await overlay.ink(probe1[0], probe1[1]);
  check('a stroke is drawn in the chosen colour', ink[3] > 200 && ink[2] > 200 && ink[0] < 60, `rgba ${ink}`);
  const seenByPage = await pageClicks();
  await demoPage.mouse.click(button.x, button.y);
  check('the pen takes the mouse while drawing', (await presses()) === 1 && (await pageClicks()) === seenByPage, `${await presses()} presses`);
  await demoPage.screenshot({ path: path.join(OUT, '8-drawing.png') });
  await sleep(4200);
  ink = await overlay.ink(probe1[0], probe1[1]);
  check('strokes fade out a few seconds after they are finished', ink[3] === 0, `alpha ${ink[3]}`);
  check('clear is offered only while there is something to clear', (await overlay.button('Clear')).disabled);
  const tFaded = await elapsedNow();
  await sleep(900);

  await overlay.press('Keep');
  check('keep switch turns on', (await overlay.button('Keep')).on);
  await drag(demoPage, zigzag);
  const tKept = await elapsedNow();
  await sleep(4200);
  ink = await overlay.ink(probe1[0], probe1[1]);
  check('kept strokes stay until cleared', ink[3] > 200, `alpha ${ink[3]}`);
  // A screen with twice the pixel density: the canvas must double its pixels and keep the stroke in place.
  const density = await context.newCDPSession(demoPage);
  await density.send('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 2, mobile: false });
  const dense = await overlay.run(function size() {
    window.dispatchEvent(new Event('resize'));
    const canvas = this.querySelector('.ink');
    return [canvas.width, canvas.clientWidth, devicePixelRatio];
  });
  ink = await overlay.ink(probe1[0], probe1[1]);
  await density.send('Emulation.clearDeviceMetricsOverride');
  await density.detach();
  check('drawing uses every pixel of a high-density screen', dense[2] === 2 && dense[0] === dense[1] * 2 && ink[3] > 200, `canvas ${dense[0]} wide for ${dense[1]} at ratio ${dense[2]}, alpha ${ink[3]}`);
  await demoPage.setViewportSize({ width: 1000, height: 600 });
  await sleep(400);
  const resized = await overlay.run(function size() {
    const canvas = this.querySelector('.ink');
    return [canvas.width, canvas.clientWidth, canvas.height, canvas.clientHeight, devicePixelRatio];
  });
  ink = await overlay.ink(probe1[0], probe1[1]);
  check(
    'drawing follows a window resize',
    resized[1] > 960 && resized[1] <= 1000 && resized[3] === 600 && resized[0] === Math.round(resized[1] * resized[4]) && resized[2] === Math.round(resized[3] * resized[4]) && ink[3] > 200,
    `canvas ${resized.slice(0, 4).join('x')} at ratio ${resized[4]}, alpha ${ink[3]}`,
  );
  await demoPage.setViewportSize({ width: viewWidth, height: viewHeight });
  await sleep(300);
  await demoPage.keyboard.press('Escape');
  await sleep(150);
  check(
    'Escape leaves drawing mode and keeps the drawing',
    !(await overlay.button('Draw on the page')).on && !(await overlay.visible('.tray')) && (await overlay.ink(probe1[0], probe1[1]))[3] > 200,
  );
  await demoPage.mouse.click(button.x, button.y);
  check('page receives clicks again after drawing', (await presses()) === 2, `${await presses()} presses`);
  await demoPage.screenshot({ path: path.join(OUT, '8-kept.png') });

  // The toolbar works without a mouse: focus a tool and press Enter.
  await overlay.run(function focus() { this.querySelector('button[aria-label="Blur parts of the page"]').focus(); });
  await demoPage.keyboard.press('Enter');
  const keyboardOn = (await overlay.waitFor('.picker')) && (await overlay.button('Blur parts of the page')).on;
  await demoPage.keyboard.press('Escape');
  await sleep(150);
  check('tools can be turned on and off from the keyboard', keyboardOn && !(await overlay.button('Blur parts of the page')).on && !(await overlay.visible('.picker')));

  // The keyboard commands have no keys of their own; the user assigns them.
  const commands = await helper.evaluate(() => chrome.commands.getAll());
  const unassigned = commands.filter((command) => ['toggle-drawing', 'toggle-blur'].includes(command.name));
  check('drawing and blur have commands without default keys', unassigned.length === 2 && unassigned.every((command) => !command.shortcut && command.description), JSON.stringify(unassigned));
  const fired = await context.serviceWorkers()[0].evaluate(() => {
    chrome.commands.onCommand.dispatch('toggle-drawing');
    return true;
  }).catch((error) => String(error));
  await sleep(400);
  check('the drawing command toggles the pen', (await overlay.button('Draw on the page')).on, String(fired));
  await overlay.press('Clear');
  check('clear removes the drawing', (await overlay.ink(probe1[0], probe1[1]))[3] === 0);
  await overlay.press('Keep');
  await demoPage.keyboard.press('Escape');

  // Click rings.
  check('no ring while click highlight is off', await (async () => {
    await demoPage.mouse.move(viewWidth * 0.8, viewHeight * 0.3);
    await demoPage.mouse.down();
    const rings = await overlay.count('.ring');
    await demoPage.mouse.up();
    return rings === 0;
  })());
  await overlay.press('Highlight clicks');
  check('click highlight toggle turns on', (await overlay.button('Highlight clicks')).on);
  const pressAt = [Math.round(viewWidth * 0.8), Math.round(viewHeight * 0.3)];
  await demoPage.mouse.move(pressAt[0], pressAt[1]);
  await demoPage.mouse.down();
  const ringBox = (await overlay.count('.ring')) === 1 ? await overlay.box('.ring') : null;
  await sleep(150);
  await demoPage.screenshot({ path: path.join(OUT, '8-ring.png') });
  await demoPage.mouse.up();
  check(
    'a ring appears where the mouse is pressed',
    ringBox && Math.abs(ringBox.x + ringBox.width / 2 - pressAt[0]) < 3 && Math.abs(ringBox.y + ringBox.height / 2 - pressAt[1]) < 3,
    JSON.stringify(ringBox),
  );
  await sleep(1000);
  check('the ring fades away', (await overlay.count('.ring')) === 0);
  const rememberedTools = await helper.evaluate(async () => (await chrome.storage.local.get('tools')).tools);
  check('the click highlight choice is remembered', rememberedTools?.clickHighlight === true, JSON.stringify(rememberedTools));

  // Blur.
  await overlay.press('Blur parts of the page');
  await overlay.waitFor('.picker');
  check('blur tool explains how to leave', (await overlay.visible('.picker')) && /Esc/.test(await overlay.text('.tray')), await overlay.text('.tray'));
  let secret = await centerOf('secret');
  await demoPage.mouse.move(secret.x, secret.y);
  await sleep(100);
  const outline = await overlay.box('.pick');
  check(
    'hovering outlines the element that would be blurred',
    Math.abs(outline.x - secret.left) < 3 && Math.abs(outline.y - secret.top) < 3 && Math.abs(outline.width - secret.width) < 5 && /blur/i.test(await overlay.text('.pick')),
    JSON.stringify(outline),
  );
  await demoPage.screenshot({ path: path.join(OUT, '8-blur-pick.png') });
  await demoPage.mouse.click(secret.x, secret.y);
  await sleep(150);
  check('a clicked element is blurred', /blur\(10px\)/.test(await filterOf('secret')), await filterOf('secret'));
  // What a page script might do, on purpose or while redrawing itself.
  await demoPage.evaluate(() => {
    const element = document.getElementById('secret');
    element.removeAttribute('data-tapecast-blur');
    element.style.setProperty('filter', 'none', 'important');
    element.className = 'redrawn';
  });
  await sleep(150);
  check('page scripts cannot switch the blur off', /blur\(10px\)/.test(await filterOf('secret')), await filterOf('secret'));
  await demoPage.evaluate(() => {
    const element = document.getElementById('secret');
    element.removeAttribute('style');
    element.removeAttribute('class');
  });
  // A page that redraws itself drops the attributes it does not know on every
  // update, for as long as the recording lasts. Each frame the page draws is looked at.
  const redrawn = await demoPage.evaluate(async () => {
    const element = document.getElementById('secret');
    const seen = { frames: 0, sharp: 0 };
    let watching = true;
    const watch = () => {
      seen.frames += 1;
      if (getComputedStyle(element).filter === 'none') seen.sharp += 1;
      if (watching) requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
    for (let update = 0; update < 130; update += 1) {
      for (const attribute of [...element.attributes]) if (attribute.name !== 'id') element.removeAttribute(attribute.name);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    watching = false;
    return seen;
  });
  await sleep(300);
  check(
    'the blur outlasts a page that removes its mark again and again',
    redrawn.sharp === 0 && /blur\(10px\)/.test(await filterOf('secret')) && !(await overlay.button('Unblur all')).disabled,
    `${redrawn.sharp} of ${redrawn.frames} frames drawn without the blur during 130 removals; afterwards ${await filterOf('secret')}`,
  );

  // Large type shows through a blur that hides small type, so it gets a stronger one.
  const blurOf = (id) => demoPage.evaluate((name) => {
    const style = getComputedStyle(document.getElementById(name));
    return { radius: Number(/blur\(([\d.]+)px\)/.exec(style.filter)?.[1] || 0), type: parseFloat(style.fontSize), clip: style.clipPath };
  }, id);
  const figure = await centerOf('figure');
  await demoPage.mouse.click(figure.x, figure.y);
  await sleep(150);
  let figureBlur = await blurOf('figure');
  check(
    'large type gets a blur strong enough to hide it, kept inside its box',
    figureBlur.type === 64 && figureBlur.radius >= figureBlur.type / 2 && figureBlur.clip === 'inset(0px)' && (await blurOf('secret')).clip === 'none',
    `${figureBlur.radius}px blur on ${figureBlur.type}px type, clip ${figureBlur.clip}`,
  );
  await demoPage.evaluate(() => document.getElementById('figure').setAttribute('data-tapecast-blur', '10'));
  await sleep(150);
  figureBlur = await blurOf('figure');
  check('page scripts cannot weaken the blur either', figureBlur.radius >= figureBlur.type / 2, `${figureBlur.radius}px blur after the page asked for 10px`);
  const tFigureBlurred = await elapsedNow();

  // A page that takes the mark off the instant it comes back would win every
  // frame, and answering in kind would never end. The element is covered instead.
  const stripperStarted = Date.now();
  await demoPage.evaluate(() => {
    const element = document.getElementById('secret');
    window.stripper = new MutationObserver(() => element.removeAttribute('data-tapecast-blur'));
    window.stripper.observe(element, { attributes: true, attributeFilter: ['data-tapecast-blur'] });
    element.removeAttribute('data-tapecast-blur');
  });
  await sleep(400);
  const responsive = await demoPage.evaluate(() => true).then(() => Date.now() - stripperStarted);
  const near = (a, b) => ['x', 'y', 'width', 'height'].every((side) => Math.abs(a[side] - b[side]) < 1.5);
  const secretBox = async () => {
    const box = await centerOf('secret');
    return { x: box.left, y: box.top, width: box.width, height: box.height };
  };
  let coverBox = (await overlay.count('.cover')) === 1 ? await overlay.box('.cover') : null;
  await demoPage.mouse.move(secret.x, secret.y);
  await sleep(100);
  check(
    'a page that strips the mark at once gets a cover over the element, and the tool says so',
    responsive < 3000 && coverBox && near(coverBox, await secretBox()) && /covered/i.test(await overlay.text('.tray p')) &&
      !(await overlay.button('Unblur all')).disabled && /unblur/i.test(await overlay.text('.pick')),
    `cover ${JSON.stringify(coverBox)}; "${await overlay.text('.tray p')}"; hover says "${await overlay.text('.pick')}"`,
  );
  await demoPage.mouse.move(viewWidth * 0.8, viewHeight * 0.3);
  await demoPage.screenshot({ path: path.join(OUT, '8-blur-cover.png') });
  await demoPage.setViewportSize({ width: 1000, height: 560 });
  await demoPage.evaluate(() => window.scrollTo(0, 60));
  await sleep(300);
  coverBox = await overlay.box('.cover');
  const scrolledBox = await secretBox();
  check('the cover follows the element when the window is resized and scrolled', near(coverBox, scrolledBox) && scrolledBox.y < secret.top - 50, `cover ${JSON.stringify(coverBox)}, element ${JSON.stringify(scrolledBox)}`);
  await demoPage.evaluate(() => window.scrollTo(0, 0));
  await demoPage.setViewportSize({ width: viewWidth, height: viewHeight });
  await sleep(300);
  await demoPage.evaluate(() => {
    window.stripper.disconnect();
    delete window.stripper;
  });
  const badgeBefore = await demoPage.evaluate(() => document.querySelector('.badge').getBoundingClientRect().top);
  const card = await centerOf('card');
  await demoPage.mouse.click(card.left + 30, card.y);
  await sleep(150);
  const badgeAfter = await demoPage.evaluate(() => document.querySelector('.badge').getBoundingClientRect().top);
  check(
    'a blur that would move things on the page is refused',
    (await filterOf('card')) === 'none' && badgeBefore === badgeAfter && /move/i.test(await overlay.text('.tray')),
    `${await filterOf('card')}; ${await overlay.text('.tray p')}`,
  );
  await demoPage.mouse.click(secret.x, secret.y);
  await sleep(150);
  check('clicking a blurred element un-blurs it', (await filterOf('secret')) === 'none' && (await overlay.count('.cover')) === 0, await filterOf('secret'));
  await demoPage.mouse.click(secret.x, secret.y);
  const heading = await demoPage.evaluate(() => {
    const rect = document.querySelector('h1').getBoundingClientRect();
    return { x: rect.left + 40, y: rect.top + rect.height / 2 };
  });
  await demoPage.mouse.click(heading.x, heading.y);
  await demoPage.mouse.move(viewWidth * 0.8, viewHeight * 0.3);
  await demoPage.keyboard.press('Escape');
  await sleep(150);
  check(
    'Escape leaves blur mode and the blur stays',
    !(await overlay.visible('.picker')) && !(await overlay.visible('.tray')) && /blur/.test(await filterOf('secret')),
  );
  check('the page layout is unchanged by the blur', JSON.stringify(await centerOf('secret')) === JSON.stringify(secret));
  await demoPage.mouse.click(button.x, button.y);
  check('page receives clicks again after blurring', (await presses()) === 3, `${await presses()} presses`);
  await demoPage.screenshot({ path: path.join(OUT, '8-blurred.png') });

  // Cancel deletes the take as restart does, so it asks too; "Keep recording" leaves the take alone.
  const openQuestion = () => overlay.run(function question() {
    return [...this.querySelectorAll('.tray .group')].filter((group) => group.getClientRects().length).map((group) => group.textContent).join(' | ');
  });
  await overlay.press('Cancel and delete recording');
  const cancelQuestion = await openQuestion();
  const keepFocused = await overlay.run(function focused() { return this.activeElement?.textContent; });
  await demoPage.screenshot({ path: path.join(OUT, '8-cancel-confirm.png') });
  await overlay.press('Keep recording');
  await sleep(300);
  state = await getState();
  check(
    'cancel asks before deleting a longer take, with the keyboard on Keep recording, and keeping it keeps it',
    /delete this recording/i.test(cancelQuestion) && keepFocused === 'Keep recording' &&
      !(await overlay.visible('.tray')) && state.session.status === 'recording' && state.session.runningSince === secondTake.session.runningSince,
    `"${cancelQuestion}"; focus on ${keepFocused}`,
  );

  // Speaker notes open from the toolbar, in a window the tab recording does not include.
  let notesPromise = context.waitForEvent('page', { predicate: (page) => page.url().includes('notes/notes.html'), timeout: 10000 });
  await overlay.press('Open speaker notes');
  let notes = await notesPromise;
  await notes.waitForFunction(() => document.getElementById('where').textContent.length > 0);
  check(
    'notes opened from the toolbar say they are not in a tab recording',
    /not in the video/i.test(await notes.locator('#where').textContent()) && !(await notes.evaluate(() => document.getElementById('where').classList.contains('warn'))),
    await notes.locator('#where').textContent(),
  );
  await notes.close();
  await demoPage.bringToFront();
  await sleep(1500);
  const tEnd = await elapsedNow();
  const sinceFirstTake = (Date.now() - firstTake.session.runningSince) / 1000;

  viewer = await stopAndOpenViewer();
  await overlay.close();
  const after = await pageState();
  check('everything changed on the page is undone when recording stops', JSON.stringify(after) === JSON.stringify(untouched) && (await filterOf('secret')) === 'none', JSON.stringify(after));
  const toolsFile = path.join(OUT, '8-tools.webm');
  await exportFromViewer(viewer, toolsFile);
  info = probe(toolsFile);
  check(
    'restart discarded the first take',
    Math.abs(info.duration - tEnd) < 1.5 && info.duration < sinceFirstTake - 2,
    `${info.duration}s recorded, ${tEnd.toFixed(1)}s since the restart, ${sinceFirstTake.toFixed(1)}s since the first take began`,
  );
  check('restart left one recording in the library', (await libraryCount(viewer)) === 5, String(await libraryCount(viewer)));
  // The large figure in the video itself: readable before it was blurred, a smear after.
  const figureInVideo = [(figure.left + 6) / viewWidth, (figure.top + 4) / viewHeight, (figure.width - 12) / viewWidth, (figure.height - 8) / viewHeight];
  const [figureSharp, figureSmeared] = [frameContrast(toolsFile, tClean - 0.6, figureInVideo), frameContrast(toolsFile, tEnd - 0.8, figureInVideo)];
  check(
    'large type is unreadable in the recorded video once blurred',
    figureSharp > 60 && figureSmeared < figureSharp * 0.2 && tFigureBlurred < tEnd - 2,
    `contrast ${figureSharp.toFixed(1)} before, ${figureSmeared.toFixed(1)} blurred`,
  );
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tEnd - 0.8), '-i', toolsFile, '-frames:v', '1', path.join(OUT, '8-video-frame-blurred.png')]);
  const shares = [tClean - 0.6, tDrawn + 0.8, tFaded + 0.3, tKept + 1.5].map((seconds) => blueShare(toolsFile, seconds));
  check(
    'the drawing is in the recorded video, and fades there too',
    shares[0] < 0.0005 && shares[1] > 0.004 && shares[2] < 0.0005 && shares[3] > 0.004,
    `blue share before ${shares[0].toFixed(4)}, drawn ${shares[1].toFixed(4)}, faded ${shares[2].toFixed(4)}, kept ${shares[3].toFixed(4)}`,
  );
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tKept + 1.5), '-i', toolsFile, '-frames:v', '1', path.join(OUT, '8-video-frame.png')]);
  await viewer.close();

  // ------------------------------------------------------ 9. speaker notes ---
  console.log('\n9. Speaker notes, and undoing a blur on cancel');
  const notesPages = () => context.pages().filter((page) => page.url().includes('notes/notes.html'));
  const popupPage = await context.newPage();
  await popupPage.setViewportSize({ width: 340, height: 600 });
  await popupPage.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await popupPage.waitForSelector('#idle:not([hidden])');
  check('popup shows the remembered click highlight setting', await popupPage.locator('#click-highlight').isChecked());
  await popupPage.uncheck('#click-highlight');
  await sleep(200);
  check('popup saves the click highlight setting', (await helper.evaluate(async () => (await chrome.storage.local.get('tools')).tools.clickHighlight)) === false);
  await popupPage.check('input[name="source"][value="desktop"]', { force: true });
  check('popup says where the tools and notes will show for a screen recording', /speaker notes are in the video if on screen/i.test(await popupPage.locator('#tools-hint').textContent()), await popupPage.locator('#tools-hint').textContent());
  // Signed in to a server on this computer that can show the round bubble, so no click is needed for it.
  check('popup says sharing the whole screen floats the camera over every app in a round bubble', /your camera floats over every app in a round bubble/i.test(await popupPage.locator('#tools-hint').textContent()), await popupPage.locator('#tools-hint').textContent());
  const desktopFormHeight = await popupPage.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  check('the form fits in the popup window for a window or screen recording too', desktopFormHeight <= 600, `${desktopFormHeight}px of 600`);
  await popupPage.screenshot({ path: path.join(OUT, '9-popup-desktop.png') });
  await popupPage.check('input[name="source"][value="tab"]', { force: true });
  notesPromise = context.waitForEvent('page', { predicate: (page) => page.url().includes('notes/notes.html'), timeout: 10000 });
  await popupPage.click('#notes');
  notes = await notesPromise;
  await notes.waitForSelector('#text');
  const notesWindow = await helper.evaluate(async () => {
    const windows = await chrome.windows.getAll({ populate: true });
    const found = windows.find((window) => window.tabs.some((tab) => (tab.url || '').includes('notes/notes.html')));
    return found ? { type: found.type, tabs: found.tabs.length, width: found.width, height: found.height } : null;
  });
  check('speaker notes open in a small window of their own', notesWindow?.type === 'popup' && notesWindow.tabs === 1, JSON.stringify(notesWindow));
  check('notes say plainly when they can be in a video', /does not show this window/i.test(await notes.locator('#where').textContent()));
  await notes.fill('#text', 'Welcome everyone.\nToday: the quarterly numbers.');
  await notes.click('#larger');
  await notes.click('#larger');
  await notes.waitForFunction(() => /saved/i.test(document.getElementById('saved').textContent), null, { timeout: 5000 });
  await notes.screenshot({ path: path.join(OUT, '9-notes.png') });
  await notes.close();
  if (!popupPage.isClosed()) await popupPage.close();

  await pressToolbarButton(demoPage);
  reply = await start({ mode: 'screen', source: 'desktop', micId: 'none', captureAudio: false }, demoTab);
  await waitForStatus('recording');
  await demoPage.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
  overlay = await openOverlay(demoPage);
  await overlay.waitFor('.bar');
  notesPromise = context.waitForEvent('page', { predicate: (page) => page.url().includes('notes/notes.html'), timeout: 10000 });
  await overlay.press('Open speaker notes');
  notes = await notesPromise;
  await notes.waitForSelector('#text');
  check('notes are remembered', (await notes.inputValue('#text')) === 'Welcome everyone.\nToday: the quarterly numbers.', await notes.inputValue('#text'));
  check('text size is remembered', (await notes.evaluate(() => getComputedStyle(document.getElementById('text')).fontSize)) === '22px');
  await notes.waitForFunction(() => document.getElementById('where').classList.contains('warn'), null, { timeout: 5000 }).catch(() => {});
  check('notes warn that a screen recording will show them', /will be in the video/i.test(await notes.locator('#where').textContent()), await notes.locator('#where').textContent());
  await notes.screenshot({ path: path.join(OUT, '9-notes-screen.png') });
  await message({ type: 'notes:open' });
  await sleep(500);
  check('asking for the notes again reuses the open window', notesPages().length === 1, String(notesPages().length));

  await notes.fill('#text', Array.from({ length: 80 }, (_, i) => `Point ${i + 1}`).join('\n'));
  await notes.press('#text', 'Control+Home');
  await notes.evaluate(() => {
    const speed = document.getElementById('speed');
    speed.value = '10';
    speed.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await notes.click('#scroll');
  await sleep(1500);
  const scrolled = await notes.evaluate(() => document.getElementById('text').scrollTop);
  await notes.click('#scroll');
  await sleep(300);
  const stoppedAt = await notes.evaluate(() => document.getElementById('text').scrollTop);
  await sleep(500);
  check(
    'auto-scroll moves the notes slowly and stops on request',
    scrolled > 20 && scrolled < 200 && (await notes.evaluate(() => document.getElementById('text').scrollTop)) === stoppedAt,
    `${scrolled}px after 1.5 s`,
  );
  await notes.setViewportSize({ width: 300, height: 420 });
  await notes.screenshot({ path: path.join(OUT, '9-notes-narrow.png') });

  // Cancelling must undo a blur just as stopping does.
  await demoPage.bringToFront();
  await overlay.press('Blur parts of the page');
  await overlay.waitFor('.picker');
  secret = await centerOf('secret');
  await demoPage.mouse.click(secret.x, secret.y);
  await sleep(150);
  check('blur works on a page inside a screen recording', /blur/.test(await filterOf('secret')), await filterOf('secret'));
  const figureAgain = await centerOf('figure');
  await demoPage.mouse.click(figureAgain.x, figureAgain.y);
  await overlay.press('Unblur all');
  await sleep(400);
  check(
    'Unblur all clears every blur and nothing puts one back',
    (await filterOf('secret')) === 'none' && (await filterOf('figure')) === 'none' && (await overlay.button('Unblur all')).disabled &&
      (await demoPage.locator('[data-tapecast-blur]').count()) === 0,
    `${await filterOf('secret')}, ${await filterOf('figure')}`,
  );
  await demoPage.mouse.click(secret.x, secret.y);
  await sleep(150);
  await message({ type: 'control', action: 'cancel' });
  await waitForStatus('idle');
  await sleep(500);
  await overlay.close();
  check('everything changed on the page is undone when recording is cancelled', JSON.stringify(await pageState()) === JSON.stringify(untouched) && (await filterOf('secret')) === 'none', JSON.stringify(await pageState()));
  await notes.close();

  const shortcuts = await context.newPage();
  await shortcuts.goto(`chrome-extension://${extensionId}/options/options.html`);
  await shortcuts.waitForSelector('#shortcuts dt');
  const shortcutRows = await shortcuts.evaluate(() =>
    Object.fromEntries([...document.querySelectorAll('#shortcuts dt')].map((name) => [name.textContent, name.nextElementSibling.textContent])));
  check(
    'settings list the shortcuts, with drawing and blur not set',
    shortcutRows['Turn drawing on the page on or off'] === 'Not set' && shortcutRows['Turn the blur tool on or off'] === 'Not set' && Object.keys(shortcutRows).length === 6,
    JSON.stringify(shortcutRows),
  );
  await shortcuts.locator('#shortcuts').scrollIntoViewIfNeeded();
  await shortcuts.screenshot({ path: path.join(OUT, '9-shortcuts.png') });
  await shortcuts.close();


  // ------------------------------------------ 10. camera look in the popup ---
  console.log('\n10. Camera background, bubble options and microphone switches in the popup');
  await helper.evaluate(() => chrome.storage.local.remove(['camera', 'bubble']));
  const popupUrl = `chrome-extension://${extensionId}/popup/popup.html`;
  const lookPopup = await context.newPage();
  await lookPopup.setViewportSize({ width: 340, height: 600 });
  await lookPopup.goto(popupUrl);
  await lookPopup.waitForSelector('#idle:not([hidden])');
  await lookPopup.check('input[name="mode"][value="screen+cam"]', { force: true });
  const backgroundChoices = await lookPopup.locator('#background option').allTextContents();
  check(
    'popup offers the camera background beside the camera',
    (await lookPopup.locator('#background').isVisible()) && backgroundChoices.join() === 'No blur,Light blur,Strong blur' && (await lookPopup.inputValue('#background')) === 'off',
    backgroundChoices.join(', '),
  );
  await lookPopup.selectOption('#background', 'strong');
  await sleep(200);
  check('popup remembers the camera background', (await stored('camera'))?.background === 'strong', JSON.stringify(await stored('camera')));
  const formHeight = await lookPopup.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  check('the form still fits in the popup window', formHeight <= 600, `${formHeight}px of 600`);
  await lookPopup.screenshot({ path: path.join(OUT, '10-popup.png') });
  await lookPopup.check('input[name="mode"][value="screen"]', { force: true });
  check('a recording without the camera hides the camera fields', !(await lookPopup.locator('#background').isVisible()) && !(await lookPopup.locator('#cam').isVisible()));
  await lookPopup.check('input[name="mode"][value="screen+cam"]', { force: true });

  await lookPopup.click('#more');
  const lookChoices = () => lookPopup.evaluate(() => {
    const form = document.getElementById('look');
    return {
      background: form.elements.background.value,
      size: form.elements.size.value,
      shape: form.elements.shape.value,
      mirror: document.getElementById('mirror').checked,
      noise: document.getElementById('noise-suppression').checked,
      echo: document.getElementById('echo-cancellation').checked,
    };
  });
  check(
    'options open in place of the form, with the keyboard on Back',
    (await lookPopup.locator('#look').isVisible()) && !(await lookPopup.locator('#idle').isVisible()) && (await lookPopup.evaluate(() => document.activeElement.id)) === 'look-back',
  );
  check(
    'options show the camera background just chosen and the defaults for the rest',
    JSON.stringify(await lookChoices()) === JSON.stringify({ background: 'strong', size: 'm', shape: 'circle', mirror: true, noise: true, echo: true }),
    JSON.stringify(await lookChoices()),
  );
  check(
    'floating over other apps is on by default in a round bubble; the square browser window is only an option, off by default',
    (await lookPopup.isChecked('#float-over-apps')) && !(await lookPopup.isDisabled('#float-over-apps')) && /in a round bubble/i.test(await lookPopup.locator('#float-hint').textContent()) &&
      !(await lookPopup.isChecked('#float-window')) && /one click in the recorder tab/i.test(await lookPopup.locator('#float-window-hint').textContent()),
    await lookPopup.locator('#float-hint').textContent(),
  );
  const optionsHeight = await lookPopup.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
  check('the options fit in the popup window', optionsHeight <= 600, `${optionsHeight}px of 600`);
  await lookPopup.uncheck('#float-over-apps');
  // Chosen with the arrow keys, as someone without a mouse would.
  await lookPopup.focus('input[name="size"][value="m"]');
  await lookPopup.keyboard.press('ArrowRight');
  await lookPopup.focus('input[name="shape"][value="circle"]');
  await lookPopup.keyboard.press('ArrowRight');
  await lookPopup.uncheck('#mirror');
  await lookPopup.uncheck('#echo-cancellation');
  await sleep(300);
  const savedLook = { camera: await stored('camera'), bubble: await stored('bubble'), settings: await stored('settings') };
  check(
    'bubble size, shape and mirror are remembered',
    savedLook.bubble?.size === 'l' && savedLook.camera?.shape === 'rounded' && savedLook.camera?.mirror === false && savedLook.camera?.background === 'strong',
    JSON.stringify({ camera: savedLook.camera, bubble: savedLook.bubble }),
  );
  check(
    'microphone switches are remembered',
    savedLook.settings?.echoCancellation === false && savedLook.settings?.noiseSuppression === true,
    JSON.stringify({ noiseSuppression: savedLook.settings?.noiseSuppression, echoCancellation: savedLook.settings?.echoCancellation }),
  );
  check('microphone switches can be changed before a recording', !(await lookPopup.locator('#echo-cancellation').isDisabled()) && !(await lookPopup.locator('#mic-hint').isVisible()));
  check('switching floating off is remembered', savedLook.settings?.floatOverApps === false, JSON.stringify({ floatOverApps: savedLook.settings?.floatOverApps }));
  await lookPopup.screenshot({ path: path.join(OUT, '10-popup-options.png') });
  await lookPopup.click('#look-back');
  check('Back returns to the form and to the button that opened the options', (await lookPopup.locator('#idle').isVisible()) && (await lookPopup.evaluate(() => document.activeElement.id)) === 'more');
  await lookPopup.reload();
  await lookPopup.waitForSelector('#idle:not([hidden])');
  await lookPopup.click('#more');
  check(
    'a reopened popup shows what was chosen',
    JSON.stringify(await lookChoices()) === JSON.stringify({ background: 'strong', size: 'l', shape: 'rounded', mirror: false, noise: true, echo: false }) &&
      !(await lookPopup.isChecked('#float-over-apps')),
    JSON.stringify(await lookChoices()),
  );
  await lookPopup.click('#look-back');
  await lookPopup.check('input[name="source"][value="desktop"]', { force: true });
  check('with floating off the popup says the camera stays in browser tabs', /stay in browser tabs; floating is under Options/i.test(await lookPopup.locator('#tools-hint').textContent()), await lookPopup.locator('#tools-hint').textContent());
  await lookPopup.check('input[name="source"][value="tab"]', { force: true });
  await lookPopup.click('#more');
  await lookPopup.check('#float-over-apps');
  await sleep(200);
  check('switching it on again is remembered', (await stored('settings'))?.floatOverApps === true);
  await lookPopup.emulateMedia({ colorScheme: 'dark' });
  await lookPopup.screenshot({ path: path.join(OUT, '10-popup-options-dark.png') });
  await lookPopup.close();

  // --------------------------------------- 11. blur and bubble while recording ---
  console.log('\n11. Background blur and bubble options while recording a tab with the camera');
  /** The camera bubble's frame on a page, once the overlay has added it. */
  const bubbleFrameOf = async (page) => {
    for (let tries = 0; tries < 50; tries += 1) {
      const found = page.frames().find((frame) => frame.url().includes('camera/camera.html'));
      if (found) return found;
      await sleep(100);
    }
    throw new Error('The camera bubble did not appear');
  };
  /** What the bubble's frame reports and shows. */
  const bubbleStatus = (frame) => frame.evaluate(() => ({
    ...document.documentElement.dataset,
    canvasShown: !document.getElementById('blurred').hidden,
    cameraOpacity: getComputedStyle(document.getElementById('video')).opacity,
    cameraTransform: getComputedStyle(document.getElementById('video')).transform,
    live: !!document.getElementById('video').srcObject?.active,
    notice: document.getElementById('notice').hidden ? '' : document.getElementById('notice').textContent.trim(),
  }));
  const blurIsOn = (status) => status.blur === 'on' && Number(status.blurFrames) > 5;
  /** A screenshot of the bubble and a little of the page around it. */
  const shootBubble = async (page, shadow, name) => {
    const box = await shadow.box('.bubble');
    const clip = { x: Math.max(0, box.x - 20), y: Math.max(0, box.y - 44), width: box.width + 40, height: box.height + 64 };
    await page.screenshot({ path: path.join(OUT, name), clip });
  };

  await demoPage.bringToFront();
  await pressToolbarButton(demoPage);
  reply = await start({}, demoTab);
  check('start accepted', reply?.ok, JSON.stringify(reply));
  await waitForStatus('recording');
  await demoPage.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
  overlay = await openOverlay(demoPage);
  await overlay.waitFor('.bar');
  const bubbleFrame = await bubbleFrameOf(demoPage);
  let blurStatus = await waitForBlur(() => bubbleStatus(bubbleFrame), blurIsOn);
  check('the segmenter loads and blurs the pictures in the bubble', blurIsOn(blurStatus) && blurStatus.canvasShown, JSON.stringify(blurStatus));
  check('the plain camera stays hidden while the blur is on', blurStatus.cameraOpacity === '0', `opacity ${blurStatus.cameraOpacity}`);
  await sleep(2000);
  const blurLater = await bubbleStatus(bubbleFrame);
  const blurredPerSecond = (Number(blurLater.blurFrames) - Number(blurStatus.blurFrames)) / 2;
  // The fake camera gives 20 pictures a second; the limit leaves room for a busy machine.
  check('the bubble is blurred at 12 pictures a second or more', blurredPerSecond >= 12, `${blurredPerSecond} a second, ${blurLater.blurMs} ms each`);
  const frameShape = () => overlay.run(function shape() { return getComputedStyle(this.querySelector('.bubble .frame')).borderRadius; });
  let bubbleBox = await overlay.box('.bubble');
  check('the bubble opens with the remembered size and shape', bubbleBox.width === 300 && (await frameShape()) !== '50%', `${bubbleBox.width}px wide, corner radius ${await frameShape()}`);
  // The fake camera shows a test pattern with nobody in it, so all of it is background.
  const strong = await cameraSharpnessOverTime(bubbleFrame);
  check('strong blur softens the whole picture when nobody is in it', strong.ratio < 0.2, `sharpness ${strong.shown.toFixed(1)} shown, ${strong.plain.toFixed(1)} plain`);
  await shootBubble(demoPage, overlay, '11-bubble-large-rounded-strong.png');

  check('toolbar offers camera options while the camera is recorded', (await overlay.shown('.bar button')) === 9 && !!(await overlay.button('Camera options')), `${await overlay.shown('.bar button')} buttons`);
  await overlay.press('Camera options');
  const pressed = async (...names) => (await Promise.all(names.map((name) => overlay.button(name)))).map((found) => !!found?.on);
  check(
    'camera options in the toolbar show the current choices',
    (await overlay.visible('.tray')) && (await pressed('Large bubble', 'Bubble with rounded corners', 'Strong background blur', 'Mirror')).join() === 'true,true,true,false',
    (await pressed('Large bubble', 'Bubble with rounded corners', 'Strong background blur', 'Mirror')).join(),
  );
  await demoPage.screenshot({ path: path.join(OUT, '11-camera-options.png') });

  await overlay.press('Light background blur');
  await sleep(1200);
  const light = await cameraSharpnessOverTime(bubbleFrame);
  check(
    'light blur softens the picture, and less than strong blur',
    light.ratio < 0.7 && light.ratio > strong.ratio * 1.3 && (await stored('camera')).background === 'light',
    `sharpness kept: ${(light.ratio * 100).toFixed(1)}% with light blur, ${(strong.ratio * 100).toFixed(1)}% with strong blur`,
  );
  await shootBubble(demoPage, overlay, '11-bubble-large-rounded-light.png');

  await overlay.press('No background blur');
  await sleep(600);
  blurStatus = await bubbleStatus(bubbleFrame);
  await sleep(1000);
  const idleStatus = await bubbleStatus(bubbleFrame);
  check(
    'switching the blur off shows the plain camera and stops the work',
    blurStatus.blur === 'off' && !blurStatus.canvasShown && blurStatus.cameraOpacity === '1' && idleStatus.blurFrames === blurStatus.blurFrames,
    JSON.stringify(idleStatus),
  );
  await shootBubble(demoPage, overlay, '11-bubble-large-rounded-off.png');

  await overlay.press('Round bubble');
  check('the shape changes at once and is remembered', (await frameShape()) === '50%' && (await stored('camera')).shape === 'circle', await frameShape());
  await overlay.press('Small bubble');
  const smallWidth = (await overlay.box('.bubble')).width;
  await shootBubble(demoPage, overlay, '11-bubble-small-circle.png');
  await overlay.press('Medium bubble');
  bubbleBox = await overlay.box('.bubble');
  check('the size changes at once and is remembered', smallWidth === 132 && bubbleBox.width === 196 && (await stored('bubble')).size === 'm', `${smallWidth}px, then ${bubbleBox.width}px`);
  const unmirrored = (await bubbleStatus(bubbleFrame)).cameraTransform;
  await overlay.press('Mirror');
  await sleep(200);
  const mirrored = (await bubbleStatus(bubbleFrame)).cameraTransform;
  check(
    'the mirror switch flips the picture and is remembered',
    unmirrored === 'none' && /^matrix\(-1,/.test(mirrored) && (await stored('camera')).mirror === true,
    `${unmirrored}, then ${mirrored}`,
  );
  await shootBubble(demoPage, overlay, '11-bubble-medium-circle-mirrored.png');

  // In a narrow window the options sit above the toolbar, where the bubble is.
  await demoPage.setViewportSize({ width: 520, height: 700 });
  await sleep(400);
  const [trayBox, movedBox] = [await overlay.box('.tray'), await overlay.box('.bubble')];
  const covered = movedBox.x < trayBox.x + trayBox.width && movedBox.x + movedBox.width > trayBox.x && movedBox.y < trayBox.y + trayBox.height && movedBox.y + movedBox.height > trayBox.y;
  check('the bubble moves clear of the camera options in a narrow window', !covered && movedBox.y >= 0, `bubble ends at ${Math.round(movedBox.y + movedBox.height)}px, options start at ${Math.round(trayBox.y)}px`);
  await demoPage.screenshot({ path: path.join(OUT, '11-camera-options-narrow.png') });
  await demoPage.setViewportSize({ width: viewWidth, height: viewHeight });
  await sleep(300);
  await overlay.run(function focus() { this.querySelector('.tray .group:not([hidden]) .done').focus(); });
  await demoPage.keyboard.press('Escape');
  await sleep(150);
  check(
    'Escape closes the camera options and hands the keyboard back to their button',
    !(await overlay.visible('.tray')) && (await overlay.run(function focused() { return this.activeElement?.getAttribute('aria-label'); })) === 'Camera options',
  );

  // The popup changes the same things while the recording runs.
  const livePopup = await context.newPage();
  await livePopup.setViewportSize({ width: 340, height: 600 });
  await livePopup.goto(popupUrl);
  await livePopup.waitForSelector('#active:not([hidden])');
  await livePopup.click('#more-active');
  check(
    'popup offers the camera options while recording and locks the microphone switches',
    (await livePopup.locator('#look').isVisible()) && (await livePopup.locator('#noise-suppression').isDisabled()) &&
      (await livePopup.locator('#echo-cancellation').isDisabled()) && /next recording/i.test(await livePopup.locator('#mic-hint').textContent()),
  );
  await livePopup.focus('input[name="background"][value="off"]');
  await livePopup.keyboard.press('ArrowRight');
  await livePopup.keyboard.press('ArrowRight');
  await livePopup.screenshot({ path: path.join(OUT, '11-popup-recording.png') });
  await livePopup.close();
  await demoPage.bringToFront();
  blurStatus = await waitForBlur(() => bubbleStatus(bubbleFrame), (status) => status.blur === 'on' && status.canvasShown);
  check('blur switched on from the popup starts during the recording', blurStatus.blur === 'on' && blurStatus.canvasShown && (await stored('camera')).background === 'strong', JSON.stringify(blurStatus));

  // With another tab in front the bubble must keep its blur. This browser goes
  // on drawing every tab, in front or not, so the check cannot show what
  // everyday Chrome does with a recorded tab in the background.
  const elsewhere = await context.newPage();
  await elsewhere.goto(`${demoUrl}?elsewhere`);
  await elsewhere.bringToFront();
  await sleep(400);
  const framesBehind = Number((await bubbleStatus(bubbleFrame)).blurFrames);
  await sleep(1500);
  const framesBehindLater = Number((await bubbleStatus(bubbleFrame)).blurFrames);
  check('the bubble keeps being blurred while another tab is in front', framesBehindLater - framesBehind >= 12, `${framesBehindLater - framesBehind} pictures in 1.5 s`);
  await elsewhere.close();
  await demoPage.bringToFront();
  await sleep(800);
  const tBubble = await elapsedNow();
  viewer = await stopAndOpenViewer();
  await overlay.close();
  const bubbleFile = path.join(OUT, '11-bubble.webm');
  await exportFromViewer(viewer, bubbleFile);
  info = probe(bubbleFile);
  check('tab recording with a blurred bubble has video and audio', info.video && info.audio && info.duration > 8, `${info.video?.width}x${info.video?.height}, ${info.duration}s`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, tBubble - 0.5)), '-i', bubbleFile, '-frames:v', '1', path.join(OUT, '11-video-frame.png')]);
  await viewer.close();

  // ------------------------------------------- 12. camera only, with blur ---
  console.log('\n12. Camera-only recording with background blur, switched off half way');
  reply = await start({ mode: 'cam', noiseSuppression: true, echoCancellation: false }, demoTab);
  await waitForStatus('recording');
  const stagePage = context.pages().find((page) => page.url().includes('recorder/recorder.html'));
  const stageStatus = () => stagePage.evaluate(() => ({
    ...document.getElementById('stage').dataset,
    note: document.getElementById('note').hidden ? '' : document.getElementById('note').textContent,
    previewTransform: getComputedStyle(document.getElementById('preview')).transform,
  }));
  let stage = await waitForBlur(stageStatus, blurIsOn);
  check('the segmenter loads and blurs the camera that is recorded', blurIsOn(stage) && stage.note === '', JSON.stringify(stage));
  check(
    'the microphone is opened with the chosen noise and echo switches',
    stage.noiseSuppression === 'true' && stage.echoCancellation === 'false',
    `noise suppression ${stage.noiseSuppression}, echo cancellation ${stage.echoCancellation}`,
  );
  await sleep(2000);
  const stageLater = await stageStatus();
  const recordedPerSecond = (Number(stageLater.blurFrames) - Number(stage.blurFrames)) / 2;
  check('the recorded camera is blurred at 12 pictures a second or more', recordedPerSecond >= 12, `${recordedPerSecond} a second at 1280x720, ${stageLater.blurMs} ms each`);
  check(
    'the camera-only page has its own background and mirror controls',
    (await stagePage.locator('#look').isVisible()) && (await stagePage.inputValue('#background')) === 'strong' && (await stagePage.isChecked('#mirror')) && /^matrix\(-1,/.test(stage.previewTransform),
    stage.previewTransform,
  );
  await stagePage.screenshot({ path: path.join(OUT, '12-camera-strong.png') });
  const tBlurred = await elapsedNow();
  await sleep(1200);
  // The recording needs every picture, also while its tab is behind another one.
  const blurredInOneSecond = async () => {
    const before = Number((await stageStatus()).blurFrames);
    await sleep(1000);
    return Number((await stageStatus()).blurFrames) - before;
  };
  await demoPage.bringToFront();
  await sleep(300);
  const behind = await blurredInOneSecond();
  check('the recorded camera keeps being blurred while its tab is in the background', behind >= 8, `${behind} pictures in 1 s`);
  // This browser calls every tab visible, so the page is also told that it is hidden.
  await stagePage.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  await sleep(300);
  const hiddenWhileRecording = await blurredInOneSecond();
  await stagePage.evaluate(() => delete document.hidden);
  check('the recorded camera keeps being blurred when its page says it is hidden', hiddenWhileRecording >= 8, `${hiddenWhileRecording} pictures in 1 s`);
  // A paused recording takes no pictures, so only a preview somebody can see is worth blurring.
  await message({ type: 'control', action: 'toggle-pause' });
  await waitForStatus('paused');
  await sleep(300);
  const pausedInView = await blurredInOneSecond();
  await stagePage.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  await sleep(300);
  const pausedOutOfView = await blurredInOneSecond();
  await stagePage.evaluate(() => delete document.hidden);
  check('a paused recording keeps its preview blurred while it can be seen', pausedInView >= 8, `${pausedInView} pictures in 1 s`);
  check('a paused recording that cannot be seen does no blur work', pausedOutOfView <= 1, `${pausedOutOfView} pictures in 1 s`);
  await stagePage.bringToFront();
  await message({ type: 'control', action: 'toggle-pause' });
  await waitForStatus('recording');
  await sleep(500);
  await stagePage.selectOption('#background', 'off');
  await stagePage.uncheck('#mirror');
  stage = await waitForBlur(stageStatus, (status) => status.blur === 'off');
  check('blur and mirror can be switched off while recording', stage.blur === 'off' && stage.previewTransform === 'none' && (await stored('camera')).background === 'off' && (await stored('camera')).mirror === false, JSON.stringify(stage));
  await sleep(1500);
  const tPlain = await elapsedNow();
  await stagePage.screenshot({ path: path.join(OUT, '12-camera-off.png') });
  await sleep(1200);
  const tStop = await elapsedNow();
  viewer = await stopAndOpenViewer();
  const blurFile = path.join(OUT, '12-camera-blur.webm');
  await exportFromViewer(viewer, blurFile);
  info = probe(blurFile);
  check(
    'camera recording made with blur is a valid video with sound',
    info.video?.width === 1280 && info.video?.height === 720 && info.audio?.codec_name === 'opus' && Math.abs(info.duration - tStop) < 1.5,
    `${info.video?.codec_name} ${info.video?.width}x${info.video?.height} + ${info.audio?.codec_name}, ${info.duration}s`,
  );
  const [pictures, sound] = [streamTimes(blurFile, 'v'), streamTimes(blurFile, 'a')];
  check(
    'picture and sound start and end together',
    pictures.first < 0.5 && sound.first < 0.5 && Math.abs(pictures.last - sound.last) < 0.5,
    `picture ${pictures.first.toFixed(2)}s to ${pictures.last.toFixed(2)}s, sound ${sound.first.toFixed(2)}s to ${sound.last.toFixed(2)}s`,
  );
  check('the blurred recording keeps a steady picture rate', pictures.count / info.duration >= 12, `${(pictures.count / info.duration).toFixed(1)} pictures a second`);
  const [savedBlurred, savedPlain] = [frameSharpness(blurFile, tBlurred), frameSharpness(blurFile, tPlain)];
  check(
    'the saved video is blurred while blur is on and sharp after it is switched off',
    savedBlurred < savedPlain * 0.3,
    `sharpness ${savedBlurred.toFixed(1)} at ${tBlurred.toFixed(1)}s, ${savedPlain.toFixed(1)} at ${tPlain.toFixed(1)}s`,
  );
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tBlurred), '-i', blurFile, '-frames:v', '1', path.join(OUT, '12-video-frame-blurred.png')]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tPlain), '-i', blurFile, '-frames:v', '1', path.join(OUT, '12-video-frame-plain.png')]);
  await viewer.close();

  // ------------------------------------------------ 13. a person on camera ---
  // The fake camera plays one still picture here: a painted portrait (the young
  // Mozart, 1763, in the public domain; the copy MediaPipe tests its own model
  // with, from storage.googleapis.com/mediapipe-assets/mozart_square.jpg) with a
  // checkerboard added on the wall behind him. test/assets/person.mjpeg is that
  // picture as a one-frame clip.
  console.log('\n13. A person on camera stays sharp while the wall behind is blurred');
  const FACE = [0.2, 0.25, 0.45, 0.58];
  const WALL = [0.7, 0.06, 0.84, 0.26]; // inside the checkerboard
  const person = await openBrowser(EXT, [`--use-file-for-fake-video-capture=${path.join(ROOT, 'test/assets/person.mjpeg')}`]);
  try {
    const page = await person.context.newPage();
    await page.goto(demoUrl);
    const tab = await person.tabIdOf(page);
    await person.helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'strong', shape: 'circle', mirror: true }, bubble: { size: 'l', x: null, y: null } }));
    await person.pressToolbarButton(page);
    await person.start({ micId: 'none', captureAudio: false }, tab);
    await person.waitForStatus('recording');
    await page.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
    const shadow = await openOverlay(page);
    const frame = await bubbleFrameOf(page);
    const status = await waitForBlur(() => bubbleStatus(frame), blurIsOn);
    check('the segmenter runs on the portrait', blurIsOn(status), JSON.stringify(status));
    await sleep(500);
    let [face, wall] = [await cameraSharpness(frame, FACE), await cameraSharpness(frame, WALL)];
    check('with strong blur the face stays sharp', face.ratio > 0.7, `${(face.ratio * 100).toFixed(0)}% of its sharpness kept`);
    check('with strong blur the wall behind is blurred', wall.ratio < 0.1, `${(wall.ratio * 100).toFixed(1)}% of its sharpness kept`);
    await shootBubble(page, shadow, '13-person-strong.png');
    await person.helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'light', shape: 'rounded', mirror: true } }));
    await sleep(1200);
    [face, wall] = [await cameraSharpness(frame, FACE), await cameraSharpness(frame, WALL)];
    check('with light blur the face stays sharp and the wall is softened', face.ratio > 0.7 && wall.ratio < 0.5, `face ${(face.ratio * 100).toFixed(0)}%, wall ${(wall.ratio * 100).toFixed(0)}%`);
    await shootBubble(page, shadow, '13-person-light.png');
    await person.helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'off', shape: 'rounded', mirror: true } }));
    await sleep(800);
    await shootBubble(page, shadow, '13-person-off.png');
    await shadow.close();
    await person.message({ type: 'control', action: 'cancel' });
    await person.waitForStatus('idle');
  } finally {
    await person.close();
  }

  // -------------------------------------------- 14. blur that cannot start ---
  console.log('\n14. When the blur cannot start, the camera is shown and recorded as it is');
  const NO_BLUR = path.join(OUT, 'ext-no-blur');
  fs.cpSync(EXT, NO_BLUR, { recursive: true });
  fs.rmSync(path.join(NO_BLUR, 'vendor/mediapipe/wasm/vision_wasm_internal.wasm'));
  const broken = await openBrowser(NO_BLUR);
  try {
    const page = await broken.context.newPage();
    await page.goto(demoUrl);
    const tab = await broken.tabIdOf(page);
    await broken.helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'strong', shape: 'circle', mirror: true }, bubble: { size: 'l', x: null, y: null } }));
    await broken.pressToolbarButton(page);
    await broken.start({ micId: 'none', captureAudio: false }, tab);
    await broken.waitForStatus('recording');
    await page.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
    const shadow = await openOverlay(page);
    const frame = await bubbleFrameOf(page);
    const status = await waitForBlur(() => bubbleStatus(frame), (found) => found.blur === 'failed');
    check('the bubble shows the plain camera', status.blur === 'failed' && status.live && status.cameraOpacity === '1' && !status.canvasShown, JSON.stringify(status));
    check('the bubble says that background blur is not available', /not available/i.test(status.notice), status.notice);
    await shootBubble(page, shadow, '14-bubble-no-blur.png');
    await shadow.close();
    await broken.message({ type: 'control', action: 'cancel' });
    await broken.waitForStatus('idle');

    await broken.start({ mode: 'cam' }, tab);
    await broken.waitForStatus('recording');
    const recorderPage = broken.context.pages().find((found) => found.url().includes('recorder/recorder.html'));
    const note = await recorderPage.waitForFunction(() => !document.getElementById('note').hidden && document.getElementById('note').textContent, null, { timeout: 10000 }).then((found) => found.jsonValue(), () => '');
    check('the camera-only page says the camera is recorded as it is', /blur could not start/i.test(note), note);
    const microphone = await recorderPage.evaluate(() => ({ ...document.getElementById('stage').dataset }));
    check(
      'noise suppression and echo cancellation are on unless switched off',
      microphone.noiseSuppression === 'true' && microphone.echoCancellation === 'true',
      `noise suppression ${microphone.noiseSuppression}, echo cancellation ${microphone.echoCancellation}`,
    );
    await sleep(2500);
    await recorderPage.screenshot({ path: path.join(OUT, '14-camera-no-blur.png') });
    const brokenViewer = await broken.stopAndOpenViewer();
    const plainFile = path.join(OUT, '14-camera-no-blur.webm');
    await exportFromViewer(brokenViewer, plainFile);
    const plain = probe(plainFile);
    check('the recording is made all the same, with picture and sound', plain.video && plain.audio && plain.duration > 2, `${plain.video?.width}x${plain.video?.height}, ${plain.duration}s`);
  } finally {
    await broken.close();
  }

  // -------------------------------------------- 15. what the extension ships ---
  console.log('\n15. The blur runs from files inside the extension');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'));
  check(
    'extension pages may run WebAssembly and nothing more',
    manifest.content_security_policy?.extension_pages === "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    manifest.content_security_policy?.extension_pages,
  );
  const vendor = path.join(ROOT, 'extension/vendor/mediapipe');
  const notice = fs.readFileSync(path.join(vendor, 'NOTICE'), 'utf8');
  const vendored = ['vision_bundle.mjs', 'wasm/vision_wasm_internal.js', 'wasm/vision_wasm_internal.wasm', 'selfie_segmenter.tflite', 'LICENSE'];
  const unlisted = vendored.filter((name) => !notice.includes(crypto.createHash('sha256').update(fs.readFileSync(path.join(vendor, name))).digest('hex')));
  check('every vendored file matches the checksum in its NOTICE', unlisted.length === 0, unlisted.join(', ') || `${vendored.length} files`);
  const reporting = vendored.slice(0, 2).filter((name) => /https?:\/\/[^"'\s]*(googleapis|google-analytics|gstatic|doubleclick)/i.test(fs.readFileSync(path.join(vendor, name), 'utf8')));
  check('the vendored code has no address to report to', reporting.length === 0, reporting.join(', '));

  // --------------------------------- 16. restart meets stop and restart ---
  console.log('\n16. Stop, or a second restart, arriving in the middle of a restart');
  const viewerUrl = `chrome-extension://${extensionId}/viewer/viewer.html`;
  /** What the library lists: how many recordings, and how many of them were left unfinished. */
  const libraryNow = async () => {
    const page = await context.newPage();
    await page.goto(viewerUrl);
    await page.waitForFunction(() => document.querySelector('#list li') || !document.getElementById('list-empty').hidden);
    const found = { count: await libraryCount(page), unfinished: await page.locator('#list .sub', { hasText: /recording now|recovered/ }).count() };
    await page.close();
    return found;
  };
  /** Sends control actions with nothing in between, as a second key press or a queued message would arrive. */
  const sendTogether = (...actions) => helper.evaluate((list) => Promise.all(list.map((action) => chrome.runtime.sendMessage({ type: 'control', action }))), actions);
  const libraryBefore = await libraryNow();
  const errorsBefore = pageErrors.length;

  await start({ mode: 'cam' }, demoTab);
  await waitForStatus('recording');
  await sleep(1500);
  await sendTogether('restart', 'stop');
  const endedAfterStop = await waitForStatus('idle', 10000).then(() => true, () => false);
  await sleep(500);
  check(
    'stop right after restart ends the recording and frees the camera',
    endedAfterStop && (await recorderTabs()).length === 0 && pageErrors.length === errorsBefore,
    `status ${(await getState()).session?.status || 'idle'}; ${pageErrors.slice(errorsBefore).join(' | ') || 'no page errors'}`,
  );
  if (!endedAfterStop) {
    // Only closing the recorder tab ends a recorder that no longer listens.
    await context.pages().find((page) => page.url().includes('recorder/recorder.html'))?.close();
    await waitForStatus('idle');
  }

  await start({ mode: 'cam', countdown: true }, demoTab);
  await waitForStatus('recording');
  await sleep(1000);
  await message({ type: 'control', action: 'restart' });
  for (let tries = 0; tries < 30 && !(await getState()).session?.countdownEndsAt; tries += 1) await sleep(100);
  const countingAgain = (await getState()).session;
  await sleep(800);
  await message({ type: 'control', action: 'stop' });
  const endedInCountdown = await waitForStatus('idle', 10000).then(() => true, () => false);
  await sleep(500);
  check(
    'stop during the countdown of the new take ends the recording with nothing saved',
    countingAgain?.status === 'countdown' && endedInCountdown && (await recorderTabs()).length === 0 && (await libraryNow()).count === libraryBefore.count,
    `status ${countingAgain?.status} after the restart, then ${(await getState()).session?.status || 'idle'}`,
  );
  if (!endedInCountdown) {
    await context.pages().find((page) => page.url().includes('recorder/recorder.html'))?.close();
    await waitForStatus('idle');
  }

  await start({ mode: 'cam' }, demoTab);
  await waitForStatus('recording');
  await sleep(1500);
  const bothSent = Date.now();
  await sendTogether('restart', 'restart');
  const afterBoth = await waitForTakeSince(bothSent);
  await sleep(2500);
  const sinceBoth = (Date.now() - afterBoth.session.runningSince) / 1000;
  viewer = await stopAndOpenViewer();
  const bothFile = path.join(OUT, '16-restarts.webm');
  await exportFromViewer(viewer, bothFile);
  info = probe(bothFile);
  await viewer.close();
  let libraryAfter = await libraryNow();
  check(
    'two restarts at once begin one new take',
    libraryAfter.count === libraryBefore.count + 1 && libraryAfter.unfinished === libraryBefore.unfinished && Math.abs(info.duration - sinceBoth) < 1.5,
    `${libraryAfter.count - libraryBefore.count} new in the library, ${libraryAfter.unfinished - libraryBefore.unfinished} left unfinished, ${info.duration}s recorded in ${sinceBoth.toFixed(1)}s`,
  );

  // A server that takes its time to delete a video, standing in for the user's own.
  const { log: slow, url: slowUrl, server: slowServer } = await slowDeleteServer();
  await start({ mode: 'cam', serverUrl: slowUrl, serverToken: 'slow' }, demoTab);
  await waitForStatus('recording');
  await sleep(1500);
  const slowSent = Date.now();
  await message({ type: 'control', action: 'restart' });
  await sleep(250);
  const between = (await getState()).session;
  check(
    'the controls do not show a running recording while a restart is between takes',
    between && !(between.status === 'recording' && between.runningSince <= slowSent),
    JSON.stringify({ status: between?.status, runningSince: between?.runningSince, restartAskedAt: slowSent }),
  );
  const afterSlow = await waitForTakeSince(slowSent, 4000);
  check(
    'the new take does not wait for the server to delete the old one',
    afterSlow.session?.status === 'recording' && afterSlow.session.runningSince > slowSent && slow.deleted.length === 0,
    `new take after ${afterSlow.session?.runningSince ? afterSlow.session.runningSince - slowSent : '?'} ms; the server answers the delete after 6000 ms`,
  );
  await waitForTakeSince(slowSent); // the old code gets there once the server has answered
  await sleep(1500);
  viewer = await stopAndOpenViewer();
  check(
    'the old take is still deleted from the server before the recorder closes, and the new one is saved there',
    slow.deleted.join() === 'v1' && slow.completed.join() === 'v2' && (await viewer.locator('#link').inputValue()) === `${slowUrl}v/v2`,
    `started ${slow.started.join()}, deleted ${slow.deleted.join() || 'none'}, completed ${slow.completed.join() || 'none'}`,
  );
  await viewer.close();
  slowServer.close();
  libraryAfter = await libraryNow();
  check('a restart on a slow server leaves one recording, too', libraryAfter.count === libraryBefore.count + 2 && libraryAfter.unfinished === libraryBefore.unfinished, `${libraryAfter.count - libraryBefore.count} new since this part began`);

  // ----------------------------------------- 17. a start that goes wrong ---
  console.log('\n17. A start that cannot open the recorder tab does not block the next one');
  const closedWindow = await helper.evaluate(async () => {
    const opened = await chrome.windows.create({ url: 'about:blank' });
    await chrome.windows.remove(opened.id);
    return opened.id;
  });
  await demoPage.bringToFront();
  reply = await start({ mode: 'cam' }, { id: demoTab.id, windowId: closedWindow });
  state = await getState();
  const storedSession = () => helper.evaluate(async () => (await chrome.storage.session.get('session')).session || null);
  check('a start from a window that has been closed is refused with a reason', reply?.ok === false && /could not be opened/i.test(reply.error || ''), JSON.stringify(reply));
  check(
    'it leaves no session behind, and the popup will say what happened',
    !state.session && !(await storedSession()) && (await helper.evaluate(() => chrome.action.getBadgeText({}))) === '' && /could not be opened/i.test(state.lastError || ''),
    JSON.stringify({ session: state.session, lastError: state.lastError }),
  );
  await message({ type: 'clear-error' });
  // An installation that got stuck before this was fixed: a stored session with no recorder tab behind it.
  const stuck = {
    id: 'stuck', status: 'preparing', settings: { mode: 'cam', source: 'tab' }, targetTabId: demoTab.id, targetWindowId: null,
    recorderTabId: null, elapsedBase: 0, runningSince: null, countdownEndsAt: null, overlayTabs: [], blurTabs: [], returnedToTarget: false,
  };
  const leaveStuck = (session) => helper.evaluate((value) => chrome.storage.session.set({ session: value }), session);
  await leaveStuck(stuck);
  await message({ type: 'control', action: 'cancel' });
  check('cancel clears a session that has no recorder tab', !(await storedSession()), JSON.stringify(await storedSession()));
  await leaveStuck(stuck);
  state = await getState();
  check('a session with no recorder tab is cleared when the popup asks what is going on', !state.session && !(await storedSession()), JSON.stringify(state.session));
  await leaveStuck({ ...stuck, status: 'recording', recorderTabId: 987654321 });
  state = await getState();
  check('so is one whose recorder tab no longer exists', !state.session && !(await storedSession()) && /recorder tab was closed/i.test(state.lastError || ''), JSON.stringify(state));
  await message({ type: 'clear-error' });
  await leaveStuck(stuck);
  reply = await start({ mode: 'cam' }, demoTab);
  const startedAfterStuck = reply?.ok && (await waitForStatus('recording').then(() => true, () => false));
  check('the next recording starts as usual', startedAfterStuck, JSON.stringify(reply));
  if (startedAfterStuck) {
    await message({ type: 'control', action: 'cancel' });
    await waitForStatus('idle');
  } else {
    await leaveStuck(null); // so that the rest can still be checked
  }
  await sleep(500);

  // ------------------------------------- 18. the library and private videos ---
  console.log('\n18. The library asks the server for a title with its sign-in');
  const asOwner = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  await fetch(`${shareUrl}/api/videos/${videoId}`, { method: 'PATCH', headers: asOwner, body: JSON.stringify({ visibility: 'private' }) });
  // A server from before this round has no private videos and goes on answering everyone.
  const closedToOthers = (await fetch(`${shareUrl}/api/watch/${videoId}`)).status !== 200;
  const sharedRecording = await helper.evaluate(async (remoteId) => {
    const db = await import(chrome.runtime.getURL('lib/db.js'));
    const found = (await db.listRecordings()).find((recording) => recording.remoteId === remoteId);
    return found && { id: found.id, title: found.title };
  }, videoId);
  const titleAsked = [];
  const library = await context.newPage();
  library.on('response', async (response) => {
    const request = response.request();
    if (request.method() !== 'GET' || !request.url().endsWith(`/api/watch/${videoId}`)) return;
    titleAsked.push({ status: response.status(), sign: (await request.allHeaders()).authorization || '' });
  });
  const openLibrary = async () => {
    titleAsked.length = 0;
    await library.goto(`${viewerUrl}?id=${sharedRecording.id}`);
    for (let tries = 0; tries < 50 && titleAsked.length === 0; tries += 1) await sleep(100);
    await sleep(300);
    return library.locator('#list button[aria-current="true"] .name').textContent();
  };
  const storeToken = (serverToken) => helper.evaluate(async (token) => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, serverToken: token } });
  }, serverToken);
  const errorsBeforeLibrary = pageErrors.length;
  await storeToken('no-longer-valid');
  let shownTitle = await openLibrary();
  check(
    'a sign-in the server no longer accepts leaves the local title alone, quietly',
    titleAsked.length === 1 && (titleAsked[0].status !== 200) === closedToOthers && shownTitle === sharedRecording.title && pageErrors.length === errorsBeforeLibrary,
    `${JSON.stringify(titleAsked)}; title "${shownTitle}"`,
  );
  await storeToken(TOKEN);
  await openLibrary();
  check(
    'the library asks for the title of a private video with its sign-in and is answered',
    titleAsked.length === 1 && titleAsked[0].sign === `Bearer ${TOKEN}` && titleAsked[0].status === 200,
    `${closedToOthers ? 'private video' : 'this server has no private videos'}: answer ${titleAsked[0]?.status}, sign-in ${titleAsked[0]?.sign ? 'sent' : 'not sent'}`,
  );
  // The server names a recording from what was said in it. The AI is off in
  // this test, so the name is put into the answer the server really gave.
  await library.route(`${shareUrl}/api/watch/${videoId}`, async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    return route.fulfill({ response, json: { ...(await response.json()), title: 'Quarterly numbers walkthrough', titleSource: 'ai' } });
  });
  shownTitle = await openLibrary();
  check("the library shows the server's title for a private video", shownTitle === 'Quarterly numbers walkthrough', `"${shownTitle}"`);
  await library.close();
  await fetch(`${shareUrl}/api/videos/${videoId}`, { method: 'PATCH', headers: asOwner, body: JSON.stringify({ visibility: 'link' }) });

  // ----------------------------------------- 19. back and forward cache ---
  // Back and Forward bring a page back exactly as it was left, overlay and
  // blur included. Playwright switches that cache off; everyday Chrome has it.
  console.log('\n19. Pages that come back from the back/forward cache');
  const cached = await openBrowser(EXT, [], ['--disable-back-forward-cache']);
  try {
    const page = await cached.context.newPage();
    const urls = { a: `${demoUrl}?a`, b: `${demoUrl}?b`, c: `${demoUrl}?c` };
    await page.goto(urls.a);
    const tab = await cached.tabIdOf(page);
    const tabOnly = { mode: 'screen', micId: 'none', captureAudio: false };
    /** Follows a link the way a click would, leaving the old page to the cache. */
    const leaveFor = async (url) => {
      await page.evaluate((next) => {
        window.cameBack = false;
        window.addEventListener('pageshow', (event) => { window.cameBack = event.persisted; });
        location.href = next;
      }, url);
      await page.waitForURL(url);
      await page.waitForLoadState('load');
      await sleep(800);
    };
    /** Presses Back and says whether page A came out of the cache as it was left. */
    const backToA = async () => {
      await page.evaluate(() => history.back()).catch(() => {});
      await page.waitForURL(urls.a, { waitUntil: 'commit' }); // a page from the cache does not load again
      await sleep(1200);
      return page.evaluate(() => window.cameBack === true);
    };
    const onPage = () => page.evaluate(() => ({
      hosts: document.querySelectorAll('tapecast-overlay').length,
      marked: [...document.querySelectorAll('[data-tapecast-blur]')].map((node) => node.id || node.localName),
      secret: getComputedStyle(document.getElementById('secret')).filter,
    }));
    const blurOnPage = async (selector) => {
      const shadow = await openOverlay(page);
      await shadow.waitFor('.bar');
      await shadow.press('Blur parts of the page');
      await shadow.waitFor('.picker');
      const box = await page.locator(selector).boundingBox();
      await page.mouse.click(box.x + 20, box.y + box.height / 2);
      await sleep(150);
      await page.mouse.move(900, 620);
      await page.keyboard.press('Escape');
      await shadow.close();
    };
    const timerOnPage = async () => {
      const shadow = await openOverlay(page);
      const found = { shown: await shadow.visible('.bar'), stopDisabled: (await shadow.button('Stop and save recording'))?.disabled, timer: await shadow.text('.stop span') };
      await shadow.close();
      return found;
    };
    const seconds = (clock) => Number(clock.split(':')[0]) * 60 + Number(clock.split(':')[1]);

    // The first recording: blur on A, on to B, Back to A while it is still running.
    await cached.pressToolbarButton(page);
    await cached.start(tabOnly, tab);
    await cached.waitForStatus('recording');
    await page.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
    await blurOnPage('#secret');
    await leaveFor(urls.b);
    const cameBackDuring = await backToA();
    let found = await onPage();
    check('a page left during a recording comes back from the back/forward cache', cameBackDuring, `pageshow persisted: ${cameBackDuring}`);
    check(
      'Back during the same recording keeps the blur and the controls',
      found.hosts === 1 && /blur/.test(found.secret) && (await timerOnPage()).shown && (await cached.getState()).session?.status === 'recording',
      JSON.stringify(found),
    );
    // On to B again, and the recording ends there. A stays in the cache as it was: toolbar, timer, blur.
    await leaveFor(urls.b);
    await cached.message({ type: 'control', action: 'stop' });
    await cached.waitForStatus('idle');
    await sleep(1000);
    await page.bringToFront();

    // A second recording starts on B, and Back brings A into it.
    await cached.pressToolbarButton(page);
    await cached.start(tabOnly, tab);
    const second = await cached.waitForStatus('recording');
    await sleep(2500);
    const cameBackLater = await backToA();
    found = await onPage();
    const laterTimer = found.hosts === 1 ? await timerOnPage() : null;
    const secondElapsed = (Date.now() - second.session.runningSince) / 1000;
    check(
      'a page that comes back during a later recording has lost the earlier blur and shows the new recording',
      cameBackLater && found.marked.length === 0 && found.secret === 'none' && laterTimer?.shown && Math.abs(seconds(laterTimer.timer) - secondElapsed) < 2.5,
      `${JSON.stringify(found)}; timer ${laterTimer?.timer} at ${secondElapsed.toFixed(1)}s of the new recording`,
    );
    // Blur something in this recording, move on to C, stop there, and come Back once more.
    if (found.hosts === 1) await blurOnPage('h1');
    await leaveFor(urls.c);
    await cached.message({ type: 'control', action: 'stop' });
    await cached.waitForStatus('idle');
    await sleep(1000);
    await page.bringToFront();
    const cameBackAfter = await backToA();
    found = await onPage();
    await page.screenshot({ path: path.join(OUT, '19-back-after-stop.png') });
    check(
      'a page that comes back after the recording ended has no controls and no blur left',
      cameBackAfter && found.hosts === 0 && found.marked.length === 0 && found.secret === 'none' && !(await cached.getState()).session,
      `pageshow persisted: ${cameBackAfter}; ${JSON.stringify(found)}`,
    );

    // The same when the whole screen is recorded.
    await page.goto(urls.a);
    await cached.pressToolbarButton(page);
    await cached.start({ ...tabOnly, source: 'desktop' }, tab);
    await cached.waitForStatus('recording');
    await page.waitForSelector('tapecast-overlay', { state: 'attached', timeout: 5000 });
    await blurOnPage('#secret');
    await leaveFor(urls.b);
    await cached.message({ type: 'control', action: 'stop' });
    await cached.waitForStatus('idle');
    await sleep(1000);
    await page.bringToFront();
    const cameBackScreen = await backToA();
    found = await onPage();
    check(
      'the same holds after a screen recording',
      cameBackScreen && found.hosts === 0 && found.marked.length === 0 && found.secret === 'none',
      `pageshow persisted: ${cameBackScreen}; ${JSON.stringify(found)}`,
    );
  } finally {
    await cached.close();
  }

  // ---------------------------------------- 20. floating over other apps ---
  // A window or screen recording can show the camera and the controls in a
  // window Chrome keeps above every other application (Document
  // Picture-in-Picture). Its browser has no fixed window size, which Chrome
  // would give that window too.
  console.log('\n20. The camera and controls float over other apps in a screen recording');
  const floater = await openBrowser(EXT, [], [], { sizedWindows: false });
  try {
    const page = await floater.context.newPage();
    await page.goto(demoUrl);
    const tab = await floater.tabIdOf(page);
    await floater.helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'strong', shape: 'circle', mirror: true }, bubble: { size: 'm', x: null, y: null } }));
    const recorderPage = async () => {
      for (let tries = 0; tries < 50; tries += 1) {
        const found = floater.context.pages().find((candidate) => candidate.url().includes('recorder/recorder.html'));
        if (found) return found;
        await sleep(100);
      }
      throw new Error('The recorder tab did not open');
    };
    /** The floating window, as a page the test can look into and click in, or null. */
    const floatingWindow = async (tries = 50) => {
      for (let tried = 0; tried < tries; tried += 1) {
        for (const candidate of floater.context.pages()) {
          if (candidate.isClosed() || candidate.url() !== 'about:blank') continue;
          if (await candidate.evaluate(() => !!document.querySelector('.float')).catch(() => false)) return candidate;
        }
        await sleep(100);
      }
      return null;
    };
    const cameraFrames = () => floater.context.pages().filter((found) => !found.isClosed()).flatMap((found) => found.frames()).filter((frame) => frame.url().includes('camera/camera.html'));
    const frontUrl = () => floater.helper.evaluate(async (windowId) => (await chrome.tabs.query({ active: true, windowId }))[0]?.url || '', tab.windowId);
    const elapsed = async () => {
      const { session } = await floater.getState();
      return (session.elapsedBase + (session.runningSince ? Date.now() - session.runningSince : 0)) / 1000;
    };
    const pageHasBubble = async () => {
      const shadow = await openOverlay(page);
      const shown = await shadow.visible('.bubble');
      await shadow.close();
      return shown;
    };

    await floater.pressToolbarButton(page);
    await floater.start({ source: 'desktop', floatOverApps: true, floatWindow: true, micId: 'none', captureAudio: false, countdown: true }, tab);
    let recorder = await recorderPage();
    await recorder.waitForSelector('#float-start', { state: 'visible', timeout: 5000 });
    await sleep(500);
    check(
      'a screen recording with the camera first offers to float it, and waits for that click',
      (await floater.getState()).session?.status === 'preparing' && (await recorder.locator('#float-start').textContent()) === 'Float camera and continue' &&
        /chrome needs a click here/i.test(await recorder.locator('#hint').textContent()) && (await recorder.evaluate(() => document.activeElement.id)) === 'float-start',
      await recorder.locator('#hint').textContent(),
    );
    await recorder.screenshot({ path: path.join(OUT, '20-recorder-choose.png') });
    await recorder.setViewportSize({ width: 390, height: 700 });
    await recorder.screenshot({ path: path.join(OUT, '20-recorder-choose-narrow.png') });
    await recorder.click('#float-start');
    await floater.waitForStatus('recording');
    let floating = await floatingWindow();
    await sleep(800);
    const floatSize = floating && (await floating.evaluate(() => [innerWidth, innerHeight]));
    check(
      'the click opens the floating window at the bubble size, and the user is back on their page',
      floating && floatSize.join('x') === '300x258' && (await frontUrl()) === demoUrl && (await floater.getState()).session.floating === true,
      `${floatSize?.join('x')}; front tab ${await frontUrl()}`,
    );
    const floatFrame = floating.frames().find((frame) => frame.url().includes('camera/camera.html'));
    const floatBlur = floatFrame ? await waitForBlur(() => bubbleStatus(floatFrame), blurIsOn) : null;
    check(
      'the floating window shows the camera, blurred and mirrored as chosen',
      floatBlur && floatBlur.live && blurIsOn(floatBlur) && floatBlur.canvasShown && /^matrix\(-1,/.test(floatBlur.cameraTransform),
      JSON.stringify(floatBlur),
    );
    await sleep(1500);
    const floatLater = floatFrame && (await bubbleStatus(floatFrame));
    check(
      'the floating camera keeps going while the recorder tab is in the background',
      Number(floatLater?.blurFrames) - Number(floatBlur?.blurFrames) >= 15,
      `${Number(floatLater?.blurFrames) - Number(floatBlur?.blurFrames)} pictures in 1.5 s`,
    );
    check('the page shows no second bubble, so the camera is open once', !(await pageHasBubble()) && cameraFrames().length === 1, `${cameraFrames().length} camera frames`);
    const timerBefore = await floating.locator('.timer').textContent();
    await sleep(1200);
    check('the floating controls show the time recorded', (await floating.locator('.timer').textContent()) !== timerBefore, `${timerBefore}, then ${await floating.locator('.timer').textContent()}`);
    await floating.screenshot({ path: path.join(OUT, '20-floating.png') });
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-i', process.env.DISPLAY || ':99', '-frames:v', '1', path.join(OUT, '20-screen-floating.png')]);

    await floating.click('button[aria-label="Pause recording"]');
    const pausedThere = await floater.waitForStatus('paused', 5000).then(() => true, () => false);
    await sleep(300);
    const resumeLabel = await floating.locator('.controls button:nth-of-type(2)').getAttribute('aria-label');
    await floating.screenshot({ path: path.join(OUT, '20-floating-paused.png') });
    await floating.click('button[aria-label="Resume recording"]');
    check('pause and resume work from the floating window', pausedThere && resumeLabel === 'Resume recording' && (await floater.waitForStatus('recording', 5000).then(() => true, () => false)), resumeLabel);

    // Only the user can resize a floating window, so the bubble size is not offered while the camera floats.
    const toolbar = await openOverlay(page);
    await toolbar.press('Camera options');
    const sizeInToolbar = { offered: !!(await toolbar.button('Medium bubble')), says: await toolbar.run(function says() { return [...this.querySelectorAll('.tray p')].filter((node) => node.getClientRects().length).map((node) => node.textContent).join(' '); }) };
    await page.screenshot({ path: path.join(OUT, '20-camera-options-floating.png') });
    await toolbar.press('Done');
    await toolbar.close();
    const sizePopup = await floater.context.newPage();
    await sizePopup.setViewportSize({ width: 340, height: 600 });
    await sizePopup.goto(`chrome-extension://${floater.extensionId}/popup/popup.html`);
    await sizePopup.waitForSelector('#active:not([hidden])');
    await sizePopup.click('#more-active');
    const sizeInPopup = { disabled: await sizePopup.isDisabled('input[name="size"][value="l"]'), hint: (await sizePopup.locator('#size-hint').isVisible()) && (await sizePopup.locator('#size-hint').textContent()) };
    const sizePopupHeight = await sizePopup.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height));
    await sizePopup.screenshot({ path: path.join(OUT, '20-popup-options-floating.png') });
    await sizePopup.close();
    await page.bringToFront();
    check(
      'while the camera floats, the toolbar and the popup say to drag the window instead of offering a bubble size',
      !sizeInToolbar.offered && /drag the floating window/i.test(sizeInToolbar.says) && sizeInPopup.disabled && /drag the floating window/i.test(sizeInPopup.hint || '') && sizePopupHeight <= 600,
      `${JSON.stringify(sizeInToolbar)}; ${JSON.stringify(sizeInPopup)}; popup ${sizePopupHeight}px`,
    );

    // Restart and cancel delete the take, so they ask first; the keyboard starts on the safe answer.
    await floating.click('button[aria-label="Cancel and delete recording"]');
    const asked = { text: await floating.locator('.ask').textContent(), focus: await floating.evaluate(() => document.activeElement.textContent) };
    await floating.screenshot({ path: path.join(OUT, '20-floating-cancel.png') });
    await floating.keyboard.press('Escape');
    const afterEscape = await floating.evaluate(() => ({ asking: !document.querySelector('.ask').hidden, focus: document.activeElement.getAttribute('aria-label') }));
    check(
      'cancel in the floating window asks first, and Escape keeps recording',
      /delete recording/i.test(asked.text) && asked.focus === 'Keep recording' && !afterEscape.asking && afterEscape.focus === 'Cancel and delete recording' &&
        (await floater.getState()).session.status === 'recording',
      `${asked.text}; focus ${asked.focus}, then ${afterEscape.focus}`,
    );
    await floating.click('button[aria-label="Restart recording"]');
    const restartAsk = await floating.locator('.ask').textContent();
    const restartAskedAt = Date.now();
    await floating.click('.ask .strong');
    const newTake = await floater.waitForTakeSince(restartAskedAt);
    check(
      'restart from the floating window asks, then begins a new take and keeps the window and its camera',
      /start over/i.test(restartAsk) && newTake.session?.status === 'recording' && newTake.session.runningSince > restartAskedAt && !floating.isClosed() && cameraFrames().length === 1,
      `${restartAsk}; ${cameraFrames().length} camera frames`,
    );
    // A moment well inside the time the window is open, to look for it in the video.
    await sleep(1500);
    const tFloating = await elapsed();
    await sleep(1500);

    // Where the window is on the screen, to find it in the recorded video.
    const placed = await floating.evaluate(() => ({ x: screenX, y: screenY, width: outerWidth, height: outerHeight, screenWidth: screen.width, screenHeight: screen.height }));
    // Closed by hand, as with its close button.
    await floating.close();
    await sleep(1000);
    let state = await floater.getState();
    check(
      'closing the floating window keeps the recording going and brings the bubble back onto the page',
      state.session?.status === 'recording' && state.session.floating === false && (await pageHasBubble()) && cameraFrames().length === 1,
      JSON.stringify({ status: state.session?.status, floating: state.session?.floating, frames: cameraFrames().length }),
    );
    check('the recorder tab offers to float the camera again', await recorder.locator('#float').isVisible() && (await recorder.locator('#float').textContent()) === 'Float camera over other apps');
    await sleep(1500);
    const tClosed = await elapsed();

    // Sent to the recorder tab, the user goes elsewhere instead. Floating there later leaves them where they are.
    await floater.message({ type: 'float:show' });
    await sleep(400);
    const elsewhere = await floater.context.newPage();
    await elsewhere.goto(`${demoUrl}?elsewhere`);
    await sleep(400);
    await recorder.bringToFront();
    await recorder.click('#float');
    const later = await floatingWindow();
    await sleep(800);
    check('floating later, after going elsewhere instead, does not jump to an old tab', later && (await frontUrl()).includes('recorder/recorder.html'), await frontUrl());
    await later?.close();
    await elsewhere.close();
    await sleep(800);

    // The popup offers it too. Chrome needs the click in the recorder tab, so the popup takes the user there.
    const popup = await floater.context.newPage();
    await popup.setViewportSize({ width: 340, height: 600 });
    await popup.goto(`chrome-extension://${floater.extensionId}/popup/popup.html`);
    await popup.waitForSelector('#active:not([hidden])');
    const popupOffer = { button: await popup.locator('#float-active').isVisible() && (await popup.locator('#float-active').textContent()), hint: await popup.locator('#float-active-hint').textContent() };
    await popup.screenshot({ path: path.join(OUT, '20-popup-float-again.png') });
    await page.bringToFront(); // a real popup opens over the page the user is on
    await popup.click('#float-active');
    await sleep(800);
    check(
      'the popup offers to float the camera again and takes the user to the button in the recorder tab',
      popupOffer.button === 'Float camera over other apps' && /one click in the recorder tab/i.test(popupOffer.hint) &&
        (await frontUrl()).includes('recorder/recorder.html') && (await recorder.evaluate(() => document.activeElement.id)) === 'float',
      `${JSON.stringify(popupOffer)}; front tab ${await frontUrl()}`,
    );
    await recorder.screenshot({ path: path.join(OUT, '20-recorder-float-again.png') });
    if (!popup.isClosed()) await popup.close();
    await recorder.click('#float');
    floating = await floatingWindow();
    await sleep(800);
    state = await floater.getState();
    check(
      'the window floats again and the user is taken back to their page',
      floating && state.session.floating === true && (await frontUrl()) === demoUrl && !(await pageHasBubble()) && cameraFrames().length === 1,
      `front tab ${await frontUrl()}; ${cameraFrames().length} camera frames`,
    );
    await sleep(1500);

    const viewerPromise = floater.context.waitForEvent('page', { predicate: (found) => found.url().includes('viewer/viewer.html'), timeout: 30000 });
    await floating.click('button[aria-label="Stop and save recording"]');
    const floatViewer = await viewerPromise;
    await floatViewer.waitForFunction(() => document.getElementById('video').readyState >= 1, null, { timeout: 15000 });
    await sleep(500);
    check(
      'stop in the floating window saves the recording and closes the window and its camera',
      floating.isClosed() && cameraFrames().length === 0 && !(await floater.getState()).session && (await floater.recorderTabs()).length === 0,
      `window ${floating.isClosed() ? 'closed' : 'open'}; ${cameraFrames().length} camera frames`,
    );
    const floatFile = path.join(OUT, '20-floating.webm');
    await exportFromViewer(floatViewer, floatFile);
    await floatViewer.close();
    // The fake camera's picture is green: it is in the video where the window
    // is while the window is open, and gone from there while it is closed.
    const region = [placed.x / placed.screenWidth, placed.y / placed.screenHeight, placed.width / placed.screenWidth, placed.height / placed.screenHeight];
    const green = (r, g, b) => g > 90 && r < 90 && b < 90;
    const [greenOpen, greenClosed] = [colourShare(floatFile, tFloating, region, green), colourShare(floatFile, tClosed - 1, region, green)];
    check(
      'the floating window with the camera is in the recorded screen video',
      greenOpen > 0.15 && greenClosed < 0.01,
      `green ${(greenOpen * 100).toFixed(1)}% of the window's place while open, ${(greenClosed * 100).toFixed(1)}% after it was closed; window ${JSON.stringify(placed)}`,
    );
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tFloating), '-i', floatFile, '-frames:v', '1', path.join(OUT, '20-video-frame-floating.png')]);

    // Cancelling waits for the server to delete the take. Meanwhile the camera must not come back onto the page.
    const { log: slowLog, url: slowFloatUrl, server: slowFloatServer } = await slowDeleteServer();
    await page.bringToFront();
    await floater.pressToolbarButton(page);
    await floater.start({ source: 'desktop', floatOverApps: true, floatWindow: true, micId: 'none', captureAudio: false, serverUrl: slowFloatUrl, serverToken: 'slow' }, tab);
    recorder = await recorderPage();
    await recorder.waitForSelector('#float-start', { state: 'visible', timeout: 5000 });
    await recorder.click('#float-start');
    await floater.waitForStatus('recording');
    await sleep(2500);
    const floatingBeforeCancel = (await floater.getState()).session?.floating;
    await floater.message({ type: 'control', action: 'cancel' });
    let cameraOnPage = 0;
    for (let tries = 0; tries < 150 && (await floater.getState()).session; tries += 1) {
      if (page.frames().some((frame) => frame.url().includes('camera/camera.html'))) cameraOnPage += 1;
      await sleep(100);
    }
    check(
      'cancelling while the camera floats does not put the camera back on the page while the server deletes the take',
      floatingBeforeCancel === true && cameraOnPage === 0 && slowLog.deleted.length === 1 && !(await floater.getState()).session && cameraFrames().length === 0,
      `camera on the page in ${cameraOnPage} of the checks; server deleted ${slowLog.deleted.join() || 'nothing'}`,
    );
    slowFloatServer.close();

    // Without the camera, the controls float alone. A take under three seconds is cancelled from there without a question.
    await page.bringToFront();
    await floater.pressToolbarButton(page);
    await floater.start({ mode: 'screen', source: 'desktop', floatOverApps: true, floatWindow: true, micId: 'none', captureAudio: false }, tab);
    recorder = await recorderPage();
    await recorder.waitForSelector('#float-start', { state: 'visible', timeout: 5000 });
    const controlsLabel = await recorder.locator('#float-start').textContent();
    await recorder.click('#float-start');
    await floater.waitForStatus('recording');
    await floater.message({ type: 'control', action: 'toggle-pause' });
    await floater.waitForStatus('paused');
    floating = await floatingWindow();
    await sleep(500);
    const controlsOnly = floating && (await floating.evaluate(() => ({ size: `${innerWidth}x${innerHeight}`, camera: !document.querySelector('.camera').hidden || !!document.querySelector('iframe') })));
    await floating?.screenshot({ path: path.join(OUT, '20-floating-controls.png') });
    check(
      'a screen-only recording floats the controls alone',
      controlsLabel === 'Float controls and continue' && controlsOnly?.size === '300x52' && controlsOnly.camera === false && cameraFrames().length === 0,
      `${controlsLabel}; ${JSON.stringify(controlsOnly)}`,
    );
    await floating.click('button[aria-label="Cancel and delete recording"]');
    const cancelledThere = await floater.waitForStatus('idle', 5000).then(() => true, () => false);
    await sleep(500);
    check('cancel there deletes a short take at once and closes the window', cancelledThere && floating.isClosed() && (await floater.recorderTabs()).length === 0);

    // A browser without the API, or with it turned off by a policy: everything stays in the tabs, and the popup says why.
    await floater.helper.evaluate(async () => chrome.storage.local.set({ settings: { ...(await chrome.storage.local.get('settings')).settings, floatWindow: true } }));
    await floater.context.addInitScript(() => {
      delete Window.prototype.documentPictureInPicture;
      delete window.documentPictureInPicture;
    });
    const plainPopup = await floater.context.newPage();
    await plainPopup.setViewportSize({ width: 340, height: 600 });
    await plainPopup.goto(`chrome-extension://${floater.extensionId}/popup/popup.html`);
    await plainPopup.waitForSelector('#idle:not([hidden])');
    await plainPopup.check('input[name="mode"][value="screen+cam"]', { force: true });
    await plainPopup.check('input[name="source"][value="desktop"]', { force: true });
    const unsupportedHint = await plainPopup.locator('#tools-hint').textContent();
    await plainPopup.screenshot({ path: path.join(OUT, '20-popup-unsupported.png') });
    await plainPopup.click('#more');
    check(
      'without the API the popup says the camera stays in browser tabs, and the option is off',
      /cannot float the camera and controls over other apps/i.test(unsupportedHint) && (await plainPopup.isDisabled('#float-window')) && !(await plainPopup.isChecked('#float-window')) &&
        /cannot show a window over other apps/i.test(await plainPopup.locator('#float-window-hint').textContent()),
      unsupportedHint,
    );
    await plainPopup.screenshot({ path: path.join(OUT, '20-popup-options-unsupported.png') });
    await plainPopup.close();
    await page.bringToFront();
    await floater.pressToolbarButton(page);
    await floater.start({ source: 'desktop', floatOverApps: true, floatWindow: true, micId: 'none', captureAudio: false }, tab);
    const plainStarted = await floater.waitForStatus('recording', 10000).then(() => true, () => false);
    recorder = await recorderPage();
    await sleep(800);
    const plainNote = await recorder.locator('#note').textContent();
    check(
      'without the API a screen recording starts as before, with the bubble on the page, and the recorder tab says why',
      plainStarted && /cannot show a window over other apps/i.test(plainNote) && (await pageHasBubble()) && !(await floatingWindow(5)),
      plainNote,
    );
    await floater.message({ type: 'control', action: 'cancel' });
    await floater.waitForStatus('idle');
  } finally {
    await floater.close();
  }

  // The picker also offers single tabs and windows, which do not include a
  // floating window. Choosing one keeps the camera on the pages, where a
  // shared tab or Chrome window shows it. This browser's picker chooses the
  // demo page's tab by its title.
  console.log('\n20b. Sharing one tab after choosing to float keeps the camera in the video');
  const tabber = await openBrowser(EXT, [], [], { sizedWindows: false, share: 'Tapecast test page' });
  try {
    const page = await tabber.context.newPage();
    await page.goto(demoUrl);
    const tab = await tabber.tabIdOf(page);
    await tabber.helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'off', shape: 'circle', mirror: true }, bubble: { size: 'l', x: null, y: null } }));
    await tabber.pressToolbarButton(page);
    await tabber.start({ source: 'desktop', floatOverApps: true, floatWindow: true, micId: 'none', captureAudio: false }, tab);
    let recorder = null;
    for (let tries = 0; tries < 50 && !recorder; tries += 1) {
      recorder = tabber.context.pages().find((found) => found.url().includes('recorder/recorder.html'));
      if (!recorder) await sleep(100);
    }
    await recorder.waitForSelector('#float-start', { state: 'visible', timeout: 5000 });
    await recorder.click('#float-start');
    await tabber.waitForStatus('recording');
    await page.bringToFront();
    await sleep(1500);
    let floatingWin = null;
    for (const candidate of tabber.context.pages()) {
      if (!candidate.isClosed() && candidate.url() === 'about:blank' && (await candidate.evaluate(() => !!document.querySelector('.float')).catch(() => false))) floatingWin = candidate;
    }
    const inWindow = floatingWin && (await floatingWin.evaluate(() => ({ camera: !!document.querySelector('iframe'), says: document.querySelector('.camera').textContent })));
    const state = (await tabber.getState()).session;
    const pageFrames = page.frames().filter((frame) => frame.url().includes('camera/camera.html')).length;
    const shadow = await openOverlay(page);
    await shadow.waitFor('.bubble');
    const bubble = await shadow.box('.bubble');
    const view = await page.evaluate(() => [innerWidth, innerHeight]);
    await shadow.close();
    const surface = await recorder.evaluate(() => document.getElementById('stage').dataset.surface);
    const recorderNote = await recorder.locator('#note').textContent();
    check(
      'with one tab shared, the camera stays on the page and the floating window keeps the controls and says why',
      surface === 'browser' && state.floatOpen === true && state.floating === false && state.singleSurface === true && inWindow && !inWindow.camera &&
        /one tab or window/i.test(inWindow.says) && pageFrames === 1 && /only in the video when you share your whole screen/i.test(recorderNote),
      `${surface}; ${JSON.stringify({ floatOpen: state.floatOpen, floating: state.floating, inWindow, pageFrames })}`,
    );
    await floatingWin?.screenshot({ path: path.join(OUT, '20b-floating-controls-tab.png') });
    const popup = await tabber.context.newPage();
    await popup.setViewportSize({ width: 340, height: 600 });
    await popup.goto(`chrome-extension://${tabber.extensionId}/popup/popup.html`);
    await popup.waitForSelector('#active:not([hidden])');
    const popupSays = await popup.locator('#float-active-hint').textContent();
    await popup.screenshot({ path: path.join(OUT, '20b-popup-tab.png') });
    await popup.close();
    check('the popup says the camera stays on the Chrome tabs', /sharing one tab or window, so the camera stays on your Chrome tabs/i.test(popupSays), popupSays);
    await page.bringToFront();
    await sleep(2500);
    const { session } = await tabber.getState();
    const tTab = (session.elapsedBase + Date.now() - session.runningSince) / 1000 - 0.8;
    const viewerPromise = tabber.context.waitForEvent('page', { predicate: (found) => found.url().includes('viewer/viewer.html'), timeout: 30000 });
    await tabber.message({ type: 'control', action: 'stop' });
    const tabViewer = await viewerPromise;
    await tabViewer.waitForFunction(() => document.getElementById('video').readyState >= 1, null, { timeout: 15000 });
    const tabFile = path.join(OUT, '20b-tab.webm');
    await exportFromViewer(tabViewer, tabFile);
    const region = [bubble.x / view[0], bubble.y / view[1], bubble.width / view[0], bubble.height / view[1]];
    const green = colourShare(tabFile, tTab, region, (r, g, b) => g > 90 && r < 90 && b < 90);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tTab), '-i', tabFile, '-frames:v', '1', path.join(OUT, '20b-video-frame-tab.png')]);
    check('the camera is in the video of the shared tab', green > 0.3, `green ${(green * 100).toFixed(1)}% of the bubble's place`);
  } finally {
    await tabber.close();
  }

  // --------------------------------------- 22. the round bubble over other apps ---
  // Signed in to a server on this computer, a whole-screen recording shows the
  // camera in the server's round bubble: no extra click, nothing on the pages.
  console.log('\n22. Sharing the whole screen puts the camera in a round bubble over other apps, with no extra click');
  if (!electronInstalled) {
    console.log('  (Electron is not installed, so there is no bubble over other apps to test)');
  } else {
    const compositor = process.platform === 'linux' && has('xcompmgr') ? spawn('xcompmgr', [], { stdio: 'ignore' }) : null;
    const bubbleTest = async (payload) => (await json(await fetch(`${shareUrl}/api/bubble/current/test`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, Origin: `chrome-extension://${extensionId}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }))).body;
    try {
      await helper.evaluate(() => chrome.storage.local.set({ camera: { background: 'off', shape: 'circle', mirror: true }, bubble: { size: 'm', x: null, y: null } }));
      await pressToolbarButton(demoPage);
      const asked = Date.now();
      reply = await start({ source: 'desktop', floatOverApps: true, micId: 'none', captureAudio: false, countdown: true, serverUrl: shareUrl, serverToken: TOKEN }, demoTab);
      let offeredClick = false;
      for (let tries = 0; tries < 200 && (await getState()).session?.status !== 'recording'; tries += 1) {
        const recorder = context.pages().find((found) => found.url().includes('recorder/recorder.html'));
        if (recorder && (await recorder.locator('#float-start').isVisible().catch(() => false))) offeredClick = true;
        await sleep(100);
      }
      const { session } = await getState();
      check(
        'the recording starts with no click in the recorder tab, and the camera is in the bubble, not on the page',
        reply?.ok && session?.status === 'recording' && session.desktop === true && session.floating === true && !offeredClick &&
          !demoPage.frames().some((frame) => frame.url().includes('camera/camera.html')),
        `${Date.now() - asked} ms to recording; ${JSON.stringify({ desktop: session?.desktop, floating: session?.floating, offeredClick })}`,
      );
      const seen = await bubbleTest({ do: 'inspect' });
      check('the bubble is on screen, above other apps, with the live camera', seen?.visible && seen.alwaysOnTop && seen.page.camera.live && seen.page.bubble, JSON.stringify(seen?.bounds));
      fs.writeFileSync(path.join(OUT, '22-bubble.png'), Buffer.from(seen.png, 'base64'));
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-i', process.env.DISPLAY || ':99', '-frames:v', '1', path.join(OUT, '22-screen-bubble.png')]);
      // The page's toolbar follows the camera: its size choices apply to the round bubble too.
      const toolbar = await openOverlay(demoPage);
      await toolbar.press('Camera options');
      await toolbar.press('Large bubble');
      await toolbar.press('Done');
      await toolbar.close();
      const grown = await until(async () => (await bubbleTest({ do: 'inspect' }))?.page.bubble?.width === 300, 5000);
      check('the size chosen in the page toolbar changes the round bubble at once', grown);

      await bubbleTest({ do: 'press', target: 'pause' });
      const pausedThere = await waitForStatus('paused', 5000).then(() => true, () => false);
      await bubbleTest({ do: 'press', target: 'pause' });
      const resumedThere = await waitForStatus('recording', 5000).then(() => true, () => false);
      check('pause and resume work from the bubble', pausedThere && resumedThere);
      await sleep(2000);
      const placed = (await bubbleTest({ do: 'inspect' }));
      const screenSize = await demoPage.evaluate(() => [screen.width, screen.height]);
      const tShown = (await getState()).session.elapsedBase / 1000 + (Date.now() - (await getState()).session.runningSince) / 1000 - 0.5;
      const circle = { x: placed.bounds.x + placed.page.bubble.x, y: placed.bounds.y + placed.page.bubble.y, side: placed.page.bubble.width };
      // The middle half of the bubble, kept on screen.
      const left = Math.max(0, circle.x + circle.side / 4);
      const top = Math.max(0, circle.y + circle.side / 4);
      const region = [left / screenSize[0], top / screenSize[1], (circle.side / 2) / screenSize[0], (circle.side / 2) / screenSize[1]];
      const viewerPromise = context.waitForEvent('page', { predicate: (found) => found.url().includes('viewer/viewer.html'), timeout: 30000 });
      await bubbleTest({ do: 'press', target: 'stop' });
      const bubbleViewer = await viewerPromise;
      await bubbleViewer.waitForFunction(() => document.getElementById('video').readyState >= 1, null, { timeout: 15000 });
      const gone = await until(() => bubbleProcesses().length === 0, 8000);
      check('stop in the bubble saves the recording and closes the bubble, leaving no process', gone && !(await getState()).session, bubbleProcesses().join(' | '));
      const bubbleFile = path.join(OUT, '22-bubble.webm');
      await exportFromViewer(bubbleViewer, bubbleFile);
      await bubbleViewer.close();
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(tShown), '-i', bubbleFile, '-frames:v', '1', path.join(OUT, '22-video-frame-bubble.png')]);
      const green = colourShare(bubbleFile, tShown, region, (r, g, b) => g > 90 && r < 90 && b < 90);
      check('the camera in the round bubble is in the recorded screen video', green > 0.3, `green ${(green * 100).toFixed(1)}% of the bubble's middle; bubble ${JSON.stringify(circle)}`);
    } finally {
      compositor?.kill();
    }

    // One tab is shared: the camera stays on the page, where the tab recording shows it, and the bubble closes.
    const single = await openBrowser(EXT, [], [], { share: 'Tapecast test page' });
    try {
      const page = await single.context.newPage();
      await page.goto(demoUrl);
      const tab = await single.tabIdOf(page);
      await single.pressToolbarButton(page);
      await single.start({ source: 'desktop', floatOverApps: true, micId: 'none', captureAudio: false, serverUrl: shareUrl, serverToken: TOKEN }, tab);
      await single.waitForStatus('recording');
      await sleep(1500);
      const { session } = await single.getState();
      check(
        'sharing one tab keeps the camera on the page and closes the bubble',
        session.desktop === false && session.floating === false && page.frames().some((frame) => frame.url().includes('camera/camera.html')) && (await until(() => bubbleProcesses().length === 0, 8000)),
        JSON.stringify({ desktop: session.desktop, floating: session.floating, processes: bubbleProcesses().length }),
      );
      await single.message({ type: 'control', action: 'cancel' });
      await single.waitForStatus('idle');
    } finally {
      await single.close();
    }

    /** The bubble's own process as soon as it starts, for doing something to it. */
    const bubbleMain = async () => {
      for (let tries = 0; tries < 400; tries += 1) {
        const line = bubbleProcesses().find((found) => found.includes('desktop/main.cjs'));
        if (line) return Number(line.trim().split(/\s+/)[0]);
        await sleep(10);
      }
      return null;
    };
    const recorderNow = () => context.pages().find((found) => found.url().includes('recorder/recorder.html'));

    // The bubble passed the check, then cannot start. With the square window asked for, that is offered instead,
    // in the recorder tab that is still in front; one click there floats the camera.
    await pressToolbarButton(demoPage);
    await start({ source: 'desktop', floatOverApps: true, floatWindow: true, micId: 'none', captureAudio: false, serverUrl: shareUrl, serverToken: TOKEN }, demoTab);
    const doomed = await bubbleMain();
    if (doomed) process.kill(doomed, 'SIGKILL');
    let recorderTab = null;
    const offered = await until(async () => {
      recorderTab = recorderNow();
      return recorderTab && recorderTab.locator('#float-start').isVisible().catch(() => false);
    }, 15000);
    const offerHint = offered ? await recorderTab.locator('#hint').textContent() : '';
    if (offered) await recorderTab.click('#float-start');
    const fellBack = await waitForStatus('recording', 15000).then(() => true, () => false);
    const squareState = (await getState()).session;
    check(
      'if the bubble cannot start after all, the square window the person asked for is offered instead, and one click floats the camera',
      doomed && offered && /could not start/i.test(offerHint) && fellBack && squareState?.floatOpen === true && squareState.floating === true && squareState.desktop === false,
      `${offerHint} | ${JSON.stringify({ floatOpen: squareState?.floatOpen, floating: squareState?.floating, desktop: squareState?.desktop })}`,
    );
    await message({ type: 'control', action: 'cancel' });
    await waitForStatus('idle');

    // The bubble starts but never comes up. Without the square window, the recording starts once the wait is over,
    // with the camera on the page from its first moment, and the bubble is closed.
    await pressToolbarButton(demoPage);
    const waited = Date.now();
    await start({ source: 'desktop', floatOverApps: true, floatWindow: false, micId: 'none', captureAudio: false, serverUrl: shareUrl, serverToken: TOKEN }, demoTab);
    const stuck = await bubbleMain();
    if (stuck) process.kill(stuck, 'SIGSTOP');
    let claimed = false;
    for (let tries = 0; tries < 150 && (await getState()).session?.status !== 'recording'; tries += 1) {
      if ((await getState()).session?.desktop) claimed = true;
      await sleep(100);
    }
    const late = (await getState()).session;
    const lateNote = await recorderNow()?.locator('#note').textContent();
    check(
      'if the bubble never comes up, the recording starts after the wait with the camera on the page, and says why and what else there is',
      stuck && !claimed && late?.status === 'recording' && late.desktop === false && late.floating === false &&
        demoPage.frames().some((frame) => frame.url().includes('camera/camera.html')) && /took too long/.test(lateNote) && /square browser window/.test(lateNote),
      `${Date.now() - waited} ms; ${lateNote}`,
    );
    await message({ type: 'control', action: 'cancel' });
    await waitForStatus('idle');
    check('the bubble that never came up is stopped too', await until(() => bubbleProcesses().length === 0, 10000), bubbleProcesses().join(' | '));
  }

  // ------------------------------------------- 23. Enter starts, a click skips ---
  console.log('\n23. Enter starts a recording, and a click on the countdown skips it');
  await helper.evaluate(async () => chrome.storage.local.set({ settings: { ...(await chrome.storage.local.get('settings')).settings, mode: 'screen', source: 'desktop', micId: 'none', captureAudio: false, countdown: true, floatOverApps: false } }));
  const enterPopup = await context.newPage();
  await enterPopup.setViewportSize({ width: 340, height: 600 });
  await enterPopup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await enterPopup.waitForSelector('#idle:not([hidden])');
  const focused = await enterPopup.evaluate(() => document.activeElement.id);
  const remembered = await enterPopup.evaluate(() => [document.querySelector('input[name="mode"]:checked').value, document.querySelector('input[name="source"]:checked').value]);
  await enterPopup.keyboard.press('Enter');
  const enterStarted = await waitForStatus(['countdown', 'recording'], 10000).then(() => true, () => false);
  check('the popup opens on the last mode and source, with the keyboard on Start, and Enter starts', focused === 'start' && remembered.join() === 'screen,desktop' && enterStarted, `${focused}; ${remembered}`);
  await message({ type: 'control', action: 'cancel' });
  await waitForStatus('idle');
  await helper.evaluate(async () => chrome.storage.local.set({ settings: { ...(await chrome.storage.local.get('settings')).settings, mode: 'screen+cam', source: 'tab' } }));

  await pressToolbarButton(demoPage);
  await start({ mode: 'screen', micId: 'none', countdown: true }, demoTab);
  await waitForStatus('countdown');
  const shadow = await openOverlay(demoPage);
  await shadow.waitFor('.countdown');
  const prompt = await shadow.text('.countdown small');
  await demoPage.screenshot({ path: path.join(OUT, '23-countdown.png') });
  await shadow.close();
  const clicked = Date.now();
  await demoPage.mouse.click(400, 300);
  await waitForStatus('recording', 5000);
  const skipped = Date.now() - clicked;
  await sleep(2500);
  viewer = await stopAndOpenViewer();
  const skipFile = path.join(OUT, '23-skipped.webm');
  await exportFromViewer(viewer, skipFile);
  await viewer.close();
  const skipBrightness = firstFrameBrightness(skipFile);
  check(
    'a click on the countdown starts the recording at once, and the countdown is not in the video',
    prompt === 'Click to start now' && skipped < 1500 && skipBrightness > 150,
    `${skipped} ms; first frame brightness ${skipBrightness.toFixed(0)}`,
  );

  // ------------------------------------------------- 21. nothing goes out ---
  console.log('\n21. Nothing is asked of the outside world');
  check(
    'pages and frames only asked for the extension itself and the local test servers',
    strayRequests.length === 0,
    strayRequests.slice(0, 5).join(' | ') || `the browser itself was turned away ${turnedAway.length} times`,
  );

  check('no uncaught errors in extension pages', pageErrors.length === 0, pageErrors.join(' | '));
} catch (error) {
  check(`test run aborted: ${error.message.split('\n')[0]}`, false);
  console.error(error);
} finally {
  await main.close();
  share.kill();
  demo.close();
  wall.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
