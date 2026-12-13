// Helpers shared by the server's pages.

export class ApiError extends Error {
  /** `data` is the whole JSON answer, for callers that need more than the message. */
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

let grant = '';
/** The proof that this visitor typed a video's password; sent along with every request from then on. */
export function setGrant(value) {
  grant = value || '';
}

/** Calls the server's API. A body is sent as JSON, except a file, which goes as it is. */
export async function api(method, path, body) {
  const file = body instanceof Blob;
  const headers = body === undefined ? {} : { 'Content-Type': file ? body.type || 'application/octet-stream' : 'application/json' };
  if (grant) headers['X-Tapecast-Grant'] = grant;
  const response = await fetch(`/api${path}`, { method, headers, body: body === undefined || file ? body : JSON.stringify(body) });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) throw new ApiError(response.status, data?.error || `The server answered ${response.status}.`, data);
  return data;
}

/** Builds an element. Text always goes in as text, never as markup. */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

export const $ = (id) => document.getElementById(id);

/** The workspace's name, which the server puts into every page; '' when it has none. */
export const workspaceName = () => document.querySelector('meta[name="application-name"]')?.content || '';

/** A page title, ending with the workspace's name when it has one. */
export const pageTitle = (text, name = workspaceName()) => (name ? `${text} · ${name}` : text);

export function clock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Reads "m:ss", "h:mm:ss" or seconds; null when it is not a time. */
export function parseClock(text) {
  const value = String(text).trim();
  if (value === '') return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const parts = /^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/.exec(value);
  if (!parts) return null;
  return Number(parts[1] || 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
}

/** Reads the start time in a link: "83", "1:23", "1m23s" or "1h2m3s". 0 when there is none. */
export function parseStart(text) {
  const value = String(text || '').trim().toLowerCase();
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/.exec(value);
  if (value && parts && /[hms]/.test(value)) return Number(parts[1] || 0) * 3600 + Number(parts[2] || 0) * 60 + Number(parts[3] || 0);
  return parseClock(value) || 0;
}

/**
 * The page to go back to after signing in, as a path on this site. Anything
 * that would leave the site is '/': browsers read "/\other.example" or a
 * path with a tab in it as another site, so the address is resolved the way
 * they resolve it before its site is compared.
 */
export function pageOnThisSite(next, origin) {
  try {
    const url = new URL(next || '/', origin);
    return url.origin === origin ? url.pathname + url.search + url.hash : '/';
  } catch {
    return '/';
  }
}

export function day(ms) {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** How long ago something happened, in words; the date once it is over a week old. */
export function ago(ms) {
  const minutes = Math.floor((Date.now() - ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  return day(ms);
}

/** "1 view", "2 views". */
export const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function setState(node, text, kind = '') {
  node.textContent = text;
  node.className = `state ${kind}`;
}

/** Sends people who are not signed in to the right page; resolves with the user otherwise. */
export async function requireSignIn() {
  const state = await api('GET', '/state');
  if (state.setupNeeded) {
    location.replace('/setup');
    return new Promise(() => {});
  }
  if (!state.user) {
    location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    return new Promise(() => {});
  }
  return state.user;
}

/** A button that copies what `read()` gives, and says for a moment whether it worked. */
export function copyButton(button, read) {
  button.addEventListener('click', async () => {
    const ok = await copyText(read());
    const label = button.textContent;
    button.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => (button.textContent = label), 1500);
  });
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = el('textarea', { value: text, class: 'offscreen' });
    // While a dialog is open nothing outside it can be selected, so the helper goes inside.
    (document.querySelector('dialog[open]') || document.body).append(area);
    const focused = document.activeElement;
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    focused?.focus(); // selecting took the focus away from the button that was pressed
    return ok;
  }
}
