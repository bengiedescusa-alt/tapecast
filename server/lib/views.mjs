// Viewing records: which parts of a video each viewer played, and the owner's
// insights built from them.
//
// The rules, in one place:
// - A view counts once the viewer has played 5 seconds, or half of a video
//   shorter than 10 seconds. Plays by the video's owner never count.
// - A viewer who comes back after 30 quiet minutes starts a new view.
// - "Finished" means 90% of the video was played.
// - Watched ranges are kept as times on the original recording, so the
//   numbers survive trimming and restoring: a part that is cut away drops out
//   of the retention curve and comes back if the cut is undone. What counts
//   as watched, and as finished, is only what is still in the video as it is now.
// - What is kept is bounded, since anyone with the link can report: times are
//   kept to a tenth of a second, bits shorter than half a second are dropped,
//   each view keeps at most 50 stretches, a view that never counted is cleared
//   once it is over, a video keeps at most 50,000 views, and the whole server
//   takes at most 2,000 new views from signed-out viewers an hour.

import * as activity from './activity.mjs';
import { all, get, run } from './db.mjs';
import { mergeRanges, remapTime, sourceRanges } from './edits.mjs';
import { HttpError } from './http.mjs';
import { limit } from './limits.mjs';
import { cutKey, randomId, readView, signView } from './viewers.mjs';

const GAP_MS = 30 * 60 * 1000;
const COUNT_AFTER_S = 5;
const FINISHED_SHARE = 0.9;
const MAX_RANGES_PER_BEAT = 60;
const MAX_RANGES_PER_VIEW = 50;
const MIN_RANGE_S = 0.5;
const MAX_VIEWS = 50_000; // per video
const GUEST_VIEWS_PER_HOUR = 2000; // for the whole server
// More than this much video per second of real time cannot have been played.
const MAX_SPEED = 4;
const SLACK_S = 20;
const BUCKETS = 100;
const CURVE_VIEWS = 2000;
const LISTED_VIEWS = 100;

const cutsOf = (video) => video.edit?.cuts || [];
const tenths = (seconds) => Math.round(seconds * 10) / 10;
// Outwards to a tenth of a second; the small margin keeps 0.3 * 10 = 3.0000000000000004 at 3.
const tenthBefore = (seconds) => Math.floor(seconds * 10 + 1e-6) / 10;
const tenthAfter = (seconds) => Math.ceil(seconds * 10 - 1e-6) / 10;

/** How much of the video as it is now the ranges (times on the original recording) cover: parts since cut away do not count. */
function shownLength(ranges, video) {
  const cuts = cutsOf(video);
  const shown = ranges.reduce((sum, [start, end]) => sum + (remapTime(end, cuts) - remapTime(start, cuts)), 0);
  return Math.min(shown, video.duration_ms / 1000);
}

/** The view a viewer is in the middle of: their latest on this video, unless it went quiet too long ago. */
function openView(videoId, viewerKey) {
  return get(
    'SELECT * FROM views WHERE video_id = ? AND viewer_key = ? AND last_seen > ? ORDER BY last_seen DESC LIMIT 1',
    videoId, viewerKey, Date.now() - GAP_MS,
  );
}

/** The token the watch page reports with. Nothing is stored until something is played. */
export function issueToken(video, viewer) {
  const viewId = openView(video.id, viewer.key)?.id || randomId(12);
  return signView({ video, viewer, viewId });
}

// -------------------------------------------------------------- heartbeat ---

/** Keeps the well-formed ranges, widened to whole tenths of a second and clipped to the video. Anything else is dropped. */
function cleanRanges(ranges, duration) {
  const out = [];
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite)) continue;
    const start = Math.max(0, tenthBefore(range[0]));
    const end = Math.min(duration, tenthAfter(range[1]));
    if (end > start) out.push([start, end]);
  }
  return mergeRanges(out);
}

/** Joins new ranges to a view's, and drops bits too short to mean anything. */
const joinRanges = (kept, added) => mergeRanges([...kept, ...added]).filter(([start, end]) => end - start >= MIN_RANGE_S);

function viewerOf(view) {
  const member = view.user_id ? get('SELECT id, name FROM users WHERE id = ?', view.user_id) : null;
  return { key: view.viewer_key, user: member, name: member?.name || 'Guest' };
}

