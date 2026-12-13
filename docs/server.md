# How the server works

One Node process, started with `npm start`. It keeps a SQLite database and one
folder per video under `server/data`, serves the pages people watch on, and runs
each upload through a pipeline. The AI runs in a separate short-lived process
on the same computer.

## A recording's path

1. **Upload.** The extension signs in once and keeps a token. While you record
   it sends each few seconds of video as a numbered chunk; the server appends
   them to `videos/<id>/source.webm`. The share link exists from the first chunk.
   An uploaded file arrives the same way, into `upload.part`, which nothing
   reads while it grows.
2. **Convert.** When recording stops, ffmpeg writes `video.mp4` (H.264, AAC,
   30 frames a second, index at the front for instant seeking) and `thumb.jpg`.
   Until that finishes the page plays the original WebM.
3. **Transcribe.** ffmpeg finds the pauses, then Whisper turns the sound into
   words with a start and end time for each. Long recordings are cut into
   stretches of about four minutes at pauses, so memory stays flat and progress
   can be shown. Captions are built from the words on request.
   With `WHISPER_LANGUAGE=auto` (the default), the worker first takes up to 30
   seconds of speech, skipping pauses, runs Whisper's encoder and one decoder
   step from `<|startoftranscript|>`, and takes the likeliest of the 99
   language tokens; below 50% it uses English. The code is kept in
   `videos.language`, with `language_source` set to `auto`, `server` or
   `user`. The title, summary, chapters and documents are asked for in that
   language.
4. **Describe.** The language model reads the timed transcript and returns a
   title, a summary and chapters as JSON; its output is constrained to that
   shape, and chapter times can only be real caption-line times. Transcripts
   too long for one pass are summarized in parts, then combined.
5. **Edit, on request.** Trim, pause shortening, filler-word removal and cut
   sections all become one list of ranges to cut, on the original timeline.
   ffmpeg renders the kept ranges into `edit.mp4`, with a few milliseconds of
   fade at each join. The transcript, captions, chapters, comment and reaction
   times and the viewing curve are mapped through the same list, so they stay
   in step. Restoring deletes `edit.mp4`.
6. **Documents, on request.** The same language model writes a guide, bug
   report, notes or message as JSON constrained by a schema per kind; times can
   only be caption-line starts. The server checks the answer (sentences with
   numbers that were never said are dropped) and turns it into Markdown. A
   guide is written from at most 16 caption lines per request.
7. **Combine, on request.** ffmpeg joins each chosen clip's current cut into
   `videos/<id>/source.mp4` (H.264 and AAC, 30 fps, the first clip's frame
   size, 48 kHz stereo, silence for clips without sound). Steps 3 and 4 then
   run on it. A combined video has no `source.webm` or `video.mp4`; editing
   works as usual. A failed combine leaves status `failed`, a message and no
   files; one cut short by a restart starts again from the beginning.

One job runs at a time, in one queue for all kinds. Work that was cut short by
a restart is picked up again when the server starts. Every ffmpeg run writes to
its own temporary file, so a crash never leaves a half-written video in place,
and the next start stops any ffmpeg the previous run left behind (this uses
`ps`, so on Windows a leftover ffmpeg runs to its end, but its output is never
used). Deleting a video stops its running job at once.

Recordings must be WebM. Uploaded files are untrusted.
`complete` checks only that every announced byte arrived, then answers 202. A
job in the queue (`check`) tells the container from the first bytes, renames
the file to `upload.mkv` or `upload.mov`, lists its streams (a cover picture is
not a video), decodes the first frame and reads the file to its end for its
real length (`-dts_error_threshold` raised so a jump of hours between two
frames is not hidden). A file over 4 hours, with no picture, that cannot be
decoded or is not one of these containers is deleted, and its video is left
`failed` with the reason in `steps.check`. Recordings are measured the same way
and are not converted when over 4 hours. Every render, whether conversion, edit
or combine, is stopped with `-t` at the length it was checked to have plus 2
seconds.

ffmpeg reads every file someone sent as the one container its name says
(`.webm`/`.mkv` as Matroska; `.mov` as QuickTime, with references to other
files turned off) and may only open local files, so a file cannot make it read
other files or reach the network. A `.part` file is never handed to ffmpeg. If
conversion fails, an uploaded video becomes `failed`, since browsers may not
play the original, and its download is the original file.

Viewing reports are kept small: times to a tenth of a second, at most 50
stretches per view, views that never counted are removed after 30 quiet
minutes, at most 50,000 views per video, and at most 2,000 new signed-out
views per hour across the server. Share watched and completion are measured
against the video as it is now, so parts that were cut away stop counting and
come back on restore.

A combined video is shared no more widely than its most restricted clip: it is
private if any clip is, or if the clips' passwords differ; it keeps a shared
password or members-only setting; download and embedding are off if any clip
has them off.

