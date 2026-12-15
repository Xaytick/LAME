const {
  nextPlaceholderToken,
  parseFenceLine,
  escapeHTML,
  findTagEnd,
} = require('./sanitize.js');
const { matchInlineDollarMath } = require('./math.js');
const { unifiedToHtml } = require('./processor.js');

// ---- Obsidian 风格图片嵌入 ----
// ![[图片路径]] 以及 ![[图片路径|600]]（等比例宽度）、![[图片路径|600x400]]（宽×高）。
// 仅当路径以图片扩展名结尾时识别为图片；非图片的 ![[note.md]]（笔记嵌入）、
// 无 ! 的 [[link]] 一律原样保留（最小可用范围：只显示图片）。
// 路径按笔记目录相对解析（与 ![](路径) 完全一致），真图显示交由 image-processor 的 processImages。
// 与 math/alert 同构：预处理替换为占位注释，后处理还原为 <img>；源码中的 ![[ ]] 原样不动（不影响保存）。
const WIKILINK_IMAGE_EXT_RE = /\.(png|jpe?g|gif|bmp|svg|webp|avif|ico)$/i;

function guardWikilinkImages(content, phToken) {
  const token = phToken || nextPlaceholderToken();
  const embeds = [];
  let result = '';
  let i = 0;
  const len = content.length;
  let inBacktick = false;
  let inDoubleBacktick = false;
  let inCodeBlock = false;
  let codeFenceChar = '';
  let codeFenceCount = 0;
  let atLineStart = true;

  while (i < len) {
    if (content[i] === '\n' || content[i] === '\r') {
      inBacktick = false;
      inDoubleBacktick = false;
      atLineStart = true;
      result += content[i];
      i++;
      continue;
    }

    // 围栏代码块（行首 0-3 空格 + 3+ 反引号或波浪号）
    if (atLineStart) {
      const lineEnd = content.indexOf('\n', i);
      const lineSlice = lineEnd === -1 ? content.substring(i) : content.substring(i, lineEnd);
      const fence = parseFenceLine(lineSlice);
      if (fence) {
        if (!inCodeBlock) {
          inCodeBlock = true;
          codeFenceChar = fence.char;
          codeFenceCount = fence.len;
          result += lineSlice;
          i += lineSlice.length;
          atLineStart = false;
          continue;
        } else if (fence.char === codeFenceChar && fence.len >= codeFenceCount && fence.isCloseCandidate) {
          inCodeBlock = false;
          codeFenceChar = '';
          codeFenceCount = 0;
          result += lineSlice;
          i += lineSlice.length;
          atLineStart = false;
          continue;
        }
      }
      atLineStart = false;
    }

    if (inCodeBlock) {
      result += content[i];
      i++;
      continue;
    }

    // 双反引号行内代码 ``...``
    if (content[i] === '`' && content[i + 1] === '`' && (i + 2 >= len || content[i + 2] !== '`')) {
      inDoubleBacktick = !inDoubleBacktick;
      result += '``';
      i += 2;
      continue;
    }

    // 追踪闭合的 <code>...</code>
    const inAnyCode = inBacktick || inDoubleBacktick;
    if (!inAnyCode && content.substring(i, i + 6) === '<code>') {
      const closeIdx = content.indexOf('</code>', i + 6);
      if (closeIdx !== -1) {
        result += content.substring(i, closeIdx + 7);
        i = closeIdx + 7;
        continue;
      }
    }

    if (inDoubleBacktick) {
      result += content[i];
      i++;
      continue;
    }

    // 反斜杠转义 `\``
    if (content[i] === '\\' && i + 1 < len && content[i + 1] === '`') {
      result += '\\`';
      i += 2;
      continue;
    }

    if (content[i] === '`') {
      inBacktick = !inBacktick;
      result += content[i];
      i++;
      continue;
    }

    if (inBacktick) {
      result += content[i];
      i++;
      continue;
    }

    // 检测 ![[ 图片嵌入
    if (content[i] === '!' && content[i + 1] === '[' && content[i + 2] === '[') {
      let j = i + 3;
      let found = -1;
      while (j + 1 < len) {
        if (content[j] === ']' && content[j + 1] === ']') { found = j; break; }
        if (content[j] === '\n') break;
        j++;
      }
      if (found !== -1) {
        const inner = content.substring(i + 3, found);
        const bar = inner.lastIndexOf('|');
        let path = inner, spec = '';
        if (bar !== -1) { path = inner.substring(0, bar); spec = inner.substring(bar + 1); }
        path = path.trim();
        if (WIKILINK_IMAGE_EXT_RE.test(path)) {
          const lineNum = content.substring(0, i).split('\n').length;
          let width = null, height = null, alt = null;
          if (spec) {
            const sizeM = spec.trim().match(/^(\d+)(?:x(\d+))?$/i);
            if (sizeM) { width = sizeM[1]; height = sizeM[2] || null; }
            else { alt = spec.trim(); }
          }
          if (!alt) {
            const base = path.split(/[/\\]/).pop();
            alt = base ? base.replace(/\.[^.]+$/, '') : '';
          }
          const idx = embeds.length;
          embeds.push({ path, width, height, alt, line: lineNum });
          result += '<span data-wikiimg="' + token + '-' + idx + '"></span>';
          i = found + 2;
          continue;
        }
      }
    }

    result += content[i];
    i++;
  }
  return { content: result, embeds, token };
}

