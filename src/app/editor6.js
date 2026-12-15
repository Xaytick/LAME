// 编辑器层：CodeMirror 6 封装（薄入口 / 门面，核心子模块位于 ./editor/*.js）。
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

import { guessImageExt, resolveDocLink } from './editor/path-wrap-utils.js';
import { buildMarkdownHighlightExtension, createPreviewPostProcess } from './editor/highlight.js';
import {
  continueListCM,
  createWrapDelimiterInputHandler,
  indentCM,
  tableEnterCM,
  tableTabCM,
} from './editor/cm-commands.js';
import { createViewHelpers, makeCmShim } from './editor/cm-shim.js';
import { createTableUI } from './editor/table-ui.js';
import { createFindController } from './editor/find-controller.js';
import { createEditorActions } from './editor/actions.js';

// ---- 纯逻辑工具函数 re-export（保持与既有调用方和 Node 单测 100% 兼容） ----
export {
  WRAP_DELIMITER_PAIRS,
  computeWrapDelimiterEdit,
  expandRegexReplacement,
  isSameOrChildPath,
  normalizeFsPath,
} from './editor/path-wrap-utils.js';

export {
  addTableColumn,
  computeTableCellNav,
  computeTableEnter,
  deleteTableRow,
  displayWidth,
  findAllTableBlocks,
  findPipeOffsets,
  findTableBounds,
  formatMarkdownTable,
  isInsideCodeFence,
  isTableLine,
  isTableSeparatorLine,
  makeEmptyTableRow,
  parseTableAlignments,
  parseTableRow,
} from './editor/table-utils.js';

function trOr(key, fallback) {
  try {
    const val = tr(key);
    if (val && val !== key) return val;
  } catch (_) {}
  return fallback;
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

  // ---- 查找高亮 Decoration StateField 与查找替换控制器 ----
  let view = null;
  let onFindUpdateFn = null;
  const { findHighlightField, find } = createFindController({
    StateField,
    StateEffect,
    EditorView,
    Decoration,
    getView: () => view,
    getOnFindUpdate: () => onFindUpdateFn,
  });

  // ---- 表格编辑态增强：等宽排版、表头/分隔行/斑马纹/竖线柔化 + 光标入表内联工具条 ----
  const { tableVisualField } = createTableUI({
    StateField,
    EditorView,
    Decoration,
    WidgetType,
    prefs,
    trOr,
  });

  // ---- 共享后处理：优先复用 preview.js 的 postProcessMarkdown / window.__LAME_POST_PROCESS__ ----
  const previewPostProcess = createPreviewPostProcess({ customPostProcess, onImageClick });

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

  // 每标签独立 EditorState 池：tabId -> { state, scrollTop, scrollLeft, configVersion }
  const tabStates = new Map();
  let activeTabId = null;
  let suppressChange = false;
  let typewriterRaf = 0;

  const imageCallback = onPasteImage || onImage;
  const markdownHighlightExt = buildMarkdownHighlightExtension(CM6);
  const wrapDelimiterInputHandler = createWrapDelimiterInputHandler({ EditorView, State });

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

  let viewHelpers = null;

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
          else if (viewHelpers) viewHelpers.toggleTaskLine(line, checked);
        },
        resolveImage: (src) => (resolveImageFn ? resolveImageFn(src) : src),
        onImageClick,
        onOpenLink: defaultOpenLink,
      },
    });
  }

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

  view = new EditorView({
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
  viewHelpers = createViewHelpers(view, EditorView);
  const actions = createEditorActions({ view, prefs, trOr });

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

  // ---- 编辑器偏好配置 ----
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

  // ---- 每标签独立 EditorState 池生命周期 ----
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

  return {
    cm,
    actions,
    find,
    toggleTaskLine: viewHelpers.toggleTaskLine,
    insertAtCursor: viewHelpers.insertAtCursor,
    replaceSelectionOrInsert: viewHelpers.replaceSelectionOrInsert,
    getSelectionCoords: viewHelpers.getSelectionCoords,
    getValue: () => view.state.doc.toString(),
    switchTab,
    reloadTab,
    closeTab,
    clearActive,
    selectMatchAt: viewHelpers.selectMatchAt,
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
    scrollToLine: viewHelpers.scrollToLine,
    getScrollInfo: cm.getScrollInfo,
    lineAtHeight: viewHelpers.lineAtHeight,
    heightAtLine: viewHelpers.heightAtLine,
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
