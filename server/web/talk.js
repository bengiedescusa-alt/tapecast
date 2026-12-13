// The comments and reactions of one video, as the server last sent them.
// Checked again every 15 seconds while the page is visible, so what other
// people post shows up without reloading.
import { api } from './common.js';

const CHECK_MS = 15_000;

/**
 * onChange gets { comments, reactions: { counts, marks } } whenever something changed.
 * onRefused is called when the server no longer lets this visitor in.
 */
export function followTalk(id, onChange, onRefused) {
  let rev = '';

  async function check() {
    // A failed request is not worth an error on screen; the next check tries again.
    // A refusal is different: who can watch has changed, and the page must ask again.
    const next = await api('GET', `/watch/${id}/comments?since=${encodeURIComponent(rev)}`).catch((error) => {
      if (error.data?.access) onRefused();
      return null;
    });
    if (!next || next.unchanged) return;
    rev = next.rev;
    onChange(next);
  }

  setInterval(() => !document.hidden && check(), CHECK_MS);
  document.addEventListener('visibilitychange', () => !document.hidden && check());
  check();
  return { check };
}
