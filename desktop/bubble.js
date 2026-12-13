// The bubble's page: the camera, round or with rounded corners, mirrored and
// blurred as chosen in the extension, and the recording controls under it.
// The controls fade in while the pointer is near the bubble, when paused, and
// for a moment when the recording begins. Everything else in the window is
// transparent, and clicks there go to the app underneath.

import { loadBackgroundBlur, sizeOf } from '../extension/lib/background-blur.js';

const host = window.bubbleHost;
const $ = (id) => document.getElementById(id);
const app = $('app');
const bubble = $('bubble');
const frame = $('frame');
const video = $('video');
const canvas = $('blurred');
const message = $('message');
const countdown = $('countdown');
const count = $('count');
const pill = $('pill');
const controls = $('controls');
const grip = $('grip');
const stopButton = $('stop');
const timer = $('timer');
const skip = $('skip');
const pauseButton = $('pause');
const pauseIcon = $('pause-icon');
const restartButton = $('restart');
const cancelButton = $('cancel');
const ask = $('ask');
const askText = $('ask-text');
const yes = $('yes');
const no = $('no');

// A take shorter than this is deleted without asking, as on the page toolbar.
const CANCEL_ASKS_AFTER_MS = 3000;
const HIDE_AFTER_MS = 700; // the controls stay this long after the pointer leaves
const INTRO_MS = 3000; // and show by themselves this long when the recording begins
const RING = 6; // the ring around the bubble belongs to it
const SHADOW = 10; // on Linux the window is cut to its shape; this much of the shadow is kept
const STRIPS = 14; // a round shape is made of this many strips
const PAUSE = 'M8 6h3v12H8zM13 6h3v12h-3z';
const PLAY = 'M8 5.5v13l11-6.5z';
const QUESTIONS = {
  restart: { text: 'Start over?', yes: 'Start over' },
  cancel: { text: 'Delete this recording?', yes: 'Delete' },
};
const linux = host.platform === 'linux';

let settings = { withCamera: true, size: 'm', shape: 'circle', background: 'off', mirror: true, cameraLabel: '' };
let state = { status: 'preparing', elapsedBase: 0, runningSince: null, countdownEndsAt: null };
let box = null; // the window's layout, from the app
let shown = false;
let hovering = false;
let hideTimer = 0;
let introUntil = 0;
let began = false;
let question = null;
let dragging = null;
let overControls = null; // what the app was last told about the pointer
let lastShape = '';
let shrinkTimer = 0;

// ----------------------------------------------------------------- camera ---

let cameraOpened = false;
let blurModel = null;
let blur = null;
let blurState = 'off'; // 'off' | 'loading' | 'on' | 'failed'

function setBlurState(next) {
  blurState = next;
  frame.classList.toggle('veiled', next === 'loading' || next === 'on');
  if (next !== 'on') canvas.hidden = true;
}

