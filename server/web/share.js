// The Share dialog on the watch page. Everyone gets the link, with or without
// the moment the player is at. The person who recorded the video also chooses
// here who can watch, what viewers may do, the embed code and the button.
import { $, api, clock, copyText, el, setState } from './common.js';
import { setUpDialog } from './dialog.js';

const WIDTHS = [640, 854, 1280];
const FLUID = 'fluid';
const PASSWORD_HINTS = {
  set: 'A password is set. Leave this empty to keep it, or type a new one.',
  unset: 'At least 6 characters. People need it to watch.',
};
const TEAM_HINTS = {
  open: 'Everyone signed in to this server can find it in the library, under Team.',
  password: 'Everyone signed in to this server can find it in the library, under Team, and watch it without the password.',
  private: 'Not for a video that only you can watch.',
};
const EMBED_NOTES = {
  link: '',
  members: 'Only people signed in to this server can watch. The embedded player sends everyone else to this page.',
  password: 'The embedded player asks for the password.',
  private: 'Only you can watch. The embedded player shows nothing to other people.',
};

const attribute = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * page: { id, video, view(): the watch view, refresh(), talk: { check() } }
 * Uses the elements of #share-dialog and the #share button.
 */
export function setUpShare(page) {
  const { id, video } = page;
  const dialog = $('share-dialog');
  const show = setUpDialog(dialog);
  const access = $('share-access');
  let at = 0; // the moment the player was at when the dialog opened

  // ----------------------------------------------------------------- link ---

  function showLink() {
    const start = $('share-at').checked && at >= 1 ? `?t=${Math.floor(at)}` : '';
    $('share-link').value = page.view().link + start;
  }

  $('share-at').addEventListener('change', showLink);
  $('share-link').addEventListener('focus', () => $('share-link').select());
  $('share-copy').addEventListener('click', async () => {
    const ok = await copyText($('share-link').value);
    setState($('share-copy-state'), ok ? 'Link copied' : 'Copying did not work. Select the link and copy it yourself.', ok ? 'ok' : 'bad');
  });

  // ------------------------------------------------------------ who can watch ---

  const picked = () => access.elements.visibility.value;

  function showPasswordRow() {
    $('share-password-row').hidden = picked() !== 'password';
    $('share-password-hint').textContent = page.view().sharing.hasPassword ? PASSWORD_HINTS.set : PASSWORD_HINTS.unset;
  }

  /** A video only its owner can watch cannot be in the team library, so the switch is off and out of reach then. */
  function showTeamRow() {
    const alone = picked() === 'private';
    $('share-team').disabled = alone;
    if (alone) $('share-team').checked = false;
    $('share-team-hint').textContent = alone ? TEAM_HINTS.private : TEAM_HINTS[picked() === 'password' ? 'password' : 'open'];
  }

  access.addEventListener('change', () => {
    showPasswordRow();
    showTeamRow();
  });

  $('share-password-show').addEventListener('click', () => {
    const shown = $('share-password').type === 'text';
    $('share-password').type = shown ? 'password' : 'text';
    $('share-password-show').textContent = shown ? 'Show' : 'Hide';
    $('share-password-show').setAttribute('aria-pressed', String(!shown));
  });

  /** Sends one change of the video's settings and shows how it went. Other parts of the dialog keep what was typed in them. */
  async function save(body, state, done = 'Saved') {
    try {
      await api('PATCH', `/videos/${id}`, body);
      await page.refresh();
      setState(state, done, 'ok');
      return true;
    } catch (error) {
      setState(state, error.message, 'bad');
      return false;
    }
  }

  access.addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = { visibility: picked(), team: $('share-team').checked };
    if (body.visibility === 'password' && $('share-password').value) body.password = $('share-password').value;
    if (!(await save(body, $('share-access-state')))) return;
    $('share-password').value = '';
    showPasswordRow();
    showTeamRow();
    showEmbed();
  });

  // --------------------------------------------------------------- switches ---

  /** The switches as the server has them; after a change that failed this puts them back. */
  function showSwitches() {
    const view = page.view();
    $('share-download').checked = view.sharing.allowDownload;
    $('share-embed').checked = view.sharing.allowEmbed;
    $('comments-setting').value = view.comments;
    showEmbed();
  }

  async function flip(body) {
    await save(body, $('share-switch-state'));
    showSwitches();
  }
  $('share-download').addEventListener('change', () => flip({ allowDownload: $('share-download').checked }));
  $('share-embed').addEventListener('change', () => flip({ allowEmbed: $('share-embed').checked }));
  $('comments-setting').addEventListener('change', async () => {
    await flip({ comments: $('comments-setting').value });
    await page.talk.check();
  });

  // ------------------------------------------------------------------ embed ---

  /** The height that keeps the video's shape at a width. */
  function heightFor(width) {
    const view = page.view();
    const shape = view.width && view.height ? view.width / view.height : 16 / 9;
    return Math.round(width / shape);
  }

  /** The code for another web page. The title is left out of it unless anyone with the link may know it. */
  function embedCode() {
    const view = page.view();
    const size = $('share-embed-size').value;
    const title = view.sharing.visibility === 'link' ? ` title="${attribute(view.title)}"` : '';
    const frame = (rest) => `<iframe src="${attribute(view.embed)}"${title} ${rest} frameborder="0" allow="fullscreen; picture-in-picture" allowfullscreen></iframe>`;
    if (size !== FLUID) return frame(`width="${size}" height="${heightFor(Number(size))}"`);
    const share = heightFor(10000) / 100; // the height as a percentage of the width
    return `<div style="position:relative;padding-bottom:${share}%;height:0;">${frame('style="position:absolute;top:0;left:0;width:100%;height:100%;"')}</div>`;
  }

  function showEmbed() {
    const view = page.view();
    $('share-embed-part').hidden = !view.embed;
    if (!view.embed) return;
    const select = $('share-embed-size');
    const chosen = select.value || String(WIDTHS[0]);
    select.replaceChildren(
      ...WIDTHS.map((width) => el('option', { value: String(width), text: `${width} × ${heightFor(width)}` })),
      el('option', { value: FLUID, text: 'As wide as the page it is on' }),
    );
    select.value = chosen;
    $('share-embed-note').textContent = EMBED_NOTES[view.sharing.visibility];
    $('share-embed-note').hidden = !EMBED_NOTES[view.sharing.visibility];
    $('share-embed-code').value = embedCode();
  }

  $('share-embed-size').addEventListener('change', () => ($('share-embed-code').value = embedCode()));
  $('share-embed-code').addEventListener('focus', () => $('share-embed-code').select());
  $('share-embed-copy').addEventListener('click', async () => {
    const ok = await copyText($('share-embed-code').value);
    setState($('share-embed-state'), ok ? 'Code copied' : 'Copying did not work. Select the code and copy it yourself.', ok ? 'ok' : 'bad');
  });

  // ----------------------------------------------------------------- button ---

  function showCta() {
    const { cta } = page.view();
    $('share-cta-label').value = cta?.label || '';
    $('share-cta-url').value = cta?.url || '';
    $('share-cta-remove').hidden = !cta;
  }

  $('share-cta').addEventListener('submit', async (event) => {
    event.preventDefault();
    const cta = { label: $('share-cta-label').value, url: $('share-cta-url').value };
    if (await save({ cta }, $('share-cta-state'), 'Button saved')) showCta();
  });
  $('share-cta-remove').addEventListener('click', async () => {
    if (await save({ cta: { label: '', url: '' } }, $('share-cta-state'), 'Button removed')) showCta();
  });

  // ----------------------------------------------------------------- dialog ---

  /** Puts the video's current settings into the dialog, when it opens. */
  function fill() {
    const view = page.view();
    $('share-at-row').hidden = at < 1;
    $('share-at-text').textContent = `Start at ${clock(at)}`;
    showLink();
    $('share-owner').hidden = !view.isOwner;
    if (!view.isOwner) return;
    access.elements.visibility.value = view.sharing.visibility;
    $('share-team').checked = view.library.team;
    showPasswordRow();
    showTeamRow();
    showSwitches();
    showCta();
  }

  function open() {
    at = video.currentTime || 0;
    $('share-at').checked = false;
    $('share-password').value = '';
    for (const state of dialog.querySelectorAll('.state')) setState(state, '');
    fill();
    show();
  }

  $('share').addEventListener('click', open);
  $('share-close').addEventListener('click', () => dialog.close());
}
