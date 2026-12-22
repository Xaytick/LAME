// Headless Chrome E2E verification for minimal Agent UI, icon grouping, and fast hover tooltips.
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
      export { createThemeLayout } from './src/app/main/theme-layout.js';
      export { createSessions } from './src/app/chat/sessions.js';
      export { pulseButton, initFastTooltips } from './src/app/ui.js';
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
  const type = req.url.endsWith('.js') ? 'text/javascript' : req.url.endsWith('.css') ? 'text/css' : 'font/woff2';
  res.writeHead(200, { 'Content-Type': type }).end(readFileSync('src' + req.url));
});

const browser = await chromium.launch({ channel: 'chrome', headless: true });

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on('pageerror', (err) => {
    errors.push(err.message);
    console.error('[pageerror]', err);
  });
  page.setDefaultTimeout(5000);

  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    document.body.classList.remove('booting');
    localStorage.clear();
    Lame.applyLocale('zh');
    Lame.initFastTooltips();
    Lame.prefs.viewMode = 'editor';
    Lame.prefs.splitDir = 'h';
    Lame.prefs.chatVisible = true;

    const state = { zenMode: false, tabs: [], activeId: null, outline: [], cursorLine: 1 };
    const ctx = {
      state,
      refs: {},
      $,
      trOr: (k, fb) => {
        const v = Lame.t(k);
        return v && v !== k ? v : fb;
      },
      activeTab: () => null,
      updateBreadcrumb() {},
      scheduleRender() {},
      buildOutline() {},
      extractOutlineFromDoc: () => [],
      highlightOutline() {},
      hideStatsPopover() {},
    };
    const layout = Lame.createThemeLayout(ctx);
    layout.applyLayout();

    $('mode-editor').addEventListener('click', (e) => { Lame.pulseButton(e.currentTarget); layout.setViewMode('editor'); });
    $('mode-split').addEventListener('click', (e) => {
      Lame.pulseButton(e.currentTarget);
      if (Lame.prefs.viewMode === 'split') layout.switchSplitDir();
      else layout.setViewMode('split');
    });
    $('mode-preview').addEventListener('click', (e) => { Lame.pulseButton(e.currentTarget); layout.setViewMode('preview'); });

    const svgEl = (id) => {
      const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      s.setAttribute('viewBox', '0 0 24 24');
      const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      u.setAttribute('href', '#' + id);
      s.appendChild(u);
      return s;
    };
    const sessions = Lame.createSessions({
      dom: {
        panel: $('chat-panel'),
        sessionsEl: $('chat-sessions'),
        sessionPill: $('chat-session-pill'),
        sessionFilterEl: $('chat-session-filter'),
        chatNewBtn: $('chat-new'),
      },
      getWorkspace: () => '/ws',
      svgEl,
      onRenderMessages() {},
      onAppendMessageNode() {},
      isRenderedSession: () => true,
      onFocusInput: () => $('chat-input').focus(),
    });
    sessions.ensureSession();
    sessions.setSessionsCollapsed(true, { persistPref: false });
    sessions.renderSessions();
    window.__uiTest = { layout, sessions };
  });

  // 1. Icon-only automation button & titlebar domain separators
  const autoBtn = page.locator('#btn-automations');
  assert.equal((await autoBtn.innerText()).trim(), '');
  const autoBox = await autoBtn.boundingBox();
  const chatBox = await page.locator('#btn-chat').boundingBox();
  assert.ok(Math.abs(autoBox.width - chatBox.width) <= 1 && Math.abs(autoBox.height - chatBox.height) <= 1);
  assert.equal(await page.locator('.tb-actions .tb-sep').count(), 3);
  console.log('PASS 1: #btn-automations is icon-only and titlebar buttons are cleanly grouped');

  // 2. Dual-state merged Split button
  assert.equal(await page.locator('#btn-split-dir').count(), 0);
  const splitBtn = page.locator('#mode-split');
  await splitBtn.click();
  assert.equal(await splitBtn.locator('use').getAttribute('href'), '#i-split');
  await splitBtn.click();
  assert.equal(await splitBtn.locator('use').getAttribute('href'), '#i-split-v');
  await page.locator('#toast-host .toast', { hasText: '已切换为上下分屏' }).waitFor();
  await splitBtn.click();
  assert.equal(await splitBtn.locator('use').getAttribute('href'), '#i-split');
  console.log('PASS 2: merged Split button enters split and toggles h <-> v');

  // 3. Minimal single-row Agent header + floating session popover
  assert.equal(await page.locator('.chat-head-title').count(), 0);
  assert.equal(await page.locator('#chat-templates, #chat-edit, #chat-skills').count(), 0);
  assert.deepEqual(
    await page.locator('.chat-head-actions button').evaluateAll((els) => els.map((e) => e.id)),
    ['chat-new', 'chat-more', 'chat-close'],
  );
  await page.locator('#chat-session-pill').click();
  const drawer = page.locator('#chat-sessions-drawer');
  await drawer.waitFor({ state: 'visible' });
  assert.equal(await drawer.evaluate((el) => getComputedStyle(el).position), 'absolute');
  await page.locator('#chat-messages').click({ position: { x: 40, y: 200 } });
  await drawer.waitFor({ state: 'hidden' });
  console.log('PASS 3: single-row Agent header & floating session popover auto-closes outside');

  // 4. Minimal empty canvas (with hand-drawn logo) + Cursor/Claude single-row grouped icon composer
  assert.equal(await page.locator('.chat-context-row, .chat-empty-actions, .chat-empty-auto').count(), 0);
  assert.ok(await page.locator('.chat-empty-sketch').isVisible());
  assert.ok(await page.locator('.chat-empty-minimal').isVisible());
  assert.equal(await page.locator('.chat-compose-actions .chat-tool-group').count(), 2);
  assert.equal(await page.locator('.chat-compose-actions .chat-bar-sep').count(), 1);
  assert.equal(await page.locator('.chat-compose-actions .chat-tool-btn').count(), 5);
  assert.equal((await page.locator('#chat-send').innerText()).trim(), '');
  console.log('PASS 4: serene minimal empty state & single-row grouped icon composer');

  // 5. Fast hover tooltips (~180ms first show, instant glide between adjacent icons, suppresses native title)
  const tip = page.locator('#fast-tooltip');
  await page.locator('#chat-attach').hover();
  await tip.waitFor({ state: 'visible', timeout: 500 });
  assert.match(await tip.innerText(), /添加文件或图片/);
  assert.equal(await page.locator('#chat-attach').getAttribute('title'), null);
  await page.locator('#chat-kb-btn').hover();
  assert.match(await tip.innerText(), /知识库/);
  await page.locator('#chat-web-btn').hover();
  assert.match(await tip.innerText(), /联网搜索/);
  console.log('PASS 5: global fast hover tooltips appear rapidly and glide instantly across icons');

  // 6. Smart #chat-new anti-duplicate empty session guard
  await page.locator('#chat-new').click();
  assert.equal(await page.evaluate(() => window.__uiTest.sessions.sessions().length), 1);
  await page.locator('#toast-host .toast', { hasText: '当前已是空白新会话' }).waitFor();
  await page.evaluate(() => {
    window.__uiTest.sessions.active().messages.push({ id: 'm1', role: 'user', content: 'hello' });
  });
  await page.locator('#chat-new').click();
  assert.equal(await page.evaluate(() => window.__uiTest.sessions.sessions().length), 2);
  await page.locator('#toast-host .toast', { hasText: '已新建会话' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS 6: #chat-new anti-duplicate guard & feedback work cleanly with zero errors');
} finally {
  await browser.close();
  server.close();
}
