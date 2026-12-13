# How Loom's Chrome extension records

What the shipped extension does, read from the public package, and what Tapecast
does in each place. Nothing here was observed at runtime: these are static
readings of the bundles, and they describe version 5.5.219 only.

- **Target:** Loom – Screen Recorder & Screen Capture, version 5.5.219, extension
  id `liecbddmkiiihnedobmlmillhodjkdmb`, downloaded from the Chrome Web Store.
  Package SHA-256 `6ecba4e6657aa6d7f2a1ff5e56b08259eaec30f8f77fcc37724cb6429c8dc729`.
- **Tool:** [REA](https://github.com/morluto/rea) 7.1.0,
  `rea analyze-javascript-application <unpacked> --semantic-analysis structure-only`.
- **Locations** below are `file @character-offset` into the minified bundle.

## What REA produced, and where it stopped

REA parsed all 63 JavaScript files (1.2 million syntax nodes, no parse failures)
and built an application graph of 5,428 nodes: 11 HTML entry points, 39 network
endpoints, 2 workers and 1 IndexedDB store.

The useful result was localisation. Every recording-related server call
(`StartNewRecordingSession`, `CompleteVideo`, `DeleteVideo`,
`SetAutoDetectedVideoLinks`) and most `fetch` / `WebSocket` call sites sit in
`js/pinnedTab.js`, which told me the recorder is that page and not the service
worker or the content script.

It did not get further than that. I ran the structural pass only, and even
there nine of the largest files, including `sw.js` and `content.js`, hit REA's
alias-state limit ("member-mutation analysis scheduled more than 524288 alias
states"), so there are no data-flow facts for them. The call-site details below
were read directly from the bundle text at the places REA and a text search
pointed to.

## Findings

| # | What Loom does | Where |
|---|---|---|
| 1 | Manifest V3 with a service worker. Permissions include `tabCapture`, `desktopCapture`, `scripting`, `activeTab`, `storage` and `<all_urls>`. There is no `offscreen` permission. | `manifest.json` |
| 2 | The recorder is a **pinned tab**: the worker opens `html/pinnedTab.html?recordingAttemptId=…` with `pinned: true, index: 0`. | `js/sw.js @3003957` |
| 3 | The recording UI is not a declared content script. The worker injects `js/content.js` on demand with `chrome.scripting.executeScript`. The popup is 20 KB and only sends messages. | `js/sw.js @2916177`, `js/popup.js` |
| 4 | **Current tab:** `chrome.tabCapture.getMediaStreamId({ targetTabId })`, then a tab capture with `chromeMediaSource: "tab"`, 20–30 fps, capped at the chosen resolution. If that fails it falls back to the system picker limited to tabs. | `js/pinnedTab.js @522734, @525379` |
| 5 | **Window or screen:** `chrome.desktopCapture.chooseDesktopMedia(["screen","window","tab","audio"])`, then legacy `getUserMedia` with `chromeMediaSource: "desktop"`. `getDisplayMedia` is not used anywhere, which avoids its need for a click inside the recorder page. | `js/pinnedTab.js @522152, @525033` |
| 6 | Resolution is 1280×720 by default and 1920×1080 on request. | `js/pinnedTab.js @466853` |
| 7 | Encoding is `MediaRecorder` to `video/webm`, VP9 if supported, otherwise VP8. Video bitrate depends on width (VP8 2/4/6 Mbps and VP9 1.8/3.6/5.4 Mbps at ≤640/≤1280/≤1920 px). Audio is Opus at 128 kbps. The key-frame interval equals the 4 s segment length. | `js/pinnedTab.js @357133–@359028, @435008` |
| 8 | Data is pulled with `requestData()` every 5 s, and a watchdog stops the recorder if nothing arrives for 10 s. | `js/pinnedTab.js @359117, @420705` |
| 9 | Microphone and tab audio are mixed in a 48 kHz `AudioContext` into one mono destination track. | `js/pinnedTab.js @555770` |
| 10 | Segments are **uploaded while recording** to object storage (direct, with a fallback destination and a proxy URL), and the server is told about the session through GraphQL mutations. My inference: this is why a link exists the moment recording stops. | `js/pinnedTab.js @413303, @141639`; REA endpoint nodes |
| 11 | A second pipeline packages segments in the browser: an AudioWorklet (`audio-data-processor`), video and audio muxers, a bundled `tsmuxer.wasm`, and a `packagerType` of `dash` (default) or `hls`. | `js/pinnedTab.js @377751, @404441, @416895`; `js/tsmuxer.wasm` |
| 12 | The **camera bubble is an iframe** of an extension page (`html/bubble.html`, `allow="camera;microphone"`) placed in the web page. The frame opens the camera itself. In a tab recording the bubble is therefore simply part of the captured page; the recorder does not composite it. | `js/content.js @3724119, @3724831`; `js/bubble.js @156684` |
| 13 | The injected UI includes a hidden iframe of an extension page named `permissionsCheck.html` with `allow="camera;microphone"`. From the name, it checks or requests those permissions for the extension's origin; I did not read that page's code. | `js/content.js @4354802, @4362898` |
| 14 | Pause, cancel and restart are `chrome.commands` shortcuts handled in the worker. | `js/sw.js @3051101` |

Also present and not investigated: virtual backgrounds (a worker that loads a
TFLite model), console and network event capture for bug reports, Gmail and
link-preview content scripts, and screenshots.

## What Tapecast took from this

| Loom | Tapecast |
|---|---|
| Recorder in a pinned tab (2) | Same. It is the simplest page that can hold streams for a long session and call both capture APIs without a click. |
| UI injected on demand (3) | Same, which is why Tapecast needs no site access by default: `activeTab` covers the tab you start from. |
| `tabCapture` and `desktopCapture` stream ids (4, 5) | Same APIs. No fallback picker for tabs; a refused tab capture is explained instead. |
| WebM, VP9 then VP8, bitrate by width, Opus 128 kbps (7) | Same approach with Tapecast's own bitrate table. |
| `requestData()` timer and watchdog (8) | `MediaRecorder.start(3000)` instead. No watchdog yet. |
| 48 kHz mix (9) | Same, plus playing captured tab audio back so the tab is not silenced. |
| Segment upload to cloud storage during recording (10) | Chunks go to IndexedDB first, and to your own server during recording if one is configured. |
| DASH/HLS packaging in the browser (11) | Not done. One progressive WebM file, with the duration written into its header afterwards. |
| Camera bubble as an extension iframe (12) | Same. |
| Hidden permission iframe (13) | A visible setup page instead. |

Tapecast contains no Loom code, assets, names or endpoints, and does not talk to
Loom's service. Loom's terms may restrict reverse engineering; whether this
analysis is permitted for you is yours to confirm.
