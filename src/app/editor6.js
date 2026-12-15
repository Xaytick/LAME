// 编辑器层：CodeMirror 6 封装。
// 对外 API 与旧 CM5 版 editor.js 保持兼容，同时提供：
// - 每标签独立 EditorState 池（隔离 Undo/Redo 栈、选区与滚动位置，杜绝跨标签 ⌘Z 覆盖）
// - GFM Markdown (markdownLanguage)、代码折叠、括号匹配、选区匹配高亮、拖拽光标、闭合括号退格
// - 选区包裹定界符 (* _ ` ~ [ ( $) 与轻量 Markdown 表格助手（Tab/Shift-Tab/Enter/插入/格式化）
// - 打字机居中模式（Typewriter Centering Mode）
// - 非抢焦点查找替换（实时跟踪文档改动、多行 m 标志、正则 $1/$& 替换、防无限循环）
// - 预览模式（preview-editor.js）与共享后处理（KaTeX / hljs / Mermaid）
import { createPreviewEditor } from './preview-editor.js';
import * as ipc from './ipc.js';
import { t as tr } from './i18n.js';

const MAX_FIND_HITS = 20000;

function trOr(key, fallback) {
  try {
    const val = tr(key);
    if (val && val !== key) return val;
  } catch (_) {}
  return fallback;
}

/* =========================================================================
 * 纯逻辑工具函数（无浏览器/DOM 依赖，可供 main.js 与 Node 单测直接复用）
 * ========================================================================= */

/** 规范化文件系统路径：统一正斜杠、折叠重复斜杠、去尾部斜杠（保留根 / 或 C:/）。 */
export function normalizeFsPath(p, caseInsensitive = false) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/');
  const isUnc = s.startsWith('//');
  s = isUnc ? '//' + s.slice(2).replace(/\/+/g, '/') : s.replace(/\/+/g, '/');
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, '');
  }
  return caseInsensitive ? s.toLowerCase() : s;
}

/**
 * 精确判断 path 是否等于 base 或位于 base 目录内部（按路径分隔符边界匹配）。
 * 彻底杜绝 `/ws/docs/a.md`.startsWith(`/ws/doc`) 导致的目录前缀碰撞。
 */
export function isSameOrChildPath(path, base, caseInsensitive = false) {
  const a = normalizeFsPath(path, caseInsensitive);
  const b = normalizeFsPath(base, caseInsensitive);
  if (!a || !b) return false;
  if (a === b) return true;
  if (b === '/') return a.startsWith('/');
  if (b.endsWith('/')) return a.startsWith(b);
  return a.startsWith(b + '/');
}

/** 选区包裹定界符映射：选中文字后直接敲定界符自动首尾包裹并保留内部选区。 */
export const WRAP_DELIMITER_PAIRS = Object.freeze({
  '*': '*',
  '_': '_',
  '`': '`',
  '~': '~',
  '[': ']',
  '(': ')',
  '$': '$',
});

/** 计算单选区定界符包裹编辑（纯函数）。无选区或非支持字符返回 null。 */
export function computeWrapDelimiterEdit(docText, from, to, key) {
  if (typeof docText !== 'string') return null;
  if (typeof from !== 'number' || typeof to !== 'number' || to <= from) return null;
  if (from < 0 || to > docText.length) return null;
  if (!Object.prototype.hasOwnProperty.call(WRAP_DELIMITER_PAIRS, key)) return null;
  const open = key;
  const close = WRAP_DELIMITER_PAIRS[key];
  const selected = docText.slice(from, to);
  return {
    from,
    to,
    insert: open + selected + close,
    anchor: from + open.length,
    head: from + open.length + selected.length,
  };
}

/** 按 ECMAScript 规范展开正则替换模板中的 $$, $&, $`, $', $n, $<name>。 */
export function expandRegexReplacement(template, matchArr, fullText = '') {
  const rep = template == null ? '' : String(template);
  if (!rep.includes('$') || !matchArr) return rep;
  const matched = matchArr[0] || '';
  const idx = typeof matchArr.index === 'number' ? matchArr.index : 0;
  const groups = matchArr.groups || null;
  let out = '';
  for (let i = 0; i < rep.length; i++) {
    if (rep[i] !== '$' || i + 1 >= rep.length) {
      out += rep[i];
      continue;
    }
    const next = rep[i + 1];
    if (next === '$') {
      out += '$';
      i++;
    } else if (next === '&') {
      out += matched;
      i++;
    } else if (next === '`') {
      out += fullText.slice(0, idx);
      i++;
    } else if (next === "'") {
      out += fullText.slice(idx + matched.length);
      i++;
    } else if (next === '<' && groups) {
      const close = rep.indexOf('>', i + 2);
      if (close > i + 2) {
        const name = rep.slice(i + 2, close);
        out += groups[name] !== undefined ? groups[name] : '';
        i = close;
      } else {
        out += '$';
      }
    } else if (next >= '0' && next <= '9') {
      const two = i + 2 < rep.length && rep[i + 2] >= '0' && rep[i + 2] <= '9'
        ? parseInt(rep.slice(i + 1, i + 3), 10)
        : -1;
      const one = parseInt(next, 10);
      if (two > 0 && two < matchArr.length) {
        out += matchArr[two] !== undefined ? matchArr[two] : '';
        i += 2;
      } else if (one > 0 && one < matchArr.length) {
        out += matchArr[one] !== undefined ? matchArr[one] : '';
        i += 1;
      } else {
        out += '$';
      }
    } else {
      out += '$';
    }
  }
  return out;
}

/* ---------------- 轻量 Markdown 表格助手（纯函数，零外部依赖） ---------------- */

/** 计算字符串在等宽字体下的显示宽度（CJK/全角计 2，其余计 1）。 */
export function displayWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0x303e) ||
      (code >= 0x3041 && code <= 0x33ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xa000 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x2fffd)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function findUnescapedPipes(lineText) {
  const s = String(lineText || '');
  const pipes = [];
  let inCodeTicks = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && inCodeTicks === 0) {
      i++;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (i + run < s.length && s[i + run] === '`') run++;
      if (inCodeTicks === 0) inCodeTicks = run;
      else if (inCodeTicks === run) inCodeTicks = 0;
      i += run - 1;
      continue;
    }
    if (ch === '|' && inCodeTicks === 0) {
      pipes.push(i);
    }
  }
  return pipes;
}

/** 解析单行 Markdown 表格，准确保留转义 \| 与行内代码中的 |，返回每格字符偏移。 */
export function parseTableRow(lineText) {
  const s = String(lineText || '');
  const indentMatch = s.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : '';
  const startIdx = indent.length;
  let endIdx = s.length;
  while (endIdx > startIdx && /\s/.test(s[endIdx - 1])) endIdx--;

  const pipes = findUnescapedPipes(s);
  const hasLeadingPipe = pipes.length > 0 && pipes[0] === startIdx;
  const hasTrailingPipe = pipes.length > 0 && pipes[pipes.length - 1] === endIdx - 1 && !(pipes.length === 1 && hasLeadingPipe);

  const boundaries = [];
  if (hasLeadingPipe) {
    boundaries.push(pipes[0] + 1);
    for (let i = 1; i < pipes.length; i++) {
      if (hasTrailingPipe && i === pipes.length - 1) {
        boundaries.push(pipes[i]);
      } else {
        boundaries.push(pipes[i]);
        boundaries.push(pipes[i] + 1);
      }
    }
    if (!hasTrailingPipe) boundaries.push(endIdx);
  } else {
    boundaries.push(startIdx);
    for (let i = 0; i < pipes.length; i++) {
      if (hasTrailingPipe && i === pipes.length - 1) {
        boundaries.push(pipes[i]);
      } else {
        boundaries.push(pipes[i]);
        boundaries.push(pipes[i] + 1);
      }
    }
    if (!hasTrailingPipe) boundaries.push(endIdx);
  }

  const cells = [];
  for (let i = 0; i + 1 < boundaries.length; i += 2) {
    const rawStart = boundaries[i];
    const rawEnd = boundaries[i + 1];
    const raw = s.slice(rawStart, rawEnd);
    const leadWs = raw.match(/^\s*/)[0].length;
    const trimmed = raw.trim();
    const contentStart = trimmed
      ? rawStart + leadWs
      : Math.min(rawEnd, rawStart + (raw.startsWith(' ') ? 1 : 0));
    const contentEnd = trimmed ? contentStart + trimmed.length : contentStart;
    cells.push({ raw, trimmed, rawStart, rawEnd, contentStart, contentEnd });
  }

  return { indent, hasLeadingPipe, hasTrailingPipe, pipeCount: pipes.length, cells };
}

/** 判断某行是否为合法的 GFM 表格分隔行（如 | --- | :---: | ---: |）。 */
export function isTableSeparatorLine(lineText) {
  const s = String(lineText || '');
  const trimmed = s.trim();
  if (!trimmed || !trimmed.includes('-')) return false;
  const parsed = parseTableRow(s);
  if (parsed.pipeCount === 0 || parsed.cells.length === 0) return false;
  if (parsed.cells.length === 1 && !parsed.hasLeadingPipe && !parsed.hasTrailingPipe) return false;
  return parsed.cells.every((c) => /^:?-{1,}:?$/.test(c.trimmed));
}

/** 提取分隔行每列对齐方式。 */
export function parseTableAlignments(sepLineText) {
  const parsed = parseTableRow(sepLineText);
  return parsed.cells.map((c) => {
    const t = c.trimmed;
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return { align: 'center', explicitLeft: false };
    if (right) return { align: 'right', explicitLeft: false };
    if (left) return { align: 'left', explicitLeft: true };
    return { align: 'left', explicitLeft: false };
  });
}

function isFenceLine(lineText) {
  return /^\s*(`{3,}|~{3,})/.exec(String(lineText || ''));
}

/** 判断 0-based 行号 lineIdx0 是否处于围栏代码块内部（或本身就是围栏行）。 */
export function isInsideCodeFence(lines, lineIdx0) {
  let openChar = '';
  let openLen = 0;
  for (let i = 0; i <= lineIdx0 && i < lines.length; i++) {
    const m = isFenceLine(lines[i]);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      if (!openChar) {
        openChar = ch;
        openLen = len;
        if (i === lineIdx0) return true;
      } else if (ch === openChar && len >= openLen && /^\s*(`{3,}|~{3,})\s*$/.test(lines[i])) {
        if (i === lineIdx0) return true;
        openChar = '';
        openLen = 0;
      }
    }
  }
  return Boolean(openChar);
}

/** 判断某行是否像表格行（非空、非围栏、包含未转义管道符）。 */
export function isTableLine(lineText) {
  const s = String(lineText || '');
  if (!s.trim() || isFenceLine(s)) return false;
  return findUnescapedPipes(s).length > 0;
}

/** 定位包含 0-based 行号 lineIdx0 的完整 GFM 表格边界 [start, end]。非表格返回 null。 */
export function findTableBounds(lines, lineIdx0) {
  if (!Array.isArray(lines) || lineIdx0 < 0 || lineIdx0 >= lines.length) return null;
  if (isInsideCodeFence(lines, lineIdx0)) return null;
  if (!isTableLine(lines[lineIdx0])) return null;

  let start = lineIdx0;
  while (start > 0 && isTableLine(lines[start - 1])) start--;
  let end = lineIdx0;
  while (end + 1 < lines.length && isTableLine(lines[end + 1])) end++;

  if (end - start < 1) return null;
  if (!isTableSeparatorLine(lines[start + 1])) return null;

  const headerParsed = parseTableRow(lines[start]);
  const sepAlignments = parseTableAlignments(lines[start + 1]);
  let colCount = Math.max(headerParsed.cells.length, sepAlignments.length);
  for (let i = start + 2; i <= end; i++) {
    colCount = Math.max(colCount, parseTableRow(lines[i]).cells.length);
  }
  if (colCount < 1) return null;

  const alignments = [];
  for (let c = 0; c < colCount; c++) {
    alignments.push(sepAlignments[c] || { align: 'left', explicitLeft: false });
  }
  return {
    start,
    end,
    colCount,
    alignments,
    indent: headerParsed.indent,
  };
}

/** 生成一行空白表格行，默认每格留 1 空格以便光标落位。 */
export function makeEmptyTableRow(indent = '', colCount = 3) {
  const n = Math.max(1, colCount);
  return `${indent}| ${Array(n).fill(' ').join(' | ')} |`;
}

