// Knowledge Base UX, browser performance, sync summary, stale detection & i18n/CSS contract tests.
// Run: node tests/kb-ux.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testKnowledgeBrowser } from './kb-browser.mjs';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadCjsSync(relPath, mockRequire, extraGlobals = {}) {
  const src = fs.readFileSync(path.join(root, relPath), 'utf8');
  const built = esbuild.transformSync(src, { loader: 'js', format: 'cjs', platform: 'node' });
  const mod = { exports: {} };
  const keys = Object.keys(extraGlobals);
  const vals = keys.map((k) => extraGlobals[k]);
  new Function('module', 'exports', 'require', 'localStorage', ...keys, built.code)(
    mod,
    mod.exports,
    mockRequire,
    { getItem: () => null, setItem: () => {} },
    ...vals,
  );
  return mod.exports;
}

function loadI18n(language) {
  return loadCjsSync('src/app/i18n.js', (id) => {
    if (id.startsWith('./locales/')) return loadCjsSync('src/app/' + id.slice(2));
    if (id === './store.js') {
      return { prefs: { language }, savePrefs: () => {} };
    }
    throw new Error('unexpected require in i18n: ' + id);
  });
}

const i18nZh = loadI18n('zh');
const i18nEn = loadI18n('en');

const cite = loadCjsSync('src/app/citations.js', () => {
  throw new Error('unexpected require in citations');
});

const browser = loadCjsSync('src/app/knowledge-browser.js', (id) => {
  if (id === './citations.js') return cite;
  throw new Error('unexpected require in knowledge-browser: ' + id);
});

const panel = loadCjsSync('src/app/knowledge-panel.js', (id) => {
  if (id === './ipc.js' || id === './ui.js') return {};
  if (id === './i18n.js') return i18nZh;
  if (id === './paths.js') return loadCjsSync('src/app/paths.js');
  throw new Error('unexpected require in knowledge-panel: ' + id);
});

const kp = loadCjsSync('src/app/knowledge-path.js', (id) => {
  if (id === './paths.js') return loadCjsSync('src/app/paths.js');
  throw new Error('unexpected require in knowledge-path');
});

function createMockKnowledgeService(mockIpc, getWorkspace = () => '/ws') {
  const store = new Map();
  const fakeStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  const src = fs.readFileSync(path.join(root, 'src/app/knowledge-service.js'), 'utf8');
  const built = esbuild.transformSync(src, { loader: 'js', format: 'cjs', platform: 'node' });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', 'localStorage', built.code)(
    mod,
    mod.exports,
    (id) => {
      if (id === '@tauri-apps/api/event') return { listen: async () => () => {} };
      if (id === './ipc.js') return mockIpc;
      if (id === './knowledge-path.js') return kp;
      throw new Error('unexpected require in knowledge-service: ' + id);
    },
    fakeStorage,
  );
  return mod.exports.createKnowledgeService({ getWorkspace });
}