/** The canvas needs only as many pixels as the bubble shows. */
function fitCanvas() {
  const [width, height] = sizeOf(video);
  const shownSide = (box?.side || 196) * window.devicePixelRatio;
  const scale = Math.min(1, shownSide / Math.min(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

function onFrame() {
  if (blurState !== 'on') return;
  try {
    fitCanvas();
    blur.draw(canvas, video, settings.background);
  } catch {
    setBlurState('failed'); // the plain camera is better than none
    return;
  }
  canvas.hidden = false;
  video.requestVideoFrameCallback(onFrame);
}

async function startBlur() {
  setBlurState('loading');
  blurModel ||= loadBackgroundBlur();
  try {
    blur = await blurModel;
  } catch {
    setBlurState('failed');
    return;
  }
  if (blurState !== 'loading') return; // switched off meanwhile
  setBlurState('on');
  video.requestVideoFrameCallback(onFrame);
}

function applyLook() {
  bubble.classList.toggle('mirror', settings.mirror);
  bubble.classList.toggle('rounded', settings.shape === 'rounded');
  if (!video.srcObject) return;
  if (settings.background === 'off') setBlurState('off');
  else if (blurState === 'off') startBlur();
}

/** The camera the person chose in the browser, found by its name; the default one otherwise. */
async function openCamera() {
  if (cameraOpened || !settings.withCamera) return;
  cameraOpened = true;
  const wanted = { width: { ideal: 640 }, height: { ideal: 640 }, aspectRatio: { ideal: 1 } };
  try {
    if (settings.cameraLabel) {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const chosen = devices.find((device) => device.kind === 'videoinput' && device.label === settings.cameraLabel);
      if (chosen) wanted.deviceId = { exact: chosen.deviceId };
    }
    if (settings.background !== 'off') frame.classList.add('veiled');
    video.srcObject = await navigator.mediaDevices.getUserMedia({ video: wanted, audio: false });
    applyLook();
    video.requestVideoFrameCallback(() => host.send({ type: 'camera', state: 'live' }));
  } catch (error) {
    video.hidden = true;
    message.hidden = false;
    message.textContent = error?.name === 'NotAllowedError'
      ? 'The camera is blocked for desktop apps. Allow it in your system’s privacy settings.'
      : 'The camera is not available.';
    host.send({ type: 'camera', state: 'failed', message: message.textContent });
  }
}

// ------------------------------------------------------------------ shape ---

const elapsed = () => state.elapsedBase + (state.runningSince ? Date.now() - state.runningSince : 0);

function clock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function place() {
  if (!box) return;
  const { side, pad, gap } = box;
  bubble.hidden = !settings.withCamera;
  Object.assign(bubble.style, { left: `${(box.width - side) / 2}px`, top: `${pad}px`, width: `${side}px`, height: `${side}px` });
  pill.style.top = `${pad + (side ? side + gap : 0)}px`;
  pill.style.left = `${Math.round((box.width - pill.offsetWidth) / 2)}px`;
  grip.hidden = settings.withCamera; // without a bubble, the controls are held here to move them
}

/** Where the bubble and, while open, its controls are: what clicks belong to. */
function regions(open) {
  const list = [];
  if (settings.withCamera && box) {
    const size = box.side + RING * 2;
    const x = (box.width - box.side) / 2 - RING;
    list.push({ round: settings.shape !== 'rounded', x, y: box.pad - RING, width: size, height: size });
  }
  if (open) {
    const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = pill;
    list.push({ x, y, width, height });
    // The gap between the bubble and the controls, so moving from one to the other does not hide them.
    if (settings.withCamera) list.push({ x, y: box.pad + box.side, width, height: y - box.pad - box.side });
  }
  return list;
}

function inside(x, y, open) {
  return regions(open).some((r) => {
    if (r.round) return Math.hypot(x - (r.x + r.width / 2), y - (r.y + r.height / 2)) <= r.width / 2;
    return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
  });
}

/** Linux: the window takes the shape of what is shown, as rectangles; a circle is made of strips. */
function shapeRects(open) {
  return regions(open).flatMap((r) => {
    if (!r.round) return [r];
    const radius = r.width / 2 + SHADOW;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const strip = (radius * 2) / STRIPS;
    return Array.from({ length: STRIPS }, (_, i) => {
      const top = cy - radius + i * strip;
      const nearest = Math.min(Math.abs(top - cy), Math.abs(top + strip - cy), top < cy && top + strip > cy ? 0 : Infinity);
      const half = Math.sqrt(Math.max(0, radius ** 2 - nearest ** 2));
      return { x: Math.floor(cx - half), y: Math.floor(top), width: Math.ceil(half * 2), height: Math.ceil(strip) + 1 };
    });
  });
}

function sendShape(open) {
  if (!linux || !box) return;
  const rects = shapeRects(open);
  const key = JSON.stringify(rects);
  if (key === lastShape || !rects.length) return;
  lastShape = key;
  host.send({ type: 'shape', rects });
}

// --------------------------------------------------------------- controls ---

function pillWanted() {
  return !settings.withCamera || hovering || !!question || !!dragging || state.status === 'paused' || Date.now() < introUntil;
}

function showPill() {
  const open = pillWanted();
  if (open === pill.classList.contains('open')) return;
  pill.classList.toggle('open', open);
  clearTimeout(shrinkTimer);
  // Growing at once lets the pointer reach the controls; shrinking waits for them to fade out.
  if (open) sendShape(true);
  else shrinkTimer = setTimeout(() => sendShape(false), 220);
}

function setPauseIcon(paused) {
  const label = paused ? 'Resume recording' : 'Pause recording';
  if (pauseButton.getAttribute('aria-label') === label) return;
  pauseIcon.setAttribute('d', paused ? PLAY : PAUSE);
  pauseButton.setAttribute('aria-label', label);
  pauseButton.title = paused ? 'Resume' : 'Pause';
}

function render() {
  const { status } = state;
  const live = status === 'recording' || status === 'paused';
  app.dataset.status = status;
  timer.textContent = status === 'finishing' ? 'Saving…' : clock(elapsed());
  stopButton.disabled = !live;
  pauseButton.disabled = !live;
  restartButton.disabled = !(live || status === 'countdown');
  cancelButton.disabled = status === 'finishing';
  setPauseIcon(status === 'paused');
  const remaining = status === 'countdown' && state.countdownEndsAt ? state.countdownEndsAt - Date.now() : 0;
  countdown.hidden = !(remaining > 0 && settings.withCamera);
  count.textContent = String(Math.max(1, Math.ceil(remaining / 1000)));
  // Without a bubble to click, the controls offer to skip the countdown.
  skip.hidden = !(remaining > 0 && !settings.withCamera);
  stopButton.hidden = !skip.hidden;
  if (question && !(live || status === 'countdown')) setQuestion(null);
  if (!began && status === 'recording') {
    began = true;
    introUntil = Date.now() + INTRO_MS;
  }
  showPill();
}

function setQuestion(next) {
  question = next;
  controls.hidden = !!next;
  ask.hidden = !next;
  if (next) {
    askText.textContent = QUESTIONS[next].text;
    yes.textContent = QUESTIONS[next].yes;
  }
  place();
  render();
}

const control = (action) => host.send({ type: 'control', action });

stopButton.addEventListener('click', () => control('stop'));
pauseButton.addEventListener('click', () => control('toggle-pause'));
restartButton.addEventListener('click', () => setQuestion('restart'));
cancelButton.addEventListener('click', () => {
  if (elapsed() < CANCEL_ASKS_AFTER_MS) control('cancel');
  else setQuestion('cancel');
});
yes.addEventListener('click', () => {
  const action = question;
  setQuestion(null);
  control(action);
});
no.addEventListener('click', () => setQuestion(null));
for (const button of [countdown, skip]) button.addEventListener('click', () => control('skip-countdown'));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && question) setQuestion(null);
});

