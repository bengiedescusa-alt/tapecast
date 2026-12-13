// The recorder tab. It holds every media stream and the MediaRecorder for the
// whole session, because an MV3 service worker cannot keep them alive and a
// popup dies as soon as it loses focus.

import {
  COUNTDOWN_MS, DEFAULT_CAMERA, DEFAULT_SETTINGS, canFloat, defaultTitle, formatClock, loadBubble, loadCamera, saveCamera, send,
} from '../lib/common.js';
import { createBlurredTrack } from '../lib/background-blur.js';
import * as db from '../lib/db.js';
import { setWebmDuration } from '../lib/webm.js';
import { Uploader, describeUploadError } from '../lib/uploader.js';
import { desktopBubbleCheck, openDesktopBubble } from './desktop.js';
import { openFloat } from './float.js';

const TIMESLICE_MS = 3000; // one chunk on disk (and uploaded) every 3 s
// The page overlay hides the countdown when it reaches zero; give it time to
// repaint so the countdown is not the first thing in the recording.
const COUNTDOWN_CLEAR_MS = 350;
const KEYFRAME_INTERVAL_MS = 4000;
const AUDIO_BITS_PER_SECOND = 128_000;
const BLUR_UNAVAILABLE = 'Background blur could not start, so the camera is recorded as it is.';
const HINT = 'This tab does the recording. Keep it open until you stop.';
// How long a recording waits for the camera to show in the bubble over other apps; then it starts with the camera on the pages.
const DESKTOP_WAIT_MS = 10_000;
const DESKTOP_SLOW = 'The camera bubble took too long to start.';
const FLOAT_UNSUPPORTED = 'This browser cannot show a window over other apps, so the camera and controls stay in browser tabs.';
const FLOAT_REFUSED = 'Chrome did not open the floating window, so the camera and controls stay in browser tabs.';
const CAMERA_ON_PAGES = 'A floating window is only in the video when you share your whole screen. You are sharing one tab or window, so the camera bubble stays on your Chrome tabs and the floating window has the controls only. The camera is not in a recording of another app’s window.';
const CAMERA_AWAY = 'You are sharing one tab or window, so your camera is on your Chrome tabs instead.';
const CAMERA_IN_TABS = 'Your camera bubble stays on your browser tabs, so it is in the video only while a browser tab is on screen.';
const SQUARE_WINDOW = 'For a square window over other apps instead, turn on “Without it, use a square browser window” under Options in the popup.';
// Upper width bound -> video bits per second.
const VIDEO_BITRATES = {
  vp9: [[1280, 2_500_000], [1920, 4_500_000], [Infinity, 6_500_000]],
  vp8: [[1280, 3_000_000], [1920, 5_500_000], [Infinity, 8_000_000]],
};

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const ui = {
  status: $('status'),
  timer: $('timer'),
  hint: $('hint'),
  note: $('note'),
  preview: $('preview'),
  countdown: $('countdown'),
  pause: $('pause'),
  stop: $('stop'),
  restart: $('restart'),
  cancel: $('cancel'),
  choose: $('choose'),
  floatStart: $('float-start'),
  plainStart: $('plain-start'),
  floatRow: $('float-row'),
  float: $('float'),
  look: $('look'),
  background: $('background'),
  mirror: $('mirror'),
};

class UserCanceled extends Error {}

// Visible in this tab's DevTools console; handy when a capture misbehaves.
const log = (...args) => console.info('[tapecast]', ...args);

let session = null;
let settings = null;

let displayStream = null;
let micStream = null;
let camStream = null;
let camera = DEFAULT_CAMERA; // how the camera looks; only used for camera-only recordings
let cameraEffects = null; // the camera on its way to the recording, where its background can be blurred
let audioContext = null;
let outputStream = null;
let videoWidth = 1280; // of the captured picture, which sets the bitrate

let recorder = null;
let take = null; // { id, seq, bytes, writes, uploader, mimeType }
let takeToken = 0;
let restarting = null; // a promise while a restart is throwing the old take away
const removals = new Set(); // discarded takes that are still being deleted from the server

let status = 'preparing';
let elapsedBase = 0;
let runningSince = null;
let countdownEndsAt = null;
let ending = false;
let closed = false;

