// The dialog that combines videos into one: the order they play in, changed
// with Up and Down, and a title for the new video. The server does the
// joining; the new video's page shows how far along it is.
import { $, api, clock, count, el, setState } from './common.js';
import { setUpDialog } from './dialog.js';

/** Uses the elements of #combine-dialog. Returns { open(videos): shows it for these videos, in this order }. */
export function setUpCombine() {
  const dialog = $('combine-dialog');
  const show = setUpDialog(dialog);
  let clips = [];

  function move(index, step) {
    const clip = clips[index];
    const target = index + step;
    clips.splice(index, 1);
    clips.splice(target, 0, clip);
    render();
    // The focus stays with the video that moved, on the same button while it can still go further.
    const same = $(`clip-${step < 0 ? 'up' : 'down'}-${target}`);
    (same.disabled ? $(`clip-${step < 0 ? 'down' : 'up'}-${target}`) : same).focus();
    setState($('combine-state'), `"${clip.title}" is now number ${target + 1} of ${clips.length}.`);
  }

  function render() {
    $('combine-list').replaceChildren(
      ...clips.map((clip, index) =>
        el(
          'li',
          {},
          el('span', { class: 'what' }, el('span', { class: 'name', text: clip.title }), el('span', { class: 'muted small', text: clock(clip.durationMs / 1000) })),
          el('button', { type: 'button', class: 'btn small', id: `clip-up-${index}`, text: 'Up', 'aria-label': `Move "${clip.title}" up`, disabled: index === 0, onclick: () => move(index, -1) }),
          el('button', { type: 'button', class: 'btn small', id: `clip-down-${index}`, text: 'Down', 'aria-label': `Move "${clip.title}" down`, disabled: index === clips.length - 1, onclick: () => move(index, 1) }),
        ),
      ),
    );
    const total = clips.reduce((sum, clip) => sum + clip.durationMs, 0);
    $('combine-total').textContent = `${count(clips.length, 'video')}, ${clock(total / 1000)} in total.`;
  }

  $('combine-close').addEventListener('click', () => dialog.close());
  $('combine-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('combine-start').disabled = true;
    setState($('combine-state'), 'Starting…');
    try {
      const made = await api('POST', '/videos/combine', { ids: clips.map((clip) => clip.id), title: $('combine-title').value });
      // The new video's page shows the progress, and the video once it is done.
      location.assign(`/v/${made.id}`);
    } catch (error) {
      setState($('combine-state'), error.message, 'bad');
      $('combine-start').disabled = false;
    }
  });

  return {
    open(videos) {
      clips = [...videos];
      $('combine-title').value = '';
      $('combine-start').disabled = false;
      setState($('combine-state'), '');
      render();
      show();
    },
  };
}
