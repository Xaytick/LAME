// 左侧边栏「知识库」管理面板：创建、授权来源、手动同步、进度取消、分组菜单与双行路径展示。
import * as ipc from './ipc.js';
import { formatDisplayPath, isSameOrChildPath } from './paths.js';
import { promptDialog, showMenu, showContextMenu, toast } from './ui.js';
import { t as tr } from './i18n.js';

const COLLAPSE_KEY = 'lame.kb.panelCollapse.v1';

/** 管理知识库面板的折叠状态（只读说明条 + 单个知识库卡片），支持 localStorage 持久化。 */
export function createCollapseState(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  let noteCollapsed = false;
  let collapsedCards = new Set();

  function load() {
    if (!storage) return;
    const raw = JSON.parse(storage.getItem(COLLAPSE_KEY) || '{}');
    if (raw && typeof raw === 'object') {
      noteCollapsed = Boolean(raw.noteCollapsed);
      if (Array.isArray(raw.collapsedCards)) {
        collapsedCards = new Set(raw.collapsedCards.map((id) => String(id)).filter(Boolean));
      }
    }
  }

  function save() {
    if (!storage) return;
    storage.setItem(COLLAPSE_KEY, JSON.stringify({
      noteCollapsed,
      collapsedCards: Array.from(collapsedCards),
    }));
  }

  load();

  return {
    isNoteCollapsed: () => noteCollapsed,
    toggleNote() {
      noteCollapsed = !noteCollapsed;
      save();
      return noteCollapsed;
    },
    isCardCollapsed: (baseId) => collapsedCards.has(baseId),
    toggleCard(baseId) {
      if (!baseId) return false;
      if (collapsedCards.has(baseId)) collapsedCards.delete(baseId);
      else collapsedCards.add(baseId);
      save();
      return collapsedCards.has(baseId);
    },
    setAllCards(baseIds, collapsed) {
      for (const id of Array.isArray(baseIds) ? baseIds : []) {
        if (!id) continue;
        if (collapsed) collapsedCards.add(id);
        else collapsedCards.delete(id);
      }
      save();
    },
    prune(validIds) {
      const valid = new Set(Array.isArray(validIds) ? validIds : []);
      let changed = false;
      for (const id of Array.from(collapsedCards)) {
        if (!valid.has(id)) {
          collapsedCards.delete(id);
          changed = true;
        }
      }
      if (changed) save();
    },
  };
}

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

/** 将绝对路径拆分为「末级目录/文件名 + 简写上级路径」，避免窄侧栏只看到 /Users/... 前缀。 */
export function formatScopePath(rootPath, workspace) {
  if (workspace && rootPath) {
    const { name, dir, relative } = formatDisplayPath(rootPath, workspace);
    return { name, parent: relative === '' ? tr('paths.currentWorkspace') : dir, full: rootPath };
  }
  const full = String(rootPath || '').trim();
  if (!full) return { name: '', parent: '', full: '' };
  let norm = full.replace(/\\/g, '/');
  if (norm.length > 1) norm = norm.replace(/\/+$/, '');
  if (norm === '/') return { name: '/', parent: '', full };
  const shortened = norm
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/, '~');
  const parts = shortened.split('/').filter(Boolean);
  if (!parts.length) return { name: shortened, parent: '', full };
  if (parts.length === 1) return { name: parts[0], parent: '', full };
  const name = parts[parts.length - 1];
  const prefix = shortened.startsWith('/') ? '/' : '';
  const parent = prefix + parts.slice(0, -1).join('/');
  return { name, parent, full };
}

function svgIcon(id, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls ? `ico ${cls}` : 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

function formatDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1) return '<1ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 将进度事件转为带百分比/不确定态的结构，供进度条与文字共同消费。 */
export function formatProgressState(p, translate = tr) {
  if (!p) {
    return {
      label: translate('kb.syncing'),
      detail: '',
      text: translate('kb.syncing'),
      percent: null,
      indeterminate: true,
    };
  }
  const labels = {
    discovering: translate('kb.progress.discovering'),
    reading: translate('kb.progress.reading'),
    publishing: translate('kb.progress.publishing'),
    embedding: translate('kb.progress.embedding'),
    reranking: translate('kb.progress.reranking'),
  };
  const label = labels[p.type] || p.type || translate('kb.syncing');
  const total = Number(p.total || 0);
  const done = Math.max(0, Number(p.done || 0));
  if (total > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
    const detail = `${done}/${total} (${pct}%)`;
    return {
      label,
      detail,
      text: `${label} ${detail}`,
      percent: pct,
      indeterminate: false,
    };
  }
  return {
    label,
    detail: '',
    text: label,
    percent: null,
    indeterminate: true,
  };
}