let floatWanted = false; // a window or screen recording whose camera and controls may float over other apps
// The round bubble over other apps that the server on this computer shows, while it is open, and whether it is on screen.
let desktop = null;
let desktopShown = false;
let desktopWhy = ''; // why it cannot be used, when it cannot
let desktopWaiter = null; // ends the wait for the camera to show in it
let cameraLabel = ''; // the chosen camera's name, which is how the bubble finds the same camera
let pipWanted = false; // the browser's own floating window is used instead
let floating = null; // that window while it is open
// A floating window is part of a whole-screen recording only. When one tab or
// window is shared, the camera goes back to the pages, where a shared Chrome
// tab or window shows it.
let singleSurface = false;
let choosing = false; // waiting for the click that lets Chrome open it
let bubbleSize = 'm';
let skipCountdown = null; // ends the countdown at once, while it runs

function elapsed() {
  return elapsedBase + (runningSince ? Date.now() - runningSince : 0);
}

async function publish() {
  const floatable = pipWanted && canFloat();
  const patch = {
    status, elapsedBase, runningSince, countdownEndsAt, floatable, singleSurface,
    floatOpen: !!floating, // the browser's floating window is open
    desktop: desktopShown, // the bubble over other apps is on screen
    floating: cameraElsewhere(), // and the camera is in one of them, not on the pages
  };
  desktop?.update({ state: desktopState() });
  await send({ type: 'recorder:state', patch }).catch(() => {});
}

const TITLES = { preparing: 'Getting ready…', countdown: 'Starting…', finishing: 'Saving…', error: 'Recording stopped', idle: 'Recorder' };

function render() {
  stage.dataset.status = status;
  const labels = {
    preparing: settings?.source === 'desktop' && settings?.mode !== 'cam' ? 'Choose what to share…' : 'Getting ready…',
    countdown: 'Starting…',
    recording: 'Recording',
    paused: 'Paused',
    finishing: 'Saving…',
    error: 'Recording could not start',
    idle: 'Nothing is being recorded',
  };
  ui.status.textContent = labels[status] || '';
  ui.timer.textContent = formatClock(elapsed());
  // The tab's own title says only what it is doing.
  const title = status === 'recording' ? `● Recording ${ui.timer.textContent}` : status === 'paused' ? `Paused ${ui.timer.textContent}` : TITLES[status] || 'Recorder';
  if (document.title !== title) document.title = title;
  const live = status === 'recording' || status === 'paused';
  ui.pause.disabled = !live;
  ui.pause.textContent = status === 'paused' ? 'Resume' : 'Pause';
  ui.stop.disabled = !live;
  ui.restart.disabled = !(live || status === 'countdown');
  ui.cancel.disabled = status === 'finishing';
  const countingDown = status === 'countdown' && countdownEndsAt > Date.now();
  ui.countdown.hidden = !countingDown;
  if (countingDown) ui.countdown.textContent = String(Math.ceil((countdownEndsAt - Date.now()) / 1000));
  const inactive = status === 'error' || status === 'idle';
  ui.timer.hidden = inactive || choosing;
  for (const button of [ui.pause, ui.stop, ui.restart]) button.hidden = inactive || choosing;
  ui.choose.hidden = !choosing;
  ui.floatRow.hidden = !(pipWanted && canFloat() && !floating && (live || status === 'countdown'));
  ui.look.hidden = inactive || status === 'finishing' || settings?.mode !== 'cam';
  showCameraEffects();
  floating?.render();
}

function setStatus(next) {
  status = next;
  render();
  return publish();
}

/** Things the user should know about this recording. Each is said once and stays. */
const notes = new Set();
function note(message) {
  notes.add(message);
  ui.note.hidden = false;
  ui.note.textContent = [...notes].join(' ');
}

/** Written where the test can read it: is the background blur really running, and how fast? */
function showCameraEffects() {
  if (!cameraEffects) return;
  const { state, frames = 0, fps = 0, ms = 0 } = cameraEffects.status;
  Object.assign(stage.dataset, { blur: state, blurFrames: frames, blurFps: fps, blurMs: ms });
}

/** How the camera looks, on the preview and in the controls under it. */
function showCamera() {
  ui.preview.classList.toggle('mirror', camera.mirror);
  ui.background.value = camera.background;
  ui.mirror.checked = camera.mirror;
}

// ---------------------------------------------------------------- capture ---

function videoLimits() {
  return settings.quality === '1080' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
}