/** 将 Markdown 表格行数组对齐格式化（支持对齐方式与 CJK 等宽计算）。 */
export function formatMarkdownTable(tableLines) {
  if (!Array.isArray(tableLines) || tableLines.length < 2) {
    return Array.isArray(tableLines) ? tableLines.join('\n') : '';
  }
  const parsedRows = tableLines.map((l) => parseTableRow(l));
  const alignments = parseTableAlignments(tableLines[1]);
  const colCount = Math.max(
    alignments.length,
    ...parsedRows.map((r) => r.cells.length)
  );
  if (colCount < 1) return tableLines.join('\n');

  const indent = parsedRows[0].indent || '';
  const colWidths = Array(colCount).fill(3);

  for (let r = 0; r < parsedRows.length; r++) {
    if (r === 1) continue; // 分隔行不撑宽列宽
    for (let c = 0; c < colCount; c++) {
      const text = parsedRows[r].cells[c] ? parsedRows[r].cells[c].trimmed : '';
      colWidths[c] = Math.max(colWidths[c], displayWidth(text));
    }
  }

  const padCell = (text, width, align) => {
    const w = displayWidth(text);
    const gap = Math.max(0, width - w);
    if (align === 'right') return ' '.repeat(gap) + text;
    if (align === 'center') {
      const left = Math.floor(gap / 2);
      const right = gap - left;
      return ' '.repeat(left) + text + ' '.repeat(right);
    }
    return text + ' '.repeat(gap);
  };

  const formatSepCell = (spec, width) => {
    const w = Math.max(3, width);
    if (spec.align === 'center') return ':' + '-'.repeat(Math.max(1, w - 2)) + ':';
    if (spec.align === 'right') return '-'.repeat(Math.max(1, w - 1)) + ':';
    if (spec.explicitLeft) return ':' + '-'.repeat(Math.max(1, w - 1));
    return '-'.repeat(w);
  };

  const outLines = [];
  for (let r = 0; r < parsedRows.length; r++) {
    if (r === 1) {
      const sepCells = [];
      for (let c = 0; c < colCount; c++) {
        const spec = alignments[c] || { align: 'left', explicitLeft: false };
        sepCells.push(formatSepCell(spec, colWidths[c]));
      }
      outLines.push(`${indent}| ${sepCells.join(' | ')} |`);
    } else {
      const rowCells = [];
      for (let c = 0; c < colCount; c++) {
        const spec = alignments[c] || { align: 'left', explicitLeft: false };
        const text = parsedRows[r].cells[c] ? parsedRows[r].cells[c].trimmed : '';
        rowCells.push(padCell(text, colWidths[c], spec.align));
      }
      outLines.push(`${indent}| ${rowCells.join(' | ')} |`);
    }
  }
  return outLines.join('\n');
}

/** 计算表格内 Tab (+1) / Shift-Tab (-1) 的单元格跳转或末行追加动作（纯函数）。 */
export function computeTableCellNav(lines, lineIdx0, ch, direction = 1) {
  const bounds = findTableBounds(lines, lineIdx0);
  if (!bounds) return null;

  const parsed = parseTableRow(lines[lineIdx0]);
  const cells = parsed.cells;
  if (!cells.length) return null;

  // 定位当前光标所在列
  let col = cells.length - 1;
  for (let i = 0; i < cells.length; i++) {
    if (ch <= cells[i].rawEnd) {
      col = i;
      break;
    }
  }

  const pickCell = (targetLineIdx, targetCol) => {
    const p = parseTableRow(lines[targetLineIdx]);
    if (!p.cells.length) return { action: 'select', line: targetLineIdx, fromCh: 0, toCh: 0 };
    const idx = Math.max(0, Math.min(p.cells.length - 1, targetCol));
    const cell = p.cells[idx];
    return {
      action: 'select',
      line: targetLineIdx,
      fromCh: cell.contentStart,
      toCh: cell.contentEnd,
    };
  };

  if (direction >= 0) {
    // 若光标正好落在分隔行上，直接跳到首个数据行第 0 格（无数据行则追加）
    if (lineIdx0 === bounds.start + 1) {
      if (bounds.start + 2 <= bounds.end) return pickCell(bounds.start + 2, 0);
      const rowText = makeEmptyTableRow(bounds.indent, bounds.colCount);
      return {
        action: 'appendRow',
        insertAfterLine: bounds.end,
        rowText,
        caretOffsetInRow: bounds.indent.length + 2,
      };
    }
    if (col + 1 < cells.length) {
      return pickCell(lineIdx0, col + 1);
    }
    let nextRow = lineIdx0 + 1;
    if (nextRow === bounds.start + 1) nextRow = bounds.start + 2;
    if (nextRow <= bounds.end) {
      return pickCell(nextRow, 0);
    }
    const rowText = makeEmptyTableRow(bounds.indent, bounds.colCount);
    return {
      action: 'appendRow',
      insertAfterLine: bounds.end,
      rowText,
      caretOffsetInRow: bounds.indent.length + 2,
    };
  }

  // direction < 0 (Shift-Tab)
  if (lineIdx0 === bounds.start + 1) {
    const headerRow = parseTableRow(lines[bounds.start]);
    return pickCell(bounds.start, Math.max(0, headerRow.cells.length - 1));
  }
  if (col > 0) {
    return pickCell(lineIdx0, col - 1);
  }
  let prevRow = lineIdx0 - 1;
  if (prevRow === bounds.start + 1) prevRow = bounds.start;
  if (prevRow >= bounds.start) {
    const prevParsed = parseTableRow(lines[prevRow]);
    return pickCell(prevRow, Math.max(0, prevParsed.cells.length - 1));
  }
  return pickCell(bounds.start, 0);
}

/** 计算表格内 Enter 键行为：插入新行，或在末尾空数据行上干净退出表格。 */
export function computeTableEnter(lines, lineIdx0) {
  const bounds = findTableBounds(lines, lineIdx0);
  if (!bounds) return null;

  const parsed = parseTableRow(lines[lineIdx0]);
  const isTrailingEmptyBodyRow =
    lineIdx0 > bounds.start + 1 &&
    lineIdx0 === bounds.end &&
    parsed.cells.every((c) => !c.trimmed);

  if (isTrailingEmptyBodyRow) {
    return { action: 'exitTable', line: lineIdx0 };
  }

  const insertAfterLine = lineIdx0 === bounds.start ? bounds.start + 1 : lineIdx0;
  const rowText = makeEmptyTableRow(bounds.indent, bounds.colCount);
  return {
    action: 'insertRow',
    insertAfterLine,
    rowText,
    caretOffsetInRow: bounds.indent.length + 2,
  };
}

/** 扫描表格行中所有未转义且不在行内代码中的结构竖线 `|` 偏移位置（纯函数）。 */
export function findPipeOffsets(lineText) {
  const s = String(lineText || '');
  const offsets = [];
  let inCode = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && inCode === 0) {
      i++;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (i + run < s.length && s[i + run] === '`') run++;
      if (inCode === 0) inCode = run;
      else if (inCode === run) inCode = 0;
      i += run - 1;
      continue;
    }
    if (ch === '|' && inCode === 0) {
      offsets.push(i);
    }
  }
  return offsets;
}

/** 在表格指定列之后插入一列并按中文显示宽度自动对齐（纯函数）。 */
export function addTableColumn(tableLines, afterColIdx = -1, headerLabel = '') {
  if (!Array.isArray(tableLines) || tableLines.length < 2) {
    return { text: Array.isArray(tableLines) ? tableLines.join('\n') : '', colIndex: 0 };
  }
  const parsedRows = tableLines.map((l) => parseTableRow(l));
  const alignments = parseTableAlignments(tableLines[1]);
  let colCount = alignments.length;
  for (const r of parsedRows) colCount = Math.max(colCount, r.cells.length);
  colCount = Math.max(1, colCount);

  const insertAt =
    afterColIdx >= 0 && afterColIdx < colCount ? afterColIdx + 1 : colCount;
  const indent = parsedRows[0] ? parsedRows[0].indent : '';
  const newHeader = headerLabel || `Col ${colCount + 1}`;

  const nextLines = parsedRows.map((row, rIdx) => {
    const vals = [];
    for (let c = 0; c < colCount; c++) {
      if (rIdx === 1) {
        const spec = alignments[c] || { align: 'left', explicitLeft: false };
        vals.push(
          spec.align === 'center' ? ':---:' :
            spec.align === 'right' ? '---:' :
              spec.explicitLeft ? ':---' : '---'
        );
      } else {
        vals.push(row.cells[c] ? row.cells[c].trimmed : '');
      }
    }
    const insertedVal = rIdx === 0 ? newHeader : rIdx === 1 ? '---' : '';
    vals.splice(insertAt, 0, insertedVal);
    return `${indent}| ${vals.join(' | ')} |`;
  });

  return { text: formatMarkdownTable(nextLines), colIndex: insertAt };
}

/** 删除表格指定数据行（relRowIdx >= 2）；若仅剩唯一数据行则清空其单元格内容（纯函数）。 */
export function deleteTableRow(tableLines, relRowIdx) {
  if (!Array.isArray(tableLines) || tableLines.length < 3 || relRowIdx < 2 || relRowIdx >= tableLines.length) {
    return { text: Array.isArray(tableLines) ? tableLines.join('\n') : '', targetRelRow: Math.max(0, relRowIdx) };
  }
  const nextLines = tableLines.slice();
  if (nextLines.length === 3) {
    const parsed = parseTableRow(nextLines[0]);
    const colCount = Math.max(1, parsed.cells.length, parseTableAlignments(nextLines[1]).length);
    nextLines[2] = makeEmptyTableRow(parsed.indent, colCount);
    return { text: formatMarkdownTable(nextLines), targetRelRow: 2 };
  }
  nextLines.splice(relRowIdx, 1);
  return {
    text: formatMarkdownTable(nextLines),
    targetRelRow: Math.min(relRowIdx, nextLines.length - 1),
  };
}

/** 计算给定行数组内所有 GFM 表格块（自动跳过围栏代码块，纯函数）。 */
export function findAllTableBlocks(lines) {
  const blocks = [];
  if (!Array.isArray(lines) || lines.length < 2) return blocks;
  let fenceChar = '';
  let fenceLen = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fm = line.match(/^\s*(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
      } else if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = '';
        fenceLen = 0;
      }
      i++;
      continue;
    }
    if (fenceChar) {
      i++;
      continue;
    }
    if (i + 1 < lines.length && isTableLine(line) && isTableSeparatorLine(lines[i + 1])) {
      let end = i + 1;
      while (end + 1 < lines.length && isTableLine(lines[end + 1])) end++;
      blocks.push({ start: i, end });
      i = end + 1;
      continue;
    }
    i++;
  }
  return blocks;
}

/* =========================================================================
 * CM6 浏览器运行时封装（安全读取 window.CM6，避免 Node 单测导入报错）
 * ========================================================================= */

function getCM6() {
  const cm6 = typeof window !== 'undefined' ? window.CM6 : null;
  if (!cm6) {
    throw new Error('window.CM6 is not loaded (cm6-bundle.js required in browser runtime)');
  }
  return cm6;
}

function docDirname(p) {
  if (!p) return '';
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (i === 0) return '/';
  return i < 0 ? '' : p.slice(0, i);
}

