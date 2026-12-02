// 左侧边栏「知识库」管理面板：创建、授权来源、手动同步、进度取消与删除。
import * as ipc from './ipc.js';
import { promptDialog, toast } from './ui.js';
import { t as tr } from './i18n.js';

function statusText(status) {
  const map = {
    draft: tr('kb.statusDraft'),
    indexing: tr('kb.statusIndexing'),
    ready: tr('kb.statusReady'),
    partial: tr('kb.statusPartial'),
    failed: tr('kb.statusFailed'),
    cancelled: tr('kb.statusCancelled'),
  };
  return map[status] || status;
}

function scopeLabel(kind) {
  if (kind === 'workspace') return tr('kb.scopeWorkspace');
  if (kind === 'dir') return tr('kb.scopeDir');
  return tr('kb.scopeFile');
}

function progressText(p) {
  if (!p) return tr('kb.syncing');
  const labels = {
    discovering: tr('kb.progress.discovering'),
    reading: tr('kb.progress.reading'),
    publishing: tr('kb.progress.publishing'),
  };
  const label = labels[p.type] || p.type;
  return p.total > 0 ? `${label} ${p.done}/${p.total}` : label;
}

export function createKnowledgePanel({ container, newBtn, knowledgeService, getWorkspace, onBrowseBase }) {
  const progressMap = new Map(); // baseId -> { done, total, type }
  const reportMap = new Map(); // baseId -> SyncReport

  async function ensureDisclosureIfSelecting(baseId) {
    const selected = knowledgeService.getSelectedIds();
    if (selected.includes(baseId)) {
      knowledgeService.toggleBase(baseId);
      return;
    }
    if (!knowledgeService.isDisclosed()) {
      const ok = await ipc.confirmDialog(tr('kb.disclosureMsg'), {
        title: tr('kb.disclosureTitle'),
        kind: 'info',
      });
      if (!ok) return;
      knowledgeService.markDisclosed();
    }
    knowledgeService.toggleBase(baseId);
  }

  async function createNewBase(initialSources = []) {
    const name = await promptDialog(tr('kb.newPromptTitle'), {
      placeholder: tr('kb.newPromptPlaceholder'),
      value: initialSources.length && initialSources[0].kind === 'workspace'
        ? (getWorkspace()?.split(/[/\\]/).pop() || tr('kb.defaultName'))
        : '',
    });
    if (!name || !name.trim()) return;
    try {
      const created = await knowledgeService.createBase(name.trim(), initialSources);
      if (initialSources.length) {
        await runSync(created.id);
      }
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function runSync(baseId) {
    try {
      const report = await knowledgeService.sync(baseId);
      reportMap.set(baseId, report);
      if (report.status === 'cancelled') {
        toast(tr('kb.syncCancelled'));
      } else if (report.status === 'failed') {
        toast(tr('kb.syncFailed'), { error: true });
      } else if (report.status === 'partial') {
        toast(tr('kb.syncPartial', { s: report.skipped, f: report.failed }), { duration: 4000 });
      } else {
        toast(tr('kb.syncDone', { a: report.added, u: report.updated, r: report.removed }));
      }
      render();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function addFilesTo(baseId) {
    const paths = await ipc.pickAnyFiles();
    if (!paths.length) return;
    try {
      await knowledgeService.addSources(baseId, paths.map((p) => ({ kind: 'file', path: p })));
      await runSync(baseId);
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function addFolderTo(baseId) {
    const dir = await ipc.pickFolder();
    if (!dir) return;
    try {
      await knowledgeService.addSources(baseId, [{ kind: 'dir', path: dir }]);
      await runSync(baseId);
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function addWorkspaceTo(baseId) {
    const ws = getWorkspace();
    if (!ws) {
      toast(tr('kb.noWorkspace'), { error: true });
      return;
    }
    try {
      await knowledgeService.addSources(baseId, [{ kind: 'workspace', path: ws }]);
      await runSync(baseId);
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  function render() {
    if (!container) return;
    const { bases, selectedIds, activeOps } = knowledgeService.getState();
    container.innerHTML = '';

    const note = document.createElement('div');
    note.className = 'kb-note';
    note.textContent = tr('kb.readOnlyNote');
    container.appendChild(note);

    if (!bases.length) {
      const empty = document.createElement('div');
      empty.className = 'kb-empty';
      const p = document.createElement('div');
      p.textContent = tr('kb.empty');
      const actions = document.createElement('div');
      actions.className = 'kb-empty-actions';
      const createBtn = document.createElement('button');
      createBtn.className = 'btn ghost';
      createBtn.textContent = tr('kb.createBtn');
      createBtn.addEventListener('click', () => createNewBase());
      actions.appendChild(createBtn);
      if (getWorkspace()) {
        const wsBtn = document.createElement('button');
        wsBtn.className = 'btn ghost';
        wsBtn.textContent = tr('kb.createFromWorkspace');
        wsBtn.addEventListener('click', () => createNewBase([{ kind: 'workspace', path: getWorkspace() }]));
        actions.appendChild(wsBtn);
      }
      empty.append(p, actions);
      container.appendChild(empty);
      return;
    }

    for (const base of bases) {
      const card = document.createElement('div');
      card.className = 'kb-card' + (selectedIds.includes(base.id) ? ' active' : '');

      const head = document.createElement('div');
      head.className = 'kb-card-head';

      const isEnabled = !base.usageStatus || base.usageStatus === 'enabled';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = isEnabled && selectedIds.includes(base.id);
      chk.disabled = !isEnabled;
      chk.title = isEnabled ? tr('kb.useInChat') : tr(`kb.usage.${base.usageStatus}`);
      chk.addEventListener('change', (e) => {
        e.preventDefault();
        if (!isEnabled) return;
        chk.checked = selectedIds.includes(base.id);
        ensureDisclosureIfSelecting(base.id);
      });

      const title = document.createElement('span');
      title.className = 'kb-card-title';
      title.textContent = base.name;
      title.title = base.name;

      const opId = activeOps.get(base.id);
      const badge = document.createElement('span');
      badge.className = `kb-badge st-${opId ? 'indexing' : base.status}`;
      badge.textContent = opId ? tr('kb.statusIndexing') : statusText(base.status);

      head.append(chk, title, badge);
      card.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'kb-card-meta';
      meta.textContent = tr('kb.stats', {
        files: base.sourceCount || 0,
        chunks: base.chunkCount || 0,
        gen: base.generation || 0,
      });
      card.appendChild(meta);

      if (opId) {
        const prog = progressMap.get(base.id);
        const progRow = document.createElement('div');
        progRow.className = 'kb-progress';
        progRow.textContent = progressText(prog);
        card.appendChild(progRow);
      } else if (base.lastError) {
        const err = document.createElement('div');
        err.className = 'kb-error';
        err.textContent = base.lastError;
        card.appendChild(err);
      }

      const report = reportMap.get(base.id);
      if (report && (report.skipped > 0 || report.failed > 0)) {
        const warn = document.createElement('div');
        warn.className = 'kb-warn';
        warn.textContent = tr('kb.skippedSummary', { s: report.skipped, f: report.failed });
        card.appendChild(warn);
      }

      const toolbar = document.createElement('div');
      toolbar.className = 'kb-card-actions';

      if (opId) {
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'mini-btn';
        cancelBtn.textContent = tr('cancel');
        cancelBtn.addEventListener('click', () => knowledgeService.cancel(opId));
        toolbar.appendChild(cancelBtn);
      } else {
        const browseBtn = document.createElement('button');
        browseBtn.className = 'mini-btn';
        browseBtn.textContent = tr('kb.browse');
        browseBtn.addEventListener('click', () => onBrowseBase && onBrowseBase(base.id));

        const syncBtn = document.createElement('button');
        syncBtn.className = 'mini-btn';
        syncBtn.textContent = tr('kb.sync');
        syncBtn.addEventListener('click', () => runSync(base.id));

        const addFileBtn = document.createElement('button');
        addFileBtn.className = 'mini-btn';
        addFileBtn.textContent = tr('kb.addFile');
        addFileBtn.addEventListener('click', () => addFilesTo(base.id));

        const addDirBtn = document.createElement('button');
        addDirBtn.className = 'mini-btn';
        addDirBtn.textContent = tr('kb.addFolder');
        addDirBtn.addEventListener('click', () => addFolderTo(base.id));

        toolbar.append(browseBtn, syncBtn, addFileBtn, addDirBtn);

        if (getWorkspace()) {
          const addWsBtn = document.createElement('button');
          addWsBtn.className = 'mini-btn';
          addWsBtn.textContent = tr('kb.addWorkspace');
          addWsBtn.addEventListener('click', () => addWorkspaceTo(base.id));
          toolbar.appendChild(addWsBtn);
        }

        const usageSel = document.createElement('select');
        usageSel.className = 'mini-select';
        usageSel.title = tr('kb.usageTitle');
        for (const value of ['enabled', 'disabled', 'archived']) {
          const opt = document.createElement('option');
          opt.value = value;
          opt.textContent = tr(`kb.usage.${value}`);
          usageSel.appendChild(opt);
        }
        usageSel.value = base.usageStatus || 'enabled';
        usageSel.addEventListener('change', async () => {
          try {
            await knowledgeService.setUsageStatus(base.id, usageSel.value);
            toast(tr('kb.usageUpdated'));
          } catch (e) {
            usageSel.value = base.usageStatus || 'enabled';
            toast(ipc.describeError(e), { error: true });
          }
        });
        toolbar.appendChild(usageSel);

        const delBtn = document.createElement('button');
        delBtn.className = 'mini-btn danger';
        delBtn.textContent = tr('delete');
        delBtn.addEventListener('click', async () => {
          const ok = await ipc.confirmDialog(tr('kb.deleteConfirm', { name: base.name }), {
            title: tr('kb.deleteTitle'),
            kind: 'warning',
          });
          if (!ok) return;
          try {
            await knowledgeService.deleteBase(base.id);
            reportMap.delete(base.id);
            toast(tr('deleted'));
          } catch (e) {
            toast(ipc.describeError(e), { error: true });
          }
        });
        toolbar.appendChild(delBtn);
      }
      card.appendChild(toolbar);

      const scopesEl = document.createElement('div');
      scopesEl.className = 'kb-scopes';
      if (!base.scopes || !base.scopes.length) {
        const none = document.createElement('div');
        none.className = 'kb-scope-empty';
        none.textContent = tr('kb.noSources');
        scopesEl.appendChild(none);
      } else {
        for (const sc of base.scopes) {
          const row = document.createElement('div');
          row.className = 'kb-scope-row';
          const tag = document.createElement('span');
          tag.className = 'kb-scope-kind';
          tag.textContent = scopeLabel(sc.kind);
          const p = document.createElement('span');
          p.className = 'kb-scope-path';
          p.textContent = sc.rootPath;
          p.title = sc.rootPath;
          const rm = document.createElement('button');
          rm.className = 'kb-scope-rm';
          rm.textContent = '×';
          rm.title = tr('kb.removeScope');
          rm.addEventListener('click', async () => {
            try {
              await knowledgeService.removeSource(base.id, sc.id);
            } catch (e) {
              toast(ipc.describeError(e), { error: true });
            }
          });
          row.append(tag, p, rm);
          scopesEl.appendChild(row);
        }
      }
      card.appendChild(scopesEl);
      container.appendChild(card);
    }
  }

  if (newBtn) {
    newBtn.addEventListener('click', () => createNewBase());
  }

  knowledgeService.subscribe(() => render());
  knowledgeService.subscribeProgress((p) => {
    if (!p || !p.baseId) return;
    if (p.type === 'done' || p.type === 'failed' || p.type === 'cancelled') {
      progressMap.delete(p.baseId);
    } else {
      progressMap.set(p.baseId, p);
    }
    render();
  });

  return { render };
}
