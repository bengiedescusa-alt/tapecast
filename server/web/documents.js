// The Documents tab: texts written from the video by the server's language
// model. The owner picks a kind, has it written, reads it, edits it, copies or
// downloads it as Markdown, deletes it, and decides whether viewers may read
// it. Viewers see the documents that were opened to them.
import { $, ago, api, copyText, el, setState } from './common.js';
import { renderMarkdown } from './markdown.js';

const POLL_MS = 2000;
const MESSAGE_MS = 10_000;
const KINDS = {
  guide: { name: 'Guide', about: 'Step-by-step instructions for what the video shows. Each step names the moment it comes from.' },
  bug: { name: 'Bug report', about: 'The problem the video shows: what happens, what should happen, and how to get there.' },
  notes: { name: 'Notes', about: 'Key points, decisions and things to do, for people who did not watch.' },
  message: { name: 'Message', about: 'A few sentences to send with the link, in chat or by email.' },
};
const BLOCKED = {
  off: 'Documents are written by the AI on this server, and it is turned off or not installed. Whoever runs the server can turn it on with the TAPECAST_AI setting.',
  busy: 'This video is still being worked on. Documents can be written once its transcript is ready.',
  silent: 'This video has no transcript, or says too little, so there is nothing to write a document from.',
};
const NO_MODEL = 'The language model is not on this server yet (about 2.5 GB). Writing the first document downloads it, which can take a while.';
const isOpen = (doc) => doc && (doc.state === 'waiting' || doc.state === 'running');

/** Hands a text to the browser as a file to save. */
function saveAs(name, text) {
  const address = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  const anchor = el('a', { href: address, download: name, class: 'offscreen' });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(address), 1000);
}

const fileName = (title, kind) => `${title.replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'video'} - ${KINDS[kind].name.toLowerCase()}.md`;

/**
 * page: { id, seek(seconds), duration(), view(): the watch view }
 * Returns { open(isOpen): call when the tab is shown or hidden, update(): call with every new view }.
 */
