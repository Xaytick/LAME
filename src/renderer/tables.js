const { parseFenceLine, escapeHTML } = require('./sanitize.js');

// ---- md2 表格支持 ----
// 单元格内容重入守卫：md2 禁止表格嵌套（§1.4），因此单元格内容渲染期间
// 不再执行 md2 表格转换。这同时杜绝无限递归——嵌套深度恒为 1，
// 无需设计规格中的「深度上限」。
// ⚠️ 前提：本守卫依赖 renderMarkdown 是**同步**的。若日后改为 async，
// 该模块级标志会在 await 期间被并发渲染串扰，守卫不再可靠。
let _renderingMd2Cell = false;

function isRenderingMd2Cell() {
  return _renderingMd2Cell;
}

/**
 * md2 单元格内容渲染器：把单元格内的 Markdown 回灌同一条 unified 管线，
 * 从而获得完整 CommonMark（含行内标记、列表、代码块等）。
 * 产物作为原始 HTML 拼进表格标记，随后由 rehype-raw 重新解析并 sanitize。
 */
function renderMd2CellContent(text, renderMarkdown) {
  const src = String(text == null ? '' : text);
  if (src.trim() === '') return '';
  if (_renderingMd2Cell) return escapeHTML(src); // 防御：结构上不可达
  _renderingMd2Cell = true;
  try {
    // 剥掉片段相对行号：remarkSourceLine 注入的 data-source-line 是**相对单元格**
    // 的行号，而 preview-sync 会拿它跳转源码位置——留着会跳到错误行。
    // 剥掉后行为统一为「不跳」，优于「跳错」。（表格外层的原始 HTML 本就没有该属性。）
    return renderMarkdown(src, { softBreaks: false }).replace(/\sdata-source-line="[^"]*"/g, '');
  } catch (err) {
    // 管线内异常已被 renderMarkdown 自己兜底；能走到这里说明是管线外前置步骤抛错，
    // 静默吞掉会让这类问题无从诊断。
    console.error('[md2] 单元格内容渲染失败，回退为转义文本:', err);
    return escapeHTML(src);
  } finally {
    _renderingMd2Cell = false;
  }
}

// Re-align lineMap after an external line transform (e.g. convertMd2Tables) that
// replaces multi-line blocks with <table>...</table> or <div class="md2-error">...</div>
// while keeping all non-table lines verbatim (or single-line neutralized).
function remapLineMap(prevLines, nextLines, prevMap) {
  const nextMap = new Array(nextLines.length);
  let p = 0;
  let q = 0;
  const pLen = prevLines.length;
  const qLen = nextLines.length;
  const getOrig = (idx) => (prevMap && prevMap[idx] ? prevMap[idx] : idx + 1);

  while (q < qLen) {
    if (p < pLen && prevLines[p] === nextLines[q]) {
      nextMap[q] = getOrig(p);
      p++;
      q++;
      continue;
    }
    // Check if nextLines[q] begins an HTML block emitted by md2 (<table> or <div class="md2-error">)
    if (/^\s*(?:<table\b|<div class="md2-error")/.test(nextLines[q])) {
      const startOrig = getOrig(Math.min(p, Math.max(0, pLen - 1)));
      const isErr = nextLines[q].includes('md2-error');
      let qEnd = q;
      if (isErr) {
        while (qEnd < qLen && !nextLines[qEnd].includes('</pre></div>')) qEnd++;
        if (qEnd < qLen) qEnd++;
      } else {
        while (qEnd < qLen && !nextLines[qEnd].includes('</table>')) qEnd++;
        if (qEnd < qLen) qEnd++;
      }
      for (let k = q; k < qEnd; k++) nextMap[k] = startOrig;
      // Advance p to the matching line after the emitted block
      if (qEnd < qLen) {
        const anchor = nextLines[qEnd];
        let foundP = -1;
        for (let scan = p + 1; scan < pLen; scan++) {
          if (prevLines[scan] === anchor) {
            // Confirm next line also matches if available to avoid matching a blank/duplicate line too early
            if (qEnd + 1 >= qLen || scan + 1 >= pLen || prevLines[scan + 1] === nextLines[qEnd + 1]) {
              foundP = scan;
              break;
            }
            if (foundP === -1) foundP = scan;
          }
        }
        p = foundP !== -1 ? foundP : pLen;
      } else {
        p = pLen;
      }
      q = qEnd;
      continue;
    }
    // Single-line transform (e.g. neutralizeDelimiterRow)
    nextMap[q] = getOrig(Math.min(p, Math.max(0, pLen - 1)));
    p++;
    q++;
  }
  return nextMap;
}

