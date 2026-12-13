import {
  DEFAULT_BUBBLE, DEFAULT_CAMERA, canFloat, elapsedMs, formatClock, isActive, isRestrictedUrl, loadBubble, loadCamera,
  loadSettings, loadTools, saveBubble, saveCamera, saveSettings, saveTools, send,
} from '../lib/common.js';
import { connectTo, findLocalServer, shortAddress } from '../lib/server.js';
import { desktopBubbleCheck } from '../recorder/desktop.js';

const $ = (id) => document.getElementById(id);
const form = $('idle');
const active = $('active');
const look = $('look'); // the camera and microphone options, which take the popup's place while open

let settings = await loadSettings();
let cameraPrefs = await loadCamera(); // how the camera looks
let bubblePrefs = await loadBubble(); // the camera bubble's size and place
let lookOpener = null; // the button that opened the options, which gets the keyboard back
let session = null;
let tab = null;
let permissions = { camera: 'prompt', microphone: 'prompt' };
let bubbleCheck = null; // whether the server on this computer can float the camera over other apps: { available, reason }

function showError(message) {
  $('error').hidden = !message;
  $('error').textContent = message || '';
}

async function queryPermission(name) {
  try {
    return (await navigator.permissions.query({ name })).state;
  } catch {
    return 'prompt';
  }
}

function fillSelect(select, devices, kind, extra, wanted) {
  select.replaceChildren();
  for (const [value, label] of extra) select.append(new Option(label, value));
  devices
    .filter((device) => device.kind === kind && device.deviceId && device.deviceId !== 'default')
    .forEach((device, index) => {
      const fallback = `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${index + 1}`;
      select.append(new Option(device.label || fallback, device.deviceId));
    });
  select.value = [...select.options].some((option) => option.value === wanted) ? wanted : extra[0][0];
}

function readForm() {
  return {
    mode: form.elements.mode.value,
    source: form.elements.source.value,
    camId: $('cam').value,
    micId: $('mic').value,
    captureAudio: $('capture-audio').checked,
    countdown: $('countdown').checked,
    quality: $('quality').value,
  };
}

function missingPermissions(current) {
  const missing = [];
  if (current.mode !== 'screen' && permissions.camera !== 'granted') missing.push('camera');
  if (current.micId !== 'none' && permissions.microphone !== 'granted') missing.push('microphone');
  return missing;
}

const FLOAT_UNSUPPORTED = 'This browser cannot show a window over other apps (Chrome 116 or newer can, unless a policy turns it off), so the camera and controls stay in browser tabs.';

/** How the camera and controls float when the whole screen is shared, in a sentence. */
function floatingHint(what) {
  if (!settings.floatOverApps) return `The ${what} stay in browser tabs; floating is under Options.`;
  if (bubbleCheck?.available) return what === 'controls' ? 'Share your whole screen and the controls float over every app.' : 'Share your whole screen and your camera floats over every app in a round bubble.';
  if (settings.floatWindow && !canFloat()) return `This browser cannot float the ${what} over other apps, so they stay in tabs.`;
  if (settings.floatWindow) return `Sharing the whole screen floats the ${what} over other apps after a click in the recorder tab.`;
  const square = canFloat() ? 'Options has a square window instead.' : '';
  return [`The ${what} stay in browser tabs.`, bubbleCheck?.reason, square].filter(Boolean).join(' ');
}

/** Where the camera, the controls, the on-page tools and the notes window will be seen, for the chosen source. */
function toolsHint(current, restrictedPage) {
  if (current.mode === 'cam' || current.source !== 'desktop') return '';
  const floating = floatingHint(current.mode === 'screen+cam' ? 'camera and controls' : 'controls');
  const tools = restrictedPage ? 'This page cannot show drawing, blur or click highlights.' : 'Drawing, blur and click highlights need a web page.';
  return `${floating} ${tools} Speaker notes are in the video if on screen.`;
}