function restoreWikilinkImages(html, embeds, phToken) {
  if (!embeds || embeds.length === 0) return html;
  const re = new RegExp('<span\\b[^>]*\\bdata-wikiimg="' + phToken + '-(\\d+)"[^>]*><\\/span>', 'g');
  return html.replace(re, (m, idxStr) => {
    const e = embeds[parseInt(idxStr, 10)];
    if (!e) return '';
    let attrs = 'src="' + escapeHTML(e.path) + '" alt="' + escapeHTML(e.alt || '') + '"';
    if (e.width) attrs += ' width="' + e.width + '"';
    if (e.height) attrs += ' height="' + e.height + '"';
    return '<img ' + attrs + '>';
  });
}

// ---- GitHub Alerts (> [!TYPE] / >[!TYPE]) ----
// Convert > [!TYPE] / >[!TYPE] alerts to block-level placeholders, and render alert
// body cleanly via the full pipeline so closing code fences inside alerts never corrupt
// the rest of the document and block HTML is never misnested inside <p>.
function parseAlertHeader(line) {
  const m = /^\s{0,3}>\s*\[!(info|note|tip|important|warning|caution)\](?:[ \t]+(.*))?\s*$/i.exec(line);
  if (!m) return null;
  let type = m[1].toLowerCase();
  if (type === 'info') type = 'note';
  const customTitle = m[2] && m[2].trim() ? m[2].trim() : null;
  return { type, customTitle };
}

function getAlertType(line) {
  const parsed = parseAlertHeader(line);
  return parsed ? parsed.type : null;
}

function getAlertTitleHTML(type, customTitle) {
  const icons = {
    note: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 9a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2z"/><path d="M15 3v5a1 1 0 0 0 1 1h5"/></svg>',
    tip: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>',
    important: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>',
    warning: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    caution: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16h.01"/><path d="M12 8v4"/><path d="M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z"/></svg>'
  };
  const titles = { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' };
  let label = titles[type] || type;
  if (customTitle) {
    label = escapeHTML(customTitle);
  }
  return '<div class="alert-title">' + (icons[type] || '') + label + '</div>';
}

function convertAlerts(content, phToken, listLineMap) {
  const token = phToken || nextPlaceholderToken();
  const lines = content.split('\n');
  const result = [];
  const alertBlocks = [];
  let i = 0;
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < lines.length) {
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
      result.push(line);
      i++;
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      i++;
      continue;
    }

    const header = parseAlertHeader(line);
    if (header) {
      const startIdx = i;
      const contentLines = [];
      const bodyLineMap = [];
      i++;
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        const stripped = lines[i].replace(/^\s{0,3}>[ \t]?/, '');
        contentLines.push(stripped);
        bodyLineMap.push(listLineMap && listLineMap[i] ? listLineMap[i] : i + 1);
        i++;
      }
      const idx = alertBlocks.length;
      const startOrigLine = listLineMap && listLineMap[startIdx] ? listLineMap[startIdx] : startIdx + 1;
      alertBlocks.push({
        type: header.type,
        title: header.customTitle,
        content: contentLines.join('\n'),
        line: startOrigLine,
        bodyLineMap,
      });
      // 用 1 行块级 div 占位 + 补足空行，保持行号零偏移，且绝不破坏内部代码围栏
      result.push('<div data-alert-start="' + token + '-' + idx + '" data-source-line="' + (startIdx + 1) + '"></div>');
      for (let k = startIdx + 1; k < i; k++) result.push('');
      continue;
    }

    result.push(line);
    i++;
  }
  return { content: result.join('\n'), alertBlocks, token };
}

