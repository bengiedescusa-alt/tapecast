import { loadSettings, saveSettings } from '../lib/common.js';

const $ = (id) => document.getElementById(id);

function show(node, text, kind) {
  node.textContent = text;
  node.className = `state ${kind || ''}`;
}

async function render() {
  const settings = await loadSettings();
  const signedIn = !!(settings.serverUrl && settings.serverToken);
  $('signed-in').hidden = !signedIn;
  $('sign-in').hidden = signedIn;
  if (signedIn) {
    $('account').textContent = `Signed in to ${settings.serverUrl}${settings.serverUser ? ` as ${settings.serverUser}` : ''}.`;
    $('open-library').href = `${settings.serverUrl}/`;
  } else {
    $('url').value = settings.serverUrl || '';
  }
}

$('sign-in').addEventListener('submit', async (event) => {
  event.preventDefault();
  const serverUrl = $('url').value.trim().replace(/\/+$/, '');
  const status = $('sign-in-result');
  $('submit').disabled = true;
  show(status, 'Signing in…');
  try {
    const response = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('name').value, password: $('password').value, client: 'extension' }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.token) {
      show(status, data?.error || `The server answered ${response.status}.`, 'bad');
      return;
    }
    await saveSettings({ serverUrl, serverToken: data.token, serverUser: data.user?.name || '' });
    $('password').value = '';
    show(status, '');
    await render();
    show($('result'), 'Signed in', 'ok');
  } catch {
    show(status, 'Could not reach a Tapecast server at that address.', 'bad');
  } finally {
    $('submit').disabled = false;
  }
});

$('test').addEventListener('click', async () => {
  const { serverUrl, serverToken } = await loadSettings();
  show($('result'), 'Checking…');
  try {
    const response = await fetch(`${serverUrl}/api/me`, {
      headers: { Authorization: `Bearer ${serverToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 401) return show($('result'), 'You were signed out. Sign out here and sign in again.', 'bad');
    if (!response.ok) return show($('result'), `The server answered ${response.status}`, 'bad');
    return show($('result'), 'Connected', 'ok');
  } catch {
    return show($('result'), 'Could not reach the server', 'bad');
  }
});

$('signout').addEventListener('click', async () => {
  const { serverUrl, serverToken } = await loadSettings();
  // Ending the session on the server is a courtesy; signing out here works even when it is unreachable.
  fetch(`${serverUrl}/api/auth/logout`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${serverToken}` },
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
  await saveSettings({ serverToken: '', serverUser: '' });
  show($('result'), '');
  await render();
});

/** Lists every command with the keys Chrome currently has for it. */
async function renderShortcuts() {
  const rows = [];
  for (const command of await chrome.commands.getAll()) {
    const name = command.name === '_execute_action' ? 'Open Tapecast' : command.description;
    const keys = document.createElement('dd');
    if (command.shortcut) keys.append(Object.assign(document.createElement('code'), { textContent: command.shortcut }));
    else keys.textContent = 'Not set';
    rows.push(Object.assign(document.createElement('dt'), { textContent: name }), keys);
  }
  $('shortcuts').replaceChildren(...rows);
}

$('open-shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
// Shortcuts are changed on another tab; show the new ones when the user comes back.
window.addEventListener('focus', renderShortcuts);

await Promise.all([render(), renderShortcuts()]);
