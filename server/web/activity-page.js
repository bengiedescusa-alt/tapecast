// The Activity page: what happened on your videos and replies to your comments.
import { $, ago, api, clock, el, pageTitle, requireSignIn, setState } from './common.js';

const user = await requireSignIn();
$('who').textContent = user.name;
$('signout').addEventListener('click', async () => {
  await api('POST', '/auth/logout');
  location.replace('/login');
});

/** What happened, as a sentence around the video's title. */
function sentence(item) {
  const who = item.guest && item.kind !== 'comment' && item.kind !== 'reply' ? 'A guest' : item.actor;
  const guest = item.guest && who === item.actor ? ' (guest)' : '';
  const title = el('strong', { text: item.title });
  if (item.kind === 'comment') return [`${who}${guest} commented on `, title];
  if (item.kind === 'reply') return [`${who}${guest} replied to your comment on `, title];
  if (item.kind === 'reaction') return [`${who} reacted ${item.detail} to `, title, item.count > 1 ? ` (${item.count} reactions)` : ''];
  if (item.kind === 'finished') return [`${who} watched `, title, ' to the end'];
  return [`${who} watched `, title];
}

function link(item) {
  const params = new URLSearchParams();
  if (item.at !== null) params.set('t', String(Math.floor(item.at)));
  if (item.commentId) params.set('comment', String(item.commentId));
  const query = params.toString();
  return `/v/${item.videoId}${query ? `?${query}` : ''}`;
}

function row(item) {
  const spoken = item.kind === 'comment' || item.kind === 'reply';
  const details = [item.at !== null ? `At ${clock(item.at)}` : null, ago(item.createdAt)].filter(Boolean).join(' · ');
  return el(
    'li',
    {},
    el(
      'a',
      {
        class: `item${item.read ? '' : ' unread'}`,
        href: link(item),
        // Opening an item reads it; keepalive lets the request finish while the page changes.
        onclick: () => item.read || fetch('/api/activity/read', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: item.id }) }),
      },
      el('span', { class: 'what' }, ...sentence(item), !item.read && el('span', { class: 'new', text: 'New' })),
      spoken && item.detail && el('span', { class: 'quote', text: item.detail }),
      el('span', { class: 'muted small', text: details }),
    ),
  );
}

async function load() {
  const { items, unread } = await api('GET', '/activity');
  $('feed').replaceChildren(...items.map(row));
  $('empty').hidden = items.length > 0;
  $('read-all').hidden = unread === 0;
  document.title = pageTitle(unread ? `Activity (${unread})` : 'Activity');
  return items;
}

let items = await load();

$('read-all').addEventListener('click', async () => {
  try {
    // Only what is on the page is marked, not something that arrived a moment ago.
    await api('POST', '/activity/read', { upTo: Math.max(...items.map((item) => item.id)) });
    setState($('state'), '');
    items = await load();
  } catch (error) {
    setState($('state'), error.message, 'bad');
  }
});

document.addEventListener('visibilitychange', async () => {
  if (!document.hidden) items = await load().catch(() => items);
});
