import { showActivityLink } from './activity.js';
import { textOn } from './colors.js';
import { $, api, copyButton, el, pageTitle, requireSignIn, setState } from './common.js';
import { showExtension } from './start.js';
import { languageName } from './languages.js';

const user = await requireSignIn();
$('who').textContent = user.name;
showActivityLink();
$('signout').addEventListener('click', async () => {
  await api('POST', '/auth/logout');
  location.replace('/login');
});

$('address').value = location.origin;
showExtension($('extension-state'));
copyButton($('copy-address'), () => $('address').value);
copyButton($('copy-invite'), () => $('invite-link').value);

const system = await api('GET', '/system');
const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(system.shareBase);
$('sharing-text').textContent = local
  ? `Links start with ${system.shareBase}, which only opens on this computer. To share with people elsewhere, give the server an address they can reach and start it with PUBLIC_URL set to that address. The README explains how, including a free tunnel.`
  : `Links start with ${system.shareBase}. At first, anyone who has a video's link can watch it, without an account. Each video's Share dialog can keep it to members, put a password on it, or make it private.`;

// ------------------------------------------------------------ team library ---

const { settings } = await api('GET', '/me');
$('team-default').checked = settings.teamDefault;
$('team-default').addEventListener('change', async () => {
  const wanted = $('team-default').checked;
  try {
    await api('PATCH', '/me', { teamDefault: wanted });
    setState($('team-state'), wanted ? 'Saved. Your new videos will be in the team library.' : 'Saved. Your new videos will not be in the team library.', 'ok');
  } catch (error) {
    $('team-default').checked = !wanted;
    setState($('team-state'), error.message, 'bad');
  }
});

// --------------------------------------------------------------- workspace ---

// The colour app.css uses when the workspace has none of its own.
const STANDARD_ACCENT = '#e8492a';
let accent = null; // the colour chosen in the form; null for the standard one

/** The header, the colours and the title of this page follow a saved change at once. */
function showBrand(space) {
  document.querySelector('link[href^="/assets/brand.css"]').href = space.stylesheet;
  document.querySelector('meta[name="application-name"]').content = space.name;
  document.title = pageTitle('Settings', space.name);
  // The same as the server puts in every page: the logo, the name, or a plain icon.
  const brand = document.querySelector('.top .brand');
  if (space.logo) brand.replaceChildren(el('img', { class: 'logo', src: space.logo, alt: space.name || 'Home' }));
  else if (space.name) brand.replaceChildren(el('img', { src: '/assets/icon.png', alt: '' }), space.name);
  else brand.replaceChildren(el('img', { src: '/assets/icon.png', alt: 'Home' }));
  $('ws-logo').hidden = !space.logo;
  if (space.logo) $('ws-logo').src = space.logo;
  $('ws-logo-none').hidden = !!space.logo;
  $('ws-logo-remove').hidden = !space.logo;
}

/** The sample button shows the colour with the text colour it will get. */
function showAccent(value) {
  accent = value;
  $('ws-accent').value = value || STANDARD_ACCENT;
  // The standard colour keeps the page's own text colours, light or dark.
  for (const [name, colour] of [['--accent', value], ['--accent-text', value && textOn(value)]]) {
    if (value) $('ws-sample').style.setProperty(name, colour);
    else $('ws-sample').style.removeProperty(name);
  }
  $('ws-accent-reset').hidden = !value;
}

function fillWorkspace(space) {
  $('ws-name').value = space.name;
  showAccent(space.accent);
  $('ws-visibility').value = space.defaults.visibility;
  $('ws-comments').value = space.defaults.comments;
  $('ws-download').checked = space.defaults.allowDownload;
  $('ws-embed').checked = space.defaults.allowEmbed;
  showBrand(space);
}

