// 标签页管理、文件打开/保存/导出、自动保存、未保存退出守卫、会话持久化、工作区切换与外部变更检测。
import * as ipc from '../ipc.js';
import {
  prefs,
  session,
  saveSession,
  flushSession,
  pushRecent,
  pushRecentWorkspace,
  pushClosedTab,
  popClosedTab,
} from '../store.js';
import * as ui from '../ui.js';
import { t as tr } from '../i18n.js';

export function createTabsIo(ctx) {
  const { state, refs, $, basename, trOr, uid, activeTab, samePath, inPath } = ctx;

  /* ================================================================= 标签 */
  function createTab({ path = null, name, doc = '', savedDoc, dirty = false, isWelcome = false }) {
    const tab = {
      id: uid(),
      path,
      name: name || (path ? basename(path) : tr('untitledDoc', { n: state.untitledSeq++ })),
      doc,
      savedDoc: savedDoc !== undefined ? savedDoc : doc,
      dirty: !!dirty,
      isWelcome: !!isWelcome,
      cursor: null,
      mtime: 0,
      warnedExternalMtime: 0,
    };
    state.tabs.push(tab);
    return tab;
  }

  function renderTabs() {
    refs.tabs.render(state.tabs, state.activeId);
    ctx.updateEmpty();
  }

  async function activateTab(id, { line = 0, col = 0, matchLen = 0, anchor = '' } = {}) {
    const tab = state.tabs.find((t) => t.id === id);
    if (!tab) return;
    const prev = activeTab();
    if (prev && prev.id !== id) prev.cursor = refs.editor.cm.getCursor();
    state.activeId = id;
    state.activeHeading = null;
    if (refs.selectionToolbar) refs.selectionToolbar.hide();

    // P0 修复：通过每标签独立 EditorState 池切换，隔离撤销栈且不触发虚假 onChange / 自动保存
    refs.editor.switchTab(tab.id, tab.doc, tab.cursor);
    refs.editor.setModeForPath(tab.path || 'untitled.md');
    refs.editor.redecorate();
    if (refs.findByCtl && typeof refs.findByCtl.onTabSwitch === 'function') {
      refs.findByCtl.onTabSwitch();
    } else {
      refs.editor.find.clear();
    }

    renderTabs();
    ctx.updateStatusbar();
    ctx.updateBreadcrumb();
    if (refs.chat) refs.chat.refreshContext();
    refs.tree.setActive(tab.path);

    if (line > 0) {
      ctx.lockSyncFrom('editor', 160);
      if (col > 0 && matchLen > 0 && typeof refs.editor.selectMatchAt === 'function') {
        refs.editor.selectMatchAt(line, col, matchLen);
      } else {
        refs.editor.scrollToLine(line);
      }
    }

    await ctx.scheduleRender(true, { jumpLine: line, jumpAnchor: anchor });
    saveSessionNow();
    if (prefs.viewMode !== 'preview' || line > 0) refs.editor.focus();
  }

  async function openPath(path, { line = 0, col = 0, matchLen = 0, anchor = '', viewMode = '' } = {}) {
    if (!path) return;
    let targetPath = String(path);
    let targetAnchor = anchor || '';
    if (!targetAnchor && /\.(md|markdown|mdown|mkd)#.+$/i.test(targetPath)) {
      const hashIdx = targetPath.indexOf('#');
      targetAnchor = targetPath.slice(hashIdx + 1);
      targetPath = targetPath.slice(0, hashIdx);
    }
    try {
      if (await ipc.isDirectory(targetPath)) {
        await setWorkspace(targetPath);
        return;
      }
      if (viewMode === 'split' && prefs.viewMode !== 'split') {
        ctx.setViewMode('split');
      } else if (viewMode === 'editor' && prefs.viewMode === 'preview') {
        ctx.setViewMode('editor');
      }
      const existing = state.tabs.find((t) => samePath(t.path, targetPath));
      if (existing) {
        await activateTab(existing.id, { line, col, matchLen, anchor: targetAnchor });
        if (viewMode === 'editor') refs.editor.focus();
        return;
      }
      const content = await ipc.readFile(targetPath);
      const meta = await ipc.fileMeta(targetPath);
      const tab = createTab({ path: targetPath, name: basename(targetPath), doc: content });
      tab.mtime = meta ? meta.mtime : 0;
      await activateTab(tab.id, { line, col, matchLen, anchor: targetAnchor });
      if (viewMode === 'editor') refs.editor.focus();
      pushRecent(targetPath);
    } catch (e) {
      ui.toast(ipc.describeError(e), { error: true });
    }
  }

  function newFile() {
    const tab = createTab({ doc: '' });
    activateTab(tab.id);
    renderTabs();
  }

  async function saveTab(tab = activeTab(), { as = false } = {}) {
    if (!tab) return false;
    let path = tab.path;
    const prevPath = tab.path;
    const prevDocKey = ctx.versionDocKey(tab);
    try {
      if (!path || as) {
        const suggested = path || `${tab.name}`;
        path = await ipc.pickSavePath(suggested, [{ name: 'Markdown', extensions: ['md', 'markdown'] }]);
        if (!path) return false;
      }
      // P0 修复：写入前快照 doc，避免写入异步期间继续输入被错误清为 clean
      const snapshot = tab.doc;
      await ipc.writeFile(path, snapshot);

      // 若 Save As 目标路径已被另一个打开标签占用，合并关闭旧重复标签避免双标签互写覆盖
      const dupIdx = state.tabs.findIndex((t) => t.id !== tab.id && samePath(t.path, path));
      if (dupIdx >= 0) {
        const dup = state.tabs[dupIdx];
        cancelAutoSave(dup.id);
        refs.editor.closeTab(dup.id);
        state.tabs.splice(dupIdx, 1);
      }

      tab.path = path;
      tab.name = basename(path);
      tab.isWelcome = false;
      tab.savedDoc = snapshot;
      tab.dirty = tab.doc !== snapshot;
      const meta = await ipc.fileMeta(path).catch(() => null);
      tab.mtime = meta ? meta.mtime : 0;
      tab.warnedExternalMtime = 0;

      if (prevPath !== path && prevDocKey && typeof ipc.historyRename === 'function') {
        ipc.historyRename(prevDocKey, ctx.versionDocKey(tab)).catch(() => {});
      }
      if (tab.id === state.activeId) {
        refs.editor.setModeForPath(path);
        refs.editor.redecorate();
      }
      if (refs.knowledgeService) refs.knowledgeService.syncAffectedPath(path);
      pushRecent(path);
      renderTabs();
      ctx.updateStatusbar();
      ctx.updateBreadcrumb();
      refs.tree.setActive(path);
      if (state.workspace && inPath(path, state.workspace)) refs.tree.refresh();
      if (refs.quickopen) refs.quickopen.invalidate();
      saveSessionNow();

      if (!tab.dirty) {
        cancelAutoSave(tab.id);
      } else if (prefs.autoSave) {
        scheduleAutoSave(tab);
      }
      ui.toast(tr('saved'));
      return true;
    } catch (e) {
      ui.toast(ipc.describeError(e), { error: true });
      return false;
    }
  }

  /* ================================================================= 自动保存（每标签独立定时器） */
  const autoSaveTimers = new Map(); // tabId -> { timer, seq }

  function cancelAutoSave(tabId) {
    const entry = autoSaveTimers.get(tabId);
    if (entry) {
      clearTimeout(entry.timer);
      autoSaveTimers.delete(tabId);
    }
  }

  function cancelAllAutoSaves() {
    for (const entry of autoSaveTimers.values()) clearTimeout(entry.timer);
    autoSaveTimers.clear();
  }

  async function autoSaveTab(tab, expectedDoc) {
    if (!tab || !state.tabs.includes(tab) || !tab.path || !tab.dirty || tab.doc !== expectedDoc) return;
    try {
      const meta = await ipc.fileMeta(tab.path).catch(() => null);
      if (meta && tab.mtime && meta.mtime !== tab.mtime) return;
    } catch (_) {}
    try {
      const snapshot = tab.doc;
      await ipc.writeFile(tab.path, snapshot);
      // P0 修复：无论写入期间是否又有新键入，先同步 mtime 与 savedDoc，避免 350ms 后误报外部修改
      const m = await ipc.fileMeta(tab.path).catch(() => null);
      tab.mtime = m ? m.mtime : tab.mtime;
      tab.warnedExternalMtime = 0;
      tab.savedDoc = snapshot;
      tab.dirty = tab.doc !== snapshot;
      if (refs.knowledgeService) refs.knowledgeService.syncAffectedPath(tab.path);
      renderTabs();
      ctx.updateStatusbar();
      if (tab.dirty) {
        if (prefs.autoSave) scheduleAutoSave(tab);
      } else if (tab.id === state.activeId) {
        showSavedHint();
      }
    } catch (e) {
      console.warn('自动保存失败:', e);
    }
  }

  function scheduleAutoSave(tab = activeTab()) {
    if (!prefs.autoSave || !tab || !tab.path || !tab.dirty) return;
    const prev = autoSaveTimers.get(tab.id);
    if (prev) clearTimeout(prev.timer);
    const nextSeq = (prev ? prev.seq : 0) + 1;
    const expectedDoc = tab.doc;
    const timer = setTimeout(() => {
      const cur = autoSaveTimers.get(tab.id);
      if (cur && cur.seq === nextSeq) {
        autoSaveTimers.delete(tab.id);
        autoSaveTab(tab, expectedDoc);
      }
    }, 1500);
    autoSaveTimers.set(tab.id, { timer, seq: nextSeq });
  }

  let savedHintTimer = null;
  function showSavedHint() {
    const el = $('sb-dirty') || $('sb-saved');
    if (!el) return;
    el.textContent = tr('status.autoSaved');
    el.classList.remove('hidden');
    el.classList.remove('dirty');
    clearTimeout(savedHintTimer);
    savedHintTimer = setTimeout(() => {
      el.textContent = tr('status.dirty');
      el.classList.add('dirty');
      ctx.updateStatusbar();
    }, 1600);
  }

  /* ================================================================= 未保存保护与退出守卫 */
  async function confirmUnsavedTabs(targetTabs) {
    const dirtyTabs = (targetTabs || []).filter((t) => t && t.dirty);
    if (!dirtyTabs.length) return 'proceed';

    const single = dirtyTabs.length === 1;
    const message = single
      ? trOr('close.unsavedSingle', `“${dirtyTabs[0].name}”有未保存的更改，关闭前是否保存？`, { name: dirtyTabs[0].name })
      : trOr('close.unsavedMulti', `有 ${dirtyTabs.length} 个文档包含未保存的更改，关闭前是否保存？`, { n: dirtyTabs.length });

    let choice = null;
    if (typeof ui.choiceDialog === 'function') {
      choice = await ui.choiceDialog({
        title: trOr('close.unsavedTitle', '未保存的更改'),
        message,
        buttons: [
          { id: 'cancel', label: trOr('close.cancel', '取消'), variant: 'ghost' },
          { id: 'discard', label: trOr('close.discard', '不保存'), variant: 'danger' },
          {
            id: 'save',
            label: single ? trOr('close.save', '保存') : trOr('close.saveAll', '全部保存'),
            variant: 'primary',
          },
        ],
      });
    } else {
      const ok = await ipc.confirmDialog(message, { title: tr('main.closeTabTitle'), kind: 'warning' });
      choice = ok ? 'discard' : 'cancel';
    }

    if (choice !== 'save' && choice !== 'discard') return 'cancel';
    if (choice === 'discard') return 'proceed';

    for (const t of dirtyTabs) {
      const ok = await saveTab(t);
      if (!ok) return 'cancel';
    }
    return 'proceed';
  }

  async function removeTabsBatch(idsToRemove, keepId = null) {
    const removeSet = new Set(idsToRemove);
    if (!removeSet.size) return;

    const activeIdxBefore = state.tabs.findIndex((t) => t.id === state.activeId);
    const activeWasRemoved = removeSet.has(state.activeId);

    for (const tab of state.tabs) {
      if (!removeSet.has(tab.id)) continue;
      cancelAutoSave(tab.id);
      refs.editor.closeTab(tab.id);
      pushClosedTab({ path: tab.path, name: tab.name });
      if (!tab.path && tab.doc) {
        state.closedUntitledDocs.set(tab.name, tab.doc);
      }
    }

    state.tabs = state.tabs.filter((t) => !removeSet.has(t.id));

    if (keepId && state.tabs.some((t) => t.id === keepId)) {
      if (state.activeId !== keepId) {
        state.activeId = null;
        await activateTab(keepId);
      } else {
        renderTabs();
      }
    } else if (activeWasRemoved) {
      const next = state.tabs[Math.min(Math.max(0, activeIdxBefore), state.tabs.length - 1)];
      if (next) {
        state.activeId = null;
        await activateTab(next.id);
      } else {
        state.activeId = null;
        state.outline = [];
        state.activeHeading = null;
        state.previewStale = false;
        state.previewTabId = null;
        if (refs.selectionToolbar) refs.selectionToolbar.hide();
        refs.editor.clearActive();
        if (refs.findByCtl && typeof refs.findByCtl.onTabSwitch === 'function') refs.findByCtl.onTabSwitch();
        $('preview').innerHTML = '';
        ctx.buildOutline([]);
        renderTabs();
        ctx.updateStatusbar();
        ctx.updateBreadcrumb();
      }
    } else {
      renderTabs();
    }
    saveSessionNow();
  }

  async function closeTab(id) {
    const tab = state.tabs.find((t) => t.id === id);
    if (!tab) return false;
    const decision = await confirmUnsavedTabs([tab]);
    if (decision !== 'proceed') return false;
    await removeTabsBatch([id]);
    return true;
  }

  async function closeMultipleTabs(targets, keepId = null) {
    const toClose = (targets || []).filter((t) => !(keepId && t.id === keepId));
    if (!toClose.length) return false;
    const decision = await confirmUnsavedTabs(toClose);
    if (decision !== 'proceed') return false;
    await removeTabsBatch(toClose.map((t) => t.id), keepId);
    return true;
  }

  async function requestAppExit({ quit = false } = {}) {
    if (state.closeInProgress) return false;
    state.closeInProgress = true;
    try {
      const decision = await confirmUnsavedTabs(state.tabs);
      if (decision !== 'proceed') {
        state.allowWindowClose = false;
        return false;
      }
      flushSessionNow();
      state.allowWindowClose = true;
      if (quit) {
        await ipc.quitApp().catch(() => {});
      } else {
        try {
          await ipc.windowAction('destroy');
        } catch (_) {
          try {
            await ipc.getCurrentWindow().destroy();
          } catch (__) {
            await ipc.quitApp().catch(() => {});
          }
        }
      }
      return true;
    } finally {
      state.closeInProgress = false;
    }
  }

  async function reopenClosedTab() {
    const entry = popClosedTab();
    if (!entry) return;
    if (entry.path) {
      await openPath(entry.path);
      return;
    }
    const doc = state.closedUntitledDocs.get(entry.name) || '';
    state.closedUntitledDocs.delete(entry.name);
    // 非空未命名恢复后保持 dirty: true，避免 ⌘W 静默丢弃
    const tab = createTab({ name: entry.name, doc, savedDoc: '', dirty: Boolean(doc) });
    await activateTab(tab.id);
    renderTabs();
  }

  function switchTabByOffset(delta) {
    if (state.tabs.length < 2) return;
    const idx = state.tabs.findIndex((t) => t.id === state.activeId);
    const next = (idx + delta + state.tabs.length) % state.tabs.length;
    activateTab(state.tabs[next].id);
  }

  function switchTabByIndex(oneBased) {
    const idx = oneBased - 1;
    if (idx >= 0 && idx < state.tabs.length) {
      activateTab(state.tabs[idx].id);
    }
  }

  function reorderTabs(fromId, toId, insertAfter = false) {
    const from = state.tabs.findIndex((t) => t.id === fromId);
    let to = state.tabs.findIndex((t) => t.id === toId);
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = state.tabs.splice(from, 1);
    to = state.tabs.findIndex((t) => t.id === toId);
    if (to < 0) {
      state.tabs.push(moved);
    } else {
      state.tabs.splice(insertAfter ? to + 1 : to, 0, moved);
    }
    renderTabs();
    saveSessionNow();
  }

  /* ================================================================= 工作区与会话 */
  async function setWorkspace(dir) {
    state.workspace = dir;
    if (dir && typeof pushRecentWorkspace === 'function') {
      pushRecentWorkspace(dir);
    }
    const wsName = $('workspace-name');
    if (wsName) {
      wsName.classList.add('is-clickable');
      if (dir) {
        wsName.removeAttribute('data-i18n');
        wsName.textContent = basename(dir) || dir;
      } else {
        wsName.setAttribute('data-i18n', 'side.noFolder');
        wsName.textContent = tr('side.noFolder');
      }
      wsName.title = dir ? `${dir} — ${trOr('cmd.switchWorkspace', '切换工作区')}` : trOr('cmd.switchWorkspace', '切换工作区');
    }
    await refs.tree.setRoot(dir);
    if (refs.quickopen) refs.quickopen.invalidate();
    try {
      await ipc.stopWatch();
      if (dir) await ipc.watchFolder(dir);
    } catch (e) {
      console.warn('监听目录失败', e);
    }
    saveSessionNow();
    ctx.updateBreadcrumb();
    ctx.updateEmpty();
    if (refs.knowledgeService) refs.knowledgeService.onWorkspaceChange();
  }

  function buildSessionPayload() {
    return {
      workspace: state.workspace,
      activeIndex: Math.max(0, state.tabs.findIndex((t) => t.id === state.activeId)),
      tabs: state.tabs.map((t) => ({
        path: t.path,
        name: t.name,
        dirty: t.dirty,
        // 保留空字符串 doc（如清空脏文件）与未命名草稿；干净有路径文件不重复存 doc 省空间
        doc: t.dirty || !t.path ? t.doc : undefined,
      })),
    };
  }

  function saveSessionNow() {
    saveSession(buildSessionPayload());
  }

  function flushSessionNow() {
    const payload = buildSessionPayload();
    if (typeof flushSession === 'function') {
      flushSession(payload);
    } else {
      saveSession(payload);
    }
  }

  async function restoreSession() {
    const saved = session.tabs || [];
    let maxUntitledNum = 0;
    for (const entry of saved) {
      if (entry.path) {
        try {
          const content = await ipc.readFile(entry.path);
          const meta = await ipc.fileMeta(entry.path);
          // P0 修复：使用 entry.doc !== undefined，保证清空后的脏文件 ("") 也能恢复而不丢失编辑
          const hasSavedBuffer = entry.doc !== undefined && (entry.dirty || entry.doc !== '');
          const doc = hasSavedBuffer ? entry.doc : content;
          const tab = createTab({
            path: entry.path,
            name: entry.name,
            doc,
            savedDoc: content,
            dirty: doc !== content,
          });
          tab.mtime = meta ? meta.mtime : 0;
        } catch (_) {}
      } else if (entry.doc !== undefined && entry.doc !== '') {
        const m = String(entry.name || '').match(/(\d+)\s*$/);
        if (m) maxUntitledNum = Math.max(maxUntitledNum, parseInt(m[1], 10));
        // P0 修复：非空未命名标签恢复后标记 dirty: true，避免 ⌘W 静默丢弃草稿
        createTab({ name: entry.name, doc: entry.doc, savedDoc: '', dirty: true });
      }
    }
    if (maxUntitledNum >= state.untitledSeq) {
      state.untitledSeq = maxUntitledNum + 1;
    }
    if (state.workspace) await setWorkspace(state.workspace);
    else {
      const wsName = $('workspace-name');
      if (wsName) wsName.classList.add('is-clickable');
      await refs.tree.setRoot(null);
    }
    renderTabs();
    if (state.tabs.length) {
      const idx = Math.min(session.activeIndex || 0, state.tabs.length - 1);
      await activateTab(state.tabs[idx].id);
    } else {
      ctx.updateStatusbar();
      ctx.updateBreadcrumb();
    }
  }

  /* ================================================================= 文件选择器与外部变更 */
  async function pickAndOpen() {
    const files = await ipc.pickFiles();
    for (const f of files) await openPath(f);
  }

  async function pickFolderAndOpen() {
    const dir = await ipc.pickFolder();
    if (dir) await setWorkspace(dir);
  }

  async function checkExternalChanges() {
    for (const tab of state.tabs.slice()) {
      if (!tab.path) continue;
      const meta = await ipc.fileMeta(tab.path).catch(() => null);
      if (!meta) continue;
      if (meta.mtime === tab.mtime) continue;
      if (tab.dirty) {
        // P0 修复：脏标签绝不覆盖 tab.mtime，防止 autoSaveTab 冲突守卫失效并覆盖外部修改
        if (tab.warnedExternalMtime !== meta.mtime) {
          tab.warnedExternalMtime = meta.mtime;
          ui.toast(tr('main.externalModified', { n: tab.name }), { error: true, duration: 3200 });
        }
        continue;
      }
      try {
        const content = await ipc.readFile(tab.path);
        // P0 修复：异步读取后再次校验标签仍在且未被用户开始编辑，杜绝覆盖新键入内容
        if (!state.tabs.includes(tab)) continue;
        if (tab.dirty) {
          if (tab.warnedExternalMtime !== meta.mtime) {
            tab.warnedExternalMtime = meta.mtime;
            ui.toast(tr('main.externalModified', { n: tab.name }), { error: true, duration: 3200 });
          }
          continue;
        }
        tab.doc = content;
        tab.savedDoc = content;
        tab.mtime = meta.mtime;
        tab.warnedExternalMtime = 0;
        refs.editor.reloadTab(tab.id, content);
        if (tab.id === state.activeId) {
          ctx.scheduleRender(true);
          ctx.updateStatusbar();
        }
        ui.toast(tr('main.reloaded', { n: tab.name }));
      } catch (_) {}
    }
  }

  return {
    createTab,
    renderTabs,
    activateTab,
    openPath,
    newFile,
    saveTab,
    cancelAutoSave,
    cancelAllAutoSaves,
    autoSaveTab,
    scheduleAutoSave,
    showSavedHint,
    confirmUnsavedTabs,
    removeTabsBatch,
    closeTab,
    closeMultipleTabs,
    requestAppExit,
    reopenClosedTab,
    switchTabByOffset,
    switchTabByIndex,
    reorderTabs,
    setWorkspace,
    buildSessionPayload,
    saveSessionNow,
    flushSessionNow,
    restoreSession,
    pickAndOpen,
    pickFolderAndOpen,
    checkExternalChanges,
  };
}
