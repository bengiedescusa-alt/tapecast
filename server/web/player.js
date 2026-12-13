// Puts a video's files into the player and keeps them playable. A better file
// (the MP4, or a new cut) is swapped in when it is ready. Addresses of videos
// that are not open to everyone carry a token that runs out: when one is about
// to, or when the server refuses a file, the page asks for fresh addresses and
// carries on from the same moment.
import { el } from './common.js';

const RENEW_EARLY_S = 300; // ask for new addresses this long before the old ones run out
const MAX_TRIES = 3; // refusals in a row before giving up

/**
 * options: { startAt: seconds, rate(): playback speed, renew(): fetches the watch view again }
 * Returns { show(view) }: call it with every answer of the watch API.
 */
export function setUpPlayer(video, options) {
  let view = null;
  let loadedKey = ''; // which files are in the player: cut, format, captions
  let loadedCaptions = null; // the address of the captions in the player
  let loadedUntil = null; // when their addresses stop working, or null when they never do
  // The latest moment shown, kept because a failed load resets the player's own. It begins where a link asked to start.
  let position = options.startAt || 0;
  let wanted = false; // true while the viewer means the video to be playing
  let broken = false; // the server refused a file; fresh addresses are on their way
  let tries = 0;
  let renewTimer = null;
  let shownPoster = null;

  const filesKey = () => `${view.version}|${view.sources.mp4 ? 'mp4' : 'webm'}|${view.captions ? 'captions' : ''}`;
  const stale = () => loadedUntil !== null && loadedUntil - Date.now() <= (RENEW_EARLY_S + 30) * 1000;

  function load(resumeAt, play) {
    loadedKey = filesKey();
    loadedUntil = typeof view.mediaExpiresIn === 'number' ? Date.now() + view.mediaExpiresIn * 1000 : null;
    // Fresh addresses are asked for a few minutes before these stop working.
    clearTimeout(renewTimer);
    if (loadedUntil !== null) renewTimer = setTimeout(() => options.renew(), Math.max(30, view.mediaExpiresIn - RENEW_EARLY_S) * 1000);
    video.replaceChildren();
    if (view.sources.mp4) video.append(el('source', { src: view.sources.mp4, type: 'video/mp4' }));
    if (view.sources.webm) video.append(el('source', { src: view.sources.webm, type: 'video/webm' }));
    if (view.captions) video.append(captionTrack());
    loadedCaptions = view.captions;
    showPoster();
    video.load();
    video.addEventListener(
      'loadedmetadata',
      () => {
        video.playbackRate = options.rate();
        if (resumeAt > 0.5) video.currentTime = resumeAt;
        if (play) video.play().catch(() => {});
      },
      { once: true },
    );
  }

  const captionTrack = () => el('track', { kind: 'captions', src: view.captions, srclang: 'en', label: 'Captions' });

  /** The captions can change on their own, when the owner corrects their wording: only they are swapped, and stay on if they were on. */
  function swapCaptions() {
    const old = video.querySelector('track');
    const showing = old?.track.mode === 'showing';
    old?.remove();
    loadedCaptions = view.captions;
    if (!view.captions) return;
    const track = captionTrack();
    video.append(track);
    if (showing) track.track.mode = 'showing';
  }

  /** The thumbnail can change on its own, when the owner picks another. */
  function showPoster() {
    if (view.poster === shownPoster) return;
    shownPoster = view.poster;
    if (view.poster) video.poster = view.poster;
    else video.removeAttribute('poster');
  }

  function show(next) {
    view = next;
    showPoster();
    // A video that is still being joined from clips has no file yet; the first answer that has one is loaded.
    if (!view.sources.mp4 && !view.sources.webm) return;
    if (!loadedKey) {
      load(position, false);
      return;
    }
    if (broken) {
      broken = false;
      load(position, wanted);
      return;
    }
    if (filesKey() === loadedKey && !stale()) {
      if (view.captions !== loadedCaptions) swapCaptions();
      return;
    }
    // Do not interrupt someone who is watching; swap when they pause.
    if (!video.paused && !video.ended) {
      video.addEventListener('pause', () => show(view), { once: true });
      return;
    }
    const sameCut = loadedKey.split('|')[0] === String(view.version);
    load(sameCut ? video.currentTime : 0, false);
  }

  video.addEventListener('timeupdate', () => {
    if (!video.seeking && video.readyState > 0) position = video.currentTime;
  });
  video.addEventListener('seeked', () => (position = video.currentTime));
  video.addEventListener('play', () => (wanted = true));
  video.addEventListener('pause', () => {
    // A pause that comes with an error is not the viewer's choice.
    if (!video.error) wanted = false;
  });
  video.addEventListener('loadeddata', () => (tries = 0));

  // A file that will not load: its address may have run out, or who can watch
  // may have changed. Asking the watch API again sorts out which.
  video.addEventListener(
    'error',
    (event) => {
      const failedSource = event.target.tagName === 'SOURCE';
      if (event.target.tagName === 'TRACK' || (failedSource && event.target !== video.querySelector('source:last-of-type'))) return;
      if (!view || broken || tries >= MAX_TRIES) return;
      tries += 1;
      broken = true;
      setTimeout(() => options.renew(), 400 * tries);
    },
    true,
  );

  return { show };
}