/** Tells the owner about a viewer's first counted view and first finish of a video. */
function announce(video, view, { counted, finished }) {
  const event = { userId: video.owner_id, videoId: video.id, actor: viewerOf(view) };
  const finishedBefore = get(
    'SELECT 1 FROM views WHERE video_id = ? AND viewer_key = ? AND id != ? AND finished_at IS NOT NULL LIMIT 1',
    video.id, view.viewer_key, view.id,
  );
  if (finished && !finishedBefore) return activity.notifyFinished(event);
  const countedBefore = get(
    'SELECT 1 FROM views WHERE video_id = ? AND viewer_key = ? AND id != ? AND counted_at IS NOT NULL LIMIT 1',
    video.id, view.viewer_key, view.id,
  );
  if (counted && !countedBefore) activity.notify({ ...event, kind: 'view' });
  return undefined;
}

/** A new view, or null when the video keeps no more. */
function createView(video, token, now) {
  const busy = 'Too many new viewers at once. Try again in a few minutes.';
  limit(`views:${video.id}`, 200, 10 * 60 * 1000, busy);
  if (!token.userId) limit('views:guests', GUEST_VIEWS_PER_HOUR, 60 * 60 * 1000, busy);
  // A view that went quiet before it counted will never count; it only takes room.
  run('DELETE FROM views WHERE video_id = ? AND counted_at IS NULL AND last_seen < ?', video.id, now - GAP_MS);
  if (get('SELECT COUNT(*) AS n FROM views WHERE video_id = ?', video.id).n >= MAX_VIEWS) return null;
  const stale = get('SELECT 1 FROM views WHERE id = ?', token.viewId);
  const id = stale ? randomId(12) : token.viewId;
  run(
    'INSERT INTO views (id, video_id, viewer_key, user_id, started_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)',
    id, video.id, token.key, token.userId || null, now, now,
  );
  return get('SELECT * FROM views WHERE id = ?', id);
}

/**
 * Records what a viewer played since their last report.
 * body: { view: token, ranges: [[start, end], ...] } in seconds of the video as shown.
 */
export function heartbeat(video, body) {
  const token = readView(body.view, video.id);
  // A token from before the owner changed who can watch no longer proves access.
  if (!token || token.access !== video.access_rev) throw new HttpError(401, 'This viewing session has expired.');
  if (token.cut !== cutKey(video)) throw new HttpError(409, 'This video was edited after the page was opened.');
  limit(`beat:${token.viewId}`, 60, 60 * 1000, 'Too many updates. Slow down.');
  if (!Array.isArray(body.ranges) || body.ranges.length > MAX_RANGES_PER_BEAT) throw new HttpError(400, 'Bad ranges');
  if (!video.duration_ms || token.userId === video.owner_id) return { ok: true };
  if (token.userId && !get('SELECT 1 FROM users WHERE id = ?', token.userId)) throw new HttpError(401, 'This viewing session has expired.');

  const duration = video.duration_ms / 1000;
  const played = cleanRanges(body.ranges, duration);
  if (!played.length) return { ok: true };

  const now = Date.now();
  const own = get('SELECT * FROM views WHERE id = ? AND video_id = ?', token.viewId, video.id);
  let view = own && now - own.last_seen <= GAP_MS ? own : openView(video.id, token.key);
  const playedLength = played.reduce((sum, [start, end]) => sum + (end - start), 0);
  if (playedLength > ((now - (view ? view.last_seen : token.issuedAt)) / 1000) * MAX_SPEED + SLACK_S) return { ok: true };
  const added = joinRanges([], played.flatMap((range) => sourceRanges(range, cutsOf(video))));
  if (!view && !added.length) return { ok: true };
  view ||= createView(video, token, now);
  if (!view) return { ok: true };

  let ranges = joinRanges(JSON.parse(view.ranges), added);
  // Endless skipping around would grow the list without bound; past the cap, new pieces are not kept.
  if (ranges.length > MAX_RANGES_PER_VIEW) ranges = JSON.parse(view.ranges);
  const watched = shownLength(ranges, video);
  const counted = watched >= Math.min(COUNT_AFTER_S, duration / 2);
  const finished = watched >= duration * FINISHED_SHARE;
  run(
    `UPDATE views SET last_seen = ?, ranges = ?, watched_ms = ?, duration_ms = ?,
       counted_at = COALESCE(counted_at, ?), finished_at = COALESCE(finished_at, ?)
     WHERE id = ?`,
    now, JSON.stringify(ranges), Math.round(watched * 1000), video.duration_ms, counted ? now : null, finished ? now : null, view.id,
  );
  announce(video, view, { counted: counted && !view.counted_at, finished: finished && !view.finished_at });

  // A page that sat open past the gap carries an old view id; hand it the current one.
  if (view.id === token.viewId) return { ok: true };
  const viewer = { key: token.key, user: token.userId ? { id: token.userId } : null };
  return { ok: true, viewToken: signView({ video, viewer, viewId: view.id }) };
}

