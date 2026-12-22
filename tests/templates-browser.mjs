// Real headless Chrome E2E verification for LAME Document Template Center.
// Run after `npm run assets` with Playwright + local Google Chrome.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');

const appBundle = esbuild.buildSync({
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'Lame',
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { createTemplateCenter } from './src/app/templates/modal.js';
      export { createTabsIo } from './src/app/main/tabs-io.js';
      export { createMenusShortcuts } from './src/app/main/menus-shortcuts.js';
      export { createThemeLayout } from './src/app/main/theme-layout.js';
      export { createCommitQueue } from './src/app/automation/runner.js';
      export { createQuickOpen } from './src/app/quickopen.js';
      export { createEditor, isSameOrChildPath } from './src/app/editor6.js';
      export { createTabs } from './src/app/tabs.js';
      export { applyLocale, t } from './src/app/i18n.js';
      export { prefs, savePrefs } from './src/app/store.js';
    `,
  },
}).outputFiles[0].contents;

const html = readFileSync('src/index.html', 'utf8').replace('lib/app-bundle.js', 'mounted.js');

const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  if (req.url === '/mounted.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(appBundle);
  if (!/^\/lib\/(?:katex\/(?:fonts\/)?)?[\w.-]+(?:\.min)?\.(?:js|woff2|css)$/.test(req.url)) {
    return res.writeHead(404).end();
  }
  const type = req.url.endsWith('.js')
    ? 'text/javascript'
    : req.url.endsWith('.css')
      ? 'text/css'
      : 'font/woff2';
  res.writeHead(200, { 'Content-Type': type }).end(readFileSync('src' + req.url));
});

function mountApp() {
  const $ = (id) => document.getElementById(id);
  document.body.classList.remove('booting');
  Lame.prefs.autoSave = false;
  Lame.prefs.sidebarVisible = true;
  Lame.prefs.viewMode = 'split';
  Lame.applyLocale('zh');

  const state = {
    tabs: [],
    activeId: null,
    workspace: '/ws/demo-vault',
    workspaceSeq: 1,
    untitledSeq: 1,
    closedUntitledDocs: new Map(),
    outline: [],
  };

  const refs = {
    tabs: Lame.createTabs({ el: $('tabstrip') }),
    tree: { setActive() {}, async refresh() {} },
    editor: null,
    quickopen: null,
    templateCenter: null,
  };

  const ctx = {
    state,
    refs,
    $,
    enqueue: Lame.createCommitQueue(),
    uid: () => crypto.randomUUID(),
    isMac: () => true,
    fmtShortcut: (mac) => mac,
    activeTab: () => state.tabs.find((item) => item.id === state.activeId) || null,
    basename: (p) => String(p || '').split('/').filter(Boolean).at(-1) || '',
    shortenParent: (p) => p,
    samePath: (a, b) => a === b,
    isCaseInsensitiveOs: () => false,
    inPath: Lame.isSameOrChildPath,
    isImeComposing: () => false,
    versionDocKey: (tab) => (tab?.path ? tab.path : 'untitled/' + (tab?.name || 'doc')),
    trOr: (key, fallback) => {
      const v = Lame.t(key);
      return v === key ? fallback : v;
    },
    updateStatusbar() {
      const tab = ctx.activeTab();
      if ($('sb-path')) $('sb-path').textContent = tab ? (tab.path || tab.name) : '';
    },
    updateEmpty() {
      const hasTabs = state.tabs.length > 0;
      const ws = $('workspace');
      if (ws) {
        ws.classList.toggle('no-doc', !hasTabs);
        ws.classList.toggle('empty', !hasTabs);
      }
      $('empty-state')?.classList.toggle('hidden', hasTabs);
    },
    updateBreadcrumb() {
      const tab = ctx.activeTab();
      $('workspace').dataset.activeTab = tab ? tab.name : '';
    },
    scheduleRender() {
      const tab = ctx.activeTab();
      if ($('preview')) {
        $('preview').innerHTML = window.UnifiedRenderer
          ? window.UnifiedRenderer.renderMarkdown(tab?.doc || '')
          : (tab?.doc || '');
      }
    },
    buildOutline(lines) { state.outline = lines; },
    openTemplates(opts) { refs.templateCenter?.open(opts); },
  };

  const themeLayout = Lame.createThemeLayout(ctx);
  Object.assign(ctx, themeLayout);
  ctx.applyTheme();

  const noopDisk = {
    async writeFile() {},
    async readFile() { return ''; },
    async fileMeta() { return null; },
    async historyRename() { return false; },
    async pickSavePath() { return null; },
  };
  Object.assign(ctx, Lame.createTabsIo(ctx, noopDisk));
  const menus = Lame.createMenusShortcuts(ctx);
  Object.assign(ctx, menus);

  refs.editor = Lame.createEditor({
    textarea: $('editor'),
    prefs: Lame.prefs,
    onChange: (doc, origin, tabId) => ctx.updateTabDocument(tabId, doc, origin),
    onBackgroundTabEdit: ctx.updateTabDocument,
  });

  refs.templateCenter = Lame.createTemplateCenter({
    el: $('templates-modal'),
    getWorkspace: () => state.workspace,
    getCurrentDoc: () => {
      const tab = ctx.activeTab();
      return tab ? { name: tab.name, path: tab.path, content: refs.editor ? refs.editor.getValue() : tab.doc } : null;
    },
    onCreateDocument: (payload) => {
      ctx.createFromTemplate(payload);
    },
    onInsertIntoDocument: (content) => {
      if (!ctx.activeTab()) {
        ctx.createFromTemplate({ content });
        return;
      }
      refs.editor.insertAtCursor(content);
      refs.editor.focus();
    },
  });

  refs.quickopen = Lame.createQuickOpen({
    overlay: $('quickopen'),
    input: $('quickopen-input'),
    list: $('quickopen-list'),
    getWorkspace: () => state.workspace,
    getTabs: () => state.tabs,
    getRecent: () => [],
    getOutline: () => state.outline,
    getLineCount: () => (refs.editor && refs.editor.cm ? refs.editor.cm.lineCount() : 1),
    getCommands: () => ctx.buildPaletteCommands(),
    onOpen() {},
    onSelectTab(id) { ctx.activateTab(id); },
    onJumpLine() {},
    onRunCommand: (cmd) => cmd && typeof cmd.run === 'function' && cmd.run(),
    onClose: () => refs.editor && refs.editor.focus(),
  });

  $('empty-template')?.addEventListener('click', () => ctx.openTemplates({ mode: 'browse' }));
  $('btn-new-from-template')?.addEventListener('click', () => ctx.openTemplates({ mode: 'browse' }));
  $('btn-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.openMoreMenu();
  });
  ctx.setupShortcuts();
  ctx.updateEmpty();

  window.__TPL_TEST__ = {
    ctx,
    state,
    refs,
    setLang(lang) {
      Lame.applyLocale(lang);
      document.dispatchEvent(new CustomEvent('languagechange', { detail: { locale: lang } }));
    },
    setTheme(id) {
      Lame.prefs.theme.active = id;
      Lame.savePrefs();
      ctx.applyTheme();
    },
  };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const p = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  p.setDefaultTimeout(5000);

  const pageErrors = [];
  const consoleErrors = [];
  p.on('pageerror', (err) => { pageErrors.push(err.message); console.error('[pageerror]', err); });
  p.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
      console.error('[console.error]', msg.text());
    }
  });

  const boot = async () => {
    await p.goto(baseUrl);
    await p.evaluate(mountApp);
  };
  await boot();

  const modal = p.locator('#templates-modal');
  const box = p.locator('#templates-modal .templates-box');
  const cards = p.locator('#templates-modal .tpl-card');

  // 1. Open from empty-state button, sidebar toolbar button, and Command Palette (>模板 / >template)
  assert.ok(await p.locator('#empty-template').isVisible(), 'empty-state template button should be visible');
  await p.locator('#empty-template').click();
  await modal.waitFor({ state: 'visible' });
  assert.equal(await p.locator('#tpl-modal-title').innerText(), '模板中心');
  await p.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });

  await p.locator('#btn-new-from-template').click();
  await modal.waitFor({ state: 'visible' });
  // Backdrop click closes modal
  await modal.click({ position: { x: 8, y: 8 } });
  await modal.waitFor({ state: 'hidden' });

  // Command Palette (>模板)
  await p.evaluate(() => window.__TPL_TEST__.refs.quickopen.open('>'));
  await p.locator('#quickopen-input').fill('>模板');
  const firstCmd = p.locator('#quickopen-list .qo-item').first();
  await firstCmd.waitFor({ state: 'visible' });
  assert.ok((await firstCmd.innerText()).includes('模板'), 'Command Palette should match >模板');
  await p.keyboard.press('Enter');
  await modal.waitFor({ state: 'visible' });
  await p.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });

  // Command Palette (>template)
  await p.evaluate(() => window.__TPL_TEST__.refs.quickopen.open('>'));
  await p.locator('#quickopen-input').fill('>template');
  await firstCmd.waitFor({ state: 'visible' });
  await p.keyboard.press('Enter');
  await modal.waitFor({ state: 'visible' });
  await p.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });

  // Shortcut Shift+Meta+M opens Template Center
  await p.keyboard.press('Shift+Meta+m');
  await modal.waitFor({ state: 'visible' });
  console.log('PASS entry points: empty-state, sidebar toolbar, Command Palette (>模板 & >template), ⇧⌘M, Escape & backdrop');

  // 2. Category filter pills + keyword search
  assert.equal(await cards.count(), 7, 'should display 7 built-in templates under all');
  for (const [cat, expected] of [['work', 2], ['tech', 3], ['study', 1], ['personal', 1], ['custom', 0], ['all', 7]]) {
    await p.locator(`.tpl-cat-pill[data-cat="${cat}"]`).click();
    assert.equal(await cards.count(), expected, `category ${cat} should show ${expected} templates`);
  }

  const search = p.locator('[data-tpl-search="true"]');
  await search.fill('RFC');
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.first().getAttribute('data-tpl-id'), 'tech-rfc');
  await search.fill('no-such-template-999');
  assert.equal(await cards.count(), 0);
  await p.locator('.tpl-list-empty').waitFor({ state: 'visible' });
  await search.fill('');
  assert.equal(await cards.count(), 7);
  console.log('PASS category filter pills (all/work/tech/study/personal/custom) and keyword search');

  // 3. Select tech-rfc, fill custom variables, verify live preview + fenced code block preservation, create new doc
  await p.locator('.tpl-card[data-tpl-id="tech-rfc"] .tpl-card-main').click();
  const titleInput = p.locator('input[data-tpl-var="title"]');
  const authorInput = p.locator('input[data-tpl-var="author"]');
  const dateInput = p.locator('input[data-tpl-var="date"]');
  assert.match(await dateInput.inputValue(), /^\d{4}-\d{2}-\d{2}$/, 'date should be prefilled YYYY-MM-DD');

  await titleInput.fill('Distributed Cache');
  await authorInput.fill('Alice');

  const today = await dateInput.inputValue();
  const expectedFilename = `rfc-${today}-Distributed Cache.md`;
  assert.equal(await p.locator('[data-tpl-filename="true"]').innerText(), expectedFilename);

  const previewText = await p.locator('[data-tpl-preview="true"]').innerText();
  assert.ok(previewText.includes('Distributed Cache'), 'live preview should reflect title variable');
  assert.ok(previewText.includes('Alice'), 'live preview should reflect author variable');
  assert.ok(previewText.includes('{{example_placeholder}}'), 'fenced code block placeholder must remain untouched');

  await p.locator('[data-tpl-action="create-doc"]').click();
  await modal.waitFor({ state: 'hidden' });

  const createdTab = await p.evaluate(() => {
    const t = window.__TPL_TEST__.ctx.activeTab();
    return {
      count: window.__TPL_TEST__.state.tabs.length,
      name: t?.name,
      dirty: t?.dirty,
      path: t?.path,
      editorDoc: window.__TPL_TEST__.refs.editor.getValue(),
    };
  });
  assert.equal(createdTab.count, 1);
  assert.equal(createdTab.name, expectedFilename);
  assert.equal(createdTab.dirty, true);
  assert.equal(createdTab.path, null);
  assert.ok(createdTab.editorDoc.includes('RFC: Distributed Cache'));
  assert.ok(createdTab.editorDoc.includes('Alice'));
  assert.ok(createdTab.editorDoc.includes('{{example_placeholder}}'));
  console.log('PASS variable fill, live preview, fenced code preservation, and create new document tab');

  // 4. Insert into current document
  await p.evaluate(() => {
    const { refs, ctx } = window.__TPL_TEST__;
    const tab = ctx.activeTab();
    refs.editor.reloadTab(tab.id, '# Existing Note\n\nIntro line.\n');
    refs.editor.cm.setCursor(2, 0);
  });
  await p.locator('#btn-new-from-template').click();
  await modal.waitFor({ state: 'visible' });
  await p.locator('.tpl-card[data-tpl-id="weekly-report"] .tpl-card-main').click();
  await p.locator('input[data-tpl-var="title"]').fill('Sprint 42 Weekly');
  await p.locator('input[data-tpl-var="author"]').fill('Bob');
  await p.locator('[data-tpl-action="insert-current"]').click();
  await modal.waitFor({ state: 'hidden' });

  const afterInsert = await p.evaluate(() => ({
    tabCount: window.__TPL_TEST__.state.tabs.length,
    doc: window.__TPL_TEST__.refs.editor.getValue(),
  }));
  assert.equal(afterInsert.tabCount, 1, 'insert-current should keep existing tab count');
  assert.ok(afterInsert.doc.includes('# Existing Note'), 'existing content should remain');
  assert.ok(afterInsert.doc.includes('Sprint 42 Weekly') && afterInsert.doc.includes('Bob'), 'template content should be inserted');
  console.log('PASS insert rendered template into active document');

  // 5. Custom template: create with variable chips -> persist across reload -> edit -> export -> import (duplicate) -> delete with choiceDialog
  await p.locator('#btn-new-from-template').click();
  await modal.waitFor({ state: 'visible' });
  await p.locator('[data-tpl-action="new"]').click();

  // Inline validation on empty name
  await p.locator('[data-tpl-form-action="save"]').click();
  assert.ok((await p.locator('.tpl-form-error').innerText()).length > 0, 'empty name should show inline validation error');

  await p.locator('[data-tpl-field="name"]').fill('Sprint Kickoff');
  await p.locator('[data-tpl-field="category"]').selectOption('work');
  await p.locator('[data-tpl-field="description"]').fill('Kickoff checklist for sprint planning');
  await p.locator('[data-tpl-field="defaultFileName"]').fill('kickoff-{{date}}-{{title}}.md');
  await p.locator('[data-tpl-field="content"]').fill('Header: ');
  await p.locator('[data-tpl-var-chip="{{title}}"]').click();
  await p.locator('[data-tpl-field="content"]').evaluate((el) => { el.value += '\nDate: '; });
  await p.locator('[data-tpl-var-chip="{{date}}"]').click();
  await p.locator('[data-tpl-field="content"]').evaluate((el) => { el.value += '\nBy: '; });
  await p.locator('[data-tpl-var-chip="{{author:}}"]').click();
  const chipContent = await p.locator('[data-tpl-field="content"]').inputValue();
  assert.ok(chipContent.includes('{{title}}') && chipContent.includes('{{date}}') && chipContent.includes('{{author:}}'), 'quick variable chips should insert tokens');

  await p.locator('[data-tpl-form-action="save"]').click();
  await p.locator('.tpl-card[data-tpl-builtin="false"]').waitFor({ state: 'visible' });
  const savedCustom = await p.evaluate(() => JSON.parse(localStorage.getItem('lame.templates.custom.v1')));
  assert.equal(savedCustom.version, 1);
  assert.equal(savedCustom.items.length, 1);
  assert.equal(savedCustom.items[0].name, 'Sprint Kickoff');

  // Persist across full reload
  await boot();
  await p.locator('#empty-template').click();
  await modal.waitFor({ state: 'visible' });
  await p.locator('.tpl-cat-pill[data-cat="custom"]').click();
  assert.equal(await cards.count(), 1);
  assert.ok((await cards.first().innerText()).includes('Sprint Kickoff'));

  // Edit custom template
  const customCard = p.locator('.tpl-card[data-tpl-builtin="false"]').first();
  await customCard.hover();
  await customCard.locator('[data-tpl-card-action="edit"]').click();
  assert.equal(await p.locator('[data-tpl-field="name"]').inputValue(), 'Sprint Kickoff');
  await p.locator('[data-tpl-field="name"]').fill('Sprint Kickoff v2');
  await p.locator('[data-tpl-form-action="save"]').click();
  await p.locator('.tpl-card[data-tpl-builtin="false"] .tpl-card-name', { hasText: 'Sprint Kickoff v2' }).waitFor({ state: 'visible' });

  // Export JSON
  await customCard.hover();
  const [download] = await Promise.all([
    p.waitForEvent('download'),
    customCard.locator('[data-tpl-card-action="export"]').click(),
  ]);
  const exportedRaw = readFileSync(await download.path(), 'utf8');
  const exportedJson = JSON.parse(exportedRaw);
  assert.equal(exportedJson.app, 'LAME');
  assert.equal(exportedJson.type, 'document-template');
  assert.equal(exportedJson.version, 1);
  assert.equal(exportedJson.template.name, 'Sprint Kickoff v2');

  // Import invalid JSON shows error toast and keeps count 1
  await p.locator('.tpl-import-input').setInputFiles({
    name: 'broken.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{not valid json'),
  });
  await p.locator('.toast.error').waitFor({ state: 'visible' });
  assert.equal(await cards.count(), 1);

  // Import exported JSON -> duplicate-name disambiguation "Sprint Kickoff v2 (2)"
  await p.locator('.tpl-import-input').setInputFiles({
    name: 'kickoff.json',
    mimeType: 'application/json',
    buffer: Buffer.from(exportedRaw, 'utf8'),
  });
  await p.waitForFunction(() => document.querySelectorAll('#templates-modal .tpl-card[data-tpl-builtin="false"]').length === 2);
  const customNames = await p.locator('.tpl-card[data-tpl-builtin="false"] .tpl-card-name').allTextContents();
  assert.ok(customNames.includes('Sprint Kickoff v2 (2)'), `expected disambiguated duplicate name, got ${JSON.stringify(customNames)}`);

  // Delete with choiceDialog cancel -> still 2; then confirm -> back to 1
  const dupCard = p.locator('.tpl-card[data-tpl-builtin="false"]').filter({ hasText: 'Sprint Kickoff v2 (2)' });
  await dupCard.hover();
  await dupCard.locator('[data-tpl-card-action="delete"]').click();
  await p.locator('.choice-card').waitFor({ state: 'visible' });
  await p.locator('.choice-card .ghost').click();
  await p.locator('.choice-card').waitFor({ state: 'hidden' });
  assert.equal(await cards.count(), 2, 'cancel in choiceDialog must not delete template');

  await dupCard.hover();
  await dupCard.locator('[data-tpl-card-action="delete"]').click();
  await p.locator('.choice-card').waitFor({ state: 'visible' });
  await p.locator('.choice-card .danger').click();
  await p.locator('.choice-card').waitFor({ state: 'hidden' });
  assert.equal(await cards.count(), 1, 'confirm in choiceDialog must delete template');
  console.log('PASS custom CRUD: chips, validation, reload persistence, edit, export JSON, duplicate import, choiceDialog delete');

  // 6. Save current document as template
  await p.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  const currentDocContent = '# Release Checklist\n\n- Release Manager: {{owner:QA}}\n- Date: {{date}}\n';
  await p.evaluate((content) => {
    window.__TPL_TEST__.ctx.createFromTemplate({
      title: 'Release Checklist',
      filename: 'release-checklist.md',
      content,
    });
  }, currentDocContent);

  await p.locator('#btn-new-from-template').click();
  await modal.waitFor({ state: 'visible' });
  await p.locator('[data-tpl-action="save-current"]').click();
  assert.equal(await p.locator('[data-tpl-field="content"]').inputValue(), currentDocContent);
  assert.equal(await p.locator('[data-tpl-field="name"]').inputValue(), 'release-checklist');
  await p.locator('[data-tpl-form-action="save"]').click();
  await p.locator('.tpl-card[data-tpl-builtin="false"] .tpl-card-name', { hasText: 'release-checklist' }).waitFor({ state: 'visible' });

  // Verify XSS payloads in custom template name & preview content never execute
  await p.locator('[data-tpl-action="new"]').click();
  await p.locator('[data-tpl-field="name"]').fill('<img src=x onerror="window.__tplXss=1">');
  await p.locator('[data-tpl-field="content"]').fill('# Safe\n\n<script>window.__tplXss=2</script>\n<iframe src="javascript:window.__tplXss=3"></iframe>\n');
  await p.locator('[data-tpl-form-action="save"]').click();
  await p.locator('.tpl-card[data-tpl-builtin="false"] .tpl-card-name', { hasText: '<img src=x' }).waitFor({ state: 'visible' });
  const xssState = await p.evaluate(() => ({
    flag: window.__tplXss || 0,
    scripts: document.querySelectorAll('#templates-modal script, #templates-modal iframe').length,
  }));
  assert.equal(xssState.flag, 0, 'XSS payload must never execute');
  assert.equal(xssState.scripts, 0, 'preview must strip script and iframe elements');
  // Clean up XSS test card
  const xssCard = p.locator('.tpl-card[data-tpl-builtin="false"]').filter({ hasText: '<img src=x' });
  await xssCard.hover();
  await xssCard.locator('[data-tpl-card-action="delete"]').click();
  await p.locator('.choice-card .danger').click();
  await p.locator('.choice-card').waitFor({ state: 'hidden' });
  console.log('PASS save current document as template pre-populates form, saves cleanly, and blocks XSS');

  // 7. zh <-> en switching, light & dark modes, responsive 820x560 layout with zero overflow
  await p.locator('.tpl-cat-pill[data-cat="all"]').click();
  await p.evaluate(() => window.__TPL_TEST__.setLang('en'));
  assert.equal(await p.locator('#tpl-modal-title').innerText(), 'Template Center');
  assert.deepEqual(await p.locator('.tpl-cat-pill').allTextContents(), ['All', 'Work', 'Tech', 'Study', 'Personal', 'Custom']);
  assert.ok((await p.locator('.tpl-card[data-tpl-id="weekly-report"] .tpl-card-name').innerText()) === 'Weekly Report');

  for (const [lang, themeId, vp] of [
    ['en', 'ink', { width: 1280, height: 820 }],
    ['en', 'paper', { width: 820, height: 560 }],
    ['zh', 'ink', { width: 820, height: 560 }],
    ['zh', 'paper', { width: 820, height: 560 }],
  ]) {
    await p.setViewportSize(vp);
    await p.evaluate(({ lang, themeId }) => {
      window.__TPL_TEST__.setLang(lang);
      window.__TPL_TEST__.setTheme(themeId);
    }, { lang, themeId });
    await p.waitForTimeout(60);

    const metrics = await p.evaluate(() => {
      const m = document.querySelector('#templates-modal .templates-box');
      const rect = m.getBoundingClientRect();
      const createBtn = m.querySelector('[data-tpl-action="create-doc"]');
      const insertBtn = m.querySelector('[data-tpl-action="insert-current"]');
      const cRect = createBtn?.getBoundingClientRect();
      const iRect = insertBtn?.getBoundingClientRect();
      return {
        mode: document.documentElement.dataset.mode,
        vw: window.innerWidth,
        vh: window.innerHeight,
        docOverflowX: document.documentElement.scrollWidth - window.innerWidth,
        boxRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        boxOverflowX: m.scrollWidth - m.clientWidth,
        createVisible: Boolean(cRect && cRect.width > 0 && cRect.bottom <= rect.bottom + 1 && cRect.right <= rect.right + 1),
        insertVisible: Boolean(iRect && iRect.width > 0 && iRect.bottom <= rect.bottom + 1 && iRect.right <= rect.right + 1),
      };
    });

    assert.equal(metrics.mode, themeId === 'ink' ? 'dark' : 'light');
    assert.ok(metrics.docOverflowX <= 1, `${lang}/${themeId} ${vp.width}x${vp.height} doc horizontal overflow: ${metrics.docOverflowX}`);
    assert.ok(metrics.boxOverflowX <= 1, `${lang}/${themeId} ${vp.width}x${vp.height} modal horizontal overflow: ${metrics.boxOverflowX}`);
    assert.ok(
      metrics.boxRect.left >= 0 && metrics.boxRect.top >= 0 &&
      metrics.boxRect.right <= metrics.vw + 1 && metrics.boxRect.bottom <= metrics.vh + 1,
      `${lang}/${themeId} ${vp.width}x${vp.height} modal out of bounds: ${JSON.stringify(metrics.boxRect)}`,
    );
    assert.ok(metrics.createVisible && metrics.insertVisible, `${lang}/${themeId} ${vp.width}x${vp.height} footer buttons must stay visible inside modal`);
  }
  console.log('PASS zh <-> en live switching, light & dark modes, and 820x560 responsive zero-overflow layout');

  assert.deepEqual(pageErrors, [], `unexpected pageerror(s): ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `unexpected console.error(s): ${consoleErrors.join('; ')}`);
  console.log('ALL 7 E2E GROUPS PASSED (0 page errors, 0 console errors)');
} finally {
  await browser.close();
  server.close();
}