function restoreAlerts(html, alertBlocks, phToken, renderOpts, renderMarkdown) {
  if (!alertBlocks || alertBlocks.length === 0) return html;
  const re = new RegExp('<div\\b[^>]*\\bdata-alert-start="' + phToken + '-(\\d+)"[^>]*><\\/div>', 'g');
  return html.replace(re, (match, idxStr) => {
    const block = alertBlocks[parseInt(idxStr, 10)];
    if (!block) return '';
    const lineM = /\bdata-source-line="(\d+)"/.exec(match);
    const lineAttr = lineM ? ' data-source-line="' + lineM[1] + '"' : (block.line ? ' data-source-line="' + block.line + '"' : '');
    const titleHTML = getAlertTitleHTML(block.type, block.title);
    let innerHtml = '';
    if (block.content.trim() !== '') {
      innerHtml = renderMarkdown(block.content, {
        ...renderOpts,
        _inAlert: true,
        _alertDepth: (renderOpts._alertDepth || 0) + 1,
        _overrideLineMap: block.bodyLineMap,
      });
    }
    return '<div class="alert alert-' + block.type + '"' + lineAttr + '>' + titleHTML + '<div class="alert-content">' + innerHtml + '</div></div>';
  });
}

// ---- Definition lists ----

function renderInlineMarkdown(text) {
  if (!text) return '';
  let out = unifiedToHtml(text).trim();
  if (out.startsWith('<p>') && out.endsWith('</p>') && out.indexOf('</p>') === out.length - 4) {
    out = out.slice(3, -4);
  }
  return out;
}

// Convert definition lists (with code-fence guard & inline Markdown rendering in dt/dd)
function convertDefLists(content) {
  const lines = content.split('\n');
  const result = [];
  let i = 0;
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inMd2Error = false;

  while (i < lines.length) {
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
      result.push(line);
      i++;
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      i++;
      continue;
    }
    if (line.includes('<div class="md2-error">')) {
      inMd2Error = !line.includes('</pre></div>');
      result.push(line);
      i++;
      continue;
    }
    if (inMd2Error) {
      if (line.includes('</pre></div>')) inMd2Error = false;
      result.push(line);
      i++;
      continue;
    }
    // 跳过 4 空格 / Tab 缩进代码块
    if (/^(?: {4}|\t)/.test(line)) {
      result.push(line);
      i++;
      continue;
    }

    const trimmed = line.trim();
    if (i + 1 < lines.length) {
      const next = lines[i + 1];
      if ((next.startsWith(': ') || next === ':') &&
          trimmed !== '' &&
          !trimmed.startsWith('#') &&
          !/^[-*+]\s/.test(trimmed) &&
          !trimmed.startsWith('>') &&
          !trimmed.startsWith('|') &&
          !trimmed.startsWith('`') &&
          !trimmed.startsWith('~') &&
          !trimmed.startsWith('[') &&
          !trimmed.startsWith('<') &&
          !trimmed.startsWith('!')) {
        const dlLine = i + 1;
        const firstIdx = result.length;
        while (i < lines.length &&
               !parseFenceLine(lines[i]) &&
               !/^(?: {4}|\t)/.test(lines[i]) &&
               !lines[i].trim().startsWith('#') && !lines[i].trim().startsWith('>') &&
               lines[i].trim() !== '' && !lines[i].trim().startsWith('|') &&
               !lines[i].trim().startsWith('`') && !lines[i].trim().startsWith('~')) {
          const termLine = i + 1;
          const term = lines[i];
          result.push('<dt data-source-line="' + termLine + '">' + renderInlineMarkdown(term) + '</dt>');
          i++;
          while (i < lines.length && (lines[i].startsWith(': ') || lines[i] === ':')) {
            const defLine = i + 1;
            let def = lines[i];
            if (def.startsWith(': ')) def = def.substring(2);
            else if (def === ':') def = '';
            result.push('<dd data-source-line="' + defLine + '">' + renderInlineMarkdown(def) + '</dd>');
            i++;
          }
        }
        if (result.length > firstIdx) {
          result[firstIdx] = '<dl data-source-line="' + dlLine + '">' + result[firstIdx];
          result[result.length - 1] += '</dl>';
        }
        continue;
      }
    }
    result.push(line);
    i++;
  }
  return result.join('\n');
}