// Convert container-embedded GFM tables (lazy continuation)
// Skips fenced code blocks, <div class="md2-error"> blocks, and <pre> blocks;
// emits single-line HTML & updates lineMap so subsequent data-source-line never shifts.
function convertContainerTables(content, prevLineMap) {
  const lines = content.split('\n');
  const result = [];
  const nextLineMap = [];
  const origOf = (idx) => (prevLineMap && prevLineMap[idx] ? prevLineMap[idx] : idx + 1);
  let i = 0;
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inMd2Error = false;
  let inPreBlock = false;
  let inContainer = false;
  let curContainerPrefix = '';

  while (i < lines.length) {
    const line = lines[i];

    const fence = parseFenceLine(line);
    if (fence && !inMd2Error && !inPreBlock) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      inContainer = false;
      curContainerPrefix = '';
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }

    // 跳过 md2 解析错误块（避免把 <div class="md2-error"><pre>|...|</pre></div> 误转成表格）
    if (inMd2Error) {
      if (line.includes('</pre></div>')) inMd2Error = false;
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }
    if (line.includes('<div class="md2-error">')) {
      inMd2Error = !line.includes('</pre></div>');
      inContainer = false;
      curContainerPrefix = '';
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }

    // 跳过原始 <pre> 块
    if (inPreBlock) {
      if (/<\/pre\s*>/i.test(line)) inPreBlock = false;
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }
    if (/<pre(?:\s|>)/i.test(line) && !/<\/pre\s*>/i.test(line)) {
      inPreBlock = true;
      inContainer = false;
      curContainerPrefix = '';
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }

    const sp = stripContainerPrefix(line);
    if (line.trim() === '') {
      inContainer = false;
      curContainerPrefix = '';
    } else if (sp.prefix.trim() !== '') {
      inContainer = true;
      curContainerPrefix = sp.prefix;
    }

    if (i + 1 < lines.length) {
      const spNext = stripContainerPrefix(lines[i + 1]);
      if (isTableRow(sp.body) && isTableSep(spNext.body)) {
        const prevIdx = prevNonBlankLine(lines, i - 1);
        const inContainerCtx = inContainer || sp.prefix.trim() !== '';
        const adjacentNoBlank = prevIdx !== -1 && prevIdx === i - 1;
        if (inContainerCtx || adjacentNoBlank) {
          const tableStartOrig = origOf(i);
          const tableLines = [sp.body, spNext.body];
          let j = i + 2;
          while (j < lines.length) {
            const s = stripContainerPrefix(lines[j]);
            if (isTableRow(s.body)) {
              tableLines.push(s.body);
              j++;
            } else {
              break;
            }
          }
          const tableHtml = gfmTableToHtml(tableLines, tableStartOrig);
          const prefix = sp.prefix.trim() !== '' ? sp.prefix : (inContainer ? curContainerPrefix : '');
          const htmlLines = (prefix
            ? tableHtml.split('\n').map((l) => (l === '' ? l : prefix + l))
            : tableHtml.split('\n'));
          for (const hl of htmlLines) {
            result.push(hl);
            nextLineMap.push(tableStartOrig);
          }
          i = j;
          continue;
        }
      }
    }

    result.push(line);
    nextLineMap.push(origOf(i));
    i++;
  }

  return { text: result.join('\n'), lineMap: nextLineMap };
}

function isContainerLine(line) {
  const t = line.trimStart();
  return /^>/.test(t) || /^[-*+]\s/.test(t) || /^\d+[.)]\s/.test(t);
}

function isTableRow(line) {
  return /^\|.+\|$/.test(line.trim());
}

function isTableSep(line) {
  const t = line.trim();
  return /^\|(?:\s*:?-+:?\s*\|)+$/.test(t);
}

function stripContainerPrefix(line) {
  const m = line.match(/^(\s*(?:>\s*)*)([\s\S]*)$/);
  return { prefix: m[1], body: m[2] };
}

