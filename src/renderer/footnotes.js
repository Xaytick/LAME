const {
  parseFenceLine,
  escapeHTML,
  decodeHtmlEntities,
  findTagEnd,
} = require('./sanitize.js');
const { matchInlineDollarMath } = require('./math.js');
const { unifiedToHtml } = require('./processor.js');

// --- Footnote extraction (pre-processing) ---
// Extracts [^id]: definition lines, supports multi-paragraph definitions
// (continuation lines indented by at least 2 spaces or a tab).
function extractFootnotes(content) {
  const lines = content.split('\n');
  const cleaned = [];
  const definitions = [];
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = parseFenceLine(line);

    if (fence) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      cleaned.push(line);
      continue;
    }

    if (inCodeBlock) {
      cleaned.push(line);
      continue;
    }

    // Check for footnote definition: [^id]: text
    const defMatch = line.match(/^\[\^([^\]]+)\]\s*:\s*(.*)/);
    if (defMatch) {
      const id = defMatch[1];
      let defBody = defMatch[2];

      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (next === '' || next.startsWith('  ') || next.startsWith('\t')) {
          if (next === '') {
            defBody += '\n';
          } else {
            defBody += '\n' + next.replace(/^\s{2}|\t/, '');
          }
          j++;
        } else {
          break;
        }
      }

      definitions.push({ id, definition: defBody.trim(), line: i + 1 });
      for (let k = i; k < j; k++) cleaned.push('');
      i = j - 1;
      continue;
    }

    cleaned.push(line);
  }

  return { content: cleaned.join('\n'), definitions };
}

// --- Footnote rendering (post-processing) ---
function renderFootnotes(html, definitions) {
  if (!definitions || definitions.length === 0) return html;

  const usedIds = new Map();
  const fnIds = [];

  for (const def of definitions) {
    let baseId = def.id.toLowerCase().replace(/[\s"'<>&#]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
    if (!baseId) baseId = 'fn';
    const count = usedIds.get(baseId) || 0;
    const elementId = count === 0 ? baseId : baseId + '-' + count;
    usedIds.set(baseId, count + 1);
    fnIds.push({ id: def.id, displayId: def.id, elementId, definition: def.definition });
  }

  // Unique ref ID tracking: 1st ref -> fnref-id, 2nd ref -> fnref-id-2, ...
  const refCounts = new Map();

  let result = '';
  let i = 0;
  const skipTags = new Set(['code', 'pre', 'a', 'katex', 'script', 'style', 'textarea', 'svg']);
  const skipStack = [];

  while (i < html.length) {
    if (html[i] === '<') {
      const end = findTagEnd(html, i);
      if (end === -1) { result += html[i]; i++; continue; }
      const inner = html.substring(i + 1, end);
      const isSelfClosing = /\/\s*$/.test(inner);
      const trimmedInner = inner.trim();

      if (trimmedInner.startsWith('/')) {
        const closing = (trimmedInner.slice(1).trim().split(/[\s/>]/)[0] || '').toLowerCase();
        const idx = skipStack.lastIndexOf(closing);
        if (idx !== -1) skipStack.splice(idx, 1);
      } else if (!isSelfClosing) {
        const tagName = (trimmedInner.split(/[\s/>]/)[0] || '').toLowerCase();
        if (skipTags.has(tagName) ||
            (tagName === 'span' && /\bclass="[^"]*\bmath-display\b/.test(inner)) ||
            (tagName === 'details' && /\bclass="[^"]*\bfm-frontmatter\b/.test(inner))) {
          skipStack.push(tagName);
        }
      }

      result += html.substring(i, end + 1);
      i = end + 1;
    } else if (skipStack.length === 0 && html[i] === '$') {
      const mathEnd = matchInlineDollarMath(html, i);
      if (mathEnd !== -1) {
        result += html.substring(i, mathEnd);
        i = mathEnd;
      } else {
        result += html[i];
        i++;
      }
    } else if (skipStack.length === 0 && html[i] === '[' && html[i + 1] === '^') {
      const closeBracket = html.indexOf(']', i + 2);
      if (closeBracket !== -1 && closeBracket > i + 2) {
        const rawRefId = html.substring(i + 2, closeBracket);
        // 避免跨标签匹配
        if (!rawRefId.includes('<') && !rawRefId.includes('\n')) {
          const decodedRefId = decodeHtmlEntities(rawRefId);
          const fn = fnIds.find((f) => f.id === decodedRefId || f.id === rawRefId);
          if (fn) {
            const seen = (refCounts.get(fn.elementId) || 0) + 1;
            refCounts.set(fn.elementId, seen);
            const refDomId = seen === 1 ? 'fnref-' + fn.elementId : 'fnref-' + fn.elementId + '-' + seen;
            result += '<sup class="footnote-ref" id="' + refDomId + '">';
            result += '<a href="#fn-' + fn.elementId + '">[' + escapeHTML(fn.displayId) + ']</a>';
            result += '</sup>';
          } else {
            result += html.substring(i, closeBracket + 1);
          }
          i = closeBracket + 1;
          continue;
        }
      }
      result += html[i];
      i++;
    } else {
      result += html[i];
      i++;
    }
  }

  let section = '\n<hr class="footnotes-sep">\n<section class="footnotes">\n<ol>\n';
  for (const fn of fnIds) {
    let defHtml = unifiedToHtml(fn.definition);
    const backref = ' <a href="#fnref-' + fn.elementId + '" class="footnote-backref" title="返回文中">↩</a>';
    if (defHtml.startsWith('<p') && defHtml.endsWith('</p>')) {
      defHtml = defHtml.slice(0, -4) + backref + '</p>';
    } else {
      defHtml += backref;
    }
    section += '<li id="fn-' + fn.elementId + '" class="footnote-definition">\n' + defHtml + '\n</li>\n';
  }
  section += '</ol>\n</section>';

  return result + section;
}

module.exports = {
  extractFootnotes,
  renderFootnotes,
};