function deviceConstraint(id) {
  return id && id !== 'default' ? { deviceId: { exact: id } } : {};
}

async function captureTab() {
  const { width, height } = videoLimits();
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: session.targetTabId });
  } catch (error) {
    throw new Error(
      /invoked|activeTab|cannot be captured/i.test(String(error?.message))
        ? 'Chrome would not let this tab be captured. Open the tab you want, click the extension’s button there and start again. Browser pages such as chrome:// and the Web Store cannot be recorded.'
        : `Could not capture the tab: ${error?.message || error}`,
    );
  }
  const source = { chromeMediaSource: 'tab', chromeMediaSourceId: streamId };
  return navigator.mediaDevices.getUserMedia({
    audio: settings.captureAudio ? { mandatory: source } : false,
    video: { mandatory: { ...source, maxWidth: width, maxHeight: height, maxFrameRate: 30 } },
  });
}

async function captureDesktop() {
  const { width, height } = videoLimits();
  const sources = ['screen', 'window', 'tab'];
  if (settings.captureAudio) sources.push('audio');
  const picked = await new Promise((resolve) => {
    chrome.desktopCapture.chooseDesktopMedia(sources, (streamId, options) => resolve({ streamId, options }));
  });
  if (!picked.streamId) throw new UserCanceled();
  const source = { chromeMediaSource: 'desktop', chromeMediaSourceId: picked.streamId };
  return navigator.mediaDevices.getUserMedia({
    audio: settings.captureAudio && picked.options?.canRequestAudioTrack ? { mandatory: source } : false,
    video: { mandatory: { ...source, maxWidth: width, maxHeight: height, maxFrameRate: 30 } },
  });
}

async function captureCamera() {
  const { width, height } = videoLimits();
  return navigator.mediaDevices.getUserMedia({
    video: {
      ...deviceConstraint(settings.camId),
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: 30 },
    },
  });
}

/**
 * The camera as it goes into a camera-only recording. It always passes through
 * the blur's copy of the track, so the blur can be switched while recording;
 * with blur off that copy changes nothing.
 */
async function prepareCamera(track) {
  camera = await loadCamera();
  showCamera();
  try {
    cameraEffects = createBlurredTrack(track, {
      onUnavailable: () => note(BLUR_UNAVAILABLE),
      // A paused recording takes no pictures, and a tab in the background shows none.
      isNeeded: () => status !== 'paused' || !document.hidden,
    });
  } catch {
    if (camera.background !== 'off') note(BLUR_UNAVAILABLE);
    return track;
  }
  // Wait for the blur before anything is shown or recorded.
  await cameraEffects.setLevel(camera.background);
  return cameraEffects.track;
}

async function captureMicrophone() {
  if (settings.micId === 'none') return null;
  const { noiseSuppression, echoCancellation } = settings;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...deviceConstraint(settings.micId), echoCancellation, noiseSuppression },
    });
    // What the browser really applied, which can differ from what was asked.
    const applied = stream.getAudioTracks()[0].getSettings();
    stage.dataset.noiseSuppression = String(!!applied.noiseSuppression);
    stage.dataset.echoCancellation = String(!!applied.echoCancellation);
    return stream;
  } catch (error) {
    note(
      error?.name === 'NotAllowedError'
        ? 'Microphone access is not allowed, so this recording has no voice. Allow it on the extension’s setup page.'
        : 'The microphone could not be opened, so this recording has no voice.',
    );
    return null;
  }
}

/** One video track plus, when there is any sound, a single mixed audio track. */
function buildOutputStream(videoTrack) {
  const capturedAudio = displayStream?.getAudioTracks()[0] || null;
  const micAudio = micStream?.getAudioTracks()[0] || null;
  if (!capturedAudio && !micAudio) return new MediaStream([videoTrack]);

  audioContext = new AudioContext({ sampleRate: 48000 });
  const mix = audioContext.createMediaStreamDestination();
  if (capturedAudio) {
    const node = audioContext.createMediaStreamSource(new MediaStream([capturedAudio]));
    node.connect(mix);
    // Capturing a tab silences it for the user, so play it back. Never do this
    // for system audio: it is already audible and would echo.
    if (settings.source === 'tab') node.connect(audioContext.destination);
  }
  if (micAudio) audioContext.createMediaStreamSource(new MediaStream([micAudio])).connect(mix);
  audioContext.resume().catch(() => {});
  return new MediaStream([videoTrack, mix.stream.getAudioTracks()[0]]);
}

