// The reaction buttons under the player and the emoji that float up over it.
import { $, api, el, setState } from './common.js';

const NAMES = { '👍': 'Thumbs up', '❤️': 'Heart', '😂': 'Laughing', '😮': 'Surprised', '🎉': 'Party', '👏': 'Clapping' };
const FLOAT_MS = 2400;
const MAX_AT_ONCE = 4;

/** page: { id, video, view(), talk: { check() } }. Returns { show(data), update() }. */
export function setUpReactions(page) {
  const { id, video } = page;
  const buttons = new Map(); // emoji -> { button, count }
  let marks = [];
  let passed = 0; // playback position up to which reactions have floated
  let shownHint = '';

  function float(emoji) {
    const node = el('span', { class: 'floater', text: emoji });
    node.style.left = `${8 + Math.random() * 84}%`;
    $('floaters').append(node);
    setTimeout(() => node.remove(), FLOAT_MS);
  }

  async function react(emoji) {
    const at = Math.round(video.currentTime * 10) / 10;
    try {
      await api('POST', `/watch/${id}/reactions`, { emoji, at });
      float(emoji);
      passed = Math.max(passed, at); // already shown; do not float it again as playback passes
      setState($('react-state'), '');
      await page.talk.check();
    } catch (error) {
      setState($('react-state'), error.message, 'bad');
    }
  }

  function build(emojis) {
    for (const emoji of emojis) {
      const count = el('span', { class: 'n' });
      const button = el('button', { type: 'button', class: 'react', onclick: () => react(emoji) }, el('span', { class: 'emoji', text: emoji }), count);
      buttons.set(emoji, { button, count });
      $('reactions').append(button);
    }
  }

  // Other people's reactions float up as playback reaches the moment they were made.
  video.addEventListener('timeupdate', () => {
    const now = video.currentTime;
    if (!video.paused && !video.seeking && now > passed && now - passed < 2) {
      marks.filter((mark) => mark.at > passed && mark.at <= now).slice(0, MAX_AT_ONCE).forEach((mark) => float(mark.emoji));
    }
    passed = now;
  });

  function show(data) {
    marks = data.reactions.marks;
    for (const [emoji, { button, count }] of buttons) {
      const n = data.reactions.counts[emoji] || 0;
      count.textContent = n ? String(n) : '';
      button.setAttribute('aria-label', n ? `${NAMES[emoji]}, used ${n} ${n === 1 ? 'time' : 'times'}` : NAMES[emoji]);
      button.title = NAMES[emoji];
    }
  }

  function update() {
    const view = page.view();
    if (!buttons.size) build(view.reactions);
    for (const { button } of buttons.values()) button.disabled = !view.canComment;
    const hint = !view.canComment && view.comments === 'members' ? 'Sign in to react or comment.' : '';
    if (hint !== shownHint) setState($('react-state'), hint);
    shownHint = hint;
  }

  return { show, update };
}