// ---- Abbreviations ----

// Extract abbreviations and hide from output (with fenced code-block guard)
function extractAbbreviations(content) {
  const abbrs = [];
  const lines = content.split('\n');
  const result = [];
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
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
      result.push(line);
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      continue;
    }
    if (line.startsWith('*[')) {
      const bracketEnd = line.indexOf(']: ');
      if (bracketEnd !== -1) {
        const term = line.substring(2, bracketEnd);
        const def = line.substring(bracketEnd + 3);
        if (term.trim() !== '') {
          abbrs.push([term, def]);
        }
        result.push('');
        continue;
      }
    }
    result.push(line);
  }
  return { content: result.join('\n'), abbreviations: abbrs };
}

function embedAbbrData(html, abbreviations) {
  if (abbreviations.length === 0) return html;
  const json = JSON.stringify(abbreviations).replace(/'/g, '&#x27;');
  return html + '<div id="abbr-data" style="display:none" data-abbrs=\'' + json + '\'></div>';
}

// ---- ==highlight== ----

function convertHighlights(html) {
  let result = '';
  let i = 0;
  const len = html.length;
  const skipTags = new Set(['code', 'pre', 'katex', 'mermaid', 'script', 'style', 'textarea', 'svg']);
  const skipStack = [];

  while (i < len) {
    if (html[i] === '<') {
      const end = findTagEnd(html, i);
      if (end === -1) { result += html[i]; i++; continue; }
      const inner = html.substring(i + 1, end);
      const isSelfClosing = /\/\s*$/.test(inner);
      const trimmedInner = inner.trim();

      if (trimmedInner.startsWith('/')) {
        const closingTag = (trimmedInner.slice(1).trim().split(/[\s/>]/)[0] || '').toLowerCase();
        const idx = skipStack.lastIndexOf(closingTag);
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
    } else if (skipStack.length === 0 && html[i] === '=' && html[i + 1] === '=' && (i === 0 || html[i - 1] !== '=')) {
      const end = html.indexOf('==', i + 2);
      if (end !== -1 && html[end + 2] !== '=') {
        const text = html.substring(i + 2, end);
        if (text.length > 0 && !/[\n\r]/.test(text)) {
          result += '<mark>' + text + '</mark>';
          i = end + 2;
          continue;
        }
      }
      result += '==';
      i += 2;
    } else {
      result += html[i];
      i++;
    }
  }
  return result;
}

module.exports = {
  WIKILINK_IMAGE_EXT_RE,
  guardWikilinkImages,
  restoreWikilinkImages,
  parseAlertHeader,
  getAlertType,
  getAlertTitleHTML,
  convertAlerts,
  restoreAlerts,
  renderInlineMarkdown,
  convertDefLists,
  extractAbbreviations,
  embedAbbrData,
  convertHighlights,
};
