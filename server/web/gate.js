// What a visitor sees in place of a video they cannot watch yet: a password
// form, a prompt to sign in, or a plain "this is private". Used by the watch
// page and by the embedded player.
import { ApiError, api, el, setGrant, setState } from './common.js';

const grantKey = (id) => `tapecast-grant:${id}`;
// Kept here as well, for the life of the page: a frame on another website may not be allowed to store anything.
const held = new Map();

/** The proof of a typed password, kept for this tab only. */
function remembered(id) {
  if (held.has(id)) return held.get(id);
  try {
    return sessionStorage.getItem(grantKey(id)) || '';
  } catch {
    return '';
  }
}

function remember(id, grant) {
  held.set(id, grant);
  try {
    if (grant) sessionStorage.setItem(grantKey(id), grant);
    else sessionStorage.removeItem(grantKey(id));
  } catch {
    // Without storage the proof lasts until the page is closed.
  }
}

/**
 * Asks the watch API for a video, sending the password proof this tab holds.
 * Resolves with { view } when it can be watched, or { access, me } with what
 * stands in the way: 'signin', 'password', 'denied' or 'noembed'.
 */
export async function fetchWatch(id, query = '') {
  setGrant(remembered(id));
  try {
    return { view: await api('GET', `/watch/${id}${query}`) };
  } catch (error) {
    if (!(error instanceof ApiError) || !error.data?.access) throw error;
    // A proof that stopped working (the password was changed) is of no more use.
    if (error.data.access === 'password') remember(id, '');
    return { access: error.data.access, me: error.data.me || null };
  }
}

function passwordForm(id, onOpen) {
  const input = el('input', { type: 'password', id: 'gate-password', autocomplete: 'off', required: true, maxLength: 200 });
  const state = el('span', { class: 'state', role: 'status' });
  const button = el('button', { class: 'btn primary', type: 'submit', text: 'Watch video' });
  const form = el(
    'form',
    {
      class: 'gate-form',
      onsubmit: async (event) => {
        event.preventDefault();
        button.disabled = true;
        setState(state, 'Checking…');
        try {
          const { grant } = await api('POST', `/watch/${id}/unlock`, { password: input.value });
          remember(id, grant);
          setGrant(grant);
          await onOpen();
        } catch (error) {
          setState(state, error.message, 'bad');
          input.select();
        }
        button.disabled = false;
      },
    },
    el('label', { class: 'field' }, 'Password', input),
    el('div', { class: 'row' }, button, state),
  );
  return { form, input };
}

/**
 * Fills `box` with what fits the refusal.
 * options: { id, access, me, onOpen(): called once the password was right, watchUrl: set on the embedded player }
 */
export function showGate(box, { id, access, me, onOpen, watchUrl }) {
  const next = encodeURIComponent(location.pathname + location.search);
  // An embedded player cannot sign anyone in: the browser keeps its sign-in away from other websites.
  const elsewhere = watchUrl && el('a', { class: 'btn', href: watchUrl, target: '_blank', rel: 'noopener', text: 'Open the video page' });
  const signIn = elsewhere || el('a', { class: 'btn primary', href: `/login?next=${next}`, text: 'Sign in' });
  let parts = [];
  let focus = null;
  if (access === 'password') {
    const { form, input } = passwordForm(id, onOpen);
    focus = input;
    parts = [el('h1', { text: 'This video needs a password' }), el('p', { class: 'muted', text: 'Ask the person who sent you the link for it.' }), form];
  } else if (access === 'signin') {
    parts = [el('h1', { text: 'Sign in to watch' }), el('p', { class: 'muted', text: 'This video is only for people with an account on this server.' }), el('div', { class: 'row' }, signIn)];
  } else if (access === 'noembed') {
    parts = [el('h1', { text: 'This video cannot be embedded' }), el('p', { class: 'muted', text: 'The person who recorded it turned embedding off.' }), el('div', { class: 'row' }, elsewhere)];
  } else {
    parts = [
      el('h1', { text: 'This video is private' }),
      el('p', { class: 'muted', text: me ? 'Only the person who recorded it can watch it.' : 'Only the person who recorded it can watch it. If that is you, sign in.' }),
      !me && el('div', { class: 'row' }, signIn),
    ];
  }
  box.replaceChildren(el('section', { class: 'card gate-card' }, ...parts));
  box.hidden = false;
  // Typing can start at once on the watch page; an embedded player must not pull the outer page to itself.
  if (focus && !watchUrl) focus.focus();
}