async function acquire() {
  if (settings.mode === 'cam') camStream = await captureCamera();
  else displayStream = settings.source === 'desktop' ? await captureDesktop() : await captureTab();
  const sourceTrack = (camStream || displayStream).getVideoTracks()[0];
  if (!sourceTrack) throw new Error('The browser did not provide a video track.');
  let videoTrack = sourceTrack;
  if (settings.mode === 'cam') {
    videoTrack = await prepareCamera(sourceTrack);
    ui.preview.srcObject = new MediaStream([videoTrack]);
    ui.preview.hidden = false;
  }
  videoWidth = sourceTrack.getSettings().width || 1280;
  micStream = await captureMicrophone();
  outputStream = buildOutputStream(videoTrack);
  // Fires when the user clicks the browser's "Stop sharing" or closes the captured tab.
  sourceTrack.addEventListener('ended', () => {
    log('capture source ended while', status);
    if (status === 'recording' || status === 'paused') finish();
    else if (!ending) cancel('source ended');
  });
}

function releaseMedia() {
  closeFloating();
  closeDesktop();
  for (const stream of [displayStream, micStream, camStream, outputStream]) {
    stream?.getTracks().forEach((track) => track.stop());
  }
  displayStream = micStream = camStream = outputStream = null;
  cameraEffects?.close();
  cameraEffects = null;
  audioContext?.close().catch(() => {});
  audioContext = null;
  ui.preview.srcObject = null;
}

// ------------------------------------------------------- floating window ---

function cameraFloats() {
  return settings.mode === 'screen+cam' && !singleSurface;
}

/** The camera is above other apps, in the bubble or the browser's window, so the pages leave it alone. */
function cameraElsewhere() {
  return cameraFloats() && (!!floating || desktopShown);
}

/** What the camera and controls are called in this recording's float buttons and hints. */
function floatingWhat() {
  return cameraFloats() ? 'camera' : 'controls';
}

/**
 * Called once the user has chosen what to share. Only a whole screen includes
 * what floats over other apps; for one tab or window the camera returns to
 * the pages, where a shared tab or browser window shows it. A browser that
 * does not say what was shared is treated the same, so the camera is never
 * left out of a tab recording.
 */
async function adaptToSurface() {
  const surface = displayStream?.getVideoTracks()[0]?.getSettings().displaySurface;
  stage.dataset.surface = surface || 'unknown';
  if (!floatWanted) return;
  if (surface === 'monitor') {
    if (desktop && (await showDesktop())) return;
    // No bubble after all: the browser's own window, if the person wants it and was not asked yet (this tab is
    // still in front, for the click Chrome needs), or else the pages.
    if (!floating && !pipWanted && settings.floatWindow && canFloat()) {
      pipWanted = true;
      await chooseFloating(desktopWhy);
    }
    if (!floating && settings.mode === 'screen+cam') note(cameraInTabs());
    return;
  }
  singleSurface = true;
  closeDesktop();
  if (!pipWanted) return;
  ui.float.textContent = `Float ${floatingWhat()} over other apps`;
  if (settings.mode !== 'screen+cam') return;
  floating?.dropCamera(CAMERA_AWAY);
  note(CAMERA_ON_PAGES);
}

// ------------------------------------------------ the bubble over other apps ---

/** Why the camera stays on the pages, and what else there is. */
function cameraInTabs() {
  const square = !settings.floatWindow && canFloat() ? SQUARE_WINDOW : '';
  return [CAMERA_IN_TABS, desktopWhy, square].filter(Boolean).join(' ');
}

async function labelOf(camId) {
  if (!camId || camId === 'default') return '';
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return devices.find((device) => device.deviceId === camId)?.label || '';
}

/** How the bubble looks: the camera as chosen in the popup and the page toolbar, or the controls alone. */
async function desktopSettings() {
  const [look, place] = await Promise.all([loadCamera(), loadBubble()]);
  return { withCamera: settings.mode === 'screen+cam', size: place.size, shape: look.shape, background: look.background, mirror: look.mirror, cameraLabel };
}

const desktopState = () => ({ status, elapsedBase, runningSince, countdownEndsAt });

