// Comments and emoji reactions on a video.
//
// - Who may post follows the video's setting: 'anyone' (guests give a name),
//   'members' (signed in only) or 'off' (nothing is shown or accepted).
// - Times are kept as seconds on the original recording, like the transcript,
//   so a comment made at a moment still points at that moment after an edit.
// - Deleting a comment that has replies leaves a "deleted" placeholder so the
//   replies keep their place; the placeholder goes when its last reply does.

import * as activity from './activity.mjs';
import { all, get, run, transaction } from './db.mjs';
import { remapTime, sourceTime } from './edits.mjs';
import { HttpError } from './http.mjs';
import { limit } from './limits.mjs';
import { safeEqual } from './viewers.mjs';

export const REACTIONS = ['👍', '❤️', '😂', '😮', '🎉', '👏'];
export const SETTINGS = ['anyone', 'members', 'off'];
const MAX_BODY = 2000;
const MAX_NAME = 40;
const MAX_COMMENTS = 2000; // per video
const MAX_REACTIONS = 5000; // per video
const MAX_REACTIONS_EACH = 50; // per viewer and video
const MARKS_SENT = 1000;
const MINUTE = 60 * 1000;
const SLOW_DOWN = 'That is a lot at once. Wait a few minutes and try again.';

const cutsOf = (video) => video.edit?.cuts || [];
const bump = (video) => run('UPDATE videos SET talk_rev = talk_rev + 1 WHERE id = ?', video.id);

export const canPost = (video, user) => video.comments === 'anyone' || (video.comments === 'members' && !!user);

function requirePosting(video, user) {
  if (video.comments === 'off') throw new HttpError(403, 'Comments and reactions are turned off for this video.');
  if (!canPost(video, user)) throw new HttpError(401, 'Sign in to comment or react on this video.');
}

// ------------------------------------------------------------------ input ---

function cleanBody(value) {
  const text = typeof value === 'string'
    ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    : '';
  if (!text) throw new HttpError(400, 'Write something first.');
  if (text.length > MAX_BODY) throw new HttpError(400, `Comments can be at most ${MAX_BODY} characters.`);
  return text;
}

function cleanGuestName(value) {
  const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new HttpError(400, 'Add your name to comment.');
  if (name.length > MAX_NAME) throw new HttpError(400, `Names can be at most ${MAX_NAME} characters.`);
  return name;
}

/** A moment of the video as shown, turned into a moment of the original recording. */
function cleanAt(value, video) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new HttpError(400, 'That is not a time in this video.');
  const shown = video.duration_ms ? Math.min(value, video.duration_ms / 1000) : value;
  return sourceTime(Math.round(shown * 1000) / 1000, cutsOf(video));
}

function findComment(video, id) {
  const row = Number.isInteger(Number(id)) ? get('SELECT * FROM comments WHERE id = ? AND video_id = ?', Number(id), video.id) : null;
  if (!row) throw new HttpError(404, 'That comment no longer exists.');
  return row;
}

// ----------------------------------------------------------------- output ---

/** A member wrote it with their account; a guest wrote it from the browser that holds their cookie. */
function isAuthor(row, viewer) {
  return viewer.user ? row.user_id === viewer.user.id : !!row.guest_key && safeEqual(row.guest_key, viewer.key);
}

function publicComment(row, video, viewer) {
  const live = !row.deleted;
  return {
    id: row.id,
    parentId: row.parent_id,
    author: row.name || row.author,
    guest: row.guest_key !== null,
    byOwner: row.user_id === video.owner_id,
    text: row.body,
    at: row.at === null ? null : remapTime(row.at, cutsOf(video)),
    createdAt: row.created_at,
    edited: row.edited_at !== null,
    deleted: !live,
    canEdit: live && !!viewer.user && row.user_id === viewer.user.id,
    canDelete: live && (isAuthor(row, viewer) || viewer.user?.id === video.owner_id),
  };
}

