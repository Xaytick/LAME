// 大纲提取、预览渲染调度、双向滚动同步、面包屑、状态栏统计、文档内链接与任务切换。
import * as ipc from '../ipc.js';
import { prefs } from '../store.js';
import { formatDisplayPath, joinPath, basename, dirname } from '../paths.js';
import { resolvePath } from '../preview.js';
import * as ui from '../ui.js';
import { t as tr } from '../i18n.js';

export function slugifyHeadingText(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\w\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff -]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** 轻量无 DOM 大纲提取（跳过 YAML Frontmatter 与围栏代码块），供 editor / preview 模式跳过隐藏预览渲染时使用。 */
export function extractOutlineFromDoc(docText) {
  const lines = String(docText || '').split('\n');
  const items = [];
  const slugCounts = new Map();
  let i = 0;

  // 跳过文档开头的 YAML Frontmatter（---\n...\n---）
  if (lines.length >= 3 && /^---\s*$/.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)\s*$/.test(lines[j])) {
        i = j + 1;
        break;
      }
    }
  }

  let fenceChar = '';
  let fenceLen = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(/^\s*(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const hm = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (hm) {
      const rawText = hm[2]
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[`*_~]/g, '')
        .trim();
      const baseSlug = slugifyHeadingText(rawText) || `heading-${i + 1}`;
      const seen = slugCounts.get(baseSlug) || 0;
      slugCounts.set(baseSlug, seen + 1);
      const id = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
      items.push({ level: hm[1].length, text: rawText, id, line: i + 1 });
    }
  }
  return items;
}

export function computeDocStats(doc) {
  const text = String(doc || '');
  const charsNoSpace = text.replace(/\s/g, '').length;
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) || []).length;
  const latinWords = (text.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []).length;
  const words = cjk + latinWords;
  const lines = text ? text.split('\n').length : 1;
  const paragraphs = text.trim() ? text.trim().split(/\n\s*\n/).filter((p) => p.trim()).length : 0;
  const readMinutes = charsNoSpace === 0 ? 0 : Math.max(1, Math.ceil(cjk / 350 + latinWords / 220));
  return { charsNoSpace, words, lines, paragraphs, readMinutes };
}

export function createOutlineSync(ctx) {
  const { state, refs, $, trOr, activeTab, samePath } = ctx;
  const report = error => ui.toast(ipc.describeError(error), { error: true });

  function findHeadingLineForAnchor(anchor) {
    if (!anchor) return 0;
    let decoded = anchor;
    try { decoded = decodeURIComponent(anchor); } catch (error) { report(error); return 0; }
    const target = decoded.replace(/^#/, '').trim().toLowerCase();
    if (!target) return 0;
    for (const h of state.outline) {
      if (h.id && h.id.toLowerCase() === target) return h.line;
      if (slugifyHeadingText(h.text) === target) return h.line;
    }
    return 0;
  }

  function scheduleRender(immediate = false, { jumpLine = 0, jumpAnchor = '' } = {}) {
    clearTimeout(state.renderTimer);
    const run = async () => {
      const tab = activeTab();
      if (!tab) {
        $('preview').innerHTML = '';
        state.previewStale = false;
        state.previewTabId = null;
        buildOutline([]);
        return;
      }
      const snapshot = tab.id;
      // 非分屏模式下跳过隐藏 #preview 的重型 DOM / KaTeX / hljs / Mermaid 渲染，直接无 DOM 提取大纲
      if (prefs.viewMode !== 'split') {
        state.previewStale = true;
        buildOutline(extractOutlineFromDoc(tab.doc));
        highlightOutline(state.cursorLine);
        if (jumpAnchor) {
          const anchorLine = findHeadingLineForAnchor(jumpAnchor);
          if (anchorLine > 0) refs.editor.scrollToLine(anchorLine);
        }
        return;
      }
      const outline = await refs.preview.render(tab.doc, { docPath: tab.path });
      if (state.activeId !== snapshot) return;
      state.previewStale = false;
      state.previewTabId = tab.id;
      buildOutline(outline || []);
      if (refs.preview && refs.editor && prefs.viewMode === 'split') {
        refs.preview.highlightCursorLine(refs.editor.cursorLine());
      }
      highlightOutline(state.cursorLine);
      if (jumpLine > 0) {
        lockSyncFrom('editor', 160);
        refs.preview.scrollToLine(jumpLine);
      } else if (jumpAnchor) {
        lockSyncFrom('preview', 160);
        if (typeof refs.preview.scrollToAnchor === 'function') {
          refs.preview.scrollToAnchor(jumpAnchor);
        }
        const anchorLine = findHeadingLineForAnchor(jumpAnchor);
        if (anchorLine > 0) refs.editor.scrollToLine(anchorLine);
      }
    };
    if (immediate) return run();
    state.renderTimer = setTimeout(run, 170);
    return undefined;
  }

  function buildOutline(items) {
    state.outline = Array.isArray(items) ? items : [];
    const host = $('outline');
    if (!host) return;
    host.innerHTML = '';
    if (!state.outline.length) {
      host.innerHTML = tr('main.outlineEmpty');
      state.activeHeading = null;
      updateBreadcrumb();
      return;
    }
    for (const item of state.outline) {
      const a = document.createElement('div');
      a.className = 'outline-item';
      a.dataset.level = String(item.level);
      a.dataset.line = String(item.line);
      a.textContent = item.text || tr('main.emptyHeading');
      a.title = item.text;
      a.addEventListener('click', () => {
        lockSyncFrom('editor', 160);
        refs.editor.scrollToLine(item.line);
        if (prefs.viewMode === 'split') refs.preview.scrollToLine(item.line);
        host.querySelectorAll('.outline-item.active').forEach((n) => n.classList.remove('active'));
        a.classList.add('active');
        state.activeHeading = item;
        updateBreadcrumb();
        refs.editor.focus();
      });
      host.appendChild(a);
    }
  }

  function lockSyncFrom(source, ms = 110) {
    state.syncSource = source;
    state.syncUnlockAt = Date.now() + ms;
  }

  // 方向性 1-based 滚动同步：仅屏蔽对端反跳，绝不阻塞同面板连续滚轮；全模式下保持大纲与面包屑同步
  function onEditorScroll() {
    if (state.syncSource === 'preview' && Date.now() < state.syncUnlockAt) return;
    const info = refs.editor.getScrollInfo();
    const line = refs.editor.lineAtHeight(info.top);
    highlightOutline(line);
    if (prefs.viewMode !== 'split') return;
    lockSyncFrom('editor', 110);
    const lineTop = refs.editor.heightAtLine(line);
    const lineBottom = refs.editor.heightAtLine(line + 1);
    const frac = lineBottom > lineTop ? (info.top - lineTop) / (lineBottom - lineTop) : 0;
    refs.preview.syncFromLine(line, Math.max(0, Math.min(1, frac)));
  }

  function onPreviewScroll() {
    if (state.syncSource === 'editor' && Date.now() < state.syncUnlockAt) return;
    if (prefs.viewMode !== 'split') return;
    if (refs.findByCtl && refs.findByCtl.isOpen()) return;
    lockSyncFrom('preview', 110);
    const info = refs.preview.topLineInfo();
    const line = info.line;
    const nextLine = info.nextLine && info.nextLine > line ? info.nextLine : line + 1;
    const top = refs.editor.heightAtLine(line);
    const bottom = refs.editor.heightAtLine(nextLine);
    refs.editor.cm.scrollTo(null, top + (bottom - top) * info.fraction);
    highlightOutline(line);
  }

  function highlightOutline(line) {
    const host = $('outline');
    let bestHeading = null;
    for (const h of state.outline) {
      if (h.line <= line) bestHeading = h;
      else break;
    }
    const headingChanged =
      (bestHeading && bestHeading.line) !== (state.activeHeading && state.activeHeading.line);
    state.activeHeading = bestHeading;
    if (headingChanged) updateBreadcrumb();

    if (!host) return;
    const items = host.querySelectorAll('.outline-item');
    let best = null;
    for (const item of items) {
      if (Number(item.dataset.line) <= line) best = item;
      else break;
    }
    items.forEach((i) => i.classList.remove('active'));
    if (best) {
      best.classList.add('active');
      if (prefs.sidebarVisible && prefs.sidebarPane === 'outline') {
        best.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  /* ================================================================= 面包屑栏 */
  function updateBreadcrumb() {
    const bar = $('doc-breadcrumb');
    if (!bar) return;
    const tab = activeTab();
    if (!tab || prefs.showBreadcrumb === false) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';

    const actions = ctx.pathActions;
    const path = tab.path;
    const display = formatDisplayPath(path, state.workspace);
    function segment(label, cls, title, click, items) {
      if (bar.childElementCount) {
        const sep = document.createElement('span');
        sep.className = 'bc-sep';
        sep.textContent = '›';
        bar.append(sep);
      }
      const node = document.createElement(click ? 'button' : 'span');
      node.className = cls;
      node.textContent = label;
      node.title = title;
      if (click) {
        node.type = 'button';
        node.onclick = () => click(node).catch(report);
      }
      if (items) node.oncontextmenu = event => {
        event.preventDefault();
        ui.showContextMenu(event.clientX, event.clientY, items());
      };
      bar.append(node);
    }

    if (display.inWorkspace) {
      let parent = state.workspace;
      for (const part of display.relative.split('/')) {
        const dir = parent;
        const next = joinPath(dir, part);
        segment(basename(dir), 'bc-seg is-dir', dir, async node => {
          const { entries, truncated } = await ipc.listDir(dir, { showHidden: prefs.showHiddenFiles });
          if (!node.isConnected) return;
          if (truncated) throw new Error(tr('paths.incomplete', { dir }));
          entries.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
          ui.showMenu(node, entries.map(entry => ({
            label: entry.name + (entry.is_dir ? '/' : ''),
            checked: samePath(entry.path, next),
            onClick: async () => {
              try {
                if (entry.is_dir) await actions.revealInTree(entry.path, true);
                else await ctx.openPath(entry.path);
              } catch (error) { report(error); }
            },
          })));
        }, () => actions.menuItems({ path: dir, is_dir: true }, { move: false }));
        parent = next;
      }
    } else if (path) {
      segment(tr('paths.external'), 'bc-ext-badge', path, async node => ui.showMenu(node, [
        actions.action('tab.reveal', () => ipc.revealInFolder(path, false)),
        actions.action('paths.openParent', () => ctx.setWorkspace(dirname(path))),
        { sep: true }, ...actions.buildAddToKbItems(path, false),
      ]));
    }
    segment(tab.name || tr('untitled'), 'bc-seg is-file', path || tab.name,
      path && (() => actions.copyRelativePath(path)),
      path && (() => actions.menuItems({ path, name: tab.name, is_dir: false })));

    if (state.activeHeading && state.activeHeading.text) {
      const sep = document.createElement('span');
      sep.className = 'bc-sep';
      sep.textContent = '›';
      bar.appendChild(sep);

      const hBtn = document.createElement('button');
      hBtn.type = 'button';
      hBtn.className = 'bc-seg bc-heading';
      hBtn.textContent = state.activeHeading.text;
      hBtn.title = trOr('cmd.modeHeadings', '@ 大纲');
      hBtn.addEventListener('click', () => refs.quickopen && refs.quickopen.open('@'));
      bar.appendChild(hBtn);
    }
  }

  /* ================================================================= 状态栏与统计浮窗 */
  function hideStatsPopover() {
    const pop = $('stats-popover');
    if (pop) pop.classList.add('hidden');
  }

  function renderStatsPopover() {
    const pop = $('stats-popover');
    if (!pop) return;
    const tab = activeTab();
    const s = computeDocStats(tab ? tab.doc : '');
    const sel = refs.editor && refs.editor.cm ? refs.editor.cm.getSelection() : '';
    const rows = [
      [trOr('stats.chars', '字符（不含空白）'), s.charsNoSpace.toLocaleString()],
      [trOr('stats.words', '词数'), s.words.toLocaleString()],
      [trOr('stats.lines', '行数'), s.lines.toLocaleString()],
      [trOr('stats.paragraphs', '段落'), s.paragraphs.toLocaleString()],
      [trOr('stats.readTime', '预计阅读'), trOr('stats.minRead', `约 ${s.readMinutes} 分钟`, { n: s.readMinutes })],
    ];
    if (sel) {
      rows.push([trOr('sel.selection', '当前选区'), `${sel.length.toLocaleString()}`]);
    }
    pop.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'stats-title';
    head.textContent = trOr('stats.title', '文档统计');
    pop.appendChild(head);
    for (const [k, v] of rows) {
      const r = document.createElement('div');
      r.className = 'stats-row';
      const lk = document.createElement('span');
      lk.className = 'stats-k';
      lk.textContent = k;
      const lv = document.createElement('span');
      lv.className = 'stats-v';
      lv.textContent = v;
      r.append(lk, lv);
      pop.appendChild(r);
    }
  }

  function toggleStatsPopover() {
    const pop = $('stats-popover');
    const anchor = $('sb-words');
    if (!pop || !anchor) return;
    if (!pop.classList.contains('hidden')) {
      hideStatsPopover();
      return;
    }
    renderStatsPopover();
    pop.classList.remove('hidden');
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth || 220;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
    pop.style.bottom = `${Math.max(30, window.innerHeight - r.top + 6)}px`;
  }

  function updateStatusbar() {
    const tab = activeTab();
    const pathEl = $('sb-path');
    const wordsEl = $('sb-words');
    const cursorEl = $('sb-cursor');
    const dirtyEl = $('sb-dirty') || $('sb-saved');

    if (!tab) {
      if (pathEl) {
        pathEl.textContent = tr('untitled');
        pathEl.title = '';
      }
      if (wordsEl) wordsEl.textContent = tr('main.words', { n: 0 });
      if (cursorEl) cursorEl.textContent = tr('main.cursor', { l: 1, c: 1 });
      if (dirtyEl) dirtyEl.classList.add('hidden');
      return;
    }
    if (pathEl) {
      pathEl.textContent = tab.path || tab.name;
      pathEl.title = tab.path || tab.name;
    }
    if (dirtyEl) {
      dirtyEl.textContent = tr('status.dirty');
      dirtyEl.classList.add('dirty');
      dirtyEl.classList.toggle('hidden', !tab.dirty);
    }
    const s = computeDocStats(tab.doc);
    if (wordsEl) {
      const base = tr('main.words', { n: s.charsNoSpace.toLocaleString() });
      wordsEl.textContent = s.readMinutes > 0
        ? `${base} · ${trOr('stats.minRead', `约 ${s.readMinutes} 分钟`, { n: s.readMinutes })}`
        : base;
    }
    const pop = $('stats-popover');
    if (pop && !pop.classList.contains('hidden')) renderStatsPopover();
  }

  function updateCursor({ line, ch, selected }) {
    state.cursorLine = line;
    const cursorEl = $('sb-cursor');
    if (cursorEl) {
      cursorEl.textContent = selected
        ? tr('main.cursorSel', { l: line, c: ch, s: selected })
        : tr('main.cursor', { l: line, c: ch });
    }
    if (refs.preview) {
      if (prefs.viewMode === 'split') refs.preview.highlightCursorLine(line);
      else refs.preview.highlightCursorLine(0);
    }
    highlightOutline(line);
    if (refs.selectionToolbar && typeof refs.selectionToolbar.update === 'function') {
      refs.selectionToolbar.update();
    }
  }

  function openDocLink(href) {
    if (!href) return;
    if (/^(https?:|mailto:)/i.test(href)) {
      ipc.openPath(href).catch(report);
      return;
    }
    if (href.startsWith('#')) {
      const anchor = href.slice(1);
      if (prefs.viewMode === 'split' && refs.preview && typeof refs.preview.scrollToAnchor === 'function') {
        lockSyncFrom('preview', 160);
        refs.preview.scrollToAnchor(anchor);
      }
      const line = findHeadingLineForAnchor(anchor);
      if (line > 0) refs.editor.scrollToLine(line);
      return;
    }
    const hashIdx = href.indexOf('#');
    const rawFile = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const anchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';
    let decodedFile = rawFile;
    try { decodedFile = decodeURIComponent(rawFile); } catch (error) { report(error); return; }
    const tab = activeTab();
    const base = tab && tab.path ? dirname(tab.path) : '';
    const target = resolvePath(base, decodedFile);
    if (/\.(md|markdown|mdown|mkd|txt)$/i.test(target)) {
      ctx.openPath(target, { line: 0, anchor });
    } else {
      ipc.openPath(target).catch(report);
    }
  }

  /** 将预览区选区文本映射并选中到编辑器源码区间，确保 Agent 润色只作用于所选片段而非整篇文档。 */
  function selectPreviewExcerptInEditor(previewText, meta) {
    const view = refs.editor && refs.editor.cm && refs.editor.cm.cm6;
    if (!view || !previewText) return false;
    const doc = view.state.doc;
    const fullText = doc.toString();
    const needle = String(previewText).trim();
    if (!needle) return false;

    const startLine = meta && meta.startLine > 0 ? Math.max(1, Math.min(doc.lines, meta.startLine)) : 0;
    const endLine = meta && meta.endLine > 0 ? Math.max(startLine || 1, Math.min(doc.lines, meta.endLine)) : startLine;

    // 1) 优先在预览元素对应的源码行区间内精确匹配
    if (startLine > 0) {
      const rangeFrom = doc.line(startLine).from;
      const rangeTo = doc.line(endLine).to;
      const slice = fullText.slice(rangeFrom, rangeTo);
      const hit = slice.indexOf(needle);
      if (hit >= 0) {
        view.dispatch({ selection: { anchor: rangeFrom + hit, head: rangeFrom + hit + needle.length } });
        return true;
      }
    }

    // 2) 回退到全文精确匹配
    const globalHit = fullText.indexOf(needle);
    if (globalHit >= 0) {
      view.dispatch({ selection: { anchor: globalHit, head: globalHit + needle.length } });
      return true;
    }

    // 3) 若渲染剥离了 Markdown 语法导致字面不同，回退选中对应的源码块行区间
    if (startLine > 0) {
      const from = doc.line(startLine).from;
      const to = doc.line(endLine).to;
      if (to > from) {
        view.dispatch({ selection: { anchor: from, head: to } });
        return true;
      }
    }
    return false;
  }

  /** 点预览/实时渲染里的复选框，单行定向回写 [ ] / [x]（保留撤销历史与滚动位置，修复 B11）。 */
  function toggleTask(line, checked) {
    const tab = activeTab();
    if (!tab || !line) return;
    if (refs.editor && typeof refs.editor.toggleTaskLine === 'function') {
      refs.editor.toggleTaskLine(line, checked);
      return;
    }
    const idx = line - 1;
    const orig = refs.editor.cm.getLine(idx);
    if (orig == null) return;
    const next = checked ? orig.replace(/\[(\s*)\]/, '[x]') : orig.replace(/\[[xX]\]/, '[ ]');
    if (next === orig) return;
    refs.editor.cm.replaceRange(next, { line: idx, ch: 0 }, { line: idx, ch: orig.length });
  }

  return {
    slugifyHeadingText,
    extractOutlineFromDoc,
    findHeadingLineForAnchor,
    scheduleRender,
    buildOutline,
    lockSyncFrom,
    onEditorScroll,
    onPreviewScroll,
    highlightOutline,
    updateBreadcrumb,
    computeDocStats,
    hideStatsPopover,
    renderStatsPopover,
    toggleStatsPopover,
    updateStatusbar,
    updateCursor,
    openDocLink,
    selectPreviewExcerptInEditor,
    toggleTask,
  };
}
