// Uploading video files from this computer on the library page: the "Upload a
// video" button and dropping files onto the page. A file is sent in pieces, the
// way the extension sends a recording, so it is never held in memory whole and
// the server writes it to disk as it comes. Several files go one after another.
import { $, ApiError, api, setState } from './common.js';

const PIECE_BYTES = 8 * 1024 ** 2;
const RETRY_MS = [1000, 3000];
const ACCEPTED = /\.(mp4|mov|m4v|webm|mkv)$/i;
// How long the page follows the checking of a file before leaving the rest to the library.
const CHECK_WAIT_MS = 20_000;

/**
 * Sends one piece; a dropped connection or a server error is tried again a
 * couple of times, a refusal is not. The signal stops it at once.
 */
async function sendPiece(id, seq, blob, signal) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(`/api/videos/${id}/chunks/${seq}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
        signal,
      });
      if (response.ok) return;
      const data = await response.json().catch(() => null);
      throw new ApiError(response.status, data?.error || `The server answered ${response.status}.`);
    } catch (error) {
      const retry = !signal.aborted && attempt < RETRY_MS.length && !(error instanceof ApiError && error.status < 500);
      if (!retry) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS[attempt]));
    }
  }
}

const percent = (fraction) => `${Math.floor(fraction * 100)}%`;

/** page: { reload() } from the library page. */
export function setUpUpload(page) {
  const box = $('upload-box');
  const queue = [];
  let current = null; // { file, id, controller }

  function show(file, fraction, text) {
    box.hidden = false;
    $('upload-name').textContent = file.name;
    $('upload-progress').value = fraction;
    $('upload-progress').textContent = percent(fraction);
    setState($('upload-state'), text);
  }

  function finish(text, kind) {
    $('upload-cancel').hidden = true;
    $('upload-close').hidden = false;
    setState($('upload-state'), text, kind);
  }

  /**
   * Follows the checking of an uploaded file for a while, so that a file the
   * server refuses is reported here. Resolves with the refusal, or '' once the
   * file passed or the queue is taking long (the library shows the rest).
   */
  async function checked(id) {
    for (let waited = 0; waited < CHECK_WAIT_MS; waited += 1000) {
      const view = await api('GET', `/watch/${id}`).catch(() => null);
      const step = view?.steps.check;
      if (!step || step.state === 'done') return '';
      if (step.state === 'failed') return step.text;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return '';
  }

  async function send(file) {
    const controller = new AbortController();
    current = { file, id: null, controller };
    $('upload-cancel').hidden = false;
    $('upload-close').hidden = true;
    show(file, 0, 'Starting…');
    let sent = false; // once the server has the whole file, it is never deleted from here
    try {
      if (!ACCEPTED.test(file.name)) throw new Error('Choose an MP4, MOV, WebM or MKV file.');
      const created = await api('POST', '/videos', { upload: { name: file.name, size: file.size } });
      current.id = created.id;
      const piece = Math.min(PIECE_BYTES, created.chunkBytes || PIECE_BYTES);
      for (let from = 0, seq = 0; from < file.size; from += piece, seq += 1) {
        await sendPiece(created.id, seq, file.slice(from, from + piece), controller.signal);
        const fraction = Math.min(file.size, from + piece) / file.size;
        show(file, fraction, `Uploading… ${percent(fraction)}`);
      }
      sent = true;
      $('upload-cancel').hidden = true;
      setState($('upload-state'), 'Checking the file…');
      await api('POST', `/videos/${created.id}/complete`, {});
      page.reload();
      const refusal = await checked(created.id);
      current = null;
      if (refusal) finish(refusal, 'bad');
      else finish(queue.length ? 'Uploaded. The next file starts now.' : 'Uploaded. It is being prepared and appears below.', 'ok');
      page.reload();
    } catch (error) {
      const cancelled = controller.signal.aborted;
      // What arrived of a file that will not be finished is of no use. A file that arrived whole is the server's
      // to deal with: it may have been accepted even when its answer did not get here.
      if (current?.id && !sent) api('DELETE', `/videos/${current.id}`).catch(() => {});
      current = null;
      if (cancelled) finish('Upload cancelled.');
      else if (sent && !(error instanceof ApiError && error.status < 500)) finish(`${file.name} arrived, but the server did not confirm it. Look for it in your videos in a moment.`, 'bad');
      else finish(error instanceof TypeError ? `The upload stopped: the server could not be reached. ${file.name} was not uploaded.` : error.message, 'bad');
    }
  }

  async function drain() {
    while (queue.length && !current) await send(queue.shift());
  }

  function add(files) {
    queue.push(...files);
    if (!current) drain();
  }

  $('upload').addEventListener('click', () => $('upload-file').click());
  $('upload-file').addEventListener('change', () => {
    add([...$('upload-file').files]);
    $('upload-file').value = '';
  });
  $('upload-cancel').addEventListener('click', () => {
    queue.length = 0;
    current?.controller.abort();
  });
  $('upload-close').addEventListener('click', () => {
    box.hidden = true;
    $('upload').focus();
  });

  // Dropping files anywhere on the page uploads them. Counting enters and leaves keeps the hint up while the pointer crosses the cards.
  let over = 0;
  const carriesFiles = (event) => event.dataTransfer?.types.includes('Files');
  document.addEventListener('dragenter', (event) => {
    if (!carriesFiles(event)) return;
    over += 1;
    $('drop').hidden = false;
  });
  document.addEventListener('dragleave', (event) => {
    if (!carriesFiles(event)) return;
    over = Math.max(0, over - 1);
    if (!over) $('drop').hidden = true;
  });
  document.addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('drop', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    over = 0;
    $('drop').hidden = true;
    add([...event.dataTransfer.files]);
  });

  // Leaving the page would stop the upload half way.
  window.addEventListener('beforeunload', (event) => {
    if (current) event.preventDefault();
  });
}
