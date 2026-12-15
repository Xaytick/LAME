// CM6 键盘命令与输入处理器：列表续写、表格 Tab/Enter 导航、智能缩进、选区包裹定界符
import { WRAP_DELIMITER_PAIRS, computeWrapDelimiterEdit } from './path-wrap-utils.js';
import {
  computeTableCellNav,
  computeTableEnter,
  findTableBounds,
  formatMarkdownTable,
  locateFormattedCell,
  parseTableRow,
} from './table-utils.js';

/** CM6 命令：列表 Enter 续写（当前行标记续写 / 空项退出 / 有序递增）。 */
export function continueListCM(view) {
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

/** CM6 命令：表格内 Tab / Shift-Tab 切换单元格并在末格自动追加新行，同时自动对齐整张表格。 */
export function tableTabCM(view, dir) {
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
export function tableEnterCM(view) {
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
export function indentCM(view, more) {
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

/** 选区包裹定界符 (* _ ` ~ [ ( $)：置于 closeBrackets 之前以统一接管非空选区包裹。 */
export function createWrapDelimiterInputHandler({ EditorView, State }) {
  return EditorView.inputHandler.of((v, from, to, text) => {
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
}
