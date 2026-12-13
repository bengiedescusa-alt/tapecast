// The activity feed: what happened on a person's videos, and replies to their
// comments on other people's videos. Only people with an account have a feed.

import { all, get, run } from './db.mjs';
import { remapTime } from './edits.mjs';

const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const COLLAPSE_MS = 60 * 60 * 1000;
const LIST_LIMIT = 100;
const MAX_EMOJIS = 12;

/** Adds one item to a person's feed. `actor` is { key, user, name }. */
export function notify({ userId, videoId, kind, actor, commentId = null, at = null, detail = '' }) {
  run(
    `INSERT INTO activity (user_id, video_id, kind, actor_key, actor_id, actor, comment_id, at, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    userId, videoId, kind, actor.key, actor.user?.id ?? null, actor.name, commentId, at, detail, Date.now(),
  );
}

/** The unread item of one kind that this actor already caused on this video within the last hour, if any. */
function recentUnread(userId, videoId, kind, actor) {
  return get(
    `SELECT * FROM activity
     WHERE user_id = ? AND video_id = ? AND kind = ? AND actor_key = ? AND read_at IS NULL AND created_at > ?
     ORDER BY id DESC LIMIT 1`,
    userId, videoId, kind, actor.key, Date.now() - COLLAPSE_MS,
  );
}

/** A run of reactions from one viewer becomes one item that counts them, not one item each. */
export function notifyReaction({ userId, videoId, actor, emoji, at }) {
  const open = recentUnread(userId, videoId, 'reaction', actor);
  if (!open) return notify({ userId, videoId, kind: 'reaction', actor, at, detail: emoji });
  const emojis = open.detail.split(' ');
  if (!emojis.includes(emoji) && emojis.length < MAX_EMOJIS) emojis.push(emoji);
  return run('UPDATE activity SET count = count + 1, detail = ?, created_at = ? WHERE id = ?', emojis.join(' '), Date.now(), open.id);
}

/** "Finished" replaces an unread "watched" from the same viewer: one item says both. */
export function notifyFinished({ userId, videoId, actor }) {
  const open = recentUnread(userId, videoId, 'view', actor);
  if (!open) return notify({ userId, videoId, kind: 'finished', actor });
  return run("UPDATE activity SET kind = 'finished', created_at = ? WHERE id = ?", Date.now(), open.id);
}

// A video that was made private after someone commented on it drops out of their feed, title and all.
const CAN_SEE = "(v.owner_id = a.user_id OR v.visibility != 'private')";

export const unreadCount = (userId) =>
  get(`SELECT COUNT(*) AS n FROM activity a JOIN videos v ON v.id = a.video_id WHERE a.user_id = ? AND a.read_at IS NULL AND ${CAN_SEE}`, userId).n;

function cutsOf(edit) {
  try {
    return (edit && JSON.parse(edit).cuts) || [];
  } catch {
    return [];
  }
}

/** The newest items of a person's feed, with video times as they are after edits. */
export function list(userId) {
  const rows = all(
    `SELECT a.*, v.title, v.edit FROM activity a JOIN videos v ON v.id = a.video_id
     WHERE a.user_id = ? AND ${CAN_SEE} ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
    userId, LIST_LIMIT,
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    actor: row.actor,
    guest: row.actor_id === null,
    videoId: row.video_id,
    title: row.title,
    commentId: row.comment_id,
    at: row.at === null ? null : remapTime(row.at, cutsOf(row.edit)),
    detail: row.detail,
    count: row.count,
    createdAt: row.created_at,
    read: row.read_at !== null,
  }));
}

/** Marks as read one item ({ id }), everything up to an item ({ upTo }), or everything ({}). */
export function markRead(userId, { id, upTo }) {
  const now = Date.now();
  if (Number.isInteger(id)) return run('UPDATE activity SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id = ?', now, userId, id);
  const last = Number.isInteger(upTo) ? upTo : Number.MAX_SAFE_INTEGER;
  return run('UPDATE activity SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id <= ?', now, userId, last);
}

/** Removes the items about one comment, for when it is deleted. */
export const forgetComment = (commentId) => run('DELETE FROM activity WHERE comment_id = ?', commentId);

setInterval(() => run('DELETE FROM activity WHERE created_at < ?', Date.now() - KEEP_MS), 6 * 60 * 60 * 1000).unref();
