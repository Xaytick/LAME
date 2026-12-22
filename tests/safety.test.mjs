import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import esbuild from 'esbuild';
import { startBackend } from './safety-backend.mjs';

const storage = new Map();
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
globalThis.document = Object.assign(new EventTarget(), { readyState: 'loading', getElementById: () => null });
globalThis.window = new EventTarget();
const module = {};
const bundle = esbuild.buildSync({ bundle: true, platform: 'browser', format: 'cjs', write: false,
  stdin: { resolveDir: process.cwd(), contents: `
    export * as ipc from './src/app/ipc.js';
    export { DICT } from './src/app/i18n.js';
    export { createTabsIo } from './src/app/main/tabs-io.js';
    export { confirmTrash } from './src/app/tree.js';
    export { createCommitQueue } from './src/app/automation/runner.js';
    export * from './src/app/safety/draft-recovery.js';
    export * from './src/app/safety/diagnostics.js';
  ` },
});
new Function('module', bundle.outputFiles[0].text)(module);
const { ipc, createDraftRecovery, createTabsIo, createCommitQueue, confirmTrash,
  installDiagnostics, redactSecrets, DICT } = module.exports;
const backend = startBackend();
const calls = [];
globalThis.window = { __TAURI_INTERNALS__: { invoke(cmd, args) {
  calls.push(cmd);
  return backend.invoke(cmd, args);
} } };

let passed = 0;
async function test(name, action) {
  await action();
  console.log('PASS', name);
  passed++;
}
const tab = { id: '../bad/名字'.repeat(12), name: 'memo', path: null, doc: 'one', savedDoc: '', dirty: false, mtime: 0 };
const recovery = options => createDraftRecovery({ ipc, getTabs: () => [], onToast: assert.fail, ...options });
const records = async () => (await ipc.recoveryListDrafts()).drafts;
const writeDraft = (draftId, path, doc) => ipc.recoverySaveDraft({
  draftId, path, doc, tabId: draftId, name: path ?? draftId, baseMtime: 0, savedDocHash: 'test', updatedAt: Date.now(),
});

