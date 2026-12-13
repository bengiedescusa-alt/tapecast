// The library: each person's list of videos with search, sorting and folders,
// the team library that everyone signed in shares, and changes to several
// videos at once.
//
// Folders are one level deep and belong to one person; a video sits in at most
// one folder, always one of its owner's. The team library lists the videos
// whose owners switched that on. What only an owner may know about a video
// (how often it was watched, who else can watch it, its folder) is left out of
// the items other people get.

import { all, get, getVideo, parseVideo, run, transaction } from './db.mjs';
import * as engagement from './engagement.mjs';
import { HttpError, readJson } from './http.mjs';
import { cleanText } from './text.mjs';
import { thumbVersion } from './thumbnails.mjs';
import { COUNTED_VIEWS_OF } from './views.mjs';

const LIST_LIMIT = 500;
const MAX_FOLDERS = 200;
const MAX_FOLDER_NAME = 60;
const MAX_PICKED = 500;
const SMALL_BODY = 64 * 1024;

const SORTS = {
  newest: 'v.created_at DESC',
  oldest: 'v.created_at ASC',
  title: 'v.title COLLATE NOCASE ASC, v.created_at DESC',
  views: `${COUNTED_VIEWS_OF} DESC, v.created_at DESC`,
};

// ------------------------------------------------------------------- list ---

function listItem(video, user, counts) {
  const mine = video.owner_id === user.id;
  return {
    id: video.id,
    title: video.title,
    createdAt: video.created_at,
    status: video.status,
    durationMs: video.duration_ms,
    thumb: `/media/${video.id}/thumb.jpg?v=${thumbVersion(video)}`,
    visibility: mine ? video.visibility : null,
    summary: video.summary,
    working: Object.values(video.steps).some((step) => ['waiting', 'running'].includes(step?.state)),
    views: mine ? counts.views.get(video.id) || 0 : null,
    comments: mine ? counts.comments.get(video.id) || 0 : null,
    owner: video.owner_name,
    mine,
    team: !!video.team,
    folderId: mine ? video.folder_id : null,
  };
}

/** The condition for ?folder=: a folder of the caller's, or "none" for videos in no folder. */
function folderFilter(user, folder) {
  if (folder === 'none') return { where: 'v.folder_id IS NULL', values: [] };
  return { where: 'v.folder_id = ?', values: [ownFolder(user, folder).id] };
}

/**
 * GET /api/videos?q=&scope=mine|team&folder=<id>|none&sort=newest|oldest|views|title
 * Without parameters: the caller's own videos, newest first, as it always was.
 */
export function list(user, params) {
  const scope = params.get('scope') || 'mine';
  const sort = params.get('sort') || 'newest';
  if (!['mine', 'team'].includes(scope)) throw new HttpError(400, 'The library has your videos and the team library.');
  if (!SORTS[sort]) throw new HttpError(400, 'Videos can be sorted by newest, oldest, most viewed or title.');
  // Sorting by views would tell how other people's videos compare, and only an owner sees that.
  if (scope === 'team' && sort === 'views') throw new HttpError(400, 'The team library cannot be sorted by views.');

  const like = `%${String(params.get('q') || '').replace(/[\\%_]/g, '\\$&')}%`;
  const where = ["v.status != 'uploading'", "(v.title LIKE ? ESCAPE '\\' OR v.transcript_text LIKE ? ESCAPE '\\' OR v.summary LIKE ? ESCAPE '\\')"];
  const values = [like, like, like];
  if (scope === 'team') {
    // A video that could not be made is of use only to the person who has to deal with it.
    where.push("v.team = 1 AND (v.status != 'failed' OR v.owner_id = ?)");
    values.push(user.id);
  } else {
    where.push('v.owner_id = ?');
    values.push(user.id);
    if (params.get('folder')) {
      const filter = folderFilter(user, params.get('folder'));
      where.push(filter.where);
      values.push(...filter.values);
    }
  }
  const rows = all(
    `SELECT v.*, u.name AS owner_name FROM videos v JOIN users u ON u.id = v.owner_id
     WHERE ${where.join(' AND ')} ORDER BY ${SORTS[sort]} LIMIT ${LIST_LIMIT}`,
    ...values,
  );
  const counts = engagement.libraryCounts(user.id);
  return { videos: rows.map((row) => listItem(parseVideo(row), user, counts)) };
}

// ---------------------------------------------------------------- folders ---

function cleanFolderName(value) {
  const name = cleanText(value, MAX_FOLDER_NAME + 1).replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'Give the folder a name.');
  if (name.length > MAX_FOLDER_NAME) throw new HttpError(400, `Folder names can be at most ${MAX_FOLDER_NAME} characters.`);
  return name;
}

/** One of the caller's folders, or a refusal that tells nothing about other people's. */
function ownFolder(user, id) {
  const folder = /^\d{1,15}$/.test(String(id)) ? get('SELECT * FROM folders WHERE id = ? AND owner_id = ?', Number(id), user.id) : null;
  if (!folder) throw new HttpError(404, 'That folder does not exist.');
  return folder;
}

