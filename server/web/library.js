// The library page: the signed-in person's own videos and the team library,
// with search and sorting. Folders, picking several videos and combining them
// live in their own files.
import { showActivityLink } from './activity.js';
import { $, api, clock, count, day, el, requireSignIn, setState } from './common.js';
import { setUpFolders } from './folders.js';
import { setUpSelection } from './selection.js';
import { setUpUpload } from './upload.js';

const user = await requireSignIn();
$('who').textContent = user.name;
showActivityLink();
$('signout').addEventListener('click', async () => {
  await api('POST', '/auth/logout');
  location.replace('/login');
});

const TABS = ['mine', 'team'];
const HEADINGS = { mine: 'Your videos', team: 'Team library' };
const SORTS = ['newest', 'oldest', 'views', 'title'];
// Shown on a card unless anyone with the link can watch, which is the usual case.
const WHO_CAN_WATCH = { members: 'Members only', password: 'Password', private: 'Private' };
const BADGES = { processing: 'Processing', failed: 'Could not be made' };

// What is showing is kept in the address, so a reload or a shared link opens the same list.
const asked = new URLSearchParams(location.search);
const state = {
  tab: asked.get('tab') === 'team' ? 'team' : 'mine',
  query: asked.get('q') || '',
  sort: SORTS.includes(asked.get('sort')) ? asked.get('sort') : 'newest',
  folder: asked.get('folder') || '', // '' for all videos, 'none', or a folder's id
};

let videos = [];
let shown = ''; // what the grid holds, so that it is only rebuilt when something changed
let loads = 0;
let timer = null;

const page = {
  state,
  videos: () => videos,
  reload: () => load(),
  say: (text, kind) => setState($('library-state'), text, kind),
  showFolder(folder) {
    state.folder = folder;
    return load();
  },
};
const folders = setUpFolders(page);
const selection = setUpSelection(page, folders);
setUpUpload(page);

// ------------------------------------------------------------------- cards ---

function tile(video) {
  const mine = state.tab === 'mine';
  const link = `/v/${video.id}`;
  const badge = BADGES[video.status] || (video.working ? 'AI working' : '');
  // The picture is a second way to open the video; the title below is the link that keyboards and screen readers get.
  const shot = el('a', { class: 'shot', href: link, tabIndex: -1, 'aria-hidden': 'true' });
  if (video.status === 'ready') {
    const image = el('img', { src: video.thumb, alt: '', loading: 'lazy' });
    image.addEventListener('error', () => image.remove());
    shot.append(image);
  }
  if (video.durationMs) shot.append(el('span', { class: 'length', text: clock(video.durationMs / 1000) }));
  if (badge) shot.append(el('span', { class: 'badge', text: badge }));
  const details = mine
    ? [day(video.createdAt), count(video.views, 'view'), count(video.comments, 'comment'), WHO_CAN_WATCH[video.visibility], video.team && 'Team library']
    : [video.owner, day(video.createdAt)];
  return el(
    'div',
    { class: 'tile' },
    el('div', { class: 'frame' }, shot, mine && selection.box(video)),
    el('a', { class: 'name', id: `open-${video.id}`, href: link, text: video.title }),
    el('div', { class: 'muted small', text: details.filter(Boolean).join(' · ') }),
  );
}

function showEmpty() {
  $('empty').hidden = videos.length > 0;
  if (videos.length) return;
  const team = state.tab === 'team';
  let heading = team ? 'Nothing in the team library yet' : 'No videos yet';
  let text = team
    ? 'A video shows up here when the person who recorded it turns on "Show in team library" in its Share dialog. Settings has a switch to list all your new videos.'
    : 'Record with the Tapecast extension, or upload a video file from your computer, and your videos appear here, each with a link you can share.';
  // A search made while a folder is chosen looks in that folder only, and says so.
  const inFolder = !team && !!state.folder;
  if (state.query && inFolder) {
    heading = state.folder === 'none' ? 'Nothing outside your folders matches that search' : `Nothing in "${folders.name(Number(state.folder))}" matches that search`;
    text = state.folder === 'none' ? 'Search looked only at videos that are in no folder.' : 'Search looked only in this folder.';
  } else if (state.query) {
    heading = 'Nothing matches that search';
    text = team ? 'Search looks in titles, summaries and everything said in the videos of the team library.' : 'Search looks in titles, summaries and everything said in your videos.';
  } else if (!team && state.folder) {
    heading = state.folder === 'none' ? 'Every video is in a folder' : 'This folder is empty';
    text = 'To put videos in a folder, select them under All videos and choose Move.';
  }
  $('empty-heading').textContent = heading;
  $('empty-text').textContent = text;
  $('empty-action').hidden = team || !!state.query || !!state.folder;
  $('empty-search-all').hidden = !(state.query && inFolder);
}

