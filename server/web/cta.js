// The call-to-action button a video's owner can add: shown near the title, and
// again over the player when the video ends. Used by the watch page and by the
// embedded player.
import { $, api } from './common.js';

/** Only web addresses are ever made into the button's link. */
function safeAddress(address) {
  try {
    const url = new URL(address);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * page: { id, video, token(): the view token or null }
 * Uses the elements #cta (may be absent), #ended, #cta-ended and #replay.
 * Returns { show(cta) } to call with the watch API's `cta`: { label, url } or null.
 */
export function setUpCta(page) {
  const { id, video } = page;
  const links = [$('cta'), $('cta-ended')].filter(Boolean);
  let shown = false;

  // The press is counted for the owner's insights; the link opens either way.
  const count = () => api('POST', `/watch/${id}/cta`, { view: page.token() || undefined }).catch(() => {});
  for (const link of links) link.addEventListener('click', count);

  const showEnded = (ended) => ($('ended').hidden = !(ended && shown));
  video.addEventListener('ended', () => showEnded(true));
  for (const name of ['play', 'seeking']) video.addEventListener(name, () => showEnded(false));
  $('replay').addEventListener('click', () => {
    video.currentTime = 0;
    video.play().catch(() => {});
  });

  return {
    show(cta) {
      const address = cta && safeAddress(cta.url);
      shown = !!address;
      for (const link of links) {
        link.hidden = !shown;
        if (!shown) continue;
        link.textContent = cta.label;
        link.href = address;
      }
      if (!shown) showEnded(false);
    },
  };
}
