// Tidying the short texts people type: titles and names.

/** Plain text of at most `max` characters, without control characters. Anything that is not text reads as empty. */
export function cleanText(value, max) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
}

/** A one-line title. */
export const cleanTitle = (value) => cleanText(value, 140).replace(/\s+/g, ' ');