// Lightweight synthetic DOM for testing createKnowledgeBrowser & createKnowledgePanel DOM behavior
function createFakeDocument() {
  let createdElements = 0;
  class FakeClassList {
    constructor(node) { this.node = node; this.set = new Set(); }
    _syncFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _toString() { return Array.from(this.set).join(' '); }
    add(...cls) { cls.forEach((c) => c && this.set.add(c)); }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); }
    contains(c) { return this.set.has(c); }
    toggle(c, force) {
      if (force === undefined) {
        if (this.set.has(c)) { this.set.delete(c); return false; }
        this.set.add(c); return true;
      }
      if (force) this.set.add(c); else this.set.delete(c);
      return Boolean(force);
    }
  }
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.style = {};
      this.value = '';
      this.textContent = '';
      this.disabled = false;
      this.checked = false;
      this.scrollTop = 0;
      this.clientHeight = 500;
      this.scrollHeight = 1200;
      this.classList = new FakeClassList(this);
    }
    get className() { return this.classList._toString(); }
    set className(v) { this.classList._syncFromString(v); }
    get innerHTML() { return ''; }
    set innerHTML(v) { if (v === '') this.children = []; }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    appendChild(child) {
      if (child && child.isFragment) {
        for (const c of child.children) this.children.push(c);
        child.children = [];
      } else if (child) {
        this.children.push(child);
      }
      return child;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, evt = {}) {
      const e = { preventDefault() {}, stopPropagation() {}, target: this, ...evt };
      for (const fn of this.listeners.get(type) || []) fn(e);
    }
    focus() {}
    findAll(pred, acc = []) {
      if (pred(this)) acc.push(this);
      for (const c of this.children) {
        if (c && typeof c.findAll === 'function') c.findAll(pred, acc);
      }
      return acc;
    }
  }
  const body = new FakeNode('body');
  const doc = {
    body,
    listeners: new Map(),
    createElement(tag) { createdElements++; return new FakeNode(tag); },
    createElementNS(_ns, tag) { createdElements++; return new FakeNode(tag); },
    createTextNode(text) { const n = new FakeNode('#text'); n.textContent = String(text); return n; },
    createDocumentFragment() { return { isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }; },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    getCreatedCount: () => createdElements,
    resetCreatedCount: () => { createdElements = 0; },
  };
  return doc;
}

function makeSyntheticInventory(fileCount = 200, chunksPerFile = 12) {
  const sources = [];
  const chunks = [];
  for (let f = 0; f < fileCount; f++) {
    const sid = `src-${f}`;
    sources.push({
      id: sid,
      displayName: `folder-${f % 10}/doc-${f}.md`,
      canonicalPath: `/ws/folder-${f % 10}/doc-${f}.md`,
      size: 4096,
      mtime: 1700000000000 + f * 1000,
      freshness: f % 25 === 0 ? 'stale' : 'fresh',
      chunkCount: chunksPerFile,
      tags: ['guide', f % 2 === 0 ? 'backend' : 'frontend'],
      headings: [],
    });
    for (let c = 0; c < chunksPerFile; c++) {
      const idx = f * chunksPerFile + c;
      chunks.push({
        noteId: `n-${idx}`,
        sourceId: sid,
        title: `doc-${f}.md · Section ${c}`,
        headingPath: `Chapter ${f % 5} / Section ${c}`,
        anchorTitle: `Section ${c}`,
        anchorHash: `h-${idx}`,
        excerpt: `Paragraph ${idx} discussing markdown editor knowledge retrieval performance, inverted posting lists, vector cosine similarity, and incremental UI windowing for large workspaces.`,
        lineRange: [c * 20 + 1, c * 20 + 18],
        freshness: f % 25 === 0 ? 'stale' : 'fresh',
        mtime: 1700000000000 + idx,
        tags: ['guide', f % 2 === 0 ? 'backend' : 'frontend'],
      });
    }
  }
  return { base: { id: 'kb-bench', name: 'Bench KB', generation: 4, status: 'ready' }, sources, chunks };
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name + '\n    ' + e.message);
    process.exitCode = 1;
  }
}
async function asyncTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name + '\n    ' + e.message);
    process.exitCode = 1;
  }
}

await testKnowledgeBrowser({ test, asyncTest, browser, i18nZh, i18nEn, makeSyntheticInventory, createFakeDocument, loadCjsSync, cite });

console.log('\nkb-ux: knowledge-panel sync progress, summary & stale collection');

test('formatProgressState 计算进度百分比、不确定态与阶段标签', () => {
  const det = panel.formatProgressState({ type: 'embedding', done: 12, total: 40 }, i18nZh.t);
  assert.equal(det.label, '正在生成语义向量');
  assert.equal(det.percent, 30);
  assert.equal(det.indeterminate, false);
  assert.equal(det.detail, '12/40 (30%)');

  const indet = panel.formatProgressState({ type: 'discovering', done: 0, total: 0 }, i18nZh.t);
  assert.equal(indet.label, '正在发现文件');
  assert.equal(indet.indeterminate, true);
  assert.equal(indet.percent, null);

  const clamped = panel.formatProgressState({ type: 'reading', done: 55, total: 40 }, i18nEn.t);
  assert.equal(clamped.label, 'Reading files');
  assert.equal(clamped.percent, 100);
});