Transcript corrections are stored as word-level groups in
`videos/<id>/fixes.json`; `transcript.json` is never rewritten. "Redo
transcript and summary" keeps a correction only where the new transcript has
the same words at the same moments (within 0.3 s).

## Accounts and access

- The first account is created with a code printed in the server's terminal, so
  only someone who can see that terminal can claim the server.
- Passwords, including video passwords, are stored as salted scrypt hashes.
  Browsers get an HttpOnly, SameSite=Lax cookie; the extension gets a token.
  Both are stored hashed.
- Requests that change something and rely on the cookie must come from the
  server's own pages; requests from other websites are refused. This includes
  guests' comments and reactions. The one exception is the viewing report
  (`heartbeat`), which is trusted from its signed token alone so that it works
  inside embeds.
- Password checks run two at a time and wait in two lines. The normal line
  holds 16 and refuses the rest with 429. The urgent line takes one sign-in per
  account from a browser known to that account. When both lines have someone
  waiting, they take turns.
- Tries are paced per typed name, the same for names that do not exist: five
  at once, then a gap that doubles from 0.25 s to at most 3 s. A try that would
  wait longer is refused at once with 429. The count is kept in memory only and
  forgotten after 15 quiet minutes. A key is never dropped from the map (20,000
  keys) while it is slowed or was used in the last minute; when nothing can be
  dropped, new names share one key.
- A browser that signs in gets a `tc_device` cookie (random, one year,
  HttpOnly, Path=/api/), stored as a SHA-256 hash in `devices` with the
  account; the 20 most recent are kept per account. It gets a new value at
  every sign-in, taking over the old value's rows, and a password change
  removes the account's other device rows. That browser's sign-ins to that
  account skip the pacing and use the urgent line.
- A browser that unlocked a video at its current access count is kept in
  `unlocks`; it skips that video's pacing, one try at a time, in the normal
  line. Other video password tries are paced per video like sign-ins.
- Sign-in, password tries, comments, reactions, button clicks, viewing reports,
  combines and document requests are rate limited.
- **Who can watch** is per video: `link` (anyone with the link; ids are 128
  random bits), `members`, `password` or `private`. The owner can always watch,
  and any signed-in member can watch a video listed in the team library. The
  rule is applied in one place and used by the watch API, every `/media` route,
  comments, reactions, viewing reports, button clicks, documents, the embed
  page, oEmbed and the link-preview tags.
- Media elements and other websites' frames cannot send the session cookie, so
  for videos that are not `link` the watch API hands out media addresses with a
  signed token (HMAC-SHA256, 6 to 7 hours). A correct video password gives a
  signed grant (12 hours) that the page keeps in sessionStorage and sends in a
  header. Every token includes a per-video access counter, so changing who can
  watch, the password or the team listing, or removing a member, cuts off what
  was handed out before. The signing secret is created once and kept in the
  database (`settings.view_secret`).
- Viewers are told apart by account or by a random `tc_viewer` cookie stored
  only as a hash. No IP addresses or browser details are stored.
- Owner actions (editing, sharing settings, thumbnails, documents, transcript
  corrections, folders, combining, deleting) need the account that recorded
  the video. Other people's videos and folders answer "not found".
- Pages are served with a content policy that only allows the server's own
  scripts and styles, and all text from people and the model is inserted as
  text, never as markup. Only `/embed/<id>` may be framed by other sites; every
  other page sends `frame-ancestors 'none'`.

## Workspace

The workspace settings are one JSON value in `settings` (key `workspace`): the
name, accent colour, logo size, a revision counter and the defaults for new
videos. Every page is filled in on the server with the name, the header brand
and `/assets/brand.css?v=<revision>`. That stylesheet sets `--accent`,
`--accent-text`, `--accent-ink` and `--accent-soft` for light and dark, because
the content policy allows no inline styles. The logo is redrawn by ffmpeg into
`DATA_DIR/brand/logo.png` and served at `/assets/logo.png?v=<revision>`.
Versioned addresses are cached for a year.

## Database upgrades

`server/lib/db.mjs` upgrades the database in steps recorded in
`PRAGMA user_version`. Step 1 adds views, comments, reactions and activity;
step 2 sharing settings and button clicks; step 3 folders and team listing;
step 4 documents; step 5 uploaded files (`upload_name`, `upload_size`), the
spoken language (`language`, `language_source`), and the `devices` and
`unlocks` tables. Existing tables only gain columns. `test/assets/data-0.2.0`
is a real 0.2.0 data folder (test accounts only) that the server test upgrades.

## API

All answers are JSON. Signed-in routes take the session cookie or
`Authorization: Bearer <token>`.

