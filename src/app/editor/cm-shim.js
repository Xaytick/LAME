// CM5 兼容 shim 与基于 CM6 EditorView 的视图操作助手

/** 把 CM6 EditorView 包装成调用方期待的 cm 对象。 */
export function makeCmShim(view, optionHandler, { EditorView, undo, redo, selectAll }) {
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

/** 构造直接操作 EditorView 的无状态视图助手集（任务勾选、光标插入、选区坐标、行高定位）。 */
export function createViewHelpers(view, EditorView) {
  // 定点单行任务勾选，不清空 Undo 历史也不跳滚动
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

  function scrollToLine(line, { center = true } = {}) {
    const ln = Math.max(1, Math.min(view.state.doc.lines, Math.floor(Number(line) || 1)));
    const pos = view.state.doc.line(ln).from;
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: center ? 'center' : 'start' }) });
  }

  function lineAtHeight(y) {
    const clampedY = Math.max(0, Number(y) || 0);
    try {
      const block = view.lineBlockAtHeight(clampedY);
      if (block) return view.state.doc.lineAt(block.from).number;
    } catch (_) {}
    const box = view.contentDOM.getBoundingClientRect();
    const pos = view.posAtCoords({ x: box.left + 8, y: box.top + clampedY });
    if (pos == null) return 1;
    return view.state.doc.lineAt(pos).number;
  }

  function heightAtLine(line) {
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
  }

  return {
    toggleTaskLine,
    insertAtCursor,
    replaceSelectionOrInsert,
    getSelectionCoords,
    selectMatchAt,
    scrollToLine,
    lineAtHeight,
    heightAtLine,
  };
}