/**
 * Asks the server on this computer to get the bubble ready while the user
 * chooses what to share, so it can show at once. Resolves with whether it can.
 */
async function prepareDesktop() {
  const check = await desktopBubbleCheck(settings);
  if (!check.available) {
    desktopWhy = check.reason;
    log('no bubble over other apps:', check.reason);
    return false;
  }
  cameraLabel = await labelOf(settings.camId);
  const look = await desktopSettings();
  if (ending) return false; // cancelled while asking: nothing is started
  desktop = openDesktopBubble(settings, { settings: look, state: desktopState() }, heardFromDesktop);
  return true;
}

/**
 * Shows the bubble once the whole screen is shared, and waits until it is up
 * (with its camera live, when it has one). Only then is the camera taken off
 * the pages, so no moment of the video is without it. Resolves with whether
 * it came up; if not in time, it is closed.
 */
async function showDesktop() {
  const answer = new Promise((resolve) => {
    desktopWaiter = resolve;
    setTimeout(() => resolve(false), DESKTOP_WAIT_MS);
  });
  desktop.update({ show: true, state: desktopState(), settings: await desktopSettings() });
  const up = await answer;
  desktopWaiter = null;
  if (!up) {
    if (desktop) desktopWhy = DESKTOP_SLOW;
    closeDesktop();
    return false;
  }
  desktopShown = true;
  await publish();
  return true;
}

function heardFromDesktop(event) {
  const withCamera = settings.mode === 'screen+cam';
  if (event.type === 'control') control(event.action);
  else if ((event.type === 'camera' && event.state === 'live') || (event.type === 'shown' && !withCamera)) desktopWaiter?.(true);
  else if (event.type === 'camera' && event.state === 'failed') {
    desktopWhy = event.message;
    desktopGone(`${event.message} Your camera is on your browser tabs instead.`);
  } else if (event.type === 'closed') {
    desktopWhy = event.reason; // said if the whole screen is shared without it
    desktopGone(event.reason && `${event.reason} Your camera is back on your browser tabs.`);
  }
}

function closeDesktop() {
  desktop?.close();
  desktop = null;
  desktopShown = false;
  desktopWaiter?.(false);
}

/**
 * The bubble is gone while recording: the camera comes back to the pages, and
 * the user is told why. If they asked for it, the browser's own window can
 * then take the camera, from this tab's button or the popup.
 */
function desktopGone(message) {
  if (!desktop) return;
  const wasShown = desktopShown;
  closeDesktop();
  if (closed || ending || !wasShown) return;
  pipWanted = settings.floatWindow && canFloat();
  if (message && settings.mode === 'screen+cam') note(pipWanted ? `${message} Float camera over other apps puts it in a square window.` : `${message} ${SQUARE_WINDOW}`);
  render();
  publish();
}

/**
 * Opens the floating window. Chrome allows it only straight after a click in
 * this tab, so this runs from a click handler and asks for the window before
 * anything else. Resolves with whether it opened.
 */
async function openFloating() {
  if (floating) return true;
  try {
    const opened = await openFloat({
      withCamera: cameraFloats(),
      camId: settings.camId,
      size: bubbleSize,
      state: () => ({ status, elapsed: elapsed() }),
      control,
      onClose: floatingClosed,
    });
    if (ending) {
      opened.close(); // the recording ended while Chrome was opening it
      return false;
    }
    floating = opened;
  } catch (error) {
    log('floating window refused:', error?.message || error);
    note(FLOAT_REFUSED);
    return false;
  }
  ui.hint.textContent = HINT;
  render();
  publish();
  return true;
}

/** The window is gone, closed by the user or from here. The recording goes on; the camera returns to the page. */
function floatingClosed() {
  floating = null;
  // While the recording ends, saying so would bring the camera back onto the pages for nothing.
  if (closed || ending) return;
  render();
  publish();
}

function closeFloating() {
  floating?.close();
  floating = null;
}

/**
 * Before the system picker: one click here lets Chrome open the floating
 * window, which then shows while the user chooses what to share.
 */
