// Rate limits, counted in memory. Nothing here is written to disk, and nothing
// is keyed by a network address: keys are account names, viewer keys or video ids.

import { HttpError } from './http.mjs';

const counters = new Map();

/** Allows `max` uses of `key` per window, then refuses with 429 until the window ends. */
export function limit(key, max, windowMs, message = 'Too many attempts. Wait a few minutes and try again.') {
  const now = Date.now();
  const entry = counters.get(key);
  if (!entry || entry.resetAt < now) {
    counters.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  entry.count += 1;
  if (entry.count > max) throw new HttpError(429, message);
}

// ----------------------------------------------------------------- pacing ---

// Guessing a password is kept slow without ever locking anyone out. Tries at
// one secret (an account name, a video) are spaced out: the first few go
// through at once, then each waits a little longer than the one before, up to
// a few seconds and never more. A try that would have to wait longer than that
// because others are already waiting is turned away at once, so nothing piles
// up. Someone hammering a name gets one guess every few seconds; the person
// whose name it is waits at most that long, or not at all from a browser they
// signed in with before (auth.mjs).
export const PACE_FREE_TRIES = 5;
const PACE_FIRST_MS = 250;
export const PACE_MAX_MS = 3000;
const PACE_FORGET_MS = 15 * 60 * 1000;
export const PACE_MAX_KEYS = 20_000;
// A key that is being slowed down, or was tried in the last minute, is never
// dropped to make room: otherwise a flood of made-up names would wipe out the
// count of the name under attack. While no key can be dropped, new keys share
// this one, so the flood slows itself down.
const PACE_KEEP_MS = 60 * 1000;
const OVERFLOW = 'overflow';
const paced = new Map(); // key -> { tries, nextAt, lastAt }, the one used longest ago first

/** The gap before the next try, after `tries` tries. */
export const paceGap = (tries) => (tries < PACE_FREE_TRIES ? 0 : Math.min(PACE_MAX_MS, PACE_FIRST_MS * 2 ** (tries - PACE_FREE_TRIES)));

/** The entry for a key: its own, a new one where there is room, or else the one new keys share. */
function entryFor(key, now) {
  let entry = paced.get(key);
  if (entry && now - entry.lastAt > PACE_FORGET_MS) entry = null;
  if (!entry && key !== OVERFLOW && paced.size >= PACE_MAX_KEYS) {
    const [oldestKey, oldest] = paced.entries().next().value;
    const droppable = oldestKey !== OVERFLOW && oldest.tries < PACE_FREE_TRIES && now - oldest.lastAt > PACE_KEEP_MS;
    if (!droppable) return entryFor(OVERFLOW, now);
    paced.delete(oldestKey);
  }
  entry ||= { tries: 0, nextAt: 0, lastAt: now };
  // Moved to the end on every use, so the first one is the one left alone longest.
  paced.delete(key);
  paced.set(key, entry);
  return entry;
}

/**
 * Waits for this try's turn at `key`, or refuses with 429 when the wait would
 * be longer than the longest gap. Every try counts at once, so tries sent
 * together are spaced too. Resolves with forgive(), which takes the try off
 * the count again: it succeeded, or was never made.
 */
export async function pace(key, message) {
  const now = Date.now();
  const entry = entryFor(key, now);
  const start = Math.max(now, entry.nextAt);
  if (start - now > PACE_MAX_MS) throw new HttpError(429, message);
  entry.tries += 1;
  entry.lastAt = now;
  entry.nextAt = start + paceGap(entry.tries);
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
  return () => {
    entry.tries = Math.max(0, entry.tries - 1);
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of counters) if (entry.resetAt < now) counters.delete(key);
  for (const [key, entry] of paced) if (now - entry.lastAt > PACE_FORGET_MS) paced.delete(key);
}, 10 * 60 * 1000).unref();
