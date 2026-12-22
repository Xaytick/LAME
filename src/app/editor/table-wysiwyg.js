import {
  formatMarkdownTable, isTableLine, isTableSeparatorLine, parseTableAlignments, parseTableRow, tableCodeRanges,
} from './table-utils.js';
import { safeHref, scanInlineTokens } from './preview-inline.js';

export function isStandardGfmTableLines(lines, html = '') {
  return lines.length >= 2 && isTableLine(lines[0]) && isTableSeparatorLine(lines[1]) &&
    lines.slice(2).every(isTableLine) && !/\b(?:rowspan|colspan)\s*=/i.test(html);
}

function outsideCode(text, transform) {
  let result = '', cursor = 0;
  for (const [start, end] of tableCodeRanges(text)) {
    result += transform(text.slice(cursor, start)) + text.slice(start, end);
    cursor = end;
  }
  return result + transform(text.slice(cursor));
}

export function unescapeTableCell(rawCell) {
  return outsideCode(rawCell, part => part.replace(/(\\+)([|`])/g, (_, slashes, char) =>
    '\\'.repeat(Math.floor(slashes.length / 2)) + char).replace(/<br\s*\/?>/gi, '\n'));
}

export function escapeTableCell(plainText) {
  // Escape unpaired ticks while typing so they cannot pair with the next
  // cell's code span and swallow a column delimiter during formatting.
  return outsideCode(plainText.replace(/\r/g, ''), part =>
    part.replace(/(\\*)([|`])/g, (_, slashes, char) => slashes + slashes + '\\' + char)).replace(/\n/g, '<br>');
}

export function parseGfmTableModel(lines) {
  if (!isStandardGfmTableLines(lines)) throw new TypeError('Expected GFM table lines');
  const [header, separator, ...body] = lines.map(parseTableRow);
  const specs = parseTableAlignments(lines[1]);
  const colCount = Math.max(header.cells.length, separator.cells.length, ...body.map(row => row.cells.length));
  const columns = fn => Array.from({ length: colCount }, (_, c) => fn(c));
  const values = row => columns(c => row.cells[c] ? unescapeTableCell(row.cells[c].trimmed) : '');
  return {
    indent: header.indent, colCount,
    alignments: columns(c => specs[c]?.align ?? 'left'),
    explicitLeft: columns(c => specs[c]?.explicitLeft ?? false),
    headers: values(header), rows: body.map(values),
  };
}

export function serializeGfmTableModel(model) {
  const line = cells => model.indent + '| ' + cells.join(' | ') + ' |';
  const separator = model.alignments.map((align, i) => {
    if (align === 'center') return ':---:';
    if (align === 'right') return '---:';
    return model.explicitLeft[i] ? ':---' : '---';
  });
  return formatMarkdownTable([
    line(model.headers.map(escapeTableCell)), line(separator),
    ...model.rows.map(row => line(row.map(escapeTableCell))),
  ]);
}

function checkCell(model, row, col) {
  if (!Number.isInteger(row) || row < 0 || row > model.rows.length ||
      !Number.isInteger(col) || col < 0 || col >= model.colCount) throw new RangeError('Invalid table cell');
}

function spliceCopy(items, index, count, ...values) {
  const copy = items.slice();
  copy.splice(index, count, ...values);
  return copy;
}

export function updateTableModelCell(model, row, col, text) {
  checkCell(model, row, col);
  if (row === 0) return { ...model, headers: spliceCopy(model.headers, col, 1, text) };
  const updated = spliceCopy(model.rows[row - 1], col, 1, text);
  return { ...model, rows: spliceCopy(model.rows, row - 1, 1, updated) };
}

export function insertTableModelRow(model, afterRowIdx) {
  checkCell(model, afterRowIdx, 0);
  const rows = spliceCopy(model.rows, afterRowIdx, 0, Array(model.colCount).fill(''));
  return { model: { ...model, rows }, focus: { row: afterRowIdx + 1, col: 0 } };
}

export function deleteTableModelRow(model, row) {
  checkCell(model, row, 0);
  if (row === 0) throw new RangeError('Cannot remove the header row');
  const rows = model.rows.length === 1 ? [Array(model.colCount).fill('')] : spliceCopy(model.rows, row - 1, 1);
  return { ...model, rows };
}

