// Only strip matching pairs, preserving LaTeX escapes such as \$
export function stripMathDelimiters(raw) {
  const text = raw.trim();
  for (const [left, right] of [['$$', '$$'], ['\\[', '\\]'], ['\\(', '\\)'], ['$', '$']]) {
    if (text.length >= left.length + right.length && text.startsWith(left) && text.endsWith(right)) {
      return text.slice(left.length, -right.length).trim();
    }
  }
  return text;
}

/**
 * 纯函数：按正确优先级扫描单行 Markdown 行内元素，供 Live Preview 装饰与单测共用。
 * 优先级：行内代码 → 图片 → 链接（保护 URL 不被 _ / $ 破坏）→ 行内公式 → 粗体 → 斜体 → 删除线。
 */
export function scanInlineTokens(seg) {
  const tokens = [];
  if (!seg) return tokens;

  const protectedRanges = [];
  const mathBlockedRanges = [];
  const overlaps = (ranges, s, e) => ranges.some(([a, b]) => s < b && e > a);
  const overlapsProtected = (s, e) => overlaps(protectedRanges, s, e);

  // 1) 行内代码 `code`（支持多反引号，最先保护，防止内部 ![ ] / $ / _ / * 被误判）
  const codeRe = /(`+)([^`\n]+?)\1/g;
  let m;
  while ((m = codeRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'code', start: s, end: e, delimLen: m[1].length });
    protectedRanges.push([s, e]);
    mathBlockedRanges.push([s, e]);
  }

  // 2–3) Images and links. Only the link label can carry additional emphasis.
  const labelRe = /(!?)\[((?:\\.|[^\]\\\n])*)\]\(/g;
  while ((m = labelRe.exec(seg))) {
    const start = m.index;
    const image = Boolean(m[1]);
    if ((!image && !m[2]) || overlapsProtected(start, start + 1)) continue;
    const dest = readDestination(seg, labelRe.lastIndex);
    if (!dest) continue;
    const { href, end } = dest;
    const textStart = start + (image ? 2 : 1);
    const textEnd = textStart + m[2].length;
    if (image) {
      if (overlapsProtected(start, end)) continue;
      tokens.push({ type: 'image', start, end, alt: m[2].replace(/\\([\\[\]])/g, '$1'), rawSrc: href });
      protectedRanges.push([start, end]);
    } else {
      if (overlapsProtected(textEnd, end)) continue;
      tokens.push({ type: 'link', start, end, textStart, textEnd, href });
      protectedRanges.push([start, textStart], [textEnd, end]);
    }
    mathBlockedRanges.push([start, end]);
    labelRe.lastIndex = end;
  }

  // 4) 行内公式 $...$（排除转义 \$、$$ 与货币金额如 $5 to $10）
  const mathRe = /(?<![\\$])\$(?!\s)((?:\\\$|[^$\n])*?[^\s$\\]|[^\s$\\])\$(?![$\d])/g;
  while ((m = mathRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e) || overlaps(mathBlockedRanges, s, e)) continue;
    tokens.push({ type: 'math', start: s, end: e, latex: m[1] });
    protectedRanges.push([s, e]);
  }

  // 5) 粗斜体 ***x*** + 粗体 **x** / __x__（下划线版本避开单词内 foo__bar__baz）
  const strongEmRe = /(?<![*`])\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*(?!\*)/g;
  while ((m = strongEmRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'strong-em', start: s, end: e, delimLen: 3 });
    protectedRanges.push([s, e]);
  }
  const strongStarRe = /\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g;
  while ((m = strongStarRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'strong', start: s, end: e, delimLen: 2 });
  }
  const strongUnderRe = /(?<!\w)__([^\s_](?:[^_\n]*?[^\s_])?)__(?!\w)/g;
  while ((m = strongUnderRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'strong', start: s, end: e, delimLen: 2 });
  }

  // 6) 斜体 *x* / _x_（下划线版本严格避开单词内 foo_bar_baz / a_1+b_2）
  const emStarRe = /(?<![*`])\*([^\s*`](?:[^*`\n]*?[^\s*`])?)\*(?![*])/g;
  while ((m = emStarRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'em', start: s, end: e, delimLen: 1 });
  }
  const emUnderRe = /(?<![\w_`])_([^\s_`](?:[^_`\n]*?[^\s_`])?)_(?![\w_])/g;
  while ((m = emUnderRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'em', start: s, end: e, delimLen: 1 });
  }

  // 7) 删除线 ~~x~~
  const delRe = /~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g;
  while ((m = delRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'del', start: s, end: e, delimLen: 2 });
  }

  return tokens;
}

// A full-token selection stays rendered. Only a partial selection touching
// the opening or closing syntax needs to expose the delimiters for editing.
export function shouldRevealDelimitedToken(token, ranges, base = 0) {
  const from = base + token.start;
  const to = base + token.end;
  const innerFrom = base + (token.textStart ?? token.start + token.delimLen);
  const innerTo = base + (token.textEnd ?? token.end - token.delimLen);
  return ranges.some(r => r.from !== r.to && r.from < to && r.to > from &&
    !(r.from <= from && r.to >= to) && (r.from < innerFrom || r.to > innerTo));
}

// Read the destination separately from the label so balanced parentheses,
// empty URLs, escaped brackets and angle-bracket paths survive an edit.
function readDestination(text, offset) {
  let end = offset, href;
  if (text[offset] === '<') {
    end = text.indexOf('>', offset + 1);
    if (end < 0) return null;
    href = text.slice(offset + 1, end++);
  } else {
    let depth = 0;
    for (; end < text.length; end++) {
      const ch = text[end];
      if (/\s/.test(ch)) break;
      if (ch === '(') depth++;
      if (ch === ')') {
        if (!depth) break;
        depth--;
      }
    }
    if (depth) return null;
    href = text.slice(offset, end);
  }
  const tail = /^(?:\s+"[^"]*")?\)/.exec(text.slice(end));
  return tail ? { href, end: end + tail[0].length } : null;
}


export function safeHref(href) {
  // Reject control characters, protocol-relative and backslash paths before
  // passing the URL to either a browser or the desktop open-link handler.
  if (!href || href.trim() !== href || /[\x00-\x1f\x7f\\]/.test(href) || href.startsWith('//')) return false;
  return /^(?:https?:|mailto:)/i.test(href) || !/^[^/?#]*:/.test(href);
}