export function setUpDocuments(page) {
  const kinds = $('doc-kinds');
  const body = $('doc-body');
  let data = null; // the answer of GET /watch/:id/documents
  let picked = null;
  let editing = false;
  let shown = false;
  let timer = null;
  let seen = ''; // what the watch view last said is there, to notice when to ask again
  let message = null; // { text, kind, at } for the status line, kept across redraws for a while

  const owner = () => !!page.view()?.isOwner;
  const docOf = (kind) => data?.documents.find((doc) => doc.kind === kind) || null;
  const offered = () => (owner() ? data.kinds : data.documents.map((doc) => doc.kind));
  const say = (text, kind = '') => {
    message = { text, kind, at: Date.now() };
  };

  async function load() {
    clearTimeout(timer);
    try {
      data = await api('GET', `/watch/${page.id}/documents`);
    } catch {
      // The watch page itself deals with a video that can no longer be opened; try again shortly.
      if (shown) timer = setTimeout(load, POLL_MS * 2);
      return;
    }
    // Do not redraw under someone who is typing.
    if (!editing) render();
    if (shown && data.documents.some(isOpen)) timer = setTimeout(load, POLL_MS);
  }

  /** One change by the owner, then the fresh state. */
  async function act(request, done) {
    try {
      await request();
      if (done) say(done, 'ok');
    } catch (error) {
      say(error.message, 'bad');
    }
    await load();
  }

  // ---------------------------------------------------------------- parts ---

  function chips() {
    const list = offered();
    if (!list.includes(picked)) picked = list.find((kind) => docOf(kind)?.markdown) || list[0] || null;
    kinds.hidden = list.length < 2;
    kinds.replaceChildren(
      ...list.map((kind) =>
        el('button', {
          type: 'button',
          class: 'chip',
          'aria-pressed': String(kind === picked),
          onclick: () => {
            picked = kind;
            editing = false;
            message = null;
            render();
          },
        }, el('span', { class: 'label', text: KINDS[kind].name }), docOf(kind)?.markdown ? el('span', { class: 'n', text: '✓', title: 'Written' }) : null),
      ),
    );
  }

  function progress(doc) {
    const text = doc.state === 'waiting' ? 'Waiting for its turn' : doc.note || 'Starting';
    const rows = [el('div', { text: `${text}…` })];
    if (typeof doc.fraction === 'number') {
      const fill = el('i');
      fill.style.width = `${Math.round(doc.fraction * 100)}%`;
      rows.push(el('div', { class: 'bar' }, fill));
    }
    rows.push(el('div', { class: 'muted small', text: 'This takes a few minutes, longer for a long video. You can leave this tab; it carries on.' }));
    return el('div', { class: 'banner', role: 'status' }, ...rows);
  }

  function reading(doc) {
    const view = page.view();
    return el('div', { class: 'doc' }, ...renderMarkdown(doc.markdown, { onTime: page.seek, duration: view.durationMs / 1000 }));
  }

  function staleNote(doc) {
    if (!doc.stale) return null;
    const text = owner()
      ? 'The video or its transcript changed after this was written, so it may be out of date. Write it again, or edit it.'
      : 'The video changed after this was written, so times and details may be out of date.';
    return el('p', { class: 'stale small', text });
  }

  function shareButtons(doc) {
    const copy = el('button', { type: 'button', class: 'btn small', text: 'Copy', title: 'Copy as Markdown' });
    copy.addEventListener('click', async () => {
      const ok = await copyText(doc.markdown);
      setState($('doc-state'), ok ? 'Copied as Markdown' : 'Copying is not allowed here. Use Download instead.', ok ? 'ok' : 'bad');
    });
    const save = el('button', { type: 'button', class: 'btn small', text: 'Download', title: 'Download as a Markdown file (.md)', onclick: () => saveAs(fileName(page.view().title, doc.kind), doc.markdown) });
    return [copy, save];
  }

  function editor(doc) {
    const area = el('textarea', { id: 'doc-text', value: doc.markdown, rows: 16, spellcheck: true, 'aria-label': `${KINDS[doc.kind].name}, as Markdown text` });
    const save = el('button', { type: 'submit', class: 'btn primary small', text: 'Save' });
    const cancel = el('button', {
      type: 'button',
      class: 'btn small',
      text: 'Cancel',
      onclick: () => {
        editing = false;
        render();
      },
    });
    const form = el(
      'form',
      { class: 'doc-edit' },
      el('p', { class: 'muted small', text: 'Markdown: # for a heading, - for a list, **bold**. A time in brackets, like (1:23), jumps there.' }),
      area,
      el('div', { class: 'row' }, save, cancel, el('span', { class: 'state small', id: 'doc-state', role: 'status' })),
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        await api('PATCH', `/videos/${page.id}/documents/${doc.kind}`, { markdown: area.value });
        editing = false;
        say('Saved', 'ok');
        await load();
      } catch (error) {
        save.disabled = false;
        setState($('doc-state'), error.message, 'bad');
      }
    });
    return form;
  }

  function ownerTools(doc) {
    const address = `/videos/${page.id}/documents/${doc.kind}`;
    const again = el('button', {
      type: 'button',
      class: 'btn small',
      text: 'Write again',
      disabled: !!data.blocked,
      onclick: () => {
        if (!confirm('Write this document again? The text that is here now will be replaced.')) return;
        act(() => api('POST', `/videos/${page.id}/documents`, { kind: doc.kind }));
      },
    });
    const edit = el('button', {
      type: 'button',
      class: 'btn small',
      text: 'Edit',
      onclick: () => {
        editing = true;
        message = null;
        render();
        $('doc-text').focus();
      },
    });
    const remove = el('button', {
      type: 'button',
      class: 'btn small danger',
      text: 'Delete',
      onclick: () => {
        if (!confirm(`Delete this ${KINDS[doc.kind].name.toLowerCase()}? This cannot be undone.`)) return;
        act(() => api('DELETE', address), 'Deleted');
      },
    });
    const toggle = el('input', { type: 'checkbox', id: 'doc-shown', checked: doc.shown, 'aria-describedby': 'doc-shown-hint' });
    toggle.addEventListener('change', () => act(() => api('PATCH', address, { shown: toggle.checked }), toggle.checked ? 'Viewers can read this now' : 'Only you can read this now'));
    return [
      el('div', { class: 'row doc-tools' }, edit, ...shareButtons(doc), again, remove),
      el(
        'div',
        {},
        el('label', { class: 'check' }, toggle, el('span', { text: 'Show to viewers' })),
        el('p', { class: 'hint small', id: 'doc-shown-hint', text: doc.shown ? 'Everyone who can watch this video can read this document.' : 'Off: only you can read this document.' }),
      ),
    ];
  }

  /** What the owner sees for the picked kind. */
  function ownerParts(kind) {
    const doc = docOf(kind);
    const parts = [];
    if (isOpen(doc)) parts.push(progress(doc));
    if (doc?.state === 'failed') parts.push(el('p', { class: 'state bad', role: 'status', text: `This could not be written: ${doc.note}` }));
    if (!doc?.markdown) {
      parts.push(el('p', { class: 'muted', text: KINDS[kind].about }));
      if (data.blocked) parts.push(el('p', { id: 'doc-blocked', text: BLOCKED[data.blocked] }));
      else if (!isOpen(doc)) {
        if (!data.modelReady) parts.push(el('p', { class: 'muted small', text: NO_MODEL }));
        const label = doc?.state === 'failed' ? 'Try again' : `Write the ${KINDS[kind].name.toLowerCase()}`;
        parts.push(
          el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn primary small', id: 'doc-write', text: label, onclick: () => act(() => api('POST', `/videos/${page.id}/documents`, { kind })) })),
          el('p', { class: 'muted small', text: 'Written on this server from the transcript, using only what is said in the video. Read it before you pass it on: a small local model can get details wrong.' }),
        );
      }
      return parts;
    }
    if (editing) return [...parts, editor(doc)];
    if (data.blocked && !isOpen(doc)) parts.push(el('p', { class: 'muted small', id: 'doc-blocked', text: BLOCKED[data.blocked] }));
    if (!isOpen(doc)) parts.push(...ownerTools(doc));
    parts.push(staleNote(doc), reading(doc));
    if (doc.writtenAt) parts.push(el('p', { class: 'muted small', text: `Written ${ago(doc.writtenAt)}${doc.updatedAt > doc.writtenAt ? `, edited ${ago(doc.updatedAt)}` : ''}.` }));
    return parts;
  }

  function viewerParts(kind) {
    const doc = docOf(kind);
    if (!doc) return [el('p', { class: 'none', text: 'There are no documents for this video.' })];
    return [el('div', { class: 'row doc-tools' }, ...shareButtons(doc)), staleNote(doc), reading(doc)];
  }

  function render() {
    if (!data) return;
    chips();
    const parts = picked ? (owner() ? ownerParts(picked) : viewerParts(picked)) : viewerParts(null);
    const status = el('span', { class: 'state small', id: 'doc-state', role: 'status' });
    // "Saved" and the like say what just happened; later redraws drop them, while a problem stays until it is dealt with.
    if (message && message.kind !== 'bad' && Date.now() - message.at > MESSAGE_MS) message = null;
    if (message) setState(status, message.text, message.kind);
    // The editor has its own status line next to its buttons.
    body.replaceChildren(...parts.filter(Boolean), ...(editing ? [] : [status]));
  }

  return {
    open(visible) {
      if (visible === shown) return;
      shown = visible;
      clearTimeout(timer);
      // Coming back to the tab later, an old "Saved" would read as if it had just happened.
      if (!shown) message = null;
      if (shown) load();
    },
    update() {
      const view = page.view();
      const now = `${view.documents.join(' ')}|${view.version}|${view.captions}|${view.status}|${view.steps.transcript?.state}`;
      if (now === seen) return;
      seen = now;
      if (shown) load();
    },
  };
}
