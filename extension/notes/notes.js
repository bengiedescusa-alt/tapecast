// Speaker notes: a small window beside the recording. It is a window of its own
// so a tab recording never shows it. The text and the reading settings are kept
// in the extension's storage on this computer.

import { isActive, send } from '../lib/common.js';

const DEFAULTS = { text: '', fontSize: 18, speed: 3 };
const SIZES = { min: 12, max: 40, step: 2 };
const PIXELS_PER_SECOND = 5; // per speed step; speed 3 is about a line every two seconds
const SAVE_DELAY_MS = 300;

const $ = (id) => document.getElementById(id);
const text = $('text');

let notes = { ...DEFAULTS, ...((await chrome.storage.local.get('notes')).notes || {}) };
let saveTimer = 0;
let scrolling = false;
let lastFrame = 0;
let carry = 0; // scrollTop only moves in whole pixels at some zoom levels

function save() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  chrome.storage.local.set({ notes }).then(
    () => ($('saved').textContent = 'Saved on this computer'),
    () => ($('saved').textContent = 'Could not save'),
  );
}

function saveSoon() {
  $('saved').textContent = '';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, SAVE_DELAY_MS);
}

function renderSize() {
  text.style.fontSize = `${notes.fontSize}px`;
  $('size').textContent = `${notes.fontSize} px`;
  $('smaller').disabled = notes.fontSize <= SIZES.min;
  $('larger').disabled = notes.fontSize >= SIZES.max;
}

function resize(direction) {
  notes.fontSize = Math.min(SIZES.max, Math.max(SIZES.min, notes.fontSize + direction * SIZES.step));
  renderSize();
  saveSoon();
}

function atEnd() {
  return text.scrollTop + text.clientHeight >= text.scrollHeight - 1;
}

function setScrolling(on) {
  scrolling = on;
  $('scroll').setAttribute('aria-pressed', String(on));
  $('scroll').textContent = on ? 'Stop scrolling' : 'Auto-scroll';
  if (!on) return;
  // Started at the end of the text, there is nothing to scroll through: read from the top.
  if (atEnd()) text.scrollTop = 0;
  lastFrame = performance.now();
  carry = 0;
  requestAnimationFrame(scrollStep);
}

function scrollStep(now) {
  if (!scrolling) return;
  carry += ((now - lastFrame) / 1000) * notes.speed * PIXELS_PER_SECOND;
  lastFrame = now;
  const whole = Math.floor(carry);
  carry -= whole;
  text.scrollTop += whole;
  if (atEnd()) return setScrolling(false);
  requestAnimationFrame(scrollStep);
}

/** Says plainly whether this window can end up in the video. */
function renderWhere(session) {
  const where = $('where');
  const recording = isActive(session);
  const sharesScreen = recording && session.mode !== 'cam' && session.source === 'desktop';
  where.classList.toggle('warn', sharesScreen);
  if (sharesScreen) {
    where.textContent = 'You are recording a window or your whole screen. This window will be in the video if it is on what you share.';
  } else if (recording) {
    where.textContent = 'This window is not in the video.';
  } else {
    where.textContent = 'A tab or camera recording does not show this window. A window or screen recording does if it is on what you share.';
  }
}

text.addEventListener('input', () => {
  notes.text = text.value;
  saveSoon();
});
$('smaller').addEventListener('click', () => resize(-1));
$('larger').addEventListener('click', () => resize(1));
$('scroll').addEventListener('click', () => setScrolling(!scrolling));
$('speed').addEventListener('input', () => {
  notes.speed = Number($('speed').value);
  saveSoon();
});
// Closing the window right after typing must not lose the last words.
window.addEventListener('pagehide', () => saveTimer && save());

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'state') renderWhere(message.session);
});

text.value = notes.text;
$('speed').value = String(notes.speed);
renderSize();
renderWhere((await send({ type: 'get-state' }).catch(() => null))?.session || null);