/**
 * 将 SyncReport 格式化为可读的同步摘要：
 * 例如：`已同步 · 12 文件 · 86 片段（复用 82 向量 / 新算 4）· 140ms`
 * 当后端未提供可选字段（reusedVectors / embeddedVectors / elapsedMs / sourceCount / chunkCount）时优雅降级。
 */
export function formatSyncSummary(report, base = null, translate = tr) {
  if (!report || typeof report !== 'object') return '';
  const statusPrefixMap = {
    ready: translate('kb.syncSummaryReady'),
    partial: translate('kb.statusPartial'),
    cancelled: translate('kb.statusCancelled'),
    failed: translate('kb.statusFailed'),
  };
  const prefix = statusPrefixMap[report.status] || translate('kb.syncSummaryReady');
  const files = typeof report.sourceCount === 'number'
    ? report.sourceCount
    : Number(base?.sourceCount || 0);
  const chunks = typeof report.chunkCount === 'number'
    ? report.chunkCount
    : Number(base?.chunkCount || 0);

  const reused = typeof report.reusedVectors === 'number' ? report.reusedVectors : null;
  const embedded = typeof report.embeddedVectors === 'number' ? report.embeddedVectors : null;
  let vectorNote = '';
  if (reused !== null || embedded !== null) {
    const r = Math.max(0, reused || 0);
    const e = Math.max(0, embedded || 0);
    if (r > 0 && e > 0) {
      vectorNote = translate('kb.vectorBoth', { reused: r, embedded: e });
    } else if (r > 0) {
      vectorNote = translate('kb.vectorReusedOnly', { reused: r });
    } else if (e > 0) {
      vectorNote = translate('kb.vectorNewOnly', { embedded: e });
    }
  }

  const statsPart = `${translate('kb.statsCompact', { files, chunks })}${vectorNote}`;
  const duration = formatDurationMs(report.elapsedMs);
  let out = `${prefix} · ${statsPart}`;
  if (duration) {
    out += statsPart.endsWith('）') ? `· ${duration}` : ` · ${duration}`;
  }
  return out;
}

/** 收集需要温和提示「立即同步」的知识库（磁盘已变更或已加来源尚未首次同步）。 */
export function collectStaleBases(bases, staleMap, activeOps) {
  const out = [];
  const list = Array.isArray(bases) ? bases : [];
  for (const base of list) {
    if (!base || (base.usageStatus && base.usageStatus !== 'enabled')) continue;
    if (activeOps && typeof activeOps.has === 'function' && activeOps.has(base.id)) continue;
    const staleInfo = staleMap && typeof staleMap.get === 'function' ? staleMap.get(base.id) : null;
    if (staleInfo) {
      out.push({
        base,
        count: Math.max(1, Number(staleInfo.count || 1)),
        reason: staleInfo.reason || 'disk',
        isDraft: false,
      });
    } else if (base.status === 'draft' && Array.isArray(base.scopes) && base.scopes.length > 0) {
      out.push({
        base,
        count: base.scopes.length,
        reason: 'draft',
        isDraft: true,
      });
    }
  }
  return out;
}

