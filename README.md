# Tapecast

A screen recorder you run yourself: a Chrome and Edge extension that records a tab, a
window or the whole screen with a camera bubble, and a server on your own
computer that gives every recording a share link, an MP4, a transcript,
captions, an AI-written title, summary, chapters and documents, comments and
viewing insights, sharing controls and editing.

Everything runs on your machine. There are no API keys and no outside AI
service: the speech and language models are downloaded once and run locally,
and so does the camera background blur.

The recorder's design follows what Loom's extension does, as read from its
public package: see [docs/how-loom-works.md](docs/how-loom-works.md). How the
server works, its API and a feature comparison with Loom are in
[docs/server.md](docs/server.md).

## Set up

You need [Node.js](https://nodejs.org) 22.13 or newer, `ffmpeg` on your PATH
(recommended; a bundled copy is used otherwise) and Chrome or Edge 116 or newer.

**Easiest:** follow `START HERE.txt`. Double-click **Start (Windows).bat** or
**Start (Mac).command**; it checks Node.js, installs what is needed the first
time (including the camera bubble's helper, about 100 MB), starts the server
and opens the setup page. Then do steps 2 and 3 below.

**1. Start the server** (in the project folder):

```bash
npm install
```

```bash
npm start
```

The first start prints a setup link. Open it and create the owner account.
The library then shows a **Set up recording** card with the extensions page's
address and the extension folder, each with a Copy button. **Not now** puts it
away. Opened from another computer, it says the extension folder is on the
server's computer and to sign in with name, password and address.

**2. Install the extension:**

1. Open `edge://extensions` (Edge) or `chrome://extensions` (Chrome) and turn
   on **Developer mode**.
2. Click **Load unpacked** and choose the `extension` folder.
3. A setup tab opens. Click **Allow camera and microphone**.
4. Pin the extension (it is called **Recorder**) from the puzzle-piece menu.

**3. Connect them:** on the setup tab click **Connect to the server on this
computer**, then **Connect this extension** on the page that opens. Nothing is
typed: the server hands the extension a single-use code that works for two
minutes, and the extension trades it for its sign-in. The card in the library
changes to **Extension connected ✓**. For a server on another computer, open the
extension's **Settings** and sign in with the server's address, your name and
your password.

**4. Optional, download the AI models now** (about 2.7 GB) instead of waiting
during your first recording:

```bash
npm run models
```

**Upgrading from 0.2.0, 0.3.0 or 0.4.0:** replace the code and run `npm install`. The database
upgrades itself on first start; nothing is removed and existing links keep
working. Copy the `server/data` folder first if you want to be able to go back.

## Record

Open the page you want to show, click the extension's button, choose what to
record and press **Start recording** (or Enter). The 3-second countdown can be
clicked to start at once.

| Mode | What you get |
|---|---|
| Screen + camera | The tab, window or screen, with a camera bubble you can drag and resize |
| Screen only | No camera |
| Camera only | Full-frame camera in its own tab |

The recording uploads while you record, so the link is ready when you stop. A
pinned tab appears while recording; it does the capturing. Closing it ends the
recording, and what was captured up to then is kept. Without a server the
extension still works: recordings stay in its own library and can be
downloaded as `.webm`.

**Camera and microphone** (under **Options** in the popup, remembered):

- **Camera background:** no blur, light blur or strong blur. Works for the
  bubble and for camera-only recordings, and can be changed while recording.
  The blur is worked out on your computer; no picture leaves it.
- **Bubble:** small, medium or large; circle or rounded rectangle; mirrored or
  not. Also changeable during a recording from the camera button in the toolbar.
- **Reduce background noise** and **Cancel echo**, both on by default, using
  the browser's own sound clean-up. They apply from the next recording.
- **Float over other apps:** when you share your whole screen, the camera sits
  in a round bubble above every app, with no window frame and no extra click,
  so it is in the video wherever you work. Clicks beside the bubble reach the
  app underneath. Hover over it for the time, pause, restart and delete; drag
  it anywhere and it opens there next time. Size, shape, mirror and blur follow
  the popup and the page toolbar. Screen-only recordings get just a small
  control pill. The bubble is a small helper app (Electron) that the server on
  this computer starts for the recording and closes when it ends; it needs the
  server on the same computer and the owner's account, and makes no network
  requests. If you share one tab or window instead, the camera stays on your
  browser tabs. Without the helper (server on another computer, the helper not
  installed, or `TAPECAST_DESKTOP_BUBBLE=0`) the camera stays on your browser
  tabs and the recorder tab says why; **Without it, use a square browser
  window** under **Options** then floats it in a small browser window instead.
  If the bubble cannot start, takes more than 10 seconds to come up, or closes,
  the camera stays on (or returns to) your browser tabs, or, with the square
  window turned on, the recorder tab offers it with one click. After two failed
  starts the bubble is tried again five minutes later.
  On Windows, desktop apps must be allowed to use the camera (Settings →
  Privacy & security → Camera). Turn floating off under **Options**. Tab
  recordings keep the bubble on the page.
- **The browser's sharing bar:** while a window or the screen is shared, the
  browser shows "Recorder is sharing your screen" with **Stop sharing** and
  **Hide**. The browser draws it and no extension can remove it; **Hide** tucks
  it away.

**Tools on the page while recording** (in the recording toolbar):

- **Pen:** draw on the page in one of four colours. Strokes fade after a few
  seconds, or turn on **Keep** and use **Clear**. Esc stops drawing.
- **Highlight clicks:** a ring pulses where you press. Also a checkbox in the
  popup; off by default.
- **Blur:** click things on the page to blur or unblur them, **Unblur all**,
  Esc when done. Blur gets stronger for larger text and pictures, so headlines
  and logos are hidden as well as small print. If a page keeps undoing it,
  the extension covers the item with a plain block and says so. Everything is undone
  when the recording stops or is cancelled, including on pages you come back to
  with Back or Forward.
- **Speaker notes:** a small separate window, from the popup or the toolbar.
  Notes are saved on this computer, with text size and optional auto-scroll.
- **Restart** and **Delete** (cancel) ask first; a take shorter than three
  seconds is deleted without asking.

| Shortcut | Action |
|---|---|
| Alt+Shift+R | Open the recorder |
| Alt+Shift+P | Pause or resume |
| Alt+Shift+S | Stop and save |
| Alt+Shift+X | Cancel and delete (at once, without asking) |
| (none) | Drawing on or off |
| (none) | Blur on or off |

Chrome lets an extension suggest only four keys. Set the other two at
`chrome://extensions/shortcuts` or from **Keyboard shortcuts** in the
extension's Settings.

## Upload a video file

On **Your videos**, press **Upload a video** or drop files anywhere on the
page. MP4, MOV, WebM and MKV files up to the size limit (4 GB unless
`MAX_VIDEO_BYTES` says otherwise) and 4 hours long are accepted. Files are sent
in 8 MB pieces with a progress bar and **Cancel upload**; several files go one
after another. Each person can have three uploads under way at a time (one left
behind stops counting after half an hour) and can start 20 an hour.

When the file has arrived, the server checks it in its queue: it must start
like a QuickTime/MP4 or Matroska/WebM file, have a picture ffmpeg can decode,
and be at most 4 hours long, measured from the file itself, not what its header
claims. A file that fails stays in your library as "Could not be made", with
the reason on its page; the file itself is deleted. An uploaded video then works like a recording: MP4,
thumbnail, transcript, summary, editing, combining, sharing, documents and
download. Phone videos are turned the way the phone showed them. If no MP4 can
be made, the download is the file as it was sent.

The title is the file name without its extension. A name a person chose is
kept like a typed title; a name a camera, phone or screen recorder made up
(`IMG_4021`, `VID_20240301_…`, `Screen Recording 2024-03-01 at …`) is only a
stand-in that the AI title replaces.

## What each video gets

Open the link, or **Your videos** at the server address.

**Watching**

- **MP4** (H.264 and AAC) that plays in every browser and seeks instantly.
- **Transcript and captions**, with search; click a line to jump to it.
  Download as captions (`.vtt`), subtitles (`.srt`) or plain text.
- **Title, summary and chapters** written from the transcript. A title you type
  is never replaced.
- The **spoken language** is heard in each video and shown next to the date.
  The owner can pick another under the editor and redo the transcript; the
  summary, chapters and documents are written in that language.
- **Comments**, optionally tied to a moment, with one level of replies. Members
  comment under their name; guests only give a name. Markers on a strip under
  the player show where comments and reactions are.
- **Reactions:** 👍 ❤️ 😂 😮 🎉 👏 at the current moment.
- Playback speed, `?t=83` or `?t=1m23s` links that start at a moment, and a
  download button.

**For the person who recorded it**

- **Insights:** views, unique viewers, average share watched, how many watched
  it all, a curve of how many were still watching at each moment, button
  clicks, and who watched (member name or "Guest").
- **Activity:** a feed of comments, replies, reactions and viewers on your
  videos, and replies to your comments elsewhere, with an unread count in the
  header.
- **Editing:** trim the start and end, shorten long pauses, remove filler
  words ("um", "uh"), and cut out any number of sections in the middle. Preview
  before applying. Transcript, captions, chapters, comments and insights follow
  the cut. The full recording is kept and can be restored.
- **Fix wording:** retype a transcript line. Captions, downloads and search use
  the corrected text; the timing stays.
- **Documents** written by the local AI from the transcript: a step-by-step
  guide, a bug report, meeting-style notes, or a short message with the link.
  Edit, copy, download as `.md`, and optionally show to viewers.
- **Thumbnail:** use the frame showing now, upload a picture, or go back to
  the automatic one.
- **Share dialog:** who can watch, a password, embed code, a button, and the
  switches below.

## Sharing

**Who can watch**, chosen per video in the Share dialog:

| Setting | Who |
|---|---|
| Anyone with the link | The default, as before |
| Signed-in members | People with an account on this server |
| Anyone with the link and a password | Password of 6 to 200 characters, typed on the page, never put in an address |
| Only me | Private |

Videos that are not open to everyone show no title, summary or thumbnail in
link previews. Changing who can watch, or the password, makes everyone who was
watching get in again. Video files of protected videos are served from
addresses that carry a signed token and stop working after 6 to 7 hours; the
player renews them by itself.

**Switches:** allow downloads (on by default; off hides the button and refuses
the download, but cannot stop someone saving the stream) and allow embedding
(on by default).

**Embed:** `/embed/<id>` is a small player for other websites, with captions,
chapters, `?t=`, the button and a password form when needed, but no comments.
The Share dialog gives the embed code. Views inside embeds are counted. An
oEmbed address (`/api/oembed?url=<link>`) lets sites that support it embed from
the link alone. Members-only videos cannot use a visitor's sign-in inside
another website (browsers keep it away) and offer "Open the video page" instead.

**Button (call to action):** a label up to 40 characters and an `http` or
`https` address, shown next to the title and over the player when the video
ends.

## Library

- **My videos** and **Team** tabs. Search covers titles, summaries and
  everything said; sort by newest, oldest, most viewed or title.
- **Folders** for your own videos (one level). Deleting a folder never deletes
  videos.
- Select several videos to move, delete or **combine** them.
- **Combine** joins two or more of your finished videos, in the order you
  choose, into a new video with its own transcript, title and summary. The
  originals stay. Up to 20 videos and 4 hours. The first video decides the
  frame size; others get black bars. Comments, chapters and views of the clips
  are not carried over. The new video is shared no more widely than its most
  private clip; you can change that afterwards in Share.

## People

The owner creates invite links under **Settings → People** on the server. Each
link makes one account and lasts seven days. Everyone has their own library and
signs their own extension in.

**Team library:** each video has a **Show in team library** switch in its Share
dialog, and Settings has one for all your new videos; both are off by default.
Every member can find and watch listed videos, even ones with a password, and
comment on them. Only the owner of a video sees its insights and can edit,
move or delete it. A private video cannot be listed.

Removing someone moves their videos to the owner, so shared links keep working.
Their comments stay under their name; their views and reactions stay in the
numbers without a name.

## Workspace

The owner's **Settings → Workspace** sets:

- a **name** (empty by default), shown at the top of every page, on the
  sign-in page, the watch page and the embedded player, and in page titles.
  With no name and no logo, pages show no product name at all: titles read
  "Sign in", "Library" or the video's title, and link previews name no site;
- a **logo** (PNG, JPEG or WebP up to 1 MB), redrawn by ffmpeg as a PNG at most
  256 pixels tall with nothing else from the file kept; it replaces the icon
  and name in the header;
- an **accent colour** for buttons, highlights and links. Text on it is dark or
  white, whichever is easier to read, and links in it are darkened or lightened
  until they read on the page;
- what **new videos start with**: who can watch (anyone with the link, or
  members), comments (anyone, members, off), downloads and embedding. These
  apply to new recordings and uploads only; each person's "List my new videos
  in the team library" still applies on top.

## Sharing with people outside your computer

By default the server only answers on the computer it runs on, so links start
with `http://localhost:8787` and open only there. To share:

- **On your home or office network:** set `HOST=0.0.0.0` and
  `PUBLIC_URL=http://<your computer's network address>:8787`.
- **Anywhere:** give the server a public HTTPS address and set `PUBLIC_URL` to
  it. A tunnel does this without opening ports on your router, for example
  Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:8787`) or
  Tailscale Funnel (`tailscale funnel 8787`). Neither has been tested with
  this project yet.

Links work only while your computer is on and the server is running.

## Privacy

- Viewers are told apart by their account or by a random cookie (`tc_viewer`,
  one year). Only a hash of that cookie is stored. IP addresses and browser
  details are never stored, so view numbers are best effort: someone who
  clears cookies counts as a new viewer.
- Nothing is sent anywhere except between your browsers, the extension and your
  server. The extension's test fails if any extension page asks for an outside
  address.

## Settings

Copy `.env.example` to `.env` and edit it, or set environment variables.

| Setting | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | address you browse to | What share links start with |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | Where the server listens |
| `DATA_DIR` | `server/data` | Database, videos and models |
| `WHISPER_LANGUAGE` | `auto` | `auto` hears the language in each video; or a code such as `en` or `de` |
| `WHISPER_MODEL` | `small` | `base` is faster, `large-v3-turbo` more accurate |
| `LLM_MODEL` | Qwen3 4B Instruct, 4-bit | Any GGUF model address or file path |
| `TAPECAST_AI` | on | `0` turns off transcripts, summaries and documents |
| `TAPECAST_DESKTOP_BUBBLE` | on | `0` turns off the round camera bubble over other apps |

## The AI, plainly

- Speech to text is OpenAI's Whisper (Apache 2.0), run through
  `@huggingface/transformers`. The default `small` model is about 240 MB.
- Titles, summaries, chapters and documents come from Qwen3 4B Instruct
  (Apache 2.0), run through `node-llama-cpp`. The default file is about 2.5 GB.
  It uses the graphics card when it can (Metal on Apple silicon, CUDA or Vulkan
  elsewhere) and the processor otherwise.
- Measured on a 4-core machine with no graphics card: an 84 second recording
  was fully processed in about 90 seconds (roughly 15 s to convert, 40 s to
  transcribe, 30 to 45 s to summarize). Summarizing a 45 minute transcript took
  about 10 minutes. One video is processed at a time.
- Documents are slower: on the same machine, 15 s to 4 minutes per document
  for that 84 second recording. A guide costs about one model request per 16
  caption lines, so a guide for a 10 minute recording can take 20 minutes or
  more. Progress is shown and the page can be left.
- Memory: the language model used about 4 GB while working, and nothing in
  between. On a computer with 8 GB or less, pick a smaller `LLM_MODEL` or set
  `TAPECAST_AI=0`.
- The spoken language is heard by Whisper itself from up to 30 seconds of
  speech at the start, which takes about a second. In testing it was right for
  English (three samples) and for synthesized German, Spanish and French
  speech, including with noise and a 3 second clip, with 96 to 99.9% certainty.
  It has not been tried with real people speaking languages other than
  English. Below 50% (music, noise) English is used. The owner can correct it
  per video. Document headings stay in English, and numbers are only
  recognised when said in English words, so a document in another language
  may lose a sentence that has a number.
- A small local model is not as good as the large hosted models behind Loom.
  Titles and summaries were accurate but plain in testing. Chapters are less
  reliable on long recordings. Documents keep close to the speaker's words and
  can miss a step or an action item, or guess what "expected" means in a bug
  report. Times always point at real caption lines, and sentences with numbers
  nobody said are removed, but read a document before passing it on.
- Filler-word removal depends on the speech model writing the "um" down, and
  Whisper often leaves hesitations out of its transcript.

## Test

```bash
npm test
```

runs the server test: accounts, uploads, MP4 conversion, the real transcript,
summary and document models, editing, comments, views, sharing, the library,
combining, uploaded files, spoken-language detection, workspace branding,
upgrading a 0.2.0 data folder, and the pages in a browser. It needs
`ffmpeg` and `ffprobe`, downloads the models on first use, and uses Playwright
for the browser part if it is installed. `TAPECAST_AI=0 npm test` skips the AI.

```bash
xvfb-run -a npm run test:extension
```

loads the extension into Chromium with a fake camera and microphone, records a
tab, the screen and the camera, uses every page tool and camera option, signs
in to a test server and checks the results, including that the drawing and the
blur are in the recorded video, that the window floating the camera over
other apps is in a recorded screen video, and that sharing one tab keeps the
camera in the video. Its browser can reach nothing but this
computer. It needs Playwright (`npm i -D playwright`, then
`npx playwright install chromium`). On a machine with a display, leave out
`xvfb-run -a`. `ALL_SITES=1` also tests the bubble following you between tabs.

```bash
xvfb-run -a node test/desktop.mjs
```

starts the round bubble helper with a fake camera and checks its window (frameless,
transparent, on top, out of the taskbar), that clicks beside it go through,
its controls, saving its place, that it closes when the recording ends or the
server stops or is killed, that it makes no network requests, and that the
bubble routes refuse anyone but the owner's extension on this computer. It
needs Electron (`npm install` fetches it). `xcompmgr`, `xdotool` and
`x11-utils` are used when installed and their checks skipped otherwise.

```bash
xvfb-run -a node test/first-run.mjs
```

walks a new user from creating the account to connecting the extension and
counts the clicks.

Last results: server 594 checks passed with the real models
(558 with `TAPECAST_AI=0`); extension 237 (238 with `ALL_SITES=1`); desktop
bubble 40; first run 7. All on Linux in Chromium only; Windows, macOS and Edge
were not tested.

## Limits

- When recording a window or the whole screen, the page tools (pen, blur,
  click rings) only work on web pages in the browser. The camera floats over
  other apps only when the whole screen is shared. For one tab or window it
  stays on browser tabs, so it is not in a recording of another app's window.
- The round bubble was tested on Linux only. On Windows and macOS its
  transparency, click-through, staying on top and keeping out of Alt+Tab follow
  Electron's documentation but were not run. It stays above maximised and
  borderless full-screen apps, but not above games in exclusive full screen,
  and another always-on-top window (a slide show) may cover it. The bubble
  cannot take the keyboard, so its controls are mouse only (the Alt+Shift
  shortcuts work). It is sized with S/M/L, not by dragging. The first
  whole-screen recording on a slow computer can wait up to 10 seconds for the
  bubble's camera. The camera is matched to the one chosen in the browser by
  its name. On macOS the camera prompt names "Electron", and the task manager
  shows "electron" on every system. The helper adds about 100 MB to download
  (about 250 MB on disk). On Linux it runs as an X11 window: on Wayland it needs
  XWayland and is not offered without it, and without a desktop compositor its
  corners show black.
- The square browser window (the opt-in fallback) has the browser's title bar;
  only dragging its edge resizes it, and it needs a click in the recorder tab
  to open.
- Connecting without typing works only when the server is reached as
  `localhost` or `127.0.0.1`; otherwise sign in from the extension's Settings.
- The bubble, the toolbar and the page tools are part of the page, so a tab
  recording shows them. Camera-only recordings have no page tools. Speaker
  notes are never in a tab recording, but are in a window or screen recording
  if they are on what you share.
- Without **Allow on all sites** (extension setup page), the bubble and controls
  stay on the site you started from. The recording continues either way.
- Browser pages (`chrome://`, the Web Store) cannot show the toolbar or be
  recorded as a tab; use **Window or screen** there.
- Page blur clears if the page reloads or the site redraws the blurred part. A
  blur that would shift the layout is refused; blur the items inside instead.
  Click rings do not show for clicks inside embedded frames. Drawings stay
  fixed to the window when the page scrolls.
- Camera blur without a graphics card ran at about 15 to 20 pictures a second in
  testing (about 12 at 1080p), and was only tested with a still portrait, not a
  live person. Edges such as hair and hands can look soft. If it cannot start,
  the camera is shown without blur and a notice says so.
- The unpacked extension is about 12 MB, nearly all of it the blur program.
- A protected video's file address works for whoever has it until it runs out
  (at most 7 hours) or access changes. Turning downloads off cannot stop
  someone saving the stream.
- Rate limits are kept in memory and reset when the server restarts. Wrong
  passwords are slowed down, never locked out. For each name five tries go
  through at once, then each waits longer (0.25, 0.5, 1, 2, then 3 seconds); a
  try that would wait longer is turned away at once. A browser that signed in
  to that account before is not slowed for its sign-ins, one at a time. Its
  `tc_device` cookie lasts a year, gets a new value at every sign-in, is stored
  only as a hash, and stops counting for every other browser when the password
  is changed. Someone hammering a name gets one guess every 3 seconds, about
  29,000 a day, so do not use a common password. While that goes on, signing
  in from a new browser can be turned away ("Wait a few seconds"). Video
  passwords are slowed the same way per video, except for a browser that opened
  the video with its current password. The extension's sign-in is slowed like
  a new browser's.
- Recordings over 4 hours are not converted to MP4; they play as recorded.
- Uploads cannot be resumed after the page is closed. Phone video in HDR or
  10-bit colour is converted to ordinary colour without adjustment and may look
  washed out; uploads were tested with generated files, not real phone videos.
- After a crash, the next start stops ffmpeg runs the server left behind. This
  uses `ps`; on Windows a leftover ffmpeg runs to its end, harmlessly.
- Each library list shows at most 500 videos.
- Not built yet: single sign-on, roles beyond owner and member, a full desktop
  recorder app and mobile apps. See the comparison in [docs/server.md](docs/server.md).

## Third-party code

- Camera blur uses MediaPipe Tasks Vision 0.10.35 and Google's selfie
  segmenter model (Apache 2.0), copied into `extension/vendor/mediapipe/` with
  their licence and a NOTICE listing each file's source and checksum. Nothing
  is downloaded when the extension runs. Version 0.10.35 is kept on purpose:
  later releases report usage figures to Google.
- The bundled `ffmpeg-static` package downloads an ffmpeg build under the GPL.
  The server uses an `ffmpeg` already on your PATH first.
- `test/assets/speech-de.ogg` is German speech made with Piper TTS, voice
  de_DE-thorsten-medium, trained on the CC0 Thorsten-Voice dataset.

## Layout

```
extension/                       the Chrome extension (no build step)
  background/service-worker.js   session state, tab and overlay orchestration
  recorder/                      the pinned tab: capture, mixing, MediaRecorder
  recorder/desktop.js            talks to the round bubble through the server
  recorder/float.js              the opt-in square floating browser window
  content/overlay.js             camera bubble, countdown, toolbar (injected)
  content/tools.js               pen, click rings, page blur
  camera/                        the bubble's camera frame
  notes/                         speaker notes window
  popup/  setup/  options/       start form, permissions, connecting, sign-in
  lib/server.js                  finds the local server and connects to it
  viewer/                        the extension's own library
  lib/background-blur.js         camera background blur
  lib/                           WebM header fix, IndexedDB storage, uploader
  vendor/mediapipe/              third-party blur engine and model
launch.mjs                       what the Start files run
desktop/                         the round camera bubble (Electron helper)
server/
  server.mjs                     routes
  lib/                           accounts, database, jobs, ffmpeg, edits,
                                 views, comments, sharing, folders, documents
  lib/uploads.mjs                checks on uploaded video files
  lib/workspace.mjs              workspace name, logo, colour and defaults
  lib/bubble.mjs                 starts and talks to the bubble helper
  lib/pairing.mjs                connecting the extension without typing
  ai/worker.mjs                  speech and language models, in their own process
  web/                           the pages people use
  web/upload.js                  uploading files from the library page
test/server.mjs                  server test
test/e2e.mjs                     extension test
test/desktop.mjs                 round bubble test
test/first-run.mjs               a new user's first steps, with click counts
test/assets/                     test clips, a 0.2.0 data folder, a portrait
docs/                            how Loom's extension works; how this server works
```
