// 选区悬浮工具栏（Selection Bubble Toolbar）：
// - 编辑器选中文本后，在选区上方平滑浮现格式化按钮（粗体/斜体/代码/删除线/链接/标题/引用）+ AI 快捷入口（润色 / 问 Agent）。
// - 预览区选中文本后，浮现精简 AI + 复制工具栏（润色 / 问 Agent / 复制），并将选中文本与源码行区间透传给 onAgentEdit。
// - 全程 mousedown preventDefault，绝不抢编辑器焦点；自动视口夹紧、防抖防闪烁，并在 blur / pointercancel 时重置拖拽状态。
import { t as tr } from './i18n.js';

function trOr(key, fallback) {
  try {
    const val = tr(key);
    if (val && val !== key) return val;
  } catch (_) {}
  return fallback;
}

function isMacPlatform() {
  if (typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset.os) {
    return document.documentElement.dataset.os === 'macos';
  }
  if (typeof navigator !== 'undefined') {
    return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
  }
  return false;
}

function fmtHint(macStr, winStr) {
  return isMacPlatform() ? macStr : winStr;
}

function escapeAttr(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function iconSvg(id) {
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#${id}" /></svg>`;
}

function sourceLineOfNode(node, previewEl) {
  let el = node && node.nodeType === 1 ? node : node && node.parentElement;
  while (el && el !== previewEl) {
    const attr = el.getAttribute && (el.getAttribute('data-source-line') || el.getAttribute('data-src-line'));
    if (attr) {
      const n = parseInt(attr, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    el = el.parentElement;
  }
  return 0;
}

export function createSelectionToolbar({ el, editor, previewEl, onAskAgent, onAgentEdit } = {}) {
  let root = el || document.getElementById('selection-toolbar');
  let ownedDom = false;
  if (!root) {
    root = document.createElement('div');
    root.id = 'selection-toolbar';
    document.body.appendChild(root);
    ownedDom = true;
  }
  root.classList.add('selection-toolbar', 'hidden');
  root.setAttribute('role', 'toolbar');

  let currentMode = null; // 'editor' | 'preview' | null
  let currentPreviewText = '';
  let currentPreviewMeta = null;
  let mouseDown = false;
  let settleTimer = null;
  let destroyed = false;

  const isOverlayOpen = () => Boolean(document.querySelector('.overlay:not(.hidden)'));

  function getEditorScroller() {
    return editor && editor.cm && editor.cm.cm6 ? editor.cm.cm6.scrollDOM : null;
  }

  function getEditorDom() {
    return editor && editor.cm && typeof editor.cm.getWrapperElement === 'function'
      ? editor.cm.getWrapperElement()
      : null;
  }

  function isEditorFocused() {
    const dom = getEditorDom();
    if (!dom) return false;
    const active = document.activeElement;
    return Boolean(active && (dom === active || dom.contains(active)));
  }

  function getPreviewSelectionInfo() {
    if (!previewEl) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = String(sel.toString() || '').trim();
    if (!text) return null;
    const range = sel.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const node = ancestor && ancestor.nodeType === 1 ? ancestor : ancestor && ancestor.parentElement;
    if (!node || !previewEl.contains(node)) return null;
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const scrollParent = previewEl.parentElement;
    if (scrollParent) {
      const sr = scrollParent.getBoundingClientRect();
      if (rect.bottom < sr.top || rect.top > sr.bottom) return null;
    }

    let startLine = sourceLineOfNode(range.startContainer, previewEl);
    let endLine = sourceLineOfNode(range.endContainer, previewEl);
    if (!startLine || !endLine) {
      const blocks = previewEl.querySelectorAll('[data-source-line], [data-src-line]');
      for (const b of blocks) {
        try {
          if (range.intersectsNode(b)) {
            const ln = parseInt(b.getAttribute('data-source-line') || b.getAttribute('data-src-line') || '0', 10);
            if (ln > 0) {
              if (!startLine || ln < startLine) startLine = ln;
              if (!endLine || ln > endLine) endLine = ln;
            }
          }
        } catch (_) {}
      }
    }
    if (startLine && !endLine) endLine = startLine;
    if (endLine && !startLine) startLine = endLine;
    if (startLine > endLine) [startLine, endLine] = [endLine, startLine];

    return { text, rect, startLine, endLine };
  }

  function detectActiveFormats() {
    const active = new Set();
    const view = editor && editor.cm && editor.cm.cm6;
    if (!view) return active;
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    if (sel.empty) return active;
    const text = view.state.sliceDoc(sel.from, sel.to);
    const before3 = sel.from >= 3 ? doc.sliceString(sel.from - 3, sel.from) : '';
    const after3 = sel.to + 3 <= doc.length ? doc.sliceString(sel.to, sel.to + 3) : '';
    const before2 = sel.from >= 2 ? doc.sliceString(sel.from - 2, sel.from) : '';
    const after2 = sel.to + 2 <= doc.length ? doc.sliceString(sel.to, sel.to + 2) : '';
    const before1 = sel.from >= 1 ? doc.sliceString(sel.from - 1, sel.from) : '';
    const after1 = sel.to + 1 <= doc.length ? doc.sliceString(sel.to, sel.to + 1) : '';

    if ((before2 === '**' && after2 === '**') || (text.startsWith('**') && text.endsWith('**') && text.length > 4)) {
      active.add('bold');
    }
    const outerTriple = before3 === '***' && after3 === '***';
    const innerTriple = text.startsWith('***') && text.endsWith('***') && text.length > 6;
    const outerSingleStar = before1 === '*' && after1 === '*' && (!(before2 === '**' && after2 === '**') || outerTriple);
    const innerSingleStar = (text.startsWith('*') && text.endsWith('*') && !text.startsWith('**') && text.length > 2) || innerTriple;
    if (outerSingleStar || innerSingleStar) active.add('italic');

    if ((before1 === '`' && after1 === '`') || (text.startsWith('`') && text.endsWith('`') && text.length > 2)) {
      active.add('code');
    }
    if ((before2 === '~~' && after2 === '~~') || (text.startsWith('~~') && text.endsWith('~~') && text.length > 4)) {
      active.add('strike');
    }
    if (/^\[[^\]]+\]\([^)]+\)$/.test(text)) active.add('link');

    const lineText = doc.lineAt(sel.from).text;
    if (/^#{1,6}\s+/.test(lineText)) active.add('heading');
    if (/^\s*>\s?/.test(lineText)) active.add('quote');

    return active;
  }

  function renderEditorToolbar() {
    const activeFormats = detectActiveFormats();
    const fmtItems = [
      { id: 'bold', icon: 'i-bold', label: trOr('sel.bold', 'Bold'), hint: fmtHint('⌘B', 'Ctrl+B') },
      { id: 'italic', icon: 'i-italic', label: trOr('sel.italic', 'Italic'), hint: fmtHint('⌘I', 'Ctrl+I') },
      { id: 'code', icon: 'i-code', label: trOr('sel.code', 'Code'), hint: fmtHint('⌘E', 'Ctrl+E') },
      { id: 'strike', icon: 'i-strike', label: trOr('sel.strike', 'Strike'), hint: fmtHint('⇧⌘X', 'Ctrl+Shift+X') },
      { id: 'link', icon: 'i-link', label: trOr('sel.link', 'Link'), hint: fmtHint('⌘K', 'Ctrl+K') },
      { id: 'heading', icon: 'i-heading', label: trOr('sel.heading', 'Heading') },
      { id: 'quote', icon: 'i-quote', label: trOr('sel.quote', 'Quote') },
    ];
    const htmlParts = fmtItems.map((it) => {
      const tip = it.hint ? `${it.label} (${it.hint})` : it.label;
      const cls = activeFormats.has(it.id) ? 'sel-btn active' : 'sel-btn';
      return `<button type="button" class="${cls}" data-action="${it.id}" title="${escapeAttr(tip)}" aria-label="${escapeAttr(it.label)}">${iconSvg(it.icon)}</button>`;
    });

    if (onAgentEdit || onAskAgent) {
      htmlParts.push('<span class="sel-sep" role="separator" aria-hidden="true"></span>');
      if (onAgentEdit) {
        const polishLabel = trOr('sel.polish', 'Polish');
        htmlParts.push(
          `<button type="button" class="sel-btn sel-ai" data-action="polish" title="${escapeAttr(polishLabel)}" aria-label="${escapeAttr(polishLabel)}">${iconSvg('i-sparkles')}<span>${escapeAttr(polishLabel)}</span></button>`
        );
      }
      if (onAskAgent) {
        const askLabel = trOr('sel.askAgent', 'Ask Agent');
        htmlParts.push(
          `<button type="button" class="sel-btn sel-ai" data-action="ask" title="${escapeAttr(askLabel)}" aria-label="${escapeAttr(askLabel)}">${iconSvg('i-chat')}<span>${escapeAttr(askLabel)}</span></button>`
        );
      }
    }
    root.innerHTML = htmlParts.join('');
    root.dataset.mode = 'editor';
  }

  function renderPreviewToolbar() {
    const parts = [];
    if (onAgentEdit) {
      const polishLabel = trOr('sel.polish', 'Polish');
      parts.push(
        `<button type="button" class="sel-btn sel-ai" data-action="polish" title="${escapeAttr(polishLabel)}" aria-label="${escapeAttr(polishLabel)}">${iconSvg('i-sparkles')}<span>${escapeAttr(polishLabel)}</span></button>`
      );
    }
    if (onAskAgent) {
      const askLabel = trOr('sel.askAgent', 'Ask Agent');
      parts.push(
        `<button type="button" class="sel-btn sel-ai" data-action="ask" title="${escapeAttr(askLabel)}" aria-label="${escapeAttr(askLabel)}">${iconSvg('i-chat')}<span>${escapeAttr(askLabel)}</span></button>`
      );
    }
    if (parts.length) {
      parts.push('<span class="sel-sep" role="separator" aria-hidden="true"></span>');
    }
    const copyLabel = trOr('preview.copyCode', 'Copy');
    parts.push(
      `<button type="button" class="sel-btn" data-action="copy" title="${escapeAttr(copyLabel)}" aria-label="${escapeAttr(copyLabel)}">${iconSvg('i-copy')}<span>${escapeAttr(copyLabel)}</span></button>`
    );
    root.innerHTML = parts.join('');
    root.dataset.mode = 'preview';
  }

  function getActivePaneRect(mode) {
    let pane = null;
    if (mode === 'editor') {
      const edDom = getEditorDom();
      pane = (edDom && edDom.closest && edDom.closest('#editor-pane'))
        || document.getElementById('editor-pane')
        || getEditorScroller();
    } else if (mode === 'preview') {
      pane = (previewEl && previewEl.closest && previewEl.closest('#preview-pane'))
        || document.getElementById('preview-pane')
        || (previewEl && previewEl.parentElement);
    }
    if (!pane || typeof pane.getBoundingClientRect !== 'function') return null;
    const r = pane.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 ? r : null;
  }

  function positionAt(rect, mode) {
    root.style.visibility = 'hidden';
    root.classList.remove('hidden');

    const w = root.offsetWidth || 240;
    const h = root.offsetHeight || 34;
    const vpPad = 12;
    const panePad = 8;
    const gap = 10;
    const paneRect = getActivePaneRect(mode);

    let minLeft = vpPad;
    let maxLeft = Math.max(vpPad, window.innerWidth - w - vpPad);
    if (paneRect) {
      const paneMin = Math.max(vpPad, paneRect.left + panePad);
      const paneMax = Math.min(window.innerWidth - w - vpPad, paneRect.right - w - panePad);
      if (paneMax >= paneMin) {
        minLeft = paneMin;
        maxLeft = paneMax;
      } else {
        minLeft = Math.min(paneMin, maxLeft);
        maxLeft = minLeft;
      }
    }

    let left = (rect.left + rect.right) / 2 - w / 2;
    left = Math.max(minLeft, Math.min(maxLeft, left));

    const minTop = Math.max(46, paneRect ? paneRect.top + 6 : 46);
    let top = rect.top - h - gap;
    const flipped = top < minTop;
    if (flipped) {
      top = rect.bottom + gap;
    }
    top = Math.max(8, Math.min(window.innerHeight - h - 8, top));

    root.style.position = 'fixed';
    root.style.left = `${Math.round(left)}px`;
    root.style.top = `${Math.round(top)}px`;
    root.classList.toggle('is-below', flipped);
    root.style.visibility = '';
  }

  function hide() {
    clearTimeout(settleTimer);
    settleTimer = null;
    currentMode = null;
    currentPreviewText = '';
    currentPreviewMeta = null;
    root.classList.add('hidden');
  }

  function updateNow() {
    if (destroyed || mouseDown || isOverlayOpen()) {
      hide();
      return;
    }

    // 1) 优先检查编辑器选区
    if (editor && editor.cm && editor.cm.somethingSelected() && isEditorFocused()) {
      const rect = typeof editor.getSelectionCoords === 'function' ? editor.getSelectionCoords() : null;
      if (rect) {
        currentMode = 'editor';
        currentPreviewText = '';
        currentPreviewMeta = null;
        renderEditorToolbar();
        positionAt(rect, 'editor');
        return;
      }
    }

    // 2) 检查预览区文本选区
    const pv = getPreviewSelectionInfo();
    if (pv) {
      currentMode = 'preview';
      currentPreviewText = pv.text;
      currentPreviewMeta = { text: pv.text, startLine: pv.startLine, endLine: pv.endLine };
      renderPreviewToolbar();
      positionAt(pv.rect, 'preview');
      return;
    }

    hide();
  }

  function scheduleUpdate(delay = 150) {
    clearTimeout(settleTimer);
    if (destroyed || mouseDown) return;
    if (delay <= 0) {
      updateNow();
      return;
    }
    settleTimer = setTimeout(updateNow, delay);
  }

  // ---- 工具栏点击：绝不抢走编辑器焦点 ----
  const onToolbarMousedown = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const onToolbarClick = (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-action]') : null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const act = btn.dataset.action;

    if (currentMode === 'editor') {
      if (act === 'polish') {
        hide();
        if (onAgentEdit) onAgentEdit('polish');
        return;
      }
      if (act === 'ask') {
        const text = editor && editor.cm ? editor.cm.getSelection() : '';
        hide();
        if (onAskAgent) onAskAgent(text);
        return;
      }
      const actions = editor && editor.actions;
      if (actions && typeof actions[act] === 'function') {
        actions[act]();
        scheduleUpdate(20);
      }
      return;
    }

    if (currentMode === 'preview') {
      const text = currentPreviewText;
      const meta = currentPreviewMeta;
      if (act === 'polish') {
        hide();
        if (onAgentEdit) onAgentEdit('polish', text, meta);
        return;
      }
      if (act === 'ask') {
        hide();
        if (onAskAgent) onAskAgent(text);
        return;
      }
      if (act === 'copy') {
        if (text && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {});
        }
        hide();
      }
    }
  };

  // ---- 全局交互监听：拖动防抖 / 窗口失焦或取消拖拽复位 / 滚动隐藏 / Escape 关闭 ----
  const onDocMousedown = (e) => {
    if (root.contains(e.target)) return;
    mouseDown = true;
    hide();
  };

  const onDocMouseup = (e) => {
    if (root.contains(e.target)) return;
    if (!mouseDown) return;
    mouseDown = false;
    scheduleUpdate(45);
  };

  const onPointerReset = () => {
    if (!mouseDown) return;
    mouseDown = false;
    scheduleUpdate(45);
  };

  const onWindowBlur = () => {
    mouseDown = false;
    hide();
  };

  const onDocKeydown = (e) => {
    if (e.key === 'Escape' && !root.classList.contains('hidden')) {
      hide();
    }
  };

  const onSelectionChange = () => {
    if (destroyed || mouseDown) return;
    if (previewEl) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const anc = sel.getRangeAt(0).commonAncestorContainer;
        const node = anc && anc.nodeType === 1 ? anc : anc && anc.parentElement;
        if (node && previewEl.contains(node)) {
          scheduleUpdate(140);
          return;
        }
      }
    }
    const hasEditorSel = Boolean(editor && editor.cm && editor.cm.somethingSelected() && isEditorFocused());
    if (!hasEditorSel && !getPreviewSelectionInfo()) {
      hide();
    }
  };

  const onScrollOrResize = () => {
    if (!root.classList.contains('hidden')) hide();
  };

  root.addEventListener('mousedown', onToolbarMousedown);
  root.addEventListener('click', onToolbarClick);
  document.addEventListener('mousedown', onDocMousedown, true);
  window.addEventListener('mouseup', onDocMouseup, true);
  document.addEventListener('pointercancel', onPointerReset, true);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('keydown', onDocKeydown);
  document.addEventListener('selectionchange', onSelectionChange);
  window.addEventListener('resize', onScrollOrResize, { passive: true });

  const edScroller = getEditorScroller();
  if (edScroller) edScroller.addEventListener('scroll', onScrollOrResize, { passive: true });
  const pvScroller = previewEl && previewEl.parentElement;
  if (pvScroller) pvScroller.addEventListener('scroll', onScrollOrResize, { passive: true });

  function update() {
    if (destroyed) return;
    const hasEditorSel = Boolean(editor && editor.cm && editor.cm.somethingSelected() && isEditorFocused());
    if (!hasEditorSel && !getPreviewSelectionInfo()) {
      hide();
      return;
    }
    scheduleUpdate(mouseDown ? 180 : 140);
  }

  function destroy() {
    destroyed = true;
    hide();
    root.removeEventListener('mousedown', onToolbarMousedown);
    root.removeEventListener('click', onToolbarClick);
    document.removeEventListener('mousedown', onDocMousedown, true);
    window.removeEventListener('mouseup', onDocMouseup, true);
    document.removeEventListener('pointercancel', onPointerReset, true);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('keydown', onDocKeydown);
    document.removeEventListener('selectionchange', onSelectionChange);
    window.removeEventListener('resize', onScrollOrResize);
    if (edScroller) edScroller.removeEventListener('scroll', onScrollOrResize);
    if (pvScroller) pvScroller.removeEventListener('scroll', onScrollOrResize);
    if (ownedDom && root.parentNode) root.parentNode.removeChild(root);
  }

  return { update, hide, destroy };
}
