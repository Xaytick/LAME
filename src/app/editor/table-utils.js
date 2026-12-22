// 轻量 Markdown 表格助手（纯函数，零浏览器/DOM 与外部依赖）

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

// Only paired, equal-length backtick runs protect pipes. An unfinished
// code span during typing must not consume the rest of the table row.
export function tableCodeRanges(text) {
  if (!text.includes('`')) return [];
  const runs = Array.from(text.matchAll(/`+/g));
  const next = new Map(), pairs = new Map();
  for (let i = runs.length - 1; i >= 0; i--) {
    const len = runs[i][0].length;
    if (next.has(len)) pairs.set(i, next.get(len));
    next.set(len, i);
  }
  const ranges = [];
  for (let i = 0; i < runs.length; i++) {
    if (!pairs.has(i)) continue;
    const start = runs[i].index;
    let slash = start;
    while (slash && text[slash - 1] === '\\') slash--;
    if ((start - slash) % 2) continue;
    i = pairs.get(i);
    ranges.push([start, runs[i].index + runs[i][0].length]);
  }
  return ranges;
}

function findUnescapedPipes(text) {
  const ranges = tableCodeRanges(text);
  const pipes = [];
  for (let i = 0, r = 0; i < text.length; i++) {
    if (r < ranges.length && i === ranges[r][0]) i = ranges[r++][1] - 1;
    else if (text[i] === '\\') i++;
    else if (text[i] === '|') pipes.push(i);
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
  return findUnescapedPipes(String(lineText || ''));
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

/** 根据格式化后的表格文本与目标相对行/列，计算绝对选区范围。 */
export function locateFormattedCell(formatted, fromPos, relLine, targetCol, { collapseToStart = false } = {}) {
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
