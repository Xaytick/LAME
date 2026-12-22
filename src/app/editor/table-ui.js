// 表格编辑态视觉增强：等宽排版、表头/分隔行/斑马纹/竖线柔化 + 光标入表内联工具条
import {
  addTableColumn,
  deleteTableRow,
  findAllTableBlocks,
  findPipeOffsets,
  findTableBounds,
  formatMarkdownTable,
  locateFormattedCell,
  makeEmptyTableRow,
  parseTableRow,
} from './table-utils.js';

export function createTableUI({ StateField, EditorView, Decoration, WidgetType, prefs, trOr, previewEditor }) {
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
    constructor(canDeleteRow, langKey, rawStart) {
      super();
      this.canDeleteRow = Boolean(canDeleteRow);
      this.langKey = langKey || '';
      this.rawStart = rawStart;
    }
    eq(other) {
      return other.canDeleteRow === this.canDeleteRow && other.langKey === this.langKey && other.rawStart === this.rawStart;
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
          if (kind === 'visual') previewEditor.toggleRawTable(v, this.rawStart);
          else if (!disabled) mutateActiveTable(v, kind);
        });
        return b;
      };
      bar.append(
        mkBtn(trOr('table.align', '对齐列'), 'format'),
        mkBtn(trOr('table.addRow', '+ 行'), 'addRow'),
        mkBtn(trOr('table.addCol', '+ 列'), 'addCol'),
        mkBtn(trOr('table.delRow', '删行'), 'delRow', !this.canDeleteRow)
      );
      if (this.rawStart !== null) bar.append(mkBtn(trOr('table.visualView', '表格视图'), 'visual'));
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
      if (previewEditor.isTableInteractiveAt(state, blk.start)) continue;
      const isActive = headLine0 >= blk.start && headLine0 <= blk.end;
      if (isActive) {
        const firstLinePos = doc.line(blk.start + 1).from;
        const canDel = headLine0 >= blk.start + 2;
        ranges.push(
          Decoration.widget({
            widget: new TableToolbarWidget(canDel, langKey, previewEditor.isRawTableAt(state, blk.start) ? blk.start : null),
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
      if (tr.docChanged || tr.selection || tr.reconfigured || tr.effects.some(ef => ef.is(previewEditor.toggleRawTableEffect))) {
        return buildTableDecorations(tr.state);
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  return { tableVisualField, mutateActiveTable };
}
