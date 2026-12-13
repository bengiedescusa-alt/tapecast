// Connects the recorder extension to this server without typing. The
// extension opened this page with its id and a random state; the person
// confirms here, this page asks the server for a one-time code for that
// extension and hands it over, and the extension trades it for its token
// (server/lib/pairing.mjs).
import { $, api, requireSignIn, setState } from './common.js';

const params = new URLSearchParams(location.search);
const extension = params.get('ext') || '';
const state = params.get('state') || '';
// Pages can talk to an extension only when the extension allows their address (localhost and 127.0.0.1).
const runtime = globalThis.chrome?.runtime;

function notice(heading, text) {
  $('ask').hidden = true;
  $('notice').hidden = false;
  $('notice-heading').textContent = heading;
  $('notice-text').textContent = text;
}

/** Hands the code to the extension; resolves with its answer. */
function handOver(code) {
  return new Promise((resolve) => {
    runtime.sendMessage(extension, { type: 'pair', code, state }, (reply) => {
      resolve(runtime.lastError ? { ok: false, error: 'The extension did not answer. Start again from the extension.' } : reply || { ok: false });
    });
  });
}

async function connect() {
  $('connect').disabled = true;
  setState($('result'), 'Connecting…');
  try {
    const { code } = await api('POST', '/pair', { extension });
    const reply = await handOver(code);
    if (!reply.ok) throw new Error(reply.error || 'The extension did not take the connection. Start again from the extension.');
    notice('Extension connected ✓', 'You can record now: click the extension’s button in the browser’s toolbar. This tab closes by itself.');
  } catch (error) {
    setState($('result'), error.message, 'bad');
    $('connect').disabled = false;
  }
}

const user = await requireSignIn();
if (!/^[a-p]{32}$/.test(extension) || !state) {
  notice('Start from the extension', 'Open the recorder extension’s setup page and click Connect to the server on this computer.');
} else if (!runtime?.sendMessage) {
  notice('This page cannot reach the extension', `Open the extension’s settings and sign in there with your name, your password and the address ${location.origin}.`);
} else {
  $('ask-text').textContent = `Recordings from the extension will upload to this server, to the account ${user.name}.`;
  $('ask').hidden = false;
  $('connect').addEventListener('click', connect);
  $('connect').focus();
}
