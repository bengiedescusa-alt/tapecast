// Coordinator. It owns no media: the recorder tab does the capturing, so this
// worker can be suspended by the browser at any time without hurting a
// recording. All session state lives in chrome.storage.session.

import { ACTIVE_STATUSES, isActive, isRestrictedUrl, saveSettings } from '../lib/common.js';

const SESSION_KEY = 'session';
const ERROR_KEY = 'lastError';
const RECORDER_URL = chrome.runtime.getURL('recorder/recorder.html');
const VIEWER_URL = chrome.runtime.getURL('viewer/viewer.html');
const NOTES_URL = chrome.runtime.getURL('notes/notes.html');
const NOTES_WINDOW = { width: 400, height: 580 };
// How long a user sent to the recorder tab to float the window is taken back afterwards.
const FLOAT_RETURN_MS = 2 * 60 * 1000;
// The blur tool only marks elements; these rules do the blurring. They are added
// as a user style, which outranks anything the page's own styles or scripts set.
// The marker name is also in content/tools.js. The marker's value says how
// strong the blur is, because large type shows through a weak one, and whether
// it is kept inside the element's box. A value that is not understood gets the
// strongest blur.
const BLUR_LEVELS = [10, 16, 24, 32, 48, 64, 96, 128, 192, 256]; // px
const BLUR_RULE = [
  `[data-tapecast-blur] { filter: blur(${BLUR_LEVELS.at(-1)}px) !important; transition: none !important; }`,
  ...BLUR_LEVELS.map((px) => `[data-tapecast-blur~="${px}"] { filter: blur(${px}px) !important; }`),
  '[data-tapecast-blur~="box"] { clip-path: inset(0) !important; }',
].join('\n');

// Events can arrive while an earlier one is still awaiting storage, so every
// read-modify-write of the session runs through this queue.
let queue = Promise.resolve();
function locked(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function getSession() {
  return (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] || null;
}

async function saveSession(session) {
  if (session) await chrome.storage.session.set({ [SESSION_KEY]: session });
  else await chrome.storage.session.remove(SESSION_KEY);
}

/** What the overlay and popup need to draw themselves. */
function publicView(session) {
  if (!session) return null;
  return {
    id: session.id,
    status: session.status,
    mode: session.settings.mode,
    source: session.settings.source,
    camId: session.settings.camId,
    elapsedBase: session.elapsedBase,
    runningSince: session.runningSince,
    countdownEndsAt: session.countdownEndsAt,
    recorderTabId: session.recorderTabId,
    floatable: !!session.floatable, // a floating window may be opened for this recording
    floatOpen: !!session.floatOpen, // it is open
    desktop: !!session.desktop, // the round bubble over other apps is on screen
    floating: !!session.floating, // and the camera is in it or that window, not on the pages
    singleSurface: !!session.singleSurface, // one tab or window is shared, so the camera stays on the pages
  };
}

async function updateBadge(session) {
  const status = session?.status;
  let text = '';
  let color = '#e5484d';
  if (status === 'recording') text = 'REC';
  else if (status === 'paused') {
    text = 'II';
    color = '#8b8d98';
  } else if (status && ACTIVE_STATUSES.has(status)) {
    text = '…';
    color = '#8b8d98';
  }
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
}

async function broadcast(session) {
  const view = publicView(session);
  await updateBadge(session);
  chrome.runtime.sendMessage({ type: 'state', session: view }).catch(() => {});
  for (const tabId of session?.overlayTabs || []) {
    chrome.tabs.sendMessage(tabId, { type: 'overlay:state', session: view }).catch(() => {});
  }
}

async function setError(message) {
  if (message) await chrome.storage.session.set({ [ERROR_KEY]: message });
  else await chrome.storage.session.remove(ERROR_KEY);
}

/** Puts the camera bubble and controls into a tab. Fails quietly where the browser forbids it. */
async function ensureOverlay(session, tabId) {
  if (!session || session.settings.mode === 'cam' || tabId === session.recorderTabId) return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (isRestrictedUrl(tab.url || tab.pendingUrl || 'https://unknown.invalid/')) return false;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content/tools.js', 'content/overlay.js'] });
    if (!session.overlayTabs.includes(tabId)) session.overlayTabs.push(tabId);
    await chrome.tabs.sendMessage(tabId, { type: 'overlay:state', session: publicView(session) });
    return true;
  } catch {
    return false;
  }
}

function removeBlurRule(tabId) {
  chrome.scripting.removeCSS({ target: { tabId }, css: BLUR_RULE, origin: 'USER' }).catch(() => {});
}

