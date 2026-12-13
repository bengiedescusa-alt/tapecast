// Background blur for the camera. A small model (MediaPipe's selfie segmenter,
// kept in vendor/mediapipe) marks which parts of each picture are a person, and
// everything else is blurred. It all runs in this browser: the model and its
// code are part of the extension and nothing is sent or fetched anywhere.

const VENDOR = new URL('../vendor/mediapipe/', import.meta.url).href;

// The background is blurred on a small copy of the picture and scaled back up,
// which costs far less than blurring every pixel and looks the same.
const WORK_SIDE = 240; // shorter side of that copy, in pixels
const BLUR_PX = { light: 3.5, strong: 9 }; // blur radius on the small copy
const PAD = 24; // spare border around the small copy, so its edges blur cleanly
// How sure the model must be that a pixel is a person: below the first number
// the pixel is background, above the second it is the person, between them it fades.
const EDGE = [0.4, 0.8];
const EDGE_BLUR_PX = 1.2; // softens the outline, in pixels of the model's own picture
// Segmenting is most of the work. When a picture takes longer than this, the
// outline from the picture before is reused for the next one.
const SLOW_MS = 30;

/** Width and height of a video element or a video frame. */
export function sizeOf(source) {
  return source.videoWidth ? [source.videoWidth, source.videoHeight] : [source.displayWidth, source.displayHeight];
}

/**
 * Loads the model. Rejects when this browser cannot run it. The model runs on
 * the processor: it is small enough for that, and it then behaves the same on
 * every computer, with or without a graphics card.
 */
export async function loadBackgroundBlur() {
  const { ImageSegmenter } = await import('../vendor/mediapipe/vision_bundle.mjs');
  const segmenter = await ImageSegmenter.createFromOptions(
    { wasmLoaderPath: `${VENDOR}wasm/vision_wasm_internal.js`, wasmBinaryPath: `${VENDOR}wasm/vision_wasm_internal.wasm` },
    {
      baseOptions: { modelAssetPath: `${VENDOR}selfie_segmenter.tflite`, delegate: 'CPU' },
      runningMode: 'VIDEO',
      outputConfidenceMasks: true,
      outputCategoryMask: false,
    },
  );
  return new BackgroundBlur(segmenter);
}

class BackgroundBlur {
  constructor(segmenter) {
    this.segmenter = segmenter;
    this.mask = new OffscreenCanvas(1, 1); // the person, as transparency
    this.outline = new OffscreenCanvas(1, 1); // the same with a soft edge
    this.shrunk = new OffscreenCanvas(1, 1); // a small copy of the picture: what the model looks at
    this.small = new OffscreenCanvas(1, 1); // that copy blurred, with a spare border
    this.pixels = null;
    this.reuse = false;
    this.lastStamp = 0;
    /** What the test reads: pictures done, pictures a second, milliseconds spent on each. */
    this.status = { frames: 0, fps: 0, ms: 0 };
    this.window = { since: performance.now(), frames: 0, spent: 0 };
  }

  /** Turns the model's answer (how sure it is, per pixel, that this is a person) into transparency. */
  readMask(result) {
    const confidence = result.confidenceMasks[0];
    const { width, height } = confidence;
    if (this.mask.width !== width || this.mask.height !== height) {
      this.mask.width = this.outline.width = width;
      this.mask.height = this.outline.height = height;
      this.pixels = new ImageData(width, height);
    }
    const values = confidence.getAsFloat32Array();
    const { data } = this.pixels;
    const [low, high] = EDGE;
    for (let i = 0; i < values.length; i += 1) {
      const t = Math.min(1, Math.max(0, (values[i] - low) / (high - low)));
      data[i * 4 + 3] = t * t * (3 - 2 * t) * 255;
    }
    this.mask.getContext('2d').putImageData(this.pixels, 0, 0);

    // Drawn twice, the first time a little too large, so the blur has something
    // to mix with at the border and a person at the picture's edge is not faded there.
    const ctx = this.outline.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    ctx.filter = `blur(${EDGE_BLUR_PX}px)`;
    ctx.drawImage(this.mask, -4, -4, width + 8, height + 8);
    ctx.drawImage(this.mask, 0, 0);
    ctx.filter = 'none';
  }

  /** Copies the picture small. The model and the blur both work from this copy. */
  shrink(source, width, height) {
    const scale = WORK_SIDE / Math.min(width, height);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    if (this.shrunk.width !== w || this.shrunk.height !== h) {
      this.shrunk.width = w;
      this.shrunk.height = h;
      this.small.width = w + PAD * 2;
      this.small.height = h + PAD * 2;
    }
    this.shrunk.getContext('2d').drawImage(source, 0, 0, w, h);
  }