function chooseFloating(why = '') {
  const what = floatingWhat();
  const ask = what === 'camera'
    ? 'When you share your whole screen, your camera can float over other apps, so it is in the video wherever you work. Chrome needs a click here to allow it.'
    : 'The recording controls can float over other apps, so you can pause or stop from anywhere. Chrome needs a click here to allow it.';
  ui.hint.textContent = why ? `${why} ${ask}` : ask;
  ui.floatStart.textContent = `Float ${what} and continue`;
  ui.plainStart.textContent = `Keep ${what} in the browser`;
  choosing = true;
  render();
  ui.floatStart.focus();
  return new Promise((resolve) => {
    const go = (float) => {
      if (!choosing) return;
      choosing = false;
      ui.hint.textContent = HINT;
      render();
      resolve(float ? openFloating() : false);
    };
    ui.floatStart.addEventListener('click', () => go(true));
    ui.plainStart.addEventListener('click', () => go(false));
  });
}

/** Sent when the popup offers to float again: the user has been brought here to click. */
function askToFloat() {
  render();
  if (ui.floatRow.hidden) return;
  ui.hint.textContent = `Chrome needs a click here to float the ${floatingWhat()} over other apps.`;
  ui.float.focus();
}

// -------------------------------------------------------------- recording ---

function pickFormat() {
  const hasAudio = outputStream.getAudioTracks().length > 0;
  for (const codec of ['vp9', 'vp8']) {
    const mimeType = `video/webm;codecs=${codec}${hasAudio ? ',opus' : ''}`;
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, codec, hasAudio };
  }
  return { mimeType: 'video/webm', codec: 'vp8', hasAudio };
}

function videoBitrate(codec) {
  return VIDEO_BITRATES[codec].find(([maxWidth]) => videoWidth <= maxWidth)[1];
}

async function beginTake() {
  const token = ++takeToken;
  const format = pickFormat();
  const current = {
    id: crypto.randomUUID(),
    seq: 0,
    bytes: 0,
    writes: Promise.resolve(),
    writeError: null,
    uploader: null,
    title: defaultTitle(),
    ...format,
  };
  take = current;
  elapsedBase = 0;
  runningSince = null;
  await db.putRecording({
    id: current.id,
    title: current.title,
    createdAt: Date.now(),
    status: 'recording',
    mimeType: current.mimeType,
    durationMs: 0,
    size: 0,
    mode: settings.mode,
    source: settings.mode === 'cam' ? 'camera' : settings.source,
    shareUrl: null,
    uploadError: null,
  });
  if (token !== takeToken || ending) return; // restarted or cancelled meanwhile; whoever did it removes this take
  if (settings.serverUrl && settings.serverToken) {
    current.uploader = new Uploader(settings.serverUrl, settings.serverToken);
    current.uploader.begin({ title: current.title, mimeType: current.mimeType });
  }

  if (settings.countdown) {
    countdownEndsAt = Date.now() + COUNTDOWN_MS;
    await setStatus('countdown');
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, COUNTDOWN_MS + COUNTDOWN_CLEAR_MS);
      // A click on the countdown starts at once, once the countdown is off the screen.
      skipCountdown = () => {
        skipCountdown = null;
        clearTimeout(timer);
        countdownEndsAt = Date.now();
        render();
        publish();
        setTimeout(resolve, COUNTDOWN_CLEAR_MS);
      };
    });
    skipCountdown = null;
    if (token !== takeToken || ending) return; // restarted or cancelled during the countdown
  }
  countdownEndsAt = null;
  startRecorder();
}

function startRecorder() {
  const current = take;
  recorder = new MediaRecorder(outputStream, {
    mimeType: current.mimeType,
    videoBitsPerSecond: videoBitrate(current.codec),
    audioBitsPerSecond: current.hasAudio ? AUDIO_BITS_PER_SECOND : undefined,
    videoKeyFrameIntervalDuration: KEYFRAME_INTERVAL_MS,
  });
  recorder.addEventListener('dataavailable', (event) => {
    if (!event.data?.size) return;
    const seq = current.seq;
    current.seq += 1;
    current.bytes += event.data.size;
    current.writes = current.writes
      .then(() => db.putChunk(current.id, seq, event.data))
      .catch((error) => {
        current.writeError = error;
      });
    current.uploader?.enqueue(event.data);
  });
  recorder.addEventListener('error', (event) => {
    fail(`The recorder stopped unexpectedly: ${event.error?.message || 'unknown error'}`);
  });
  recorder.start(TIMESLICE_MS);
  log('recording', current.mimeType, `${recorder.videoBitsPerSecond} bps`);
  runningSince = Date.now();
  setStatus('recording');
}