function resolveDocLink(docPath, rel) {
  if (!rel) return rel;
  if (/^(https?:|data:|asset:|file:|blob:|mailto:|#)/i.test(rel)) return rel;
  const base = docDirname(docPath || '');
  const isWin = /^[a-zA-Z]:[\\/]/.test(base) || base.includes('\\');
  const sep = isWin ? '\\' : '/';
  const normalized = rel.replace(/\\/g, '/');
  if (isWin ? /^[a-zA-Z]:/.test(normalized) : normalized.startsWith('/')) return rel;
  const parts = base.split(/[\\/]/).filter(Boolean);
  for (const seg of normalized.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  if (isWin) {
    const root = parts.shift() || '';
    return root + sep + parts.join(sep);
  }
  return '/' + parts.join('/');
}

function guessImageExt(file) {
  if (file && file.name && file.name.includes('.')) {
    const raw = file.name.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (raw) return raw === 'jpeg' ? 'jpg' : raw;
  }
  const mime = (file && file.type) || '';
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
  };
  if (map[mime]) return map[mime];
  const m = mime.match(/^image\/([a-z0-9]+)/i);
  return m ? m[1].toLowerCase() : 'png';
}

// ---- CSS 变量驱动的编辑区语法高亮（Editorial Hierarchy） ----
function buildMarkdownHighlightExtension(CM6) {
  const Language = CM6.Language || {};
  const HighlightStyle = CM6.HighlightStyle || Language.HighlightStyle;
  const syntaxHighlighting = CM6.syntaxHighlighting || Language.syntaxHighlighting;
  const tags = CM6.tags || (CM6.LezerHighlight && CM6.LezerHighlight.tags);
  if (!HighlightStyle || !syntaxHighlighting || !tags) return [];
  const rules = [
    {
      tag: tags.heading1,
      color: 'var(--ed-h1, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.46em',
      fontWeight: '700',
      letterSpacing: '-0.02em',
      lineHeight: '1.35',
    },
    {
      tag: tags.heading2,
      color: 'var(--ed-h2, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.26em',
      fontWeight: '700',
      letterSpacing: '-0.015em',
    },
    {
      tag: tags.heading3,
      color: 'var(--ed-h3, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.12em',
      fontWeight: '650',
    },
    {
      tag: tags.heading4,
      color: 'var(--ed-h4, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.04em',
      fontWeight: '650',
    },
    {
      tag: [tags.heading5, tags.heading6],
      color: 'var(--ed-h5, var(--md-heading, var(--ed-fg-muted, var(--text-dim))))',
      fontWeight: '600',
    },
    {
      tag: tags.heading,
      color: 'var(--md-heading, var(--ed-h, var(--text)))',
      fontWeight: '650',
    },
    {
      tag: tags.strong,
      color: 'var(--md-strong, var(--ed-strong, var(--text)))',
      fontWeight: '700',
    },
    {
      tag: tags.emphasis,
      color: 'var(--md-em, var(--ed-em, var(--text)))',
      fontStyle: 'italic',
    },
    {
      tag: tags.strikethrough,
      textDecoration: 'line-through',
      opacity: '0.68',
    },
    {
      tag: tags.monospace,
      fontFamily: 'var(--code-font, var(--font-mono))',
      color: 'var(--md-code, var(--ed-code-fg, var(--ed-string, var(--text))))',
      backgroundColor: 'var(--ed-code-bg, var(--code-bg))',
      borderRadius: '3px',
    },
    {
      tag: tags.link,
      color: 'var(--md-link, var(--ed-link, var(--accent)))',
      textDecoration: 'underline',
      textUnderlineOffset: '2px',
    },
    {
      tag: tags.url,
      color: 'var(--md-link, var(--ed-link, var(--accent)))',
      opacity: '0.78',
      textDecoration: 'none',
    },
    {
      tag: tags.quote,
      color: 'var(--md-quote, var(--ed-quote, var(--text-dim)))',
      fontStyle: 'italic',
    },
    {
      tag: tags.contentSeparator,
      color: 'var(--md-syntax, var(--ed-border, var(--border-strong)))',
      fontWeight: '600',
    },
    {
      tag: tags.labelName,
      color: 'var(--md-syntax, var(--ed-fg-muted, var(--text-faint)))',
      fontFamily: 'var(--code-font, var(--font-mono))',
      fontSize: '0.9em',
    },
    {
      tag: tags.processingInstruction,
      color: 'var(--md-syntax, var(--ed-fg-faint, var(--text-faint)))',
      fontWeight: '400',
      fontStyle: 'normal',
      textDecoration: 'none',
      opacity: '0.62',
    },
    {
      tag: [tags.meta, tags.punctuation],
      color: 'var(--md-syntax, var(--ed-fg-faint, var(--text-faint)))',
    },
    {
      tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.modifier],
      color: 'var(--ed-keyword, #6b46c1)',
    },
    {
      tag: [tags.string, tags.docString, tags.character, tags.regexp],
      color: 'var(--ed-string, #9f5316)',
    },
    {
      tag: [tags.number, tags.integer, tags.float, tags.bool, tags.atom, tags.null],
      color: 'var(--ed-number, #1c7c54)',
    },
    {
      tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
      color: 'var(--ed-fg-faint, var(--text-faint))',
      fontStyle: 'italic',
    },
    {
      tag: [tags.typeName, tags.className],
      color: 'var(--ed-type, var(--ed-keyword, #6b46c1))',
    },
    {
      tag: tags.tagName,
      color: 'var(--ed-tag, var(--ed-number, #1c7c54))',
    },
    {
      tag: [tags.attributeName, tags.propertyName],
      color: 'var(--ed-attribute, var(--ed-string, #9f5316))',
    },
    {
      tag: [tags.operator, tags.operatorKeyword],
      color: 'var(--ed-operator, var(--md-syntax, var(--text-dim)))',
    },
    {
      tag: tags.invalid,
      color: 'var(--danger, #c93b3f)',
    },
  ];
  if (typeof tags.function === 'function' && tags.variableName) {
    rules.push({
      tag: tags.function(tags.variableName),
      color: 'var(--ed-accent, var(--accent))',
    });
  }
  const style = HighlightStyle.define(rules);
  return syntaxHighlighting(style);
}

/** CM6 命令：列表 Enter 续写（当前行标记续写 / 空项退出 / 有序递增）。 */
function continueListCM(view) {
  const sel = view.state.selection.main;
  if (!sel.empty) return false;
  const line = view.state.doc.lineAt(sel.head);
  if (sel.head !== line.to) return false; // 仅行尾续写
  const text = line.text;
  const m = text.match(/^(\s*)(>[> ]*|[-*+] \[[ xX]\]|[-*+]|(\d+)[.)])(\s+)/);
  if (!m) return false;
  const [indent, marker] = [m[1], m[2]];
  const rest = text.slice(m[0].length);
  if (!rest.trim()) {
    view.dispatch({ changes: { from: line.from, to: line.to, insert: '' } });
    return true;
  }
  let next = marker;
  if (/^\d/.test(marker)) {
    const num = parseInt(m[3], 10);
    next = (num + 1) + marker.slice(String(num).length);
  } else if (/\[[xX]\]/.test(marker)) {
    next = marker.replace(/\[[xX]\]/, '[ ]');
  }
  const insert = '\n' + indent + next + (m[4] || ' ');
  view.dispatch({
    changes: { from: line.to, insert },
    selection: { anchor: line.to + insert.length },
    scrollIntoView: true,
  });
  return true;
}

/** 根据格式化后的表格文本与目标相对行/列，计算绝对选区范围。 */
function locateFormattedCell(formatted, fromPos, relLine, targetCol, { collapseToStart = false } = {}) {
  const outLines = formatted.split('\n');
  const clampedRow = Math.max(0, Math.min(outLines.length - 1, relLine));
  let lineStartOffset = 0;
  for (let i = 0; i < clampedRow; i++) lineStartOffset += outLines[i].length + 1;
  const parsed = parseTableRow(outLines[clampedRow]);
  if (!parsed.cells.length) {
    const pos = fromPos + lineStartOffset;
    return { anchor: pos, head: pos };
  }
  const idx = Math.max(0, Math.min(parsed.cells.length - 1, targetCol));
  const cell = parsed.cells[idx];
  const anchor = fromPos + lineStartOffset + cell.contentStart;
  const head = collapseToStart ? anchor : fromPos + lineStartOffset + cell.contentEnd;
  return { anchor, head };
}

/** CM6 命令：表格内 Tab / Shift-Tab 切换单元格并在末格自动追加新行，同时自动对齐整张表格。 */
function tableTabCM(view, dir) {
  const sel = view.state.selection.main;
  const doc = view.state.doc;
  const startLineObj = doc.lineAt(sel.from);
  const endLineObj = doc.lineAt(sel.to);
  if (startLineObj.number !== endLineObj.number) return false;

  const lines = doc.toString().split('\n');
  const lineIdx0 = startLineObj.number - 1;
  const bounds = findTableBounds(lines, lineIdx0);
  if (!bounds) return false;
  const ch = sel.head - startLineObj.from;
  const nav = computeTableCellNav(lines, lineIdx0, ch, dir);
  if (!nav) return false;

  const slice = lines.slice(bounds.start, bounds.end + 1);
  const oldBlockText = slice.join('\n');
  const fromPos = doc.line(bounds.start + 1).from;
  const toPos = doc.line(bounds.end + 1).to;

  if (nav.action === 'appendRow') {
    const nextLines = [...slice, nav.rowText];
    const formatted = formatMarkdownTable(nextLines);
    const targetSel = locateFormattedCell(formatted, fromPos, nextLines.length - 1, 0, { collapseToStart: true });
    view.dispatch({
      changes: { from: fromPos, to: toPos, insert: formatted },
      selection: targetSel,
      scrollIntoView: true,
    });
    return true;
  }

  // 先定位 nav 指向的目标列号，再对整表自动对齐并映射到对齐后的单元格位置
  const navParsed = parseTableRow(lines[nav.line]);
  let targetCol = 0;
  for (let i = 0; i < navParsed.cells.length; i++) {
    if (nav.fromCh <= navParsed.cells[i].rawEnd) {
      targetCol = i;
      break;
    }
    targetCol = i;
  }
  const formatted = formatMarkdownTable(slice);
  if (formatted !== oldBlockText) {
    const targetSel = locateFormattedCell(formatted, fromPos, nav.line - bounds.start, targetCol);
    view.dispatch({
      changes: { from: fromPos, to: toPos, insert: formatted },
      selection: targetSel,
      scrollIntoView: true,
    });
    return true;
  }

  const targetLine = doc.line(nav.line + 1);
  const anchor = Math.min(targetLine.to, targetLine.from + nav.fromCh);
  const head = Math.min(targetLine.to, targetLine.from + nav.toCh);
  view.dispatch({
    selection: { anchor, head },
    scrollIntoView: true,
  });
  return true;
}

/** CM6 命令：表格内 Enter 插入新行（末尾空行自动退出表格），并自动对齐表格列宽。 */
function tableEnterCM(view) {
  const sel = view.state.selection.main;
  if (!sel.empty) return false;
  const doc = view.state.doc;
  const lineObj = doc.lineAt(sel.head);
  const lines = doc.toString().split('\n');
  const lineIdx0 = lineObj.number - 1;
  const bounds = findTableBounds(lines, lineIdx0);
  if (!bounds) return false;
  const nav = computeTableEnter(lines, lineIdx0);
  if (!nav) return false;

  if (nav.action === 'exitTable') {
    view.dispatch({
      changes: { from: lineObj.from, to: lineObj.to, insert: '' },
      selection: { anchor: lineObj.from },
      scrollIntoView: true,
    });
    return true;
  }

  const slice = lines.slice(bounds.start, bounds.end + 1);
  const insertRel = nav.insertAfterLine - bounds.start + 1;
  const nextLines = slice.slice();
  nextLines.splice(insertRel, 0, nav.rowText);
  const formatted = formatMarkdownTable(nextLines);
  const fromPos = doc.line(bounds.start + 1).from;
  const toPos = doc.line(bounds.end + 1).to;
  const targetSel = locateFormattedCell(formatted, fromPos, insertRel, 0, { collapseToStart: true });
  view.dispatch({
    changes: { from: fromPos, to: toPos, insert: formatted },
    selection: targetSel,
    scrollIntoView: true,
  });
  return true;
}

