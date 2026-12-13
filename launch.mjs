// Starts the server for someone who double-clicked a Start file: checks Node,
// installs what is missing, starts the server and opens it in the browser.
// Plain `npm start` does the same without the installing and opening.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NEEDED = [22, 13];
const DOWNLOAD = 'https://nodejs.org/en/download';
const windows = process.platform === 'win32';

function open(url) {
  try {
    const [cmd, args] = windows ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: windows });
    child.on('error', () => {});
    child.unref();
  } catch { /* no browser opener: the address is printed anyway */ }
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < NEEDED[0] || (major === NEEDED[0] && minor < NEEDED[1])) {
  console.log(`The recorder needs Node.js ${NEEDED.join('.')} or newer; this computer has ${process.versions.node}.`);
  console.log(`Install the current "LTS" version from ${DOWNLOAD}, then double-click Start again.`);
  open(DOWNLOAD);
  process.exit(1);
}

// Install the server's packages the first time, and again after an update.
const stamp = path.join(ROOT, 'node_modules', '.package-lock.json');
const lock = path.join(ROOT, 'package-lock.json');
if (!existsSync(stamp) || statSync(lock).mtimeMs > statSync(stamp).mtimeMs) {
  console.log('Installing what the recorder needs (first start only; a few minutes)...\n');
  const result = spawnSync(windows ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit', shell: windows });
  if (result.status !== 0) {
    console.log('\nInstalling failed (see above). Check the internet connection and try again.');
    process.exit(1);
  }
  console.log('');
}

// The camera bubble over other apps (Electron) is an optional part. npm leaves
// its program to be fetched on first use; that is done here, once, so the first
// recording does not wait for it. If it fails, everything else still works.
const electron = path.join(ROOT, 'node_modules', 'electron');
if (existsSync(path.join(electron, 'install.js')) && !existsSync(path.join(electron, 'path.txt'))) {
  console.log('Getting the camera bubble for screen recordings ready (about 100 MB, once)...');
  const got = spawnSync(process.execPath, [path.join(electron, 'install.js')], { cwd: ROOT, stdio: 'inherit' });
  if (got.status !== 0) console.log('The camera bubble could not be downloaded. Recording still works; the camera stays in the browser.');
  console.log('');
}

const port = Number(process.env.PORT) || 8787;
const local = `http://localhost:${port}`;
try {
  const health = await fetch(`${local}/api/health`, { signal: AbortSignal.timeout(1500) });
  if (health.ok) {
    console.log(`The recorder is already running at ${local}. Opening it.`);
    open(local);
    process.exit(0);
  }
} catch { /* not running yet */ }

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server', 'server.mjs')], {
  cwd: ROOT, stdio: ['inherit', 'pipe', 'inherit'],
});
let opened = false;
let buffered = '';
server.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  buffered += chunk.toString();
  const setup = buffered.match(/https?:\/\/\S+\/setup\?code=\S+/);
  if (!opened && setup) { opened = true; open(setup[0]); }
});
// Without a setup link (the owner account exists) open the library instead.
setTimeout(() => {
  if (opened) return;
  const running = buffered.match(/Tapecast is running at (\S+)/);
  if (running) { opened = true; open(running[1]); }
}, 1500);
setTimeout(() => {
  if (!buffered.includes('Tapecast is running')) return;
  console.log('\nLeave this window open while you record and share. Close it, or press Ctrl+C, to stop the recorder.');
}, 1600);

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
server.on('exit', (code) => process.exit(code ?? 0));
