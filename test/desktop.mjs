// Desktop bubble test: the server starts the camera bubble over other apps
// (desktop/, an Electron app) for the owner's extension on this computer and
// for no one else; the window is frameless, transparent, above other apps and
// sized for the bubble; its buttons reach the recording; and it closes, with
// every process it started, when the recording or the server ends.
//
//   xvfb-run -a node test/desktop.mjs      (Linux without a display)
//   node test/desktop.mjs                  (anywhere with a display)
//
// Needs Electron (an optional dependency, installed by npm install). Without it
// the test says so and stops. On Linux, xcompmgr (a compositor) lets the
// screenshots show the window's transparency, and xdotool checks that clicks
// beside the bubble go through it; both are optional.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test/out/desktop');
const EXTENSION = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
// The controls show by themselves for three seconds when the recording begins, then fade once the pointer is away.
const INTRO_WAIT_MS = 3200;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const has = (tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

/** The bubble's processes: Electron's own and its helpers, which all run from its folder. */
function bubbleProcesses() {
  const list = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout;
  return list.split('\n').filter((line) => line.includes(`${path.sep}electron${path.sep}dist${path.sep}`) || line.includes('desktop/main.cjs'));
}

async function until(test, timeout = 10000, step = 100) {
  const started = Date.now();
  for (;;) {
    const value = await test();
    if (value || Date.now() - started > timeout) return value;
    await sleep(step);
  }
}

// Everything that is not this computer goes to this "proxy", which notes it and hangs up.
const outside = [];
const wall = net.createServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', (data) => {
    outside.push(String(data).split('\r\n')[0]);
    socket.destroy();
  });
});
await new Promise((resolve) => wall.listen(0, '127.0.0.1', resolve));

let compositor = null;
if (process.platform === 'linux' && has('xcompmgr')) {
  compositor = spawn('xcompmgr', [], { stdio: 'ignore' });
  await sleep(300);
}

/** Starts a server of its own; resolves with its address and the process. */
async function startServer(name, env = {}) {
  const port = 19000 + Math.floor(Math.random() * 3000);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server/server.mjs')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: path.join(OUT, name),
      SETUP_CODE: 'desktop-setup',
      TAPECAST_AI: '0',
      TAPECAST_NO_ENV_FILE: '1',
      TAPECAST_BUBBLE_TEST: '1',
      TAPECAST_BUBBLE_WALL: `http://127.0.0.1:${wall.address().port}`,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stderr.on('data', (data) => {
    log += data;
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (data) => /is running/.test(String(data)) && resolve());
    child.on('exit', (code) => reject(new Error(`server exited with ${code}: ${log}`)));
  });
  return { base: `http://127.0.0.1:${port}`, port, child, log: () => log };
}

const json = async (response) => ({ status: response.status, body: await response.json().catch(() => null) });

/**
 * A request with headers that fetch() will not send as given, such as another
 * Host. Resolves with the status and the answer; an answer that is a stream
 * (an open bubble) is cut off after its first line.
 */
function raw(url, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve) => {
    const request = http.request(url, { method, headers: { 'Content-Type': 'application/json', ...headers } }, (response) => {
      let text = '';
      response.on('data', (data) => {
        text += data;
        if (text.includes('\n')) response.destroy();
      });
      response.on('close', () => {
        let parsed = null;
        try {
          parsed = JSON.parse(text.split('\n')[0]);
        } catch {
          parsed = null;
        }
        resolve({ status: response.statusCode, body: parsed });
      });
    });
    request.on('error', () => resolve({ status: 0, body: null }));
    request.end(body);
  });
}