/** The folder id to store for `folderId` in a request: null for no folder, else one of the caller's folders. */
export function folderFor(user, folderId) {
  if (folderId === null) return null;
  if (!Number.isInteger(folderId)) throw new HttpError(400, 'Choose one of your folders, or no folder.');
  return ownFolder(user, folderId).id;
}

function nameTaken(user, name, exceptId = 0) {
  return !!get('SELECT 1 FROM folders WHERE owner_id = ? AND name = ? AND id != ?', user.id, name, exceptId);
}

/** The caller's folders with how many videos each holds, and the counts for "all" and "no folder". */
function folders(user) {
  const rows = all(
    `SELECT f.id, f.name, COUNT(v.id) AS videos FROM folders f
     LEFT JOIN videos v ON v.folder_id = f.id AND v.status != 'uploading'
     WHERE f.owner_id = ? GROUP BY f.id ORDER BY f.name`,
    user.id,
  );
  const totals = get("SELECT COUNT(*) AS total, COUNT(*) - COUNT(folder_id) AS unfiled FROM videos WHERE owner_id = ? AND status != 'uploading'", user.id);
  return { folders: rows, total: totals.total, unfiled: totals.unfiled };
}

function createFolder(user, body) {
  const name = cleanFolderName(body.name);
  if (get('SELECT COUNT(*) AS n FROM folders WHERE owner_id = ?', user.id).n >= MAX_FOLDERS) throw new HttpError(409, `You can have at most ${MAX_FOLDERS} folders.`);
  if (nameTaken(user, name)) throw new HttpError(409, 'You already have a folder with that name.');
  const { lastInsertRowid } = run('INSERT INTO folders (owner_id, name, created_at) VALUES (?, ?, ?)', user.id, name, Date.now());
  return { id: Number(lastInsertRowid), name, videos: 0 };
}

function renameFolder(user, folder, body) {
  const name = cleanFolderName(body.name);
  if (nameTaken(user, name, folder.id)) throw new HttpError(409, 'You already have a folder with that name.');
  run('UPDATE folders SET name = ? WHERE id = ?', name, folder.id);
  return { id: folder.id, name };
}

/**
 * /api/folders, for the signed-in person's own folders.
 *   GET            the folders and their counts
 *   POST   {name}  a new folder
 *   PATCH  /:id {name}
 *   DELETE /:id    the folder goes; its videos stay, in no folder
 * Returns { body, status } for the caller to send.
 */
export async function foldersRoute(req, user, rest) {
  const route = `${req.method} ${rest.length === 1 ? ':id' : rest.join('/')}`;
  if (route === 'GET ') return { body: folders(user) };
  if (route === 'POST ') return { body: { folder: createFolder(user, await readJson(req, SMALL_BODY)) }, status: 201 };
  if (route === 'PATCH :id') return { body: { folder: renameFolder(user, ownFolder(user, rest[0]), await readJson(req, SMALL_BODY)) } };
  if (route === 'DELETE :id') {
    run('DELETE FROM folders WHERE id = ?', ownFolder(user, rest[0]).id);
    return { body: { ok: true } };
  }
  throw new HttpError(404, 'Not found');
}

// ---------------------------------------------------- several videos at once ---

/**
 * The videos named by `ids` in a request, in that order. Every one must be the
 * caller's own; otherwise the whole request is refused and nothing changes.
 */
export function ownVideos(user, ids, max = MAX_PICKED) {
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'Pick at least one video.');
  if (ids.length > max) throw new HttpError(400, `At most ${max} videos can be picked at once.`);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, 'Each video can be picked only once.');
  const videos = ids.map((id) => (typeof id === 'string' ? getVideo(id) : null));
  if (videos.some((video) => !video || video.owner_id !== user.id)) throw new HttpError(404, 'Not found');
  return videos;
}

/** POST /api/videos/move { ids, folderId }: puts the videos in one of the caller's folders, or in none (null). */
export function move(user, body) {
  const videos = ownVideos(user, body.ids);
  const folderId = folderFor(user, body.folderId);
  transaction(() => {
    for (const video of videos) run('UPDATE videos SET folder_id = ? WHERE id = ?', folderId, video.id);
  });
  return { moved: videos.length };
}

// ---------------------------------------------------------------- settings ---

/** What a person chose for their own library. */
export const settingsOf = (user) => ({ teamDefault: !!user.team_default });

/** PATCH /api/me { teamDefault }: whether this person's new videos start out in the team library. */
export function changeSettings(user, body) {
  if (typeof body.teamDefault !== 'boolean') throw new HttpError(400, 'A switch is either on or off.');
  run('UPDATE users SET team_default = ? WHERE id = ?', Number(body.teamDefault), user.id);
  return { teamDefault: body.teamDefault };
}
