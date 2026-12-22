// A WAL record belongs to a tab, never to its mutable file name.
export function draftIdFor(tab) {
  if (!tab.draftId) {
    const id = 'tab_' + tab.id;
    tab.draftId = /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : 'tab_' + crypto.randomUUID();
  }
  return tab.draftId;
}

// Change hint only. Deduplication always compares the full text.
export function savedHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}

const needsDraft = t => t.dirty || (!t.path && !t.isWelcome && t.doc.length > 0) || t.conflict?.kind === 'deleted';

export function createDraftRecovery({ ipc, getTabs, onRestoreDraft, onToast, debounceMs = 800,
  samePath = (a, b) => a === b }) {
  const sessionId = crypto.randomUUID();
  const timers = new Map();
  const writes = new Map();
  let pendingDrafts = [];

  // Never let a slow write resurrect a snapshot after close, undo, or save.
  function serialize(id, action) {
    const prev = writes.get(id);
    const next = prev ? prev.then(action, action) : Promise.resolve().then(action);
    writes.set(id, next);
    const done = () => { if (writes.get(id) === next) writes.delete(id); };
    next.then(done, done);
    return next;
  }

  function cancel(id) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }

  function clearDraft(tab) {
    const id = draftIdFor(tab);
    cancel(id);
    return serialize(id, () => ipc.recoveryDeleteDraft(id));
  }

  function write(tab) {
    if (!needsDraft(tab)) return clearDraft(tab);
    const draftId = draftIdFor(tab);
    cancel(draftId);
    const draft = { draftId, tabId: String(tab.id), path: tab.path, name: tab.name, doc: tab.doc,
      savedDocHash: savedHash(tab.savedDoc), baseMtime: tab.mtime, updatedAt: Date.now() };
    return serialize(draftId, () => ipc.recoverySaveDraft(draft));
  }

  function scheduleSnapshot(tab) {
    if (!needsDraft(tab)) return clearDraft(tab).catch(onToast);
    const id = draftIdFor(tab);
    cancel(id);
    timers.set(id, setTimeout(() => write(tab).catch(onToast), debounceMs));
  }

  async function flushAll(tabs = getTabs()) {
    await Promise.all(tabs.map(write));
    await Promise.all(writes.values());
  }

  async function inspect(draft) {
    const meta = draft.path ? await ipc.fileMeta(draft.path) : null;
    const diskContent = meta ? await ipc.readFile(draft.path) : null;
    return { ...draft, diskContent, diskMtime: meta?.mtime ?? 0 };
  }

  async function inventory(list) {
    const pending = [];
    for (const draft of list.drafts) {
      // Settings can be opened while a newer edit is still debouncing.
      if (getTabs().some(t => t.draftId === draft.draftId)) continue;
      const match = getTabs().find(t => t.doc === draft.doc &&
        (draft.path ? samePath(t.path, draft.path) : !t.path && t.name === draft.name));
      if (match) {
        if (needsDraft(match)) await write(match);
      } else {
        const row = await inspect(draft);
        if (row.diskContent !== draft.doc) {
          pending.push(row);
          continue;
        }
      }
      await ipc.recoveryDeleteDraft(draft.draftId);
    }
    pendingDrafts = pending;
    return { ...list, pendingDrafts };
  }

  async function bootCheck() {
    const list = await ipc.recoveryListDrafts();
    await ipc.recoveryMarkSessionStart(sessionId);
    return inventory(list);
  }

  async function refresh() {
    const list = await ipc.recoveryListDrafts();
    return inventory({ ...list, uncleanExit: list.uncleanExit && list.previousSession?.sessionId !== sessionId });
  }

  async function decide(ids, restore) {
    for (const draft of pendingDrafts.filter(d => ids.includes(d.draftId))) {
      if (restore) {
        const tab = await onRestoreDraft(await inspect(draft));
        if (tab) await write(tab);
      }
      await ipc.recoveryDeleteDraft(draft.draftId);
      pendingDrafts = pendingDrafts.filter(d => d !== draft);
    }
  }

  return { scheduleSnapshot, clearDraft, flushAll, bootCheck, refresh,
    get pendingDrafts() { return pendingDrafts; },
    restoreSelected: ids => decide(ids, true),
    discardSelected: ids => decide(ids, false),
    markCleanExit: () => ipc.recoveryMarkCleanExit(sessionId),
    resume: () => ipc.recoveryMarkSessionStart(sessionId),
  };
}