try {
  await test('stable safe ID, nonempty untitled debounce, UTF-8 payload and clean deletion', async () => {
    const drafts = recovery({ debounceMs: 30 });
    drafts.scheduleSnapshot(tab);
    tab.doc = 'two文';
    drafts.scheduleSnapshot(tab);
    assert.equal((await records()).length, 0);
    await delay(60);
    const [saved] = await records();
    assert.match(saved.draftId, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal(saved.doc, tab.doc);
    assert.equal(saved.bytes, 6);
    assert.equal(calls.filter(c => c === 'recovery_save_draft').length, 1);
    tab.path = 'memo.md';
    tab.dirty = true;
    tab.doc = '';
    await drafts.flushAll([tab]);
    assert.equal((await records())[0].draftId, saved.draftId);
    tab.dirty = false;
    await drafts.scheduleSnapshot(tab);
    assert.deepEqual(await records(), []);
  });

  await test('close during write serializes deletion after save and cancels timers', async () => {
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const d = recovery({ ipc: { ...ipc, async recoverySaveDraft(value) { await barrier; await ipc.recoverySaveDraft(value); } } });
    tab.dirty = true;
    d.scheduleSnapshot(tab);
    const flush = d.flushAll([tab]);
    const deletion = d.clearDraft(tab);
    release();
    await Promise.all([flush, deletion]);
    assert.deepEqual(await records(), []);
  });

  await test('list before marker, old session detection, disk and tab dedup, restore/discard and clean exit', async () => {
    await ipc.recoveryMarkSessionStart('prior');
    await ipc.writeFile('test.md', 'disk');
    await writeDraft('equal', 'test.md', 'disk');
    await writeDraft('open', null, 'open tab');
    await writeDraft('diff', 'test.md', 'draft');
    await writeDraft('missing', 'gone.md', 'keep');
    const restored = [];
    const opened = { ...tab, id: 'live', draftId: undefined, name: 'open', path: null, doc: 'open tab', dirty: true };
    const d = recovery({ getTabs: () => [opened], onRestoreDraft: draft => { restored.push(draft); } });
    calls.length = 0;
    const list = await d.bootCheck();
    assert.deepEqual(calls.slice(0, 2), ['recovery_list_drafts', 'recovery_mark_session_start']);
    assert.equal(list.uncleanExit, true);
    assert.equal(list.previousSession.sessionId, 'prior');
    assert.deepEqual(d.pendingDrafts.map(v => v.draftId).sort(), ['diff', 'missing']);
    assert.equal((await d.refresh()).uncleanExit, false);
    await d.restoreSelected(['diff']);
    assert.equal(restored[0].diskContent, 'disk');
    assert.equal(restored[0].doc, 'draft');
    await d.discardSelected(['missing']);
    assert.deepEqual((await records()).map(d => d.draftId), ['tab_live']);
    await d.clearDraft(opened);
    await d.markCleanExit();
    assert.equal((await ipc.recoveryListDrafts()).uncleanExit, false);
  });

  await test('restore failure leaves the orphan on disk', async () => {
    await writeDraft('orphan', null, 'retain');
    const d = recovery({ onRestoreDraft() { throw new Error('restore failed'); } });
    await d.refresh();
    await assert.rejects(d.restoreSelected(['orphan']), /restore failed/);
    assert.equal((await records())[0].doc, 'retain');
    await d.discardSelected(['orphan']);
  });

  await test('trash success, failure, explicit permanent consent and cancellation', async () => {
    const entry = { path: 'trash.md', name: 'trash.md' };
    for (const [answers, available, expected] of [
      [[false], true, false], [[true], true, 'trash'], [[true, false], false, false], [[true, true], false, 'permanent'],
    ]) {
      await ipc.writeFile(entry.path, 'original');
      const prompts = [];
      const result = await confirmTrash(entry, available ? 'macos' : 'windows', {
        confirmDialog(message) { prompts.push(message); return answers.shift(); },
        async trashPath(path) {
          if (!available) throw new Error('TrashUnavailable');
          // Use a private bin so the test never modifies the user's Finder trash.
          await ipc.renamePath(path, 'trash-bin.md');
        },
        async removePath(path) {
          assert.equal(prompts.length, 2);
          assert.match(prompts[1], /永久删除/);
          await ipc.removePath(path);
        },
      });
      assert.equal(result, expected);
      assert.match(prompts[0], available ? /废纸篓/ : /回收站/);
      assert.equal(answers.length, 0);
      if (!expected) assert.equal(await ipc.readFile(entry.path), 'original');
      else assert.equal(await ipc.fileMeta(entry.path), null);
      if (expected === 'trash') assert.equal(await ipc.readFile('trash-bin.md'), 'original');
    }
  });

  const state = { tabs: [], activeId: null, closedUntitledDocs: new Map(), untitledSeq: 1 };
  const events = [];
  const editor = {
    flushPending: id => events.push(['flush', id]), reloadTab: (id, doc) => events.push(['reload', doc]),
    closeTab: id => events.push(['close', id]), setModeForPath: path => events.push(['mode', path]),
    redecorate: () => events.push('decorations'),
  };
  const ctx = { state, refs: { editor, tabs: { render: tabs => events.push(['render', tabs.length]) },
    tree: { setActive: path => events.push(['tree', path]) } },
    $: () => null, samePath: (a, b) => a === b, uid: () => crypto.randomUUID(), basename: path => path,
    activeTab: () => state.tabs.find(t => t.id === state.activeId), enqueue: createCommitQueue(),
    updateStatusbar: () => events.push('status'), updateBreadcrumb: () => events.push('path'),
    updateEmpty: () => events.push('empty'), scheduleRender: () => events.push('preview'),
    versionDocKey: tab => tab.path, automation: { onDocumentSaved: b => events.push(['saved', b.path]) },
  };
  const files = { ...ipc, pickSavePath: path => 'copy-' + path, quitApp: () => calls.push('quit') };
  Object.assign(ctx, createTabsIo(ctx, files));
  const doc = ctx.createTab({ path: 'work.md', doc: 'local', dirty: true, savedDoc: 'original' });
  state.activeId = doc.id;
  const resolve = action => ctx.conflicts.resolve(doc, doc.conflict, doc.revision, action);
  async function change(text) {
    await delay(5);
    await ipc.writeFile(doc.path, text);
  }

  await test('stale autosave surfaces conflict, dismissal persists, stale approval never overwrites', async () => {
    await change('second');
    assert.equal(await ctx.autoSaveTab(doc, doc.doc), false);
    const first = doc.conflict;
    assert.equal(first.kind, 'modified');
    await resolve('dismiss');
    await ctx.checkExternalChanges();
    assert.equal(doc.conflict, first);
    await change('third');
    assert.equal(await resolve('keep'), false);
    assert.equal(doc.conflict.diskContent, 'third');
    assert.equal(await ipc.readFile(doc.path), 'third');
    assert.equal(await ctx.saveTab(doc), false);
    assert.equal(await ipc.readFile(doc.path), 'third');
  });
  await test('reload records actual local history before replacing the editor', async () => {
    assert.ok(await resolve('reload'));
    assert.equal(doc.doc, 'third');
    assert.equal(doc.dirty, false);
    assert.equal(doc.conflict, null);
    const [version] = await ipc.historyList(doc.path);
    assert.equal(await ipc.historyDoc(version.full_id), 'local');
    assert.ok(events.some(e => e[0] === 'reload' && e[1] === 'third'));
  });
  await test('identical external content becomes clean without reloading, keep and save as retain the right versions', async () => {
    ctx.updateTabDocument(doc.id, 'same');
    await change('same');
    await ctx.checkExternalChanges();
    assert.equal(doc.savedDoc, 'same');
    assert.equal(doc.dirty, false);
    assert.ok(!events.some(e => e[0] === 'reload' && e[1] === 'same'));
    ctx.updateTabDocument(doc.id, 'local edit');
    await change('other');
    await ctx.checkExternalChanges();
    assert.ok(await resolve('keep'));
    assert.equal(await ipc.readFile(doc.path), 'local edit');
    ctx.updateTabDocument(doc.id, 'copy');
    await change('other edit');
    await ctx.checkExternalChanges();
    assert.ok(await resolve('as'));
    assert.equal(await ipc.readFile('work.md'), 'other edit');
    assert.equal(await ipc.readFile('copy-work.md'), 'copy');
  });
  await test('deletion on a clean tab, exclusive recreate, save as, and explicit close', async () => {
    for (const action of ['recreate', 'as', 'close']) {
      await ipc.removePath(doc.path);
      await ctx.checkExternalChanges();
      assert.equal(doc.conflict.kind, 'deleted');
      if (action === 'close') state.activeId = null;
      assert.ok(await resolve(action));
      if (action !== 'close') assert.equal(await ipc.readFile(doc.path), 'copy');
      else assert.equal(state.tabs.length, 0);
    }
    assert.ok(calls.includes('create_file_exclusive'));
  });
  await test('clean exit writes the session marker transition before quit', async () => {
    ctx.drafts = recovery({ getTabs: () => state.tabs });
    await ctx.drafts.bootCheck();
    assert.ok(await ctx.requestAppExit({ quit: true }));
    assert.deepEqual(calls.slice(-2), ['recovery_mark_clean_exit', 'quit']);
  });

  await test('secrets, both window events, sliding rate limit and listener removal', async () => {
    const secret = 'authorization: Bearer sentinel\n{"api_key":"sentinel with spaces"} password=sentinel&token=sentinel sk-sentinel1111';
    assert.doesNotMatch(redactSecrets(secret), /sentinel/);
    let now = 0;
    const target = new EventTarget();
    const logs = [];
    const remove = installDiagnostics({ ipc: { diagLog: (...args) => logs.push(args) }, target, now: () => now });
    const send = () => target.dispatchEvent(Object.assign(new Event('error'), { message: secret }));
    target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error(secret) }));
    now = 100;
    for (let i = 0; i < 60; i++) send();
    assert.equal(logs.length, 30);
    now = 60000;
    send(); send();
    assert.equal(logs.length, 31);
    assert.equal(logs[0][1], 'window.unhandledrejection');
    assert.doesNotMatch(JSON.stringify(logs), /sentinel/);
    remove();
    now += 60000;
    send();
    assert.equal(logs.length, 31);
  });
  await test('diagnostic IPC rejection reports once without unhandled recursion', async () => {
    const target = new EventTarget();
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const remove = installDiagnostics({ ipc: { async diagLog() { throw new Error('log unavailable'); } }, target });
      target.dispatchEvent(Object.assign(new Event('error'), { message: 'test' }));
      await delay(5);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0][0], /Diagnostic capture failed/);
      remove();
    } finally { console.warn = warn; }
  });
  await test('safety translations have matching placeholders', () => {
    for (const key of new Set([...Object.keys(DICT.zh), ...Object.keys(DICT.en)])) {
      if (!/^(safety\.|tree\.trash|ipc\.errTrash)/.test(key)) continue;
      assert.ok(DICT.zh[key] && DICT.en[key], key);
      const fields = s => [...s.matchAll(/\{\w+\}/g)].map(m => m[0]).sort();
      assert.deepEqual(fields(DICT.zh[key]), fields(DICT.en[key]), key);
    }
  });
  console.log(passed + ' safety tests passed');
} finally {
  await backend.close();
}