| Route | What it does |
|---|---|
| `GET /api/health`, `GET /api/state` | Server status; whether setup is done |
| `POST /api/setup`, `POST /api/auth/login`, `POST /api/auth/logout` | First account, sign-in (`client: "extension"` returns a token), sign-out |
| `GET /api/invites/:code`, `POST /api/invites`, `POST /api/join` | Invite links |
| `GET /api/me`, `PATCH /api/me`, `POST /api/me/password` | Your account; `teamDefault` setting |
| `GET /api/members`, `DELETE /api/members/:id` | People (removing is owner only) |
| `GET /api/system` | Which AI parts are available |
| `GET`/`PATCH /api/workspace`, `PUT`/`DELETE /api/workspace/logo` | Workspace name, colour, logo, defaults (changes are owner only) |
| `/assets/brand.css`, `/assets/logo.png` | The workspace colour and logo |
| `GET /api/videos?q=&scope=mine\|team&folder=&sort=` | Library lists |
| `POST /api/videos`, `PUT /api/videos/:id/chunks/:seq`, `POST /api/videos/:id/complete` | Upload a recording, or a file with `{ upload: { name, size } }` (MP4, MOV, WebM, MKV); `complete` answers 202 for a file and the result follows as the video's status and `steps.check` |
| `PATCH /api/videos/:id` | Title, `comments`, `visibility`, `password`, `allowDownload`, `allowEmbed`, `cta`, `team`, `folderId` |
| `DELETE /api/videos/:id` | Delete a video and everything attached to it |
| `POST /api/videos/:id/edit` (`?preview=1`), `DELETE /api/videos/:id/edit` | Apply or restore edits; `sections` are cut ranges |
| `PATCH /api/videos/:id/transcript` | Correct a caption line's wording |
| `POST /api/videos/:id/regenerate` | Redo transcript and summary; `language` is a code, or `null` for the server's setting |
| `POST`/`DELETE /api/videos/:id/thumbnail` | Thumbnail from a time or an uploaded picture; restore |
| `POST /api/videos/:id/documents`, `PATCH`/`DELETE /api/videos/:id/documents/:kind` | Write, edit, show or delete a document |
| `GET /api/videos/:id/insights` | Owner's viewing numbers |
| `POST /api/videos/move`, `/delete`, `/combine` | Several videos at once |
| `GET`/`POST /api/folders`, `PATCH`/`DELETE /api/folders/:id` | Folders |
| `GET /api/activity`, `GET /api/activity/unread`, `POST /api/activity/read` | Activity feed |
| `GET /api/watch/:id` (`?embed=1`) | What a viewer may see, including `uploaded` and `language`; tells the page if sign-in or a password is needed |
| `POST /api/watch/:id/unlock` | Check a video password, get a grant |
| `POST /api/watch/:id/heartbeat` | Viewing report |
| `GET`/`POST /api/watch/:id/comments`, `PATCH`/`DELETE /api/watch/:id/comments/:cid` | Comments |
| `POST /api/watch/:id/reactions`, `POST /api/watch/:id/cta` | Reactions, button clicks |
| `GET /api/watch/:id/documents` | Documents this viewer may read |
| `GET /api/oembed?url=&format=json` | oEmbed |
| `/media/:id/video.mp4`, `source.webm`, `thumb.jpg`, `captions.vtt`, `transcript.txt`, `transcript.srt`, `download` | Files, under the same access rule |
| `/`, `/login`, `/setup`, `/join/:code`, `/settings`, `/activity`, `/v/:id`, `/embed/:id` | Pages |

## Compared with Loom's paid plans

| Loom feature | Here |
|---|---|
| Unlimited recording, no watermark | Yes |
| Share link, MP4 download, thumbnails | Yes |
| Custom thumbnail | Yes: a frame or an uploaded picture |
| Transcript and captions, downloads | Yes; the language is heard in each video and can be corrected |
| Upload existing videos | Yes: MP4, MOV, WebM, MKV |
| Custom branding | Yes: name, logo, accent colour, defaults for new videos |
| Auto title, summary, chapters | Yes, with a small local model |
| Filler-word and silence removal | Yes; filler removal is limited by what Whisper transcribes |
| Trim, cut sections, fix transcript wording | Yes |
| Stitching clips | Yes (combine) |
| Search in transcripts | Yes |
| Comments, reactions | Yes |
| Viewer analytics | Yes: views, unique viewers, completion, retention curve, who watched |
| Password or restricted links | Yes: members only, password, private |
| Call-to-action button, embeds, oEmbed | Yes |
| Drawing, click highlights, speaker notes | Yes, in the extension |
| Blurring parts of a page | Yes, in the extension |
| Camera background blur | Yes, on your computer (MediaPipe) |
| Video to document or bug report | Yes: guide, bug report, notes, message |
| Team members | Invite links, separate libraries |
| Shared team library, folders | Yes; folders are per person |
| Roles beyond owner and member | Not yet |
| SSO, SCIM, audit log | Not yet |
| Camera bubble over other apps | Yes, when sharing the whole screen, in a window Chrome keeps on top (one click to open) |
| Desktop and mobile apps, meeting recording | Needs separate apps, not an extension |
