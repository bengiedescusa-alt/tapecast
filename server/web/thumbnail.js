// The owner's choice of thumbnail: the frame the player shows, a picture of
// their own, or back to the one picked automatically.
import { $, api, clock, setState } from './common.js';

const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const TEXTS = {
  auto: 'Picked automatically from the video. It is picked again when you edit the video.',
  custom: 'You chose this thumbnail. It stays when you edit the video.',
};

/**
 * page: { id, video, view(): the watch view, refresh() }
 * Uses the elements of #thumb-edit. Returns { update() } to call with every new view.
 */
export function setUpThumbnail(page) {
  const { id, video } = page;
  const state = $('thumb-state');
  const buttons = [$('thumb-frame'), $('thumb-upload'), $('thumb-auto')];

  /** Runs one change, with the buttons off meanwhile so two cannot cross. */
  async function change(working, done, request) {
    for (const button of buttons) button.disabled = true;
    setState(state, working);
    try {
      await request();
      await page.refresh();
      setState(state, done, 'ok');
    } catch (error) {
      setState(state, error.message, 'bad');
    }
    for (const button of buttons) button.disabled = false;
  }

  $('thumb-frame').addEventListener('click', () => {
    const at = Math.round(video.currentTime * 100) / 100;
    change('Taking the picture…', `Now showing the frame at ${clock(at)}`, () => api('POST', `/videos/${id}/thumbnail`, { at }));
  });

  $('thumb-upload').addEventListener('click', () => $('thumb-file').click());
  $('thumb-file').addEventListener('change', () => {
    const [file] = $('thumb-file').files;
    $('thumb-file').value = ''; // so that choosing the same file again counts as a change
    if (!file) return undefined;
    if (!TYPES.includes(file.type)) return setState(state, 'Choose a JPEG, PNG or WebP picture.', 'bad');
    if (file.size > MAX_BYTES) return setState(state, 'Pictures can be at most 5 MB.', 'bad');
    return change('Uploading…', 'Now showing your picture', () => api('POST', `/videos/${id}/thumbnail`, file));
  });

  $('thumb-auto').addEventListener('click', () => {
    change('Putting it back…', 'Back to the automatic thumbnail', () => api('DELETE', `/videos/${id}/thumbnail`));
  });

  return {
    update() {
      const view = page.view();
      const custom = !!view.sharing?.customThumbnail;
      $('thumb-edit').hidden = !view.poster;
      if (view.poster && $('thumb-now').getAttribute('src') !== view.poster) $('thumb-now').src = view.poster;
      $('thumb-text').textContent = custom ? TEXTS.custom : TEXTS.auto;
      $('thumb-auto').hidden = !custom;
    },
  };
}
