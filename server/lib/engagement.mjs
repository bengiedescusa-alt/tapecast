// Routes for what viewers do on a video (reports of what was played, comments,
// reactions) and for each person's activity feed. server.mjs finds the video
// and checks who can watch it first (a report of what was played proves that by
// its own token); nothing here looks a video up by itself.

import * as activity from './activity.mjs';
import * as auth from './auth.mjs';
import * as comments from './comments.mjs';
import { run } from './db.mjs';
import { HttpError, readJson } from './http.mjs';
import * as sharing from './sharing.mjs';
import { identify, memberKey, randomId } from './viewers.mjs';
import * as views from './views.mjs';

const SMALL_BODY = 16 * 1024;

/** What the watch API adds for the viewer: their report token and what they may do. */
export function watchExtras(video, viewer) {
  return {
    viewToken: views.issueToken(video, viewer),
    me: viewer.user ? { name: viewer.user.name } : null,
    comments: video.comments,
    canComment: comments.canPost(video, viewer.user),
    reactions: comments.REACTIONS,
  };
}

/** The viewer behind a request that reads or writes comments and reactions. */
function viewerOf(req) {
  const user = auth.authenticate(req);
  // A change that does not carry the extension's token must come from this site's own pages.
  if (!(user && auth.usesToken(req))) auth.checkFormOrigin(req);
  return identify(req, user);
}

/**
 * /api/watch/:id/...  Open to anyone who can open the video.
 * Returns { body, status, headers } for the caller to send.
 */
export async function watchRoute(req, url, video, rest) {
  const route = `${req.method} ${rest.join('/').replace(/\/\d+$/, '/:id')}`;

  // Reports of what was played are trusted because of their signed token alone,
  // so they also work where the browser sends no cookies.
  if (route === 'POST heartbeat') return { body: views.heartbeat(video, await readJson(req, SMALL_BODY)) };

  if (route === 'GET comments') return { body: comments.feed(video, viewerOf(req), url.searchParams.get('since') || '') };

  if (route === 'POST comments') {
    const viewer = viewerOf(req);
    const comment = comments.addComment(video, viewer, await readJson(req, SMALL_BODY));
    return { body: { comment }, status: 201, headers: viewer.setCookie ? { 'Set-Cookie': viewer.setCookie } : undefined };
  }

  if (route === 'PATCH comments/:id') {
    return { body: { comment: comments.editComment(video, viewerOf(req), rest[1], await readJson(req, SMALL_BODY)) } };
  }

  if (route === 'DELETE comments/:id') {
    comments.removeComment(video, viewerOf(req), rest[1]);
    return { body: { ok: true } };
  }

  if (route === 'POST reactions') {
    const viewer = viewerOf(req);
    const body = comments.addReaction(video, viewer, await readJson(req, SMALL_BODY));
    return { body, status: 201, headers: viewer.setCookie ? { 'Set-Cookie': viewer.setCookie } : undefined };
  }

  throw new HttpError(404, 'Not found');
}

/** /api/activity...  For the signed-in person only. */
export async function activityRoute(req, user, rest) {
  const route = `${req.method} ${rest.join('/')}`;
  if (route === 'GET ') return { body: { unread: activity.unreadCount(user.id), items: activity.list(user.id) } };
  if (route === 'GET unread') return { body: { unread: activity.unreadCount(user.id) } };
  if (route === 'POST read') {
    activity.markRead(user.id, await readJson(req, SMALL_BODY));
    return { body: { unread: activity.unreadCount(user.id) } };
  }
  throw new HttpError(404, 'Not found');
}

/** View and comment counts for one person's library. */
export function libraryCounts(ownerId) {
  return { views: views.viewCounts(ownerId), comments: comments.commentCounts(ownerId) };
}

/**
 * Call right after an account is removed. Their comments stay, with the name
 * they were written under. Their views and reactions stay too, but under a
 * key no later account can share, since account numbers can be used again.
 */
export function forgetMember(userId) {
  const from = memberKey(userId);
  const to = `x:${randomId(12)}`;
  run('UPDATE views SET viewer_key = ? WHERE viewer_key = ?', to, from);
  run('UPDATE reactions SET viewer_key = ? WHERE viewer_key = ?', to, from);
  run('UPDATE activity SET actor_key = ? WHERE actor_key = ?', to, from);
  sharing.forgetMember(from, to);
}
