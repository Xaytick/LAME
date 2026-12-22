import { session, saveSession, flushSession, pushRecentWorkspace } from '../store.js';
import * as ui from '../ui.js';
import { t as tr } from '../i18n.js';
import { describeError } from '../ipc.js';

export function createTabSession(ctx, ipc) {
  const { state, refs, $, basename, trOr } = ctx;
  /* ================================================================= 工作区与会话 */
  async function setWorkspace(dir) {
    state.workspaceSeq++;
    state.workspace = dir;
    refs.chat?.automations.workspaceChanged();
    refs.chat?.refreshContext();
    if (dir) {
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
        dirty: t.dirty || t.conflict?.kind === 'deleted',
        mtime: t.mtime,
        // 保留空字符串 doc（如清空脏文件）与未命名草稿；干净有路径文件不重复存 doc 省空间
        doc: t.dirty || !t.path || t.conflict ? t.doc : undefined,
      })),
    };
  }

  function saveSessionNow() {
    saveSession(buildSessionPayload());
  }

  function flushSessionNow() {
    const payload = buildSessionPayload();
    return flushSession(payload);
  }

  async function restoreSession() {
    const saved = session.tabs || [];
    let maxUntitledNum = 0;
    for (const entry of saved) {
      if (entry.path) {
        try {
          const meta = await ipc.fileMeta(entry.path);
          if (!meta && entry.doc === undefined) continue;
          const content = meta ? await ipc.readFile(entry.path) : '';
          // P0 修复：使用 entry.doc !== undefined，保证清空后的脏文件 ("") 也能恢复而不丢失编辑
          const hasSavedBuffer = entry.doc !== undefined && (entry.dirty || entry.doc !== '');
          const doc = hasSavedBuffer ? entry.doc : content;
          const tab = ctx.createTab({
            path: entry.path,
            name: entry.name,
            doc,
            savedDoc: content,
            dirty: doc !== content,
          });
          tab.mtime = hasSavedBuffer && entry.mtime !== undefined ? entry.mtime : meta?.mtime ?? 0;
          if (!meta) tab.dirty = true;
        } catch (error) { ui.toast(describeError(error), { error: true }); }
      } else if (entry.doc !== undefined && entry.doc !== '') {
        const m = String(entry.name || '').match(/(\d+)\s*$/);
        if (m) maxUntitledNum = Math.max(maxUntitledNum, parseInt(m[1], 10));
        // P0 修复：非空未命名标签恢复后标记 dirty: true，避免 ⌘W 静默丢弃草稿
        ctx.createTab({ name: entry.name, doc: entry.doc, savedDoc: '', dirty: true });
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
    ctx.renderTabs();
    if (state.tabs.length) {
      const idx = Math.min(session.activeIndex || 0, state.tabs.length - 1);
      await ctx.activateTab(state.tabs[idx].id);
    } else {
      ctx.updateStatusbar();
      ctx.updateBreadcrumb();
    }
  }

  /* ================================================================= 文件选择器与外部变更 */
  async function pickAndOpen() {
    const files = await ipc.pickFiles();
    for (const f of files) await ctx.openPath(f);
  }

  async function pickFolderAndOpen() {
    const dir = await ipc.pickFolder();
    if (dir) await setWorkspace(dir);
  }

  function switchTabByOffset(delta) {
    if (state.tabs.length < 2) return;
    const idx = state.tabs.findIndex((t) => t.id === state.activeId);
    const next = (idx + delta + state.tabs.length) % state.tabs.length;
    ctx.activateTab(state.tabs[next].id);
  }

  function switchTabByIndex(oneBased) {
    const idx = oneBased - 1;
    if (idx >= 0 && idx < state.tabs.length) {
      ctx.activateTab(state.tabs[idx].id);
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
    ctx.renderTabs();
    saveSessionNow();
  }

  return { switchTabByOffset, switchTabByIndex, reorderTabs,
    setWorkspace, buildSessionPayload, saveSessionNow, flushSessionNow, restoreSession, pickAndOpen, pickFolderAndOpen };
}
