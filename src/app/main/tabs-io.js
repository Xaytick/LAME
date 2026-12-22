// 标签页管理、文件打开/保存/导出、自动保存、未保存退出守卫、会话持久化、工作区切换与外部变更检测。
import * as ipc from '../ipc.js';
import {
  prefs,
  pushRecent,
  pushClosedTab,
  popClosedTab,
} from '../store.js';
import * as ui from '../ui.js';
import { t as tr } from '../i18n.js';

import { createConflicts } from '../safety/conflict-modal.js';
import { createTabSession } from './tab-session.js';

export function createTabsIo(ctx, files = ipc) {
  const sessionIO = createTabSession(ctx, files);
  const { setWorkspace, saveSessionNow, flushSessionNow } = sessionIO;
  const conflicts = createConflicts(ctx, files);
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
      conflict: null,
      revision: 0,
      editOrigin: null,
    };
    state.tabs.push(tab);
    if (dirty || (!path && doc && !isWelcome)) ctx.drafts?.scheduleSnapshot(tab);
    return tab;
  }

  function updateTabDocument(tabId, doc, origin) {
    const tab = state.tabs.find(t => t.id === tabId);
    if (!tab) return;
    const wasDirty = tab.dirty;
    tab.revision++;
    tab.editOrigin = origin;
    tab.doc = doc;
    tab.dirty = doc !== tab.savedDoc;
    ctx.drafts?.scheduleSnapshot(tab);
    if (wasDirty !== tab.dirty || tabId !== state.activeId) renderTabs();
    saveSessionNow();
    scheduleAutoSave(tab);
    if (tabId === state.activeId) {
      ctx.updateStatusbar();
      ctx.scheduleRender(false);
    }
  }

  function renderTabs() {
    refs.tabs.render(state.tabs, state.activeId);
    ctx.conflictUI?.sync();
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

  async function createFromTemplate({ title = '', filename = '', content = '' } = {}) {
    const rawName = String(filename || '').trim();
    const rawTitle = String(title || '').trim();
    const name = rawName || (rawTitle ? (/\.md$/i.test(rawTitle) ? rawTitle : `${rawTitle}.md`) : undefined);
    const doc = typeof content === 'string' ? content : '';
    const tab = createTab({ path: null, name, doc, savedDoc: '', dirty: true });
    await activateTab(tab.id);
    if (refs.editor && typeof refs.editor.focus === 'function') refs.editor.focus();
    ctx.updateStatusbar();
    ctx.updateBreadcrumb();
    return tab;
  }

  async function saveTab(tab = activeTab(), { as = false, closing = false, conflict, revision } = {}) {
    if (!tab) return false;
    const original = tab.path;
    try {
      const selected = !original || as
        ? await files.pickSavePath(original || tab.name, [{ name: 'Markdown', extensions: ['md', 'markdown'] }])
        : original;
      if (!selected) return false;
      return await ctx.enqueue(tab.id, async () => {
        if (!state.tabs.includes(tab) || tab.path !== original) throw new Error(tr('auto.stale'));
        if (state.tabs.some(t => t !== tab && samePath(t.path, selected))) throw new Error(tr('auto.inUse'));
        refs.editor.flushPending(tab.id);
        if (conflict && (tab.conflict !== conflict || tab.revision !== revision)) return false;
        if (original && samePath(original, selected)) {
          if (as && tab.conflict) throw new Error(tr('safety.chooseCopy'));
          const ready = await conflicts.inspect(tab, !!conflict);
          if (conflict) {
            if (tab.conflict !== conflict || tab.revision !== revision) return false;
          } else if (!ready) {
            if (tab.conflict) ctx.conflictUI?.open(tab);
            return state.tabs.includes(tab) && !tab.conflict && !tab.dirty;
          }
        }
        return persist(tab, selected, closing ? 'close' : as || !original ? 'saveAs' : 'save');
      });
    } catch (error) {
      ui.toast(ipc.describeError(error), { error: true });
      return false;
    }
  }

  async function dispatchSaved(bound) {
    if (bound.origin === 'autosave' && !ctx.automation.hasAutoSaveRules()) return;
    await ctx.automation.onDocumentSaved(bound);
  }

  async function persist(tab, path, origin) {
    const prevPath = tab.path;
    const oldKey = ctx.versionDocKey(tab);
    const { revision, doc: snapshot } = tab;
    const { workspaceSeq, workspace: workspaceKey } = state;
    if (tab.conflict?.kind === 'deleted' && samePath(path, prevPath)) await files.createFileExclusive(path, snapshot);
    else await files.writeFile(path, snapshot);
    tab.path = path;
    tab.name = basename(path);
    tab.isWelcome = false;
    tab.savedDoc = snapshot;
    tab.dirty = tab.doc !== snapshot;
    if (!tab.dirty) cancelAutoSave(tab.id);
    const meta = await files.fileMeta(path);
    if (!meta) throw new Error(tr('auto.stale'));
    tab.mtime = meta.mtime;
    tab.conflict = null;
    ctx.conflictUI?.sync();
    await ctx.drafts?.scheduleSnapshot(tab);
    saveSessionNow();
    if (prevPath !== path && oldKey) {
      await files.historyRename(oldKey, ctx.versionDocKey(tab));
      refs.historyPanel?.invalidate();
    }
    refs.knowledgeService?.syncAffectedPath(path);
    renderTabs();
    ctx.updateStatusbar();
    if (origin === 'autosave') {
      if (!tab.dirty && tab.id === state.activeId) showSavedHint();
    } else {
      if (tab.id === state.activeId) {
        refs.editor.setModeForPath(path);
        refs.editor.redecorate();
        refs.tree.setActive(path);
      }
      pushRecent(path);
      ctx.updateBreadcrumb();
      if (state.workspace && inPath(path, state.workspace)) refs.tree.refresh();
      refs.quickopen?.invalidate();
      saveSessionNow();
      ui.toast(tr('saved'));
    }
    if (tab.dirty && prefs.autoSave) scheduleAutoSave(tab);
    if (origin !== 'close' && !tab.closing && workspaceSeq === state.workspaceSeq && state.tabs.includes(tab)) {
      const bound = Object.freeze({ workspaceKey, workspaceSeq, tabId: tab.id, path, revision, mtime: meta.mtime, origin, snapshot });
      // 不等待同一提交队列，也不把规则失败误报为保存失败。
      void dispatchSaved(bound).catch(error => ui.toast(ipc.describeError(error), { error: true }));
    }
    return origin !== 'close' || !tab.dirty;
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

  async function autoSaveTab(tab, expectedDoc, revision = tab?.revision, origin = tab?.editOrigin) {
    if (!tab || origin?.type === 'automation') return false;
    try {
      return await ctx.enqueue(tab.id, async () => {
        const current = () => !tab.closing && state.tabs.includes(tab) && tab.path && tab.dirty && tab.doc === expectedDoc && tab.revision === revision;
        if (!current()) return false;
        // Same check as checkExternalChanges, already holding this tab's queue.
        if (!await conflicts.inspect(tab) || !current()) return false;
        return persist(tab, tab.path, 'autosave');
      });
    } catch (error) {
      ui.toast(ipc.describeError(error), { error: true });
      return false;
    }
  }

  function scheduleAutoSave(tab = activeTab()) {
    if (!prefs.autoSave || !tab || !tab.path || !tab.dirty || tab.conflict) return;
    const prev = autoSaveTimers.get(tab.id);
    if (prev) clearTimeout(prev.timer);
    const nextSeq = (prev ? prev.seq : 0) + 1;
    const { doc: expectedDoc, revision, editOrigin } = tab;
    if (editOrigin?.type === 'automation') {
      autoSaveTimers.delete(tab.id);
      return;
    }
    const timer = setTimeout(() => {
      const cur = autoSaveTimers.get(tab.id);
      if (cur && cur.seq === nextSeq) {
        autoSaveTimers.delete(tab.id);
        void autoSaveTab(tab, expectedDoc, revision, editOrigin);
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

    const choice = await ui.choiceDialog({
      title: tr('close.unsavedTitle'), message,
      buttons: [
        { id: 'cancel', label: tr('close.cancel'), variant: 'ghost' },
        { id: 'discard', label: tr('close.discard'), variant: 'danger' },
        { id: 'save', label: tr(single ? 'close.save' : 'close.saveAll'), variant: 'primary' },
      ],
    });
    if (choice !== 'save' && choice !== 'discard') return 'cancel';
    if (choice === 'discard') return 'proceed';

    for (const t of dirtyTabs) {
      const ok = await saveTab(t, { closing: true });
      if (!ok) return 'cancel';
    }
    return 'proceed';
  }

  async function removeTabsBatch(idsToRemove, keepId = null) {
    const removeSet = new Set(idsToRemove);
    if (!removeSet.size) return;

    if (ctx.drafts) await Promise.all(state.tabs.filter(t => removeSet.has(t.id)).map(t => ctx.drafts.clearDraft(t)));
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

  async function guardClose(targets, finish) {
    if (targets.some(tab => tab.closing)) return false;
    for (const tab of targets) tab.closing = true;
    try {
      // 等待已启动的写入，阻止排在关闭后的自动化确认继续提交。
      await Promise.all(targets.map(tab => ctx.enqueue(tab.id, () => refs.editor.flushPending(tab.id))));
      if (await confirmUnsavedTabs(targets) !== 'proceed') return false;
      await finish();
      return true;
    } finally {
      for (const tab of targets) {
        tab.closing = false;
        if (state.tabs.includes(tab) && tab.dirty && !state.allowWindowClose) scheduleAutoSave(tab);
      }
    }
  }

  async function closeTab(id) {
    const tab = state.tabs.find(t => t.id === id);
    return tab ? guardClose([tab], () => removeTabsBatch([id])) : false;
  }

  async function closeMultipleTabs(targets, keepId = null) {
    const toClose = targets.filter(t => t.id !== keepId);
    return !toClose.length || guardClose(toClose, () => removeTabsBatch(toClose.map(t => t.id), keepId));
  }

  async function requestAppExit({ quit = false } = {}) {
    if (state.closeInProgress) return false;
    state.closeInProgress = true;
    try {
      return await guardClose(state.tabs.slice(), async () => {
        flushSessionNow();
        if (ctx.drafts) {
          const revisions = new Map(state.tabs.map(tab => [tab, tab.revision]));
          await ctx.drafts.flushAll(state.tabs);
          if (state.tabs.some(tab => revisions.get(tab) !== tab.revision)) throw new Error(tr('auto.stale'));
          await ctx.drafts.markCleanExit();
        }
        state.allowWindowClose = true;
        if (quit) await files.quitApp();
        else await files.windowAction('destroy');
      });
    } catch (error) {
      const restart = state.allowWindowClose;
      state.allowWindowClose = false;
      if (restart) await ctx.drafts?.resume();
      ui.toast(ipc.describeError(error), { error: true });
      return false;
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

  return {
    ...sessionIO, conflicts, checkExternalChanges: conflicts.checkExternalChanges,
    createTab,
    updateTabDocument,
    renderTabs,
    activateTab,
    openPath,
    newFile,
    createFromTemplate,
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
  };
}
