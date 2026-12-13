// Picking several of your own videos in the library, to move them to a
// folder, delete them, or combine them into one new video.
import { $, api, count, el } from './common.js';
import { setUpCombine } from './combine.js';

/**
 * page: { videos(): the list showing, state: { tab }, reload(), say(text, kind) }
 * folders: { list(), name(id) }
 * Uses the elements of #bulk. Returns { box(video): the checkbox for a card, update() }.
 */
export function setUpSelection(page, folders) {
  const picked = new Set();
  const combine = setUpCombine();
  let listed = '';

  const pickedVideos = () => page.videos().filter((video) => picked.has(video.id));

  function showMoveTargets() {
    const key = JSON.stringify(folders.list());
    if (key === listed) return;
    listed = key;
    const chosen = $('move-to').value;
    $('move-to').replaceChildren(
      el('option', { value: '', text: 'No folder' }),
      ...folders.list().map((folder) => el('option', { value: String(folder.id), text: folder.name })),
    );
    if ([...$('move-to').options].some((option) => option.value === chosen)) $('move-to').value = chosen;
  }

  /** Brings the bar in line with what is picked and what is showing. Call after every change of either. */
  function update() {
    const showing = new Set(page.videos().map((video) => video.id));
    for (const id of picked) if (!showing.has(id)) picked.delete(id);
    $('bulk').hidden = page.state.tab !== 'mine' || showing.size === 0;
    $('bulk-actions').hidden = picked.size === 0;
    $('picked-count').textContent = picked.size ? `${picked.size} selected` : '';
    $('select-all').checked = picked.size > 0 && picked.size === showing.size;
    $('select-all').indeterminate = picked.size > 0 && picked.size < showing.size;
    showMoveTargets();
  }

  function box(video) {
    const input = el('input', {
      type: 'checkbox',
      id: `pick-${video.id}`,
      checked: picked.has(video.id),
      'aria-label': `Select ${video.title}`,
      onchange: () => {
        if (input.checked) picked.add(video.id);
        else picked.delete(video.id);
        update();
      },
    });
    return el('label', { class: 'pick' }, input);
  }

  $('select-all').addEventListener('change', () => {
    const all = $('select-all').checked;
    for (const video of page.videos()) {
      if (all) picked.add(video.id);
      else picked.delete(video.id);
      $(`pick-${video.id}`).checked = all;
    }
    update();
  });

  /** Runs one change to the picked videos, then shows the list as it is afterwards. */
  async function change(request, done) {
    try {
      await request();
      picked.clear();
      await page.reload();
      page.say(done, 'ok');
    } catch (error) {
      page.say(error.message, 'bad');
    }
  }

  $('move').addEventListener('click', () => {
    const ids = [...picked];
    const folderId = $('move-to').value ? Number($('move-to').value) : null;
    const out = ids.length === 1 ? 'out of its folder' : 'out of their folders';
    change(() => api('POST', '/videos/move', { ids, folderId }), `${count(ids.length, 'video')} moved ${folderId === null ? out : `to "${folders.name(folderId)}"`}.`);
  });

  $('delete-selected').addEventListener('click', () => {
    const ids = [...picked];
    const links = ids.length === 1 ? 'Its link' : 'Their links';
    if (!confirm(`Delete ${count(ids.length, 'video')}? ${links} will stop working. This cannot be undone.`)) return;
    change(() => api('POST', '/videos/delete', { ids }), `${count(ids.length, 'video')} deleted.`);
  });

  $('combine').addEventListener('click', () => {
    // Oldest first: parts recorded one after the other come out in the order they were made.
    const clips = pickedVideos().sort((a, b) => a.createdAt - b.createdAt);
    const unready = clips.find((video) => video.status !== 'ready');
    if (clips.length < 2) return page.say('Select at least two videos to combine.', 'bad');
    if (unready?.status === 'failed') return page.say(`"${unready.title}" could not be made, so it cannot be combined.`, 'bad');
    if (unready) return page.say(`"${unready.title}" is not ready yet. Combine when it has finished processing.`, 'bad');
    page.say('');
    return combine.open(clips);
  });

  return { box, update };
}
