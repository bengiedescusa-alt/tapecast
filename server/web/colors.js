// Colour sums for the workspace's accent colour, shared by the server, which
// writes them into the brand stylesheet, and the settings page, which shows
// them before they are saved. Contrast is measured as WCAG 2 defines it.

const DARK_TEXT = '#17181c';
const LIGHT_TEXT = '#ffffff';
const READABLE = 4.5;

/** "#rrggbb" in lower case, from "#rgb" or "#rrggbb"; '' for anything else. */
export function cleanHex(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (/^#[0-9a-f]{6}$/.test(text)) return text;
  if (/^#[0-9a-f]{3}$/.test(text)) return `#${[...text.slice(1)].map((digit) => digit + digit).join('')}`;
  return '';
}

const channels = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const toHex = (values) => `#${values.map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`;

function luminance(hex) {
  const [r, g, b] = channels(hex).map((value) => {
    const share = value / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** The text colour to put on the accent: dark or white, whichever reads better. */
export const textOn = (accent) => (contrast(accent, DARK_TEXT) >= contrast(accent, LIGHT_TEXT) ? DARK_TEXT : LIGHT_TEXT);

/**
 * The accent made dark or light enough to be read as text (a link) on the given
 * background: the accent itself when it already is, else mixed step by step
 * towards black or white.
 */
export function inkOn(accent, background) {
  const towards = luminance(background) > 0.4 ? [0, 0, 0] : [255, 255, 255];
  const from = channels(accent);
  for (let share = 0; share <= 1; share += 0.05) {
    const mixed = toHex(from.map((value, index) => value + (towards[index] - value) * share));
    if (contrast(mixed, background) >= READABLE) return mixed;
  }
  return toHex(towards);
}