function renderForm() {
  const current = readForm();
  const usesScreen = current.mode !== 'cam';
  $('source').hidden = !usesScreen;
  $('audio-field').hidden = !usesScreen;
  $('cam-field').hidden = current.mode === 'screen';
  $('audio-label').textContent = current.source === 'tab' ? 'Tab sound' : 'System sound';

  const missing = missingPermissions(current);
  $('setup').hidden = missing.length === 0;
  $('setup-text').textContent = `Recording needs access to your ${missing.join(' and ')} first.`;

  // The tools draw on the recorded page, so camera-only recordings have none.
  $('clicks-field').hidden = !usesScreen;
  const hint = toolsHint(current, isRestrictedUrl(tab?.url));
  $('tools-hint').hidden = !hint;
  $('tools-hint').textContent = hint;

  const restricted = usesScreen && current.source === 'tab' && isRestrictedUrl(tab?.url);
  $('hint').hidden = !restricted;
  $('hint').textContent = 'The browser does not allow this page to be recorded as a tab. Choose Window or screen.';
  $('start').disabled = restricted || missing.length > 0;
}

function renderActive() {
  const labels = {
    preparing: 'Getting ready…',
    countdown: 'Starting…',
    recording: 'Recording',
    paused: 'Paused',
    finishing: 'Saving…',
  };
  $('status').textContent = labels[session.status] || '';
  $('timer').textContent = formatClock(elapsedMs(session));
  const live = session.status === 'recording' || session.status === 'paused';
  $('pause').disabled = !live;
  $('pause').textContent = session.status === 'paused' ? 'Resume' : 'Pause';
  $('stop').disabled = !live;
  $('cancel').disabled = session.status === 'finishing';
  // A floating window that was closed can be opened again, with a click in the recorder tab.
  const desktop = session.source === 'desktop' && session.mode !== 'cam';
  const reopen = session.floatable && !session.floatOpen && (live || session.status === 'countdown');
  const cameraOnPages = session.mode === 'screen+cam' && session.singleSurface;
  $('float-active').hidden = !reopen;
  $('float-active').textContent = `Float ${session.mode === 'screen+cam' && !cameraOnPages ? 'camera' : 'controls'} over other apps`;
  const hints = [];
  if (desktop && settings.floatWindow && !canFloat() && !session.desktop) hints.push(FLOAT_UNSUPPORTED);
  if (cameraOnPages) hints.push('You are sharing one tab or window, so the camera stays on your Chrome tabs. It is not in a recording of another app’s window.');
  if (reopen) hints.push('Chrome needs one click in the recorder tab, which opens next.');
  $('float-active-hint').hidden = hints.length === 0;
  $('float-active-hint').textContent = hints.join(' ');
}

/** The camera's look is shown in two places: the form's select and the options. */
function renderLook() {
  $('background').value = cameraPrefs.background;
  look.elements.background.value = cameraPrefs.background;
  look.elements.shape.value = cameraPrefs.shape;
  look.elements.size.value = bubblePrefs.size;
  $('mirror').checked = cameraPrefs.mirror;
  $('float-over-apps').checked = settings.floatOverApps;
  $('float-window').checked = canFloat() && settings.floatWindow;
  $('float-window').disabled = !canFloat() || !settings.floatOverApps;
  $('float-window-hint').textContent = canFloat()
    ? 'It needs one click in the recorder tab each time.'
    : FLOAT_UNSUPPORTED;
  // Whether to float is settled when a recording starts; the popup's float button serves the one running.
  $('float-field').hidden = isActive(session);
  // Chrome lets only the user resize its own floating window, by dragging its edge; the round bubble takes the size here.
  const inWindow = !!session?.floating && !session.desktop;
  $('size-field').disabled = inWindow;
  $('size-hint').hidden = !inWindow;
  $('noise-suppression').checked = settings.noiseSuppression;
  $('echo-cancellation').checked = settings.echoCancellation;
  // The microphone is opened once, when a recording starts.
  const recording = isActive(session);
  $('noise-suppression').disabled = recording;
  $('echo-cancellation').disabled = recording;
  $('mic-hint').hidden = !recording;
}

function render() {
  const recording = isActive(session);
  const options = !!lookOpener;
  form.hidden = recording || options;
  active.hidden = !recording || options;
  look.hidden = !options;
  if (options) renderLook();
  else if (recording) renderActive();
  else renderForm();
}

form.addEventListener('change', (event) => {
  // The click highlight is one of the toolbar's tools and is remembered with them.
  if (event.target === $('click-highlight')) {
    saveTools({ clickHighlight: event.target.checked });
    return;
  }
  // How the camera looks is remembered apart from what to record, and applies at once.
  if (event.target === $('background')) {
    saveCamera({ background: event.target.value });
    return;
  }
  renderForm();
  saveSettings(readForm());
});