// ------------------------------------------------------- pointer and drag ---

function setHover(value) {
  if (!linux && value !== overControls) {
    overControls = value;
    host.send({ type: 'hit', value }); // clicks elsewhere go through to the app underneath
  }
  if (value) {
    clearTimeout(hideTimer);
    hideTimer = 0;
    if (!hovering) {
      hovering = true;
      render();
    }
  } else if (hovering && !hideTimer) {
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      hovering = false;
      render();
    }, HIDE_AFTER_MS);
  }
}

let moveFrame = 0;
let movedTo = null;
function startDrag(event, handle) {
  if (event.button !== 0 || event.target.closest('button')) return;
  dragging = { dx: event.screenX - window.screenX, dy: event.screenY - window.screenY, handle };
  handle.setPointerCapture(event.pointerId);
  bubble.classList.add('dragging');
}

function drag(event) {
  movedTo = { x: event.screenX - dragging.dx, y: event.screenY - dragging.dy };
  moveFrame ||= requestAnimationFrame(() => {
    moveFrame = 0;
    if (movedTo) host.send({ type: 'move', ...movedTo });
  });
}

function endDrag() {
  if (!dragging) return;
  dragging = null;
  bubble.classList.remove('dragging');
  host.send({ type: 'moved' }); // remembered for next time
  render();
}

bubble.addEventListener('pointerdown', (event) => startDrag(event, bubble));
grip.addEventListener('pointerdown', (event) => startDrag(event, grip));
for (const handle of [bubble, grip]) {
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
}
document.addEventListener('pointermove', (event) => {
  if (dragging) drag(event);
  else setHover(inside(event.clientX, event.clientY, pill.classList.contains('open')));
});
document.documentElement.addEventListener('pointerleave', () => !dragging && setHover(false));

// ----------------------------------------------------------- from the app ---

host.listen((news) => {
  if (news?.type !== 'update') return;
  settings = news.settings;
  state = news.state;
  box = news.layout;
  place();
  applyLook();
  render();
  sendShape(pill.classList.contains('open'));
  if (news.show && !shown) {
    shown = true;
    requestAnimationFrame(() => app.classList.add('shown'));
    openCamera();
  }
});

setInterval(render, 250);

/** For the test: what the page shows. */
window.describeBubble = () => {
  const rect = (node) => {
    const r = node.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  };
  return {
    status: state.status,
    shown,
    pillOpen: pill.classList.contains('open'),
    timer: timer.textContent,
    question: ask.hidden ? null : askText.textContent,
    countdown: countdown.hidden ? null : count.textContent,
    skip: !skip.hidden,
    paused: pauseButton.getAttribute('aria-label') === 'Resume recording',
    camera: {
      live: !!video.srcObject?.active,
      label: video.srcObject?.getVideoTracks()[0]?.label || '',
      blur: blurState,
      mirrored: bubble.classList.contains('mirror'),
      rounded: bubble.classList.contains('rounded'),
      message: message.hidden ? '' : message.textContent,
    },
    bubble: bubble.hidden ? null : rect(bubble),
    pill: rect(pill),
    pause: rect(pauseButton),
  };
};
