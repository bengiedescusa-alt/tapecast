// Shows a document written in Markdown as page elements. It reads the small
// part of Markdown that documents here use: headings, paragraphs, bulleted and
// numbered lists, **bold**, *emphasis*, `code`, [links](https://…) and plain web
// addresses. Everything else, HTML included, is shown as the text it is: the
// reader only ever makes text nodes and the few elements named here.
//
// A time in brackets, like (1:23), becomes a button that jumps there when the
// caller gives `onTime`.
import { el, parseClock } from './common.js';

const WEB_ADDRESS = /^https?:\/\/[^\s]+$/i;
const HEADINGS = { 1: 'h2', 2: 'h3', 3: 'h4' };

// One pass over a line finds, in this order: an escaped character, code, bold,
// emphasis, a link, a plain web address, a time in brackets.
const INLINE = new RegExp(
  [
    '\\\\([\\\\`*_{}\\[\\]()<>#+.!|~-])',
    '`([^`]+)`',
    '\\*\\*(?=\\S)(.+?)(?<=\\S)\\*\\*',
    '(?<![\\w*])\\*(?=[^\\s*])([^*]+?)(?<=[^\\s*])\\*(?![\\w*])',
    '\\[([^\\]]+)\\]\\(([^)\\s]+)\\)',
    '(https?:\\/\\/[^\\s<>"]+)',
    '\\((\\d{1,2}:\\d{2}(?::\\d{2})?)\\)',
  ].join('|'),
  'g',
);

function link(address, children) {
  return el('a', { href: address, target: '_blank', rel: 'noopener noreferrer' }, ...children);
}

/** The pieces of one line of text: strings and elements. */
function inline(text, options) {
  const out = [];
  let from = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, escaped, code, bold, emphasis, label, address, bare, time] = match;
    if (match.index > from) out.push(text.slice(from, match.index));
    from = match.index + whole.length;
    if (escaped !== undefined) out.push(escaped);
    else if (code !== undefined) out.push(el('code', { text: code }));
    else if (bold !== undefined) out.push(el('strong', {}, ...inline(bold, options)));
    else if (emphasis !== undefined) out.push(el('em', {}, ...inline(emphasis, options)));
    else if (label !== undefined) out.push(WEB_ADDRESS.test(address) ? link(address, inline(label, options)) : whole);
    else if (bare !== undefined) {
      // A full stop or bracket right after an address ends the sentence, not the address.
      const clean = bare.replace(/[.,;:!?)\]]+$/, '');
      out.push(link(clean, [clean]), bare.slice(clean.length));
    } else {
      const seconds = parseClock(time);
      const inside = options.onTime && seconds !== null && (!options.duration || seconds <= options.duration);
      // The brackets stay on one line with the time between them.
      if (inside) out.push(el('span', { class: 'timed' }, '(', el('button', { type: 'button', class: 'at', text: time, title: `Jump to ${time}`, onclick: () => options.onTime(seconds) }), ')'));
      else out.push(whole);
    }
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/**
 * Markdown as a list of elements.
 * options: { onTime(seconds): called when a time is pressed, duration: seconds, times past it stay text }
 */
export function renderMarkdown(text, options = {}) {
  const blocks = [];
  let paragraph = [];
  let list = null; // { node, item }: the list being read and its latest item
  let code = null; // lines of a ``` block

  const endParagraph = () => {
    if (paragraph.length) blocks.push(el('p', {}, ...inline(paragraph.join(' '), options)));
    paragraph = [];
  };
  const endList = () => {
    list = null;
  };

  for (const line of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (code) {
      if (/^\s*```/.test(line)) {
        blocks.push(el('pre', {}, el('code', { text: code.join('\n') })));
        code = null;
      } else code.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    const item = /^\s*(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(line);
    if (/^\s*```/.test(line)) {
      endParagraph();
      endList();
      code = [];
    } else if (!line.trim()) {
      endParagraph();
      endList();
    } else if (heading) {
      endParagraph();
      endList();
      blocks.push(el(HEADINGS[heading[1].length] || 'h4', {}, ...inline(heading[2], options)));
    } else if (item) {
      endParagraph();
      const tag = item[1] ? 'ul' : 'ol';
      if (!list || list.node.tagName.toLowerCase() !== tag) {
        list = { node: el(tag, tag === 'ol' && Number(item[2]) !== 1 ? { start: Number(item[2]) } : {}) };
        blocks.push(list.node);
      }
      list.item = el('li', {}, ...inline(item[3], options));
      list.node.append(list.item);
    } else if (list && /^\s+\S/.test(line)) {
      // An indented line under a list item belongs to that item.
      list.item.append(el('div', { class: 'more' }, ...inline(line.trim(), options)));
    } else {
      endList();
      paragraph.push(line.trim());
    }
  }
  if (code) blocks.push(el('pre', {}, el('code', { text: code.join('\n') })));
  endParagraph();
  return blocks;
}