const withName = (id) => get('SELECT c.*, u.name FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = ?', id);

function reactionSummary(video) {
  const counts = {};
  for (const row of all('SELECT emoji, COUNT(*) AS n FROM reactions WHERE video_id = ? GROUP BY emoji', video.id)) counts[row.emoji] = row.n;
  const marks = all('SELECT emoji, at FROM reactions WHERE video_id = ? ORDER BY id DESC LIMIT ?', video.id, MARKS_SENT)
    .map((row) => ({ emoji: row.emoji, at: remapTime(row.at, cutsOf(video)) }));
  return { counts, marks };
}

/**
 * Everything the watch page shows about comments and reactions. `since` is the
 * `rev` of the copy the page already has; when nothing changed only `rev` is sent.
 */
export function feed(video, viewer, since) {
  const rev = `${video.version}.${video.comments}.${video.talk_rev}`;
  if (since === rev) return { rev, unchanged: true };
  if (video.comments === 'off') return { rev, comments: [], reactions: { counts: {}, marks: [] } };
  const rows = all('SELECT c.*, u.name FROM comments c LEFT JOIN users u ON u.id = c.user_id WHERE c.video_id = ? ORDER BY c.id', video.id);
  return { rev, comments: rows.map((row) => publicComment(row, video, viewer)), reactions: reactionSummary(video) };
}

// --------------------------------------------------------------- comments ---

function limitComments(video, viewer) {
  if (viewer.user) return limit(`comment:${viewer.key}`, 20, 5 * MINUTE, SLOW_DOWN);
  limit(`comment:${viewer.key}`, 6, 5 * MINUTE, SLOW_DOWN);
  // A guest can throw away their cookie, so guests are also counted together.
  limit(`guest-comments:${video.id}`, 30, 10 * MINUTE, SLOW_DOWN);
  return limit('guest-comments', 120, 10 * MINUTE, SLOW_DOWN);
}

const excerpt = (text) => text.replace(/\s+/g, ' ').slice(0, 140);

/** Tells the people a comment concerns: whoever it replies to, and the video's owner. */
function announce(video, viewer, row, target, root) {
  const actor = { key: viewer.key, user: viewer.user, name: row.author };
  const item = { videoId: video.id, actor, commentId: row.id, at: row.at, detail: excerpt(row.body) };
  const told = new Set([viewer.user?.id]); // nobody is told about their own comment
  for (const author of [target?.user_id, root?.user_id]) {
    if (!author || told.has(author)) continue;
    told.add(author);
    activity.notify({ ...item, userId: author, kind: 'reply' });
  }
  if (!told.has(video.owner_id)) activity.notify({ ...item, userId: video.owner_id, kind: 'comment' });
}

/** body: { text, at?, parentId?, name? }. Replies go one level deep: a reply to a reply joins its thread. */
export function addComment(video, viewer, body) {
  requirePosting(video, viewer.user);
  const text = cleanBody(body.text);
  const author = viewer.user ? viewer.user.name : cleanGuestName(body.name);
  const at = body.at === undefined || body.at === null ? null : cleanAt(body.at, video);
  const target = body.parentId === undefined || body.parentId === null ? null : findComment(video, body.parentId);
  const root = target?.parent_id ? findComment(video, target.parent_id) : target;
  if (get('SELECT COUNT(*) AS n FROM comments WHERE video_id = ?', video.id).n >= MAX_COMMENTS) {
    throw new HttpError(409, 'This video has as many comments as it can hold.');
  }
  limitComments(video, viewer);
  return transaction(() => {
    const { lastInsertRowid } = run(
      'INSERT INTO comments (video_id, parent_id, user_id, guest_key, author, body, at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      video.id, root?.id ?? null, viewer.user?.id ?? null, viewer.user ? null : viewer.key, author, text, at, Date.now(),
    );
    bump(video);
    const row = withName(lastInsertRowid);
    announce(video, viewer, row, target, root);
    return publicComment(row, video, viewer);
  });
}