/** CM6 命令：智能 Tab / Shift-Tab 缩进（行中插入 2 空格、列表/多行缩进、支持 1 空格反缩进、保留选区方向）。 */
function indentCM(view, more) {
  const sel = view.state.selection.main;
  const doc = view.state.doc;

  // 行内光标按 Tab（非行首空白、非列表/引用行）直接插入 2 空格，避免整行乱跳
  if (more && sel.empty) {
    const line = doc.lineAt(sel.head);
    const beforeCursor = line.text.slice(0, sel.head - line.from);
    const isListOrQuote = /^\s*(?:[-*+]\s|\d+[.)]\s|>\s?)/.test(line.text);
    if (!isListOrQuote && /\S/.test(beforeCursor)) {
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: '  ' },
        selection: { anchor: sel.from + 2 },
      });
      return true;
    }
  }

  const fromLineObj = doc.lineAt(sel.from);
  const toLineObj = doc.lineAt(sel.to);
  const from = fromLineObj.from;
  const to = toLineObj.to;
  const text = view.state.sliceDoc(from, to);
  const lines = text.split('\n');
  const changedLines = more
    ? lines.map((l) => '  ' + l)
    : lines.map((l) => l.replace(/^  |^\t|^ /, ''));
  const changed = changedLines.join('\n');
  if (changed === text) return true;

  const firstDelta = changedLines[0].length - lines[0].length;
  const totalDelta = changed.length - text.length;
  const newFrom = Math.max(from, sel.from + firstDelta);
  const newTo = sel.empty ? newFrom : Math.max(newFrom, sel.to + totalDelta);
  const backward = sel.anchor > sel.head;
  view.dispatch({
    changes: { from, to, insert: changed },
    selection: backward ? { anchor: newTo, head: newFrom } : { anchor: newFrom, head: newTo },
  });
  return true;
}

// ---- CM5 兼容 shim：把 CM6 EditorView 包装成调用方期待的 cm 对象 ----
function makeCmShim(view, optionHandler, { EditorView, undo, redo, selectAll }) {
  const doc = () => view.state.doc;
  const lineAt = (n) => {
    const d = doc();
    const idx = Math.max(0, Math.min(d.lines - 1, Number(n) || 0));
    return d.line(idx + 1).text;
  };
  const posOf = (pos) => {
    const d = doc();
    const idx = Math.max(0, Math.min(d.lines - 1, Number(pos && pos.line) || 0));
    const l = d.line(idx + 1);
    const ch = Math.max(0, Math.min(l.length, Number(pos && pos.ch) || 0));
    return l.from + ch;
  };
  const cursorObj = (which = 'head') => {
    const sel = view.state.selection.main;
    let pos = sel.head;
    if (which === 'from' || which === 'start') pos = sel.from;
    else if (which === 'to' || which === 'end') pos = sel.to;
    else if (which === 'anchor') pos = sel.anchor;
    const line = doc().lineAt(pos);
    return { line: line.number - 1, ch: pos - line.from };
  };

  return {
    cm6: view,
    getValue: () => doc().toString(),
    setValue(text) { view.dispatch({ changes: { from: 0, to: doc().length, insert: text } }); },
    getLine: (n) => lineAt(n),
    lineCount: () => doc().lines,
    getCursor: (which) => cursorObj(which),
    getSelection: () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
    somethingSelected: () => {
      const sel = view.state.selection.main;
      return sel.from !== sel.to;
    },
    operation: (fn) => (fn ? fn() : undefined),
    replaceRange(text, from, to) {
      const a = typeof from === 'object' && from !== null ? posOf(from) : (from ?? view.state.selection.main.from);
      const b = typeof to === 'object' && to !== null ? posOf(to) : (to ?? a);
      view.dispatch({ changes: { from: a, to: b, insert: text } });
    },
    setCursor(pos, { focus = false, scroll = true } = {}) {
      const p = posOf(pos);
      view.dispatch({ selection: { anchor: p }, scrollIntoView: !!scroll });
      if (focus) view.focus();
    },
    scrollTo(x, y) {
      view.scrollDOM.scrollTo(x == null ? view.scrollDOM.scrollLeft : x, y == null ? view.scrollDOM.scrollTop : y);
    },
    focus: () => view.focus(),
    refresh: () => view.requestMeasure(),
    getWrapperElement: () => view.dom,
    getScrollInfo: () => ({
      top: view.scrollDOM.scrollTop,
      left: view.scrollDOM.scrollLeft,
      clientHeight: view.scrollDOM.clientHeight,
      height: view.scrollDOM.scrollHeight,
    }),
    scrollIntoView(pos) {
      const p = typeof pos === 'object' ? posOf(pos) : pos;
      view.dispatch({ selection: { anchor: p }, effects: EditorView.scrollIntoView(p, { y: 'center' }) });
    },
    setOption(k, v) { if (optionHandler) optionHandler(k, v); },
    replaceSelection(text) {
      const sel = view.state.selection.main;
      view.dispatch({ changes: { from: sel.from, to: sel.to, insert: text }, selection: { anchor: sel.from + text.length } });
    },
    execCommand(cmd) {
      if (cmd === 'undo') {
        if (undo) undo(view);
        view.focus();
        return;
      }
      if (cmd === 'redo') {
        if (redo) redo(view);
        view.focus();
        return;
      }
      if (cmd === 'selectAll') {
        if (selectAll) selectAll(view);
        else view.dispatch({ selection: { anchor: 0, head: doc().length } });
        view.focus();
        return;
      }
      if (cmd === 'cut' || cmd === 'copy') {
        const sel = view.state.selection.main;
        const text = view.state.sliceDoc(sel.from, sel.to);
        if (!text) return;
        if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
        if (cmd === 'cut') view.dispatch({ changes: { from: sel.from, to: sel.to, insert: '' } });
      }
    },
  };
}