// --------------------------------------------------------------- insights ---

// Views that count: really played, and not by whoever owns the video now.
const COUNTED = 'w.counted_at IS NOT NULL AND (w.user_id IS NULL OR w.user_id != v.owner_id)';

/** SQL for the number of counted views of the video in `v`, for sorting a library by it. */
export const COUNTED_VIEWS_OF = `(SELECT COUNT(*) FROM views w WHERE w.video_id = v.id AND ${COUNTED})`;

/** How many of the viewers saw each slice of the video as it is now. */
function retention(rows, video) {
  const duration = video.duration_ms / 1000;
  const cuts = cutsOf(video);
  const byViewer = new Map();
  for (const row of rows) {
    const shown = JSON.parse(row.ranges).map(([start, end]) => [remapTime(start, cuts), remapTime(end, cuts)]);
    byViewer.set(row.viewer_key, [...(byViewer.get(row.viewer_key) || []), ...shown]);
  }
  const count = Math.max(1, Math.min(BUCKETS, Math.round(duration)));
  const seen = new Array(count).fill(0);
  for (const ranges of byViewer.values()) {
    for (let index = 0; index < count; index += 1) {
      const middle = ((index + 0.5) * duration) / count;
      if (ranges.some(([start, end]) => middle >= start && middle < end)) seen[index] += 1;
    }
  }
  return { viewers: byViewer.size, seconds: duration / count, seen };
}

/** Everything the owner's Insights tab shows. Shares are of the video as it is now, as the curve is. */
export function insights(video) {
  const totals = get(
    `SELECT COUNT(*) AS views, COUNT(DISTINCT w.viewer_key) AS viewers
     FROM views w JOIN videos v ON v.id = w.video_id WHERE w.video_id = ? AND ${COUNTED}`,
    video.id,
  );
  const rows = all(
    `SELECT w.*, u.name FROM views w JOIN videos v ON v.id = w.video_id LEFT JOIN users u ON u.id = w.user_id
     WHERE w.video_id = ? AND ${COUNTED} ORDER BY w.last_seen DESC`,
    video.id,
  );
  const duration = video.duration_ms / 1000;
  const seen = rows.map((row) => {
    const seconds = duration ? shownLength(JSON.parse(row.ranges), video) : 0;
    return { row, seconds, share: duration ? Math.min(1, seconds / duration) : 0 };
  });
  const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
  return {
    views: totals.views,
    viewers: totals.viewers,
    averageShare: average(seen.map((view) => view.share)),
    completionRate: average(seen.map((view) => Number(view.share >= FINISHED_SHARE))),
    durationSeconds: duration,
    retention: retention(rows.slice(0, CURVE_VIEWS), video),
    people: seen.slice(0, LISTED_VIEWS).map(({ row, seconds, share }) => ({
      name: row.name ?? null,
      at: row.last_seen,
      watchedSeconds: tenths(seconds),
      share,
      finished: share >= FINISHED_SHARE,
    })),
  };
}

/** Counted views per video, for one person's library: Map of video id to number. */
export function viewCounts(ownerId) {
  const rows = all(
    `SELECT w.video_id AS id, COUNT(*) AS n FROM views w JOIN videos v ON v.id = w.video_id
     WHERE v.owner_id = ? AND ${COUNTED} GROUP BY w.video_id`,
    ownerId,
  );
  return new Map(rows.map((row) => [row.id, row.n]));
}
