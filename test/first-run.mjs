// The path a new person takes, from starting the server for the first time to
// a first recording, walked in Chromium the way they would, with every click
// and every typed field counted and a screenshot of each step. Steps no
// browser automation can take (double-clicking the start file, the browser's
// extensions page, the system's share picker, the camera prompt) are counted
// as the clicks they take by hand and said so.
//
//   xvfb-run -a node test/first-run.mjs
//
// The server is started by launch.mjs, as the Start files do, on a port of its
// own with a fresh data folder.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test/out/first-run');
const EXT = path.join(OUT, 'ext');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(path.join(ROOT, 'extension'), EXT, { recursive: true });

// ------------------------------------------------------------ counting ---

const steps = [];
let current = null;
function step(name) {
  current = { name, clicks: 0, typed: 0, byHand: [] };
  steps.push(current);
  console.log(`\n${steps.length}. ${name}`);
}
const byHand = (what, clicks) => {
  current.byHand.push(what);
  current.clicks += clicks;
};
async function click(page, selector) {
  current.clicks += 1;
  await page.click(selector);
}
async function type(page, selector, text) {
  current.typed += 1; // one field typed in
  await page.fill(selector, text);
}
let shots = 0;
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${String(++shots).padStart(2, '0')}-${name}.png`) });

// ---------------------------------------------------------------- start ---

// A compositor, where there is one, shows the round bubble's transparency in the screenshots, as a desktop would.
const compositor = process.platform === 'linux' && spawnSync('sh', ['-c', 'command -v xcompmgr']).status === 0 ? spawn('xcompmgr', [], { stdio: 'ignore' }) : null;

const port = 21000 + Math.floor(Math.random() * 2000);
const server = `http://localhost:${port}`;
const launcher = spawn(process.execPath, [path.join(ROOT, 'launch.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(port), DATA_DIR: path.join(OUT, 'data'), TAPECAST_AI: '0', TAPECAST_NO_ENV_FILE: '1', TAPECAST_BUBBLE_TEST: '1', PATH: process.env.PATH },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let printed = '';
const setupLink = await new Promise((resolve, reject) => {
  launcher.stdout.on('data', (data) => {
    printed += data;
    const link = /https?:\/\/\S+\/setup\?code=\S+/.exec(printed);
    if (link) resolve(link[0]);
  });
  launcher.on('exit', (code) => reject(new Error(`launch.mjs exited with ${code}: ${printed}`)));
});

const demo = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(ROOT, 'test/demo-page.html')));
});
await new Promise((resolve) => demo.listen(0, '127.0.0.1', resolve));
const demoUrl = `http://127.0.0.1:${demo.address().port}/`;

// The browser's own calls home go to this "proxy", which hangs up; nothing here may need the outside world.
const wall = net.createServer((socket) => socket.on('error', () => {}).once('data', () => socket.destroy()));
await new Promise((resolve) => wall.listen(0, '127.0.0.1', resolve));

// The browser, with the extension as "Load unpacked" leaves it, and the camera
// and microphone already allowed for it (standing in for the browser's prompt).
const expectedId = [...crypto.createHash('sha256').update(EXT).digest('hex').slice(0, 32)].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'first-run-'));
const allowed = { [`chrome-extension://${expectedId}/,*`]: { setting: 1 } };
fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ profile: { content_settings: { exceptions: { media_stream_mic: allowed, media_stream_camera: allowed } } } }));
const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  viewport: null,
  args: [
    `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--use-fake-device-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen', '--enable-unsafe-extension-debugging', '--window-size=1280,800',
    `--proxy-server=http://127.0.0.1:${wall.address().port}`,
  ],
});
const pageErrors = [];
context.on('page', (page) => page.on('pageerror', (error) => pageErrors.push(`${page.url()}: ${error.message}`)));
const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
const extensionId = new URL(worker.url()).host;
const cdp = await context.browser().newBrowserCDPSession();
const extensionPage = (name) => `chrome-extension://${extensionId}/${name}`;

/**
 * The toolbar button, pressed on a page. Automation cannot reach into the real
 * popup it opens, so the same popup page is opened in a tab behind the pressed
 * page, at the popup's size: it sees the pressed page as the one in front, as
 * the real popup does, and can be looked at and typed into.
 */
