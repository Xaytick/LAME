import { scanInlineTokens } from './preview-inline.js';
import { isStandardGfmTableLines } from './table-wysiwyg.js';

// Block offsets follow renderMarkdownBlocks: zero-based, exclusive end.
// Inline offsets and edits are relative to the start of the source line.
const FENCE = /^([ \t]*)(`{3,}|~{3,})([ \t]*)(\S*)/;
const QUOTE = /^(?: {0,3}>[ \t]?)+/;
const TITLE = /^\[!(note|info|tip|warning|important|caution)\]/i;
const LIST = /^([ \t]*)([-+*]|\d{1,9}[.)])[ \t]+(?:\[([ xX])\](?:[ \t]+|$))?/;
export const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

function readFence(text) {
  const m = FENCE.exec(text);
  if (!m || (m[2][0] === '`' && text.slice(m[1].length + m[2].length).includes('`'))) return null;
  return { fence: m[2], language: m[4], languageFrom: m[0].length - m[4].length };
}

export function scanFencedCodeBlocks(lines, excluded = new Set()) {
  const blocks = [];
  for (let start = 0; start < lines.length; start++) {
    if (excluded.has(start)) continue;
    const open = readFence(lines[start]);
    if (!open) continue;
    const close = new RegExp('^[ \\t]*' + open.fence[0] + '{' + open.fence.length + ',}[ \\t]*$');
    let end = start + 1;
    while (end < lines.length && !excluded.has(end) && !close.test(lines[end])) end++;
    const closed = end < lines.length && !excluded.has(end);
    if (closed) end++;
    blocks.push({ start, end, closed, ...open });
    start = end - 1;
  }
  return blocks;
}

export function scanBlockquoteBlocks(lines, excluded = new Set(), parsedEnds = new Map()) {
  const blocks = [];
  for (let start = 0; start < lines.length; start++) {
    if (excluded.has(start)) continue;
    const prefix = QUOTE.exec(lines[start]);
    if (!prefix) continue;
    const header = TITLE.exec(lines[start].slice(prefix[0].length));
    // Preserve lazy paragraph continuations identified by the Markdown parser.
    let end = parsedEnds.get(start);
    if (end === undefined) {
      end = start + 1;
      while (end < lines.length && !excluded.has(end) && QUOTE.test(lines[end])) end++;
    }
    blocks.push({ start, end, callout: header ? header[1].toLowerCase() : null });
    start = end - 1;
  }
  return blocks;
}

function indexLines(blocks) {
  const map = new Map();
  for (const b of blocks) {
    for (let i = b.start; i < b.end; i++) map.set(i, b);
  }
  return map;
}

export function classifyBlocks(lines, parsed) {
  const rendered = [];
  const interactiveTables = [];
  const quoteEnds = new Map();
  for (const block of parsed) {
    const { start, end, html } = block;
    const first = lines[start];
    // remark can emit a paragraph when an inline-code pipe occurs in the
    // header. The editor's pipe scanner handles these cells without splitting.
    if (/^<(?:table|p)\b/i.test(html) && isStandardGfmTableLines(lines.slice(start, end), html)) {
      interactiveTables.push(block);
      continue;
    }
    if (QUOTE.test(first)) {
      if (/<(?:table|pre)\b/i.test(html)) rendered.push(block);
      else quoteEnds.set(start, end);
      continue;
    }
    const open = readFence(first);
    if (open) {
      if (open.language.toLowerCase() === 'mermaid') rendered.push({ ...block, kind: 'mermaid' });
      continue;
    }
    if (/^\s*<span class="math-display"/.test(html) && /^\s*(?:\$\$|\\\[)/.test(first)) {
      rendered.push({ ...block, kind: 'math' });
      continue;
    }
    if (/^<(?:table|span|pre|div|details|blockquote)\b/i.test(html) || /^ {0,3}<[a-z][\w-]*(?:\s|\/?>)/i.test(first)) {
      rendered.push(block);
    }
  }
  const opaque = new Set(indexLines([...rendered, ...interactiveTables]).keys());
  const fences = indexLines(scanFencedCodeBlocks(lines, opaque));
  for (const i of fences.keys()) opaque.add(i);
  const quotes = indexLines(scanBlockquoteBlocks(lines, opaque, quoteEnds));
  return { rendered, interactiveTables, opaque, fences, quotes };
}

export function parseLinePrefix(text) {
  const quote = QUOTE.exec(text)?.[0] ?? '';
  const rest = text.slice(quote.length);
  const heading = /^(#{1,6})[ \t]+/.exec(rest);
  const list = !HR.test(rest) && LIST.exec(rest);
  const marker = heading || list;
  return {
    quote,
    heading: heading?.[1].length,
    list: list && {
      indent: list[1],
      level: Math.floor(list[1].replace(/\t/g, '  ').length / 2),
      kind: list[3] !== undefined ? 'task' : /^\d/.test(list[2]) ? 'ol' : 'ul',
      checked: /[xX]/.test(list[3]),
      text: list[2],
    },
    offset: quote.length + (marker ? marker[0].length : 0),
  };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function computePreviewBackspaceEdit(text, cursor) {
  const { quote, list, heading, offset } = parseLinePrefix(text);
  if (cursor === offset && (heading || list)) {
    const from = quote.length;
    if (list?.indent) {
      const count = list.indent.startsWith('  ') ? 2 : 1;
      return { from, to: from + count };
    }
    return { from, to: offset };
  }
  if (quote && cursor === quote.length) {
    return { from: quote.lastIndexOf('>'), to: cursor };
  }
  for (const token of scanInlineTokens(text.slice(offset))) {
    if (!token.delimLen) continue;
    const from = offset + token.start;
    const to = offset + token.end;
    const innerEnd = to - token.delimLen;
    if (cursor !== innerEnd && cursor !== to) continue;
    const content = text.slice(from + token.delimLen, innerEnd);
    const last = graphemes.segment(content).containing(content.length - 1);
    if (last.index === 0) return { from, to };
    // A click at the visual end can land just outside the closing marker.
    if (cursor === to) return { from: innerEnd - last.segment.length, to: innerEnd };
  }
  return null;
}
