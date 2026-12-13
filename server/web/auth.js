// Sign in, first-run setup and joining from an invite link share one form.
import { $, api, pageOnThisSite, setState, workspaceName } from './common.js';

const path = location.pathname;
const params = new URLSearchParams(location.search);
const mode = path === '/setup' ? 'setup' : path.startsWith('/join/') ? 'join' : 'login';
const code = mode === 'setup' ? params.get('code') || '' : mode === 'join' ? decodeURIComponent(path.slice(6)) : '';

function notice(heading, text) {
  $('form').hidden = true;
  $('notice').hidden = false;
  $('notice-heading').textContent = heading;
  $('notice-text').textContent = text;
}

/** Only ever go back to a page on this site. */
const nextPage = () => pageOnThisSite(params.get('next'), location.origin);

const COPY = {
  login: { heading: 'Sign in', lead: '', submit: 'Sign in', working: 'Signing in…' },
  setup: {
    heading: 'Create the owner account',
    lead: 'This is the first account on this server. It can invite other people.',
    submit: 'Create account',
    working: 'Creating…',
  },
  join: { heading: 'Join', lead: 'Pick a name and a password for your account.', submit: 'Create account', working: 'Creating…' },
};

async function start() {
  const state = await api('GET', '/state');
  if (mode === 'login' && state.setupNeeded) return location.replace('/setup');
  if (mode === 'login' && state.user) return location.replace(nextPage());
  if (mode === 'setup' && !state.setupNeeded) return location.replace('/login');
  if (mode === 'setup' && !code) {
    return notice('Open the setup link', 'When the server starts for the first time it prints a setup link in its terminal window. Open that link to create the owner account.');
  }
  if (mode === 'join' && !(await api('GET', `/invites/${encodeURIComponent(code)}`)).valid) {
    return notice('This invite has expired', 'Invite links work once and for seven days. Ask for a new one.');
  }

  const copy = COPY[mode];
  document.title = `${copy.heading} · ${workspaceName()}`;
  $('heading').textContent = copy.heading;
  $('lead').textContent = copy.lead;
  $('lead').hidden = !copy.lead;
  $('submit').textContent = copy.submit;
  $('password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('password-hint').hidden = mode === 'login';
  $('form').hidden = false;
  $('name').focus();

  $('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const body = { name: $('name').value, password: $('password').value, code };
    $('submit').disabled = true;
    setState($('result'), copy.working);
    try {
      if (mode === 'login') await api('POST', '/auth/login', body);
      else await api('POST', mode === 'setup' ? '/setup' : '/join', body);
      location.replace(mode === 'login' ? nextPage() : '/');
    } catch (error) {
      setState($('result'), error.message, 'bad');
      $('submit').disabled = false;
    }
  });
  return undefined;
}

start().catch((error) => notice('Something went wrong', error.message));
