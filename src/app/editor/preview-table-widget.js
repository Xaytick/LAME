import { t } from '../i18n.js';
import {
  computeInteractiveTableNav, deleteTableModelCol, deleteTableModelRow, insertTableModelCol,
  insertTableModelRow, parseGfmTableModel, renderTableCellHtml, serializeGfmTableModel,
  setTableModelColAlign, updateTableModelCell,
} from './table-wysiwyg.js';

const controllers = new WeakMap();
const alignKeys = { alignLeft: 'left', alignCenter: 'center', alignRight: 'right' };
const formats = { b: '**', i: '*', e: '`' };

function cellValue(model, row, col) {
  return (row === 0 ? model.headers : model.rows[row - 1])[col];
}

function cellHtml(text) {
  const renderMath = window.katex && (latex => window.katex.renderToString(latex, {
    throwOnError: false, strict: 'ignore', trust: false,
  }));
  return renderTableCellHtml(text, { renderMath });
}

function readText(cell) {
  return cell.textContent.replace(/\r/g, '');
}

function writeText(cell, text) {
  cell.textContent = text;
  // A trailing line break needs a caret stop after it in contenteditable.
  if (text.endsWith('\n')) cell.append(document.createElement('br'));
}

function selectionOffsets(cell) {
  const selection = cell.ownerDocument.getSelection();
  if (!selection.rangeCount || !cell.contains(selection.anchorNode)) {
    const end = readText(cell).length;
    return [end, end];
  }
  const range = selection.getRangeAt(0);
  const before = range.cloneRange();
  before.selectNodeContents(cell);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  return [start, start + range.toString().length];
}

function selectText(cell, from, to = from) {
  const node = cell.firstChild || cell;
  const selection = cell.ownerDocument.getSelection();
  selection.setBaseAndExtent(node, from, node, to);
}

// Store live state on the reused wrapper, not on short-lived WidgetType
// instances. Event handlers always read the latest source range and model.
class TableController {
  constructor(view, widget) {
    this.view = view;
    this.wrap = document.createElement('div');
    this.wrap.className = 'markdown-body cm-pv-block cm-pv-table-wrap';
    this.active = { row: 0, col: 0 };
    this.buttons = {};
    this.toolbar = this.makeToolbar();
    this.table = document.createElement('table');
    this.table.className = 'cm-pv-table';
    const scroll = document.createElement('div');
    scroll.className = 'cm-pv-table-scroll';
    scroll.append(this.table);
    this.wrap.append(this.toolbar, scroll);
    this.patch(widget);
  }

