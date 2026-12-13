// Folders in the library: the row of folders to filter by, with how many
// videos each holds, and making, renaming and deleting them. Deleting a folder
// never deletes videos.
import { $, api, count, el, setState } from './common.js';
import { setUpDialog } from './dialog.js';

/**
 * page: { state: { folder }, showFolder(folder), reload(), say(text, kind) }
 * Uses #folders and the elements of #folder-dialog.
 * Returns { load(), list(), name(id) }.
 */
export function setUpFolders(page) {
  const row = $('folders');
  const dialog = $('folder-dialog');
  const show = setUpDialog(dialog);
  let data = { folders: [], total: 0, unfiled: 0 };
  let shown = '';
  let renaming = null; // the folder the dialog is renaming; null while it makes a new one

  const current = () => data.folders.find((folder) => String(folder.id) === page.state.folder) || null;

  function chip(label, videos, value) {
    return el(
      'button',
      {
        type: 'button',
        class: 'chip',
        id: `folder-${value || 'all'}`,
        'aria-pressed': String(page.state.folder === value),
        'aria-label': `${label}, ${count(videos, 'video')}`,
        onclick: () => page.showFolder(value),
      },
      el('span', { class: 'label', text: label }),
      el('span', { class: 'n', text: String(videos) }),
    );
  }

  function render() {
    const key = JSON.stringify([data, page.state.folder]);
    if (key === shown) return;
    shown = key;
    const held = row.contains(document.activeElement) ? document.activeElement.id : '';
    const chosen = current();
    row.replaceChildren(
      // With no folders there is nothing to choose between.
      ...(data.folders.length ? [chip('All videos', data.total, ''), chip('No folder', data.unfiled, 'none')] : []),
      ...data.folders.map((folder) => chip(folder.name, folder.videos, String(folder.id))),
      el('button', { type: 'button', class: 'btn quiet small', id: 'new-folder', text: 'New folder', 'aria-haspopup': 'dialog', onclick: () => ask(null) }),
      ...(chosen
        ? [
            el('button', { type: 'button', class: 'btn quiet small', id: 'rename-folder', text: 'Rename folder', 'aria-haspopup': 'dialog', onclick: () => ask(chosen) }),
            el('button', { type: 'button', class: 'btn quiet small danger', id: 'delete-folder', text: 'Delete folder', onclick: () => remove(chosen) }),
          ]
        : []),
    );
    if (held) ($(held) || $('folder-all') || $('new-folder')).focus();
  }

  function ask(folder) {
    renaming = folder;
    $('folder-heading').textContent = folder ? 'Rename folder' : 'New folder';
    $('folder-save').textContent = folder ? 'Rename' : 'Create folder';
    $('folder-name').value = folder?.name || '';
    setState($('folder-state'), '');
    show();
    $('folder-name').select();
  }

  async function remove(folder) {
    const kept = folder.videos ? `Its ${count(folder.videos, 'video')} will not be deleted; ${folder.videos === 1 ? 'it goes' : 'they go'} back to "No folder".` : 'It is empty.';
    if (!confirm(`Delete the folder "${folder.name}"? ${kept}`)) return;
    try {
      await api('DELETE', `/folders/${folder.id}`);
      await page.showFolder('');
      page.say(`Folder "${folder.name}" deleted. No videos were deleted.`, 'ok');
    } catch (error) {
      page.say(error.message, 'bad');
    }
  }

  $('folder-close').addEventListener('click', () => dialog.close());
  $('folder-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('folder-name').value;
    try {
      const { folder } = renaming ? await api('PATCH', `/folders/${renaming.id}`, { name }) : await api('POST', '/folders', { name });
      dialog.close();
      await page.reload();
      page.say(renaming ? `Folder renamed to "${folder.name}".` : `Folder "${folder.name}" created. Select videos and choose Move to put them in it.`, 'ok');
    } catch (error) {
      setState($('folder-state'), error.message, 'bad');
    }
  });

  return {
    async load() {
      data = await api('GET', '/folders');
      render();
    },
    list: () => data.folders,
    name: (id) => data.folders.find((folder) => folder.id === id)?.name || 'No folder',
  };
}
