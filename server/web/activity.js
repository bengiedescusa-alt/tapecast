// The Activity link in the page header, with a count of what is unread.
import { $, api } from './common.js';

const CHECK_MS = 60_000;

/** Shows the link for someone who is signed in and keeps its count fresh. */
export function showActivityLink() {
  const link = $('activity-link');
  const badge = $('activity-count');
  link.hidden = false;

  async function check() {
    try {
      const { unread } = await api('GET', '/activity/unread');
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.hidden = unread === 0;
      link.setAttribute('aria-label', unread ? `Activity, ${unread} unread` : 'Activity');
    } catch {
      // The next check tries again.
    }
  }

  check();
  setInterval(() => !document.hidden && check(), CHECK_MS);
  document.addEventListener('visibilitychange', () => !document.hidden && check());
}
