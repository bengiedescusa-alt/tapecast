// Getting from a new account to a first recording: the library shows what to
// do until the recorder extension is connected, says so once it is, and the
// settings page shows the same state.
import { $, api, copyButton, el, setState } from './common.js';

const WATCH_MS = 3000;

/** The address of the browser's extensions page, which only the person can open: pages cannot link to it. */
const extensionsPage = () => (/\bEdg\//.test(navigator.userAgent) ? 'edge://extensions' : 'chrome://extensions');

function copyable(text, label) {
  const button = el('button', { class: 'btn small', type: 'button', text: 'Copy', 'aria-label': label });
  copyButton(button, () => text);
  return el('span', { class: 'copyable' }, el('code', { text }), button);
}

/** Whether it is connected, as the words and the look of a status line. */
const describe = (extension) => (extension.connected ? ['Extension connected ✓', 'ok'] : ['Not connected yet.', '']);

/** The settings page: whether this person's extension is connected. */
export async function showExtension(node) {
  const { extension } = await api('GET', '/me');
  setState(node, ...describe(extension));
}

const HIDDEN_KEY = 'start-card-closed';
const here = () => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

/** Step one: where the extension is, and how to add it. The folder is on the server's computer, which may not be this one. */
function showLoadStep(folder) {
  const load = $('start-load-text');
  const page = copyable(extensionsPage(), 'Copy the address of the extensions page');
  if (!folder) {
    load.replaceChildren('Add the recorder extension to this browser.');
    return;
  }
  $('start-folder').textContent = folder;
  copyButton($('start-copy-folder'), () => folder);
  $('start-folder-row').hidden = false;
  if (here()) {
    load.replaceChildren('Open ', page, ' in a new tab, turn on Developer mode, click Load unpacked and choose this folder:');
  } else {
    load.replaceChildren(
      'The extension is a folder on the computer this server runs on, at the path below. Copy that folder to this computer, then open ', page,
      ' in a new tab, turn on Developer mode, click Load unpacked and choose your copy.',
    );
  }
}

/** Step two: connecting with one click works only with the server on this computer; elsewhere it is a sign-in. */
function showConnectStep() {
  if (here()) return;
  $('start-connect').replaceChildren(
    'On the setup page that opens, click ', el('strong', { text: 'Allow camera and microphone' }),
    '. Then open the extension’s settings and sign in with your name, your password and ', copyable(location.origin, 'Copy this server’s address'), '.',
  );
}

/**
 * The library: the steps, while no extension is connected, and the moment it
 * is. Anyone can put the card away for good in this browser; people who only
 * watch need none of it. While it shows, and only then, the server is asked
 * now and then whether the extension has connected.
 */
export async function setUpGettingStarted(user) {
  const key = `${HIDDEN_KEY}:${user.id}`;
  if (localStorage.getItem(key)) return;
  const { extension } = await api('GET', '/me');
  if (extension.connected) return;
  const system = user.role === 'owner' ? await api('GET', '/system') : {};
  showLoadStep(system.extensionFolder);
  showConnectStep();
  $('start').hidden = false;
  setState($('start-state'), 'Waiting for the extension…');

  let timer = 0;
  let connected = false;
  const watch = () => {
    clearTimeout(timer);
    if (connected || $('start').hidden || document.hidden) return;
    timer = setTimeout(async () => {
      const now = await api('GET', '/me').catch(() => null);
      if (!now?.extension.connected) return watch();
      connected = true;
      $('start-heading').textContent = 'Ready to record';
      $('start-steps').hidden = true;
      $('start-close').textContent = 'Close';
      setState($('start-state'), 'Extension connected ✓ Click its button in the browser’s toolbar to record. Pin it from the puzzle-piece menu to keep it there.', 'ok');
      return undefined;
    }, WATCH_MS);
  };
  document.addEventListener('visibilitychange', watch);
  watch();
  $('start-close').addEventListener('click', () => {
    $('start').hidden = true;
    localStorage.setItem(key, '1');
    clearTimeout(timer);
  });
}
