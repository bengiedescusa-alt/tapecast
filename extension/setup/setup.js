const $ = (id) => document.getElementById(id);
const ALL_SITES = { origins: ['<all_urls>'] };

async function permissionState(name) {
  try {
    return (await navigator.permissions.query({ name })).state;
  } catch {
    return 'prompt';
  }
}

function show(element, text, kind) {
  element.textContent = text;
  element.className = `state ${kind || ''}`;
}

async function refresh() {
  const [camera, microphone, sites] = await Promise.all([
    permissionState('camera'),
    permissionState('microphone'),
    chrome.permissions.contains(ALL_SITES),
  ]);
  if (camera === 'granted' && microphone === 'granted') show($('media-state'), 'Allowed', 'ok');
  else if (camera === 'denied' || microphone === 'denied') {
    const blocked = [camera === 'denied' && 'camera', microphone === 'denied' && 'microphone'].filter(Boolean);
    show(
      $('media-state'),
      `The ${blocked.join(' and ')} is blocked. Click the icon at the left of the address bar to allow it.`,
      'bad',
    );
  } else if (camera === 'granted') show($('media-state'), 'Camera allowed, microphone not yet', '');
  else if (microphone === 'granted') show($('media-state'), 'Microphone allowed, camera not yet', '');
  else show($('media-state'), 'Not allowed yet', '');
  $('media').disabled = camera === 'granted' && microphone === 'granted';

  show($('sites-state'), sites ? 'Allowed' : 'Not allowed', sites ? 'ok' : '');
  $('sites').textContent = sites ? 'Remove access' : 'Allow on all sites';
}

async function ask(constraints) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    stream.getTracks().forEach((track) => track.stop());
    return true;
  } catch {
    return false;
  }
}

$('media').addEventListener('click', async () => {
  // Ask for both together; if one device is missing or refused, still try the other.
  if (!(await ask({ video: true, audio: true }))) {
    await ask({ audio: true });
    await ask({ video: true });
  }
  refresh();
});

$('sites').addEventListener('click', async () => {
  if (await chrome.permissions.contains(ALL_SITES)) await chrome.permissions.remove(ALL_SITES);
  else await chrome.permissions.request(ALL_SITES).catch(() => false);
  refresh();
});

refresh();