test('formatSyncSummary 在中英文下输出完整向量/耗时摘要，且缺省字段优雅降级', () => {
  const report = {
    status: 'ready',
    sourceCount: 12,
    chunkCount: 86,
    reusedVectors: 82,
    embeddedVectors: 4,
    elapsedMs: 140,
  };
  assert.equal(
    panel.formatSyncSummary(report, null, i18nZh.t),
    '已同步 · 12 文件 · 86 片段（复用 82 向量 / 新算 4）· 140ms',
  );
  assert.equal(
    panel.formatSyncSummary(report, null, i18nEn.t),
    'Synced · 12 files · 86 chunks (82 reused / 4 new vectors) · 140ms',
  );

  assert.equal(
    panel.formatSyncSummary({ status: 'ready', sourceCount: 5, chunkCount: 20, reusedVectors: 20, embeddedVectors: 0, elapsedMs: 18 }, null, i18nZh.t),
    '已同步 · 5 文件 · 20 片段（复用 20 向量）· 18ms',
  );

  const legacySummary = panel.formatSyncSummary(
    { status: 'ready', added: 1, updated: 0, removed: 0 },
    { sourceCount: 3, chunkCount: 14 },
    i18nZh.t,
  );
  assert.equal(legacySummary, '已同步 · 3 文件 · 14 片段');
  assert.ok(!legacySummary.includes('undefined') && !legacySummary.includes('NaN'));
});

test('collectStaleBases 正确识别过期库与待首次同步草稿库，排除同步中与停用库', () => {
  const bases = [
    { id: 'kb-1', name: 'A', status: 'ready', usageStatus: 'enabled', scopes: [{ id: 's1' }] },
    { id: 'kb-2', name: 'B', status: 'ready', usageStatus: 'enabled', scopes: [{ id: 's2' }] },
    { id: 'kb-3', name: 'C', status: 'draft', usageStatus: 'enabled', scopes: [{ id: 's3' }] },
    { id: 'kb-4', name: 'D', status: 'ready', usageStatus: 'archived', scopes: [{ id: 's4' }] },
  ];
  const staleMap = new Map([
    ['kb-1', { count: 2, reason: 'inventory' }],
    ['kb-2', { count: 1, reason: 'query' }],
    ['kb-4', { count: 3, reason: 'disk' }],
  ]);
  const activeOps = new Map([['kb-2', 'op-1']]);
  const items = panel.collectStaleBases(bases, staleMap, activeOps);
  assert.deepEqual(items.map((x) => [x.base.id, x.count, x.isDraft]), [
    ['kb-1', 2, false],
    ['kb-3', 1, true],
  ]);
});