async function toolbarButton(page, helper) {
  await page.bringToFront();
  const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const target = targetInfos.find((info) => info.url === page.url());
  current.clicks += 1;
  await cdp.send('Extensions.triggerAction', { id: extensionId, targetId: target.targetId });
  const popupPromise = context.waitForEvent('page', { predicate: (found) => found.url().includes('popup/popup.html'), timeout: 10000 });
  await helper.evaluate((url) => chrome.tabs.create({ url, active: false }), extensionPage('popup/popup.html'));
  const popup = await popupPromise;
  await popup.setViewportSize({ width: 340, height: 600 });
  await popup.waitForSelector('#idle:not([hidden]), #active:not([hidden])');
  await sleep(400); // it looks for the server on this computer
  return popup;
}

const state = async (helper) => (await helper.evaluate(() => chrome.runtime.sendMessage({ type: 'get-state' }))).session;
async function waitForStatus(helper, wanted, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const session = await state(helper);
    if ([].concat(wanted).includes(session?.status || 'idle')) return true;
    await sleep(150);
  }
  return false;
}

try {
  // The setup tab opens by itself when the extension is installed; the person meets it later, after the server.
  const setup = context.pages().find((page) => page.url().includes('setup/setup.html')) || (await context.waitForEvent('page', (page) => page.url().includes('setup/setup.html')));

  step('Start the server and create the account');
  byHand('double-click the Start file', 2);
  const site = await context.newPage();
  await site.goto(setupLink); // launch.mjs opens this by itself
  await site.waitForSelector('#form:not([hidden])');
  await shot(site, 'create-account');
  await type(site, '#name', 'Robin');
  await type(site, '#password', 'a long password');
  await click(site, '#submit');
  await site.waitForSelector('#start:not([hidden])', { timeout: 15000 });
  await sleep(300);
  await shot(site, 'next-steps');
  const folder = await site.locator('#start-folder').textContent();
  check('after creating the account, the page says exactly what to do next, with the extension folder to choose', folder === path.join(ROOT, 'extension') && /extensions/.test(await site.locator('#start-load-text').textContent()), folder);

  step('Add the extension to the browser');
  byHand('paste the extensions page address, turn on Developer mode, Load unpacked, choose the folder', 5);
  await setup.bringToFront();
  // The usual address is localhost:8787. This walk runs its server on a port of its own, so the extension is told that port, as if it were the usual one.
  await setup.evaluate((url) => chrome.storage.local.set({ settings: { serverUrl: url } }), server);
  await setup.reload();
  await setup.waitForSelector('#connect:not([hidden])', { timeout: 10000 });
  await shot(setup, 'extension-setup');

  step('Allow the camera and connect to the server');
  byHand('Allow camera and microphone, and Allow in the browser\'s prompt', 2);
  const connectPromise = context.waitForEvent('page', { predicate: (found) => found.url().startsWith(server), timeout: 10000 });
  await click(setup, '#connect');
  const connect = await connectPromise;
  await connect.waitForSelector('#ask:not([hidden])', { timeout: 10000 });
  await shot(connect, 'confirm-connection');
  await click(connect, '#connect');
  await connect.waitForSelector('#notice:not([hidden])', { timeout: 10000 });
  await shot(connect, 'connected');
  await setup.waitForFunction(() => /Connected to/.test(document.getElementById('server-state').textContent), null, { timeout: 10000 });
  await shot(setup, 'extension-connected');
  await site.bringToFront();
  const flipped = await site.waitForFunction(() => /Extension connected ✓/.test(document.getElementById('start-state').textContent), null, { timeout: 10000 }).then(() => true, () => false);
  await shot(site, 'server-says-connected');
  check('connecting takes two clicks and no typing, and the server page says "Extension connected ✓"', flipped && current.typed === 0);

  step('First recording: this tab, with the camera');
  const demoPage = await context.newPage();
  await demoPage.goto(demoUrl);
  const popup = await toolbarButton(demoPage, setup);
  await popup.screenshot({ path: path.join(OUT, `${String(++shots).padStart(2, '0')}-popup.png`) });
  const focusOnStart = await popup.evaluate(() => document.activeElement.id === 'start');
  current.clicks += 1; // Enter, or a click on Start recording
  await popup.keyboard.press('Enter');
  const started = await waitForStatus(setup, 'countdown', 10000);
  await sleep(600);
  await shot(demoPage, 'countdown');
  const recording = await waitForStatus(setup, 'recording', 10000);
  await sleep(1500);
  await shot(demoPage, 'recording');
  // The whole screen, with the browser's own bars, to see what the browser says while recording.
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-i', process.env.DISPLAY || ':99', '-frames:v', '1', path.join(OUT, `${String(++shots).padStart(2, '0')}-screen-tab-recording.png`)]);
  check('the first recording starts from the toolbar button and one key or click', focusOnStart && started && recording);
  const viewerPromise = context.waitForEvent('page', { predicate: (found) => found.url().includes('viewer/viewer.html'), timeout: 30000 });
  await setup.evaluate(() => chrome.runtime.sendMessage({ type: 'control', action: 'stop' }));
  const viewer = await viewerPromise;
  await viewer.waitForFunction(() => document.getElementById('link')?.value.includes('/v/'), null, { timeout: 30000 }).catch(() => {});
  await shot(viewer, 'link-ready');
  check('when it stops, the share link is ready', (await viewer.locator('#link').inputValue()).startsWith(`${server.replace('localhost', '127.0.0.1')}/v/`) || (await viewer.locator('#link').inputValue()).includes('/v/'), await viewer.locator('#link').inputValue());
  await viewer.close();

  step('A whole-screen recording with the camera over other apps');
  const second = await toolbarButton(demoPage, setup);
  await click(second, 'input[name="source"][value="desktop"]');
  await second.screenshot({ path: path.join(OUT, `${String(++shots).padStart(2, '0')}-popup-screen.png`) });
  const hint = await second.locator('#tools-hint').textContent();
  await click(second, '#start');
  byHand('choose Entire screen and Share in the system picker', 2);
  const screenRecording = await waitForStatus(setup, 'recording', 20000);
  const session = await state(setup);
  await sleep(1500);
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-i', process.env.DISPLAY || ':99', '-frames:v', '1', path.join(OUT, `${String(++shots).padStart(2, '0')}-screen-with-bubble.png`)]);
  check('the whole screen records with the camera in the round bubble, with no click in between', screenRecording && session.desktop === true, `${hint} | ${JSON.stringify({ desktop: session?.desktop })}`);
  await setup.evaluate(() => chrome.runtime.sendMessage({ type: 'control', action: 'cancel' }));
  await waitForStatus(setup, 'idle');

  step('A normal recording later on');
  const third = await toolbarButton(demoPage, setup);
  current.clicks += 1;
  await third.keyboard.press('Enter');
  check('next time: the toolbar button and Enter', await waitForStatus(setup, ['countdown', 'recording'], 10000));
  await setup.evaluate(() => chrome.runtime.sendMessage({ type: 'control', action: 'cancel' }));
  await waitForStatus(setup, 'idle');

  check('no uncaught errors in the pages', pageErrors.length === 0, pageErrors.join(' | '));
} catch (error) {
  check(`walk aborted: ${error.message.split('\n')[0]}`, false);
  console.error(error);
} finally {
  await context.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
  launcher.kill('SIGINT');
  demo.close();
  wall.close();
  compositor?.kill();
}

console.log('\nClicks and typing, step by step:');
for (const [index, { name, clicks, typed, byHand: hand }] of steps.entries()) {
  console.log(`  ${index + 1}. ${name}: ${clicks} clicks${typed ? `, ${typed} fields typed` : ''}${hand.length ? ` (by hand: ${hand.join('; ')})` : ''}`);
}
const total = steps.slice(0, 4).reduce((sum, { clicks, typed }) => ({ clicks: sum.clicks + clicks, typed: sum.typed + typed }), { clicks: 0, typed: 0 });
console.log(`  From the first start to the first recording: ${total.clicks} clicks and ${total.typed} typed fields.`);
fs.writeFileSync(path.join(OUT, 'steps.json'), JSON.stringify(steps, null, 2));

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
