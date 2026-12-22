// 知识库前端门面：管理知识库列表、工作区级启用选择、同步进度与检索取消。
import { listen as listenEvent } from '@tauri-apps/api/event';
import * as backend from './ipc.js';
import { scopeMatchesPath, scopeRootWithin, scopeIsExact } from './knowledge-path.js';

const SELECTED_KEY = 'lame.kb.selected.v1';
const DISCLOSED_KEY = 'lame.kb.disclosed.v1';

function loadMap(key) {
  const raw = localStorage.getItem(key);
  if (raw === null) return {};
  const map = JSON.parse(raw);
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new TypeError(key);
  return map;
}

function saveMap(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function createKnowledgeService({ getWorkspace = () => null, ipc = backend, listen = listenEvent } = {}) {
  let bases = [];
  let loaded = false;
  let selectedByWs = loadMap(SELECTED_KEY);
  let disclosed = Boolean(loadMap(DISCLOSED_KEY).ok);
  const stateListeners = new Set();
  const progressListeners = new Set();
  const activeOps = new Map(); // baseId -> operationId
  const lastReports = new Map(); // baseId -> enriched SyncReport
  const staleMap = new Map(); // baseId -> { count, reason, detectedAt }
  const sourceToBase = new Map(); // sourceId -> baseId
  let pendingBrowserTab = null;
  let unlistenProgress = null;
  let pathTimer = null;
  let workspaceTimer = null;
  const pendingPaths = new Set();
  const resync = new Set();

  const wsKey = () => getWorkspace() || '__global__';

  function notify() {
    const snap = getState();
    for (const fn of stateListeners) fn(snap);
  }

  function isBaseEnabled(b) {
    return Boolean(b) && (!b.usageStatus || b.usageStatus === 'enabled');
  }

  function getSelectedIds() {
    const enabled = bases.filter(isBaseEnabled);
    const valid = new Set(enabled.map((b) => b.id));
    const pinned = enabled.filter((b) => Boolean(b.globalPinned)).map((b) => b.id);
    const raw = Array.isArray(selectedByWs[wsKey()]) ? selectedByWs[wsKey()] : [];
    const wsValid = raw.filter((id) => valid.has(id));
    return Array.from(new Set([...pinned, ...wsValid]));
  }

  function setSelectedIds(ids) {
    const valid = new Set(bases.filter(isBaseEnabled).map((b) => b.id));
    const clean = Array.from(new Set((Array.isArray(ids) ? ids : []).filter((id) => valid.has(id))));
    selectedByWs[wsKey()] = clean;
    saveMap(SELECTED_KEY, selectedByWs);
    notify();
    return clean;
  }

  function toggleBase(baseId) {
    const cur = getSelectedIds();
    const next = cur.includes(baseId) ? cur.filter((id) => id !== baseId) : [...cur, baseId];
    return setSelectedIds(next);
  }

  function isDisclosed() {
    return disclosed;
  }

  function markDisclosed() {
    disclosed = true;
    saveMap(DISCLOSED_KEY, { ok: true, at: Date.now() });
  }

  function markBaseStale(baseId, { count = 1, reason = 'disk' } = {}) {
    if (!baseId) return;
    const prev = staleMap.get(baseId);
    const nextCount = Math.max(1, Number(count) || 1);
    if (prev && prev.count === nextCount && prev.reason === reason) return;
    staleMap.set(baseId, {
      count: nextCount,
      reason: String(reason || 'disk'),
      detectedAt: Date.now(),
    });
    notify();
  }

  function clearBaseStale(baseId) {
    if (!baseId || !staleMap.has(baseId)) return;
    staleMap.delete(baseId);
    notify();
  }

  function getLastReport(baseId) {
    return lastReports.get(baseId) || null;
  }

  function getStaleInfo(baseId) {
    return staleMap.get(baseId) || null;
  }

  function setNextBrowserTab(tab) {
    pendingBrowserTab = tab ? String(tab) : null;
  }

  function consumeNextBrowserTab() {
    const next = pendingBrowserTab;
    pendingBrowserTab = null;
    return next;
  }

  function getState() {
    return {
      bases: bases.slice(),
      selectedIds: getSelectedIds(),
      activeOps: new Map(activeOps),
      lastReports: new Map(lastReports),
      staleMap: new Map(staleMap),
      loaded,
    };
  }

  async function ensureListening() {
    if (unlistenProgress) return;
    unlistenProgress = await listen('knowledge-progress', (event) => {
      const p = event.payload;
      for (const fn of progressListeners) fn(p);
      notify();
    });
  }

  async function refresh() {
    await ensureListening();
    bases = await ipc.knowledgeList();
    loaded = true;
    // 清理已被删除的选中 ID 与派生状态
    const valid = new Set(bases.map((b) => b.id));
    for (const id of Array.from(lastReports.keys())) {
      if (!valid.has(id)) lastReports.delete(id);
    }
    for (const id of Array.from(staleMap.keys())) {
      if (!valid.has(id)) staleMap.delete(id);
    }
    for (const base of bases) {
      if (Number(base.staleCount || 0) > 0 || base.isStale === true) {
        staleMap.set(base.id, {
          count: Math.max(1, Number(base.staleCount || 1)),
          reason: 'disk',
          detectedAt: Date.now(),
        });
      } else if (base.staleCount === 0 || base.isStale === false) {
        staleMap.delete(base.id);
      }
    }
    let changed = false;
    for (const [k, list] of Object.entries(selectedByWs)) {
      if (Array.isArray(list)) {
        const next = list.filter((id) => valid.has(id));
        if (next.length !== list.length) {
          selectedByWs[k] = next;
          changed = true;
        }
      }
    }
    if (changed) saveMap(SELECTED_KEY, selectedByWs);
    notify();
    return bases;
  }

  async function createBase(name, sources = [], options = {}) {
    const created = await ipc.knowledgeCreate(name, sources, options);
    await refresh();
    return created;
  }

  async function renameBase(baseId, name) {
    const updated = await ipc.knowledgeUpdate(baseId, name);
    await refresh();
    return updated;
  }

  async function updateBaseOptions(baseId, { name, usageStatus, profile, globalPinned } = {}) {
    const existing = bases.find((b) => b.id === baseId) || {};
    const nextName = name !== undefined ? name : (existing.name || '');
    const updated = await ipc.knowledgeUpdate(baseId, nextName, {
      usageStatus: usageStatus ?? null,
      profile: profile ?? null,
      globalPinned: globalPinned ?? null,
    });
    if (usageStatus && usageStatus !== 'enabled') {
      let changed = false;
      for (const [k, list] of Object.entries(selectedByWs)) {
        if (Array.isArray(list) && list.includes(baseId)) {
          selectedByWs[k] = list.filter((id) => id !== baseId);
          changed = true;
        }
      }
      if (changed) saveMap(SELECTED_KEY, selectedByWs);
    }
    await refresh();
    return updated;
  }

  async function setUsageStatus(baseId, usageStatus) {
    return updateBaseOptions(baseId, { usageStatus });
  }

  function getDefaultMemoryDir() {
    return ipc.knowledgeDefaultMemoryDir();
  }

  async function feedback(noteId, action) {
    if (!noteId) return;
    await ipc.knowledgeFeedback(noteId, action);
  }

  async function deleteBase(baseId) {
    await ipc.knowledgeDelete(baseId);
    lastReports.delete(baseId);
    staleMap.delete(baseId);
    await refresh();
  }

  async function addSources(baseId, sources) {
    const updated = await ipc.knowledgeAddSources(baseId, sources);
    await refresh();
    return updated;
  }

  async function removeSource(baseId, scopeId) {
    const updated = await ipc.knowledgeRemoveSource(baseId, scopeId);
    await refresh();
    return updated;
  }

  async function sync(baseId) {
    await ensureListening();
    const operationId = `op-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const startedAt = Date.now();
    activeOps.set(baseId, operationId);
    notify();
    try {
      const report = await ipc.knowledgeSync(baseId, operationId);
      const clientElapsedMs = Math.max(0, Date.now() - startedAt);
      if (report && typeof report === 'object') {
        lastReports.set(baseId, {
          ...report,
          elapsedMs: typeof report.elapsedMs === 'number' ? report.elapsedMs : clientElapsedMs,
          syncedAt: Date.now(),
        });
        if (report.status === 'ready') {
          staleMap.delete(baseId);
        }
      }
      await refresh();
      return report;
    } finally {
      activeOps.delete(baseId);
      notify();
      if (resync.delete(baseId) && bases.some(b => b.id === baseId && isBaseEnabled(b))) {
        await syncBaseQuiet(baseId);
      }
    }
  }

  async function syncMany(baseIds) {
    const unique = Array.from(new Set((Array.isArray(baseIds) ? baseIds : []).filter(Boolean)));
    const results = [];
    for (const id of unique) {
      if (activeOps.has(id)) continue;
      try {
        const report = await sync(id);
        results.push({ baseId: id, report, error: null });
      } catch (error) {
        results.push({ baseId: id, report: null, error });
      }
    }
    return results;
  }

  async function syncBaseQuiet(baseId) {
    if (activeOps.has(baseId)) {
      resync.add(baseId);
      markBaseStale(baseId, { count: 1, reason: 'disk' });
      return;
    }
    try {
      await sync(baseId);
    } catch (error) {
      console.error('Knowledge sync failed', baseId, error);
      markBaseStale(baseId, { count: 1, reason: 'sync-error' });
    }
  }

  function getCoverageForPath(targetPath) {
    const coverage = [];
    for (const { id, name, usageStatus = 'enabled', scopes } of bases) {
      let match;
      for (const scope of scopes) {
        if (!scopeMatchesPath(scope, targetPath)) continue;
        const exact = scopeIsExact(scope, targetPath);
        if (!match || exact) match = { id, name, kind: scope.kind, usageStatus, exact };
        if (exact) break;
      }
      if (match) coverage.push(match);
    }
    return coverage;
  }

  async function reconcile(paths, changed = []) {
    const affected = bases.filter(base => isBaseEnabled(base) && (
      changed.includes(base.id) || base.scopes.some(scope =>
        paths.some(path => scopeMatchesPath(scope, path) || scopeRootWithin(scope, path)))
    ));
    for (const base of affected) await syncBaseQuiet(base.id);
  }

  async function relocateScopes(fromPath, toPath) {
    const changed = await ipc.knowledgeRelocateScopes(fromPath, toPath);
    await refresh();
    await reconcile([fromPath, toPath], changed);
    return changed;
  }

  /** 保存、重命名、删除后按路径对账：只有范围命中的知识库才重新同步。 */
  function syncAffectedPath(path, delay = 600) {
    if (!path) return;
    pendingPaths.add(path);
    clearTimeout(pathTimer);
    pathTimer = setTimeout(async () => {
      const paths = Array.from(pendingPaths);
      pendingPaths.clear();
      await refresh();
      await reconcile(paths);
    }, delay);
  }

  /** 工作区级变化提示：当前事件不带路径，因此只同步范围位于该工作区内的知识库。 */
  function syncWorkspaceChanges(delay = 900) {
    clearTimeout(workspaceTimer);
    workspaceTimer = setTimeout(async () => {
      const ws = getWorkspace();
      if (!ws) return;
      await refresh();
      for (const base of bases) {
        if (!isBaseEnabled(base)) continue;
        const scopes = Array.isArray(base.scopes) ? base.scopes : [];
        if (scopes.some((scope) => scopeRootWithin(scope, ws))) {
          await syncBaseQuiet(base.id);
        }
      }
    }, delay);
  }

  async function cancel(operationId) {
    if (!operationId) return;
    await ipc.knowledgeCancel(operationId);
  }

  async function inventory(baseId) {
    const inv = await ipc.knowledgeInventory(baseId);
    if (inv && Array.isArray(inv.sources)) {
      let staleCount = 0;
      for (const s of inv.sources) {
        if (s && s.id) sourceToBase.set(String(s.id), baseId);
        if (s && s.freshness === 'stale') staleCount++;
      }
      if (staleCount > 0) {
        markBaseStale(baseId, { count: staleCount, reason: 'inventory' });
      } else {
        clearBaseStale(baseId);
      }
    }
    return inv;
  }

  async function query({ query: q, baseIds = getSelectedIds(), maxHits = 6, tokenBudget = 2400, operationId = null }) {
    if (!baseIds || !baseIds.length || !String(q || '').trim()) {
      return { status: 'empty', hits: [], skippedSources: [], warnings: [], traceId: '' };
    }
    const res = await ipc.knowledgeQuery({
      query: String(q),
      baseIds,
      maxHits,
      tokenBudget,
      operationId,
    });
    if (res && typeof res === 'object') {
      const staleByBase = new Map();
      for (const hit of Array.isArray(res.hits) ? res.hits : []) {
        if (hit && hit.sourceId && hit.baseId) {
          sourceToBase.set(String(hit.sourceId), String(hit.baseId));
        }
        if (hit && hit.freshness === 'stale' && hit.baseId) {
          let set = staleByBase.get(hit.baseId);
          if (!set) {
            set = new Set();
            staleByBase.set(hit.baseId, set);
          }
          set.add(hit.sourceId || hit.noteId || 'stale');
        }
      }
      if (staleByBase.size > 0) {
        for (const [bId, set] of staleByBase.entries()) {
          markBaseStale(bId, { count: set.size, reason: 'query' });
        }
      } else if (res.status === 'stale') {
        for (const bId of baseIds) {
          markBaseStale(bId, { count: 1, reason: 'query' });
        }
      }
    }
    return res;
  }

  async function resolve(sourceId, revision = '', options = {}) {
    const res = await ipc.knowledgeResolve(sourceId, revision, options);
    if (res && res.status === 'stale') {
      const baseId = options.baseId || sourceToBase.get(String(sourceId || ''));
      if (baseId) markBaseStale(baseId, { count: 1, reason: 'resolve' });
    }
    return res;
  }

  async function clearAll() {
    await ipc.knowledgeClearAll();
    bases = [];
    selectedByWs = {};
    saveMap(SELECTED_KEY, {});
    activeOps.clear();
    lastReports.clear();
    staleMap.clear();
    sourceToBase.clear();
    pendingBrowserTab = null;
    notify();
  }

  return {
    refresh,
    getState,
    getSelectedIds,
    setSelectedIds,
    toggleBase,
    isDisclosed,
    markDisclosed,
    createBase,
    renameBase,
    updateBaseOptions,
    setUsageStatus,
    getDefaultMemoryDir,
    feedback,
    deleteBase,
    addSources,
    removeSource,
    getCoverageForPath,
    relocateScopes,
    sync,
    syncMany,
    syncAffectedPath,
    syncWorkspaceChanges,
    cancel,
    inventory,
    query,
    resolve,
    clearAll,
    markBaseStale,
    clearBaseStale,
    getLastReport,
    getStaleInfo,
    setNextBrowserTab,
    consumeNextBrowserTab,
    onWorkspaceChange: () => notify(),
    subscribe(fn) {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    subscribeProgress(fn) {
      progressListeners.add(fn);
      return () => progressListeners.delete(fn);
    },
  };
}
