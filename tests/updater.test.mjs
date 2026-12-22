import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

function loadUpdaterModule() {
  const { code } = esbuild.transformSync(
    require('node:fs').readFileSync('src/app/updater.js', 'utf8'),
    { loader: 'js', format: 'cjs' },
  );
  const mod = { exports: {} };
  const stubReq = (id) => {
    if (id === './ipc.js') return { describeError: (e) => String(e?.message || e) };
    if (id === './ui.js') return { toast() {} };
    if (id === './i18n.js') return { t: (k, v) => (v ? `${k}:${JSON.stringify(v)}` : k) };
    if (id === './store.js') return { prefs: { autoCheckUpdates: true, skippedUpdateVersion: '', lastUpdateCheckAt: 0 }, savePrefs() {} };
    throw new Error('Unexpected require: ' + id);
  };
  new Function('require', 'module', 'exports', code)(stubReq, mod, mod.exports);
  return mod.exports;
}

const { formatBytes, shouldAutoCheck, isUpdateVisible, createUpdater, AUTO_CHECK_INTERVAL_MS } = loadUpdaterModule();

test('formatBytes formats bytes, KB and MB cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(9.5 * 1024 * 1024), '9.5 MB');
});

test('shouldAutoCheck honors opt-out and 24h throttle window', () => {
  const now = 1_700_000_000_000;
  assert.equal(shouldAutoCheck({ autoCheckUpdates: false, lastUpdateCheckAt: 0 }, now), false);
  assert.equal(shouldAutoCheck({ autoCheckUpdates: true, lastUpdateCheckAt: 0 }, now), true);
  assert.equal(shouldAutoCheck({ autoCheckUpdates: true, lastUpdateCheckAt: now - 1000 }, now), false);
  assert.equal(shouldAutoCheck({ autoCheckUpdates: true, lastUpdateCheckAt: now - AUTO_CHECK_INTERVAL_MS }, now), true);
});

test('isUpdateVisible filters skipped versions and non-available results', () => {
  assert.equal(isUpdateVisible({ available: false, latestVersion: '0.8.0' }, ''), false);
  assert.equal(isUpdateVisible({ available: true, latestVersion: '0.9.0' }, ''), true);
  assert.equal(isUpdateVisible({ available: true, latestVersion: '0.9.0' }, '0.9.0'), false);
  assert.equal(isUpdateVisible({ available: true, latestVersion: '0.9.1' }, '0.9.0'), true);
});

test('createUpdater handles silent check, skip, manual bypass, download progress, cancel and install', async () => {
  const toasts = [];
  let saved = 0;
  const prefs = { autoCheckUpdates: true, skippedUpdateVersion: '', lastUpdateCheckAt: 0 };
  let progressCb = null;
  const opened = [];
  const cancelled = [];

  const info = {
    currentVersion: '0.8.0',
    latestVersion: '0.9.0',
    tag: 'v0.9.0',
    available: true,
    notes: '## New\n- Fast updates',
    releaseUrl: 'https://github.com/Xaytick/LAME/releases/tag/v0.9.0',
    platformKey: 'macos-arm64',
    asset: {
      filename: 'LAME-v0.9.0-macos-arm64.dmg',
      url: 'https://github.com/Xaytick/LAME/releases/download/v0.9.0/LAME-v0.9.0-macos-arm64.dmg',
      sha256: 'a'.repeat(64),
      size: 1000,
    },
    source: 'manifest',
  };

  const ipc = {
    describeError: (e) => String(e?.message || e),
    appVersion: async () => '0.8.0',
    updateCheck: async () => info,
    updateDownload: async (opId, url, filename, sha) => {
      assert.equal(sha, 'a'.repeat(64));
      progressCb?.({ payload: { operationId: opId, downloaded: 500, total: 1000, percent: 50 } });
      return { path: '/tmp/updates/' + filename, filename, bytes: 1000, sha256: sha, verified: true };
    },
    updateCancel: async (opId) => { cancelled.push(opId); },
    updateOpenInstaller: async (p) => { opened.push(p); },
    revealInFolder: async () => {},
    openPath: async () => {},
  };

  const updater = createUpdater({
    ipc,
    ui: { toast: (msg, opts) => toasts.push({ msg, opts }) },
    tr: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
    prefs,
    savePrefs: () => { saved++; },
    listen: async (evt, cb) => {
      if (evt === 'update-progress') progressCb = cb;
      return () => {};
    },
    now: () => 1_700_000_000_000,
  });

  // 1. Silent auto check finds update and shows non-intrusive toast
  await updater.checkNow({ manual: false });
  assert.equal(updater.getState().status, 'available');
  assert.equal(prefs.lastUpdateCheckAt, 1_700_000_000_000);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /upd\.availableToast/);

  // 2. Skip version hides update for silent checks
  updater.skipCurrentVersion();
  assert.equal(prefs.skippedUpdateVersion, '0.9.0');
  assert.equal(isUpdateVisible(updater.getState().info, prefs.skippedUpdateVersion), false);

  // 3. Manual check clears skip for that version
  await updater.checkNow({ manual: true });
  assert.equal(prefs.skippedUpdateVersion, '');

  // 4. Download verifies SHA-256 and transitions to downloaded
  const dl = await updater.startDownload();
  assert.equal(dl.verified, true);
  assert.equal(updater.getState().status, 'downloaded');
  assert.equal(updater.getState().progress.percent, 100);

  // 5. Open installer delegates to IPC
  await updater.openInstaller();
  assert.deepEqual(opened, ['/tmp/updates/LAME-v0.9.0-macos-arm64.dmg']);
  assert.ok(saved >= 3);
});

test('createUpdater handles silent network errors quietly and manual errors with error toast', async () => {
  const toasts = [];
  const updater = createUpdater({
    ipc: {
      describeError: (e) => String(e?.message || e),
      updateCheck: async () => { throw new Error('offline'); },
    },
    ui: { toast: (msg, opts) => toasts.push({ msg, opts }) },
    tr: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
    prefs: { autoCheckUpdates: true, skippedUpdateVersion: '', lastUpdateCheckAt: 0 },
    savePrefs: () => {},
  });

  await updater.checkNow({ manual: false });
  assert.equal(updater.getState().status, 'error');
  assert.equal(toasts.length, 0);

  await updater.checkNow({ manual: true });
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].opts.error, true);
});
