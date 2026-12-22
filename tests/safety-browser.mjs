// Production CM6, tabs, safety controllers, IPC wrappers and Rust storage.
// Dialog choices are provided at the native boundary in a private temp directory.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import esbuild from 'esbuild';
import { startBackend } from './safety-backend.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const app = esbuild.buildSync({
  bundle: true, write: false, format: 'iife', globalName: 'Lame',
  stdin: { resolveDir: process.cwd(), contents: `
    export * as ipc from './src/app/ipc.js';
    export { createAutomationHost } from './src/app/main/automation-host.js';
    export { createMenusShortcuts } from './src/app/main/menus-shortcuts.js';
    export { createTabsIo } from './src/app/main/tabs-io.js';
    export { createCommitQueue } from './src/app/automation/runner.js';
    export { createEditor } from './src/app/editor6.js';
    export { createTabs } from './src/app/tabs.js';
    export { createSettings } from './src/app/settings.js';
    export { applyLocale, t } from './src/app/i18n.js';
    export { prefs } from './src/app/store.js';
    export { connectSafety } from './src/app/safety/recovery-modal.js';
    export { installDiagnostics } from './src/app/safety/diagnostics.js';
  ` },
}).outputFiles[0].contents;
const html = readFileSync('src/index.html', 'utf8').replace('lib/app-bundle.js', 'mounted.js');
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  if (req.url === '/mounted.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(app);
  if (!/^\/lib\/(?:katex\/(?:fonts\/)?)?[\w-]+(?:\.min)?\.(?:js|woff2|css)$/.test(req.url)) return res.writeHead(404).end();
  const type = req.url.endsWith('.js') ? 'text/javascript' : req.url.endsWith('.css') ? 'text/css' : 'font/woff2';
  res.writeHead(200, { 'Content-Type': type }).end(readFileSync('src' + req.url));
});

async function mount() {
  const $ = id => document.getElementById(id);
  document.body.classList.remove('booting');
  $('workspace').className = 'mode-editor';
  Lame.applyLocale('zh');
  const files = { ...Lame.ipc,
    pickSavePath: () => 'copy.md',
    pickExportPath: name => name,
    confirmDialog: message => window.confirm(message),
  };
  Lame.installDiagnostics({ ipc: files });
  const state = { tabs: [], workspace: null, workspaceSeq: 0, untitledSeq: 1, closedUntitledDocs: new Map() };
  const refs = {
    tabs: Lame.createTabs({ el: $('tabstrip'), onSelect: id => ctx.activateTab(id) }),
    tree: { setActive(path) { $('tree').dataset.active = path; } },
  };
  const ctx = {
    state, refs, $, enqueue: Lame.createCommitQueue(), uid: () => crypto.randomUUID(),
    activeTab: () => state.tabs.find(t => t.id === state.activeId),
    basename: path => path.split('/').at(-1), samePath: (a, b) => a === b,
    versionDocKey: tab => tab.path, trOr: Lame.t, fmtShortcut: mac => mac,
    updateStatusbar() { $('sb-path').textContent = ctx.activeTab()?.path ?? ''; },
    updateEmpty() { $('empty-state').classList.toggle('hidden', !!state.tabs.length); },
    updateBreadcrumb() { $('workspace').dataset.path = ctx.activeTab()?.path ?? ''; },
    scheduleRender() { $('preview').innerHTML = UnifiedRenderer.renderMarkdown(ctx.activeTab()?.doc ?? ''); },
    buildOutline(lines) { state.outline = lines; },
  };
  Object.assign(ctx, Lame.createTabsIo(ctx, files));
  refs.editor = Lame.createEditor({ textarea: $('editor'), prefs: Lame.prefs,
    onChange: (doc, origin, tabId) => ctx.updateTabDocument(tabId, doc, origin),
    onBackgroundTabEdit: ctx.updateTabDocument,
  });
  ctx.automation = Lame.createAutomationHost(ctx, files);
  ctx.safety = Lame.connectSafety(ctx, files);
  refs.settings = Lame.createSettings({ body: $('settings-body'), safety: ctx.safety, changeLocale: Lame.applyLocale });
  const view = refs.editor.cm.cm6;
  const menus = Lame.createMenusShortcuts(ctx);
  const edit = text => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  Object.assign(window, { ctx, files, view, menus, edit });
}