look.addEventListener('change', async ({ target }) => {
  if (target.name === 'size') await saveBubble({ size: target.value });
  else if (target.name === 'background' || target.name === 'shape') await saveCamera({ [target.name]: target.value });
  else if (target === $('mirror')) await saveCamera({ mirror: target.checked });
  else if (target === $('float-over-apps')) {
    settings = await saveSettings({ floatOverApps: target.checked });
    renderLook();
  } else if (target === $('float-window')) settings = await saveSettings({ floatWindow: target.checked });
  else if (target === $('noise-suppression')) settings = await saveSettings({ noiseSuppression: target.checked });
  else if (target === $('echo-cancellation')) settings = await saveSettings({ echoCancellation: target.checked });
});
look.addEventListener('submit', (event) => event.preventDefault());

for (const id of ['more', 'more-active']) {
  $(id).addEventListener('click', () => {
    lookOpener = $(id);
    render();
    $('look-back').focus();
  });
}
$('look-back').addEventListener('click', () => {
  // A recording may have started or ended while the options were open.
  const opener = isActive(session) ? $('more-active') : $('more');
  lookOpener = null;
  render();
  opener.focus();
});

// The recording toolbar on the page changes the same settings.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.camera) cameraPrefs = { ...DEFAULT_CAMERA, ...changes.camera.newValue };
  if (changes.bubble) bubblePrefs = { ...DEFAULT_BUBBLE, ...changes.bubble.newValue };
  if (changes.camera || changes.bubble) renderLook();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('');
  settings = await saveSettings(readForm());
  $('start').disabled = true;
  const reply = await send({ type: 'popup:start', settings, tabId: tab?.id, windowId: tab?.windowId });
  if (reply?.ok) window.close();
  else {
    showError(reply?.error || 'Could not start the recording.');
    send({ type: 'clear-error' }); // it has been shown; the next popup need not repeat it
    $('start').disabled = false;
  }
});

$('connect').addEventListener('click', async () => {
  await connectTo($('connect').dataset.server);
  window.close();
});

/**
 * Two things are worth a moment's look at the server on this computer: whether
 * it can float the camera over other apps, and, when the extension is not
 * connected yet, that it is there to connect to.
 */
async function lookForServer() {
  bubbleCheck = await desktopBubbleCheck(settings);
  if (!isActive(session) && !lookOpener) renderForm();
  if (settings.serverToken) return;
  const found = await findLocalServer();
  if (!found) return;
  $('connect').dataset.server = found;
  $('connect-text').textContent = `Your video server is running on this computer (${shortAddress(found)}). Connect to get a link the moment you stop.`;
  $('connect-box').hidden = isActive(session);
}

$('open-setup').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('setup/setup.html') });
  window.close();
});
for (const id of ['notes', 'notes-active']) {
  $(id).addEventListener('click', async () => {
    await send({ type: 'notes:open' });
    window.close();
  });
}
$('pause').addEventListener('click', () => send({ type: 'control', action: 'toggle-pause' }));
$('stop').addEventListener('click', () => send({ type: 'control', action: 'stop' }));
$('cancel').addEventListener('click', () => send({ type: 'control', action: 'cancel' }));
$('float-active').addEventListener('click', async () => {
  await send({ type: 'float:show' });
  window.close();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'state') return;
  session = message.session;
  render();
});
setInterval(() => isActive(session) && renderActive(), 250);

const [state, tabs, camera, microphone, devices, tools] = await Promise.all([
  send({ type: 'get-state' }),
  chrome.tabs.query({ active: true, currentWindow: true }),
  queryPermission('camera'),
  queryPermission('microphone'),
  navigator.mediaDevices.enumerateDevices().catch(() => []),
  loadTools(),
]);
session = state?.session || null;
tab = tabs[0] || null;
permissions = { camera, microphone };
if (state?.lastError) {
  showError(state.lastError);
  send({ type: 'clear-error' });
}

form.elements.mode.value = settings.mode;
form.elements.source.value = settings.source;
fillSelect($('cam'), devices, 'videoinput', [['default', 'Default camera']], settings.camId);
fillSelect($('mic'), devices, 'audioinput', [['default', 'Default microphone'], ['none', 'No microphone']], settings.micId);
$('capture-audio').checked = settings.captureAudio;
$('countdown').checked = settings.countdown;
$('quality').value = settings.quality;
$('click-highlight').checked = tools.clickHighlight;
renderLook();
render();
// Enter starts the recording.
if (!form.hidden && !$('start').disabled) $('start').focus();
lookForServer();
