import { loadSettings } from '../lib/common.js';
import { connectTo, findLocalServer, shortAddress } from '../lib/server.js';

const $ = (id) => document.getElementById(id);
const ALL_SITES = { origins: ['<all_urls>'] };

async function permissionState(name) {
  try {
    return (await navigator.permissions.query({ name })).state;
  } catch {
    return 'prompt';
  }
}

function show(element, text, kind) {
  element.textContent = text;
  element.className = `state ${kind || ''}`;
}

async function refresh() {
  const [camera, microphone, sites] = await Promise.all([
    permissionState('camera'),
    permissionState('microphone'),
    chrome.permissions.contains(ALL_SITES),
  ]);
  if (camera === 'granted' && microphone === 'granted') show($('media-state'), 'Allowed ✓', 'ok');
  else if (camera === 'denied' || microphone === 'denied') {
    const blocked = [camera === 'denied' && 'camera', microphone === 'denied' && 'microphone'].filter(Boolean);
    show(
      $('media-state'),
      `The ${blocked.join(' and ')} is blocked. Click the icon at the left of the address bar to allow it.`,
      'bad',
    );
  } else if (camera === 'granted') show($('media-state'), 'Camera allowed, microphone not yet', '');
  else if (microphone === 'granted') show($('media-state'), 'Microphone allowed, camera not yet', '');
  else show($('media-state'), 'Not allowed yet', '');
  // Once both are allowed there is nothing left to press.
  $('media').hidden = camera === 'granted' && microphone === 'granted';

  show($('sites-state'), sites ? 'Allowed ✓' : '', sites ? 'ok' : '');
  $('sites').textContent = sites ? 'Remove access' : 'Allow on all sites';
}

async function ask(constraints) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    stream.getTracks().forEach((track) => track.stop());
    return true;
  } catch {
    return false;
  }
}

$('media').addEventListener('click', async () => {
  // Ask for both together; if one device is missing or refused, still try the other.
  if (!(await ask({ video: true, audio: true }))) {
    await ask({ audio: true });
    await ask({ video: true });
  }
  await refresh();
showServer();
  // On to the next step, for someone using the keyboard.
  if (!$('connect').hidden) $('connect').focus();
});

// -------------------------------------------------------------- the server ---

let found = null; // the server that answers on this computer

async function showServer() {
  const settings = await loadSettings();
  const connected = !!(settings.serverUrl && settings.serverToken);
  if (!connected) found = await findLocalServer();
  const text = $('server-text');
  $('connect').hidden = connected || !found;
  $('look-again').hidden = connected || !!found;
  $('open-videos').hidden = !connected;
  $('server-hint').hidden = connected;
  if (connected) {
    text.textContent = 'Each recording uploads while you record, and you get its link the moment you stop.';
    show($('server-state'), `Connected to ${shortAddress(settings.serverUrl)}${settings.serverUser ? ` as ${settings.serverUser}` : ''} ✓`, 'ok');
    $('open-videos').href = `${settings.serverUrl}/`;
  } else if (found) {
    text.textContent = `Your video server is running on this computer (${shortAddress(found)}). Connect to it to get a share link the moment you stop recording.`;
    show($('server-state'), '');
  } else {
    text.textContent = 'No video server answers on this computer. Start it from its folder, then look again. Without one, recordings stay on this computer and can be downloaded.';
    show($('server-state'), '');
  }
}

$('connect').addEventListener('click', () => connectTo(found));
$('look-again').addEventListener('click', async () => {
  show($('server-state'), 'Looking…');
  await showServer();
  if (!found) show($('server-state'), 'Still not found', 'bad');
});
// Connecting finishes in the server's page; the settings change says it worked.
chrome.storage.onChanged.addListener((changes, area) => area === 'local' && changes.settings && showServer());
window.addEventListener('focus', () => showServer());

$('sites').addEventListener('click', async () => {
  if (await chrome.permissions.contains(ALL_SITES)) await chrome.permissions.remove(ALL_SITES);
  else await chrome.permissions.request(ALL_SITES).catch(() => false);
  refresh();
});

refresh();
showServer();
