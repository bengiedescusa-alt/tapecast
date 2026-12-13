// The strip under the player: where along the video people reacted and
// commented. Markers that would overlap are gathered into one.
import { $, clock, count, el } from './common.js';

const SLOT_PX = 26; // room one marker needs

/** page: { video, seek(seconds), duration(): seconds, openComment(id) }. Returns { show(data) }. */
export function setUpStrip(page) {
  const { video } = page;
  const strip = $('strip');
  let data = { comments: [], reactions: { marks: [] } };

  /** Groups things with a time into as many slots as fit the strip's width. */
  function slotted(items) {
    const slots = Math.max(6, Math.floor(strip.clientWidth / SLOT_PX));
    const duration = page.duration();
    const groups = new Map();
    for (const item of items) {
      const slot = Math.min(slots - 1, Math.max(0, Math.floor((item.at / duration) * slots)));
      groups.set(slot, [...(groups.get(slot) || []), item]);
    }
    return [...groups].sort((a, b) => a[0] - b[0]).map(([slot, group]) => ({ left: ((slot + 0.5) / slots) * 100, group }));
  }

  function marker(left, props, ...children) {
    const node = el('button', { type: 'button', tabIndex: -1, ...props }, ...children);
    node.style.left = `${left}%`;
    return node;
  }

  function reactionMarker({ left, group }) {
    const tally = new Map();
    for (const mark of group) tally.set(mark.emoji, (tally.get(mark.emoji) || 0) + 1);
    const [top] = [...tally].sort((a, b) => b[1] - a[1])[0];
    const at = Math.min(...group.map((mark) => mark.at));
    return marker(left, {
      class: 'mark',
      text: top,
      title: `${[...tally.keys()].join(' ')} at ${clock(at)}`,
      'aria-label': `${count(group.length, 'reaction')} at ${clock(at)}`,
      onclick: () => page.seek(at),
    });
  }

  function commentMarker({ left, group }) {
    const first = group[0];
    const label = group.length === 1 ? `Comment by ${first.author} at ${clock(first.at)}` : `${group.length} comments at ${clock(first.at)}`;
    return marker(left, {
      class: 'mark dot',
      text: group.length > 1 ? String(group.length) : '',
      title: label,
      'aria-label': label,
      onclick: () => {
        page.seek(first.at);
        page.openComment(first.id);
      },
    });
  }

  function render() {
    const duration = page.duration();
    if (!duration || !strip.clientWidth) return;
    const timed = data.comments.filter((comment) => comment.at !== null && !comment.deleted).sort((a, b) => a.at - b.at);
    $('strip-reactions').replaceChildren(...slotted(data.reactions.marks).map(reactionMarker));
    $('strip-comments').replaceChildren(...slotted(timed).map(commentMarker));
    $('strip-hint').hidden = timed.length > 0 || data.reactions.marks.length > 0;
    // One stop for the Tab key; the arrow keys move between markers.
    const first = strip.querySelector('.mark');
    if (first) first.tabIndex = 0;
  }

  strip.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    const marks = [...strip.querySelectorAll('.mark')].sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left));
    const next = marks[marks.indexOf(document.activeElement) + (event.key === 'ArrowRight' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    for (const mark of marks) mark.tabIndex = mark === next ? 0 : -1;
    next.focus();
  });

  // Clicking the line under the markers jumps there, like the player's own bar.
  $('strip-track').addEventListener('click', (event) => {
    const box = $('strip-track').getBoundingClientRect();
    if (page.duration()) video.currentTime = ((event.clientX - box.left) / box.width) * page.duration();
  });
  video.addEventListener('timeupdate', () => {
    const duration = page.duration();
    $('strip-played').style.width = duration ? `${Math.min(100, (video.currentTime / duration) * 100)}%` : '0';
  });
  new ResizeObserver(render).observe(strip);

  return {
    show(next) {
      data = next;
      render();
    },
  };
}