/** The accounts: the owner and a member, each with the extension's token, and the owner's browser cookie. */
async function accounts(base) {
  const post = (route, body, headers = {}) => fetch(`${base}/api${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });
  const setup = await post('/setup', { code: 'desktop-setup', name: 'Owner', password: 'owner password' });
  const cookie = /tc_session=([^;]+)/.exec(setup.headers.get('set-cookie'))[1];
  const invite = (await json(await post('/invites', {}, { Cookie: `tc_session=${cookie}` }))).body;
  await post('/join', { code: invite.url.split('/join/')[1], name: 'Member', password: 'member password' });
  const token = async (name, password) => (await json(await post('/auth/login', { name, password, client: 'extension' }))).body.token;
  return { owner: await token('Owner', 'owner password'), member: await token('Member', 'member password'), cookie };
}

/** Opens the bubble the way the recorder does: a request that stays open, read line by line. */
function openBubble(base, token, body = {}, headers = {}) {
  const events = [];
  const stop = new AbortController();
  const answer = fetch(`${base}/api/bubble`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Origin: EXTENSION, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: stop.signal,
  }).then(async (response) => {
    if (!response.ok) return { status: response.status, body: await response.json().catch(() => null) };
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }));
      if (done) break;
      text += value;
      let end;
      while ((end = text.indexOf('\n')) >= 0) {
        events.push(JSON.parse(text.slice(0, end)));
        text = text.slice(end + 1);
      }
    }
    return { status: response.status };
  }, () => ({ status: 0 }));
  const id = () => events.find((event) => event.type === 'open')?.id;
  const call = (route, payload) => fetch(`${base}/api/bubble/${id()}${route}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: EXTENSION, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }).then(json);
  return {
    events,
    answer,
    id,
    close: () => stop.abort(),
    update: (payload) => call('', payload),
    test: async (payload) => (await call('/test', payload)).body,
    waitFor: (type, extra = () => true) => until(() => events.find((event) => event.type === type && extra(event)), 20000),
    controls: () => events.filter((event) => event.type === 'control').map((event) => event.action),
  };
}

const LOOK = { size: 'm', shape: 'circle', background: 'off', mirror: true, withCamera: true, cameraLabel: '' };
const recording = (since = Date.now()) => ({ status: 'recording', elapsedBase: 0, runningSince: since, countdownEndsAt: null });

function screenshot(file) {
  if (process.platform !== 'linux' || !process.env.DISPLAY) return false;
  return spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-i', process.env.DISPLAY, '-frames:v', '1', file]).status === 0;
}

/** The colour of one pixel of a picture, read with ffmpeg. */
function pixel(file, x, y) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  return [...raw.subarray(0, 4)];
}

const electron = (() => {
  try {
    return fs.existsSync(path.join(ROOT, 'node_modules/electron/path.txt'));
  } catch {
    return false;
  }
})();
if (!electron) {
  console.log('Electron is not installed (npm install puts it in as an optional dependency), so there is nothing to test here.');
  process.exit(0);
}

const server = await startServer('data');
const { base } = server;
const tokens = await accounts(base);

