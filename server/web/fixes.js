// Correcting the transcript's wording, for the video's owner. With "Fix
// wording" switched on, picking a line of the transcript opens it for typing.
// Only the words change: the line keeps its place in the video.
import { $, api, clock, el, setState } from './common.js';

const HINTS = {
  off: '',
  on: 'Pick a line to correct its words. Captions, search and downloads follow; timing stays.',
};

/**
 * page: { id, seek(seconds), view(): the watch view, refresh() }
 * redraw() is called when the list of lines must be drawn again.
 * Returns { on(): whether fixing is switched on, show(isTranscript), row(cue, index) }.
 */
export function setUpFixes(page, redraw) {
  const toggle = $('fix-toggle');
  let active = false;
  let openLine = -1;

  toggle.addEventListener('click', () => {
    active = !active;
    openLine = -1;
    toggle.setAttribute('aria-pressed', String(active));
    toggle.textContent = active ? 'Done fixing' : 'Fix wording';
    $('fix-hint').textContent = active ? HINTS.on : HINTS.off;
    redraw();
  });

  /** Sends one change to a line and shows the page as it is afterwards. */
  async function send(cue, index, change, state) {
    try {
      await api('PATCH', `/videos/${page.id}/transcript`, { line: index, was: cue.text, ...change });
      openLine = -1;
      await page.refresh();
      redraw();
    } catch (error) {
      setState(state, error.message, 'bad');
    }
  }

  function form(cue, index) {
    const area = el('textarea', { value: cue.text, rows: 3, maxLength: 600, 'aria-label': `What is said at ${clock(cue.start)}` });
    const state = el('span', { class: 'state small', role: 'status' });
    const close = () => {
      openLine = -1;
      redraw();
    };
    const node = el(
      'form',
      { class: 'fix' },
      el('div', { class: 'row' }, el('time', { text: clock(cue.start) }), el('button', { type: 'button', class: 'btn quiet small', text: 'Play this line', onclick: () => page.seek(cue.start) })),
      area,
      cue.fixed ? el('p', { class: 'muted small', text: `First written as: ${cue.original}` }) : null,
      el(
        'div',
        { class: 'row' },
        el('button', { type: 'submit', class: 'btn primary small', text: 'Save' }),
        el('button', { type: 'button', class: 'btn small', text: 'Cancel', onclick: close }),
        cue.fixed ? el('button', { type: 'button', class: 'btn small', text: 'Use the first wording', onclick: () => send(cue, index, { original: true }, state) }) : null,
      ),
      state,
    );
    node.addEventListener('submit', (event) => {
      event.preventDefault();
      if (area.value.replace(/\s+/g, ' ').trim() === cue.text) return close();
      return send(cue, index, { text: area.value }, state);
    });
    // Enter saves, as in a one-line field; Escape leaves the line as it was.
    area.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        node.requestSubmit();
      } else if (event.key === 'Escape') close();
    });
    queueMicrotask(() => area.focus());
    return node;
  }

  return {
    on: () => active,
    /** Shows the switch while the transcript is showing to its owner. */
    show(isTranscript) {
      const view = page.view();
      $('fixing').hidden = !(isTranscript && view.isOwner && view.cues.length);
    },
    /** One line of the transcript while fixing: a button that opens it, or the open form. `texts` is the line's text, with search matches marked. */
    row(cue, index, texts) {
      if (index === openLine) return form(cue, index);
      return el(
        'button',
        {
          type: 'button',
          class: 'line',
          'aria-label': `Correct the line at ${clock(cue.start)}: ${cue.text}`,
          onclick: () => {
            openLine = index;
            redraw();
          },
        },
        el('time', { text: clock(cue.start) }),
        el('span', {}, ...texts, cue.fixed ? el('span', { class: 'tag plain', text: 'corrected' }) : null),
      );
    },
  };
}
