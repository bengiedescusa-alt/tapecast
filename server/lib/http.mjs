// Small HTTP helpers: errors, bodies, JSON answers, cookies and file serving.

import path from 'node:path';
import { createReadStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';

export class HttpError extends Error {
  /** `details` are extra fields for the JSON answer, next to `error`. */
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const API_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const pageHeaders = (frameAncestors) => ({
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; " +
    `connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors ${frameAncestors}`,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
  'Cache-Control': 'no-store',
});

export const PAGE_HEADERS = pageHeaders("'none'");
/** The embed player is the one page that other websites may put in a frame. */
export const EMBED_HEADERS = pageHeaders('*');

export async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, limit = 64 * 1024) {
  const body = await readBody(req, limit);
  if (!body.length) return {};
  try {
    const value = JSON.parse(body.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

export function sendJson(res, status, value, extraHeaders) {
  res.writeHead(status, { ...API_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(value));
}

export function parseCookies(req) {
  const cookies = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

export const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.vtt': 'text/vtt; charset=utf-8',
};

/** A header value that makes the browser save a file under this name, whatever letters it has. */
export function attachment(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export const contentType = (file) => TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';

/** Sends a file, answering Range requests so players can seek. */
export async function sendFile(req, res, file, headers = {}) {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile()) throw new HttpError(404, 'Not found');
  const size = stat.size;
  const out = {
    'Content-Type': contentType(file),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
    'Cache-Control': 'private, max-age=0, must-revalidate',
    ...headers,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end || start >= size) {
      res.writeHead(416, { ...out, 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    status = 206;
    out['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  out['Content-Length'] = size ? end - start + 1 : 0;
  res.writeHead(status, out);
  if (req.method === 'HEAD' || !size) return res.end();
  await pipeline(createReadStream(file, { start, end }), res).catch(() => {});
  return undefined;
}
