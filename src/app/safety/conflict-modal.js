import { buildDiffView } from '../diff-view.js';
import { t as tr } from '../i18n.js';
import { prefs } from '../store.js';
import { toast } from '../ui.js';
import { describeError } from '../ipc.js';

const report = error => toast(describeError(error), { error: true });

export function createConflicts(ctx, files) {
  const { state, refs, activeTab } = ctx;

  async function applyDisk(tab, doc, mtime) {
    const changed = tab.doc !== doc;
    Object.assign(tab, { doc, savedDoc: doc, dirty: false, mtime, conflict: null });
    if (changed) {
      tab.revision++;
      tab.editOrigin = null;
      refs.editor.reloadTab(tab.id, doc);
      if (tab === activeTab()) ctx.scheduleRender(true);
    }
    ctx.cancelAutoSave(tab.id);
    await ctx.drafts?.scheduleSnapshot(tab);
    ctx.renderTabs();
    ctx.updateStatusbar();
    ctx.saveSessionNow();
  }

  // Called only inside the tab's commit queue, including from save/autosave.
  async function inspect(tab, force = false) {
    const { path } = tab;
    const current = () => state.tabs.includes(tab) && tab.path === path;
    if (!path || !current()) return false;
    const meta = await files.fileMeta(path);
    if (!current()) return false;
    if (meta && meta.mtime === tab.mtime && !tab.conflict && !force) return true;
    const diskContent = meta ? await files.readFile(path) : null;
    if (!current()) return false;
    refs.editor.flushPending(tab.id);
    if (meta && (diskContent === tab.doc || (!tab.dirty && !tab.conflict))) {
      const changed = diskContent !== tab.doc;
      await applyDisk(tab, diskContent, meta.mtime);
      if (changed) toast(tr('main.reloaded', { n: tab.name }));
      return false;
    }

    const diskMtime = meta?.mtime ?? null;
    if (tab.conflict?.diskMtime === diskMtime && tab.conflict.diskContent === diskContent) return false;
    const kind = meta ? 'modified' : 'deleted';
    tab.conflict = { kind, diskMtime, diskContent, detectedAt: Date.now() };
    ctx.cancelAutoSave(tab.id);
    if (!meta) {
      ctx.drafts?.scheduleSnapshot(tab);
      ctx.saveSessionNow();
    }
    ctx.conflictUI?.sync();
    if (tab === activeTab()) ctx.conflictUI?.open(tab);
    else toast(tr(`safety.${kind}`, { n: tab.name }), { duration: 6500,
      action: { label: tr('safety.resolve'), onClick: async () => {
        if (!tab.conflict || !state.tabs.includes(tab)) return;
        await ctx.activateTab(tab.id);
        ctx.conflictUI.open(tab);
      } },
    });
    return false;
  }

  async function checkExternalChanges(tabs = state.tabs.slice()) {
    for (const tab of tabs) {
      try {
        await ctx.enqueue(tab.id, () => inspect(tab));
      } catch (error) {
        report(error);
      }
    }
  }

  async function resolve(tab, conflict, revision, action) {
    const valid = () => state.tabs.includes(tab) && tab.conflict === conflict && tab.revision === revision;
    if (!valid() || action === 'dismiss') return false;
    if (action === 'as') return ctx.saveTab(tab, { as: true, conflict, revision });
    if (action === 'keep' || action === 'recreate') return ctx.saveTab(tab, { conflict, revision });
    return ctx.enqueue(tab.id, async () => {
      refs.editor.flushPending(tab.id);
      if (!valid()) return false;
      if (action === 'close' && conflict.kind === 'deleted') {
        await ctx.removeTabsBatch([tab.id]);
        return true;
      }
      if (action !== 'reload' || conflict.kind !== 'modified') throw new Error(action);
      if (prefs.historyEnabled) {
        try {
          await files.historyRecord(ctx.versionDocKey(tab), tab.doc, tr('safety.beforeReload'), { source: 'external-reload' });
          refs.historyPanel?.invalidate();
        } catch (error) {
          report(error);
        }
      }
      await inspect(tab, true);
      if (!valid()) return false;
      await applyDisk(tab, conflict.diskContent, conflict.diskMtime);
      return true;
    });
  }

  return { inspect, checkExternalChanges, resolve };
}

export function createConflictModal(ctx) {
  const { $, activeTab } = ctx;
  const banner = $('conflict-banner');
  const dialog = $('conflict-modal');
  const preview = $('conflict-preview');
  let shown;
  function sync() {
    const tab = activeTab();
    banner.classList.toggle('hidden', !tab?.conflict);
    if (tab?.conflict) $('conflict-message').textContent = tr(`safety.${tab.conflict.kind}`, { n: tab.name });
    if (dialog.open && (tab !== shown || !tab?.conflict)) dialog.close();
  }
  function open(tab) {
    if (!tab?.conflict || tab !== activeTab() || $('recovery-modal').open) return;
    shown = tab;
    const { conflict, revision } = tab;
    const { diskContent, kind } = conflict;
    $('conflict-title').textContent = tr(`safety.${kind}`, { n: tab.name });
    const deleted = kind === 'deleted';
    const count = text => text.split('\n').length;
    $('conflict-stats').textContent = deleted ? tr('safety.deletedHelp') :
      tr('safety.versions', { local: count(tab.doc), disk: count(diskContent) });
    if (deleted) preview.textContent = tab.doc;
    else preview.replaceChildren(buildDiffView(tab.doc, diskContent, { readOnly: true }).node);
    for (const button of dialog.querySelectorAll('button')) {
      button.classList.toggle('hidden', !!button.dataset.kind && button.dataset.kind !== kind);
      button.onclick = () => {
        dialog.close();
        ctx.conflicts.resolve(tab, conflict, revision, button.dataset.action).catch(report);
      };
    }
    if (!dialog.open) dialog.showModal();
  }
  dialog.addEventListener('close', () => {
    if (!dialog.open) { shown = null; preview.replaceChildren(); }
  });
  $('conflict-resolve').onclick = () => open(activeTab());
  return { sync, open };
}