try {
  // ------------------------------------------------------------- who may ---
  console.log('Who may open the bubble');
  const ask = (token, headers = {}) => fetch(`${base}/api/bubble`, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Origin: EXTENSION, ...headers } }).then(json);
  const available = await ask(tokens.owner);
  check('the owner\'s extension on this computer may use it', available.body?.available === true, JSON.stringify(available.body));
  const refusals = {
    'signed out': await ask(''),
    member: await ask(tokens.member),
    'a website': await ask(tokens.owner, { Origin: 'http://localhost:3000' }),
    'an empty origin': await ask(tokens.owner, { Origin: '' }),
    'the browser cookie as a token': await ask(tokens.cookie),
    'another host name': await raw(`${base}/api/bubble`, { headers: { Authorization: `Bearer ${tokens.owner}`, Origin: EXTENSION, Host: 'videos.example.com' } }),
    'through a proxy': await ask(tokens.owner, { 'X-Forwarded-For': '203.0.113.9' }),
  };
  // The extension with access to all sites sends no origin with a plain GET; a web page always sends one.
  const noOrigin = await raw(`${base}/api/bubble`, { headers: { Authorization: `Bearer ${tokens.owner}` } });
  check('a request with the owner\'s extension token and no origin at all is the extension\'s too', noOrigin.body?.available === true, JSON.stringify(noOrigin.body));
  check(
    'everyone else is told it is not available, and why',
    Object.values(refusals).every((answer) => answer.status === 200 && answer.body.available === false && answer.body.reason),
    Object.entries(refusals).map(([who, answer]) => `${who}: ${answer.body?.reason}`).join(' | '),
  );

  const tries = {
    'signed out': await openBubble(base, '').answer,
    member: await openBubble(base, tokens.member).answer,
    'a website with the owner\'s token': await openBubble(base, tokens.owner, {}, { Origin: 'https://evil.example' }).answer,
    'another local web app': await openBubble(base, tokens.owner, {}, { Origin: 'http://localhost:5173' }).answer,
    'the browser cookie': await fetch(`${base}/api/bubble`, { method: 'POST', headers: { Cookie: `tc_session=${tokens.cookie}`, Origin: base } }).then(json),
    'the browser cookie as a token': await openBubble(base, tokens.cookie).answer,
    'another host name': await raw(`${base}/api/bubble`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.owner}`, Origin: EXTENSION, Host: 'videos.example.com' }, body: '{}' }),
    'through a proxy': await openBubble(base, tokens.owner, {}, { Forwarded: 'for=203.0.113.9' }).answer,
  };
  check(
    'opening it is refused to anyone else, from a website, with a cookie, by another name or through a proxy',
    Object.values(tries).every((answer) => answer.status === 401 || answer.status === 403),
    Object.entries(tries).map(([who, answer]) => `${who}: ${answer.status}`).join(', '),
  );

  // From another computer: the server listens on every interface and is reached by its network address.
  const address = Object.values(os.networkInterfaces()).flat().find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address;
  if (address) {
    const open = await startServer('network', { HOST: '0.0.0.0' });
    const remote = await accounts(open.base);
    const far = await raw(`http://${address}:${open.port}/api/bubble`, {
      method: 'POST', headers: { Authorization: `Bearer ${remote.owner}`, Origin: EXTENSION, Host: `localhost:${open.port}` }, body: '{}',
    });
    check('a request from another computer is refused, even with the owner\'s token and a local host name', far.status === 403, `${far.status} ${far.body?.error}`);
    open.child.kill();
  } else {
    console.log('  (no network address on this computer, so a request from elsewhere was not tried)');
  }
  const big = await fetch(`${base}/api/bubble`, {
    method: 'POST', headers: { Authorization: `Bearer ${tokens.owner}`, Origin: EXTENSION, 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { cameraLabel: 'x'.repeat(10000) } }),
  }).then(json);
  const unknown = await fetch(`${base}/api/bubble/abc`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.owner}`, Origin: EXTENSION, 'Content-Type': 'application/json' }, body: '{}' }).then(json);
  check('a request that is too large is refused, and so is a bubble that is not open', big.status === 413 && unknown.status === 404, `${big.status}, ${unknown.status}`);
  check('none of that started anything', bubbleProcesses().length === 0, bubbleProcesses().join(' | '));

  // ----------------------------------------------------------- the window ---
  console.log('\nThe window');
  const started = Date.now();
  const bubble = openBubble(base, tokens.owner, { settings: LOOK, state: { status: 'preparing' } });
  await bubble.waitFor('ready');
  const ready = Date.now() - started;
  const hidden = (await until(async () => {
    const seenNow = await bubble.test({ do: 'inspect' });
    return seenNow.page && seenNow;
  }, 3000)) || {};
  check('it starts hidden, while the person chooses what to share, with the camera off', hidden.visible === false && hidden.page?.camera.live === false, `ready in ${ready} ms; ${JSON.stringify({ visible: hidden.visible, page: hidden.page, error: hidden.error })}`);
  await bubble.update({ show: true, state: { status: 'countdown', countdownEndsAt: Date.now() + 3000, elapsedBase: 0, runningSince: null } });
  const live = await bubble.waitFor('camera');
  await sleep(600);
  let seen = await bubble.test({ do: 'inspect' });
  fs.writeFileSync(path.join(OUT, 'countdown.png'), Buffer.from(seen.png, 'base64'));
  check(
    'shown, it is frameless, transparent, above other apps at the screen-saver level, on every workspace, out of the taskbar, and never takes the keyboard',
    seen.visible && seen.frame === false && seen.transparent && seen.alwaysOnTop && seen.level === 'screen-saver' &&
      seen.allWorkspaces && seen.skipTaskbar && seen.focusable === false && seen.resizable === false && seen.windowShadow === false && seen.title === '',
    JSON.stringify({ ...seen, png: undefined, page: undefined, shape: undefined }),
  );
  check('it stays in screen recordings: its content is not protected', seen.contentProtected === false);
  if (process.platform === 'linux') {
    const started = bubbleProcesses().find((line) => line.includes('desktop/main.cjs')) || '';
    check('on Linux it runs as an X11 window (through XWayland on a Wayland desktop), where staying on top and moving work', started.includes('--ozone-platform=x11'), started.trim());
  }
  check(
    'it is just large enough for a medium bubble, its ring and shadow, and the controls',
    seen.bounds.width === 340 && seen.bounds.height === 294 && seen.page.bubble.width === 196 && seen.page.bubble.height === 196,
    JSON.stringify({ window: seen.bounds, bubble: seen.page.bubble }),
  );
  check(
    'the camera is live in it, mirrored, and the countdown shows over it',
    live?.state === 'live' && seen.page.camera.live && seen.page.camera.mirrored && seen.page.countdown === '3' && seen.page.camera.label,
    `${seen.page.camera.label}, countdown ${seen.page.countdown}`,
  );
  await bubble.test({ do: 'press', target: 'countdown' });
  check('a click on the countdown asks to start at once', (await until(() => bubble.controls().includes('skip-countdown'), 3000)) === true, bubble.controls().join());

  const since = Date.now();
  await bubble.update({ state: recording(since) });
  await sleep(800);
  seen = await bubble.test({ do: 'inspect' });
  check('the controls show by themselves as the recording begins, with the time', seen.page.pillOpen && /^0:0\d$/.test(seen.page.timer), seen.page.timer);
  await bubble.test({ do: 'leave' });
  await sleep(INTRO_WAIT_MS);
  seen = (await until(async () => {
    const now = await bubble.test({ do: 'inspect' });
    return !now.page.pillOpen && now;
  }, 4000)) || (await bubble.test({ do: 'inspect' }));
  fs.writeFileSync(path.join(OUT, 'bubble-alone.png'), Buffer.from(seen.png, 'base64'));
  check('a moment later only the round bubble is left', !seen.page.pillOpen, JSON.stringify(seen.page));
  if (process.platform === 'linux') {
    const covers = (x, y) => seen.shape?.some((rect) => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height);
    const { bubble: circle } = seen.page;
    const middle = [circle.x + circle.width / 2, circle.y + circle.height / 2];
    check(
      'on Linux the window is cut to the round bubble, so clicks beside it reach the app underneath',
      covers(...middle) && !covers(2, 2) && !covers(seen.bounds.width - 3, 2) && !covers(seen.bounds.width / 2, seen.bounds.height - 10) && !covers(circle.x + 4, circle.y + 4),
      `${seen.shape?.length} rectangles`,
    );
  } else {
    check('outside the bubble the window lets clicks through', seen.ignoring === true);
  }
  if (process.platform === 'linux' && has('xdotool')) {
    // What the pointer is over, as the window system sees it, at the window's corner and at the bubble's middle.
    const windowAt = (x, y) => {
      execFileSync('xdotool', ['mousemove', String(x), String(y)]);
      return /WINDOW=(\d+)/.exec(execFileSync('xdotool', ['getmouselocation', '--shell'], { encoding: 'utf8' }))?.[1];
    };
    const { bubble: circle } = seen.page;
    const corner = windowAt(seen.bounds.x + circle.x + 8, seen.bounds.y + circle.y + 8);
    const middle = windowAt(seen.bounds.x + circle.x + circle.width / 2, seen.bounds.y + circle.y + circle.height / 2);
    check('the window system puts the corner of the bubble\'s box on what is underneath, and the bubble\'s middle on the bubble', corner && middle && corner !== middle, `${corner} and ${middle}`);
    execFileSync('xdotool', ['mousemove', '5', '5']);
  }
  if (compositor && screenshot(path.join(OUT, 'screen-bubble.png'))) {
    // The corner of the bubble's box shows the desktop, as a spot far from the window does; its middle shows the green fake camera.
    const file = path.join(OUT, 'screen-bubble.png');
    const at = (x, y) => pixel(file, Math.round(seen.bounds.x + x), Math.round(seen.bounds.y + y));
    const { bubble: circle } = seen.page;
    const desktop = pixel(file, 900, 100);
    const corner = at(circle.x + 6, circle.y + 6);
    const middle = at(circle.x + circle.width / 2, circle.y + circle.height * 0.15);
    check(
      'on screen it is round: the corners of its box show the desktop, the middle shows the camera',
      corner.slice(0, 3).every((value, index) => Math.abs(value - desktop[index]) < 12) && middle[1] > 90 && middle[0] < 90,
      `desktop rgb ${desktop.slice(0, 3)}, corner rgb ${corner.slice(0, 3)}, middle rgb ${middle.slice(0, 3)}`,
    );
  } else {
    console.log('  (no compositor, so the screenshot shows transparency as black and roundness was checked in the window\'s own picture only)');
  }

  // ------------------------------------------------------------ controls ---
  console.log('\nIts controls reach the recording');
  await bubble.test({ do: 'hover', target: 'bubble' });
  await sleep(400);
  seen = await bubble.test({ do: 'inspect' });
  fs.writeFileSync(path.join(OUT, 'bubble-hover.png'), Buffer.from(seen.png, 'base64'));
  check('the controls fade in when the pointer is over the bubble', seen.page.pillOpen);
  await bubble.test({ do: 'press', target: 'pause' });
  check('pause is sent to the recording', await until(() => bubble.controls().includes('toggle-pause'), 3000));
  if (process.platform === 'linux' && has('xdotool')) {
    // The real pointer, through the window system: onto the bubble, which brings the controls, then a click on pause.
    const at = (await bubble.test({ do: 'inspect' }));
    const { bounds, page } = at;
    await bubble.test({ do: 'leave' });
    await sleep(1200);
    execFileSync('xdotool', ['mousemove', String(bounds.x + page.bubble.x + page.bubble.width / 2), String(bounds.y + page.bubble.y + page.bubble.height / 2)]);
    await sleep(500);
    const opened = (await bubble.test({ do: 'inspect' })).page.pillOpen;
    execFileSync('xdotool', ['mousemove', String(bounds.x + page.pause.x + page.pause.width / 2), String(bounds.y + page.pause.y + page.pause.height / 2), 'click', '1']);
    const pressed = await until(() => bubble.controls().filter((action) => action === 'toggle-pause').length === 2, 3000);
    check('with the real pointer, the controls appear over the bubble and a click on pause reaches the recording', opened && pressed, `controls ${opened ? 'shown' : 'not shown'}`);
    execFileSync('xdotool', ['mousemove', '5', '5']);
  }
  await bubble.update({ state: { status: 'paused', elapsedBase: Date.now() - since, runningSince: null } });
  await sleep(400);
  await bubble.test({ do: 'leave' });
  await sleep(1200);
  seen = await bubble.test({ do: 'inspect' });
  fs.writeFileSync(path.join(OUT, 'bubble-paused.png'), Buffer.from(seen.png, 'base64'));
  check('while paused the controls stay, with a resume button', seen.page.pillOpen && seen.page.paused, JSON.stringify(seen.page));
  await bubble.update({ state: recording(since) });
  await bubble.test({ do: 'press', target: 'cancel' });
  await sleep(500);
  seen = await bubble.test({ do: 'inspect' });
  fs.writeFileSync(path.join(OUT, 'bubble-delete.png'), Buffer.from(seen.png, 'base64'));
  check('delete asks first once the take is three seconds long, and sends nothing yet', seen.page.question === 'Delete this recording?' && !bubble.controls().includes('cancel'), seen.page.question);
  await bubble.test({ do: 'press', target: 'no' });
  await sleep(300);
  seen = await bubble.test({ do: 'inspect' });
  check('Keep goes back to the controls without deleting', seen.page.question === null && !bubble.controls().includes('cancel'));
  await bubble.test({ do: 'press', target: 'restart' });
  await sleep(300);
  const restartAsked = (await bubble.test({ do: 'inspect' })).page.question;
  await bubble.test({ do: 'press', target: 'yes' });
  check('restart asks too, and then is sent', restartAsked === 'Start over?' && (await until(() => bubble.controls().includes('restart'), 3000)), restartAsked);
  await bubble.update({ state: recording(Date.now()) });
  await sleep(400);
  await bubble.test({ do: 'press', target: 'cancel' });
  check('a take under three seconds is deleted without a question, like on the page', await until(() => bubble.controls().includes('cancel'), 3000), bubble.controls().join());
  await bubble.update({ state: recording(since) });
  await bubble.test({ do: 'press', target: 'stop' });
  check('stop is sent to the recording', await until(() => bubble.controls().includes('stop'), 3000));

  // ------------------------------------------------------------- the look ---
  console.log('\nIt follows the camera settings');
  const placeBefore = (await bubble.test({ do: 'inspect' })).bounds;
  await bubble.update({ settings: { ...LOOK, size: 'l', shape: 'rounded', background: 'strong', mirror: false } });
  await until(async () => (await bubble.test({ do: 'inspect' })).page.camera.blur === 'on', 20000);
  await sleep(1000); // the first blurred pictures
  seen = await bubble.test({ do: 'inspect' });
  fs.writeFileSync(path.join(OUT, 'bubble-large-rounded-blur.png'), Buffer.from(seen.png, 'base64'));
  const middleBefore = placeBefore.x + placeBefore.width / 2;
  check(
    'a large, rounded, unmirrored, blurred bubble: the window grows around the bubble\'s middle',
    seen.bounds.width === 344 && seen.bounds.height === 398 && seen.page.bubble.width === 300 && seen.page.camera.rounded && !seen.page.camera.mirrored && seen.page.camera.blur === 'on' &&
      Math.abs(seen.bounds.x + seen.bounds.width / 2 - middleBefore) <= 1,
    JSON.stringify({ window: seen.bounds, camera: seen.page.camera }),
  );
  const unchecked = await bubble.update({ settings: { size: 'enormous', shape: 'star', background: '<b>', mirror: 'no' }, state: { status: 'exploding', elapsedBase: -5 } });
  await sleep(500);
  seen = await bubble.test({ do: 'inspect' });
  check('settings it does not know are replaced by plain ones', unchecked.status === 200 && seen.bounds.width === 340 && seen.page.status === 'preparing' && !seen.page.camera.rounded, JSON.stringify(seen.page.camera));

  // ------------------------------------------------------------- the end ---
  console.log('\nIt closes with the recording, and leaves nothing behind');
  bubble.close();
  const gone = await until(() => bubbleProcesses().length === 0, 8000);
  check('ending the recorder\'s request closes the bubble and all of its processes', gone, bubbleProcesses().join(' | '));

  // Remembered where it was left.
  const moved = openBubble(base, tokens.owner, { settings: LOOK });
  await moved.waitFor('ready');
  await moved.update({ show: true, state: recording() });
  await moved.waitFor('camera');
  const before = (await moved.test({ do: 'inspect' })).bounds;
  moved.close();
  await until(() => bubbleProcesses().length === 0, 8000);
  fs.writeFileSync(path.join(OUT, 'data/desktop/place.json'), JSON.stringify({ x: 400, y: 120 }));
  const again = openBubble(base, tokens.owner, { settings: LOOK });
  await again.waitFor('ready');
  await again.update({ show: true, state: recording() });
  await again.waitFor('camera');
  const after = (await again.test({ do: 'inspect' })).bounds;
  check('it opens where it was left last time', after.x === 400 && after.y === 120, `${JSON.stringify(before)} then ${JSON.stringify(after)}`);

  // A second recording takes over: the first is told, and only one bubble is ever open.
  const second = openBubble(base, tokens.owner, { settings: { ...LOOK, withCamera: false } });
  await second.waitFor('ready');
  const replaced = await again.waitFor('closed');
  await sleep(1500);
  const mains = bubbleProcesses().filter((line) => line.includes('desktop/main.cjs'));
  check('a second recording\'s bubble replaces the first, which is told', !!replaced && mains.length === 1, `${replaced?.reason}; ${mains.length} running`);
  await second.update({ show: true, state: recording() });
  await second.waitFor('shown');
  await sleep(400);
  seen = await second.test({ do: 'inspect' });
  fs.writeFileSync(path.join(OUT, 'controls-only.png'), Buffer.from(seen.png, 'base64'));
  check('without the camera it shows only the controls, with a handle to move them', seen.page.bubble === null && seen.page.pillOpen && seen.bounds.height === 88 && seen.page.camera.live === false, JSON.stringify(seen.bounds));

  // The bubble's own process dies: the recorder hears that it closed.
  const [pid] = bubbleProcesses().filter((line) => line.includes('desktop/main.cjs')).map((line) => Number(line.trim().split(/\s+/)[0]));
  process.kill(pid, 'SIGKILL');
  const crashed = await second.waitFor('closed');
  check('if the bubble dies, the recorder is told it closed', !!crashed, crashed?.reason);
  await until(() => bubbleProcesses().length === 0, 8000);

  // The server stops, gently and not.
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const other = await startServer(`stop-${signal}`);
    const otherTokens = await accounts(other.base);
    const open = openBubble(other.base, otherTokens.owner, { settings: LOOK });
    await open.waitFor('ready');
    await open.update({ show: true, state: recording() });
    await open.waitFor('camera');
    other.child.kill(signal);
    const ended = await until(() => bubbleProcesses().length === 0, 8000);
    check(`when the server is stopped (${signal}) the bubble goes too`, ended, bubbleProcesses().join(' | '));
  }

  if (process.platform === 'linux') {
    const wayland = await startServer('wayland', { DISPLAY: '', WAYLAND_DISPLAY: 'wayland-0' });
    const waylandTokens = await accounts(wayland.base);
    const waylandAnswer = await fetch(`${wayland.base}/api/bubble`, { headers: { Authorization: `Bearer ${waylandTokens.owner}`, Origin: EXTENSION } }).then(json);
    check('on a Wayland desktop without X11 support it is not offered, and the reason says what to do', waylandAnswer.body.available === false && /Wayland.*XWayland/.test(waylandAnswer.body.reason), waylandAnswer.body.reason);
    wayland.child.kill();
  }

  const off = await startServer('off', { TAPECAST_DESKTOP_BUBBLE: '0' });
  const offTokens = await accounts(off.base);
  const offAnswer = await fetch(`${off.base}/api/bubble`, { headers: { Authorization: `Bearer ${offTokens.owner}`, Origin: EXTENSION } }).then(json);
  const offOpen = await openBubble(off.base, offTokens.owner).answer;
  check('a server with the bubble turned off says so and opens none', offAnswer.body.available === false && /turned off/.test(offAnswer.body.reason) && offOpen.status === 409, offAnswer.body.reason);
  off.child.kill();

  check('the bubble asked nothing of the outside world', outside.length === 0, outside.join(' | '));
} catch (error) {
  check(`test run aborted: ${error.message.split('\n')[0]}`, false);
  console.error(error);
} finally {
  server.child.kill();
  await sleep(500);
  for (const line of bubbleProcesses()) process.kill(Number(line.trim().split(/\s+/)[0]), 'SIGKILL');
  compositor?.kill();
  wall.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