$('empty-search-all').addEventListener('click', async () => {
  await page.showFolder('');
  $('search').focus(); // the button is gone once there are results
});

function showTabs() {
  for (const name of TABS) {
    $(`tab-${name}`).setAttribute('aria-selected', String(name === state.tab));
    $(`tab-${name}`).tabIndex = name === state.tab ? 0 : -1;
  }
  $('heading').textContent = HEADINGS[state.tab];
  $('grid').setAttribute('aria-labelledby', `tab-${state.tab}`);
  // Only the person who recorded a video sees how often it was watched, so the team library cannot be sorted by that.
  $('sort-views').hidden = state.tab === 'team';
  $('sort-views').disabled = state.tab === 'team';
  $('sort').value = state.sort;
  $('folders').hidden = state.tab === 'team';
}

function render() {
  const key = JSON.stringify([state.tab, videos]);
  if (key !== shown) {
    shown = key;
    // Rebuilding the cards must not take the focus away from someone who is moving through them.
    const held = $('grid').contains(document.activeElement) ? document.activeElement.id : '';
    $('grid').replaceChildren(...videos.map(tile));
    if (held) $(held)?.focus();
  }
  showTabs();
  showEmpty();
  selection.update();
}

// ----------------------------------------------------------------- loading ---

function remember() {
  const query = new URLSearchParams();
  if (state.tab === 'team') query.set('tab', 'team');
  if (state.query) query.set('q', state.query);
  if (state.sort !== 'newest') query.set('sort', state.sort);
  if (state.tab === 'mine' && state.folder) query.set('folder', state.folder);
  const text = query.toString();
  history.replaceState(null, '', text ? `/?${text}` : '/');
}

async function load() {
  clearTimeout(timer);
  loads += 1;
  const turn = loads;
  remember();
  const query = new URLSearchParams({ q: state.query, sort: state.sort });
  if (state.tab === 'team') query.set('scope', 'team');
  else if (state.folder) query.set('folder', state.folder);
  let answer = null;
  try {
    [answer] = await Promise.all([api('GET', `/videos?${query}`), state.tab === 'mine' ? folders.load() : null]);
  } catch (error) {
    if (turn !== loads) return;
    // A folder named in the address may have been deleted since; all videos show instead.
    if (error.status === 404 && state.folder) {
      await page.showFolder('');
      return;
    }
    page.say(error.message, 'bad');
    return;
  }
  // A newer request is on its way; its answer is the one to show.
  if (turn !== loads) return;
  videos = answer.videos;
  render();
  // Keep refreshing while something is still being processed.
  if (videos.some((video) => video.status === 'processing' || video.working)) timer = setTimeout(load, 4000);
}

// ---------------------------------------------------------------- controls ---

function showTab(name) {
  state.tab = name;
  if (name === 'team' && state.sort === 'views') state.sort = 'newest';
  page.say('');
  showTabs();
  load();
}

for (const name of TABS) $(`tab-${name}`).addEventListener('click', () => showTab(name));
// Left and right arrows move between tabs, as people expect from a tab list.
$('tab-mine').parentElement.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  const next = TABS[TABS.indexOf(state.tab) + (event.key === 'ArrowRight' ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  showTab(next);
  $(`tab-${next}`).focus();
});

$('sort').addEventListener('change', () => {
  state.sort = $('sort').value;
  load();
});

let debounce = null;
$('search').value = state.query;
$('search').addEventListener('input', () => {
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    state.query = $('search').value.trim();
    load();
  }, 200);
});

showTabs();
load();