const backend = startBackend();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const p = await browser.newPage({ viewport: { width: 1080, height: 760 } });
  const errors = [];
  p.setDefaultTimeout(5500);
  p.on('pageerror', e => { errors.push(e.message); console.error(e); });
  p.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await p.exposeFunction('invokeRust', backend.invoke);
  await p.addInitScript(() => { window.__TAURI_INTERNALS__ = { invoke: (cmd, args) => window.invokeRust(cmd, args) }; });
  await p.goto('http://127.0.0.1:' + server.address().port);
  await p.evaluate(mount);
  const waitDisk = async condition => {
    const start = Date.now();
    while (!await condition()) {
      if (Date.now() - start > 5000) throw new Error('Disk operation timed out ' + condition);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  };
  const by = selector => p.locator(selector);
  const action = id => by('#conflict-modal [data-action="' + id + '"]').click();
  const recovery = by('#recovery-modal');
  const banner = by('#conflict-banner');
  const modal = by('#conflict-modal');
  const inventory = () => backend.invoke('recovery_list_drafts', {});
  const read = path => backend.invoke('read_file', { path });
  const write = (path, content) => backend.invoke('write_file', { path, content });
  const diskChange = async content => {
    await write('note.md', content);
    await p.evaluate(() => ctx.checkExternalChanges());
    await modal.waitFor();
  };

  // A real page reload without clean exit leaves the previous marker and WAL.
  await p.evaluate(async () => {
    await ctx.safety.boot();
    await files.writeFile('note.md', 'disk version');
    const t = ctx.createTab({ path: 'note.md', doc: 'disk version' });
    t.mtime = (await files.fileMeta(t.path)).mtime;
    await ctx.activateTab(t.id);
    edit('first draft');
    edit('new draft');
    await ctx.createFromTemplate({ filename: 'Idea.md', content: 'untitled text' });
  });
  await waitDisk(async () => (await inventory()).drafts.length === 2);
  await p.evaluate(() => localStorage.removeItem('lame.session.v1'));
  await p.reload();
  await p.evaluate(mount);
  await p.evaluate(() => { window.ready = ctx.safety.boot(); });
  await recovery.waitFor();
  assert.match(await by('#recovery-status').innerText(), /未正常退出/);
  assert.equal(await by('#recovery-list input:checked').count(), 2);
  const row = text => by('#recovery-list > div').filter({ hasText: text });
  await row('Idea.md').locator('button').click();
  assert.equal(await by('#recovery-preview').textContent(), 'untitled text');
  await row('Idea.md').locator('input').uncheck();
  await row('note.md').locator('button').click();
  await by('#recovery-preview .diff-readonly').waitFor();
  assert.match(await by('#recovery-preview').textContent(), /disk version/);
  assert.equal(await by('#recovery-preview [contenteditable=true]').count(), 0);
  const oldIds = (await inventory()).drafts.map(d => d.draftId);
  await by('#recovery-restore').click();
  await p.evaluate(() => ready);
  assert.deepEqual(await p.evaluate(() => [ctx.activeTab().dirty, ctx.activeTab().savedDoc, view.state.doc.toString()]),
    [true, 'disk version', 'new draft']);
  assert.equal((await inventory()).drafts.filter(d => oldIds.includes(d.draftId)).length, 1);
  assert.equal(await read('note.md'), 'disk version');
  console.log('PASS crash reload, two real WAL records, text and read-only diff, selective restore into CM6');

  await p.evaluate(() => {
    window.commands = menus.buildPaletteCommands().filter(c => c.id.startsWith('safety.'));
    window.pending = commands.find(c => c.id === 'safety.recovery').run();
  });
  assert.equal(await p.evaluate(() => commands.length), 2);
  await recovery.waitFor();
  await p.keyboard.press('Escape');
  await p.evaluate(() => pending);
  assert.equal(await p.evaluate(() => ctx.safety.count()), 1);
  await p.evaluate(() => { window.pending = ctx.safety.view(); });
  await by('#recovery-discard').click();
  await p.evaluate(() => pending);
  assert.ok((await inventory()).drafts.every(d => !oldIds.includes(d.draftId)));
  console.log('PASS command palette, Escape deferral, discard preserves active WAL');

  await diskChange('external version');
  await by('#conflict-preview .diff-readonly').waitFor();
  assert.match(await by('#conflict-preview').textContent(), /external version/);
  assert.equal(await by('#conflict-modal button:visible').count(), 4);
  await action('dismiss');
  await banner.waitFor();
  await p.evaluate(async () => {
    const original = ctx.activeTab();
    await ctx.activateTab(ctx.createTab({ doc: '' }).id);
    if (!document.getElementById('conflict-banner').classList.contains('hidden')) throw new Error('Banner leaked');
    await ctx.activateTab(original.id);
    await ctx.checkExternalChanges();
  });
  assert.equal(await modal.isVisible(), false);
  await by('#conflict-resolve').click();
  await action('reload');
  await p.waitForFunction(() => view.state.doc.toString() === 'external version' && !ctx.activeTab().dirty);
  assert.equal(await banner.isVisible(), false);
  const [version] = await backend.invoke('history_list', { docKey: 'note.md' });
  assert.equal(await backend.invoke('history_doc', { commitId: version.full_id }), 'new draft');
  assert.equal((await inventory()).drafts.length, 0);
  console.log('PASS conflict diff, dismiss, tab-scoped banner, reload, Git history and WAL cleanup');

  await p.evaluate(() => edit('keep this'));
  await diskChange('external again');
  await action('keep');
  await p.waitForFunction(() => !ctx.activeTab().dirty);
  assert.equal(await read('note.md'), 'keep this');
  await p.evaluate(() => edit('separate copy'));
  await diskChange('preserve the original');
  await action('as');
  await p.waitForFunction(() => ctx.activeTab().path === 'copy.md' && !ctx.activeTab().conflict);
  assert.equal(await read('note.md'), 'preserve the original');
  assert.equal(await read('copy.md'), 'separate copy');
  console.log('PASS keep local and save as write the correct disk versions');

  await backend.invoke('remove_path', { path: 'copy.md' });
  await p.evaluate(() => ctx.checkExternalChanges());
  await modal.waitFor();
  await p.keyboard.press('Escape');
  await by('#conflict-resolve').click();
  await action('recreate');
  await p.waitForFunction(() => !ctx.activeTab().conflict);
  assert.equal(await read('copy.md'), 'separate copy');
  console.log('PASS external deletion, Escape banner and exclusive file recreation');

  await p.setViewportSize({ width: 820, height: 560 });
  await p.evaluate(async () => {
    document.documentElement.dataset.mode = 'dark';
    edit('newer local changes');
    await files.recoverySaveDraft({ draftId: 'prior', path: 'copy.md', tabId: 'previous',
      doc: 'previous session', name: 'copy.md', savedDocHash: 'base', baseMtime: 1, updatedAt: Date.now() });
    window.pending = ctx.safety.view();
  });
  await recovery.waitFor();
  assert.ok(await recovery.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await by('#recovery-restore').click();
  await p.evaluate(() => pending);
  assert.deepEqual(await p.evaluate(() => [
    ctx.activeTab().path, view.state.doc.toString(), ctx.activeTab().dirty,
    ctx.state.tabs.find(t => !t.path && t.dirty).doc,
  ]), ['copy.md', 'previous session', true, 'newer local changes']);
  assert.equal(await read('copy.md'), 'separate copy');
  await p.evaluate(() => { window.closing = ctx.closeTab(ctx.activeTab().id); });
  await by('.choice-actions .danger').click();
  assert.ok(await p.evaluate(() => closing));
  assert.deepEqual((await inventory()).drafts.map(d => d.doc), ['newer local changes']);
  console.log('PASS dark narrow recovery into an open dirty tab, preserve competing buffer and explicit close');

  await p.evaluate(async () => {
    window.dispatchEvent(new ErrorEvent('error', { message: 'diagnostic case api_key=privateValue' }));
    $('settings').classList.remove('hidden');
    ctx.refs.settings.render();
    function $(id) { return document.getElementById(id); }
  });
  await by('#safety-exportDiag').scrollIntoViewIfNeeded();
  assert.match(await by('[data-section=safety].set-group').innerText(), /数据安全与诊断/);
  await by('#settings-body').getByText('English', { exact: true }).first().click();
  await by('#safety-exportDiag').filter({ hasText: 'Export Diagnostics Report' }).waitFor();
  await by('#safety-exportDiag').click();
  await by('.toast-text').filter({ hasText: 'Diagnostics exported' }).waitFor();
  const report = await read('lame-diagnostics.txt');
  assert.match(report, /diagnostic case \[REDACTED\]/);
  assert.doesNotMatch(report, /privateValue/);
  p.once('dialog', dialog => dialog.accept());
  await by('#safety-clear').click();
  await waitDisk(async () => (await backend.invoke('diag_summary', {})).totalBytes === 0);
  await by('#settings-body').getByText('中文', { exact: true }).first().click();
  await by('#safety-recovery').click();
  await recovery.waitFor();
  assert.match(await by('#recovery-status').innerText(), /没有待处理/);
  await by('#recovery-later').click();
  assert.doesNotMatch(await by('[data-section=safety].set-group').innerText(), /safety\./);
  assert.deepEqual(errors, []);
  console.log('PASS settings, zh/en switching, redacted Rust export, log clearing, empty recovery');
} finally {
  await browser.close();
  server.close();
  await backend.close();
}
