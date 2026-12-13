// The owner's Insights tab: how many people watched, how much of the video
// they saw, a curve of who was still watching at each moment, and who they were.
import { ago, api, clock, count, el } from './common.js';

const REFRESH_MS = 30_000;
const HEIGHT = 150;
const PAD = { left: 38, right: 10, top: 10, bottom: 22 };
const SVG = 'http://www.w3.org/2000/svg';

function svg(tag, attributes = {}, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

const percent = (share) => `${Math.round(share * 100)}%`;

function tile(value, label) {
  return el('div', { class: 'stat' }, el('strong', { text: value }), el('span', { class: 'muted small', text: label }));
}

/** The retention curve: one point per slice of the video, as a share of all viewers. */
function chart(retention, width, seek) {
  const { seen, viewers, seconds } = retention;
  const plotWidth = width - PAD.left - PAD.right;
  const plotHeight = HEIGHT - PAD.top - PAD.bottom;
  const x = (index) => PAD.left + ((index + 0.5) / seen.length) * plotWidth;
  const y = (n) => PAD.top + (1 - n / viewers) * plotHeight;
  const floor = PAD.top + plotHeight;
  const points = seen.map((n, index) => `${x(index).toFixed(1)},${y(n).toFixed(1)}`);
  const line = `M${PAD.left},${y(seen[0]).toFixed(1)} L${points.join(' L')} L${PAD.left + plotWidth},${y(seen.at(-1)).toFixed(1)}`;

  const grid = [0, 0.5, 1].flatMap((share) => {
    const at = PAD.top + (1 - share) * plotHeight;
    return [
      svg('line', { class: 'grid', x1: PAD.left, x2: PAD.left + plotWidth, y1: at, y2: at }),
      svg('text', { class: 'tick', x: PAD.left - 6, y: at + 4, 'text-anchor': 'end' }, percent(share)),
    ];
  });
  const total = seconds * seen.length;
  const times = [
    svg('text', { class: 'tick', x: PAD.left, y: HEIGHT - 5 }, '0:00'),
    svg('text', { class: 'tick', x: PAD.left + plotWidth, y: HEIGHT - 5, 'text-anchor': 'end' }, clock(total)),
  ];

  const cross = svg('line', { class: 'cross', y1: PAD.top, y2: floor, visibility: 'hidden' });
  const dot = svg('circle', { class: 'dot', r: 4, visibility: 'hidden' });
  const readout = el('p', { class: 'readout small', role: 'status' });
  const resting = `${count(viewers, 'viewer')}. Point at the curve, or use the arrow keys, to read it.`;
  readout.textContent = resting;
  let picked = -1;

  function pick(index) {
    picked = Math.max(0, Math.min(seen.length - 1, index));
    for (const mark of [cross, dot]) mark.setAttribute('visibility', 'visible');
    cross.setAttribute('x1', x(picked));
    cross.setAttribute('x2', x(picked));
    dot.setAttribute('cx', x(picked));
    dot.setAttribute('cy', y(seen[picked]));
    readout.replaceChildren(
      el('strong', { text: `${seen[picked]} of ${viewers}` }),
      ` ${viewers === 1 ? 'viewer' : 'viewers'} saw ${clock(picked * seconds)}–${clock((picked + 1) * seconds)} (${percent(seen[picked] / viewers)})`,
    );
  }
  function rest() {
    picked = -1;
    for (const mark of [cross, dot]) mark.setAttribute('visibility', 'hidden');
    readout.textContent = resting;
  }
  const indexAt = (event, node) => {
    const box = node.getBoundingClientRect();
    return Math.floor(((event.clientX - box.left - PAD.left) / plotWidth) * seen.length);
  };

  const picture = svg(
    'svg',
    { class: 'chart', width, height: HEIGHT, viewBox: `0 0 ${width} ${HEIGHT}`, tabindex: 0, role: 'img', 'aria-label': `Curve of how many of the ${count(viewers, 'viewer')} saw each part of the video` },
    ...grid,
    svg('path', { class: 'area', d: `${line} L${PAD.left + plotWidth},${floor} L${PAD.left},${floor} Z` }),
    svg('path', { class: 'line', d: line }),
    cross,
    dot,
    ...times,
  );
  picture.addEventListener('pointermove', (event) => pick(indexAt(event, picture)));
  picture.addEventListener('pointerleave', rest);
  picture.addEventListener('blur', rest);
  picture.addEventListener('click', (event) => seek(Math.max(0, indexAt(event, picture)) * seconds));
  picture.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    pick(picked + (event.key === 'ArrowRight' ? 1 : picked < 0 ? 1 : -1));
  });
  return [picture, readout];
}