async function setUpWorkspace() {
  $('workspace').hidden = false;
  fillWorkspace(await api('GET', '/workspace'));
  $('ws-accent').addEventListener('input', () => showAccent($('ws-accent').value));
  $('ws-accent-reset').addEventListener('click', () => {
    showAccent(null);
    $('ws-accent').focus();
  });
  $('workspace').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const space = await api('PATCH', '/workspace', {
        name: $('ws-name').value,
        accent,
        defaults: {
          visibility: $('ws-visibility').value,
          comments: $('ws-comments').value,
          allowDownload: $('ws-download').checked,
          allowEmbed: $('ws-embed').checked,
        },
      });
      fillWorkspace(space);
      setState($('ws-state'), 'Saved', 'ok');
    } catch (error) {
      setState($('ws-state'), error.message, 'bad');
    }
  });
  $('ws-logo-upload').addEventListener('click', () => $('ws-logo-file').click());
  $('ws-logo-file').addEventListener('change', async () => {
    const [file] = $('ws-logo-file').files;
    $('ws-logo-file').value = '';
    if (!file) return;
    setState($('ws-logo-state'), 'Uploading…');
    try {
      showBrand(await api('PUT', '/workspace/logo', file));
      setState($('ws-logo-state'), 'Logo saved', 'ok');
    } catch (error) {
      setState($('ws-logo-state'), error.message, 'bad');
    }
  });
  $('ws-logo-remove').addEventListener('click', async () => {
    try {
      showBrand(await api('DELETE', '/workspace/logo'));
      setState($('ws-logo-state'), 'Logo removed', 'ok');
      $('ws-logo-upload').focus();
    } catch (error) {
      setState($('ws-logo-state'), error.message, 'bad');
    }
  });
}

if (user.role === 'owner') await setUpWorkspace();

// ------------------------------------------------------------------ people ---

async function loadMembers() {
  const { members } = await api('GET', '/members');
  $('members').replaceChildren(
    ...members.map((member) =>
      el(
        'li',
        {},
        el('div', { class: 'grow' }, el('div', { text: member.name }), el('div', {
          class: 'muted small',
          text: `${member.role === 'owner' ? 'Owner' : 'Member'} · ${member.videos} ${member.videos === 1 ? 'video' : 'videos'}`,
        })),
        member.role !== 'owner' &&
          el('button', {
            class: 'btn small danger',
            type: 'button',
            text: 'Remove',
            onclick: async () => {
              if (!confirm(`Remove ${member.name}? They can no longer sign in. Their videos move to your library so shared links keep working, and comments they wrote stay under their name.`)) return;
              try {
                await api('DELETE', `/members/${member.id}`);
                await loadMembers();
              } catch (error) {
                setState($('people-state'), error.message, 'bad');
              }
            },
          }),
      ),
    ),
  );
}

if (user.role === 'owner') {
  $('people').hidden = false;
  $('invite').addEventListener('click', async () => {
    try {
      const invite = await api('POST', '/invites');
      $('invite-link').value = invite.url;
      $('invite-box').hidden = false;
    } catch (error) {
      setState($('people-state'), error.message, 'bad');
    }
  });
  await loadMembers();
}

// ---------------------------------------------------------------- password ---

$('password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api('POST', '/me/password', { current: $('current').value, next: $('next').value });
    $('password-form').reset();
    setState($('password-state'), 'Password changed', 'ok');
  } catch (error) {
    setState($('password-state'), error.message, 'bad');
  }
});

// ------------------------------------------------------------------ system ---

/** How the server picks the language of transcripts, in words. */
const spokenLanguage = (setting) => (setting === 'auto' ? 'language heard in each video' : `language ${languageName(setting) || `"${setting}"`}`);

if (user.role === 'owner') {
  const fact = (label, value) => [el('dt', { text: label }), el('dd', { text: value })];
  $('system').hidden = false;
  $('facts').replaceChildren(
    ...fact('MP4 and editing', system.ffmpeg ? `On (${system.ffmpegVersion.replace(/ Copyright.*/, '')})` : 'Off: ffmpeg was not found'),
    ...fact(
      'Transcripts',
      system.speech ? `On, ${system.speechModel}, ${spokenLanguage(system.speechLanguage)}` : system.aiEnabled ? 'Off: the speech package is not installed' : 'Turned off',
    ),
    ...fact(
      'Titles and summaries',
      system.language ? `On, ${system.languageModel}` : system.aiEnabled ? 'Off: the language model package is not installed' : 'Turned off',
    ),
    ...fact('Where AI runs', 'On this computer. Nothing is sent to an outside service.'),
    ...fact(
      'Camera over other apps',
      system.desktopBubble.available ? 'On, as a round bubble when the whole screen is shared' : `Off: ${system.desktopBubble.reason}${system.desktopBubble.lastError ? ` (${system.desktopBubble.lastError})` : ''}`,
    ),
  );
}
