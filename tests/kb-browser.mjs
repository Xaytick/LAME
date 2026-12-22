import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

export async function testKnowledgeBrowser({ test, asyncTest, browser, i18nZh, i18nEn, makeSyntheticInventory, createFakeDocument, loadCjsSync, cite }) {
  console.log('\nkb-ux: knowledge-browser search cache, debouncer, windowing & telemetry');

  test('buildBrowserIndex + filterBrowserEntries 支持预归一化多词、标签、状态、排序筛选', () => {
    const raw = {
      base: { id: 'kb-1', name: '技术笔记', generation: 3, status: 'ready' },
      sources: [
        { id: 's1', displayName: 'docs/rust.md', canonicalPath: '/ws/docs/rust.md', freshness: 'fresh', mtime: 100, chunkCount: 2, tags: ['rust'] },
        { id: 's2', displayName: 'docs/rag.md', canonicalPath: '/ws/docs/rag.md', freshness: 'stale', mtime: 300, chunkCount: 1, tags: ['rag'] },
      ],
      chunks: [
        { noteId: 'n1', sourceId: 's1', title: 'Rust Async', headingPath: 'Rust / Async', anchorTitle: 'Async', excerpt: 'Tokio runtime uses work-stealing queues.', lineRange: [1, 10], freshness: 'fresh', mtime: 100, tags: ['rust', 'async'] },
        { noteId: 'n2', sourceId: 's1', title: 'Rust Borrow', headingPath: 'Rust / Borrow', anchorTitle: 'Borrow', excerpt: 'Ownership prevents data races at compile time.', lineRange: [11, 20], freshness: 'fresh', mtime: 200, tags: ['rust'] },
        { noteId: 'n3', sourceId: 's2', title: 'Hybrid Search', headingPath: 'RAG / Hybrid', anchorTitle: 'Hybrid', excerpt: 'Combine BM25+ inverted index with dense vector cosine similarity.', lineRange: [1, 15], freshness: 'stale', mtime: 300, tags: ['rag', 'search'] },
      ],
    };
    const inv = browser.normalizeInventory(raw);
    const idx = browser.buildBrowserIndex(inv);
    assert.equal(idx.staleCount, 1);
    assert.deepEqual(idx.allTags, ['async', 'rag', 'rust', 'search']);

    const r1 = browser.filterBrowserEntries(idx, { query: 'BM25 COSINE' });
    assert.deepEqual(r1.map((e) => e.chunk.noteId), ['n3']);

    const r2 = browser.filterBrowserEntries(idx, { tag: 'rust', sort: 'recent' });
    assert.deepEqual(r2.map((e) => e.chunk.noteId), ['n2', 'n1']);

    const r3 = browser.filterBrowserEntries(idx, { freshness: 'stale' });
    assert.deepEqual(r3.map((e) => e.chunk.noteId), ['n3']);
  });

  await asyncTest('createDebouncer 在延迟窗口内合并连续触发并支持 flush 与 cancel', async () => {
    const calls = [];
    const d = browser.createDebouncer((v) => calls.push(v), 40);
    d.trigger('a');
    d.trigger('ab');
    d.trigger('abc');
    assert.equal(d.isPending(), true);
    assert.deepEqual(calls, []);
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(calls, ['abc']);
    assert.equal(d.isPending(), false);

    d.trigger('now');
    d.flush();
    assert.deepEqual(calls, ['abc', 'now']);
    assert.equal(d.isPending(), false);

    d.trigger('drop');
    d.cancel();
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(calls, ['abc', 'now']);
  });

  test('computeChunkWindow 按 60 条分页增量窗口计算正确', () => {
    assert.equal(browser.CHUNK_PAGE_SIZE, 60);
    assert.equal(browser.SEARCH_DEBOUNCE_MS, 150);
    assert.deepEqual(browser.computeChunkWindow(2000, 0, 60), { start: 0, end: 60, nextRendered: 60, remaining: 1940, hasMore: true });
    assert.deepEqual(browser.computeChunkWindow(2000, 60, 60), { start: 60, end: 120, nextRendered: 120, remaining: 1880, hasMore: true });
    assert.deepEqual(browser.computeChunkWindow(125, 120, 60), { start: 120, end: 125, nextRendered: 125, remaining: 0, hasMore: false });
    assert.deepEqual(browser.computeChunkWindow(0, 0, 60), { start: 0, end: 0, nextRendered: 0, remaining: 0, hasMore: false });
  });

  test('formatRetrievalTelemetry 兼容中英文全部检索模式、缓存命中、耗时及旧版缺省降级', () => {
    const t1 = browser.formatRetrievalTelemetry(
      { retrievalMode: 'hybrid+rerank', cacheHit: true, elapsedMs: 0, rerankUsed: true, hits: [{}, {}, {}] },
      i18nZh.t,
    );
    assert.equal(t1.modeLabel, '混合 + Rerank');
    assert.equal(t1.cacheHit, true);
    assert.equal(t1.elapsedLabel, '<1ms');
    assert.equal(t1.hitCount, 3);

    const t2 = browser.formatRetrievalTelemetry(
      { retrievalMode: 'hybrid', cacheHit: false, elapsedMs: 42, hits: [{}] },
      i18nEn.t,
    );
    assert.equal(t2.modeLabel, 'Hybrid');
    assert.equal(t2.cacheHit, false);
    assert.equal(t2.elapsedLabel, '42ms');

    const tLegacy = browser.formatRetrievalTelemetry({ hits: [{}, {}] }, i18nEn.t, 1250);
    assert.equal(tLegacy.modeKey, 'bm25');
    assert.equal(tLegacy.modeLabel, 'BM25+');
    assert.equal(tLegacy.elapsedLabel, '1.25s');
  });

  test('2,400 片段合成知识库筛选基准：预缓存索引单次筛选 < 16ms 且显著快于旧线性拼接', () => {
    const inv = browser.normalizeInventory(makeSyntheticInventory(200, 12));
    const queries = ['inverted posting', 'cosine similarity', 'windowing', 'section 11', 'doc-199', 'backend vector'];

    // Baseline: legacy per-keystroke Map rebuild + string concat + toLowerCase across 2,400 chunks
    const tLegacy0 = performance.now();
    let legacyTotal = 0;
    for (let round = 0; round < 5; round++) {
      for (const q of queries) {
        const ql = q.toLowerCase();
        const map = new Map(inv.sources.map((s) => [s.id, s]));
        const res = inv.chunks.filter((c) => {
          void map.get(c.sourceId);
          return `${c.title}\n${c.headingPath}\n${(c.tags || []).join(' ')}\n${c.excerpt}`.toLowerCase().includes(ql);
        });
        legacyTotal += res.length;
      }
    }
    const legacyMs = performance.now() - tLegacy0;

    // Optimized: one-time buildBrowserIndex + pre-normalized filterBrowserEntries
    const tIdx0 = performance.now();
    const cachedIndex = browser.buildBrowserIndex(inv);
    const indexBuildMs = performance.now() - tIdx0;

    const tFast0 = performance.now();
    let fastTotal = 0;
    for (let round = 0; round < 5; round++) {
      for (const q of queries) {
        const res = browser.filterBrowserEntries(cachedIndex, { query: q });
        fastTotal += res.length;
      }
    }
    const fastMs = performance.now() - tFast0;
    const avgQueryMs = fastMs / (5 * queries.length);

    console.log(
      `    [bench 2400 chunks] legacy 30-filter=${legacyMs.toFixed(2)}ms | optimized 30-filter=${fastMs.toFixed(2)}ms ` +
      `(avg=${avgQueryMs.toFixed(3)}ms/query, indexBuild=${indexBuildMs.toFixed(2)}ms, speedup=${(legacyMs / Math.max(fastMs, 0.01)).toFixed(1)}x)`,
    );

    assert.ok(fastTotal >= legacyTotal);
    assert.ok(avgQueryMs < 16, `expected avg filter < 16ms, got ${avgQueryMs.toFixed(2)}ms`);
    assert.ok(fastMs < legacyMs);
  });

  await asyncTest('createKnowledgeBrowser DOM 集成：2,400 片段首屏仅渲染 60 卡、O(1) 点击切换、防抖检索、Load More 与快速检索试测', async () => {
    const fakeDoc = createFakeDocument();
    const domBrowser = loadCjsSync(
      'src/app/knowledge-browser.js',
      (id) => {
        if (id === './citations.js') return cite;
        throw new Error('unexpected require: ' + id);
      },
      { document: fakeDoc },
    );

    const syntheticInv = makeSyntheticInventory(200, 12);
    let queryCalls = 0;
    const fakeSvc = {
      inventory: async () => syntheticInv,
      query: async ({ query }) => {
        queryCalls++;
        return {
          status: 'ok',
          retrievalMode: 'hybrid+rerank',
          cacheHit: true,
          elapsedMs: 3,
          rerankUsed: true,
          hits: [
            {
              citationId: 'K1',
              baseId: 'kb-bench',
              sourceId: 'src-0',
              noteId: 'n-0',
              title: 'doc-0.md · Section 0',
              displayPath: 'folder-0/doc-0.md',
              lineRange: [1, 18],
              score: 0.94,
              reranked: true,
              freshness: 'stale',
              matchedTerms: [query],
              excerpt: 'Matched excerpt content.',
            },
          ],
          relatedHits: [],
          warnings: [],
        };
      },
      resolve: async () => ({ status: 'ok', path: '/ws/folder-0/doc-0.md', line: 1 }),
      sync: async () => ({ status: 'ready' }),
      cancel: async () => {},
      consumeNextBrowserTab: () => null,
    };

    const kbBrowser = domBrowser.createKnowledgeBrowser({
      knowledgeService: fakeSvc,
      onOpenPath: async () => {},
      toast: () => {},
      tr: i18nZh.t,
      ipc: { describeError: (e) => String(e) },
    });

    fakeDoc.resetCreatedCount();
    const tOpen0 = performance.now();
    await kbBrowser.open('kb-bench');
    const openMs = performance.now() - tOpen0;

    const overlay = fakeDoc.body.children[0];
    const cards = overlay.findAll((n) => n.classList.contains('kb-chunk-card') && !n.classList.contains('kb-test-hit'));
    const staleBanner = overlay.findAll((n) => n.classList.contains('kb-browser-stale-banner'))[0];
    const loadMoreBtn = overlay.findAll((n) => n.classList.contains('kb-load-more-btn'))[0];

    assert.equal(cards.length, 60, 'initial DOM mounts exactly 60 chunk cards out of 2,400 (40x reduction)');
    assert.equal(staleBanner.classList.contains('hidden'), false, 'stale banner shown when stale sources exist');
    assert.ok(loadMoreBtn && loadMoreBtn.textContent.includes('2340'), 'load more shows remaining 2340 chunks');

    // O(1) click selection: clicking 2nd card does NOT recreate chunk cards
    const countBeforeClick = fakeDoc.getCreatedCount();
    cards[1].dispatch('click');
    const createdOnClick = fakeDoc.getCreatedCount() - countBeforeClick;
    assert.equal(cards[0].classList.contains('active'), false);
    assert.equal(cards[1].classList.contains('active'), true);
    assert.ok(createdOnClick < 25, `clicking card should only update preview (O(1)), created ${createdOnClick} nodes`);

    // Clicking Load More appends next 60 cards cleanly -> 120 total
    loadMoreBtn.dispatch('click');
    const cardsAfterMore = overlay.findAll((n) => n.classList.contains('kb-chunk-card') && !n.classList.contains('kb-test-hit'));
    assert.equal(cardsAfterMore.length, 120);

    // Switch to Quick Search Test tab and execute query
    const tabs = overlay.findAll((n) => n.classList.contains('kb-browser-tab'));
    tabs[1].dispatch('click');
    const testInput = overlay.findAll((n) => n.classList.contains('kb-test-input'))[0];
    const testRunBtn = overlay.findAll((n) => n.classList.contains('kb-test-run'))[0];
    testInput.value = 'inverted';
    testRunBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(queryCalls, 1);

    const telemetryChips = overlay.findAll((n) => n.classList.contains('kb-telemetry-chip')).map((n) => n.textContent);
    assert.ok(telemetryChips.includes('混合 + Rerank'), `expected mode chip, got ${JSON.stringify(telemetryChips)}`);
    assert.ok(telemetryChips.includes('缓存命中'), `expected cache chip, got ${JSON.stringify(telemetryChips)}`);
    assert.ok(telemetryChips.includes('3ms'), `expected latency chip, got ${JSON.stringify(telemetryChips)}`);

    console.log(`    [bench DOM 2400 chunks] open+first-60-cards=${openMs.toFixed(2)}ms | click-select DOM nodes=${createdOnClick} (vs ~14,400 legacy)`);
    kbBrowser.close();
  });

  await asyncTest('createKnowledgeBrowser 回归：快速试测进行中关闭弹窗再重新打开，按钮必须恢复可用并取消旧请求', async () => {
    const fakeDoc = createFakeDocument();
    const domBrowser = loadCjsSync(
      'src/app/knowledge-browser.js',
      (id) => {
        if (id === './citations.js') return cite;
        throw new Error('unexpected require: ' + id);
      },
      { document: fakeDoc },
    );

    let resolvePendingQuery = null;
    let queryCount = 0;
    const cancelledOps = [];
    const fakeSvc = {
      inventory: async () => makeSyntheticInventory(2, 2),
      query: ({ query }) => {
        queryCount++;
        if (queryCount === 1) {
          return new Promise((resolve) => {
            resolvePendingQuery = () => resolve({
              status: 'cancelled',
              hits: [],
              relatedHits: [],
              warnings: [],
            });
          });
        }
        return Promise.resolve({
          status: 'ok',
          retrievalMode: 'bm25',
          cacheHit: false,
          elapsedMs: 2,
          hits: [{
            baseId: 'kb-bench',
            sourceId: 'src-0',
            noteId: 'n-0',
            title: 'fresh hit',
            displayPath: 'folder-0/doc-0.md',
            lineRange: [1, 10],
            score: 0.88,
            freshness: 'fresh',
            matchedTerms: [query],
            excerpt: 'Fresh excerpt',
          }],
          relatedHits: [],
          warnings: [],
        });
      },
      resolve: async () => ({ status: 'ok', path: '/ws/a.md', line: 1 }),
      sync: async () => ({ status: 'ready' }),
      cancel: async (opId) => { cancelledOps.push(opId); },
      consumeNextBrowserTab: () => null,
    };

    const kbBrowser = domBrowser.createKnowledgeBrowser({
      knowledgeService: fakeSvc,
      onOpenPath: async () => {},
      toast: () => {},
      tr: i18nZh.t,
      ipc: { describeError: (e) => String(e) },
    });

    await kbBrowser.open('kb-bench');
    const overlay = fakeDoc.body.children[0];
    const tabs = overlay.findAll((n) => n.classList.contains('kb-browser-tab'));
    const testInput = overlay.findAll((n) => n.classList.contains('kb-test-input'))[0];
    const testRunBtn = overlay.findAll((n) => n.classList.contains('kb-test-run'))[0];

    // Start a slow Quick Search Test
    tabs[1].dispatch('click');
    testInput.value = 'slow query';
    testRunBtn.dispatch('click');
    assert.equal(testRunBtn.disabled, true);
    assert.equal(testRunBtn.textContent, '检索中…');

    // Close while query is still pending
    kbBrowser.close();
    assert.equal(cancelledOps.length, 1, 'pending query should be cancelled on close');
    assert.equal(testRunBtn.disabled, false, 'testRunBtn must be re-enabled on close');
    assert.equal(testRunBtn.textContent, '试测检索', 'testRunBtn label must reset on close');

    // Stale pending promise settles after close — must NOT re-disable or corrupt button
    resolvePendingQuery();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(testRunBtn.disabled, false);
    assert.equal(testRunBtn.textContent, '试测检索');

    // Reopen and verify Quick Search Test runs cleanly
    await kbBrowser.open('kb-bench', { mode: 'test' });
    assert.equal(testRunBtn.disabled, false);
    testInput.value = 'fresh query';
    testRunBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(queryCount, 2);
    assert.equal(testRunBtn.disabled, false);
    assert.equal(testRunBtn.textContent, '试测检索');
    const hitCards = overlay.findAll((n) => n.classList.contains('kb-test-hit'));
    assert.equal(hitCards.length, 1);
    kbBrowser.close();
  });
}
