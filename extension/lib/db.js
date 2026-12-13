// Local library. Recordings are written to IndexedDB chunk by chunk while they
// are being recorded, so a crash or a closed tab loses at most a few seconds.

const DB_NAME = 'tapecast';
const DB_VERSION = 1;
const META = 'recordings';
const CHUNKS = 'chunks';

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS, { keyPath: ['id', 'seq'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function result(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function chunkRange(id) {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

export async function putRecording(meta) {
  const db = await openDb();
  const tx = db.transaction(META, 'readwrite');
  tx.objectStore(META).put(meta);
  await done(tx);
  return meta;
}

export async function updateRecording(id, patch) {
  const db = await openDb();
  const tx = db.transaction(META, 'readwrite');
  const store = tx.objectStore(META);
  const current = await result(store.get(id));
  if (!current) return null;
  const next = { ...current, ...patch };
  store.put(next);
  await done(tx);
  return next;
}

export async function getRecording(id) {
  const db = await openDb();
  return result(db.transaction(META).objectStore(META).get(id));
}

export async function listRecordings() {
  const db = await openDb();
  const all = await result(db.transaction(META).objectStore(META).getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function putChunk(id, seq, blob) {
  const db = await openDb();
  const tx = db.transaction(CHUNKS, 'readwrite');
  tx.objectStore(CHUNKS).put({ id, seq, blob });
  await done(tx);
}

export async function getChunk(id, seq) {
  const db = await openDb();
  const row = await result(db.transaction(CHUNKS).objectStore(CHUNKS).get([id, seq]));
  return row ? row.blob : null;
}

export async function getChunks(id) {
  const db = await openDb();
  const rows = await result(db.transaction(CHUNKS).objectStore(CHUNKS).getAll(chunkRange(id)));
  return rows.sort((a, b) => a.seq - b.seq).map((row) => row.blob);
}

export async function getRecordingBlob(id, mimeType) {
  const chunks = await getChunks(id);
  return new Blob(chunks, { type: (mimeType || 'video/webm').split(';')[0] });
}

export async function deleteChunks(id) {
  const db = await openDb();
  const tx = db.transaction(CHUNKS, 'readwrite');
  tx.objectStore(CHUNKS).delete(chunkRange(id));
  await done(tx);
}

export async function deleteRecording(id) {
  const db = await openDb();
  const tx = db.transaction([META, CHUNKS], 'readwrite');
  tx.objectStore(META).delete(id);
  tx.objectStore(CHUNKS).delete(chunkRange(id));
  await done(tx);
}
