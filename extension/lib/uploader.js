// Streams a recording to your Tapecast server while it is still being
// recorded, so the link works the moment recording stops. Requests run strictly
// one after another; the server appends chunks in sequence order.

const TIMEOUT_MS = 60_000;
const RETRY_DELAYS_MS = [1000, 3000];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Uploader {
  constructor(serverUrl, token) {
    this.base = String(serverUrl || '').trim().replace(/\/+$/, '');
    this.token = String(token || '').trim();
    this.chain = Promise.resolve();
    this.failure = null;
    this.video = null;
    this.nextSeq = 0;
    this.aborted = false;
  }

  async request(method, path, body, contentType) {
    const headers = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (contentType) headers['Content-Type'] = contentType;
    const response = await fetch(this.base + path, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      throw new HttpError(response.status, data?.error || `Server answered ${response.status}`);
    }
    return data;
  }

  async requestWithRetry(method, path, body, contentType) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.request(method, path, body, contentType);
      } catch (error) {
        const retryable = !(error instanceof HttpError) || error.status >= 500;
        if (!retryable || attempt >= RETRY_DELAYS_MS.length || this.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  step(fn) {
    this.chain = this.chain.then(async () => {
      if (this.failure || this.aborted) return;
      try {
        await fn();
      } catch (error) {
        this.failure = error;
      }
    });
  }

  begin({ title, mimeType }) {
    this.step(async () => {
      this.video = await this.requestWithRetry(
        'POST',
        '/api/videos',
        JSON.stringify({ title, mimeType }),
        'application/json',
      );
    });
  }

  enqueue(blob) {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    this.step(() =>
      this.requestWithRetry('PUT', `/api/videos/${this.video.id}/chunks/${seq}`, blob, 'application/octet-stream'),
    );
  }

  /** Resolves with the watch URL, or throws the first error that stopped the upload. */
  async complete({ durationMs, title }) {
    await this.chain;
    if (this.failure) throw this.failure;
    if (!this.video) throw new Error('Upload never started');
    const done = await this.requestWithRetry(
      'POST',
      `/api/videos/${this.video.id}/complete`,
      JSON.stringify({ durationMs, title }),
      'application/json',
    );
    return done.watchUrl || this.video.watchUrl;
  }

  async abort() {
    this.aborted = true;
    await this.chain.catch(() => {});
    if (this.video) await this.request('DELETE', `/api/videos/${this.video.id}`).catch(() => {});
  }
}

export function describeUploadError(error) {
  if (error instanceof HttpError && error.status === 401) return 'You are signed out of your Tapecast server. Sign in again in Settings.';
  if (error?.name === 'TimeoutError') return 'Your Tapecast server did not answer in time.';
  if (error instanceof TypeError) return 'Could not reach your Tapecast server.';
  return error?.message || 'Upload failed.';
}
