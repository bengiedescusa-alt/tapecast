// The recorder's side of the camera bubble over other apps. When the whole
// screen is shared, the server on this computer shows the camera in a round
// window above every app (desktop/ in the project). The recorder asks it to
// open that window when the recording starts, keeps it told what the
// recording is doing, and hears its buttons through a request that stays open
// for the whole recording. Closing the request, or this tab, closes the bubble.

import { isLocalServer } from '../lib/common.js';

const CHECK_MS = 3000;

const headers = (token, json) => ({ Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) });
const baseOf = (serverUrl) => String(serverUrl).replace(/\/+$/, '');

/** Whether the bubble can be used for this recording: { available, reason }. Only a server on this computer can show it. */
export async function desktopBubbleCheck({ serverUrl, serverToken }) {
  if (!serverUrl || !serverToken) return { available: false, reason: 'The round bubble needs a connection to your video server on this computer.' };
  if (!isLocalServer(serverUrl)) return { available: false, reason: 'The round bubble needs your video server on this computer, and yours is on another one.' };
  try {
    const response = await fetch(`${baseOf(serverUrl)}/api/bubble`, { headers: headers(serverToken), signal: AbortSignal.timeout(CHECK_MS) });
    const answer = await response.json().catch(() => null);
    if (response.ok && answer) return { available: !!answer.available, reason: answer.reason || '' };
    return { available: false, reason: answer?.error || `Your server answered ${response.status}.` };
  } catch {
    return { available: false, reason: 'Your server on this computer did not answer.' };
  }
}

/**
 * Opens the bubble (still hidden) and returns its handle. `onEvent` hears
 * { type: 'camera', state, message }, { type: 'control', action } and, once,
 * { type: 'closed', reason } when it is gone for any reason.
 */
export function openDesktopBubble({ serverUrl, serverToken }, { settings, state }, onEvent) {
  const base = baseOf(serverUrl);
  const stop = new AbortController();
  let id = null;
  let closed = false;
  let named = null;
  const opened = new Promise((resolve) => {
    named = resolve;
  });
  let sending = Promise.resolve();

  function finish(reason) {
    named(); // updates that wait for the bubble's id give up
    if (closed) return;
    closed = true;
    onEvent({ type: 'closed', reason });
  }

  async function listen() {
    const response = await fetch(`${base}/api/bubble`, {
      method: 'POST',
      headers: headers(serverToken, true),
      body: JSON.stringify({ settings, state }),
      signal: stop.signal,
    });
    if (!response.ok) {
      const answer = await response.json().catch(() => null);
      throw new Error(answer?.error || `Your server answered ${response.status}.`);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
      let end;
      while ((end = text.indexOf('\n')) >= 0) {
        const event = JSON.parse(text.slice(0, end));
        text = text.slice(end + 1);
        if (event.type === 'open') {
          id = event.id;
          named();
        } else if (event.type === 'closed') return finish(event.reason || 'The camera bubble was closed.');
        else if (event.type !== 'ping') onEvent(event);
      }
    }
    return finish('The camera bubble was closed.');
  }
  listen().catch((error) => finish(stop.signal.aborted ? '' : error.message || 'Your server did not answer.'));

  return {
    /** Tells the bubble what changed: { show, state, settings }. They arrive in the order they were sent. */
    update(patch) {
      sending = sending.then(async () => {
        await opened;
        if (closed || !id) return;
        await fetch(`${base}/api/bubble/${id}`, { method: 'POST', headers: headers(serverToken, true), body: JSON.stringify(patch) }).catch(() => {});
      });
      return sending;
    },
    close() {
      closed = true;
      named();
      stop.abort();
    },
  };
}