/** Takes the overlay off every page. The overlay un-marks what it blurred; the blur rule goes here. */
async function removeOverlays(session) {
  for (const tabId of session?.overlayTabs || []) {
    chrome.tabs.sendMessage(tabId, { type: 'overlay:remove' }).catch(() => {});
  }
  for (const tabId of session?.blurTabs || []) removeBlurRule(tabId);
}

/** Forgets the session and takes its traces off the pages, the badge and the popup. */
async function clearSession(session) {
  await removeOverlays(session);
  await saveSession(null);
  await broadcast(null);
}

/**
 * The stored session, unless no recorder tab stands behind it. Such a session
 * can never end by itself and would block every later start, so it is ended
 * here. A start that is still under way is never seen without its tab: it
 * holds the queue until the recorder tab exists.
 */
async function liveSession() {
  const session = await getSession();
  if (!session) return null;
  if (session.recorderTabId == null) {
    await clearSession(session); // left over from a start that went wrong
    return null;
  }
  if (await chrome.tabs.get(session.recorderTabId).then(() => true, () => false)) return session;
  await recorderTabClosed(session);
  return null;
}

/** Whether a tab is one that carries the overlay in this session. */
function wantsOverlay(session, tab) {
  return (
    tab.id === session.targetTabId ||
    session.overlayTabs.includes(tab.id) ||
    (session.settings.source === 'desktop' && tab.active)
  );
}

/** Adds the blur rule to the page a tool asked from. A reloaded page has lost it, so it may be asked again. */
async function addBlurRule(tabId) {
  const session = await getSession();
  if (!isActive(session) || tabId == null || !session.overlayTabs.includes(tabId)) return { ok: false };
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, css: BLUR_RULE, origin: 'USER' });
  } catch {
    return { ok: false };
  }
  if (!session.blurTabs.includes(tabId)) {
    session.blurTabs.push(tabId);
    await saveSession(session);
  }
  return { ok: true, levels: BLUR_LEVELS };
}

/** Speaker notes live in a window of their own, so a tab recording never shows them. */
async function openNotes() {
  const tabs = await chrome.tabs.query({});
  const open = tabs.find((tab) => (tab.url || tab.pendingUrl || '').startsWith(NOTES_URL));
  if (open) await chrome.windows.update(open.windowId, { focused: true });
  else await chrome.windows.create({ url: NOTES_URL, type: 'popup', ...NOTES_WINDOW });
  return { ok: true };
}

/** Keyboard commands for the pen and the blur tool go to the overlay the user is looking at. */
async function toggleTool(tool) {
  const session = await getSession();
  if (!isActive(session)) return;
  const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  // With the notes window in front, the recorded tab is the one that is meant.
  const tabId = session.overlayTabs.includes(front?.id) ? front.id : session.targetTabId;
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'overlay:tool', tool }).catch(() => {});
}

async function startSession(settings, tabId, windowId) {
  const existing = await liveSession();
  if (isActive(existing)) return { ok: false, error: 'A recording is already in progress.' };
  await setError(null);

  // The system picker and the camera-only stage both need the recorder tab in front.
  const needsFocus = settings.mode === 'cam' || settings.source === 'desktop';
  const session = {
    id: crypto.randomUUID(),
    status: 'preparing',
    settings,
    targetTabId: tabId ?? null,
    targetWindowId: windowId ?? null,
    recorderTabId: null,
    elapsedBase: 0,
    runningSince: null,
    countdownEndsAt: null,
    overlayTabs: [],
    blurTabs: [],
    returnedToTarget: false,
  };
  // Saved first, so the recorder tab finds it when it says hello.
  await saveSession(session);
  const createProps = { url: RECORDER_URL, pinned: true, index: 0, active: needsFocus };
  if (windowId != null) createProps.windowId = windowId;
  let tab = null;
  try {
    tab = await chrome.tabs.create(createProps);
    session.recorderTabId = tab.id;
    await saveSession(session);
    await broadcast(session);
  } catch {
    // For example the window it was started from has been closed meanwhile.
    // Without a recorder tab nothing would ever end this session.
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
    const error = 'The recorder tab could not be opened. Please start the recording again.';
    await clearSession(session).catch(() => saveSession(null));
    await setError(error);
    return { ok: false, error };
  }
  return { ok: true };
}

