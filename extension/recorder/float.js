// The floating window: the camera bubble, when the recording has one, and
// small recording controls in a Document Picture-in-Picture window. Chrome
// keeps that window above every other application, so a window or screen
// recording shows the camera wherever the user goes. The camera picture,
// with its background blur and mirror, is the bubble's own frame
// (camera/camera.html), so it looks exactly like the bubble on a page.
//
// The window belongs to the recorder tab that opened it: Chrome opens one only
// right after a click in that tab, and closes it when that tab closes.

import { DEFAULT_CAMERA, formatClock, loadCamera } from '../lib/common.js';

// The bubble's sizes on a page (content/overlay.js), in pixels.
const BUBBLE_SIDES = { s: 132, m: 196, l: 300 };
const WIDTH = 300; // room for the controls and for either question
const BAR_HEIGHT = 52;
const GAP = 10;
// A take shorter than this is deleted without asking; the page toolbar does the same.
const CANCEL_ASKS_AFTER_MS = 3000;
const CAMERA_STATUSES = new Set(['countdown', 'recording', 'paused']);
const SVG_NS = 'http://www.w3.org/2000/svg';
// The same drawings as the page toolbar's buttons in content/overlay.js.
const ICONS = {
  stop: 'M7 7h10v10H7z',
  pause: 'M8 6h3v12H8zM13 6h3v12h-3z',
  play: 'M8 5.5v13l11-6.5z',
  restart: 'M12 5a7 7 0 1 1-6.6 4.7l1.9.7A5 5 0 1 0 12 7v3L7.5 6 12 2z',
  trash: 'M9 3h6l1 2h4v2H4V5h4zM6 9h12l-1 12H7zM10 11v8h1.6v-8zm2.4 0v8H14v-8z',
};
// What each question asks, and what its two answers say. Each answer says
// what it does, so the question fits beside the timer's place in a small window.
const QUESTIONS = {
  restart: { label: 'Start over? This take will be deleted.', yes: 'Delete and start over' },
  cancel: { label: 'Delete this recording?', yes: 'Delete recording' },
};

/** The window's size for a camera bubble of the given size, or for the controls alone. */
function windowSize(withCamera, size) {
  if (!withCamera) return { width: WIDTH, height: BAR_HEIGHT };
  const side = BUBBLE_SIDES[size] || BUBBLE_SIDES.m;
  return { width: Math.max(WIDTH, side + GAP * 2), height: side + GAP + BAR_HEIGHT };
}

/**
 * Opens the floating window. Must be called straight from a click in the
 * recorder tab; rejects when Chrome refuses. `state()` says where the
 * recording is ({ status, elapsed }), `control(action)` acts on it, and
 * `onClose` hears that the window is gone, whoever closed it.
 */
export async function openFloat({ withCamera, camId, size, state, control, onClose }) {
  const win = await documentPictureInPicture.requestWindow({
    ...windowSize(withCamera, size),
    // Going back to the opener would mean the recorder tab, which has nothing to offer.
    disallowReturnToOpener: true,
  });
  return createFloat(win, { withCamera, camId, state, control, onClose });
}