export function createEditor({
  textarea,
  prefs,
  onTaskToggle,
  onImageClick,
  onOpenFile,
  onOpenLink,
  onChange,
  onCursor,
  onScroll,
  onImage,
  onPasteImage,
  onBackgroundTabEdit,
  onContextMenu,
  postProcess: customPostProcess = null,
}) {
  const CM6 = getCM6();
  const { State, View, Language, Commands, LangMarkdown, Search, Autocomplete } = CM6;
  const { EditorState, StateField, StateEffect, Compartment, Transaction, Prec } = State;
  const { EditorView, Decoration, WidgetType, keymap, lineNumbers, highlightActiveLine, drawSelection } = View;
  const { defaultKeymap, history, historyKeymap, indentWithTab } = Commands;
  const { markdown, markdownLanguage, deleteMarkupBackward } = LangMarkdown;
  const undo = CM6.undo || (Commands && Commands.undo);
  const redo = CM6.redo || (Commands && Commands.redo);
  const selectAll = CM6.selectAll || (Commands && Commands.selectAll);

  const host = textarea.parentNode;
  const initial = textarea.value || '';

  // ---- 查找高亮 Decoration StateField（全量命中 + 当前命中，绝不抢焦点） ----
  const setFindHighlightsEffect = StateEffect.define();
  const findMatchMark = Decoration.mark({ class: 'cm-find-match' });
  const findActiveMatchMark = Decoration.mark({ class: 'cm-find-match-active' });

  const findHighlightField = StateField.define({
    create() { return Decoration.none; },
    update(decos, tr) {
      for (const ef of tr.effects) {
        if (ef.is(setFindHighlightsEffect)) {
          const { hits = [], index = -1 } = ef.value || {};
          if (!hits.length) return Decoration.none;
          const docLen = tr.state.doc.length;
          const ranges = [];
          for (let i = 0; i < hits.length; i++) {
            const h = hits[i];
            const from = Math.max(0, Math.min(docLen, h.from));
            const to = Math.max(from, Math.min(docLen, h.to));
            if (to > from) {
              ranges.push((i === index ? findActiveMatchMark : findMatchMark).range(from, to));
            }
          }
          return Decoration.set(ranges, true);
        }
      }
      if (tr.docChanged) return decos.map(tr.changes);
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  // ---- 表格编辑态增强：等宽排版、表头/分隔行/斑马纹/竖线柔化 + 光标入表内联工具条 ----
  const tablePipeMark = Decoration.mark({ class: 'cm-md-table-pipe' });
  const tableLineDecos = new Map();
  function getTableLineDeco(cls) {
    let d = tableLineDecos.get(cls);
    if (!d) {
      d = Decoration.line({ attributes: { class: cls } });
      tableLineDecos.set(cls, d);
    }
    return d;
  }

  function mutateActiveTable(v, kind) {
    if (!v) return false;
    const doc = v.state.doc;
    const sel = v.state.selection.main;
    const curLineObj = doc.lineAt(sel.head);
    const lines = doc.toString().split('\n');
    const lineIdx0 = curLineObj.number - 1;
    const bounds = findTableBounds(lines, lineIdx0);
    if (!bounds) return false;

    const slice = lines.slice(bounds.start, bounds.end + 1);
    const fromPos = doc.line(bounds.start + 1).from;
    const toPos = doc.line(bounds.end + 1).to;
    const relLine = lineIdx0 - bounds.start;
    const curCh = sel.head - curLineObj.from;
    const oldParsed = parseTableRow(lines[lineIdx0]);
    let col = 0;
    for (let i = 0; i < oldParsed.cells.length; i++) {
      if (curCh <= oldParsed.cells[i].rawEnd) {
        col = i;
        break;
      }
      col = i;
    }

    if (kind === 'format') {
      const formatted = formatMarkdownTable(slice);
      const targetSel = locateFormattedCell(formatted, fromPos, relLine, col, { collapseToStart: true });
      v.dispatch({
        changes: { from: fromPos, to: toPos, insert: formatted },
        selection: targetSel,
        scrollIntoView: true,
      });
      v.focus();
      return true;
    }

    if (kind === 'addRow') {
      const insertRel = relLine <= 1 ? 2 : relLine + 1;
      const nextLines = slice.slice();
      nextLines.splice(insertRel, 0, makeEmptyTableRow(bounds.indent, bounds.colCount));
      const formatted = formatMarkdownTable(nextLines);
      const targetSel = locateFormattedCell(formatted, fromPos, insertRel, 0, { collapseToStart: true });
      v.dispatch({
        changes: { from: fromPos, to: toPos, insert: formatted },
        selection: targetSel,
        scrollIntoView: true,
      });
      v.focus();
      return true;
    }

    if (kind === 'addCol') {
      const isZh = (prefs && prefs.language) !== 'en';
      const label = `${isZh ? '列' : 'Col'} ${bounds.colCount + 1}`;
      const res = addTableColumn(slice, col, label);
      const targetSel = locateFormattedCell(res.text, fromPos, 0, res.colIndex);
      v.dispatch({
        changes: { from: fromPos, to: toPos, insert: res.text },
        selection: targetSel,
        scrollIntoView: true,
      });
      v.focus();
      return true;
    }

    if (kind === 'delRow') {
      if (relLine < 2) return false;
      const res = deleteTableRow(slice, relLine);
      const targetSel = locateFormattedCell(res.text, fromPos, res.targetRelRow, Math.min(col, bounds.colCount - 1), {
        collapseToStart: true,
      });
      v.dispatch({
        changes: { from: fromPos, to: toPos, insert: res.text },
        selection: targetSel,
        scrollIntoView: true,
      });
      v.focus();
      return true;
    }
    return false;
  }

  class TableToolbarWidget extends WidgetType {
    constructor(canDeleteRow, langKey) {
      super();
      this.canDeleteRow = Boolean(canDeleteRow);
      this.langKey = langKey || '';
    }
    eq(other) {
      return other.canDeleteRow === this.canDeleteRow && other.langKey === this.langKey;
    }
    toDOM(v) {
      const bar = document.createElement('div');
      bar.className = 'cm-table-bar';
      const mkBtn = (label, kind, disabled = false) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cm-table-btn';
        b.textContent = label;
        b.disabled = disabled;
        b.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!disabled) mutateActiveTable(v, kind);
        });
        return b;
      };
      bar.append(
        mkBtn(trOr('table.align', '对齐列'), 'format'),
        mkBtn(trOr('table.addRow', '+ 行'), 'addRow'),
        mkBtn(trOr('table.addCol', '+ 列'), 'addCol'),
        mkBtn(trOr('table.delRow', '删行'), 'delRow', !this.canDeleteRow)
      );
      const hint = document.createElement('span');
      hint.className = 'cm-table-hint';
      hint.textContent = trOr('table.hint', 'Tab 切格 · Enter 换行');
      bar.appendChild(hint);
      return bar;
    }
    ignoreEvent() {
      return true;
    }
  }

  function buildTableDecorations(state) {
    const doc = state.doc;
    if (doc.lines < 2) return Decoration.none;
    const lines = doc.toString().split('\n');
    const blocks = findAllTableBlocks(lines);
    if (!blocks.length) return Decoration.none;

    const headLine0 = doc.lineAt(state.selection.main.head).number - 1;
    const langKey = (prefs && prefs.language) || 'zh';
    const ranges = [];

    for (const blk of blocks) {
      const isActive = headLine0 >= blk.start && headLine0 <= blk.end;
      if (isActive) {
        const firstLinePos = doc.line(blk.start + 1).from;
        const canDel = headLine0 >= blk.start + 2;
        ranges.push(
          Decoration.widget({
            widget: new TableToolbarWidget(canDel, langKey),
            block: true,
            side: -1,
          }).range(firstLinePos)
        );
      }

      for (let ln0 = blk.start; ln0 <= blk.end; ln0++) {
        const lineObj = doc.line(ln0 + 1);
        const rel = ln0 - blk.start;
        let cls = 'cm-md-table-line';
        if (rel === 0) cls += ' cm-md-table-first cm-md-table-head';
        if (rel === 1) cls += ' cm-md-table-sep';
        if (rel >= 2 && rel % 2 === 1) cls += ' cm-md-table-even';
        if (ln0 === blk.end) cls += ' cm-md-table-last';
        if (isActive) cls += ' cm-md-table-active';
        ranges.push(getTableLineDeco(cls).range(lineObj.from));

        const pipes = findPipeOffsets(lineObj.text);
        for (const p of pipes) {
          ranges.push(tablePipeMark.range(lineObj.from + p, lineObj.from + p + 1));
        }
      }
    }
    return Decoration.set(ranges, true);
  }

  const tableVisualField = StateField.define({
    create(state) {
      return buildTableDecorations(state);
    },
    update(decos, tr) {
      if (tr.docChanged || tr.selection) {
        return buildTableDecorations(tr.state);
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  // ---- 共享后处理：优先复用 preview.js 的 postProcessMarkdown / window.__LAME_POST_PROCESS__ ----
  function previewPostProcess(node, opts = {}) {
    const shared =
      (typeof customPostProcess === 'function' && customPostProcess) ||
      (typeof window !== 'undefined' && typeof window.__LAME_POST_PROCESS__ === 'function' && window.__LAME_POST_PROCESS__);
    if (shared) {
      try {
        return shared(node, {
          isDark: document.documentElement.dataset.mode === 'dark',
          onImageClick,
          onMermaidClick: onImageClick,
          addLangBadge: true,
          addCopyButton: true,
          addMermaidToolbar: true,
          ...opts,
        });
      } catch (_) {}
    }
    // 兜底：若 preview.js 尚未注册全局后处理器，至少完成 KaTeX + hljs
    const katex = typeof window !== 'undefined' ? window.katex : null;
    if (katex) {
      node.querySelectorAll('span.math-display').forEach((span) => {
        const raw = (span.textContent || '').trim();
        const latex = raw.replace(/^\$\$|\$\$$/g, '').replace(/^\\\[|\\\]$/g, '').trim();
        if (!latex) return;
        try { katex.render(latex, span, { displayMode: true, throwOnError: false, strict: 'ignore' }); }
        catch (_) { span.textContent = latex; }
      });
    }
    if (typeof window !== 'undefined' && window.renderMathInElement) {
      try {
        window.renderMathInElement(node, {
          delimiters: [
            { left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false },
            { left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false },
          ],
          throwOnError: false,
          strict: 'ignore',
          ignoredClasses: ['katex-ignore', 'mermaid-container', 'code-lang', 'code-copy'],
        });
      } catch (_) {}
    }
    if (typeof window !== 'undefined' && window.hljs) {
      node.querySelectorAll('pre > code').forEach((code) => {
        if (code.classList.contains('language-mermaid')) return;
        try { window.hljs.highlightElement(code); } catch (_) {}
      });
    }
    return undefined;
  }

  // ---- Compartments 与全局偏好状态（跨每标签 EditorState 自动同步） ----
  const previewCompartment = new Compartment();
  const lineNumCompartment = new Compartment();
  const wrapCompartment = new Compartment();
  const bracketCompartment = new Compartment();
  const foldCompartment = new Compartment();
  const typewriterCompartment = new Compartment();

  const previewEditor = createPreviewEditor({ State, View });
  let wwOn = false;
  let lineNumbersOn = !!prefs.lineNumbers;
  let lineWrapOn = prefs.lineWrap !== false;
  let autoPairsOn = prefs.autoPairs !== false;
  let typewriterOn = !!prefs.typewriterMode;
  let softBreaksOn = !!prefs.softBreaks;
  let configVersion = 1;

  let resolveImageFn = null;
  let currentDocPath = '';
  let onFindUpdateFn = null;

  // 每标签独立 EditorState 池：tabId -> { state, scrollTop, scrollLeft, configVersion }
  const tabStates = new Map();
  let activeTabId = null;
  let suppressChange = false;
  let typewriterRaf = 0;

  const imageCallback = onPasteImage || onImage;
  const markdownHighlightExt = buildMarkdownHighlightExtension(CM6);

  const typewriterTheme = EditorView.theme({
    '&.cm-typewriter .cm-content': {
      paddingTop: '38vh',
      paddingBottom: '48vh',
    },
  });

  function currentFoldExt() {
    if (!Language) return [];
    const exts = [];
    if (typeof Language.codeFolding === 'function') exts.push(Language.codeFolding());
    // 源码/分屏模式下显示折叠槽；WYSIWYG 预览模式隐藏折叠槽保持纸面纯净
    if (!wwOn && typeof Language.foldGutter === 'function') {
      exts.push(Language.foldGutter({ openText: '▾', closedText: '▸' }));
    }
    return exts;
  }

  function currentTypewriterExt() {
    if (!typewriterOn) return [];
    const exts = [typewriterTheme];
    if (View && typeof View.scrollPastEnd === 'function') exts.push(View.scrollPastEnd());
    return exts;
  }

  function currentPreviewExt() {
    if (!wwOn) return [];
    return previewEditor.createExtension({
      renderer: typeof window !== 'undefined' ? window.UnifiedRenderer : null,
      hooks: {
        postProcess: previewPostProcess,
        getSoftBreaks: () => softBreaksOn,
        getThemeKey: () => `${document.documentElement.dataset.mode || ''}:${document.documentElement.dataset.scheme || ''}:${currentDocPath}`,
        onTaskToggle: (line, checked) => {
          if (onTaskToggle) onTaskToggle(line, checked);
          else toggleTaskLine(line, checked);
        },
        resolveImage: (src) => (resolveImageFn ? resolveImageFn(src) : src),
        onImageClick,
        onOpenLink: defaultOpenLink,
      },
    });
  }

  // 选区包裹定界符 (* _ ` ~ [ ( $)：置于 closeBrackets 之前以统一接管非空选区包裹
  const wrapDelimiterInputHandler = EditorView.inputHandler.of((v, from, to, text) => {
    if (v.composing || from === to || text.length !== 1) return false;
    if (!Object.prototype.hasOwnProperty.call(WRAP_DELIMITER_PAIRS, text)) return false;
    const open = text;
    const close = WRAP_DELIMITER_PAIRS[text];
    const ranges = v.state.selection.ranges;
    if (ranges.length > 1 && ranges.every((r) => !r.empty)) {
      const trSpec = v.state.changeByRange((r) => {
        const inner = v.state.sliceDoc(r.from, r.to);
        return {
          changes: { from: r.from, to: r.to, insert: open + inner + close },
          range: State.EditorSelection.range(r.from + open.length, r.from + open.length + inner.length),
        };
      });
      v.dispatch(trSpec, { userEvent: 'input.wrap' });
      return true;
    }
    const edit = computeWrapDelimiterEdit(v.state.doc.toString(), from, to, text);
    if (!edit) return false;
    v.dispatch({
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      selection: { anchor: edit.anchor, head: edit.head },
      userEvent: 'input.wrap',
    });
    return true;
  });

  function scheduleTypewriterCenter(v) {
    if (!typewriterOn || !v || !v.hasFocus) return;
    if (typewriterRaf) cancelAnimationFrame(typewriterRaf);
    typewriterRaf = requestAnimationFrame(() => {
      typewriterRaf = 0;
      if (!typewriterOn || !v.hasFocus) return;
      try {
        const head = v.state.selection.main.head;
        const block = v.lineBlockAt(head);
        const scroller = v.scrollDOM;
        if (!block || !scroller || scroller.clientHeight <= 0) return;
        const target = Math.max(0, block.top + block.height / 2 - scroller.clientHeight / 2);
        if (Math.abs(scroller.scrollTop - target) > 2) {
          scroller.scrollTop = target;
        }
      } catch (_) {}
    });
  }

  function buildStateExtensions() {
    const mdExt = markdownLanguage
      ? markdown({ base: markdownLanguage, addKeymap: false })
      : markdown({ addKeymap: false });

    const exts = [
      lineNumCompartment.of(lineNumbersOn ? lineNumbers() : []),
      foldCompartment.of(currentFoldExt()),
      highlightActiveLine(),
      drawSelection(),
      history(),
      mdExt,
      markdownHighlightExt,
      findHighlightField,
      tableVisualField,
      Prec ? Prec.high(wrapDelimiterInputHandler) : wrapDelimiterInputHandler,
      keymap.of([
        ...((Autocomplete && Autocomplete.closeBracketsKeymap) || []),
        { key: 'Enter', run: tableEnterCM },
        { key: 'Enter', run: continueListCM },
        { key: 'Tab', run: (v) => tableTabCM(v, 1) || indentCM(v, true) },
        { key: 'Shift-Tab', run: (v) => tableTabCM(v, -1) || indentCM(v, false) },
        ...(deleteMarkupBackward ? [{ key: 'Backspace', run: deleteMarkupBackward }] : []),
        ...((Language && Language.foldKeymap) || []),
        ...defaultKeymap,
        ...historyKeymap,
        indentWithTab,
      ]),
      wrapCompartment.of(lineWrapOn ? EditorView.lineWrapping : []),
      bracketCompartment.of(autoPairsOn && Autocomplete ? Autocomplete.closeBrackets() : []),
      typewriterCompartment.of(currentTypewriterExt()),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !suppressChange) {
          if (find.query && !find._suppressDocSync) {
            find._recomputeOnDocChange(u.state);
          }
          if (onChange) onChange(u.state.doc.toString());
        }
        if ((u.docChanged || u.selectionSet) && onCursor) {
          const sel = u.state.selection.main;
          const line = u.state.doc.lineAt(sel.head);
          onCursor({ line: line.number, ch: sel.head - line.from + 1, selected: sel.to - sel.from });
        }
        if (typewriterOn && (u.docChanged || u.selectionSet) && u.view.hasFocus) {
          scheduleTypewriterCenter(u.view);
        }
      }),
      previewCompartment.of(currentPreviewExt()),
    ];

    if (Language && typeof Language.bracketMatching === 'function') {
      exts.push(Language.bracketMatching());
    }
    if (View && typeof View.dropCursor === 'function') {
      exts.push(View.dropCursor());
    }
    if (Search && typeof Search.highlightSelectionMatches === 'function') {
      exts.push(Search.highlightSelectionMatches());
    }
    return exts;
  }

  function createTabState(docText, cursor = null) {
    const text = docText == null ? '' : String(docText);
    let selection;
    if (cursor && typeof cursor.line === 'number') {
      const tmp = EditorState.create({ doc: text });
      const ln = Math.max(1, Math.min(tmp.doc.lines, Math.floor(cursor.line) + 1));
      const lineObj = tmp.doc.line(ln);
      const ch = Math.max(0, Math.min(lineObj.length, Math.floor(cursor.ch || 0)));
      selection = { anchor: lineObj.from + ch };
    }
    return EditorState.create({
      doc: text,
      selection,
      extensions: buildStateExtensions(),
    });
  }

  function syncActiveCompartments({ redecorate = false } = {}) {
    const effects = [
      wrapCompartment.reconfigure(lineWrapOn ? EditorView.lineWrapping : []),
      lineNumCompartment.reconfigure(lineNumbersOn ? lineNumbers() : []),
      bracketCompartment.reconfigure(autoPairsOn && Autocomplete ? Autocomplete.closeBrackets() : []),
      foldCompartment.reconfigure(currentFoldExt()),
      typewriterCompartment.reconfigure(currentTypewriterExt()),
      previewCompartment.reconfigure(currentPreviewExt()),
    ];
    if (redecorate && wwOn) {
      effects.push(previewEditor.redecorateEffect.of(null));
    }
    view.dispatch({ effects });
  }

  const view = new EditorView({
    state: createTabState(initial),
    parent: host,
  });
  textarea.style.display = 'none';
  view.dom.classList.toggle('cm-typewriter', typewriterOn);

  const optionHandler = (k, v) => {
    if (k === 'autoCloseBrackets') setAutoPairs(v);
    else if (k === 'lineWrapping') setWrap(v);
    else if (k === 'lineNumbers') setLineNumbers(v);
  };
  const cm = makeCmShim(view, optionHandler, { EditorView, undo, redo, selectAll });

  // ---- 右键：交给宿主菜单（CM6 默认无菜单） ----
  if (onContextMenu) {
    view.contentDOM.addEventListener('contextmenu', (e) => {
      const sel = view.state.selection.main;
      e.preventDefault();
      onContextMenu({ x: e.clientX, y: e.clientY, hasSelection: !sel.empty, editor: cm, actions });
    });
  }

  // ---- 粘贴/拖入图片：保存前快照目标 tabId 与选区，切换标签也不串写 ----
  async function handleImageFile(file) {
    if (!file || !imageCallback) return;
    const targetTabId = activeTabId;
    const selSnap = view.state.selection.main;
    const snapFrom = selSnap.from;
    const snapTo = selSnap.to;
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const ext = guessImageExt(file);
      const inserted = await imageCallback({ bytes, ext, file, tabId: targetTabId });
      if (typeof inserted !== 'string' || !inserted) return;

      if (activeTabId === targetTabId) {
        const docLen = view.state.doc.length;
        const from = Math.max(0, Math.min(docLen, snapFrom));
        const to = Math.max(from, Math.min(docLen, snapTo));
        view.dispatch({
          changes: { from, to, insert: inserted },
          selection: { anchor: from + inserted.length },
          scrollIntoView: true,
        });
        view.focus();
      } else if (targetTabId && tabStates.has(targetTabId)) {
        const entry = tabStates.get(targetTabId);
        const docLen = entry.state.doc.length;
        const from = Math.max(0, Math.min(docLen, snapFrom));
        const to = Math.max(from, Math.min(docLen, snapTo));
        const tr = entry.state.update({
          changes: { from, to, insert: inserted },
          selection: { anchor: from + inserted.length },
        });
        entry.state = tr.state;
        if (typeof onBackgroundTabEdit === 'function') {
          onBackgroundTabEdit(targetTabId, tr.state.doc.toString());
        }
      }
    } catch (err) {
      console.warn('[editor] image paste/drop failed:', err);
    }
  }

  if (imageCallback) {
    view.contentDOM.addEventListener('paste', (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      if (dt.items) {
        for (const item of dt.items) {
          if (item.type && item.type.indexOf('image') === 0) {
            const file = item.getAsFile();
            if (file) {
              e.preventDefault();
              handleImageFile(file);
              return;
            }
          }
        }
      }
      if (dt.files && dt.files.length) {
        const imgFile = Array.from(dt.files).find((f) => f.type && f.type.indexOf('image') === 0);
        if (imgFile) {
          e.preventDefault();
          handleImageFile(imgFile);
        }
      }
    });
    view.contentDOM.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      const imgFiles = Array.from(files).filter((f) => f.type && f.type.indexOf('image') === 0);
      if (!imgFiles.length) return;
      e.preventDefault();
      e.stopPropagation();
      (async () => {
        for (const f of imgFiles) await handleImageFile(f);
      })();
    });
  }

  // ---- 滚动同步：通知宿主 ----
  if (onScroll) view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });

  // ---- 查找替换（实时跟踪文档变更 + 多行 m + 正则 $1/$& + 防循环 + 保留命中位置） ----
  const find = {
    marks: [],
    hits: [],
    index: -1,
    query: '',
    caseSensitive: false,
    useRegex: false,
    invalidRegex: false,
    regexError: '',
    _docRef: null,
    _suppressDocSync: false,
    _syncHighlights() {
      view.dispatch({ effects: setFindHighlightsEffect.of({ hits: this.hits, index: this.index }) });
    },
    _scanDoc(doc, { nearPos = null, exactSel = null } = {}) {
      this.hits = [];
      this.index = -1;
      this.invalidRegex = false;
      this.regexError = '';
      this._docRef = doc;
      if (!this.query) return 0;

      const text = doc.toString();
      // 开启 m 多行标志，使 ^ / $ 在每一行均生效
      const flags = this.caseSensitive ? 'gm' : 'gim';
      let re;
      try {
        const pattern = this.useRegex
          ? this.query
          : this.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        re = new RegExp(pattern, flags);
      } catch (err) {
        this.invalidRegex = true;
        this.regexError = err && err.message ? err.message : String(err);
        throw err;
      }

      let m;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length > 0) {
          const hit = { from: m.index, to: m.index + m[0].length };
          if (this.useRegex) {
            hit.match = Array.from(m);
            hit.match.index = m.index;
            hit.match.groups = m.groups;
          }
          this.hits.push(hit);
          if (this.hits.length >= MAX_FIND_HITS) break;
        } else {
          re.lastIndex++;
        }
      }

      if (!this.hits.length) {
        this.index = -1;
        return 0;
      }

      if (exactSel && exactSel.to > exactSel.from) {
        const exactIdx = this.hits.findIndex((h) => h.from === exactSel.from && h.to === exactSel.to);
        if (exactIdx >= 0) {
          this.index = exactIdx;
          return this.hits.length;
        }
      }
      if (typeof nearPos === 'number' && nearPos >= 0) {
        const nextIdx = this.hits.findIndex((h) => h.from >= nearPos);
        this.index = nextIdx >= 0 ? nextIdx : 0;
      } else {
        this.index = 0;
      }
      return this.hits.length;
    },
    _ensureFresh() {
      if (this._docRef === view.state.doc) return;
      if (!this.query) {
        this.hits = [];
        this.index = -1;
        this._docRef = view.state.doc;
        return;
      }
      const sel = view.state.selection.main;
      try {
        this._scanDoc(view.state.doc, { nearPos: sel.from, exactSel: sel });
      } catch (_) {
        this.hits = [];
        this.index = -1;
      }
    },
    _recomputeOnDocChange(edState) {
      if (!this.query) return;
      const sel = edState.selection.main;
      try {
        this._scanDoc(edState.doc, { nearPos: sel.from, exactSel: sel });
      } catch (_) {
        this.hits = [];
        this.index = -1;
      }
      queueMicrotask(() => {
        if (this.query) this._syncHighlights();
        if (typeof onFindUpdateFn === 'function') {
          onFindUpdateFn({
            count: this.hits.length,
            index: this.index,
            invalidRegex: this.invalidRegex,
            regexError: this.regexError,
          });
        }
      });
    },
    clear() {
      this.hits = [];
      this.index = -1;
      this.query = '';
      this.marks = [];
      this.invalidRegex = false;
      this.regexError = '';
      this._docRef = view.state.doc;
      this._syncHighlights();
    },
    search(q, opts = {}) {
      this.query = q == null ? '' : String(q);
      if (opts && opts.caseSensitive !== undefined) this.caseSensitive = !!opts.caseSensitive;
      if (opts && opts.useRegex !== undefined) this.useRegex = !!opts.useRegex;
      if (!this.query) {
        this.hits = [];
        this.index = -1;
        this.invalidRegex = false;
        this.regexError = '';
        this._docRef = view.state.doc;
        this._syncHighlights();
        return 0;
      }
      const sel = view.state.selection.main;
      const nearPos = opts && typeof opts.nearPos === 'number'
        ? opts.nearPos
        : (opts && opts.preserveSelection ? sel.from : null);
      const exactSel = opts && opts.preserveSelection ? sel : null;
      try {
        this._scanDoc(view.state.doc, { nearPos, exactSel });
      } catch (err) {
        this._syncHighlights();
        throw err;
      }
      this._syncHighlights();
      return this.hits.length;
    },
    setQuery(q, opts = {}) {
      return this.search(q, opts);
    },
    find(q, opts = {}) {
      const n = this.search(q, opts);
      if (n > 0) this.focusHit(Math.max(0, this.index), { focusEditor: false });
      return n;
    },
    focusHit(i, { focusEditor = false } = {}) {
      this._ensureFresh();
      if (!this.hits.length) return;
      const len = this.hits.length;
      this.index = ((i % len) + len) % len;
      const h = this.hits[this.index];
      view.dispatch({
        selection: { anchor: h.from, head: h.to },
        effects: [
          setFindHighlightsEffect.of({ hits: this.hits, index: this.index }),
          EditorView.scrollIntoView(h.from, { y: 'center' }),
        ],
      });
      if (focusEditor) view.focus();
    },
    next(dir = 1, opts) {
      this._ensureFresh();
      if (!this.hits.length) return -1;
      this.focusHit(this.index + dir, opts);
      return this.index;
    },
    replaceCurrent(replacement) {
      this._ensureFresh();
      if (this.index < 0 || !this.hits[this.index]) return false;
      const h = this.hits[this.index];
      const rawRep = replacement == null ? '' : String(replacement);
      const fullText = view.state.doc.toString();
      const inserted = this.useRegex && h.match
        ? expandRegexReplacement(rawRep, h.match, fullText)
        : rawRep;
      const afterPos = h.from + inserted.length;

      this._suppressDocSync = true;
      try {
        view.dispatch({
          changes: { from: h.from, to: h.to, insert: inserted },
          selection: { anchor: afterPos },
        });
        // 立刻重扫文档并跳到 afterPos 之后的下一个命中，彻底避免 foo -> foobar 无限循环或跳回第 1 个
        this._scanDoc(view.state.doc, { nearPos: afterPos });
        if (this.hits.length > 0) {
          this.focusHit(this.index, { focusEditor: false });
        } else {
          this._syncHighlights();
        }
      } finally {
        this._suppressDocSync = false;
      }
      return true;
    },
    replaceAll(replacement) {
      this._ensureFresh();
      if (!this.hits.length) return 0;
      const rawRep = replacement == null ? '' : String(replacement);
      const fullText = view.state.doc.toString();
      const changes = this.hits.map((h) => ({
        from: h.from,
        to: h.to,
        insert: this.useRegex && h.match ? expandRegexReplacement(rawRep, h.match, fullText) : rawRep,
      }));
      const n = this.hits.length;
      this._suppressDocSync = true;
      try {
        this.hits = [];
        this.index = -1;
        view.dispatch({
          changes,
          effects: setFindHighlightsEffect.of({ hits: [], index: -1 }),
        });
        this._docRef = view.state.doc;
      } finally {
        this._suppressDocSync = false;
      }
      return n;
    },
  };

  // ---- 智能格式切换：已包裹则干净剥离，未包裹则套上 ----
  const isAmbiguousSingleStarOuter = (doc, from, to) => {
    const before2 = from >= 2 ? doc.sliceString(from - 2, from) : '';
    const after2 = to + 2 <= doc.length ? doc.sliceString(to, to + 2) : '';
    const before3 = from >= 3 ? doc.sliceString(from - 3, from) : '';
    const after3 = to + 3 <= doc.length ? doc.sliceString(to, to + 3) : '';
    return before2 === '**' && after2 === '**' && !(before3 === '***' && after3 === '***');
  };

  const wrapSelection = (before, after, placeholder = '') => {
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    const selected = view.state.sliceDoc(sel.from, sel.to);
    const bLen = before.length;
    const aLen = after.length;

    const outerFrom = sel.from - bLen;
    const outerTo = sel.to + aLen;
    if (
      outerFrom >= 0 &&
      outerTo <= doc.length &&
      view.state.sliceDoc(outerFrom, sel.from) === before &&
      view.state.sliceDoc(sel.to, outerTo) === after &&
      !(before === '*' && after === '*' && isAmbiguousSingleStarOuter(doc, sel.from, sel.to))
    ) {
      view.dispatch({
        changes: { from: outerFrom, to: outerTo, insert: selected },
        selection: { anchor: outerFrom, head: outerFrom + selected.length },
      });
      view.focus();
      return;
    }

    if (
      selected.length >= bLen + aLen &&
      selected.startsWith(before) &&
      selected.endsWith(after) &&
      !(before === '*' && after === '*' && selected.startsWith('**') && selected.endsWith('**') && !selected.startsWith('***'))
    ) {
      const inner = selected.slice(bLen, selected.length - aLen);
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inner },
        selection: { anchor: sel.from, head: sel.from + inner.length },
      });
      view.focus();
      return;
    }

    const body = selected || placeholder;
    const insert = before + body + after;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: { anchor: sel.from + bLen, head: sel.from + bLen + body.length },
    });
    view.focus();
  };

  const selectedLineRange = () => {
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    const fromLine = doc.lineAt(sel.from).number;
    let toLine = doc.lineAt(sel.to).number;
    if (!sel.empty && toLine > fromLine && sel.to === doc.line(toLine).from) {
      toLine -= 1;
    }
    return { fromLine, toLine };
  };

  const prefixLine = (prefix, { forceStrip = false } = {}) => {
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    const { fromLine, toLine } = selectedLineRange();
    const lines = [];
    for (let ln = fromLine; ln <= toLine; ln++) lines.push(doc.line(ln));

    const isHeading = /^#{1,6} $/.test(prefix) || forceStrip;
    const isOrdered = !forceStrip && /^\d+[.)] $/.test(prefix);
    const isTask = !forceStrip && /^- \[[ xX]\] $/.test(prefix);
    const isUnordered = !forceStrip && prefix === '- ';
    const isQuote = !forceStrip && prefix === '> ';

    const changes = [];
    let firstDelta = 0;
    let totalDelta = 0;

    if (isHeading) {
      const allExact = forceStrip || lines.every((l) => l.text.startsWith(prefix));
      lines.forEach((l, idx) => {
        const m = l.text.match(/^(#{1,6}\s+)/);
        const oldLen = m ? m[1].length : 0;
        const insert = allExact ? '' : prefix;
        if (oldLen === 0 && insert === '') return;
        changes.push({ from: l.from, to: l.from + oldLen, insert });
        const delta = insert.length - oldLen;
        if (idx === 0) firstDelta = delta;
        totalDelta += delta;
      });
    } else if (isOrdered) {
      const allOrdered = lines.every((l) => /^\s*\d+[.)]\s+/.test(l.text));
      lines.forEach((l, idx) => {
        const indentMatch = l.text.match(/^(\s*)/);
        const indentLen = indentMatch ? indentMatch[1].length : 0;
        const rest = l.text.slice(indentLen);
        const markerMatch = rest.match(/^(?:\d+[.)]\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+)/);
        const oldLen = markerMatch ? markerMatch[0].length : 0;
        const insert = allOrdered ? '' : `${idx + 1}. `;
        changes.push({ from: l.from + indentLen, to: l.from + indentLen + oldLen, insert });
        const delta = insert.length - oldLen;
        if (idx === 0) firstDelta = delta;
        totalDelta += delta;
      });
    } else if (isTask) {
      const allTask = lines.every((l) => /^\s*[-*+]\s+\[[ xX]\]\s+/.test(l.text));
      lines.forEach((l, idx) => {
        const indentMatch = l.text.match(/^(\s*)/);
        const indentLen = indentMatch ? indentMatch[1].length : 0;
        const rest = l.text.slice(indentLen);
        const markerMatch = rest.match(/^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/);
        const oldLen = markerMatch ? markerMatch[0].length : 0;
        const insert = allTask ? '' : prefix;
        changes.push({ from: l.from + indentLen, to: l.from + indentLen + oldLen, insert });
        const delta = insert.length - oldLen;
        if (idx === 0) firstDelta = delta;
        totalDelta += delta;
      });
    } else if (isUnordered) {
      const allUl = lines.every((l) => /^\s*[-*+]\s+(?!\[[ xX]\])/.test(l.text));
      lines.forEach((l, idx) => {
        const indentMatch = l.text.match(/^(\s*)/);
        const indentLen = indentMatch ? indentMatch[1].length : 0;
        const rest = l.text.slice(indentLen);
        const markerMatch = rest.match(/^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/);
        const oldLen = markerMatch ? markerMatch[0].length : 0;
        const insert = allUl ? '' : '- ';
        changes.push({ from: l.from + indentLen, to: l.from + indentLen + oldLen, insert });
        const delta = insert.length - oldLen;
        if (idx === 0) firstDelta = delta;
        totalDelta += delta;
      });
    } else if (isQuote) {
      const allQuote = lines.every((l) => /^\s*>\s?/.test(l.text));
      lines.forEach((l, idx) => {
        const m = l.text.match(/^(\s*)(>\s?)/);
        if (allQuote && m) {
          changes.push({ from: l.from + m[1].length, to: l.from + m[1].length + m[2].length, insert: '' });
          const delta = -m[2].length;
          if (idx === 0) firstDelta = delta;
          totalDelta += delta;
        } else if (!allQuote) {
          changes.push({ from: l.from, to: l.from, insert: '> ' });
          if (idx === 0) firstDelta = 2;
          totalDelta += 2;
        }
      });
    } else {
      const allHas = lines.every((l) => l.text.startsWith(prefix));
      lines.forEach((l, idx) => {
        if (allHas) {
          changes.push({ from: l.from, to: l.from + prefix.length, insert: '' });
          if (idx === 0) firstDelta = -prefix.length;
          totalDelta -= prefix.length;
        } else {
          changes.push({ from: l.from, to: l.from, insert: prefix });
          if (idx === 0) firstDelta = prefix.length;
          totalDelta += prefix.length;
        }
      });
    }

    if (!changes.length) {
      view.focus();
      return;
    }
    const firstFrom = lines[0].from;
    const newAnchor = Math.max(firstFrom, sel.from + firstDelta);
    const newHead = sel.empty ? newAnchor : Math.max(newAnchor, sel.to + totalDelta);
    view.dispatch({
      changes,
      selection: { anchor: newAnchor, head: newHead },
    });
    view.focus();
  };

  const actions = {
    bold() { wrapSelection('**', '**', trOr('edit.phBold', 'bold text')); },
    italic() { wrapSelection('*', '*', trOr('edit.phItalic', 'italic text')); },
    code() { wrapSelection('`', '`', trOr('edit.phCode', 'code')); },
    strike() { wrapSelection('~~', '~~', trOr('edit.phStrike', 'strikethrough')); },
    link() {
      const sel = view.state.selection.main;
      const selected = view.state.sliceDoc(sel.from, sel.to);
      const existing = selected.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (existing) {
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: existing[1] },
          selection: { anchor: sel.from, head: sel.from + existing[1].length },
        });
        view.focus();
        return;
      }
      const linkPh = trOr('edit.phLink', 'link text');
      if (/^https?:\/\/\S+$/i.test(selected.trim())) {
        const url = selected.trim();
        const insert = `[${linkPh}](${url})`;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert },
          selection: { anchor: sel.from + 1, head: sel.from + 1 + linkPh.length },
        });
        view.focus();
        return;
      }
      const label = selected || linkPh;
      const insert = `[${label}](url)`;
      const urlStart = sel.from + label.length + 3;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: selected
          ? { anchor: urlStart, head: urlStart + 3 }
          : { anchor: sel.from + 1, head: sel.from + 1 + label.length },
      });
      view.focus();
    },
    codeBlock() {
      const sel = view.state.selection.main;
      const selected = view.state.sliceDoc(sel.from, sel.to);
      const fenced = selected.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
      if (fenced) {
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: fenced[1] },
          selection: { anchor: sel.from, head: sel.from + fenced[1].length },
        });
        view.focus();
        return;
      }
      const line = view.state.doc.lineAt(sel.from);
      const needLeadNl = sel.from > line.from ? '\n' : '';
      const body = selected || '';
      const prefix = `${needLeadNl}\`\`\`\n`;
      const suffix = '\n```';
      const insert = prefix + body + suffix;
      const start = sel.from + prefix.length;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: start, head: start + body.length },
        scrollIntoView: true,
      });
      view.focus();
    },
    h1() { prefixLine('# '); },
    h2() { prefixLine('## '); },
    h3() { prefixLine('### '); },
    heading() {
      // 修复混合标题多行选区：以首行等级为准循环 H1 → H2 → H3 → 剥离全部标题前缀
      const { fromLine } = selectedLineRange();
      const firstText = view.state.doc.line(fromLine).text;
      if (/^#{3,6}\s+/.test(firstText)) prefixLine('', { forceStrip: true });
      else if (/^##\s+/.test(firstText)) prefixLine('### ');
      else if (/^#\s+/.test(firstText)) prefixLine('## ');
      else prefixLine('# ');
    },
    ul() { prefixLine('- '); },
    ol() { prefixLine('1. '); },
    task() { prefixLine('- [ ] '); },
    quote() { prefixLine('> '); },
    hr() {
      const doc = view.state.doc;
      const sel = view.state.selection.main;
      const line = doc.lineAt(sel.to);
      const isLineEmpty = !line.text.trim();
      const insert = isLineEmpty ? '---\n' : '\n\n---\n\n';
      const pos = isLineEmpty ? line.from : line.to;
      view.dispatch({
        changes: { from: pos, to: isLineEmpty ? line.to : pos, insert },
        selection: { anchor: pos + insert.length },
        scrollIntoView: true,
      });
      view.focus();
    },
    insertTable(cols = 3, rows = 2) {
      const doc = view.state.doc;
      const sel = view.state.selection.main;
      const line = doc.lineAt(sel.to);
      const isLineEmpty = !line.text.trim();
      const c = Math.max(1, Math.min(12, cols));
      const r = Math.max(1, Math.min(20, rows));
      const isZh = (prefs && prefs.language) !== 'en';
      const colPrefix = isZh ? '列' : 'Col';
      const headers = Array.from({ length: c }, (_, i) => `${colPrefix} ${i + 1}`);
      const sep = Array(c).fill('---');
      const bodyRow = `| ${Array(c).fill('     ').join(' | ')} |`;
      const tableText = [
        `| ${headers.join(' | ')} |`,
        `| ${sep.join(' | ')} |`,
        ...Array(r).fill(bodyRow),
      ].join('\n');

      const lead = isLineEmpty ? '' : '\n\n';
      const trail = '\n';
      const pos = isLineEmpty ? line.from : line.to;
      const insert = lead + tableText + trail;
      const firstCellStart = pos + lead.length + 2;
      const firstCellEnd = firstCellStart + headers[0].length;
      view.dispatch({
        changes: { from: pos, to: isLineEmpty ? line.to : pos, insert },
        selection: { anchor: firstCellStart, head: firstCellEnd },
        scrollIntoView: true,
      });
      view.focus();
      return true;
    },
    formatTable() {
      const doc = view.state.doc;
      const sel = view.state.selection.main;
      const curLineObj = doc.lineAt(sel.head);
      const lines = doc.toString().split('\n');
      const bounds = findTableBounds(lines, curLineObj.number - 1);
      if (!bounds) return false;

      const slice = lines.slice(bounds.start, bounds.end + 1);
      const formatted = formatMarkdownTable(slice);
      const fromPos = doc.line(bounds.start + 1).from;
      const toPos = doc.line(bounds.end + 1).to;
      const relLine = curLineObj.number - 1 - bounds.start;
      const curCh = sel.head - curLineObj.from;
      const oldParsed = parseTableRow(lines[curLineObj.number - 1]);
      let col = 0;
      for (let i = 0; i < oldParsed.cells.length; i++) {
        if (curCh <= oldParsed.cells[i].rawEnd) {
          col = i;
          break;
        }
        col = i;
      }

      view.dispatch({
        changes: { from: fromPos, to: toPos, insert: formatted },
      });
      const newLineNum = Math.min(view.state.doc.lines, bounds.start + 1 + relLine);
      const newLineObj = view.state.doc.line(newLineNum);
      const newParsed = parseTableRow(newLineObj.text);
      const targetCell = newParsed.cells[Math.min(col, Math.max(0, newParsed.cells.length - 1))];
      const caret = targetCell ? newLineObj.from + targetCell.contentStart : newLineObj.from;
      view.dispatch({ selection: { anchor: Math.min(newLineObj.to, caret) } });
      view.focus();
      return true;
    },
  };

  // ---- 定点单行任务勾选，不清空 Undo 历史也不跳滚动 ----
  function toggleTaskLine(line1Based, checked) {
    const d = view.state.doc;
    const ln = Number(line1Based);
    if (!Number.isFinite(ln) || ln < 1 || ln > d.lines) return false;
    const lineObj = d.line(ln);
    const match = lineObj.text.match(/^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX]?)(\])/);
    if (!match) return false;
    const isChecked = typeof checked === 'boolean' ? checked : match[2].toLowerCase() !== 'x';
    const markStart = lineObj.from + match[1].length;
    const markEnd = markStart + match[2].length;
    const nextChar = isChecked ? 'x' : ' ';
    if (match[2] === nextChar) return false;
    view.dispatch({
      changes: { from: markStart, to: markEnd, insert: nextChar },
    });
    return true;
  }

  function insertAtCursor(text) {
    const content = text == null ? '' : String(text);
    if (!content) return false;
    const sel = view.state.selection.main;
    const pos = sel.to;
    view.dispatch({
      changes: { from: pos, to: pos, insert: content },
      selection: { anchor: pos + content.length },
      scrollIntoView: true,
    });
    view.focus();
    return true;
  }

  function replaceSelectionOrInsert(text) {
    const content = text == null ? '' : String(text);
    if (!content) return false;
    const sel = view.state.selection.main;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: content },
      selection: { anchor: sel.from + content.length },
      scrollIntoView: true,
    });
    view.focus();
    return true;
  }

  function getSelectionCoords() {
    const sel = view.state.selection.main;
    if (sel.empty) return null;
    const scrollerRect = view.scrollDOM.getBoundingClientRect();
    if (scrollerRect.width <= 0 || scrollerRect.height <= 0) return null;

    const a = view.coordsAtPos(sel.from);
    const b = view.coordsAtPos(sel.to);
    if (!a && !b) return null;

    let left;
    let right;
    let top;
    let bottom;
    if (a && b) {
      const sameLine = Math.abs(a.top - b.top) < 10;
      top = Math.min(a.top, b.top);
      bottom = Math.max(a.bottom, b.bottom);
      if (sameLine) {
        left = Math.min(a.left, b.left);
        right = Math.max(a.right, b.right);
      } else {
        left = Math.max(scrollerRect.left + 12, a.left);
        right = Math.min(scrollerRect.right - 12, Math.max(a.right + 80, b.right));
      }
    } else {
      const r = a || b;
      left = r.left;
      right = r.right;
      top = r.top;
      bottom = r.bottom;
    }

    if (bottom < scrollerRect.top || top > scrollerRect.bottom) return null;
    top = Math.max(scrollerRect.top, top);
    bottom = Math.min(scrollerRect.bottom, bottom);
    return { left, top, right, bottom };
  }

  function defaultOpenLink(href) {
    if (!href) return;
    if (typeof onOpenLink === 'function') {
      onOpenLink(href);
      return;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      ipc.openPath(href).catch(() => {});
      return;
    }
    if (/\.(md|markdown|mdown|mkd)(#.*)?$/i.test(href) && onOpenFile) {
      const [filePart, anchor = ''] = href.split('#');
      const target = resolveDocLink(currentDocPath, filePart);
      onOpenFile(target, { line: 0, anchor });
    }
  }

  function setWrap(on) {
    lineWrapOn = !!on;
    configVersion++;
    view.dispatch({ effects: wrapCompartment.reconfigure(lineWrapOn ? EditorView.lineWrapping : []) });
  }

  function setLineNumbers(on) {
    lineNumbersOn = !!on;
    configVersion++;
    view.dispatch({ effects: lineNumCompartment.reconfigure(lineNumbersOn ? lineNumbers() : []) });
  }

  function setAutoPairs(on) {
    autoPairsOn = !!on;
    configVersion++;
    view.dispatch({
      effects: bracketCompartment.reconfigure(autoPairsOn && Autocomplete ? Autocomplete.closeBrackets() : []),
    });
  }

  function setTypewriterMode(on) {
    const next = !!on;
    if (typewriterOn === next) return;
    typewriterOn = next;
    configVersion++;
    view.dom.classList.toggle('cm-typewriter', typewriterOn);
    view.dispatch({ effects: typewriterCompartment.reconfigure(currentTypewriterExt()) });
    if (typewriterOn) scheduleTypewriterCenter(view);
  }

  function setSoftBreaks(on) {
    const next = !!on;
    if (softBreaksOn === next) return;
    softBreaksOn = next;
    configVersion++;
    if (wwOn) view.dispatch({ effects: previewEditor.redecorateEffect.of(null) });
  }

  function setWysiwyg(on) {
    const next = !!on;
    if (wwOn === next) return;
    wwOn = next;
    configVersion++;
    view.dispatch({
      effects: [
        previewCompartment.reconfigure(currentPreviewExt()),
        foldCompartment.reconfigure(currentFoldExt()),
      ],
    });
    view.dom.classList.toggle('cm-pv-on', wwOn);
  }

  function saveActiveTabSnapshot() {
    if (!activeTabId) return;
    tabStates.set(activeTabId, {
      state: view.state,
      scrollTop: view.scrollDOM.scrollTop,
      scrollLeft: view.scrollDOM.scrollLeft,
      configVersion,
    });
  }

  /**
   * 切换到指定标签的独立 CM6 EditorState（含独立 Undo 栈、选区、滚动位置）。
   * 绝不触发虚假 onChange / 自动保存，也不强抢焦点。
   */
  function switchTab(tabId, docText, cursor = null) {
    if (activeTabId && activeTabId !== tabId) {
      saveActiveTabSnapshot();
    }
    activeTabId = tabId;
    const cached = tabStates.get(tabId);
    let targetScrollTop = 0;
    let targetScrollLeft = 0;

    suppressChange = true;
    try {
      if (cached && cached.state.doc.toString() === String(docText ?? '')) {
        view.setState(cached.state);
        if (cached.configVersion !== configVersion) {
          syncActiveCompartments({ redecorate: true });
          cached.state = view.state;
          cached.configVersion = configVersion;
        }
        targetScrollTop = cached.scrollTop || 0;
        targetScrollLeft = cached.scrollLeft || 0;
      } else {
        const fresh = createTabState(docText, cursor);
        view.setState(fresh);
        tabStates.set(tabId, { state: fresh, scrollTop: 0, scrollLeft: 0, configVersion });
      }
      find._docRef = view.state.doc;
    } finally {
      suppressChange = false;
    }

    view.scrollDOM.scrollTo(targetScrollLeft, targetScrollTop);
    requestAnimationFrame(() => {
      if (activeTabId === tabId) {
        view.scrollDOM.scrollTo(targetScrollLeft, targetScrollTop);
      }
    });

    if (onCursor) {
      const sel = view.state.selection.main;
      const line = view.state.doc.lineAt(sel.head);
      onCursor({ line: line.number, ch: sel.head - line.from + 1, selected: sel.to - sel.from });
    }
  }

  /** 外部重载文档内容：不污染撤销栈、不触发虚假 onChange、不抢焦点，并保持光标与滚动。 */
  function reloadTab(tabId, content) {
    const text = content == null ? '' : String(content);
    if (tabId !== activeTabId) {
      tabStates.delete(tabId);
      return;
    }
    const prevSel = view.state.selection.main;
    const prevTop = view.scrollDOM.scrollTop;
    const prevLeft = view.scrollDOM.scrollLeft;
    const prevLine = view.state.doc.lineAt(prevSel.head);
    const cursor = { line: prevLine.number - 1, ch: prevSel.head - prevLine.from };

    suppressChange = true;
    try {
      const fresh = createTabState(text, cursor);
      view.setState(fresh);
      tabStates.set(tabId, { state: fresh, scrollTop: prevTop, scrollLeft: prevLeft, configVersion });
      find._docRef = view.state.doc;
    } finally {
      suppressChange = false;
    }
    view.scrollDOM.scrollTo(prevLeft, prevTop);
    requestAnimationFrame(() => {
      if (activeTabId === tabId) view.scrollDOM.scrollTo(prevLeft, prevTop);
    });
  }

  function closeTab(tabId) {
    tabStates.delete(tabId);
    if (activeTabId === tabId) activeTabId = null;
  }

  function clearActive() {
    activeTabId = null;
    suppressChange = true;
    try {
      view.setState(createTabState('', { line: 0, ch: 0 }));
      find._docRef = view.state.doc;
    } finally {
      suppressChange = false;
    }
    view.scrollDOM.scrollTo(0, 0);
  }

  /** 定位到 1-based (line, col) 并高亮选区长度 matchLen（工作区搜索跳转专用）。 */
  function selectMatchAt(line1Based, col1Based = 1, matchLen = 0, { center = true } = {}) {
    const d = view.state.doc;
    const ln = Math.max(1, Math.min(d.lines, Math.floor(Number(line1Based) || 1)));
    const lineObj = d.line(ln);
    const colOffset = Math.max(0, Math.min(lineObj.length, Math.floor(Number(col1Based) || 1) - 1));
    const from = lineObj.from + colOffset;
    const to = Math.min(lineObj.to, from + Math.max(0, Math.floor(Number(matchLen) || 0)));
    view.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: center ? 'center' : 'start' }),
    });
  }

  return {
    cm,
    actions,
    find,
    toggleTaskLine,
    insertAtCursor,
    replaceSelectionOrInsert,
    getSelectionCoords,
    getValue: () => view.state.doc.toString(),
    switchTab,
    reloadTab,
    closeTab,
    clearActive,
    selectMatchAt,
    setDocument(text, cursor, { resetHistory = false, focus = false } = {}) {
      if (resetHistory) {
        suppressChange = true;
        try {
          const fresh = createTabState(text, cursor);
          view.setState(fresh);
          if (activeTabId) {
            tabStates.set(activeTabId, { state: fresh, scrollTop: 0, scrollLeft: 0, configVersion });
          }
          find._docRef = view.state.doc;
        } finally {
          suppressChange = false;
        }
        if (focus) view.focus();
        return;
      }
      const annotations = Transaction && Transaction.addToHistory ? [Transaction.addToHistory.of(false)] : undefined;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations });
      if (cursor) cm.setCursor(cursor, { focus });
    },
    focus: () => view.focus(),
    refresh: () => view.requestMeasure(),
    setWrap,
    setLineNumbers,
    setAutoPairs,
    setTypewriterMode,
    setSoftBreaks,
    setOnFindUpdate(fn) { onFindUpdateFn = typeof fn === 'function' ? fn : null; },
    setEditorFont(font, size) {
      const dom = view.dom;
      if (font) dom.style.fontFamily = `"${font}", var(--font-mono)`;
      else dom.style.removeProperty('font-family');
      if (size) dom.style.fontSize = `${size}px`;
      view.requestMeasure();
    },
    cursorLine: () => view.state.doc.lineAt(view.state.selection.main.head).number,
    scrollToLine(line, { center = true } = {}) {
      const ln = Math.max(1, Math.min(view.state.doc.lines, Math.floor(Number(line) || 1)));
      const pos = view.state.doc.line(ln).from;
      view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: center ? 'center' : 'start' }) });
    },
    getScrollInfo: cm.getScrollInfo,
    lineAtHeight(y) {
      const clampedY = Math.max(0, Number(y) || 0);
      try {
        const block = view.lineBlockAtHeight(clampedY);
        if (block) return view.state.doc.lineAt(block.from).number;
      } catch (_) {}
      const box = view.contentDOM.getBoundingClientRect();
      const pos = view.posAtCoords({ x: box.left + 8, y: box.top + clampedY });
      if (pos == null) return 1;
      return view.state.doc.lineAt(pos).number;
    },
    heightAtLine(line) {
      const d = view.state.doc;
      const req = Number(line) || 1;
      if (req > d.lines) {
        const lastRect = view.lineBlockAt(d.line(d.lines).to);
        return lastRect ? lastRect.bottom : 0;
      }
      const ln = Math.max(1, Math.min(d.lines, Math.floor(req)));
      const pos = d.line(ln).from;
      const rect = view.lineBlockAt(pos);
      return rect ? rect.top : 0;
    },
    setModeForPath(p) { currentDocPath = p || ''; },
    setSpellcheck(on) { view.contentDOM.spellcheck = !!on; },
    setLivePreview() {},
    isLivePreview: () => wwOn,
    setResolveImage(fn) {
      resolveImageFn = typeof fn === 'function' ? fn : null;
      if (wwOn) view.dispatch({ effects: previewEditor.redecorateEffect.of(null) });
    },
    redecorate() {
      if (wwOn) view.dispatch({ effects: previewEditor.redecorateEffect.of(null) });
    },
    setWysiwyg,
    isWysiwyg: () => wwOn,
    isTypewriterMode: () => typewriterOn,
    postProcess: previewPostProcess,
  };
}
