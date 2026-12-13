// Finding the video server on this computer, and connecting to it without
// typing: the extension opens the server's /connect page, the person presses
// "Connect this extension" there, and that page hands this extension a
// one-time code (background/service-worker.js finishes the job).

import { isLocalServer, loadSettings } from './common.js';

const USUAL_PORT = 8787;
const LOOK_MS = 1500;
const PAIRING_MS = 10 * 60 * 1000;

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

async function answers(server) {
  try {
    const response = await fetch(`${server}/api/health`, { signal: AbortSignal.timeout(LOOK_MS) });
    return response.ok && (await response.json())?.name === 'tapecast';
  } catch {
    return false;
  }
}

/** The address of a server that answers on this computer: the one already set, or one at the usual address. Null when none does. */
export async function findLocalServer() {
  const { serverUrl } = await loadSettings();
  const known = isLocalServer(serverUrl) ? originOf(serverUrl) : null;
  const candidates = [...new Set([known, `http://localhost:${USUAL_PORT}`, `http://127.0.0.1:${USUAL_PORT}`].filter(Boolean))];
  const found = await Promise.all(candidates.map(answers));
  return candidates.find((_, index) => found[index]) || null;
}

/**
 * Opens the server's page that connects this extension. Only that server, and
 * only within ten minutes, can finish it: the page must hand back the same
 * random state, from that very address.
 */
export async function connectTo(server) {
  const state = crypto.randomUUID();
  const [opener] = await chrome.tabs.query({ active: true, currentWindow: true });
  await chrome.storage.session.set({ pairing: { origin: server, state, until: Date.now() + PAIRING_MS, opener: opener?.id ?? null } });
  const query = new URLSearchParams({ ext: chrome.runtime.id, state });
  await chrome.tabs.create({ url: `${server}/connect?${query}`, ...(opener ? { index: opener.index + 1 } : {}) });
}

/** How the connection reads on the extension's pages: the server's address without "http://". */
export const shortAddress = (url) => String(url || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