test('createKnowledgePanel DOM 集成：过期横幅一键同步、进度条宽度、向量同步摘要与快速试测跳转', () => {
  const fakeDoc = createFakeDocument();
  const domPanel = loadCjsSync(
    'src/app/knowledge-panel.js',
    (id) => {
      if (id === './paths.js') return loadCjsSync('src/app/paths.js');
      if (id === './ipc.js') return { describeError: (e) => String(e) };
      if (id === './ui.js') return { promptDialog: async () => '', showMenu: () => {}, toast: () => {} };
      if (id === './i18n.js') return i18nZh;
      throw new Error('unexpected require: ' + id);
    },
    { document: fakeDoc },
  );

  let stateListeners = [];
  let progressListeners = [];
  let state = {
    bases: [{
      id: 'kb-1',
      name: '技术知识库',
      status: 'ready',
      usageStatus: 'enabled',
      sourceCount: 12,
      chunkCount: 86,
      generation: 3,
      scopes: [{ id: 'sc-1', kind: 'dir', rootPath: '/Users/alice/docs' }],
    }],
    selectedIds: ['kb-1'],
    activeOps: new Map(),
    lastReports: new Map([['kb-1', {
      status: 'ready',
      sourceCount: 12,
      chunkCount: 86,
      reusedVectors: 82,
      embeddedVectors: 4,
      elapsedMs: 140,
    }]]),
    staleMap: new Map([['kb-1', { count: 2, reason: 'inventory' }]]),
    loaded: true,
  };
  let nextTab = null;
  let browsedId = null;
  const fakeSvc = {
    getState: () => state,
    getSelectedIds: () => state.selectedIds,
    getLastReport: (id) => state.lastReports.get(id) || null,
    setNextBrowserTab: (t) => { nextTab = t; },
    sync: async () => ({ status: 'ready' }),
    cancel: async () => {},
    subscribe: (fn) => { stateListeners.push(fn); return () => {}; },
    subscribeProgress: (fn) => { progressListeners.push(fn); return () => {}; },
  };

  const container = fakeDoc.createElement('div');
  const p = domPanel.createKnowledgePanel({
    container,
    newBtn: null,
    knowledgeService: fakeSvc,
    getWorkspace: () => '/Users/alice/docs',
    onBrowseBase: (id) => { browsedId = id; },
  });
  p.render();

  const staleBanner = container.findAll((n) => n.classList.contains('kb-stale-banner'))[0];
  assert.ok(staleBanner, 'renders top stale banner');
  assert.ok(staleBanner.findAll((n) => n.classList.contains('kb-stale-sync-btn')).length === 1);

  const summaryEl = container.findAll((n) => n.classList.contains('kb-sync-summary'))[0];
  assert.equal(summaryEl.textContent, '已同步 · 12 文件 · 86 片段（复用 82 向量 / 新算 4）· 140ms');

  // Click Quick Test action button -> sets next tab to 'test' and calls onBrowseBase
  const actBtns = container.findAll((n) => n.classList.contains('kb-act-btn'));
  assert.equal(actBtns.length, 3, 'renders Browse / Quick Test / Sync buttons');
  actBtns[1].dispatch('click');
  assert.equal(nextTab, 'test');
  assert.equal(browsedId, 'kb-1');

  // Switch to active sync + emit determinate progress -> renders progress bar at 30%
  state = { ...state, activeOps: new Map([['kb-1', 'op-9']]) };
  progressListeners.forEach((fn) => fn({ baseId: 'kb-1', type: 'embedding', done: 12, total: 40 }));
  const fill = container.findAll((n) => n.classList.contains('kb-progress-fill'))[0];
  assert.ok(fill, 'renders determinate progress fill');
  assert.equal(fill.style.width, '30%');
});

console.log('\nkb-ux: knowledge-service stale tracking, lastReports & browser tab handoff');

