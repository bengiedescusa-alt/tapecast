// The Comments tab: the threads and the form to add one. All text from people
// goes in as text, never as markup.
import { $, ago, api, clock, el, setState } from './common.js';

const LINK = /https?:\/\/[^\s<>"']+/g;

/** Splits text into plain pieces and links. Only http and https addresses become links. */
export function linkified(text) {
  const out = [];
  let from = 0;
  for (const match of text.matchAll(LINK)) {
    // Punctuation that ends a sentence is not part of the address.
    const address = match[0].replace(/[.,;:!?)\]]+$/, '');
    let url = null;
    try {
      url = new URL(address);
    } catch {
      url = null;
    }
    if (!url || !['http:', 'https:'].includes(url.protocol)) continue;
    out.push(text.slice(from, match.index));
    out.push(el('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer', text: address }));
    from = match.index + address.length;
  }
  out.push(text.slice(from));
  return out;
}

/**
 * page: { id, video, seek(seconds), view(): the watch view, playable(): whether there is anything to play, talk: { check() } }
 * Returns { show(data), update(), open(commentId), has(commentId), count() }.
 */
export function setUpComments(page) {
  const { id, video } = page;
  const list = $('comments-list');
  const text = $('comment-text');
  let comments = [];
  let replyTo = null; // the comment being answered
  let editing = null; // id of the comment being reworded
  let stamp = null; // the video time when typing began

  const path = (commentId) => `/watch/${id}/comments${commentId ? `/${commentId}` : ''}`;
  const stampNow = () => (stamp === null ? video.currentTime : stamp);

  // ------------------------------------------------------------- threads ---

  function actionButton(label, onclick, kind = '') {
    return el('button', { type: 'button', class: `btn quiet small ${kind}`, text: label, onclick });
  }

  function editForm(comment) {
    const area = el('textarea', { maxLength: 2000, rows: 3, value: comment.text, 'aria-label': 'Edit your comment' });
    const state = el('span', { class: 'state small', role: 'status' });
    const stop = () => {
      editing = null;
      render();
    };
    const form = el(
      'form',
      {
        class: 'edit',
        onsubmit: async (event) => {
          event.preventDefault();
          try {
            await api('PATCH', path(comment.id), { text: area.value });
            editing = null;
            await page.talk.check();
            render();
          } catch (error) {
            setState(state, error.message, 'bad');
          }
        },
      },
      area,
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'btn primary small', text: 'Save' }), actionButton('Cancel', stop), state),
    );
    return form;
  }

  async function remove(comment) {
    if (!confirm('Delete this comment?')) return;
    try {
      await api('DELETE', path(comment.id));
      if (replyTo?.id === comment.id) setReply(null);
      await page.talk.check();
    } catch (error) {
      setState($('comment-state'), error.message, 'bad');
    }
  }

  function commentNode(comment) {
    if (comment.deleted) return el('div', { class: 'comment gone' }, el('p', { class: 'muted small', text: 'This comment was deleted.' }));
    const who = el(
      'div',
      { class: 'who' },
      el('strong', { text: comment.author }),
      comment.byOwner && el('span', { class: 'tag', text: 'Author' }),
      comment.guest && el('span', { class: 'tag plain', text: 'Guest' }),
      el('span', { class: 'muted small', text: `${ago(comment.createdAt)}${comment.edited ? ' · edited' : ''}` }),
    );
    const time =
      comment.at !== null &&
      el('button', { type: 'button', class: 'at', text: clock(comment.at), 'aria-label': `Go to ${clock(comment.at)}`, onclick: () => page.seek(comment.at) });
    const body = editing === comment.id ? editForm(comment) : el('p', { class: 'said' }, time, time && ' ', ...linkified(comment.text));
    const actions = el(
      'div',
      { class: 'acts' },
      page.view().canComment && actionButton('Reply', () => setReply(comment)),
      comment.canEdit && editing !== comment.id && actionButton('Edit', () => {
        editing = comment.id;
        render();
        list.querySelector('.edit textarea')?.focus();
      }),
      comment.canDelete && actionButton('Delete', () => remove(comment), 'danger'),
    );
    return el('div', { class: 'comment', id: `comment-${comment.id}` }, who, body, actions);
  }

  function render() {
    const replies = new Map();
    for (const comment of comments) {
      if (comment.parentId) replies.set(comment.parentId, [...(replies.get(comment.parentId) || []), comment]);
    }
    const threads = comments
      .filter((comment) => !comment.parentId)
      .map((comment) => el('div', { class: 'thread' }, commentNode(comment), ...(replies.get(comment.id) || []).map((reply) => el('div', { class: 'reply' }, commentNode(reply)))));
    list.replaceChildren(...threads);
    update();
  }

  // ---------------------------------------------------------------- form ---

  function setReply(comment) {
    replyTo = comment;
    $('replying').hidden = !comment;
    if (comment) $('replying-text').textContent = `Replying to ${comment.author}`;
    $('comment-label').textContent = comment ? 'Your reply' : 'Add a comment';
    $('comment-post').textContent = comment ? 'Reply' : 'Comment';
    if (comment) text.focus();
  }
  $('reply-cancel').addEventListener('click', () => setReply(null));

  // The time on a comment is the moment the person began typing, not the moment they finished.
  const showStamp = () => ($('comment-timed-text').textContent = `At ${clock(stampNow())}`);
  text.addEventListener('input', () => {
    if (!text.value) stamp = null;
    else if (stamp === null) stamp = video.currentTime;
    showStamp();
  });
  video.addEventListener('timeupdate', showStamp);

  $('guest-name').value = localStorage.getItem('tapecast-name') || '';

  $('composer').addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = { text: text.value };
    if ($('comment-timed').checked) body.at = Math.round(stampNow() * 10) / 10;
    if (replyTo) body.parentId = replyTo.id;
    if (!page.view().me) body.name = $('guest-name').value;
    $('comment-post').disabled = true;
    try {
      const { comment } = await api('POST', path(), body);
      if (body.name) localStorage.setItem('tapecast-name', body.name.trim());
      text.value = '';
      stamp = null;
      setReply(null);
      setState($('comment-state'), '');
      await page.talk.check();
      open(comment.id);
    } catch (error) {
      setState($('comment-state'), error.message, 'bad');
    }
    $('comment-post').disabled = false;
  });

  /** Shows or hides the parts that depend on who is looking and on the video's setting. */
  function update() {
    const view = page.view();
    const off = view.comments === 'off';
    // A comment is pinned to a moment of the video, so there must be a video to pin it to.
    const ready = page.playable();
    $('composer').hidden = !view.canComment || !ready;
    $('guest-name-row').hidden = !!view.me;
    $('guest-name').required = !view.me;
    list.hidden = off;

    const note = $('comments-note');
    const parts = [];
    if (off && view.isOwner) parts.push('Comments and reactions are off. Earlier ones are kept and come back if you turn them on again under Share.');
    else if (off) parts.push('Comments and reactions have been turned off for this video.');
    else if (!view.canComment) {
      parts.push('Only people signed in to this server can comment on this video. ', el('a', { href: `/login?next=${encodeURIComponent(location.pathname)}`, text: 'Sign in' }));
    } else if (!ready) parts.push('Comments can be added once the video is ready to play.');
    else if (!comments.length) parts.push('No comments yet. Be the first to say something.');
    note.replaceChildren(...parts);
    note.hidden = parts.length === 0;
  }

  /** Scrolls a comment into view and marks it for a moment. */
  function open(commentId) {
    const node = document.getElementById(`comment-${commentId}`);
    if (!node) return;
    list.scrollTop = Math.max(0, node.offsetTop - list.offsetTop - 8);
    node.scrollIntoView({ block: 'nearest' });
    node.classList.add('lit');
    setTimeout(() => node.classList.remove('lit'), 2500);
  }

  function show(data) {
    comments = data.comments;
    // Redrawing would wipe out a comment that is being reworded; it is drawn again when that ends.
    if (editing === null) render();
  }

  showStamp();
  return {
    show,
    update,
    open,
    has: (commentId) => comments.some((comment) => comment.id === commentId),
    count: () => comments.filter((comment) => !comment.deleted).length,
  };
}