async function endSession(session, { openViewerFor = null, error = null, keepRecorderTab = false } = {}) {
  await clearSession(session);
  if (error) await setError(error);
  if (keepRecorderTab && session?.recorderTabId != null) {
    // The recorder tab is showing why it could not record; bring it forward.
    chrome.tabs.update(session.recorderTabId, { active: true }).catch(() => {});
    return;
  }
  if (openViewerFor) {
    await chrome.tabs.create({ url: `${VIEWER_URL}?id=${encodeURIComponent(openViewerFor)}`, active: true });
  } else if (session?.targetTabId != null && session.settings.mode !== 'cam') {
    chrome.tabs.update(session.targetTabId, { active: true }).catch(() => {});
  }
  if (session?.recorderTabId != null) chrome.tabs.remove(session.recorderTabId).catch(() => {});
}

/** The recorder tab is gone, so the capture is over. Chunks written so far stay in the library. */
async function recorderTabClosed(session) {
  const hadFootage = ['recording', 'paused', 'finishing'].includes(session.status);
  session.recorderTabId = null;
  await endSession(session, {
    error: hadFootage ? 'The recorder tab was closed. What was captured so far is saved in your library.' : null,
  });
}

/**
 * The floating window can only be opened by a click in the recorder tab, so
 * the user is taken there, to its button. Once it is open they are taken back.
 */