function stopRecorder() {
  return new Promise((resolve) => {
    if (!recorder || recorder.state === 'inactive') return resolve();
    recorder.addEventListener('stop', resolve, { once: true });
    recorder.stop();
  });
}

function pause() {
  if (status !== 'recording') return;
  recorder.pause();
  elapsedBase += Date.now() - runningSince;
  runningSince = null;
  setStatus('paused');
}

function resume() {
  if (status !== 'paused') return;
  recorder.resume();
  runningSince = Date.now();
  setStatus('recording');
}

/**
 * Deletes the current take from this computer. Its copy on the server is
 * deleted in the background, because the server can take a while to answer.
 */
async function discardTake() {
  const current = take;
  take = null;
  if (!current) return;
  await current.writes;
  await db.deleteRecording(current.id).catch(() => {});
  if (!current.uploader) return;
  const removal = current.uploader.abort();
  removals.add(removal);
  removal.then(() => removals.delete(removal));
}

/**
 * Throws the take away and starts a new one. In between nothing is being
 * recorded, which the "countdown" status says: a take is about to start. Pause
 * and another restart do not act in between, and stop ends the recording as
 * cancel does, there being nothing to save. Cancel waits for the old take to
 * be gone, so none of them can meet a half-finished restart.
 */
async function restart() {
  if (ending || restarting || !['recording', 'paused', 'countdown'].includes(status)) return;
  takeToken += 1;
  runningSince = null;
  elapsedBase = 0;
  countdownEndsAt = null;
  restarting = (async () => {
    await setStatus('countdown');
    await stopRecorder();
    recorder = null;
    await discardTake();
  })();
  await restarting;
  restarting = null;
  if (ending) return; // cancelled in between
  try {
    await beginTake();
  } catch (error) {
    await fail(error?.message || String(error));
  }
}

async function close(message) {
  if (closed) return;
  closed = true;
  // The tab closes on this message, which would cut off a delete that is still on its way to the server.
  await Promise.all(removals);
  await send(message).catch(() => {});
}

async function cancel(reason = 'requested') {
  if (ending) return;
  log('cancel:', reason);
  ending = true;
  takeToken += 1;
  await restarting;
  await stopRecorder();
  releaseMedia();
  await discardTake();
  await close({ type: 'recorder:finished', canceled: true });
}

async function fail(message) {
  log('failed:', message);
  ending = true;
  takeToken += 1;
  await stopRecorder().catch(() => {});
  releaseMedia();
  // Keep whatever footage exists; an empty take is just noise in the library.
  if (take && take.seq === 0) await discardTake();
  status = 'error';
  render();
  ui.hint.textContent = message;
  ui.cancel.textContent = 'Close';
  ui.cancel.disabled = false;
  await close({ type: 'recorder:finished', canceled: true, error: message, keepTab: true });
}

function finish() {
  if (ending) return undefined;
  if (!take || (status !== 'recording' && status !== 'paused')) return cancel('stopped before recording began');
  ending = true;
  // Whatever goes wrong while saving, the camera and microphone must not stay
  // open behind a recording that can no longer be stopped.
  return save().catch((error) => fail(`The recording could not be saved: ${error?.message || error}`));
}

async function save() {
  const durationMs = elapsed();
  elapsedBase = durationMs;
  runningSince = null;
  await setStatus('finishing');

  await stopRecorder(); // the last chunk is delivered before 'stop' fires
  const current = take;
  await current.writes;
  releaseMedia();

  if (current.seq === 0) {
    await discardTake();
    return close({ type: 'recorder:finished', canceled: true, error: 'Nothing was recorded.' });
  }

  let size = current.bytes;
  try {
    const first = await db.getChunk(current.id, 0);
    const fixed = setWebmDuration(new Uint8Array(await first.arrayBuffer()), durationMs);
    if (fixed.patched) {
      await db.putChunk(current.id, 0, new Blob([fixed.bytes], { type: first.type }));
      size += fixed.bytes.length - first.size;
    }
  } catch {
    // The file still plays without a duration; the viewer can repair it later.
  }

  let shareUrl = null;
  let remoteId = null;
  let uploadError = null;
  if (current.uploader) {
    ui.hint.textContent = 'Finishing the upload…';
    try {
      shareUrl = await current.uploader.complete({ durationMs, title: current.title });
      remoteId = current.uploader.video.id;
    } catch (error) {
      uploadError = describeUploadError(error);
    }
  }

  await db.updateRecording(current.id, {
    status: 'ready',
    durationMs,
    size,
    shareUrl,
    remoteId,
    uploadError,
    storageError: current.writeError ? String(current.writeError.message || current.writeError) : null,
  });
  await close({ type: 'recorder:finished', id: current.id });
}