  makeToolbar() {
    const bar = document.createElement('div');
    bar.className = 'cm-pv-table-toolbar';
    bar.setAttribute('role', 'toolbar');
    for (const key of ['addRow', 'addCol', 'delRow', 'delCol', ...Object.keys(alignKeys), 'rawSource']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cm-pv-table-btn';
      button.dataset.action = key;
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => this.action(key));
      this.buttons[key] = button;
      bar.append(button);
    }
    return bar;
  }

  refreshButtons() {
    const { row, col } = this.active;
    const readOnly = this.view.state.readOnly;
    for (const [key, button] of Object.entries(this.buttons)) {
      button.disabled = (readOnly && key !== 'rawSource') ||
        (key === 'delRow' && row === 0) || (key === 'delCol' && this.model.colCount === 1);
      if (key in alignKeys) {
        const selected = alignKeys[key] === this.model.alignments[col];
        button.classList.toggle('active', selected);
        button.setAttribute('aria-pressed', String(selected));
      }
    }
  }

  patch(widget) {
    if (!this.widget || this.langKey !== widget.langKey) {
      for (const [key, button] of Object.entries(this.buttons)) button.textContent = t('table.' + key);
      this.langKey = widget.langKey;
    }
    if (this.composing) {
      this.deferred = widget;
      return;
    }
    const prev = this.model;
    this.widget = widget;
    this.wrap.dataset.tableStart = String(widget.start);
    const model = this.model = widget.model;
    if (!prev || prev.rows.length !== model.rows.length || prev.colCount !== model.colCount) {
      const focused = this.table.contains(document.activeElement);
      this.active = this.clamp(this.pending || this.active);
      const head = document.createElement('thead'), body = document.createElement('tbody');
      this.cells = [model.headers, ...model.rows].map((values, row) => {
        const tr = (row ? body : head).insertRow();
        return values.map((text, col) => {
          const td = document.createElement(row ? 'td' : 'th');
          td.setAttribute('align', model.alignments[col]);
          const cell = this.makeCell(row, col, text);
          td.addEventListener('click', event => {
            if (event.target === td) cell.focus();
          });
          td.append(cell);
          tr.append(td);
          return cell;
        });
      });
      this.rebuilding = true;
      this.table.replaceChildren(head, body);
      this.rebuilding = false;
      if (focused && !this.pending) this.focus(this.active);
    } else {
      this.cells.forEach((cells, row) => cells.forEach((cell, col) => {
        if (prev.alignments[col] !== model.alignments[col]) cell.parentNode.setAttribute('align', model.alignments[col]);
        const value = cellValue(model, row, col);
        if (cellValue(prev, row, col) === value) return;
        if (cell !== document.activeElement) cell.innerHTML = cellHtml(value);
        else if (this.liveCell !== cell && readText(cell) !== value) {
          // Undo/redo or an external edit. Never reset a caret on our own echo.
          this.cancelTimer();
          this.dirty = false;
          writeText(cell, value);
          selectText(cell, value.length);
        }
      }));
    }
    this.refreshButtons();
  }

  makeCell(row, col, text) {
    const cell = document.createElement('div');
    cell.className = 'cm-pv-cell-editor';
    cell.contentEditable = String(!this.view.state.readOnly);
    cell.spellcheck = false;
    cell.dataset.row = row;
    cell.dataset.col = col;
    cell.innerHTML = cellHtml(text);
    cell.addEventListener('mousedown', event => {
      const link = event.target.closest('a[href]');
      if (link && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        this.widget.hooks.onOpenLink(link.getAttribute('href'));
      }
    });
    cell.addEventListener('click', event => {
      if (event.target.closest('a')) event.preventDefault();
    });
    cell.addEventListener('focus', () => {
      this.active = { row, col };
      writeText(cell, cellValue(this.model, row, col));
      selectText(cell, cell.textContent.length);
      this.refreshButtons();
    });
    cell.addEventListener('blur', () => {
      if (this.rebuilding || this.composing) return;
      this.flush();
      cell.innerHTML = cellHtml(cellValue(this.model, row, col));
    });
    cell.addEventListener('compositionstart', () => {
      this.cancelTimer();
      this.composing = cell;
    });
    cell.addEventListener('compositionend', () => {
      this.composing = null;
      if (this.deferred) {
        const widget = this.deferred;
        this.deferred = null;
        this.patch(widget);
      }
      this.schedule();
      if (document.activeElement !== cell) {
        this.flush();
        cell.innerHTML = cellHtml(cellValue(this.model, row, col));
      }
    });
    cell.addEventListener('input', () => this.schedule());
    cell.addEventListener('keydown', event => this.keydown(event, cell));
    cell.addEventListener('paste', event => {
      event.preventDefault();
      event.stopPropagation();
      if (!this.composing) this.replaceSelection(cell, event.clipboardData.getData('text/plain').replace(/\r/g, ''));
    });
    cell.addEventListener('drop', event => {
      event.preventDefault();
      event.stopPropagation();
    });
    return cell;
  }

  cancelTimer() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  schedule() {
    this.dirty = true;
    this.cancelTimer();
    if (!this.composing) this.timer = setTimeout(() => this.flush(), 120);
  }

  flush() {
    this.cancelTimer();
    if (this.composing || !this.dirty) return;
    this.dirty = false;
    const { row, col } = this.active;
    const value = readText(this.cells[row][col]);
    if (value === cellValue(this.model, row, col)) return;
    this.commit(updateTableModelCell(this.model, row, col, value), null, this.cells[row][col]);
  }

  commit(model, target, liveCell) {
    const { doc } = this.view.state;
    const from = doc.line(this.widget.start + 1).from, to = doc.line(this.widget.end).to;
    const insert = serializeGfmTableModel(model);
    if (doc.sliceString(from, to) !== this.widget.source) throw new Error('Table source changed before commit');
    if (insert !== this.widget.source) {
      this.pending = target;
      this.liveCell = liveCell;
      try {
        this.view.dispatch({ changes: { from, to, insert }, userEvent: 'input.table' });
      } finally {
        this.liveCell = null;
        this.pending = null;
      }
    }
    if (target) this.focus(target);
  }

  clamp({ row, col }) {
    return { row: Math.min(row, this.model.rows.length), col: Math.min(col, this.model.colCount - 1) };
  }

  focus(target) {
    const { row, col } = this.clamp(target);
    const cell = this.cells[row][col];
    cell.focus({ preventScroll: true });
    selectText(cell, 0, readText(cell).length);
    cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  action(key) {
    if (this.composing) return;
    this.flush();
    const { row, col } = this.active;
    const model = this.model;
    if (key === 'rawSource') return this.widget.hooks.toggleRawTable(this.view, this.widget.start);
    if (key in alignKeys) return this.commit(setTableModelColAlign(model, col, alignKeys[key]));
    if (key === 'delRow') return this.commit(deleteTableModelRow(model, row), { row, col });
    if (key === 'delCol') return this.commit(deleteTableModelCol(model, col), { row, col });
    const next = key === 'addRow' ? insertTableModelRow(model, row)
      : insertTableModelCol(model, col, t('table.column') + ' ' + (model.colCount + 1));
    this.commit(next.model, next.focus);
  }

  replaceSelection(cell, insert, marker = '') {
    const value = readText(cell);
    const [from, to] = selectionOffsets(cell);
    const text = marker ? value.slice(from, to) : insert;
    writeText(cell, value.slice(0, from) + marker + text + marker + value.slice(to));
    const end = from + marker.length + text.length;
    selectText(cell, marker ? from + marker.length : end, end);
    this.schedule();
  }

  exit(before) {
    const { doc } = this.view.state;
    const { start, end } = this.widget;
    const edge = before ? start === 0 : end === doc.lines;
    const pos = before ? 0 : doc.length;
    const anchor = edge ? (before ? 0 : pos + 1) : (before ? doc.line(start).to : doc.line(end + 1).from);
    this.view.dispatch({
      changes: edge ? { from: pos, insert: '\n' } : undefined,
      selection: { anchor }, scrollIntoView: true,
    });
    this.view.focus();
  }

  keydown(event, cell) {
    if (this.composing || event.isComposing) return;
    const mod = event.metaKey || event.ctrlKey, key = event.key.toLowerCase();
    if (mod && key === 'a') {
      event.preventDefault();
      event.stopPropagation();
      selectText(cell, 0, readText(cell).length);
      return;
    }
    if (mod && key === 's') this.flush();
    if (mod && (key === 'z' || key === 'y' || formats[key])) {
      event.preventDefault();
      event.stopPropagation();
      this.flush();
      if (formats[key]) return this.replaceSelection(cell, '', formats[key]);
      const redo = key === 'y' || event.shiftKey;
      const hooks = this.widget.hooks;
      (redo ? hooks.onRedo : hooks.onUndo)(this.view);
      return;
    }
    if (!['Tab', 'Enter', 'ArrowUp', 'ArrowDown', 'Escape'].includes(event.key)) return;
    if (event.key.startsWith('Arrow')) {
      if (mod || event.shiftKey || event.altKey) return;
      const [from, to] = selectionOffsets(cell), value = readText(cell);
      if (event.key === 'ArrowUp' ? value.slice(0, from).includes('\n') : value.slice(to).includes('\n')) return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.flush();
    if (key === 'escape') return this.exit(false);
    const { row, col } = this.active;
    const next = computeInteractiveTableNav(this.model, row, col, event.key, event.shiftKey);
    if (next.action === 'newline') return this.replaceSelection(cell, '\n');
    if (next.model) this.commit(next.model, next.focus);
    if (next.action === 'focus') this.focus(next.focus);
    if (next.action === 'exitBefore' || next.action === 'exitAfter') this.exit(next.action === 'exitBefore');
  }
}

export function focusTable(view, start, last) {
  const wrap = view.contentDOM.querySelector('.cm-pv-table-wrap[data-table-start="' + start + '"]');
  if (!wrap) return false;
  const controller = controllers.get(wrap);
  controller.focus({ row: last ? controller.model.rows.length : 0, col: 0 });
  return true;
}

export function flushActiveTable(view) {
  const wrap = view.dom.ownerDocument.activeElement?.closest('.cm-pv-table-wrap');
  if (wrap && view.contentDOM.contains(wrap)) controllers.get(wrap).flush();
}

export function createInteractiveTableWidget(WidgetType) {
  return class InteractiveTableWidget extends WidgetType {
    constructor(block, source, hooks, langKey) {
      super();
      this.start = block.start;
      this.end = block.end;
      this.langKey = langKey;
      this.source = source;
      this.model = parseGfmTableModel(source.split('\n'));
      this.hooks = hooks;
    }
    eq(other) {
      return other.langKey === this.langKey && other.start === this.start && other.source === this.source && other.hooks === this.hooks;
    }
    toDOM(view) {
      const controller = new TableController(view, this);
      controllers.set(controller.wrap, controller);
      return controller.wrap;
    }
    updateDOM(dom, view) {
      controllers.get(dom).patch(this);
      return true;
    }
    ignoreEvent() { return true; }
    destroy(dom) {
      controllers.get(dom).cancelTimer();
      controllers.delete(dom);
    }
  };
}