export function insertTableModelCol(model, afterColIdx, headerLabel = '') {
  checkCell(model, 0, afterColIdx);
  const col = afterColIdx + 1;
  const add = (items, value) => spliceCopy(items, col, 0, value);
  return {
    model: {
      ...model, colCount: model.colCount + 1,
      headers: add(model.headers, headerLabel), rows: model.rows.map(row => add(row, '')),
      alignments: add(model.alignments, 'left'), explicitLeft: add(model.explicitLeft, false),
    },
    focus: { row: 0, col },
  };
}

export function deleteTableModelCol(model, col) {
  checkCell(model, 0, col);
  if (model.colCount === 1) return model;
  const remove = items => spliceCopy(items, col, 1);
  return {
    ...model, colCount: model.colCount - 1,
    headers: remove(model.headers), rows: model.rows.map(remove),
    alignments: remove(model.alignments), explicitLeft: remove(model.explicitLeft),
  };
}

export function setTableModelColAlign(model, col, align) {
  checkCell(model, 0, col);
  if (!['left', 'center', 'right'].includes(align)) throw new TypeError('Invalid table alignment');
  return { ...model,
    alignments: spliceCopy(model.alignments, col, 1, align),
    explicitLeft: spliceCopy(model.explicitLeft, col, 1, align === 'left'),
  };
}

export function computeInteractiveTableNav(model, row, col, key, shiftKey = false) {
  checkCell(model, row, col);
  const last = model.rows.length, width = model.colCount;
  const focus = (row, col) => ({ action: 'focus', focus: { row, col } });
  const append = () => ({ action: 'appendRow', ...insertTableModelRow(model, last) });
  if (key === 'Tab') {
    if (shiftKey) {
      if (col) return focus(row, col - 1);
      return row ? focus(row - 1, width - 1) : { action: 'exitBefore' };
    }
    if (col + 1 < width) return focus(row, col + 1);
    return row < last ? focus(row + 1, 0) : append();
  }
  if (key === 'Enter') {
    if (shiftKey) return { action: 'newline' };
    if (row < last) return focus(row + 1, col);
    if (row && model.rows[row - 1].every(cell => !cell.trim())) {
      return { action: 'exitAfter', model: { ...model, rows: model.rows.slice(0, -1) } };
    }
    return append();
  }
  if (key === 'ArrowUp') return row ? focus(row - 1, col) : { action: 'exitBefore' };
  if (key === 'ArrowDown') return row < last ? focus(row + 1, col) : { action: 'exitAfter' };
  return null;
}

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = text => text.replace(/[&<>"']/g, c => entities[c]);

export function renderTableCellHtml(cellText, { renderMath } = {}) {
  const tags = { strong: 'strong', em: 'em', del: 'del', code: 'code' };
  const text = s => escapeHtml(s).replace(/\n/g, '<br>');
  const tokens = scanInlineTokens(cellText).sort((a, b) => a.start - b.start || b.end - a.end);
  let index = 0;
  function render(from, to) {
    let result = '';
    while (index < tokens.length && tokens[index].start < to) {
      const t = tokens[index++];
      if (t.start < from || t.end > to) continue;
      result += text(cellText.slice(from, t.start));
      const source = cellText.slice(t.start, t.end);
      if (t.type === 'link') {
        const label = render(t.textStart, t.textEnd);
        result += safeHref(t.href) ? '<a href="' + escapeHtml(t.href) + '">' + label + '</a>' : label;
      } else if (t.type === 'math') {
        // Only the application's trusted KaTeX renderer supplies HTML.
        result += renderMath ? renderMath(t.latex) : text(source);
      } else if (t.type === 'image') {
        result += text(source);
      } else {
        const inner = render(t.start + t.delimLen, t.end - t.delimLen);
        const tag = tags[t.type];
        result += t.type === 'strong-em' ? '<strong><em>' + inner + '</em></strong>'
          : '<' + tag + '>' + inner + '</' + tag + '>';
      }
      from = t.end;
    }
    return result + text(cellText.slice(from, to));
  }
  return render(0, cellText.length);
}