// --------------------------------------------------------------- controls ---

function control(action) {
  switch (action) {
    case 'pause':
      return pause();
    case 'resume':
      return resume();
    case 'toggle-pause':
      return status === 'paused' ? resume() : pause();
    case 'stop':
      return finish();
    case 'cancel':
      return cancel();
    case 'restart':
      return restart();
    case 'skip-countdown':
      return skipCountdown?.();
    default:
      return undefined;
  }
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'recorder:control') control(message.action);
  else if (message?.type === 'recorder:float-ask') askToFloat();
});

// How the camera looks can change while a camera-only recording runs, from
// the controls on this page or from the popup. Both save it; this applies it.
ui.background.addEventListener('change', () => saveCamera({ background: ui.background.value }));
ui.mirror.addEventListener('change', () => saveCamera({ mirror: ui.mirror.checked }));
chrome.storage.onChanged.addListener((changes, area) => {
  // The bubble over other apps follows every change of the camera's look and the bubble's size.
  if (area === 'local' && desktop && (changes.camera || changes.bubble)) desktopSettings().then((next) => desktop?.update({ settings: next }));
  if (area !== 'local' || !changes.camera || settings?.mode !== 'cam') return;
  camera = { ...DEFAULT_CAMERA, ...changes.camera.newValue };
  showCamera();
  if (cameraEffects) cameraEffects.setLevel(camera.background);
  else if (camera.background !== 'off') note(BLUR_UNAVAILABLE);
});

ui.float.addEventListener('click', () => openFloating());
ui.countdown.addEventListener('click', () => control('skip-countdown'));
ui.pause.addEventListener('click', () => control('toggle-pause'));
ui.stop.addEventListener('click', () => control('stop'));
// Restarting deletes the take so far, so the button asks for a second click.
let restartArmed = 0;
function disarmRestart() {
  clearTimeout(restartArmed);
  restartArmed = 0;
  ui.restart.textContent = 'Restart';
}
ui.restart.addEventListener('click', () => {
  if (!restartArmed) {
    ui.restart.textContent = 'Click again to start over';
    restartArmed = setTimeout(disarmRestart, 4000);
    return;
  }
  disarmRestart();
  control('restart');
});
ui.cancel.addEventListener('click', () => {
  if (status === 'error' || status === 'idle') window.close();
  else control('cancel');
});

setInterval(render, 250);

async function main() {
  const hello = await send({ type: 'recorder:hello' }).catch(() => null);
  session = hello?.session || null;
  if (!session) {
    status = 'idle';
    render();
    ui.hint.textContent = 'Start a recording from the extension’s button in the toolbar.';
    ui.cancel.textContent = 'Close';
    return;
  }
  settings = { ...DEFAULT_SETTINGS, ...session.settings };
  stage.dataset.mode = settings.mode;
  floatWanted = settings.mode !== 'cam' && settings.source === 'desktop' && settings.floatOverApps;
  bubbleSize = (await loadBubble()).size;
  ui.float.textContent = `Float ${floatingWhat()} over other apps`;
  render();
  // The round bubble from the server on this computer, or else, if the user
  // asked for it, the browser's own floating window, which needs a click first.
  if (floatWanted && !(await prepareDesktop()) && !ending) {
    pipWanted = settings.floatWindow;
    if (pipWanted && !canFloat()) note(FLOAT_UNSUPPORTED);
    else if (pipWanted) await chooseFloating();
  }
  if (ending) return; // cancelled while choosing
  try {
    await acquire();
    await adaptToSurface();
    await beginTake();
  } catch (error) {
    if (error instanceof UserCanceled) return cancel('picker dismissed');
    const denied = error?.name === 'NotAllowedError';
    return fail(
      denied && settings.mode === 'cam'
        ? 'Camera access is not allowed. Allow the camera on the extension’s setup page and try again.'
        : error?.message || String(error),
    );
  }
}

main();