function createFloat(win, { withCamera, camId, state, control, onClose }) {
  const doc = win.document;

  function el(tag, props = {}, children = []) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function icon(name) {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function iconButton(name, label) {
    return el('button', { type: 'button', 'aria-label': label, title: label }, [icon(name)]);
  }

  doc.title = 'Recording';
  doc.head.append(el('link', { rel: 'stylesheet', href: chrome.runtime.getURL('recorder/float.css') }));

  const waiting = el('p', { text: 'Your camera shows here when the recording starts.' });
  const bubble = el('div', { class: 'bubble' }, [waiting]);
  const camera = el('div', { class: 'camera' }, [bubble]);
  camera.hidden = !withCamera;

  const timer = el('span', { class: 'timer', text: '0:00' });
  const stopButton = el('button', { type: 'button', class: 'stop', 'aria-label': 'Stop and save recording', title: 'Stop and save' }, [icon('stop'), timer]);
  const pauseButton = iconButton('pause', 'Pause recording');
  const restartButton = iconButton('restart', 'Restart recording');
  const cancelButton = iconButton('trash', 'Cancel and delete recording');
  const controls = el('div', { class: 'controls' }, [stopButton, el('span', { class: 'sep' }), pauseButton, restartButton, cancelButton]);

  const yes = el('button', { type: 'button', class: 'strong' });
  const no = el('button', { type: 'button', text: 'Keep recording' });
  const ask = el('div', { class: 'ask', role: 'group' }, [yes, no]);
  ask.hidden = true;

  const bar = el('div', { class: 'bar', role: 'toolbar', 'aria-label': 'Recording controls' }, [controls, ask]);
  const main = el('main', { class: 'float' }, [camera, bar]);
  doc.body.append(main);

  let showsCamera = withCamera;
  let question = null; // 'restart', 'cancel' or none
  let pauseIcon = 'pause';
  let cameraFrame = null;
  let closed = false;

  /** Asks before something that deletes the take; the keyboard goes to the safe answer. */
  function setQuestion(next) {
    const opener = { restart: restartButton, cancel: cancelButton }[question];
    const returning = !next && ask.contains(doc.activeElement) ? opener : null;
    question = next;
    controls.hidden = !!next;
    ask.hidden = !next;
    if (next) {
      ask.setAttribute('aria-label', QUESTIONS[next].label);
      yes.title = QUESTIONS[next].label;
      yes.textContent = QUESTIONS[next].yes;
      no.focus();
    } else if (returning) {
      returning.focus();
    }
  }

  function setPauseIcon(wanted) {
    if (wanted === pauseIcon) return;
    pauseIcon = wanted;
    const label = wanted === 'play' ? 'Resume recording' : 'Pause recording';
    pauseButton.replaceChildren(icon(wanted));
    pauseButton.setAttribute('aria-label', label);
    pauseButton.title = label;
  }

  /** The camera frame turns its camera on only while a recording runs, so it is added then. */
  function showCamera(status) {
    if (!showsCamera || cameraFrame || !CAMERA_STATUSES.has(status)) return;
    cameraFrame = el('iframe', {
      allow: 'camera',
      title: 'Camera',
      src: chrome.runtime.getURL(`camera/camera.html?cam=${encodeURIComponent(camId || 'default')}`),
    });
    bubble.replaceChildren(cameraFrame);
  }

  function render() {
    if (closed) return;
    const { status, elapsed } = state();
    const live = status === 'recording' || status === 'paused';
    main.dataset.status = status;
    timer.textContent = status === 'finishing' ? 'Saving…' : formatClock(elapsed);
    stopButton.disabled = !live;
    pauseButton.disabled = !live;
    restartButton.disabled = !(live || status === 'countdown');
    cancelButton.disabled = status === 'finishing';
    setPauseIcon(status === 'paused' ? 'play' : 'pause');
    // A question belongs to a take in progress.
    if (question && !(live || status === 'countdown')) setQuestion(null);
    showCamera(status);
  }

  function applyShape(look) {
    main.classList.toggle('rounded', look.shape === 'rounded');
  }

  function onStorage(changes, area) {
    if (area === 'local' && changes.camera) applyShape({ ...DEFAULT_CAMERA, ...changes.camera.newValue });
  }

  stopButton.addEventListener('click', () => control('stop'));
  pauseButton.addEventListener('click', () => control('toggle-pause'));
  restartButton.addEventListener('click', () => setQuestion('restart'));
  cancelButton.addEventListener('click', () => {
    if (state().elapsed < CANCEL_ASKS_AFTER_MS) control('cancel');
    else setQuestion('cancel');
  });
  yes.addEventListener('click', () => {
    const action = question;
    setQuestion(null);
    control(action);
  });
  no.addEventListener('click', () => setQuestion(null));
  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && question) setQuestion(null);
  });

  loadCamera().then(applyShape, () => {});
  chrome.storage.onChanged.addListener(onStorage);
  // The window's own clock: it is on screen, so it is not slowed down like the recorder tab behind it.
  const tick = win.setInterval(render, 250);
  render();

  // Fired when the user closes the window, and when it is closed from here.
  win.addEventListener('pagehide', () => {
    closed = true;
    win.clearInterval(tick);
    chrome.storage.onChanged.removeListener(onStorage);
    onClose();
  }, { once: true });

  return {
    render,
    /** Takes the camera out of the window, which turns it off here, and says where it went instead. */
    dropCamera(reason) {
      showsCamera = false;
      cameraFrame = null;
      camera.replaceChildren(el('p', { class: 'away', text: reason }));
    },
    /** Closes the window; its camera frame goes with it, which turns the camera off. */
    close() {
      if (!closed) win.close();
    },
  };
}