/** Members can reword their own comments. body: { text }. */
export function editComment(video, viewer, id, body) {
  requirePosting(video, viewer.user);
  const row = findComment(video, id);
  if (row.deleted || !viewer.user || row.user_id !== viewer.user.id) throw new HttpError(403, 'You can only edit your own comments.');
  const text = cleanBody(body.text);
  limit(`comment-edit:${viewer.key}`, 30, 5 * MINUTE, SLOW_DOWN);
  return transaction(() => {
    run('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?', text, Date.now(), row.id);
    run('UPDATE activity SET detail = ? WHERE comment_id = ?', excerpt(text), row.id);
    bump(video);
    return publicComment(withName(row.id), video, viewer);
  });
}

/** The author (member, or guest in the same browser) and the video's owner can delete a comment. */
export function removeComment(video, viewer, id) {
  const row = findComment(video, id);
  if (row.deleted || !(isAuthor(row, viewer) || viewer.user?.id === video.owner_id)) throw new HttpError(403, 'You can only delete your own comments.');
  transaction(() => {
    activity.forgetComment(row.id);
    const replies = get('SELECT COUNT(*) AS n FROM comments WHERE parent_id = ?', row.id).n;
    if (replies) {
      run("UPDATE comments SET deleted = 1, body = '', author = '', user_id = NULL, guest_key = NULL, at = NULL, edited_at = NULL WHERE id = ?", row.id);
    } else {
      run('DELETE FROM comments WHERE id = ?', row.id);
      // A placeholder with no replies left has nothing to hold together.
      if (row.parent_id) run('DELETE FROM comments WHERE id = ? AND deleted = 1 AND NOT EXISTS (SELECT 1 FROM comments WHERE parent_id = ?)', row.parent_id, row.parent_id);
    }
    bump(video);
  });
}

// -------------------------------------------------------------- reactions ---

/** body: { emoji, at }. */
export function addReaction(video, viewer, body) {
  requirePosting(video, viewer.user);
  if (!REACTIONS.includes(body.emoji)) throw new HttpError(400, 'That reaction is not available.');
  const at = cleanAt(body.at, video);
  if (get('SELECT COUNT(*) AS n FROM reactions WHERE video_id = ? AND viewer_key = ?', video.id, viewer.key).n >= MAX_REACTIONS_EACH) {
    throw new HttpError(409, 'You have used all your reactions on this video.');
  }
  if (get('SELECT COUNT(*) AS n FROM reactions WHERE video_id = ?', video.id).n >= MAX_REACTIONS) {
    throw new HttpError(409, 'This video has as many reactions as it can hold.');
  }
  limit(`react:${viewer.key}`, 60, MINUTE, SLOW_DOWN);
  if (!viewer.user) limit(`guest-reactions:${video.id}`, 200, 10 * MINUTE, SLOW_DOWN);
  transaction(() => {
    run(
      'INSERT INTO reactions (video_id, viewer_key, user_id, emoji, at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      video.id, viewer.key, viewer.user?.id ?? null, body.emoji, at, Date.now(),
    );
    bump(video);
    if (viewer.user?.id !== video.owner_id) {
      const actor = { key: viewer.key, user: viewer.user, name: viewer.user?.name || 'Guest' };
      activity.notifyReaction({ userId: video.owner_id, videoId: video.id, actor, emoji: body.emoji, at });
    }
  });
  return { ok: true };
}

/** Live comments per video, for one person's library: Map of video id to number. */
export function commentCounts(ownerId) {
  const rows = all(
    `SELECT c.video_id AS id, COUNT(*) AS n FROM comments c JOIN videos v ON v.id = c.video_id
     WHERE v.owner_id = ? AND c.deleted = 0 GROUP BY c.video_id`,
    ownerId,
  );
  return new Map(rows.map((row) => [row.id, row.n]));
}
