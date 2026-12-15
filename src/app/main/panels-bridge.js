// 面板初始化与桥接：编辑器、预览、选区工具条、标签、文件树、搜索、命令面板、知识库、设置、Agent 对话、版本历史与查找栏。
import * as ipc from '../ipc.js';
import { prefs, savePrefs, session } from '../store.js';
import { createEditor, normalizeFsPath } from '../editor6.js';
import { createPreview, dirname, resolvePath } from '../preview.js';
import { createSelectionToolbar } from '../selection-toolbar.js';
import { createTabs } from '../tabs.js';
import { createTree } from '../tree.js';
import { createSearch } from '../search.js';
import { createQuickOpen } from '../quickopen.js';
import { createSettings } from '../settings.js';
import { createChat } from '../chat.js';
import { createHistoryPanel } from '../history-panel.js';
import { createKnowledgeService } from '../knowledge-service.js';
import { createKnowledgePanel } from '../knowledge-panel.js';
import { createKnowledgeBrowser } from '../knowledge-browser.js';
import * as ui from '../ui.js';
import { t as tr } from '../i18n.js';

export function createPanelsBridge(ctx) {
  const { state, refs, $, basename, trOr, isImeComposing, activeTab, samePath, inPath } = ctx;

  /* ================================================================= 编辑历史 */
  function versionDocKey(tab = activeTab()) {
    if (!tab) return null;
    if (tab.path) return tab.path.replace(/\\/g, '/');
    return 'untitled/' + (tab.name || 'document');
  }

  async function recordVersion({ afterDoc, label, meta }) {
    if (!prefs.historyEnabled) return;
    const tab = activeTab();
    if (!tab || !afterDoc) return;
    const docKey = versionDocKey(tab);
    if (!docKey) return;
    try {
      await ipc.historyRecord(docKey, afterDoc, label, meta);
      if (refs.historyPanel) refs.historyPanel.invalidate();
    } catch (e) {
      console.warn('记录编辑历史失败（不影响编辑）:', e);
      if (refs.historyPanel) refs.historyPanel.notifyError(ipc.describeError(e));
    }
  }

  /* ================================================================= Agent 选区对话 */
  function askAgentAboutSelection(explicitText = null) {
    if (!refs.chat) return;
    const sel =
      explicitText != null
        ? String(explicitText)
        : (refs.editor && refs.editor.cm ? refs.editor.cm.getSelection() : '') || String(window.getSelection() || '').trim();
    if (typeof refs.chat.askWithSelection === 'function') {
      refs.chat.askWithSelection({ text: sel, prompt: '', autoSend: false });
    } else {
      refs.chat.open();
      if (sel) refs.chat.fillPrompt(`请针对以下内容帮我解答或改进：\n\n${sel}\n`);
    }
  }

  /* ================================================================= 预览区右键菜单 */
  function setupPreviewContextMenu() {
    $('preview').addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const img = e.target.closest('img');
      const link = e.target.closest('a');
      const selected = String(window.getSelection() || '').trim();
      const items = [];
      if (selected) {
        items.push({ label: trOr('edit.askAgent', '发给 Agent 对话'), onClick: () => askAgentAboutSelection(selected) });
        items.push({ label: tr('main.copySelection'), onClick: () => navigator.clipboard.writeText(selected).catch(() => {}) });
        items.push({ sep: true });
      }
      if (img) {
        const src = img.dataset.localPath || img.src;
        items.push({ label: tr('edit.viewImage'), onClick: () => ui.openLightbox(img.src) });
        items.push({ label: tr('main.copyImagePath'), onClick: () => navigator.clipboard.writeText(src).catch(() => {}) });
        items.push({ sep: true });
      }
      if (link) {
        const href = link.getAttribute('href') || '';
        if (href) {
          items.push({ label: tr('edit.copyLink'), onClick: () => navigator.clipboard.writeText(href).catch(() => {}) });
          if (/^https?:/i.test(href)) {
            items.push({ label: tr('main.openInBrowser'), onClick: () => ipc.openPath(href).catch(() => {}) });
          }
          items.push({ sep: true });
        }
      }
      items.push({
        label: tr('main.selectAllPreview'),
        onClick: () => {
          const range = document.createRange();
          range.selectNodeContents($('preview'));
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        },
      });
      ui.showContextMenu(e.clientX, e.clientY, items);
    });
  }

  /* ================================================================= 查找替换 */
  function setupFind() {
    const bar = $('findbar');
    const input = $('find-input');
    const replaceInput = $('replace-input');
    const count = $('find-count');
    const toggleRepBtn = $('find-toggle-replace');
    const replaceRow = $('find-replace-row');
    const caseEl = $('find-case');
    const regexEl = $('find-regex');
    const btnReplaceOne = $('replace-one') || $('find-replace');
    const btnReplaceAll = $('replace-all') || $('find-replace-all');
    let inputComposing = false;

    const isToggleActive = (el) => {
      if (!el) return false;
      if (el.tagName === 'INPUT' && el.type === 'checkbox') return el.checked;
      return el.classList.contains('active') || el.classList.contains('on');
    };

    const setReplaceVisible = (show) => {
      if (replaceRow) replaceRow.classList.toggle('hidden', !show);
      if (toggleRepBtn) {
        toggleRepBtn.classList.toggle('open', show);
        toggleRepBtn.setAttribute('aria-expanded', String(show));
      }
      bar.classList.toggle('with-replace', show);
    };

    const syncCountDisplay = () => {
      const q = input.value;
      if (refs.editor.find.invalidRegex) {
        count.classList.add('is-error');
        count.textContent = '!';
        count.title = refs.editor.find.regexError || 'Invalid regex';
        return;
      }
      count.classList.remove('is-error');
      count.title = '';
      const n = refs.editor.find.hits.length;
      count.textContent = q ? (n ? `${Math.max(1, refs.editor.find.index + 1)}/${n}` : tr('noResult')) : '';
    };

    const run = (scrollFirst = true, { preserveSelection = false } = {}) => {
      const q = input.value;
      const opts = {
        caseSensitive: isToggleActive(caseEl),
        useRegex: isToggleActive(regexEl),
        preserveSelection,
      };
      let n = 0;
      try {
        const searchFn = refs.editor.find.setQuery || refs.editor.find.search;
        n = searchFn.call(refs.editor.find, q, opts);
        syncCountDisplay();
      } catch (e) {
        refs.editor.find.clear();
        count.classList.add('is-error');
        count.textContent = '!';
        count.title = (e && e.message) || 'Invalid regex';
        return;
      }
      if (n && scrollFirst) refs.editor.find.focusHit(Math.max(0, refs.editor.find.index), { focusEditor: false });
    };

    const step = (dir) => {
      refs.editor.find._ensureFresh?.();
      const n = refs.editor.find.hits.length;
      if (!n) {
        syncCountDisplay();
        return;
      }
      refs.editor.find.focusHit(refs.editor.find.index + dir, { focusEditor: false });
      syncCountDisplay();
    };

    const open = (withReplace = false) => {
      if (!activeTab()) return;
      bar.classList.remove('hidden');
      if (withReplace || (replaceRow && !replaceRow.classList.contains('hidden'))) {
        setReplaceVisible(true);
      } else {
        setReplaceVisible(false);
      }
      const tab = activeTab();
      if (tab) {
        const sel = refs.editor.cm.getSelection();
        if (sel && !sel.includes('\n')) input.value = sel;
      }
      // 保留当前选中命中位置，避免 ⌥⌘F 替换时跳回第 0 个命中
      run(false, { preserveSelection: true });
      const target = withReplace && replaceInput ? replaceInput : input;
      target.focus();
      target.select();
    };

    const close = () => {
      bar.classList.add('hidden');
      refs.editor.find.clear();
      count.classList.remove('is-error');
      count.textContent = '';
      count.title = '';
      refs.editor.focus();
    };

    const onTabSwitch = () => {
      if (!bar.classList.contains('hidden') && input.value && activeTab()) {
        run(false, { preserveSelection: true });
      } else {
        refs.editor.find.clear();
        count.classList.remove('is-error');
        count.textContent = '';
        count.title = '';
      }
    };

    const doReplaceOne = () => {
      if (!input.value || !replaceInput) return;
      if (refs.editor.find.replaceCurrent(replaceInput.value)) {
        // replaceCurrent 已推进到下一命中并重扫，直接刷新计数，绝不重置到 index 0
        syncCountDisplay();
      }
    };

    const doReplaceAll = () => {
      if (!input.value || !replaceInput) return;
      const n = refs.editor.find.replaceAll(replaceInput.value);
      ui.toast(tr('main.replaced', { n }));
      syncCountDisplay();
    };

    if (typeof refs.editor.setOnFindUpdate === 'function') {
      refs.editor.setOnFindUpdate(() => {
        if (!bar.classList.contains('hidden')) syncCountDisplay();
      });
    }

    input.addEventListener('compositionstart', () => { inputComposing = true; });
    input.addEventListener('compositionend', () => {
      inputComposing = false;
      run(true);
    });
    input.addEventListener('input', () => {
      if (inputComposing) return;
      run(true);
    });
    input.addEventListener('keydown', (e) => {
      if (isImeComposing(e) || inputComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });

    if (replaceInput) {
      replaceInput.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          if (e.metaKey || e.ctrlKey) doReplaceAll();
          else doReplaceOne();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          close();
        }
      });
    }

    if (toggleRepBtn) {
      toggleRepBtn.addEventListener('click', () => {
        const show = replaceRow ? replaceRow.classList.contains('hidden') : !bar.classList.contains('with-replace');
        setReplaceVisible(show);
        if (show && replaceInput) replaceInput.focus();
      });
    }

    for (const el of [caseEl, regexEl]) {
      if (!el) continue;
      if (el.tagName === 'INPUT' && el.type === 'checkbox') {
        el.addEventListener('change', () => run(true));
      } else {
        el.addEventListener('click', () => {
          const next = !el.classList.contains('active');
          el.classList.toggle('active', next);
          el.setAttribute('aria-pressed', String(next));
          run(true);
        });
      }
    }

    $('find-next')?.addEventListener('click', () => step(1));
    $('find-prev')?.addEventListener('click', () => step(-1));
    $('find-close')?.addEventListener('click', close);
    btnReplaceOne?.addEventListener('click', doReplaceOne);
    btnReplaceAll?.addEventListener('click', doReplaceAll);

    return {
      open,
      close,
      onTabSwitch,
      next: () => step(1),
      prev: () => step(-1),
      isOpen: () => !bar.classList.contains('hidden'),
    };
  }

  /* ================================================================= 面板创建与互联 */
  function initPanels() {
    // 编辑器（同时传 onImage 与 onPasteImage 确保与 editor6.js 契约无缝对齐）
    refs.editor = createEditor({
      textarea: $('editor'),
      prefs,
      onTaskToggle: (line, checked) => ctx.toggleTask(line, checked),
      onImageClick: (src, opts) => ui.openLightbox(src, opts),
      onOpenFile: (path, opts) => ctx.openPath(path, opts || {}),
      onOpenLink: ctx.openDocLink,
      onChange: (doc) => {
        const tab = activeTab();
        if (!tab) return;
        const wasDirty = tab.dirty;
        tab.doc = doc;
        tab.dirty = doc !== tab.savedDoc;
        if (wasDirty !== tab.dirty) {
          ctx.renderTabs();
          ctx.updateStatusbar();
        } else {
          ctx.updateStatusbar();
        }
        ctx.saveSessionNow();
        ctx.scheduleAutoSave(tab);
        ctx.scheduleRender(false);
      },
      onBackgroundTabEdit: (tabId, doc) => {
        const bg = state.tabs.find((t) => t.id === tabId);
        if (!bg) return;
        bg.doc = doc;
        bg.dirty = doc !== bg.savedDoc;
        ctx.renderTabs();
        ctx.saveSessionNow();
        ctx.scheduleAutoSave(bg);
      },
      onCursor: ctx.updateCursor,
      onScroll: ctx.onEditorScroll,
      onImage: ctx.handleImageInsert,
      onPasteImage: ctx.handleImageInsert,
      onContextMenu: ctx.editorContextMenu,
    });

    // 启动时立即应用拼写检查 / 打字机模式 / 软换行
    refs.editor.setSpellcheck(!!prefs.spellcheck);
    refs.editor.setTypewriterMode(!!prefs.typewriterMode);
    refs.editor.setSoftBreaks(!!prefs.softBreaks);

    // 即时渲染里内嵌图片：解析相对路径给 Tauri asset 协议
    refs.editor.setResolveImage((src) => {
      if (/^(https?:|data:|asset:|blob:)/i.test(src)) return src;
      let clean = String(src || '').split(/[?#]/)[0];
      try { clean = decodeURIComponent(clean); } catch (_) {}
      if (/^file:\/\//i.test(clean)) {
        clean = clean.replace(/^file:\/\/(?:localhost)?/i, '');
      }
      const tab = activeTab();
      const base = tab && tab.path ? dirname(tab.path) : '';
      if (!base && !/^(?:\/|[A-Za-z]:[\\/])/.test(clean)) return '';
      return ipc.convertFileSrc(resolvePath(base, clean));
    });

    // 预览
    refs.preview = createPreview({
      el: $('preview'),
      scrollEl: $('preview-scroll'),
      prefs,
      onOpenFile: (path, opts) => ctx.openPath(path, opts || {}),
      onTaskToggle: (line, checked) => ctx.toggleTask(line, checked),
      onImageClick: (src, opts) => ui.openLightbox(src, opts),
      onJumpToLine: (line) => {
        if (!line) return;
        ctx.lockSyncFrom('editor', 160);
        refs.editor.scrollToLine(line);
        refs.editor.focus();
      },
    });
    $('preview').addEventListener('click', (e) => refs.preview.handleClick(e));
    $('preview-scroll').addEventListener('scroll', ctx.onPreviewScroll, { passive: true });
    setupPreviewContextMenu();

    // 浮动选区格式 + Ask-AI 工具条
    refs.selectionToolbar = createSelectionToolbar({
      el: $('selection-toolbar'),
      editor: refs.editor,
      previewEl: $('preview'),
      onAskAgent: (text) => askAgentAboutSelection(text),
      onAgentEdit: (tplId, previewText, meta) => {
        if (!refs.chat) return;
        if (previewText) {
          ctx.selectPreviewExcerptInEditor(previewText, meta);
        }
        refs.chat.openEditor(tplId || 'polish', { source: 'selection' });
      },
    });

    // 标签
    refs.tabs = createTabs({
      el: $('tabstrip'),
      newBtn: $('tab-new'),
      onSelect: (id) => {
        if (id !== state.activeId) ctx.activateTab(id);
      },
      onClose: (id) => ctx.closeTab(id),
      onNew: () => ctx.newFile(),
      onMenu: (tab, x, y) => ctx.tabMenu(tab, x, y),
      onReorder: ctx.reorderTabs,
    });

    // 文件树
    session.save = () => ctx.saveSessionNow();
    refs.tree = createTree({
      el: $('tree'),
      session,
      openFile: (p) => ctx.openPath(p),
      getActivePath: () => (activeTab() ? activeTab().path : null),
      getShowHidden: () => !!prefs.showHiddenFiles,
      setShowHidden: (v) => {
        prefs.showHiddenFiles = !!v;
        savePrefs();
        refs.tree.refresh();
        if (refs.quickopen) refs.quickopen.invalidate();
      },
      getWorkspaceFiles: () => (refs.quickopen && typeof refs.quickopen.getWorkspaceFiles === 'function' ? refs.quickopen.getWorkspaceFiles() : []),
      onOpenFolder: () => ctx.pickFolderAndOpen(),
      onWorkspaceChanged: ({ removed, renamed, moved, copied }) => {
        if (removed) {
          // 使用分隔符边界匹配 inPath，覆盖单文件及文件夹删除，脏标签保留为未保存草稿
          const cleanRemoveIds = [];
          let mutated = false;
          for (const tab of state.tabs) {
            if (!tab.path || !inPath(tab.path, removed)) continue;
            if (tab.dirty) {
              tab.path = null;
              tab.mtime = 0;
              tab.warnedExternalMtime = 0;
              mutated = true;
              ui.toast(trOr('main.tabDeleted', `“${tab.name}”已被移除，已转为未保存文档`, { n: tab.name }), { duration: 3200 });
            } else {
              cleanRemoveIds.push(tab.id);
            }
          }
          if (cleanRemoveIds.length) ctx.removeTabsBatch(cleanRemoveIds);
          if (mutated) {
            ctx.renderTabs();
            ctx.updateStatusbar();
            ctx.updateBreadcrumb();
            ctx.saveSessionNow();
          }
          if (refs.knowledgeService) refs.knowledgeService.syncAffectedPath(removed);
          if (refs.quickopen) refs.quickopen.invalidate();
        }
        const relocatePair = renamed || moved;
        if (relocatePair) {
          const [from, to] = relocatePair;
          const normFrom = normalizeFsPath(from, false);
          const normTo = normalizeFsPath(to, false);
          let activeChanged = false;
          for (const tab of state.tabs) {
            if (!tab.path || !inPath(tab.path, from)) continue;
            const oldKey = versionDocKey(tab);
            const normTab = normalizeFsPath(tab.path, false);
            const suffix = normTab.slice(normFrom.length);
            const sep = tab.path.includes('\\') && !tab.path.includes('/') ? '\\' : '/';
            const nextPath = (normTo + suffix).replace(/\//g, sep);
            tab.path = nextPath;
            tab.name = basename(nextPath);
            if (oldKey && typeof ipc.historyRename === 'function') {
              ipc.historyRename(oldKey, versionDocKey(tab)).catch(() => {});
            }
            if (tab.id === state.activeId) activeChanged = true;
          }
          if (activeChanged) {
            const cur = activeTab();
            if (cur) {
              refs.editor.setModeForPath(cur.path || 'untitled.md');
              refs.editor.redecorate();
              refs.tree.setActive(cur.path);
            }
          }
          ctx.renderTabs();
          ctx.updateStatusbar();
          ctx.updateBreadcrumb();
          ctx.saveSessionNow();
          if (refs.knowledgeService) {
            refs.knowledgeService.syncAffectedPath(from);
            refs.knowledgeService.syncAffectedPath(to);
          }
          if (refs.quickopen) refs.quickopen.invalidate();
        }
        if (copied) {
          if (refs.quickopen) refs.quickopen.invalidate();
        }
      },
    });

    // 搜索（支持精确跳转到 1-based 行、列与命中长度）
    refs.search = createSearch({
      input: $('search-input'),
      caseBox: $('search-case'),
      regexBox: $('search-regex'),
      summaryEl: $('search-summary'),
      resultsEl: $('search-results'),
      getWorkspace: () => state.workspace,
      onOpen: (path, line, col = 0, matchLen = 0) => ctx.openPath(path, { line, col, matchLen }),
    });

    // 统一命令面板与快速打开
    refs.quickopen = createQuickOpen({
      overlay: $('quickopen'),
      input: $('quickopen-input'),
      list: $('quickopen-list'),
      getWorkspace: () => state.workspace,
      getTabs: () => state.tabs,
      getRecent: () => session.recent || [],
      getOutline: () => state.outline,
      getLineCount: () => (refs.editor && refs.editor.cm ? refs.editor.cm.lineCount() : 1),
      getCommands: ctx.buildPaletteCommands,
      onOpen: (path) => ctx.openPath(path),
      onSelectTab: (id) => ctx.activateTab(id),
      onJumpLine: (line) => {
        ctx.lockSyncFrom('editor', 160);
        refs.editor.scrollToLine(line);
        if (prefs.viewMode === 'split') refs.preview.scrollToLine(line);
        refs.editor.focus();
      },
      onRunCommand: (cmd) => cmd && typeof cmd.run === 'function' && cmd.run(),
      onClose: () => refs.editor && refs.editor.focus(),
    });

    refs.knowledgeService = createKnowledgeService({ getWorkspace: () => state.workspace });
    const knowledgeBrowser = createKnowledgeBrowser({
      knowledgeService: refs.knowledgeService,
      onOpenPath: (path, options) => ctx.openPath(path, options),
      getCopyAbsolutePath: () => Boolean(prefs.kbCopyAbsolutePath),
      toast: ui.toast,
      tr,
      ipc,
    });
    refs.knowledgePanel = createKnowledgePanel({
      container: $('kb-panel'),
      newBtn: $('kb-new'),
      knowledgeService: refs.knowledgeService,
      getWorkspace: () => state.workspace,
      onBrowseBase: (baseId) => knowledgeBrowser.open(baseId),
    });

    // 设置
    refs.settings = createSettings({
      body: $('settings-body'),
      onApply: ctx.onPrefChange,
      onClearKnowledge: async () => {
        await refs.knowledgeService.clearAll();
      },
    });

    refs.chat = createChat({
      editor: refs.editor,
      getEditor: () => refs.editor,
      getContext: () => {
        const tab = activeTab();
        if (!tab) return null;
        return {
          path: tab.path,
          name: tab.name,
          doc: refs.editor.getValue(),
          selection: refs.editor.cm.getSelection(),
        };
      },
      getWorkspace: () => state.workspace,
      openSettings: (o) => ctx.openSettings(o),
      onVersionRecorded: recordVersion,
      knowledgeService: refs.knowledgeService,
      onOpenPath: (path, opts) => ctx.openPath(path, opts || {}),
      isPathDirty: (path) => state.tabs.some((t) => samePath(t.path, path) && t.dirty),
      onInsertAtCursor: (text) => {
        if (!text) return;
        if (!activeTab()) ctx.newFile();
        if (typeof refs.editor.insertAtCursor === 'function') refs.editor.insertAtCursor(text);
        else refs.editor.cm.replaceSelection(text);
        refs.editor.focus();
        ui.toast(trOr('chat.inserted', '已插入编辑器'));
      },
      onReplaceSelection: (text) => {
        if (!text) return;
        if (!activeTab()) ctx.newFile();
        if (typeof refs.editor.replaceSelectionOrInsert === 'function') refs.editor.replaceSelectionOrInsert(text);
        else refs.editor.cm.replaceSelection(text);
        refs.editor.focus();
        ui.toast(trOr('chat.replaced', '已替换选区'));
      },
      onManageKnowledge: () => {
        if (!prefs.sidebarVisible) {
          prefs.sidebarVisible = true;
          savePrefs();
          ctx.applyLayout();
        }
        ctx.selectPane('knowledge');
      },
    });
    refs.chat.setRefresh(() => refs.editor && refs.editor.refresh());
    refs.chat.init();
    refs.knowledgeService.refresh().catch(() => {});

    refs.historyPanel = createHistoryPanel({
      editor: refs.editor,
      getDocKey: () => versionDocKey(),
      getDoc: () => refs.editor.getValue(),
      isEnabled: () => !!prefs.historyEnabled,
    });

    $('editor-pane').appendChild($('findbar'));
    refs.findByCtl = setupFind();
  }

  return {
    versionDocKey,
    recordVersion,
    askAgentAboutSelection,
    setupFind,
    initPanels,
  };
}