/** The same numbers as the curve, for reading without a pointer. */
function table({ seen, viewers, seconds }) {
  const rows = seen.map((n, index) => el('tr', {}, el('td', { text: `${clock(index * seconds)}–${clock((index + 1) * seconds)}` }), el('td', { text: `${n} (${percent(n / viewers)})` })));
  return el(
    'details',
    { class: 'small' },
    el('summary', { text: 'Show the curve as a table' }),
    el('div', { class: 'table-box' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', { text: 'Part of the video' }), el('th', { text: 'Viewers who saw it' }))), el('tbody', {}, ...rows))),
  );
}

function person(entry, duration) {
  return el(
    'li',
    {},
    el('div', { class: 'grow' }, el('div', { text: entry.name || 'Guest' }), el('div', { class: 'muted small', text: ago(entry.at) })),
    el(
      'div',
      { class: 'small watched' },
      el('div', { text: entry.finished ? 'Watched it all' : `Watched ${percent(entry.share)}` }),
      el('div', { class: 'muted', text: `${clock(entry.watchedSeconds)} of ${clock(duration)}` }),
    ),
  );
}

/** How often the video's button was pressed, as a list of one line; empty when the video has no button and never had clicks. */
function buttonLine(cta) {
  if (!cta || (!cta.label && !cta.clicks)) return [];
  const name = cta.label ? `The "${cta.label}" button` : 'The button this video had';
  const text = cta.clicks ? `${name} was clicked ${count(cta.clicks, 'time')} by ${count(cta.people, 'person', 'people')}.` : `${name} has not been clicked yet.`;
  return [el('p', { class: 'small', id: 'cta-clicks', text })];
}

/** page: { id, seek(seconds) }. Returns { open(isOpen) }: call when the tab is shown or hidden. */
export function setUpInsights(page, panel) {
  let data = null;
  let timer = null;
  let drawnWidth = 0;

  function render() {
    if (!data || !panel.clientWidth) return;
    drawnWidth = panel.clientWidth;
    const rule = 'A view counts after 5 seconds of playing. Your own plays are never counted.';
    if (!data.views) {
      panel.replaceChildren(el('h2', { text: 'No views yet' }), el('p', { class: 'muted', text: `Share the link, and the people who watch show up here. ${rule}` }), ...buttonLine(data.cta));
      return;
    }
    panel.replaceChildren(
      el(
        'div',
        { class: 'stats' },
        tile(String(data.views), data.views === 1 ? 'View' : 'Views'),
        tile(String(data.viewers), data.viewers === 1 ? 'Viewer' : 'Viewers'),
        tile(percent(data.averageShare), 'Average watched'),
        tile(percent(data.completionRate), 'Watched it all'),
      ),
      ...buttonLine(data.cta),
      el('h3', { text: 'Who was still watching' }),
      el('p', { class: 'muted small', text: 'The share of viewers who saw each part of the video. Click the curve to jump there.' }),
      ...(data.retention.viewers ? [...chart(data.retention, panel.clientWidth - 2 * parseFloat(getComputedStyle(panel).paddingLeft), page.seek), table(data.retention)] : []),
      el('h3', { text: 'Viewers' }),
      el('ul', { class: 'list people' }, ...data.people.map((entry) => person(entry, data.durationSeconds))),
      el('p', { class: 'muted small', text: rule }),
    );
  }

  async function load() {
    try {
      data = await api('GET', `/videos/${page.id}/insights`);
      // Do not redraw under someone who is reading the curve or the table.
      if (!panel.contains(document.activeElement) && !panel.querySelector('details[open]')) render();
    } catch {
      // The next refresh tries again.
    }
  }

  // The curve is drawn to the panel's width, so it is drawn again when that changes.
  new ResizeObserver(() => panel.clientWidth !== drawnWidth && render()).observe(panel);

  return {
    open(isOpen) {
      if (isOpen === (timer !== null)) return;
      clearInterval(timer);
      timer = null;
      if (!isOpen) return;
      load();
      timer = setInterval(() => !document.hidden && load(), REFRESH_MS);
    },
  };
}