  blurSmall(level) {
    const ctx = this.small.getContext('2d');
    ctx.filter = `blur(${BLUR_PX[level]}px)`;
    // First stretched over the border as well, so the blur at the picture's
    // edge mixes with similar colours instead of with nothing.
    ctx.drawImage(this.shrunk, 0, 0, this.small.width, this.small.height);
    ctx.drawImage(this.shrunk, PAD, PAD);
    ctx.filter = 'none';
  }

  /**
   * Draws one camera picture onto the canvas: the person sharp, the rest blurred.
   * `source` is a video element or a video frame. The canvas keeps its own size,
   * which may be smaller than the picture.
   */
  draw(canvas, source, level) {
    const started = performance.now();
    this.shrink(source, ...sizeOf(source));
    if (!this.reuse || !this.pixels) {
      // The model wants a time that always goes up.
      this.lastStamp = Math.max(this.lastStamp + 1, Math.round(started));
      this.segmenter.segmentForVideo(this.shrunk, this.lastStamp, (result) => this.readMask(result));
    }
    this.blurSmall(level);

    const { width, height } = canvas;
    const ctx = canvas.getContext('2d');
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(source, 0, 0, width, height);
    ctx.globalCompositeOperation = 'destination-in'; // keep the picture only where the person is
    ctx.drawImage(this.outline, 0, 0, width, height);
    ctx.globalCompositeOperation = 'destination-over'; // and put the blurred copy behind
    ctx.drawImage(this.small, PAD, PAD, this.shrunk.width, this.shrunk.height, 0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';

    const spent = performance.now() - started;
    this.reuse = !this.reuse && spent > SLOW_MS;
    this.count(spent);
  }

  count(spent) {
    this.status.frames += 1;
    this.window.frames += 1;
    this.window.spent += spent;
    const elapsed = performance.now() - this.window.since;
    if (elapsed < 1000) return;
    this.status.fps = Math.round((this.window.frames * 1000) / elapsed);
    this.status.ms = Math.round(this.window.spent / this.window.frames);
    this.window = { since: performance.now(), frames: 0, spent: 0 };
  }

  close() {
    this.segmenter.close();
  }
}

/**
 * A copy of a camera track whose background can be blurred, for recording the
 * camera itself. While the level is 'off' the pictures pass through untouched,
 * so the level can change during a recording. Pictures are taken from the
 * camera one by one, not on the page's drawing clock, so the copy keeps going
 * while its tab is in the background. `isNeeded` is asked before each picture
 * is blurred; pictures nobody will see or record are dropped instead. Throws
 * when the browser cannot copy a track this way.
 */
export function createBlurredTrack(source, { onUnavailable, isNeeded }) {
  const processor = new MediaStreamTrackProcessor({ track: source, maxBufferSize: 2 });
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  const canvas = new OffscreenCanvas(1, 1);
  let level = 'off';
  let blur = null;
  let loading = null;
  let failed = false;

  function giveUp() {
    if (failed) return;
    failed = true;
    onUnavailable();
  }

  function blurred(frame) {
    const [width, height] = sizeOf(frame);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    blur.draw(canvas, frame, level);
    return new VideoFrame(canvas, { timestamp: frame.timestamp, alpha: 'discard' });
  }

  const effect = new TransformStream({
    transform(frame, controller) {
      if (level === 'off' || !blur || failed) return controller.enqueue(frame);
      if (!isNeeded()) return frame.close();
      try {
        controller.enqueue(blurred(frame));
        frame.close();
      } catch {
        giveUp();
        controller.enqueue(frame);
      }
      return undefined;
    },
  });
  // Ends by itself when the camera track is stopped.
  processor.readable.pipeThrough(effect).pipeTo(generator.writable).catch(() => {});

  return {
    track: generator,
    /** 'off', 'loading', 'on' or 'failed', and how fast pictures are being blurred. */
    get status() {
      const state = failed ? 'failed' : level === 'off' ? 'off' : blur ? 'on' : 'loading';
      return { state, ...(blur ? blur.status : {}) };
    },
    /** Resolves once pictures come out at the new level, or with false when blur is not available. */
    async setLevel(next) {
      level = next;
      if (next !== 'off' && !blur && !failed) {
        loading ||= loadBackgroundBlur();
        try {
          blur = await loading;
        } catch {
          giveUp();
        }
      }
      return !failed;
    },
    close() {
      loading?.then((loaded) => loaded.close(), () => {});
    },
  };
}