async function showFloatButton() {
  const session = await liveSession();
  if (!isActive(session) || !session.floatable || session.floatOpen) return { ok: false };
  const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  session.floatReturnTabId = front && front.id !== session.recorderTabId ? front.id : null;
  session.floatReturnBy = Date.now() + FLOAT_RETURN_MS;
  try {
    const recorderTab = await chrome.tabs.get(session.recorderTabId);
    session.floatReturnWindowId = recorderTab.windowId;
    await saveSession(session);
    const tab = await chrome.tabs.update(session.recorderTabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.sendMessage(session.recorderTabId, { type: 'recorder:float-ask' });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function forwardControl(action) {
  const session = await liveSession();
  if (!isActive(session)) return { ok: false };
  try {
    await chrome.tabs.sendMessage(session.recorderTabId, { type: 'recorder:control', action });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function handleMessage(message, sender) {
  switch (message?.type) {
    case 'popup:start':
      return startSession(message.settings, message.tabId, message.windowId);

    case 'get-state': {
      const session = await liveSession();
      const stored = await chrome.storage.session.get(ERROR_KEY);
      return { session: publicView(session), lastError: stored[ERROR_KEY] || null };
    }

    case 'clear-error':
      await setError(null);
      return { ok: true };

    case 'control':
      return forwardControl(message.action);

    case 'float:show':
      return showFloatButton();

    case 'recorder:hello': {
      const session = await getSession();
      if (!session || sender.tab?.id == null) return { session: null };
      if (session.recorderTabId == null) {
        session.recorderTabId = sender.tab.id;
        await saveSession(session);
      }
      if (session.recorderTabId !== sender.tab.id) return { session: null };
      return { session };
    }

    case 'recorder:state': {
      const session = await getSession();
      if (!session || sender.tab?.id !== session.recorderTabId) return { ok: false };
      Object.assign(session, message.patch);
      if (session.floatOpen && session.floatReturnTabId != null) {
        // Floating again, after the popup sent the user to the recorder tab to click.
        if (Date.now() < session.floatReturnBy) chrome.tabs.update(session.floatReturnTabId, { active: true }).catch(() => {});
        session.floatReturnTabId = null;
      }
      const captureReady = ['countdown', 'recording'].includes(session.status);
      if (captureReady && !session.returnedToTarget && session.settings.mode !== 'cam') {
        // Capture is set up: hand the user back to the tab they started from.
        session.returnedToTarget = true;
        if (session.targetTabId != null) {
          await chrome.tabs.update(session.targetTabId, { active: true }).catch(() => {});
          await ensureOverlay(session, session.targetTabId);
        }
      }
      await saveSession(session);
      await broadcast(session);
      return { ok: true };
    }

    case 'recorder:finished': {
      const session = await getSession();
      if (!session || sender.tab?.id !== session.recorderTabId) return { ok: false };
      await endSession(session, {
        openViewerFor: message.canceled ? null : message.id,
        error: message.error || null,
        keepRecorderTab: !!message.keepTab,
      });
      return { ok: true };
    }

    // Said by an overlay when it is put on a page, and again when the browser
    // brings its page back from the back/forward cache, where it missed
    // everything that happened meanwhile.
    case 'overlay:hello': {
      const session = await getSession();
      const tab = sender.tab;
      if (tab?.id == null) return { session: null };
      if (!isActive(session) || !wantsOverlay(session, tab)) {
        // The overlay takes itself off the page; the blur rule it may have left there goes here.
        removeBlurRule(tab.id);
        return { session: null };
      }
      if (!session.overlayTabs.includes(tab.id)) {
        session.overlayTabs.push(tab.id);
        await saveSession(session);
      }
      return { session: publicView(session) };
    }

    case 'overlay:blur-rule':
      return addBlurRule(sender.tab?.id);

    case 'notes:open':
      return openNotes();

    default:
      return undefined;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only this extension's own pages and content scripts may talk to the worker.
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === 'state') return false; // our own broadcast
  locked(() => handleMessage(message, sender)).then(
    (response) => sendResponse(response),
    (error) => sendResponse({ ok: false, error: String(error?.message || error) }),
  );
  return true;
});

/**
 * The server's /connect page, after the person pressed "Connect this
 * extension" there, hands over a one-time code. It is taken only from the very
 * server the person chose to connect to on one of this extension's pages, in
 * the last ten minutes, with the random state given to that page; and the
 * token it is traded for comes straight from that server. The pending
 * connection is kept until it works, so a failed try can be pressed again;
 * the server's codes themselves work once. It runs outside the queue of
 * recording events, which a slow server must not hold up.
 */
async function finishPairing(message, sender) {
  const { pairing } = await chrome.storage.session.get('pairing');
  const expected = pairing && Date.now() < pairing.until && sender.origin === pairing.origin && message.state === pairing.state;
  if (!expected || typeof message.code !== 'string' || message.code.length > 200) {
    return { ok: false, error: 'Start connecting again from the extension.' };
  }
  try {
    const response = await fetch(`${pairing.origin}/api/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: message.code }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.token) return { ok: false, error: data?.error || `The server answered ${response.status}.` };
    await saveSettings({ serverUrl: pairing.origin, serverToken: data.token, serverUser: data.user?.name || '' });
    await chrome.storage.session.remove('pairing'); // done: it cannot be finished a second time
  } catch {
    return { ok: false, error: 'The server did not answer. Is it still running?' };
  }
  // Back to the page the person started from, once they have seen it worked there.
  if (pairing.opener != null && sender.tab?.id != null) {
    setTimeout(() => {
      chrome.tabs.update(pairing.opener, { active: true }).then(() => chrome.tabs.remove(sender.tab.id), () => {});
    }, 1500);
  }
  return { ok: true };
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'pair') return false;
  finishPairing(message, sender).then(sendResponse, () => sendResponse({ ok: false, error: 'Something went wrong. Start again.' }));
  return true;
});

chrome.commands.onCommand.addListener((command) => {
  const action = { 'toggle-pause': 'toggle-pause', 'stop-recording': 'stop', 'cancel-recording': 'cancel' }[command];
  const tool = { 'toggle-drawing': 'draw', 'toggle-blur': 'blur' }[command];
  if (action) locked(() => forwardControl(action));
  else if (tool) locked(() => toggleTool(tool));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  locked(async () => {
    const session = await getSession();
    if (!session) return;
    if (tabId === session.recorderTabId) {
      await recorderTabClosed(session);
      return;
    }
    if (session.overlayTabs.includes(tabId)) {
      session.overlayTabs = session.overlayTabs.filter((id) => id !== tabId);
      await saveSession(session);
    }
  });
});

// A page load wipes the injected overlay; put it back where we are allowed to.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  locked(async () => {
    const session = await getSession();
    if (!isActive(session) || !session.returnedToTarget || !wantsOverlay(session, tab)) return;
    await ensureOverlay(session, tabId);
    await saveSession(session);
  });
});

// When recording a window or screen, the bubble follows the user from tab to tab.
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  locked(async () => {
    const session = await getSession();
    const elsewhere = windowId === session?.floatReturnWindowId && ![session.recorderTabId, session.floatReturnTabId].includes(tabId);
    if (session?.floatReturnTabId != null && elsewhere) {
      // The user went somewhere else instead of floating the window; do not take them back later.
      // The floating window counts as a tab of a window of its own, so it never clears this.
      session.floatReturnTabId = null;
      await saveSession(session);
    }
    if (!isActive(session) || !session.returnedToTarget) return;
    if (session.settings.source !== 'desktop' || session.settings.mode === 'cam') return;
    await ensureOverlay(session, tabId);
    await saveSession(session);
  });
});

// Whenever the worker starts, also after a browser restart or an extension
// reload, a session whose recorder tab is gone is cleared and the badge is set.
locked(async () => updateBadge(await liveSession()));
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('setup/setup.html') });
});
