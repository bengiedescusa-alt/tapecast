// The embedded player: what another website shows in a frame. Just the video
// with its captions, a title that opens the watch page, chapters, the button
// when the video ends, and the password form when one is needed. No comments.
import { $, clock, el, parseStart } from './common.js';
import { setUpCta } from './cta.js';
import { fetchWatch, showGate } from './gate.js';
import { setUpPlayer } from './player.js';
import { trackViewing } from './tracker.js';

const id = location.pathname.split('/')[2];
const video = $('video');
const watchUrl = `${location.origin}/v/${id}`;
const RETRY_MS = 5000;

let view = null;
let viewToken = null;
let timer = null;
let listed = '';

const player = setUpPlayer(video, {
  startAt: parseStart(new URLSearchParams(location.search).get('t')),
  rate: () => 1,
  renew: () => refresh(),
});
const cta = setUpCta({ id, video, token: () => viewToken });

// Plays inside a frame are counted like any other; the token works where cookies are not sent.
trackViewing(video, id, {
  token: () => (view && !view.isOwner ? viewToken : null),
  replace: (token) => token && (viewToken = token),
  renew: async () => {
    viewToken = null;
    await refresh();
  },
});

// The title bar steps aside while the video plays, so it does not cover the picture.
for (const name of ['play', 'pause', 'ended']) video.addEventListener(name, () => $('top').classList.toggle('away', !video.paused && !video.ended));

$('chapters').addEventListener('change', () => {
  const start = Number($('chapters').value);
  $('chapters').value = '';
  if (!Number.isFinite(start)) return;
  video.currentTime = start;
  video.play().catch(() => {});
});

function showChapters() {
  const key = JSON.stringify(view.chapters);
  if (key === listed) return;
  listed = key;
  $('chapters').replaceChildren(
    el('option', { value: '', text: 'Chapters' }),
    ...view.chapters.map((chapter) => el('option', { value: String(chapter.start), text: `${clock(chapter.start)} ${chapter.title}` })),
  );
  $('chapters').hidden = view.chapters.length === 0;
}

const NOTHING_TO_PLAY = { processing: 'This video is not ready yet', failed: 'This video could not be made' };

/** In place of the player, for a video joined from clips that has no file to play. */
function showNothing() {
  $('player').hidden = true;
  $('gate').replaceChildren(el('section', { class: 'card gate-card' }, el('h1', { text: NOTHING_TO_PLAY[view.status] || NOTHING_TO_PLAY.processing })));
  $('gate').hidden = false;
}

function render() {
  if (!view.sources.mp4 && !view.sources.webm) return showNothing();
  document.title = view.title;
  $('title').textContent = view.title;
  $('title').href = view.link;
  showChapters();
  player.show(view);
  cta.show(view.cta);
  $('gate').hidden = true;
  $('player').hidden = false;
  return undefined;
}

async function refresh() {
  clearTimeout(timer);
  let answer = null;
  try {
    answer = await fetchWatch(id, '?embed=1');
  } catch (error) {
    if (error.status === 404) {
      video.pause();
      $('player').hidden = true;
      $('gate').replaceChildren(el('section', { class: 'card gate-card' }, el('h1', { text: 'This video does not exist, or was deleted' })));
      $('gate').hidden = false;
      return;
    }
    timer = setTimeout(refresh, RETRY_MS);
    return;
  }
  if (!answer.view) {
    video.pause();
    $('player').hidden = true;
    showGate($('gate'), { id, access: answer.access, me: answer.me, onOpen: refresh, watchUrl });
    return;
  }
  view = answer.view;
  viewToken ||= view.viewToken;
  render();
  // The better file, the captions and the chapters arrive while a new recording is still being worked on.
  const working = !['ready', 'failed'].includes(view.status) || Object.values(view.steps).some((step) => step.state === 'waiting' || step.state === 'running');
  if (working) timer = setTimeout(refresh, RETRY_MS);
}

refresh();
