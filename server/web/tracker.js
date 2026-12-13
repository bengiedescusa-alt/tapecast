// Reports which parts of the video were really played, so its owner can see
// how many people watched and where they stopped. A report goes out every ten
// seconds while playing, and when playback pauses, ends or the page is put away.

const BEAT_MS = 10_000;
const JUMP_S = 5; // a bigger step than this between two ticks was a skip, not playing
const MAX_RANGES = 60; // what the server takes in one report

const round = (seconds) => Math.round(seconds * 100) / 100;

/**
 * session: { token(): the view token or null when nothing should be reported,
 *            replace(token), renew(): fetches a fresh token }
 */
export function trackViewing(video, id, session) {
  let from = null; // where the stretch being played began
  let last = 0; // the latest position seen while playing
  let pending = []; // finished stretches not yet reported

  function close() {
    if (from !== null && last > from) pending.push([round(from), round(last)]);
    from = null;
  }

  /** Ends the stretch so far so it can be reported, and carries on from the same spot. */
  function split() {
    const playing = from !== null;
    close();
    if (playing) from = last;
  }

  async function report() {
    const token = session.token();
    const ranges = pending.slice(-MAX_RANGES);
    pending = [];
    if (!token || !ranges.length) return;
    try {
      // keepalive lets the last report finish while the page is closing.
      const response = await fetch(`/api/watch/${id}/heartbeat`, {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ view: token, ranges }),
      });
      // The token ran out, or the video was edited since the page opened:
      // these times no longer mean anything, so start again with a new token.
      if (response.status === 401 || response.status === 409) await session.renew();
      else if (response.ok) session.replace((await response.json()).viewToken);
      else pending = ranges.concat(pending);
    } catch {
      pending = ranges.concat(pending); // offline: it goes with the next report
    }
  }

  video.addEventListener('timeupdate', () => {
    if (video.paused || video.seeking) return;
    const now = video.currentTime;
    if (from !== null && (now < last || now - last > JUMP_S)) close();
    if (from === null) from = now;
    last = now;
  });
  video.addEventListener('seeking', close);
  for (const name of ['pause', 'ended']) {
    video.addEventListener(name, () => {
      close();
      report();
    });
  }
  const leave = () => {
    split();
    report();
  };
  document.addEventListener('visibilitychange', () => document.hidden && leave());
  addEventListener('pagehide', leave);
  setInterval(leave, BEAT_MS);
}