await asyncTest('knowledgeService 自动追踪 inventory/query/resolve/sync 过期态与 SyncReport 缓存', async () => {
  let inventoryStale = true;
  let failSyncOnce = false;
  const bases = [
    { id: 'kb-1', name: '笔记库', status: 'ready', usageStatus: 'enabled', sourceCount: 2, chunkCount: 10, scopes: [{ id: 'sc1', kind: 'dir', rootPath: '/ws/docs', canonicalRoot: '/ws/docs' }] },
  ];
  const mockIpc = {
    knowledgeList: async () => bases,
    knowledgeInventory: async () => ({
      base: bases[0],
      sources: [
        { id: 'src-1', displayName: 'a.md', freshness: inventoryStale ? 'stale' : 'fresh', chunkCount: 5 },
        { id: 'src-2', displayName: 'b.md', freshness: 'fresh', chunkCount: 5 },
      ],
      chunks: [],
    }),
    knowledgeSync: async (baseId) => {
      if (failSyncOnce) {
        failSyncOnce = false;
        throw new Error('DISK_BUSY');
      }
      inventoryStale = false;
      return {
        operationId: 'op-1',
        baseId,
        status: 'ready',
        added: 0,
        updated: 1,
        removed: 0,
        skipped: 0,
        failed: 0,
        generation: 2,
        sourceCount: 2,
        chunkCount: 10,
        reusedVectors: 8,
        embeddedVectors: 2,
        elapsedMs: 95,
      };
    },
    knowledgeQuery: async () => ({
      status: 'ok',
      retrievalMode: 'hybrid+rerank',
      cacheHit: false,
      elapsedMs: 14,
      hits: [{ baseId: 'kb-1', sourceId: 'src-1', noteId: 'n1', freshness: 'stale', score: 0.9 }],
      relatedHits: [],
      skippedSources: [],
      warnings: [],
      traceId: 't1',
    }),
    knowledgeResolve: async () => ({ status: 'stale', path: '/ws/docs/a.md', line: 0 }),
    knowledgeCancel: async () => {},
  };

  const svc = createMockKnowledgeService(mockIpc);
  await svc.refresh();
  assert.equal(svc.getStaleInfo('kb-1'), null);

  await svc.inventory('kb-1');
  assert.equal(svc.getStaleInfo('kb-1')?.count, 1);

  await svc.sync('kb-1');
  assert.equal(svc.getStaleInfo('kb-1'), null);
  assert.equal(svc.getLastReport('kb-1')?.reusedVectors, 8);
  assert.equal(svc.getLastReport('kb-1')?.elapsedMs, 95);

  await svc.query({ query: 'hello', baseIds: ['kb-1'] });
  assert.equal(svc.getStaleInfo('kb-1')?.reason, 'query');

  svc.clearBaseStale('kb-1');
  await svc.resolve('src-1');
  assert.equal(svc.getStaleInfo('kb-1')?.reason, 'resolve');

  svc.clearBaseStale('kb-1');
  failSyncOnce = true;
  svc.syncAffectedPath('/ws/docs/a.md', 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(svc.getStaleInfo('kb-1')?.reason, 'sync-error');

  svc.setNextBrowserTab('test');
  assert.equal(svc.consumeNextBrowserTab(), 'test');
  assert.equal(svc.consumeNextBrowserTab(), null);
});

console.log('\nkb-ux: i18n parity & styles.css contract checks');

test('i18n 中英文键与占位符完全对称（含 @agent-core 与 KB UX 全部新增键）', () => {
  const requiredKeys = [
    'kb.browseShort', 'kb.quickTest', 'kb.quickTestTitle', 'kb.quickTestNeedSync',
    'kb.syncNow', 'kb.syncSummaryReady', 'kb.vectorBoth', 'kb.vectorReusedOnly', 'kb.vectorNewOnly',
    'kb.staleTag', 'kb.staleCardHint', 'kb.staleBannerOne', 'kb.staleBannerMany',
    'kb.draftBannerOne', 'kb.draftBannerMany', 'kb.syncBatchDone', 'kb.syncBatchPartial',
    'kb.progress.reranking',
    'kbBrowser.tabBrowse', 'kbBrowser.tabQuickTest', 'kbBrowser.staleBanner',
    'kbBrowser.showingCount', 'kbBrowser.loadMore', 'kbBrowser.modeBm25', 'kbBrowser.modeHybrid',
    'kbBrowser.modeBm25Rerank', 'kbBrowser.modeHybridRerank', 'kbBrowser.cacheHit',
    'kbBrowser.testPlaceholder', 'kbBrowser.testRun', 'kbBrowser.testRunning',
    'kbBrowser.testEmptyTitle', 'kbBrowser.testEmptyHint', 'kbBrowser.testSelectHint',
    'kbBrowser.testHitCount', 'kbBrowser.testNoHits', 'kbBrowser.testNoHitsHint',
    'kbBrowser.scoreLabel', 'kbBrowser.matchedTermsLabel',
    'chat.stageKbSearching', 'chat.stageKbReranking', 'chat.stageKbRerankingPlain',
    'chat.stageWebSearching', 'chat.stageThinking', 'chat.stageGenerating',
    'chat.stageKbDoneSub', 'chat.stageKbCacheSub', 'chat.stageKbEmptySub',
    'chat.kbModeBm25', 'chat.kbModeHybrid', 'chat.kbModeBm25Rerank', 'chat.kbModeHybridRerank',
    'chat.kbCacheHit', 'chat.kbRerankedTag', 'chat.kbTelemetryTag', 'chat.kbTelemetryEmpty',
    'chat.patchRelocated', 'chat.patchPartialWarn', 'chat.patchFailedHint',
    'edit.patchRelocated', 'edit.patchPartialWarn',
  ];

  const extractPlaceholders = (s) => Array.from(String(s).matchAll(/\{(\w+)\}/g), (m) => m[1]).sort();

  for (const key of requiredKeys) {
    const zhVal = i18nZh.t(key);
    const enVal = i18nEn.t(key);
    assert.notEqual(zhVal, key, `missing zh translation for ${key}`);
    assert.notEqual(enVal, key, `missing en translation for ${key}`);
    assert.notEqual(zhVal, enVal === 'BM25+' || enVal === 'BM25+ · Rerank' ? '__skip__' : enVal, `zh and en identical for ${key}: "${zhVal}"`);
    assert.deepEqual(
      extractPlaceholders(zhVal),
      extractPlaceholders(enVal),
      `placeholder mismatch for ${key}: zh="${zhVal}" vs en="${enVal}"`,
    );
  }
});

test('styles.css 包含全部 Agent 与 KB UX 样式、暗色适配、减弱动态效果且花括号配平', () => {
  const stylesDir = path.join(root, 'src/styles');
  const css = fs.readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css') && f !== 'index.css')
    .sort()
    .map((f) => fs.readFileSync(path.join(stylesDir, f), 'utf8'))
    .join('\n');
  const requiredSelectors = [
    '.chat-messages.is-busy .chat-msg-actions',
    '.chat-live-stage',
    '.chat-live-stage.stage-kb',
    '.chat-live-stage.stage-rerank',
    '.chat-live-stage.stage-web',
    '.chat-live-stage.stage-thinking',
    '.chat-live-stage.stage-gen',
    '.chat-live-stage-text',
    '.chat-live-stage-sub',
    '.chat-telemetry-chip',
    '.chat-telemetry-chip.is-cache',
    '.chat-telemetry-chip.is-rerank',
    '.chat-telemetry-chip.is-empty',
    '.chat-telemetry-chip.is-failed',
    '.kb-reranked-badge',
    '.chat-patch-hint',
    '.chat-patch-hint.is-info',
    '.chat-patch-hint.is-partial',
    '.kb-progress-wrap',
    '.kb-progress-fill.indeterminate',
    '.kb-sync-summary',
    '.kb-stale-banner',
    '.kb-card-stale',
    '.kb-browser-tabs',
    '.kb-browser-stale-banner',
    '.kb-load-more-btn',
    '.kb-test-pane',
    '.kb-telemetry-chip',
    '.kb-score-bar',
    '@media (prefers-reduced-motion: reduce)',
  ];
  for (const sel of requiredSelectors) {
    assert.ok(css.includes(sel), `missing CSS selector: ${sel}`);
  }
  const opens = (css.match(/\{/g) || []).length;
  const closes = (css.match(/\}/g) || []).length;
  assert.equal(opens, closes, `unbalanced CSS braces: {=${opens} vs }=${closes}`);
});

console.log(`\n${passed} 项通过` + (process.exitCode ? '（有失败）' : ''));
