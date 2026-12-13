// MediaRecorder writes WebM as a live stream: the Segment has no Duration, so
// players show an unknown length and cannot seek. This module writes the
// Duration element into the Segment Info block of the first bytes of the file.
// It is plain byte handling with no browser or Node APIs, so the server
// imports the same file.

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_CLUSTER = 0x1f43b675;

function readId(bytes, pos) {
  const first = bytes[pos];
  if (first === undefined) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 4 && !(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || pos + length > bytes.length) return null;
  let value = 0;
  for (let i = 0; i < length; i += 1) value = value * 256 + bytes[pos + i];
  return { value, length };
}

function readSize(bytes, pos) {
  const first = bytes[pos];
  if (first === undefined) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || pos + length > bytes.length) return null;
  let value = first & (mask - 1);
  let unknown = value === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const b = bytes[pos + i];
    if (b !== 0xff) unknown = false;
    value = value * 256 + b;
  }
  return { value, length, unknown };
}

function encodeSize(value, minLength) {
  let length = Math.max(1, minLength);
  // A size of all ones means "unknown", so the largest usable value is 2^(7n) - 2.
  while (length < 8 && value > 2 ** (7 * length) - 2) length += 1;
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  out[0] |= 0x80 >> (length - 1);
  return out;
}

function readElement(bytes, pos) {
  const id = readId(bytes, pos);
  if (!id) return null;
  const size = readSize(bytes, pos + id.length);
  if (!size) return null;
  const dataStart = pos + id.length + size.length;
  return { id: id.value, sizePos: pos + id.length, size, dataStart, start: pos };
}

function readUint(bytes, start, length) {
  let value = 0;
  for (let i = 0; i < length; i += 1) value = value * 256 + bytes[start + i];
  return value;
}

/**
 * @param {Uint8Array} head  the first bytes of a WebM file (must contain the whole Info element)
 * @param {number} durationMs
 * @returns {{ bytes: Uint8Array, patched: boolean, reason?: string }}
 *   `bytes` replaces `head`; it is 11 bytes longer when a Duration element was inserted.
 */
export function setWebmDuration(head, durationMs) {
  const fail = (reason) => ({ bytes: head, patched: false, reason });
  if (!(durationMs > 0)) return fail('no duration');

  const ebml = readElement(head, 0);
  if (!ebml || ebml.id !== ID_EBML || ebml.size.unknown) return fail('not a WebM file');
  const segment = readElement(head, ebml.dataStart + ebml.size.value);
  if (!segment || segment.id !== ID_SEGMENT) return fail('no Segment');

  let pos = segment.dataStart;
  let hasSeekHead = false;
  let info = null;
  while (pos < head.length) {
    const el = readElement(head, pos);
    if (!el || el.id === ID_CLUSTER) break;
    if (el.id === ID_SEEK_HEAD) hasSeekHead = true;
    if (el.id === ID_INFO) {
      info = el;
      break;
    }
    if (el.size.unknown) break;
    pos = el.dataStart + el.size.value;
  }
  if (!info || info.size.unknown) return fail('no Info element');
  const infoEnd = info.dataStart + info.size.value;
  if (infoEnd > head.length) return fail('Info element is cut off');

  let timecodeScale = 1000000; // nanoseconds per tick; the WebM default
  let duration = null;
  pos = info.dataStart;
  while (pos < infoEnd) {
    const el = readElement(head, pos);
    if (!el || el.size.unknown) return fail('malformed Info');
    if (el.id === ID_TIMECODE_SCALE) timecodeScale = readUint(head, el.dataStart, el.size.value);
    if (el.id === ID_DURATION) duration = el;
    pos = el.dataStart + el.size.value;
  }
  const ticks = (durationMs * 1e6) / timecodeScale;

  if (duration) {
    const out = head.slice();
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    if (duration.size.value === 8) view.setFloat64(duration.dataStart, ticks);
    else if (duration.size.value === 4) view.setFloat32(duration.dataStart, ticks);
    else return fail('unexpected Duration size');
    return { bytes: out, patched: true };
  }

  // Inserting bytes moves everything after Info, which would break a SeekHead
  // that points at later elements. MediaRecorder output has none.
  if (hasSeekHead) return fail('file has a SeekHead but no Duration');

  const durationElement = new Uint8Array(11);
  durationElement.set([0x44, 0x89, 0x88]);
  new DataView(durationElement.buffer).setFloat64(3, ticks);

  const newInfoSize = encodeSize(info.size.value + durationElement.length, info.size.length);
  const grow = durationElement.length + (newInfoSize.length - info.size.length);

  let segmentSize = null;
  if (!segment.size.unknown) {
    segmentSize = encodeSize(segment.size.value + grow, segment.size.length);
    if (segmentSize.length !== segment.size.length) return fail('Segment size field is too small');
  }

  const out = new Uint8Array(head.length + grow);
  let w = 0;
  out.set(head.subarray(0, info.sizePos), w);
  w += info.sizePos;
  out.set(newInfoSize, w);
  w += newInfoSize.length;
  out.set(head.subarray(info.dataStart, infoEnd), w);
  w += infoEnd - info.dataStart;
  out.set(durationElement, w);
  w += durationElement.length;
  out.set(head.subarray(infoEnd), w);
  if (segmentSize) out.set(segmentSize, segment.sizePos);
  return { bytes: out, patched: true };
}
