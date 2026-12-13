// The part of the owner's editor that cuts sections out of the middle of a
// video: the list of cuts being put together, and the strip that draws them
// along the recording together with what is trimmed off, the long pauses and
// the filler words that were found.
import { $, clock, count, el, parseClock, setState } from './common.js';

const MIN_CUT_S = 0.1;

/** A time with tenths of a second, for cuts that have to land between two words: "1:02.5". */
export function fineClock(seconds) {
  const tenths = Math.max(0, Math.round(seconds * 10));
  const whole = Math.floor(tenths / 10);
  return tenths % 10 ? `${clock(whole)}.${tenths % 10}` : clock(whole);
}

const span = (from, to) => `${fineClock(from)} to ${fineClock(to)}`;
const seconds = (length) => (length < 60 ? `${Math.round(length * 10) / 10} s` : clock(length));

/**
 * page: { video, seek(seconds), view(): the watch view }
 * onChange is called whenever the list of cuts changes.
 * Returns { sections(), fill(sections), draw() }: the cuts as [[from, to], ...],
 * a way to put a list back, and a redraw for when anything the strip shows changed.
 */
export function setUpCuts(page, onChange) {
  const { video } = page;
  const strip = $('cut-strip');
  let sections = [];

  const length = () => (page.view()?.editor?.sourceMs || 0) / 1000;

  function zone(kind, from, to, on = true) {
    const node = el('i', { class: `zone ${kind}${on ? '' : ' off'}` });
    node.style.left = `${(from / length()) * 100}%`;
    node.style.width = `${(Math.max(0, to - from) / length()) * 100}%`;
    return node;
  }

  /** The strip: one mark for everything that is, or could be, taken out. Marks for choices that are switched off are faint. */
  function draw() {
    const editor = page.view()?.editor;
    if (!editor || !length()) return;
    const start = parseClock($('trim-start').value) || 0;
    const end = parseClock($('trim-end').value) || length();
    const pauses = $('cut-silences').checked;
    const fillers = $('cut-fillers').checked;
    strip.replaceChildren(
      ...editor.silences.ranges.map(([from, to]) => zone('pause', from, to, pauses)),
      ...editor.fillers.ranges.map(([from, to]) => zone('filler', from, to, fillers)),
      ...(start > 0 ? [zone('trim', 0, Math.min(start, length()))] : []),
      ...(end < length() ? [zone('trim', end, length())] : []),
      ...sections.map(([from, to]) => zone('section', from, to)),
      $('cut-now'),
    );
    const parts = [count(sections.length, 'section cut by you', 'sections cut by you'), count(editor.silences.count, 'long pause'), count(editor.fillers.count, 'filler word')];
    strip.setAttribute('aria-label', `The recording from start to end, ${clock(length())} long: ${parts.join(', ')}.`);
  }

  function list() {
    $('cut-list').replaceChildren(
      ...sections.map(([from, to], index) =>
        el(
          'li',
          {},
          el('span', { class: 'grow', text: `${span(from, to)} · ${seconds(to - from)}` }),
          el('button', { type: 'button', class: 'btn quiet small', text: 'Play', 'aria-label': `Play from just before ${fineClock(from)}`, onclick: () => page.seek(Math.max(0, from - 2)) }),
          el('button', {
            type: 'button',
            class: 'btn quiet small danger',
            text: 'Remove',
            'aria-label': `Remove the cut from ${span(from, to)}`,
            onclick: () => {
              sections.splice(index, 1);
              changed();
              setState($('cut-state'), 'Cut removed');
            },
          }),
        ),
      ),
    );
    $('cut-list').hidden = sections.length === 0;
  }

  function changed() {
    sections.sort((a, b) => a[0] - b[0]);
    list();
    draw();
    onChange();
  }

  function add() {
    const from = parseClock($('cut-from').value);
    const to = parseClock($('cut-to').value);
    const bad = (text) => setState($('cut-state'), text, 'bad');
    if (from === null || to === null) return bad('Give both times as minutes:seconds, like 0:12 and 0:20.');
    if (to - from < MIN_CUT_S) return bad('The end of a cut must come after its start.');
    if (to > length() + 0.5) return bad(`This video is ${clock(length())} long. The cut must end inside it.`);
    sections.push([from, Math.min(to, length())]);
    for (const name of ['cut-from', 'cut-to']) $(name).value = '';
    changed();
    return setState($('cut-state'), `Cut added: ${span(from, Math.min(to, length()))}`, 'ok');
  }

  $('cut-add').addEventListener('click', add);
  for (const name of ['cut-from', 'cut-to']) {
    $(`${name}-now`).addEventListener('click', () => ($(name).value = fineClock(video.currentTime)));
    // Enter in a time field adds the cut; it must not send the whole form.
    $(name).addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      add();
    });
  }

  // Clicking the strip jumps there, to hear what a mark covers.
  strip.addEventListener('click', (event) => {
    const box = strip.getBoundingClientRect();
    if (length()) video.currentTime = ((event.clientX - box.left) / box.width) * length();
  });
  video.addEventListener('timeupdate', () => {
    $('cut-now').style.left = length() ? `${Math.min(100, (video.currentTime / length()) * 100)}%` : '0';
  });

  list();
  return {
    sections: () => sections.map((section) => [...section]),
    fill(next) {
      sections = next.map((section) => [...section]);
      list();
      draw();
    },
    draw,
  };
}
