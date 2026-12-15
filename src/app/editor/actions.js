// Markdown 编辑格式动作：行内样式切换、行前缀切换、链接/代码块/分割线/表格插入与对齐
import { findTableBounds, formatMarkdownTable, parseTableRow } from './table-utils.js';

export function createEditorActions({ view, prefs, trOr }) {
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

  return {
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
}