function prevNonBlankLine(lines, startIdx) {
  for (let i = startIdx; i >= 0; i--) {
    if (lines[i].trim() !== '') return i;
  }
  return -1;
}

/**
 * 切分 GFM 表格行，正确保留行内代码（`x | y` / ``a | b``）中的竖线与转义竖线 `\|`。
 */
function splitGfmTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  // 仅当末尾竖线未被转义时剥离
  if (s.endsWith('|')) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  let i = 0;
  let codeDelimLen = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '`') {
      let run = 1;
      while (i + run < s.length && s[i + run] === '`') run++;
      if (codeDelimLen === 0) codeDelimLen = run;
      else if (run === codeDelimLen) codeDelimLen = 0;
      cur += s.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      // GFM 表格中 `\|` 始终作为字面竖线（包括行内代码内）
      cur += '|';
      i += 2;
      continue;
    }
    if (ch === '|' && codeDelimLen === 0) {
      cells.push(cur);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  cells.push(cur);
  return cells;
}

function gfmTableToHtml(tableLines, startLine) {
  const allLines = tableLines.map((l) => l.trim());
  const headerCells = splitGfmTableRow(allLines[0]);
  const colCount = headerCells.length;
  const sepCells = splitGfmTableRow(allLines[1]);
  const aligns = sepCells.map((cell) => {
    const t = cell.trim();
    if (t.startsWith(':') && t.endsWith(':')) return 'center';
    if (t.endsWith(':')) return 'right';
    if (t.startsWith(':')) return 'left';
    return null;
  });
  const dataLines = allLines.slice(2).filter((l) => l !== '');

  const lineAttr = startLine ? ' data-source-line="' + startLine + '"' : '';
  let html = '<table' + lineAttr + '><thead><tr>';
  for (let ci = 0; ci < colCount; ci++) {
    const align = aligns[ci] || null;
    const alignAttr = align ? ' align="' + align + '"' : '';
    html += '<th' + alignAttr + '>' + renderCellContent(headerCells[ci].trim()) + '</th>';
  }
  html += '</tr></thead>';

  if (dataLines.length > 0) {
    html += '<tbody>';
    for (const row of dataLines) {
      const cells = splitGfmTableRow(row);
      html += '<tr>';
      for (let ci = 0; ci < colCount; ci++) {
        const align = aligns[ci] || null;
        const alignAttr = align ? ' align="' + align + '"' : '';
        const cell = ci < cells.length ? cells[ci].trim() : '';
        html += '<td' + alignAttr + '>' + renderCellContent(cell) + '</td>';
      }
      html += '</tr>';
    }
    html += '</tbody>';
  }

  html += '</table>';
  return html;
}

function renderCellContent(text) {
  // 保护行内数学占位符 <span data-math-inline="..."></span>，避免被 escapeHTML 转义
  const mathPhs = [];
  let guarded = String(text).replace(/<span\b[^>]*\bdata-math-inline="[^"]+"[^>]*><\/span>/g, (m) => {
    const idx = mathPhs.length;
    mathPhs.push(m);
    return '%%MATHPH' + idx + '%%';
  });

  let result = escapeHTML(guarded);

  const codeSpans = [];
  result = result.replace(/`(.+?)`/g, (m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(code);
    return '%%CODE' + idx + '%%';
  });

  // 还原换行标签（escapeHTML 后为 &lt;br&gt;）
  result = result.replace(/&lt;(br\s*\/?)&gt;/gi, '<$1>');

  result = result
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2">$1</a>');

  result = result.replace(/%%CODE(\d+)%%/g, (m, idx) => {
    return '<code>' + codeSpans[parseInt(idx, 10)] + '</code>';
  });
  result = result.replace(/%%MATHPH(\d+)%%/g, (m, idx) => mathPhs[parseInt(idx, 10)] || '');

  return result;
}

module.exports = {
  isRenderingMd2Cell,
  renderMd2CellContent,
  remapLineMap,
  convertContainerTables,
  isContainerLine,
  isTableRow,
  isTableSep,
  stripContainerPrefix,
  prevNonBlankLine,
  splitGfmTableRow,
  gfmTableToHtml,
  renderCellContent,
};
