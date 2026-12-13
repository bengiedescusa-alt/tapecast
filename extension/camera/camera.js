// Runs inside the camera bubble iframe. The frame has the extension's origin,
// so it uses the camera permission granted on the setup page.

import { DEFAULT_CAMERA, loadCamera, send } from '../lib/common.js';
import { loadBackgroundBlur, sizeOf } from '../lib/background-blur.js';

const video = document.getElementById('video');
const canvas = document.getElementById('blurred');
const message = document.getElementById('message');
const notice = document.getElementById('notice');
const NOTICE_MS = 6000;

let options = DEFAULT_CAMERA;
let model = null; // the model, once asked for
let blur = null; // the model, once loaded
let state = 'off'; // 'off' | 'loading' | 'on' | 'failed'

/** Written where the test can read it: is the blur really running, and how fast? */
function report() {
  const { dataset } = document.documentElement;
  dataset.blur = state;
  if (!blur) return;
  dataset.blurFrames = blur.status.frames;
  dataset.blurFps = blur.status.fps;
  dataset.blurMs = blur.status.ms;
}

function setState(next) {
  state = next;
  document.body.classList.toggle('veiled', next === 'loading' || next === 'on');
  if (next !== 'on') canvas.hidden = true;
  report();
}

/** The plain camera is better than no camera; say that the blur is missing. */
function giveUp() {
  setState('failed');
  notice.hidden = false;
  setTimeout(() => {
    notice.hidden = true;
  }, NOTICE_MS);
}

/** The canvas only needs as many pixels as the bubble shows. */
function fitCanvas() {
  const [width, height] = sizeOf(video);
  const shown = Math.max(window.innerWidth, window.innerHeight) * window.devicePixelRatio;
  const scale = Math.min(1, shown / Math.min(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

// Called for each camera picture the browser is about to show. It is not called
// while the page is not being drawn, so a hidden bubble costs nothing.
function onFrame() {
  if (state !== 'on') return;
  try {
    fitCanvas();
    blur.draw(canvas, video, options.background);
  } catch {
    giveUp();
    return;
  }
  canvas.hidden = false;
  if (blur.status.frames % 15 === 1) report();
  video.requestVideoFrameCallback(onFrame);
}

async function startBlur() {
  setState('loading');
  model ||= loadBackgroundBlur();
  try {
    blur = await model;
  } catch {
    giveUp();
    return;
  }
  if (state !== 'loading') return; // switched off, or already started, while the model was loading
  setState('on');
  video.requestVideoFrameCallback(onFrame);
}

function apply() {
  document.body.classList.toggle('mirror', options.mirror);
  if (options.background === 'off') setState('off');
  else if (state === 'off') startBlur();
}

async function openCamera() {
  const camId = new URLSearchParams(location.search).get('cam');
  const constraints = {
    video: {
      width: { ideal: 640 },
      height: { ideal: 640 },
      aspectRatio: { ideal: 1 },
      ...(camId && camId !== 'default' ? { deviceId: { exact: camId } } : {}),
    },
  };
  try {
    video.srcObject = await navigator.mediaDevices.getUserMedia(constraints);
    return true;
  } catch (error) {
    video.hidden = true;
    message.hidden = false;
    message.textContent =
      error && error.name === 'NotAllowedError'
        ? 'Camera is blocked here. Allow it on the extension’s setup page, or this site forbids cameras.'
        : 'Camera unavailable';
    return false;
  }
}

// Any web page can embed this frame, so it only turns the camera on while a
// recording that uses the camera bubble is actually running.
const reply = await send({ type: 'get-state' }).catch(() => null);
const session = reply && reply.session;
const live = session && session.mode === 'screen+cam' && ['countdown', 'recording', 'paused'].includes(session.status);
if (live) {
  options = await loadCamera();
  // Hide the camera before it opens when it is going to be blurred.
  document.body.classList.toggle('veiled', options.background !== 'off');
  if (await openCamera()) {
    apply();
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.camera) return;
      options = { ...DEFAULT_CAMERA, ...changes.camera.newValue };
      apply();
    });
  }
}