export function createKnowledgePanel({ container, newBtn, knowledgeService, getWorkspace, onBrowseBase, getActiveTab, onOpenPath, pathActions }) {
  const progressMap = new Map(); // baseId -> { done, total, type }
  const reportMap = new Map(); // baseId -> SyncReport
  const collapse = createCollapseState();
  let defaultMemoryDir = null;

  if (typeof knowledgeService.getDefaultMemoryDir === 'function') {
    knowledgeService.getDefaultMemoryDir().then((dir) => {
      if (dir) {
        defaultMemoryDir = dir;
        render();
      }
    }).catch(error => toast(ipc.describeError(error), { error: true }));
  }

  function hasMemoryDirConnected(bases) {
    if (!defaultMemoryDir) return true;
    const target = defaultMemoryDir.replace(/\/+$/, '');
    return bases.some((b) => Array.isArray(b.scopes) && b.scopes.some((sc) => {
      const rp = String(sc.rootPath || '').replace(/\/+$/, '');
      const cp = String(sc.canonicalRoot || '').replace(/\/+$/, '');
      return rp === target || cp === target;
    }));
  }

  async function connectDefaultMemory() {
    if (!defaultMemoryDir) return;
    try {
      const created = await knowledgeService.createBase(
        tr('kb.memoryDefaultName'),
        [{ kind: 'dir', path: defaultMemoryDir }],
        { profile: 'memory', globalPinned: true },
      );
      await runSync(created.id);
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function ensureDisclosureIfSelecting(baseId) {
    const { bases, selectedIds } = knowledgeService.getState();
    const base = bases.find((b) => b.id === baseId);
    if (selectedIds.includes(baseId)) {
      if (base && base.globalPinned && typeof knowledgeService.updateBaseOptions === 'function') {
        try {
          await knowledgeService.updateBaseOptions(baseId, { globalPinned: false });
          toast(tr('kb.globalPinOff'));
        } catch (e) {
          toast(ipc.describeError(e), { error: true });
          return;
        }
      }
      if (knowledgeService.getSelectedIds().includes(baseId)) {
        knowledgeService.toggleBase(baseId);
      }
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
    const name = await promptDialog({
      title: tr('kb.newPromptTitle'),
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
      const enriched = typeof knowledgeService.getLastReport === 'function'
        ? (knowledgeService.getLastReport(baseId) || report)
        : report;
      reportMap.set(baseId, enriched);
      const base = (knowledgeService.getState().bases || []).find((b) => b.id === baseId) || null;
      if (report.status === 'cancelled') {
        toast(tr('kb.syncCancelled'));
      } else if (report.status === 'failed') {
        toast(tr('kb.syncFailed'), { error: true });
      } else if (report.status === 'partial') {
        toast(tr('kb.syncPartial', { s: report.skipped, f: report.failed }), { duration: 4000 });
      } else {
        const summary = formatSyncSummary(enriched, base, tr);
        toast(summary || tr('kb.syncDone', { a: report.added, u: report.updated, r: report.removed }));
      }
      render();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function runSyncStale(baseIds) {
    const ids = Array.from(new Set((Array.isArray(baseIds) ? baseIds : []).filter(Boolean)));
    if (!ids.length) return;
    if (ids.length === 1) {
      await runSync(ids[0]);
      return;
    }
    let okCount = 0;
    let errCount = 0;
    for (const id of ids) {
      try {
        const report = await knowledgeService.sync(id);
        const enriched = typeof knowledgeService.getLastReport === 'function'
          ? (knowledgeService.getLastReport(id) || report)
          : report;
        reportMap.set(id, enriched);
        if (report.status === 'ready' || report.status === 'partial') okCount++;
        else if (report.status === 'failed') errCount++;
      } catch (error) {
        toast(ipc.describeError(error), { error: true });
        errCount++;
      }
    }
    if (errCount > 0) {
      toast(tr('kb.syncBatchPartial', { ok: okCount, err: errCount }), { error: okCount === 0 });
    } else if (okCount > 0) {
      toast(tr('kb.syncBatchDone', { n: okCount }));
    }
    render();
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

  async function renameBase(base) {
    const next = await promptDialog({
      title: tr('kb.renameTitle'),
      value: base.name || '',
      placeholder: tr('kb.newPromptPlaceholder'),
    });
    if (!next || !next.trim() || next.trim() === base.name) return;
    try {
      await knowledgeService.renameBase(base.id, next.trim());
      toast(tr('kb.renamed'));
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function deleteBaseWithConfirm(base) {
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
  }

  function sourceActions(baseId) {
    const path = getActiveTab()?.path;
    const items = [
      { label: tr('kb.addFileMenu'), onClick: () => addFilesTo(baseId) },
      { label: tr('kb.addFolderMenu'), onClick: () => addFolderTo(baseId) },
    ];
    if (getWorkspace()) {
      items.push({ label: tr('kb.addWorkspaceMenu'), onClick: () => addWorkspaceTo(baseId) });
    }
    if (path) {
      const covered = knowledgeService.getCoverageForPath(path).some(base => base.id === baseId);
      items.unshift({
        label: tr('paths.active'), disabled: covered, checked: covered,
        hint: covered ? tr('paths.covered') : '',
        onClick: async () => {
          try {
            await knowledgeService.addSources(baseId, [{ kind: 'file', path }]);
            await runSync(baseId);
          } catch (error) { toast(ipc.describeError(error), { error: true }); }
        },
      });
    }
    return items;
  }

  function openAddSourceMenu(anchor, baseId) {
    showMenu(anchor, sourceActions(baseId));
  }

  function openBaseMenu(anchor, base) {
    const curProfile = base.profile || 'general';
    const curUsage = base.usageStatus || 'enabled';
    const items = [{ title: tr('kb.menuGroupSources') }, ...sourceActions(base.id)];
    items.push({ sep: true }, { title: tr('kb.menuGroupProfile') });
    for (const value of ['general', 'tech', 'work', 'memory']) {
      items.push({
        label: tr(`kb.profile.${value}`),
        checked: curProfile === value,
        onClick: async () => {
          if (curProfile === value) return;
          try {
            await knowledgeService.updateBaseOptions(base.id, { profile: value });
            toast(tr('kb.profileUpdated'));
          } catch (e) {
            toast(ipc.describeError(e), { error: true });
          }
        },
      });
    }
    items.push({ sep: true }, { title: tr('kb.menuGroupUsage') });
    for (const value of ['enabled', 'disabled', 'archived']) {
      items.push({
        label: tr(`kb.usage.${value}`),
        checked: curUsage === value,
        onClick: async () => {
          if (curUsage === value) return;
          try {
            await knowledgeService.setUsageStatus(base.id, value);
            toast(tr('kb.usageUpdated'));
          } catch (e) {
            toast(ipc.describeError(e), { error: true });
          }
        },
      });
    }
    items.push(
      { sep: true },
      { title: tr('kb.menuGroupManage') },
      {
        label: tr('kb.globalPin'),
        checked: Boolean(base.globalPinned),
        onClick: async () => {
          const next = !base.globalPinned;
          try {
            await knowledgeService.updateBaseOptions(base.id, { globalPinned: next });
            toast(tr(next ? 'kb.globalPinOn' : 'kb.globalPinOff'));
          } catch (e) {
            toast(ipc.describeError(e), { error: true });
          }
        },
      },
      { label: tr('kb.rename'), onClick: () => renameBase(base) },
      { sep: true },
      { label: tr('delete'), danger: true, onClick: () => deleteBaseWithConfirm(base) },
    );
    showMenu(anchor, items);
  }

  function render() {
    if (!container) return;
    const { bases, selectedIds, activeOps, lastReports, staleMap, loaded } = knowledgeService.getState();
    if (loaded !== false) collapse.prune(bases.map((b) => b.id));
    container.innerHTML = '';

    const noteCollapsed = collapse.isNoteCollapsed();
    const noteWrap = document.createElement('div');
    noteWrap.className = 'kb-note' + (noteCollapsed ? ' collapsed' : '');
    const noteToggle = document.createElement('button');
    noteToggle.type = 'button';
    noteToggle.className = 'kb-note-toggle';
    noteToggle.setAttribute('aria-expanded', String(!noteCollapsed));
    noteToggle.title = noteCollapsed ? tr('kb.expand') : tr('kb.collapse');
    const noteChevron = svgIcon('i-chevron', 'kb-chevron');
    const noteHeading = document.createElement('span');
    noteHeading.className = 'kb-note-label';
    noteHeading.textContent = tr('kb.readOnlyTitle');
    noteToggle.append(noteHeading, noteChevron);
    noteToggle.addEventListener('click', () => {
      collapse.toggleNote();
      render();
    });
    noteWrap.appendChild(noteToggle);
    if (!noteCollapsed) {
      const noteBody = document.createElement('div');
      noteBody.className = 'kb-note-body';
      noteBody.textContent = tr('kb.readOnlyNote');
      noteWrap.appendChild(noteBody);
    }
    container.appendChild(noteWrap);

    const staleItems = collectStaleBases(bases, staleMap, activeOps);
    if (staleItems.length > 0) {
      const diskStale = staleItems.filter((it) => !it.isDraft);
      const banner = document.createElement('div');
      banner.className = 'kb-stale-banner';
      const dot = document.createElement('span');
      dot.className = 'kb-stale-dot';
      const msg = document.createElement('span');
      msg.className = 'kb-stale-text';
      if (diskStale.length === 1) {
        msg.textContent = tr('kb.staleBannerOne', {
          name: diskStale[0].base.name,
          n: diskStale[0].count,
        });
      } else if (diskStale.length > 1) {
        msg.textContent = tr('kb.staleBannerMany', { n: diskStale.length });
      } else if (staleItems.length === 1) {
        msg.textContent = tr('kb.draftBannerOne', { name: staleItems[0].base.name });
      } else {
        msg.textContent = tr('kb.draftBannerMany', { n: staleItems.length });
      }
      const syncNowBtn = document.createElement('button');
      syncNowBtn.type = 'button';
      syncNowBtn.className = 'mini-btn kb-stale-sync-btn';
      syncNowBtn.append(svgIcon('i-refresh'), document.createTextNode(tr('kb.syncNow')));
      syncNowBtn.addEventListener('click', () => {
        runSyncStale(staleItems.map((it) => it.base.id));
      });
      banner.append(dot, msg, syncNowBtn);
      container.appendChild(banner);
    }

    if (defaultMemoryDir && !hasMemoryDirConnected(bases) && bases.length > 0) {
      const quickBtn = document.createElement('button');
      quickBtn.type = 'button';
      quickBtn.className = 'mini-btn kb-memory-quick';
      quickBtn.textContent = tr('kb.connectMemory');
      quickBtn.title = defaultMemoryDir;
      quickBtn.addEventListener('click', () => connectDefaultMemory());
      container.appendChild(quickBtn);
    }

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
      if (defaultMemoryDir && !hasMemoryDirConnected(bases)) {
        const memBtn = document.createElement('button');
        memBtn.className = 'btn ghost';
        memBtn.textContent = tr('kb.connectMemory');
        memBtn.title = defaultMemoryDir;
        memBtn.addEventListener('click', () => connectDefaultMemory());
        actions.appendChild(memBtn);
      }
      empty.append(p, actions);
      container.appendChild(empty);
      return;
    }

    const listBar = document.createElement('div');
    listBar.className = 'kb-list-bar';
    const countLabel = document.createElement('span');
    countLabel.className = 'kb-list-count';
    countLabel.textContent = tr('kb.countSummary', { n: bases.length });
    listBar.appendChild(countLabel);
    if (bases.length >= 2) {
      const allCollapsed = bases.every((b) => collapse.isCardCollapsed(b.id));
      const bulkBtn = document.createElement('button');
      bulkBtn.type = 'button';
      bulkBtn.className = 'mini-btn kb-bulk-toggle';
      bulkBtn.textContent = allCollapsed ? tr('kb.expandAll') : tr('kb.collapseAll');
      bulkBtn.addEventListener('click', () => {
        collapse.setAllCards(bases.map((b) => b.id), !allCollapsed);
        render();
      });
      listBar.appendChild(bulkBtn);
    }
    container.appendChild(listBar);

    for (const base of bases) {
      const isCollapsed = collapse.isCardCollapsed(base.id);
      const isEnabled = !base.usageStatus || base.usageStatus === 'enabled';
      const isSelected = isEnabled && selectedIds.includes(base.id);
      const opId = activeOps.get(base.id);
      const effectiveStatus = opId ? 'indexing' : (base.status || 'draft');
      const staleInfo = staleMap && typeof staleMap.get === 'function' ? staleMap.get(base.id) : null;
      const report = (lastReports && typeof lastReports.get === 'function' ? lastReports.get(base.id) : null)
        || reportMap.get(base.id)
        || null;

      const card = document.createElement('div');
      card.className = 'kb-card'
        + (isSelected ? ' active' : '')
        + (isCollapsed && !opId ? ' collapsed' : '')
        + (!isEnabled ? ' muted' : '');

      const head = document.createElement('div');
      head.className = 'kb-card-head';

      const chkWrap = document.createElement('label');
      chkWrap.className = 'kb-check-wrap';
      chkWrap.title = isEnabled ? tr('kb.useInChat') : tr(`kb.usage.${base.usageStatus}`);
      chkWrap.addEventListener('click', (e) => e.stopPropagation());
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.className = 'kb-check';
      chk.checked = isSelected;
      chk.disabled = !isEnabled;
      chk.addEventListener('change', (e) => {
        e.preventDefault();
        if (!isEnabled) return;
        chk.checked = selectedIds.includes(base.id);
        ensureDisclosureIfSelecting(base.id);
      });
      chkWrap.appendChild(chk);

      const headMain = document.createElement('div');
      headMain.className = 'kb-head-main';
      headMain.title = `${base.name} (${isCollapsed ? tr('kb.expand') : tr('kb.collapse')})`;
      headMain.addEventListener('click', () => {
        collapse.toggleCard(base.id);
        render();
      });

      const titleRow = document.createElement('div');
      titleRow.className = 'kb-title-row';

      const dot = document.createElement('span');
      dot.className = `kb-status-dot st-${effectiveStatus}`;
      dot.title = opId ? tr('kb.statusIndexing') : statusText(base.status);

      const title = document.createElement('span');
      title.className = 'kb-card-title';
      title.textContent = base.name;

      // Keep Row 1 strictly to status dot + full-width title so CJK KB names never crush in the 248px sidebar.
      titleRow.append(dot, title);

      const meta = document.createElement('div');
      meta.className = 'kb-card-meta';
      const metaStats = document.createElement('span');
      metaStats.className = 'kb-meta-stats';
      metaStats.textContent = tr('kb.statsCompact', {
        files: base.sourceCount || 0,
        chunks: base.chunkCount || 0,
      });
      meta.title = tr('kb.stats', {
        files: base.sourceCount || 0,
        chunks: base.chunkCount || 0,
        gen: base.generation || 0,
      });
      meta.appendChild(metaStats);

      if (base.profile && base.profile !== 'general') {
        const pBadge = document.createElement('span');
        pBadge.className = `kb-profile-badge pf-${base.profile}`;
        pBadge.textContent = tr(`kb.profile.${base.profile}`);
        pBadge.title = tr('kb.profileTitle');
        meta.appendChild(pBadge);
      }
      if (base.globalPinned) {
        const pinBadge = document.createElement('span');
        pinBadge.className = 'kb-pin-badge';
        pinBadge.appendChild(svgIcon('i-pin', 'kb-pin-ico'));
        pinBadge.title = tr('kb.globalPinTitle');
        pinBadge.setAttribute('aria-label', tr('kb.globalPinned'));
        meta.appendChild(pinBadge);
      }
      if (!isEnabled) {
        const uBadge = document.createElement('span');
        uBadge.className = 'kb-badge';
        uBadge.textContent = tr(`kb.usage.${base.usageStatus}`);
        meta.appendChild(uBadge);
      } else if (effectiveStatus !== 'ready') {
        const badge = document.createElement('span');
        badge.className = `kb-badge st-${effectiveStatus}`;
        badge.textContent = opId ? tr('kb.statusIndexing') : statusText(base.status);
        meta.appendChild(badge);
      } else if (staleInfo) {
        const staleBadge = document.createElement('span');
        staleBadge.className = 'kb-badge st-stale';
        staleBadge.textContent = tr('kb.staleTag');
        staleBadge.title = tr('kb.staleCardHint', { n: staleInfo.count });
        meta.appendChild(staleBadge);
      }

      headMain.append(titleRow, meta);

      const headRight = document.createElement('div');
      headRight.className = 'kb-head-right';

      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'kb-head-btn kb-more-btn';
      moreBtn.title = tr('kb.moreActions');
      moreBtn.setAttribute('aria-label', tr('kb.moreActions'));
      moreBtn.appendChild(svgIcon('i-more'));
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openBaseMenu(moreBtn, base);
      });

      const foldBtn = document.createElement('button');
      foldBtn.type = 'button';
      foldBtn.className = 'kb-head-btn kb-card-toggle';
      foldBtn.setAttribute('aria-expanded', String(!isCollapsed || Boolean(opId)));
      foldBtn.setAttribute('aria-label', isCollapsed ? tr('kb.expand') : tr('kb.collapse'));
      foldBtn.title = isCollapsed ? tr('kb.expand') : tr('kb.collapse');
      foldBtn.appendChild(svgIcon('i-chevron', 'kb-chevron'));
      foldBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        collapse.toggleCard(base.id);
        render();
      });

      headRight.append(moreBtn, foldBtn);
      head.append(chkWrap, headMain, headRight);
      card.appendChild(head);

      if (opId) {
        const prog = formatProgressState(progressMap.get(base.id), tr);
        const progWrap = document.createElement('div');
        progWrap.className = 'kb-progress-wrap';
        const progHead = document.createElement('div');
        progHead.className = 'kb-progress-head';
        const progLabel = document.createElement('span');
        progLabel.className = 'kb-progress-label';
        progLabel.textContent = prog.label;
        progHead.appendChild(progLabel);
        if (prog.detail) {
          const progDetail = document.createElement('span');
          progDetail.className = 'kb-progress-detail';
          progDetail.textContent = prog.detail;
          progHead.appendChild(progDetail);
        }
        const track = document.createElement('div');
        track.className = 'kb-progress-track';
        track.setAttribute('role', 'progressbar');
        if (!prog.indeterminate && prog.percent !== null) {
          track.setAttribute('aria-valuenow', String(prog.percent));
          track.setAttribute('aria-valuemin', '0');
          track.setAttribute('aria-valuemax', '100');
        }
        const fill = document.createElement('div');
        fill.className = 'kb-progress-fill' + (prog.indeterminate ? ' indeterminate' : '');
        if (!prog.indeterminate && prog.percent !== null) {
          fill.style.width = `${Math.max(4, prog.percent)}%`;
        }
        track.appendChild(fill);
        progWrap.append(progHead, track);
        card.appendChild(progWrap);
      } else if (base.lastError) {
        const err = document.createElement('div');
        err.className = 'kb-error';
        err.textContent = base.lastError;
        card.appendChild(err);
      } else if (report && (report.status === 'ready' || report.status === 'partial')) {
        const summaryLine = document.createElement('div');
        summaryLine.className = 'kb-sync-summary';
        const text = formatSyncSummary(report, base, tr);
        summaryLine.textContent = text;
        summaryLine.title = text;
        card.appendChild(summaryLine);
      }

      if (isCollapsed && !opId) {
        container.appendChild(card);
        continue;
      }

      const body = document.createElement('div');
      body.className = 'kb-card-body';

      if (!opId && staleInfo) {
        const cardStale = document.createElement('div');
        cardStale.className = 'kb-card-stale';
        const staleLabel = document.createElement('span');
        staleLabel.className = 'kb-card-stale-text';
        staleLabel.textContent = tr('kb.staleCardHint', { n: staleInfo.count });
        const syncQuickBtn = document.createElement('button');
        syncQuickBtn.type = 'button';
        syncQuickBtn.className = 'mini-btn kb-stale-sync-btn';
        syncQuickBtn.append(svgIcon('i-refresh'), document.createTextNode(tr('kb.syncNow')));
        syncQuickBtn.addEventListener('click', () => runSync(base.id));
        cardStale.append(staleLabel, syncQuickBtn);
        body.appendChild(cardStale);
      }

      if (report && (report.skipped > 0 || report.failed > 0)) {
        const warn = document.createElement('div');
        warn.className = 'kb-warn';
        warn.textContent = tr('kb.skippedSummary', { s: report.skipped, f: report.failed });
        body.appendChild(warn);
      }

      const actionsRow = document.createElement('div');
      actionsRow.className = 'kb-primary-actions' + (opId ? '' : ' cols-3');
      if (opId) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'kb-act-btn full';
        cancelBtn.textContent = tr('cancel');
        cancelBtn.addEventListener('click', () => knowledgeService.cancel(opId));
        actionsRow.appendChild(cancelBtn);
      } else {
        const browseBtn = document.createElement('button');
        browseBtn.type = 'button';
        browseBtn.className = 'kb-act-btn primary';
        browseBtn.append(svgIcon('i-eye'), document.createTextNode(tr('kb.browseShort')));
        browseBtn.title = tr('kb.browse');
        browseBtn.addEventListener('click', () => {
          if (typeof knowledgeService.setNextBrowserTab === 'function') {
            knowledgeService.setNextBrowserTab('browse');
          }
          onBrowseBase && onBrowseBase(base.id);
        });

        const testBtn = document.createElement('button');
        testBtn.type = 'button';
        testBtn.className = 'kb-act-btn';
        testBtn.append(svgIcon('i-search'), document.createTextNode(tr('kb.quickTest')));
        const hasChunks = Number(base.chunkCount || 0) > 0;
        testBtn.disabled = !hasChunks;
        testBtn.title = hasChunks ? tr('kb.quickTestTitle') : tr('kb.quickTestNeedSync');
        testBtn.addEventListener('click', () => {
          if (typeof knowledgeService.setNextBrowserTab === 'function') {
            knowledgeService.setNextBrowserTab('test');
          }
          onBrowseBase && onBrowseBase(base.id);
        });

        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'kb-act-btn';
        syncBtn.append(svgIcon('i-refresh'), document.createTextNode(tr('kb.sync')));
        syncBtn.addEventListener('click', () => runSync(base.id));

        actionsRow.append(browseBtn, testBtn, syncBtn);
      }
      body.appendChild(actionsRow);

      const scopesEl = document.createElement('div');
      scopesEl.className = 'kb-scopes';
      const scopesHead = document.createElement('div');
      scopesHead.className = 'kb-scopes-head';
      const scopesTitle = document.createElement('span');
      scopesTitle.className = 'kb-scopes-title';
      const scopeCount = Array.isArray(base.scopes) ? base.scopes.length : 0;
      scopesTitle.textContent = `${tr('kb.sourcesTitle')}${scopeCount ? ` (${scopeCount})` : ''}`;
      scopesHead.appendChild(scopesTitle);

      if (!opId) {
        const addScopeBtn = document.createElement('button');
        addScopeBtn.type = 'button';
        addScopeBtn.className = 'kb-add-scope-btn';
        addScopeBtn.append(svgIcon('i-plus'), document.createTextNode(tr('kb.addSource')));
        addScopeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openAddSourceMenu(addScopeBtn, base.id);
        });
        scopesHead.appendChild(addScopeBtn);
      }
      scopesEl.appendChild(scopesHead);

      if (!scopeCount) {
        const none = document.createElement('div');
        none.className = 'kb-scope-empty';
        none.textContent = tr('kb.noSources');
        scopesEl.appendChild(none);
      } else {
        for (const sc of base.scopes) {
          const parsed = formatScopePath(sc.rootPath, getWorkspace());
          const row = document.createElement('div');
          row.className = 'kb-scope-row';
          row.title = sc.rootPath;

          const icon = svgIcon(sc.kind === 'file' ? 'i-file' : 'i-folder', 'kb-scope-icon');

          const file = sc.kind === 'file';
          const info = document.createElement(file ? 'button' : 'div');
          if (file) {
            info.type = 'button';
            row.addEventListener('click', async () => {
              try { await onOpenPath(sc.rootPath); }
              catch (error) { toast(ipc.describeError(error), { error: true }); }
            });
          }
          info.className = 'kb-scope-info';
          const top = document.createElement('div');
          top.className = 'kb-scope-top';
          const nameEl = document.createElement('span');
          nameEl.className = 'kb-scope-name';
          nameEl.textContent = parsed.name || sc.rootPath;
          const kindEl = document.createElement('span');
          kindEl.className = 'kb-scope-kind';
          kindEl.textContent = scopeLabel(sc.kind);
          top.append(nameEl, kindEl);
          info.appendChild(top);

          if (parsed.parent) {
            const parentEl = document.createElement('div');
            parentEl.className = 'kb-scope-parent';
            parentEl.textContent = parsed.parent;
            info.appendChild(parentEl);
          }

          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'kb-scope-rm';
          rm.appendChild(svgIcon('i-close'));
          rm.title = tr('kb.removeScope');
          rm.setAttribute('aria-label', tr('kb.removeScope'));
          rm.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
              await knowledgeService.removeSource(base.id, sc.id);
            } catch (err) {
              toast(ipc.describeError(err), { error: true });
            }
          });
          const choices = () => {
            const path = sc.rootPath;
            const items = [];
            if (isSameOrChildPath(path, getWorkspace())) {
              items.push(pathActions.action('paths.sidebar', () => pathActions.revealInTree(path, !file)));
              items.push(pathActions.action('paths.relative', () => pathActions.copyRelativePath(path)));
            }
            items.push(pathActions.action('tab.reveal', () => ipc.revealInFolder(path, !file)),
              pathActions.action('tab.copyPath', () => pathActions.copyAbsolutePath(path)),
              { sep: true }, { label: tr('kb.removeScope'), danger: true, onClick: () => rm.click() });
            return items;
          };
          const more = document.createElement('button');
          more.type = 'button';
          more.className = 'kb-scope-more';
          more.textContent = '…';
          more.title = tr('paths.more');
          more.setAttribute('aria-label', more.title);
          more.addEventListener('click', event => {
            event.stopPropagation();
            showMenu(more, choices());
          });
          row.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            showContextMenu(event.clientX, event.clientY, choices());
          });
          row.append(icon, info, more, rm);
          scopesEl.appendChild(row);
        }
      }
      body.appendChild(scopesEl);
      card.appendChild(body);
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

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('languagechange', () => render());
  }

  return { render };
}
