import { scanInlineTokens, stripMathDelimiters } from './preview-inline.js';

export function findLinkTokenAt(lineText, colOffset) {
  return scanInlineTokens(lineText).find(token => token.type === 'link' &&
    token.textStart <= colOffset && colOffset <= token.textEnd) ?? null;
}

function destination(value) {
  const href = value.trim().replace(/</g, '%3C').replace(/>/g, '%3E');
  if (/[\r\n]/.test(href)) throw new TypeError('Markdown destinations must fit on one line');
  let depth = 0;
  for (const ch of href) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth < 0) break;
  }
  return depth !== 0 || /\s/.test(href) ? '<' + href + '>' : href;
}

export function formatMarkdownLink(label, href) {
  return '[' + label + '](' + destination(href) + ')';
}

// Offsets are UTF-16 columns in the source line, as used by CM6.
function editToken(lineText, token, kind, insert) {
  if (token.type !== kind || token.start < 0 || token.end > lineText.length) {
    throw new RangeError('Invalid Markdown token for ' + kind);
  }
  return { from: token.start, to: token.end, insert };
}

function keepTitle(lineText, token, markdown) {
  const title = lineText.slice(token.start, token.end).match(/(\s+"[^"]*")\)$/);
  return title ? markdown.slice(0, -1) + title[1] + ')' : markdown;
}

export function computeLinkEdit(lineText, token, nextHref) {
  const label = lineText.slice(token.textStart, token.textEnd);
  return editToken(lineText, token, 'link', keepTitle(lineText, token, formatMarkdownLink(label, nextHref)));
}

export function computeUnlinkEdit(lineText, token) {
  return editToken(lineText, token, 'link', lineText.slice(token.textStart, token.textEnd));
}

export function computeImageEdit(lineText, token, nextAlt, nextSrc) {
  const alt = nextAlt.replace(/([\\[\]])/g, '\\$1');
  const markdown = '!' + formatMarkdownLink(alt, nextSrc);
  return editToken(lineText, token, 'image', keepTitle(lineText, token, markdown));
}

export function formatInlineMath(latex) {
  return '$' + stripMathDelimiters(latex).replace(/\s*[\r\n]+\s*/g, ' ') + '$';
}

export function formatBlockMath(latex) {
  return '$$\n' + stripMathDelimiters(latex).replace(/\r\n?/g, '\n') + '\n$$';
}
