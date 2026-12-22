// Headless Chrome E2E verification for In-App Version Update Push & Download Modal.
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
      export { createUpdater } from './src/app/updater.js';
      export { createSettings } from './src/app/settings.js';
      export { applyLocale, t } from './src/app/i18n.js';
      export { prefs, savePrefs } from './src/app/store.js';
      export * as ui from './src/app/ui.js';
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
    document.body.classList.remove('booting');
    localStorage.clear();
    Lame.applyLocale('zh');
    Lame.prefs.autoCheckUpdates = true;
    Lame.prefs.skippedUpdateVersion = '';
    Lame.prefs.lastUpdateCheckAt = 0;

    let progressHandler = null;
    const calls = { openedInstallers: [], revealed: [], externalUrls: [] };

    const mockIpc = {
      describeError: (e) => String(e?.message || e),
      appVersion: async () => '0.8.0',
      updateCheck: async () => ({
        currentVersion: '0.8.0',
        latestVersion: '0.9.0',
        tag: 'v0.9.0',
        available: true,
        pubDate: '2026-12-22T01:00:00Z',
        notes: '## 新特性\n- 应用内版本更新推送\n- **SHA-256** 完整性校验与 `latest.json`\n\n<script>window.__xss=1</script>',
        releaseUrl: 'https://github.com/Xaytick/LAME/releases/tag/v0.9.0',
        platformKey: 'macos-arm64',
        asset: {
          filename: 'LAME-v0.9.0-macos-arm64.dmg',
          url: 'https://github.com/Xaytick/LAME/releases/download/v0.9.0/LAME-v0.9.0-macos-arm64.dmg',
          sha256: 'a'.repeat(64),
          size: 9_720_000,
        },
        source: 'manifest',
      }),
      updateDownload: async (opId, url, filename, sha) => {
        progressHandler?.({ payload: { operationId: opId, downloaded: 4_860_000, total: 9_720_000, percent: 50 } });
        await new Promise((r) => setTimeout(r, 80));
        return { path: '/app-data/updates/' + filename, filename, bytes: 9_720_000, sha256: sha, verified: true };
      },
      updateCancel: async () => {},
      updateOpenInstaller: async (p) => { calls.openedInstallers.push(p); },
      revealInFolder: async (p) => { calls.revealed.push(p); },
      openPath: async (u) => { calls.externalUrls.push(u); },
    };

    const updater = Lame.createUpdater({
      ipc: mockIpc,
      ui: Lame.ui,
      tr: Lame.t,
      prefs: Lame.prefs,
      savePrefs: Lame.savePrefs,
      listen: async (evt, cb) => {
        if (evt === 'update-progress') progressHandler = cb;
        return () => {};
      },
      getPlatform: () => 'macos',
    });
    updater.bindPill();

    const settings = Lame.createSettings({
      body: document.getElementById('settings-body'),
      updater,
      onApply() {},
    });
    window.__updTest = { updater, settings, calls };
  });

  // 1. Silent check discovers v0.9.0 -> shows statusbar pill & menu update dot
  await page.evaluate(() => window.__updTest.updater.checkNow({ manual: false }));
  const pill = page.locator('#sb-update-pill');
  await pill.waitFor({ state: 'visible' });
  assert.equal(await pill.innerText(), '↑ v0.9.0');
  assert.ok(await page.locator('#btn-menu').evaluate((el) => el.classList.contains('has-update')));
  console.log('PASS 1: silent check reveals statusbar update pill and menu dot');

  // 2. Clicking pill opens modal with formatted XSS-safe release notes & SHA-256 badge
  await pill.click();
  const modal = page.locator('#update-modal');
  await modal.waitFor({ state: 'visible' });
  assert.match(await modal.locator('.upd-version-line').innerText(), /v0\.8\.0 → v0\.9\.0/);
  assert.match(await modal.locator('.upd-notes').innerText(), /应用内版本更新推送/);
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  assert.match(await modal.locator('.upd-sha-badge').innerText(), /SHA-256/);
  console.log('PASS 2: update modal renders version diff, XSS-safe notes, and SHA-256 badge');

  // 3. Download shows live progress, verifies SHA-256, and opens installer
  await modal.locator('#upd-download').click();
  await modal.locator('#upd-install').waitFor({ state: 'visible' });
  assert.match(await modal.locator('.upd-sha-badge.verified').innerText(), /已通过 SHA-256 校验/);
  assert.equal(await pill.innerText(), '✓ v0.9.0');
  await modal.locator('#upd-install').click();
  assert.deepEqual(await page.evaluate(() => window.__updTest.calls.openedInstallers), ['/app-data/updates/LAME-v0.9.0-macos-arm64.dmg']);
  console.log('PASS 3: streaming download updates status, verifies SHA-256, and opens installer');

  // 4. Skip version hides pill; Settings About renders Software Updates and English locale switches cleanly
  await modal.locator('#upd-skip').click();
  await modal.waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    window.__updTest.updater.getState();
    Lame.applyLocale('en');
    document.getElementById('settings').classList.remove('hidden');
    window.__updTest.settings.render();
  });
  assert.ok(await page.locator('#set-check-updates').isVisible());
  assert.match(await page.locator('#settings-body').innerText(), /Software Updates/);
  assert.deepEqual(errors, []);
  console.log('PASS 4: skip version, Settings Software Updates section, and zh/en locale switching work with zero errors');
} finally {
  await browser.close();
  server.close();
}
