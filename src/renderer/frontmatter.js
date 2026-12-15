const { escapeHTML } = require('./sanitize.js');

/**
 * 轻量 YAML Frontmatter 解析与提取：
 * 仅当文档第 1 行为 `---`、存在成对闭合 `---`/`...`、且内部符合 YAML 键值对结构
 * （至少含一个顶层 `key:`，不含裸正文段落）时触发。
 * 替换后的行数与原 frontmatter 完全一致，保证后续所有 `data-source-line` 不偏移。
 */
function unquoteYamlScalar(v) {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1);
  }
  return s;
}

function parseYamlFrontmatter(yamlLines) {
  const entries = [];
  const keyRe = /^([A-Za-z0-9_\u4e00-\u9fff.\-]+(?:[ \t]+[A-Za-z0-9_\u4e00-\u9fff.\-]+)*)\s*:(?:\s+(.*)|\s*)$/;
  let i = 0;
  while (i < yamlLines.length) {
    const raw = yamlLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
    // 顶层行不能有前导缩进，且必须匹配 key:
    if (/^[ \t]/.test(raw)) return null;
    const km = keyRe.exec(raw);
    if (!km) return null;
    const key = km[1].trim();
    let val = (km[2] !== undefined ? km[2] : '').trim();

    // 块级标量（| / > / |- / >-）或块级数组/嵌套对象（后续缩进行或 `- ` 行）
    if (val === '' || /^[|>][+-]?$/.test(val)) {
      const isFolded = val.startsWith('>');
      const isLiteral = val.startsWith('|');
      const items = [];
      let j = i + 1;
      while (j < yamlLines.length) {
        const next = yamlLines[j];
        const nt = next.trim();
        if (!nt) {
          if (isFolded || isLiteral) items.push('');
          j++;
          continue;
        }
        if (nt.startsWith('#') && !isLiteral && !isFolded) { j++; continue; }
        // 顶层下一个 key 结束当前值
        if (!/^[ \t]/.test(next) && !/^-\s/.test(next) && keyRe.test(next)) break;
        if (!/^[ \t]/.test(next) && !/^-\s/.test(next)) {
          if (!isFolded && !isLiteral) return null;
          break;
        }
        const listM = /^[ \t]*-\s+(.*)$/.exec(next);
        if (listM && !isFolded && !isLiteral) {
          items.push(unquoteYamlScalar(listM[1]));
        } else {
          items.push(nt);
        }
        j++;
      }
      // 去除尾部空行
      while (items.length && items[items.length - 1] === '') items.pop();
      if (isFolded) val = items.join(' ');
      else if (isLiteral) val = items.join('\n');
      else val = items.join(', ');
      entries.push({ key, value: val });
      i = j;
      continue;
    }

    // 行内流式数组 [a, b, "c"]
    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      val = inner
        ? inner.split(',').map((s) => unquoteYamlScalar(s)).filter(Boolean).join(', ')
        : '';
    } else {
      val = unquoteYamlScalar(val);
    }
    entries.push({ key, value: val });
    i++;
  }
  return entries.length > 0 ? entries : null;
}

function extractFrontmatter(content, phToken) {
  if (!content) return { content, entries: null, endLine: 0 };
  const lines = content.split('\n');
  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0])) {
    return { content, entries: null, endLine: 0 };
  }
  let closeIdx = -1;
  const maxScan = Math.min(lines.length, 200);
  for (let i = 1; i < maxScan; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx <= 1) return { content, entries: null, endLine: 0 };
  const yamlLines = lines.slice(1, closeIdx);
  const entries = parseYamlFrontmatter(yamlLines);
  if (!entries) return { content, entries: null, endLine: 0 };

  const out = ['<div data-fm-placeholder="' + phToken + '" data-source-line="1"></div>'];
  for (let k = 1; k <= closeIdx; k++) out.push('');
  for (let k = closeIdx + 1; k < lines.length; k++) out.push(lines[k]);
  return { content: out.join('\n'), entries, endLine: closeIdx + 1 };
}

function renderFrontmatterHtml(entries) {
  if (!entries || !entries.length) return '';
  const previewParts = [];
  for (let i = 0; i < Math.min(3, entries.length); i++) {
    const e = entries[i];
    const compactVal = String(e.value || '').replace(/\s+/g, ' ').trim();
    const snippet = compactVal.length > 36 ? compactVal.slice(0, 35) + '…' : compactVal;
    previewParts.push(e.key + (snippet ? ': ' + snippet : ''));
  }
  const previewText = previewParts.join(' · ');
  let rows = '';
  for (const e of entries) {
    rows += '<tr><th class="fm-frontmatter-key">' + escapeHTML(e.key) + '</th>' +
      '<td class="fm-frontmatter-val">' + escapeHTML(e.value || '') + '</td></tr>';
  }
  return '<details class="fm-frontmatter" data-source-line="1">' +
    '<summary class="fm-frontmatter-summary">' +
    '<span class="fm-frontmatter-badge">YAML</span>' +
    '<span class="fm-frontmatter-preview">' + escapeHTML(previewText) + '</span>' +
    '<span class="fm-frontmatter-count">' + entries.length + '</span>' +
    '</summary>' +
    '<table class="fm-frontmatter-table"><tbody>' + rows + '</tbody></table>' +
    '</details>';
}

function restoreFrontmatter(html, entries, phToken) {
  if (!entries || !entries.length) return html;
  const re = new RegExp('<div\\b[^>]*\\bdata-fm-placeholder="' + phToken + '"[^>]*><\\/div>', 'g');
  return html.replace(re, () => renderFrontmatterHtml(entries));
}

module.exports = {
  unquoteYamlScalar,
  parseYamlFrontmatter,
  extractFrontmatter,
  renderFrontmatterHtml,
  restoreFrontmatter,
};
