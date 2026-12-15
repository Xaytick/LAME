import { formatKnowledgeHitCopy } from './citations.js';

export const CHUNK_PAGE_SIZE = 60;
export const SEARCH_DEBOUNCE_MS = 150;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function freshnessLabel(freshness, tr) {
  if (freshness === 'stale') return tr('kbBrowser.stale');
  if (freshness === 'unavailable') return tr('kbBrowser.unavailable');
  return tr('kbBrowser.fresh');
}

export function normalizeInventory(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('invalid inventory');
  const sources = Array.isArray(raw.sources) ? raw.sources.map((s) => ({
    id: String(s.id || ''),
    displayName: String(s.displayName || ''),
    canonicalPath: String(s.canonicalPath || ''),
    size: Number(s.size || 0),
    mtime: Number(s.mtime || 0),
    freshness: String(s.freshness || 'fresh'),
    chunkCount: Number(s.chunkCount || 0),
    tags: Array.isArray(s.tags) ? s.tags.map(String) : [],
    pathTags: Array.isArray(s.pathTags) ? s.pathTags.map(String) : [],
    updatedDate: String(s.updatedDate || ''),
    headings: Array.isArray(s.headings) ? s.headings.map((h) => ({
      title: String(h.title || ''),
      lineStart: Number(h.lineStart || 1),
      chunkCount: Number(h.chunkCount || 0),
    })) : [],
  })).filter((s) => s.id) : [];
  const sourceMap = new Map(sources.map((s) => [s.id, s]));
  const chunks = Array.isArray(raw.chunks) ? raw.chunks.map((c) => {
    const src = sourceMap.get(String(c.sourceId || ''));
    return {
      noteId: String(c.noteId || ''),
      sourceId: String(c.sourceId || ''),
      title: String(c.title || ''),
      headingPath: String(c.headingPath || ''),
      anchorTitle: String(c.anchorTitle || ''),
      anchorHash: String(c.anchorHash || ''),
      excerpt: String(c.excerpt || ''),
      lineRange: Array.isArray(c.lineRange) ? c.lineRange.map(Number) : [1, 1],
      freshness: String(c.freshness || src?.freshness || 'fresh'),
      mtime: Number(c.mtime || src?.mtime || 0),
      tags: Array.isArray(c.tags) ? c.tags.map(String) : [],
    };
  }).filter((c) => c.noteId && c.sourceId) : [];
  return {
    base: raw.base && typeof raw.base === 'object' ? raw.base : {},
    sources,
    chunks,
  };
}

/**
 * 为左侧来源树的子标题生成易区分的展示标签与层级缩进：
 * - 单一与文件名相同的回退项不重复展示；
 * - 所有章节共享同一顶层一级标题时，剥离重复的一级标题前缀，直接展示具体小节名；
 * - 若同一文件下出现同名末级标题，保留上一级父标题用于区分。
 */
export function formatSourceHeadings(source, { preambleLabel = '导语 / 正文', untitledLabel = '无标题片段' } = {}) {
  const headings = Array.isArray(source?.headings) ? source.headings : [];
  if (!headings.length) return [];
  const displayName = String(source?.displayName || '');
  if (headings.length === 1 && (!headings[0].title || headings[0].title === displayName)) {
    return [];
  }

  const classified = headings.map((h) => {
    const rawTitle = String(h.title || '');
    const isPreamble = !rawTitle || rawTitle === displayName;
    const segments = isPreamble
      ? []
      : rawTitle.split(' / ').map((s) => s.trim()).filter(Boolean);
    return { heading: h, isPreamble, segments };
  });

  const nonPreamble = classified.filter((it) => !it.isPreamble && it.segments.length > 0);
  const firstSeg = nonPreamble.length ? nonPreamble[0].segments[0] : '';
  const sharedPrefix = Boolean(firstSeg)
    && nonPreamble.some((it) => it.segments.length >= 2)
    && nonPreamble.every((it) => it.segments[0] === firstSeg);
  const hasRootH1 = sharedPrefix && nonPreamble.some((it) => it.segments.length === 1);

  const prelim = classified.map((it) => {
    if (it.isPreamble) {
      return { ...it, rel: [], depth: 0, baseLabel: preambleLabel };
    }
    if (sharedPrefix && it.segments.length >= 2) {
      const rel = it.segments.slice(1);
      const depth = Math.min(3, (rel.length - 1) + (hasRootH1 ? 1 : 0));
      return { ...it, rel, depth, baseLabel: rel[rel.length - 1] || untitledLabel };
    }
    const rel = it.segments;
    const depth = Math.min(3, Math.max(0, rel.length - 1));
    return { ...it, rel, depth, baseLabel: rel[rel.length - 1] || untitledLabel };
  });

  const labelCounts = new Map();
  for (const it of prelim) {
    labelCounts.set(it.baseLabel, (labelCounts.get(it.baseLabel) || 0) + 1);
  }

  return prelim.map((it) => {
    const dup = (labelCounts.get(it.baseLabel) || 0) > 1;
    const label = dup && it.rel.length >= 2 ? it.rel.slice(-2).join(' / ') : it.baseLabel;
    return {
      heading: it.heading,
      label,
      depth: it.depth,
      fullTitle: it.heading.title || displayName,
    };
  });
}

/** 为片段卡片与预览头提取末级章节标题与父级路径，避免被长一级标题截断。 */
export function formatChunkDisplay(chunk, source) {
  const hp = String(chunk?.headingPath || '').trim();
  if (hp) {
    const segs = hp.split(' / ').map((s) => s.trim()).filter(Boolean);
    if (segs.length) {
      return {
        primaryTitle: segs[segs.length - 1],
        parentPath: segs.slice(0, -1).join(' / '),
      };
    }
  }
  return {
    primaryTitle: String(source?.displayName || chunk?.title || ''),
    parentPath: '',
  };
}

/**
 * 每次加载库存时一次性构建预归一化搜索缓存，消除每次按键的字符串拼接与小写转换开销。
 */
export function buildBrowserIndex(inventory) {
  const sources = Array.isArray(inventory?.sources) ? inventory.sources : [];
  const chunks = Array.isArray(inventory?.chunks) ? inventory.chunks : [];
  const sourceById = new Map();
  let staleCount = 0;
  let unavailableCount = 0;
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    sourceById.set(s.id, s);
    if (s.freshness === 'stale') staleCount++;
    else if (s.freshness === 'unavailable') unavailableCount++;
  }

  const tagSetAll = new Set();
  const entries = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const source = sourceById.get(chunk.sourceId) || null;
    const tags = Array.isArray(chunk.tags) ? chunk.tags : [];
    const tagSet = new Set();
    for (let j = 0; j < tags.length; j++) {
      if (tags[j]) {
        tagSet.add(tags[j]);
        tagSetAll.add(tags[j]);
      }
    }
    const { primaryTitle, parentPath } = formatChunkDisplay(chunk, source);
    const effectiveHeading = chunk.headingPath || source?.displayName || '';
    const searchLower = `${chunk.title}\n${chunk.headingPath}\n${chunk.anchorTitle}\n${tags.join(' ')}\n${chunk.excerpt}`.toLowerCase();
    const excerptOneLine = chunk.excerpt.replace(/\s+/g, ' ').trim().slice(0, 120);
    entries[i] = {
      chunk,
      source,
      effectiveHeading,
      searchLower,
      excerptOneLine,
      tagSet,
      primaryTitle,
      parentPath,
    };
  }

  const allTags = Array.from(tagSetAll).sort((a, b) => a.localeCompare(b));
  return {
    sourceById,
    entries,
    staleCount,
    unavailableCount,
    allTags,
  };
}

/** 基于预构建索引高速筛选片段，支持多词空格 AND 检索。 */
export function filterBrowserEntries(index, {
  query = '',
  sourceId = '',
  heading = '',
  freshness = 'all',
  tag = 'all',
  sort = 'default',
} = {}) {
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  const q = String(query || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const termCount = terms.length;
  const firstTerm = termCount > 0 ? terms[0] : '';
  const filterFresh = freshness && freshness !== 'all';
  const filterTag = tag && tag !== 'all';

  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const c = entry.chunk;
    if (sourceId && c.sourceId !== sourceId) continue;
    if (heading && entry.effectiveHeading !== heading) continue;
    if (filterFresh && c.freshness !== freshness) continue;
    if (filterTag && !entry.tagSet.has(tag)) continue;
    if (termCount === 1) {
      if (!entry.searchLower.includes(firstTerm)) continue;
    } else if (termCount > 1) {
      let matched = true;
      for (let t = 0; t < termCount; t++) {
        if (!entry.searchLower.includes(terms[t])) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
    }
    out.push(entry);
  }

  if (sort === 'recent' && out.length > 1) {
    out.sort((a, b) => (b.chunk.mtime || 0) - (a.chunk.mtime || 0));
  }
  return out;
}

/** 纯防抖控制器，支持 trigger / flush / cancel，用于 150ms 搜索防抖。 */
export function createDebouncer(fn, delayMs = SEARCH_DEBOUNCE_MS) {
  let timer = null;
  let lastArgs = null;
  return {
    trigger(...args) {
      lastArgs = args;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const callArgs = lastArgs;
        lastArgs = null;
        fn(...callArgs);
      }, delayMs);
    },
    flush(...overrideArgs) {
      const hasOverride = overrideArgs.length > 0;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const callArgs = hasOverride ? overrideArgs : lastArgs;
      lastArgs = null;
      if (callArgs !== null) fn(...callArgs);
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      lastArgs = null;
    },
    isPending: () => timer !== null,
  };
}

/** 计算下一批增量渲染窗口（默认每次 60 条），避免一次性挂载数千 DOM 节点。 */
export function computeChunkWindow(total, currentRendered = 0, pageSize = CHUNK_PAGE_SIZE) {
  const safeTotal = Math.max(0, Number(total) || 0);
  const safeStart = Math.min(safeTotal, Math.max(0, Number(currentRendered) || 0));
  const step = Math.max(1, Number(pageSize) || CHUNK_PAGE_SIZE);
  const end = Math.min(safeTotal, safeStart + step);
  const remaining = Math.max(0, safeTotal - end);
  return {
    start: safeStart,
    end,
    nextRendered: end,
    remaining,
    hasMore: remaining > 0,
  };
}

/** 格式化检索耗时的可读文本。 */
export function formatLatencyMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1) return '<1ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/** 将 RetrievalResult 的可选遥测字段归一化为展示标签（兼容旧版无遥测返回）。 */
export function formatRetrievalTelemetry(result, tr, fallbackElapsedMs = null) {
  const res = result && typeof result === 'object' ? result : {};
  const rawMode = String(res.retrievalMode || '').toLowerCase();
  const rerankUsed = Boolean(res.rerankUsed || rawMode.includes('rerank'));
  let modeKey = 'bm25';
  if (rawMode === 'hybrid+rerank') modeKey = 'hybrid+rerank';
  else if (rawMode === 'bm25+rerank') modeKey = 'bm25+rerank';
  else if (rawMode === 'hybrid') modeKey = 'hybrid';
  else if (rawMode === 'bm25') modeKey = 'bm25';
  else if (rerankUsed) modeKey = 'bm25+rerank';

  const modeLabelMap = {
    bm25: tr('kbBrowser.modeBm25'),
    hybrid: tr('kbBrowser.modeHybrid'),
    'bm25+rerank': tr('kbBrowser.modeBm25Rerank'),
    'hybrid+rerank': tr('kbBrowser.modeHybridRerank'),
  };
  const elapsedMs = typeof res.elapsedMs === 'number' && Number.isFinite(res.elapsedMs)
    ? res.elapsedMs
    : (typeof fallbackElapsedMs === 'number' && Number.isFinite(fallbackElapsedMs) ? fallbackElapsedMs : null);
  return {
    modeKey,
    modeLabel: modeLabelMap[modeKey] || modeKey,
    cacheHit: Boolean(res.cacheHit),
    rerankUsed,
    elapsedMs,
    elapsedLabel: elapsedMs !== null ? formatLatencyMs(elapsedMs) : '',
    hitCount: Array.isArray(res.hits) ? res.hits.length : 0,
  };
}

export function createKnowledgeBrowser({ knowledgeService, onOpenPath, getCopyAbsolutePath = () => false, toast, tr, ipc }) {
  const overlay = el('div', 'kb-browser-overlay hidden');
  overlay.setAttribute('role', 'presentation');
  const dialog = el('div', 'kb-browser');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');

  // Header + Mode Switch Tabs
  const header = el('div', 'kb-browser-header');
  const titleWrap = el('div', 'kb-browser-title-wrap');
  const title = el('div', 'kb-browser-title');
  const subtitle = el('div', 'kb-browser-subtitle');
  titleWrap.append(title, subtitle);

  const tabsWrap = el('div', 'kb-browser-tabs');
  tabsWrap.setAttribute('role', 'tablist');
  const browseTabBtn = el('button', 'kb-browser-tab active', tr('kbBrowser.tabBrowse'));
  browseTabBtn.type = 'button';
  browseTabBtn.setAttribute('role', 'tab');
  browseTabBtn.setAttribute('aria-selected', 'true');
  const testTabBtn = el('button', 'kb-browser-tab', tr('kbBrowser.tabQuickTest'));
  testTabBtn.type = 'button';
  testTabBtn.setAttribute('role', 'tab');
  testTabBtn.setAttribute('aria-selected', 'false');
  tabsWrap.append(browseTabBtn, testTabBtn);

  const refreshBtn = el('button', 'mini-btn', tr('kbBrowser.refresh'));
  refreshBtn.type = 'button';
  const closeBtn = el('button', 'kb-browser-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', tr('kbBrowser.close'));
  header.append(titleWrap, tabsWrap, refreshBtn, closeBtn);

  // Stale files gentle banner (hidden when 0 stale sources)
  const staleBanner = el('div', 'kb-browser-stale-banner hidden');
  const staleBannerText = el('span', 'kb-stale-text');
  const staleSyncBtn = el('button', 'mini-btn kb-stale-sync-btn', tr('kb.syncNow'));
  staleSyncBtn.type = 'button';
  staleBanner.append(el('span', 'kb-stale-dot'), staleBannerText, staleSyncBtn);

  // Browse Toolbar
  const toolbar = el('div', 'kb-browser-toolbar');
  const search = el('input', 'kb-browser-search');
  search.type = 'search';
  search.placeholder = tr('kbBrowser.searchPlaceholder');
  const freshness = el('select', 'mini-select');
  freshness.innerHTML = '';
  for (const [value, label] of [
    ['all', tr('kbBrowser.all')],
    ['fresh', tr('kbBrowser.fresh')],
    ['stale', tr('kbBrowser.stale')],
    ['unavailable', tr('kbBrowser.unavailable')],
  ]) {
    const opt = el('option', '', label);
    opt.value = value;
    freshness.appendChild(opt);
  }
  const tagSelect = el('select', 'mini-select');
  const sortSelect = el('select', 'mini-select');
  for (const [value, label] of [
    ['default', tr('kbBrowser.sortDefault')],
    ['recent', tr('kbBrowser.sortRecent')],
  ]) {
    const opt = el('option', '', label);
    opt.value = value;
    sortSelect.appendChild(opt);
  }
  toolbar.append(search, freshness, tagSelect, sortSelect);

  // Browse 3-Column Body
  const body = el('div', 'kb-browser-body');
  const tree = el('div', 'kb-browser-tree');
  const list = el('div', 'kb-browser-list');
  const preview = el('div', 'kb-browser-preview');
  body.append(tree, list, preview);

  // Quick Search Test Pane
  const testPane = el('div', 'kb-test-pane hidden');
  const testBar = el('div', 'kb-test-bar');
  const testInput = el('input', 'kb-browser-search kb-test-input');
  testInput.type = 'search';
  testInput.placeholder = tr('kbBrowser.testPlaceholder');
  const topKSelect = el('select', 'mini-select kb-test-topk');
  for (const k of [4, 6, 10]) {
    const opt = el('option', '', `Top ${k}`);
    opt.value = String(k);
    if (k === 6) opt.selected = true;
    topKSelect.appendChild(opt);
  }
  const testRunBtn = el('button', 'kb-act-btn primary kb-test-run', tr('kbBrowser.testRun'));
  testRunBtn.type = 'button';
  testBar.append(testInput, topKSelect, testRunBtn);

  const testTelemetryBar = el('div', 'kb-test-telemetry hidden');
  const testBody = el('div', 'kb-test-body');
  const testResults = el('div', 'kb-test-results');
  const testPreview = el('div', 'kb-test-preview');
  testBody.append(testResults, testPreview);
  testPane.append(testBar, testTelemetryBar, testBody);

  dialog.append(header, staleBanner, toolbar, body, testPane);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  let currentBaseId = '';
  let currentMode = 'browse'; // 'browse' | 'test'
  let inventory = { base: {}, sources: [], chunks: [] };
  let browserIndex = buildBrowserIndex(inventory);
  let currentFiltered = [];
  let renderedCount = 0;
  let cardElByNoteId = new Map();
  let activeCardEl = null;
  let listMetaEl = null;
  let cardsContainerEl = null;
  let loadMoreWrapEl = null;
  let selectedSourceId = '';
  let selectedNoteId = '';
  let selectedHeading = '';
  let loading = false;
  let syncingFromBanner = false;
  let scrollRafId = null;

  // Quick Search Test state
  let activeTestOpId = null;
  let testSeq = 0;
  let testHits = [];
  let testRelatedHits = [];
  let selectedTestIdx = -1;
  let testCardEls = [];

  function setMode(mode) {
    currentMode = mode === 'test' ? 'test' : 'browse';
    const isTest = currentMode === 'test';
    browseTabBtn.classList.toggle('active', !isTest);
    browseTabBtn.setAttribute('aria-selected', String(!isTest));
    testTabBtn.classList.toggle('active', isTest);
    testTabBtn.setAttribute('aria-selected', String(isTest));
    toolbar.classList.toggle('hidden', isTest);
    body.classList.toggle('hidden', isTest);
    testPane.classList.toggle('hidden', !isTest);
    if (isTest) {
      if (!testHits.length && !testInput.value.trim()) {
        renderTestEmpty();
      }
      setTimeout(() => {
        if (!overlay.classList.contains('hidden') && currentMode === 'test') {
          testInput.focus();
        }
      }, 20);
    }
  }

  function renderStaleBanner(overrideCount = null) {
    const count = overrideCount !== null ? overrideCount : browserIndex.staleCount;
    if (count > 0) {
      staleBannerText.textContent = tr('kbBrowser.staleBanner', { n: count });
      staleSyncBtn.disabled = syncingFromBanner;
      staleSyncBtn.textContent = syncingFromBanner ? tr('kb.syncing') : tr('kb.syncNow');
      staleBanner.classList.remove('hidden');
    } else {
      staleBanner.classList.add('hidden');
    }
  }

  function renderTagOptions() {
    const prev = tagSelect.value || 'all';
    const tags = browserIndex.allTags;
    tagSelect.replaceChildren();
    const allOpt = el('option', '', tr('kbBrowser.allTags'));
    allOpt.value = 'all';
    tagSelect.appendChild(allOpt);
    for (const tg of tags) {
      const opt = el('option', '', `#${tg}`);
      opt.value = tg;
      tagSelect.appendChild(opt);
    }
    tagSelect.value = tags.includes(prev) ? prev : 'all';
  }

  function computeFiltered() {
    return filterBrowserEntries(browserIndex, {
      query: search.value,
      sourceId: selectedSourceId,
      heading: selectedHeading,
      freshness: freshness.value,
      tag: tagSelect.value || 'all',
      sort: sortSelect.value || 'default',
    });
  }

  function renderHeader() {
    const base = inventory.base || {};
    title.textContent = base.name || tr('kbBrowser.title');
    subtitle.textContent = tr('kbBrowser.summary', {
      files: inventory.sources.length,
      chunks: inventory.chunks.length,
      generation: Number(base.generation || 0),
      status: base.status || '-',
    });
  }

  function renderTree() {
    const frag = document.createDocumentFragment();
    const allBtn = el('button', 'kb-tree-item kb-tree-all', tr('kbBrowser.allSources'));
    allBtn.type = 'button';
    allBtn.classList.toggle('active', !selectedSourceId);
    allBtn.addEventListener('click', () => {
      selectedSourceId = '';
      selectedHeading = '';
      renderTree();
      applyFilterAndRender();
    });
    frag.appendChild(allBtn);

    for (const source of inventory.sources) {
      const row = el('button', 'kb-tree-item kb-tree-file');
      row.type = 'button';
      row.classList.toggle('active', selectedSourceId === source.id);
      const dot = el('span', `kb-fresh-dot ${source.freshness}`);
      const name = el('span', 'kb-tree-name', source.displayName);
      const count = el('span', 'kb-tree-count', source.chunkCount);
      row.append(dot, name, count);
      row.title = `${source.canonicalPath}\n${freshnessLabel(source.freshness, tr)}`;
      row.addEventListener('click', () => {
        selectedSourceId = selectedSourceId === source.id ? '' : source.id;
        selectedHeading = '';
        renderTree();
        applyFilterAndRender();
      });
      frag.appendChild(row);

      if (selectedSourceId === source.id) {
        const displayHeadings = formatSourceHeadings(source, {
          preambleLabel: tr('kbBrowser.preamble'),
          untitledLabel: tr('kbBrowser.untitled'),
        });
        for (const item of displayHeadings) {
          const { heading, label: displayLabel, depth, fullTitle } = item;
          const headingBtn = el('button', `kb-tree-item kb-tree-heading${depth > 0 ? ` depth-${depth}` : ''}`);
          headingBtn.type = 'button';
          headingBtn.classList.toggle('active', selectedHeading === heading.title);
          const label = el('span', 'kb-tree-heading-label', displayLabel);
          const hc = el('span', 'kb-tree-count', heading.chunkCount);
          headingBtn.append(label, hc);
          headingBtn.title = `${fullTitle}\n${freshnessLabel(source.freshness, tr)} · L${heading.lineStart}`;
          headingBtn.addEventListener('click', () => {
            selectedHeading = selectedHeading === heading.title ? '' : heading.title;
            renderTree();
            applyFilterAndRender();
          });
          frag.appendChild(headingBtn);
        }
      }
    }
    tree.replaceChildren(frag);
  }

  function updateListMeta() {
    if (!listMetaEl) return;
    const total = currentFiltered.length;
    if (renderedCount < total) {
      listMetaEl.textContent = tr('kbBrowser.showingCount', { shown: renderedCount, total });
    } else {
      listMetaEl.textContent = tr('kbBrowser.resultCount', { n: total });
    }
  }

  function updateLoadMoreFooter() {
    if (!loadMoreWrapEl) return;
    const remaining = Math.max(0, currentFiltered.length - renderedCount);
    loadMoreWrapEl.replaceChildren();
    if (remaining <= 0) {
      loadMoreWrapEl.classList.add('hidden');
      return;
    }
    loadMoreWrapEl.classList.remove('hidden');
    const btn = el('button', 'kb-load-more-btn', tr('kbBrowser.loadMore', { n: remaining }));
    btn.type = 'button';
    btn.addEventListener('click', () => appendNextPage());
    loadMoreWrapEl.appendChild(btn);
  }

  function setActiveCard(noteId) {
    selectedNoteId = noteId;
    if (activeCardEl) activeCardEl.classList.remove('active');
    const nextEl = cardElByNoteId.get(noteId) || null;
    if (nextEl) nextEl.classList.add('active');
    activeCardEl = nextEl;
  }

  function createChunkCard(entry) {
    const { chunk, source, primaryTitle, parentPath, excerptOneLine } = entry;
    const card = el('button', 'kb-chunk-card');
    card.type = 'button';
    if (selectedNoteId === chunk.noteId) {
      card.classList.add('active');
      activeCardEl = card;
    }
    const top = el('div', 'kb-chunk-top');
    const titleEl = el('span', 'kb-chunk-title', primaryTitle || chunk.title);
    titleEl.title = chunk.title;
    top.append(
      titleEl,
      el('span', `kb-fresh-badge ${chunk.freshness}`, freshnessLabel(chunk.freshness, tr)),
    );
    const subParts = [
      source?.displayName || '',
      parentPath,
      `L${chunk.lineRange[0]}–${chunk.lineRange[1]}`,
    ].filter(Boolean);
    const lineText = subParts.join(' · ');
    const line = el('div', 'kb-chunk-line', lineText);
    line.title = lineText;
    const excerpt = el('div', 'kb-chunk-excerpt', excerptOneLine);
    card.append(top, line, excerpt);
    card.addEventListener('click', () => {
      setActiveCard(chunk.noteId);
      renderPreviewEntry(entry);
    });
    cardElByNoteId.set(chunk.noteId, card);
    return card;
  }

  function appendNextPage() {
    if (!cardsContainerEl || renderedCount >= currentFiltered.length) return;
    const win = computeChunkWindow(currentFiltered.length, renderedCount, CHUNK_PAGE_SIZE);
    if (win.end <= win.start) return;
    const frag = document.createDocumentFragment();
    for (let i = win.start; i < win.end; i++) {
      frag.appendChild(createChunkCard(currentFiltered[i]));
    }
    cardsContainerEl.appendChild(frag);
    renderedCount = win.nextRendered;
    updateListMeta();
    updateLoadMoreFooter();
  }

  function applyFilterAndRender() {
    currentFiltered = computeFiltered();
    renderedCount = 0;
    cardElByNoteId.clear();
    activeCardEl = null;

    // 确认当前选中片段仍在筛选结果中，避免 renderPreview 重复筛选
    let activeEntry = null;
    if (selectedNoteId) {
      for (let i = 0; i < currentFiltered.length; i++) {
        if (currentFiltered[i].chunk.noteId === selectedNoteId) {
          activeEntry = currentFiltered[i];
          break;
        }
      }
    }
    if (!activeEntry && currentFiltered.length > 0) {
      activeEntry = currentFiltered[0];
      selectedNoteId = activeEntry.chunk.noteId;
    } else if (!activeEntry) {
      selectedNoteId = '';
    }

    list.replaceChildren();
    list.scrollTop = 0;
    listMetaEl = el('div', 'kb-list-meta');
    list.appendChild(listMetaEl);

    if (!currentFiltered.length) {
      listMetaEl.textContent = tr('kbBrowser.resultCount', { n: 0 });
      list.appendChild(el('div', 'kb-empty', tr('kbBrowser.empty')));
      cardsContainerEl = null;
      loadMoreWrapEl = null;
      renderPreviewEntry(null);
      return;
    }

    cardsContainerEl = el('div', 'kb-chunk-list');
    loadMoreWrapEl = el('div', 'kb-load-more-wrap hidden');
    list.append(cardsContainerEl, loadMoreWrapEl);
    appendNextPage();
    renderPreviewEntry(activeEntry);
  }

  function renderPreviewEntry(entry) {
    preview.replaceChildren();
    if (!entry) {
      preview.appendChild(el('div', 'kb-empty', tr('kbBrowser.selectHint')));
      return;
    }
    const { chunk, source, primaryTitle, parentPath } = entry;
    const head = el('div', 'kb-preview-head');
    const metaParts = [
      freshnessLabel(chunk.freshness, tr),
      `L${chunk.lineRange[0]}–${chunk.lineRange[1]}`,
      source?.displayName || '',
      parentPath,
    ].filter(Boolean);
    if (source?.updatedDate) metaParts.push(source.updatedDate);
    if (Array.isArray(chunk.tags) && chunk.tags.length) {
      metaParts.push(chunk.tags.slice(0, 4).map((tg) => `#${tg}`).join(' '));
    }
    head.append(
      el('div', 'kb-preview-title', primaryTitle || chunk.title),
      el('div', 'kb-preview-meta', metaParts.join(' · ')),
    );
    const note = el('div', 'kb-preview-note', `${tr('kbBrowser.noteId')}: ${chunk.noteId}`);
    const content = el('pre', 'kb-preview-content', chunk.excerpt);
    const actions = buildPreviewActions(chunk, source);
    preview.append(head, note, content, actions);
  }

  function buildPreviewActions(chunk, source) {
    const actions = el('div', 'kb-preview-actions');
    const openBtn = el('button', 'mini-btn', tr('kbBrowser.openOriginal'));
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => openOriginal(chunk));
    const sideBtn = el('button', 'mini-btn', tr('kbBrowser.openToSide'));
    sideBtn.type = 'button';
    sideBtn.addEventListener('click', () => openOriginal(chunk, { viewMode: 'split', closeAfter: true }));
    const editorBtn = el('button', 'mini-btn', tr('kbBrowser.openInEditor'));
    editorBtn.type = 'button';
    editorBtn.addEventListener('click', () => openOriginal(chunk, { viewMode: 'editor', closeAfter: true }));
    const copyBtn = el('button', 'mini-btn', tr('kbBrowser.copyCitation'));
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => copyCitation(chunk, source));
    const copyHitBtn = el('button', 'mini-btn', tr('kbBrowser.copyHit'));
    copyHitBtn.type = 'button';
    copyHitBtn.addEventListener('click', () => copyHit(chunk, source));
    actions.append(openBtn, sideBtn, editorBtn, copyBtn, copyHitBtn);
    return actions;
  }

  async function openOriginal(chunk, { viewMode = '', closeAfter = false } = {}) {
    try {
      const lineStart = Array.isArray(chunk.lineRange) ? Number(chunk.lineRange[0] || 1) : 1;
      const res = await knowledgeService.resolve(chunk.sourceId, chunk.revision || '', {
        baseId: currentBaseId,
        noteId: chunk.noteId,
        anchorHash: chunk.anchorHash || '',
        line: lineStart,
      });
      if (!res.path || res.status === 'unavailable') {
        toast(res.message || tr('kbBrowser.openFailed'), { error: true });
        return;
      }
      if (res.status === 'stale') {
        renderStaleBanner(Math.max(1, browserIndex.staleCount));
        toast(res.message || tr('chat.kbStaleWarn'), { duration: 4000 });
        if (onOpenPath) await onOpenPath(res.path, { line: 0, viewMode });
        if (closeAfter) close();
        return;
      }
      if (onOpenPath) await onOpenPath(res.path, { line: Number.isInteger(res.line) ? res.line : lineStart, viewMode });
      if (closeAfter) close();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function copyHit(chunk, source) {
    const md = formatKnowledgeHitCopy(
      {
        title: chunk.title || source?.displayName || '',
        displayPath: chunk.displayPath || source?.displayName || '',
        lineRange: chunk.lineRange,
        anchorTitle: chunk.anchorTitle,
        excerpt: chunk.excerpt,
      },
      {
        includeAbsolutePath: Boolean(getCopyAbsolutePath && getCopyAbsolutePath()),
        absolutePath: source?.canonicalPath || '',
      }
    );
    try {
      await navigator.clipboard.writeText(md);
      toast(tr('kbBrowser.hitCopied'));
    } catch (_) {
      toast(tr('kbBrowser.copyFailed'), { error: true });
    }
  }

  async function copyCitation(chunk, source) {
    const titleText = (chunk.title || source?.displayName || '').replace(/[\[\]]/g, '');
    const file = String(chunk.displayPath || source?.displayName || '').replace(/\s+/g, '%20');
    const anchor = String(chunk.anchorTitle || '').split(' / ').pop().trim();
    const md = `[${titleText}](${file}${anchor ? `#${encodeURIComponent(anchor)}` : ''})`;
    try {
      await navigator.clipboard.writeText(md);
      toast(tr('kbBrowser.copied'));
    } catch (_) {
      toast(tr('kbBrowser.copyFailed'), { error: true });
    }
  }

  // ---- 快速检索试测 (Quick Search Test) ----
  function getTestSuggestions() {
    const suggestions = [];
    for (const tg of browserIndex.allTags.slice(0, 4)) {
      suggestions.push(tg);
    }
    if (suggestions.length < 4) {
      for (const s of inventory.sources) {
        const clean = String(s.displayName || '').replace(/\.[^.]+$/, '').split('/').pop();
        if (clean && !suggestions.includes(clean)) {
          suggestions.push(clean);
          if (suggestions.length >= 4) break;
        }
      }
    }
    return suggestions;
  }

  function renderTestEmpty() {
    testTelemetryBar.classList.add('hidden');
    testResults.replaceChildren();
    const emptyBox = el('div', 'kb-test-empty');
    emptyBox.appendChild(el('div', 'kb-test-empty-title', tr('kbBrowser.testEmptyTitle')));
    emptyBox.appendChild(el('div', 'kb-test-empty-desc', tr('kbBrowser.testEmptyHint')));
    const chips = getTestSuggestions();
    if (chips.length) {
      const chipRow = el('div', 'kb-test-suggestions');
      for (const text of chips) {
        const btn = el('button', 'kb-test-chip', text);
        btn.type = 'button';
        btn.addEventListener('click', () => {
          testInput.value = text;
          runQuickTest();
        });
        chipRow.appendChild(btn);
      }
      emptyBox.appendChild(chipRow);
    }
    testResults.appendChild(emptyBox);
    testPreview.replaceChildren(el('div', 'kb-empty', tr('kbBrowser.testSelectHint')));
  }

  function renderTestTelemetry(result, fallbackMs) {
    const info = formatRetrievalTelemetry(result, tr, fallbackMs);
    testTelemetryBar.replaceChildren();
    testTelemetryBar.classList.remove('hidden');

    const modeChip = el('span', `kb-telemetry-chip mode mode-${info.modeKey.replace('+', '-')}`, info.modeLabel);
    testTelemetryBar.appendChild(modeChip);

    if (info.cacheHit) {
      testTelemetryBar.appendChild(el('span', 'kb-telemetry-chip cache', tr('kbBrowser.cacheHit')));
    }
    if (info.elapsedLabel) {
      testTelemetryBar.appendChild(el('span', 'kb-telemetry-chip latency', info.elapsedLabel));
    }
    testTelemetryBar.appendChild(el('span', 'kb-test-hit-count', tr('kbBrowser.testHitCount', { n: info.hitCount })));

    const warnings = Array.isArray(result?.warnings) ? result.warnings.filter(Boolean) : [];
    if (warnings.length) {
      const warnEl = el('span', 'kb-telemetry-chip warn', warnings[0]);
      warnEl.title = warnings.join('\n');
      testTelemetryBar.appendChild(warnEl);
    }
  }

  function selectTestHit(idx) {
    if (selectedTestIdx >= 0 && testCardEls[selectedTestIdx]) {
      testCardEls[selectedTestIdx].classList.remove('active');
    }
    selectedTestIdx = idx;
    if (idx >= 0 && testCardEls[idx]) {
      testCardEls[idx].classList.add('active');
    }
    renderTestPreview(testHits[idx] || null);
  }

  function renderTestPreview(hit) {
    testPreview.replaceChildren();
    if (!hit) {
      testPreview.appendChild(el('div', 'kb-empty', tr('kbBrowser.testSelectHint')));
      return;
    }
    const source = browserIndex.sourceById.get(hit.sourceId) || null;
    const head = el('div', 'kb-preview-head');
    const scoreStr = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score.toFixed(2) : '-';
    const lineRange = Array.isArray(hit.lineRange) ? hit.lineRange : [1, 1];
    const metaParts = [
      `${tr('kbBrowser.scoreLabel')} ${scoreStr}`,
      hit.reranked ? 'Rerank' : '',
      freshnessLabel(hit.freshness || 'fresh', tr),
      `L${lineRange[0]}–${lineRange[1]}`,
      hit.displayPath || source?.displayName || '',
      hit.updatedDate || '',
    ].filter(Boolean);
    head.append(
      el('div', 'kb-preview-title', hit.title || source?.displayName || ''),
      el('div', 'kb-preview-meta', metaParts.join(' · ')),
    );

    const matched = Array.isArray(hit.matchedTerms) ? hit.matchedTerms.filter(Boolean) : [];
    const nodes = [head];
    if (matched.length) {
      const termRow = el('div', 'kb-test-terms');
      termRow.appendChild(el('span', 'kb-test-terms-label', tr('kbBrowser.matchedTermsLabel')));
      for (const term of matched.slice(0, 8)) {
        termRow.appendChild(el('span', 'kb-term-pill', term));
      }
      nodes.push(termRow);
    }
    nodes.push(el('div', 'kb-preview-note', `${tr('kbBrowser.noteId')}: ${hit.noteId || '-'}`));
    nodes.push(el('pre', 'kb-preview-content', hit.excerpt || ''));
    nodes.push(buildPreviewActions({
      noteId: hit.noteId,
      sourceId: hit.sourceId,
      revision: hit.revision,
      title: hit.title,
      displayPath: hit.displayPath,
      anchorTitle: hit.anchorTitle,
      anchorHash: hit.anchorHash,
      lineRange,
      excerpt: hit.excerpt,
    }, source));

    if (testRelatedHits.length) {
      const relWrap = el('div', 'kb-test-related');
      relWrap.appendChild(el('div', 'kb-test-related-title', tr('chat.kbRelated')));
      for (const rel of testRelatedHits.slice(0, 4)) {
        const relBtn = el('button', 'kb-related-item', `${rel.title || rel.displayPath} · L${rel.lineRange?.[0] || 1}`);
        relBtn.type = 'button';
        relBtn.addEventListener('click', () => openOriginal({
          sourceId: rel.sourceId,
          revision: rel.revision,
          noteId: rel.noteId,
          anchorHash: rel.anchorHash,
          lineRange: rel.lineRange || [1, 1],
        }, { viewMode: 'split', closeAfter: true }));
        relWrap.appendChild(relBtn);
      }
      nodes.push(relWrap);
    }
    testPreview.append(...nodes);
  }

  async function runQuickTest() {
    const q = testInput.value.trim();
    if (!currentBaseId || !q) {
      renderTestEmpty();
      return;
    }
    if (activeTestOpId) {
      knowledgeService.cancel(activeTestOpId).catch(() => {});
      activeTestOpId = null;
    }
    const seq = ++testSeq;
    const opId = `kbtest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    activeTestOpId = opId;
    testRunBtn.disabled = true;
    testRunBtn.textContent = tr('kbBrowser.testRunning');
    testResults.replaceChildren(el('div', 'kb-empty', tr('kbBrowser.testRunning')));

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      const maxHits = Number(topKSelect.value || 6);
      const res = await knowledgeService.query({
        query: q,
        baseIds: [currentBaseId],
        maxHits,
        tokenBudget: 3200,
        operationId: opId,
      });
      if (seq !== testSeq) return;
      const fallbackMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      renderTestTelemetry(res, fallbackMs);

      testHits = Array.isArray(res?.hits) ? res.hits : [];
      testRelatedHits = Array.isArray(res?.relatedHits) ? res.relatedHits : [];
      testCardEls = [];
      selectedTestIdx = -1;

      if (testHits.some((h) => h.freshness === 'stale') || res?.status === 'stale') {
        renderStaleBanner(Math.max(1, browserIndex.staleCount));
      }

      if (!testHits.length) {
        testResults.replaceChildren(el('div', 'kb-empty', tr('kbBrowser.testNoHits')));
        testPreview.replaceChildren(el('div', 'kb-empty', tr('kbBrowser.testNoHitsHint')));
        return;
      }

      let maxScore = 0;
      for (const h of testHits) {
        if (typeof h.score === 'number' && h.score > maxScore) maxScore = h.score;
      }
      const frag = document.createDocumentFragment();
      testHits.forEach((hit, idx) => {
        const card = el('button', 'kb-chunk-card kb-test-hit');
        card.type = 'button';

        const top = el('div', 'kb-chunk-top');
        top.appendChild(el('span', 'kb-test-rank', `#${idx + 1}`));
        const titleEl = el('span', 'kb-chunk-title', hit.title || hit.displayPath || '');
        titleEl.title = hit.title || '';
        top.appendChild(titleEl);
        if (hit.reranked) {
          top.appendChild(el('span', 'kb-test-rerank-tag', 'Rerank'));
        }
        const scoreNum = typeof hit.score === 'number' && Number.isFinite(hit.score) ? hit.score : 0;
        top.appendChild(el('span', 'kb-test-score', scoreNum.toFixed(2)));

        const pct = maxScore > 0 ? Math.max(8, Math.min(100, Math.round((scoreNum / maxScore) * 100))) : 10;
        const bar = el('div', 'kb-score-bar');
        const fill = el('div', 'kb-score-fill');
        fill.style.width = `${pct}%`;
        bar.appendChild(fill);

        const lineRange = Array.isArray(hit.lineRange) ? hit.lineRange : [1, 1];
        const subLine = el('div', 'kb-chunk-line');
        const parts = [hit.displayPath || '', `L${lineRange[0]}–${lineRange[1]}`].filter(Boolean);
        subLine.textContent = parts.join(' · ');
        if (hit.freshness === 'stale') {
          subLine.appendChild(document.createTextNode(' '));
          subLine.appendChild(el('span', 'kb-fresh-badge stale', tr('kbBrowser.stale')));
        }

        const snippet = el('div', 'kb-chunk-excerpt', String(hit.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 110));
        card.append(top, bar, subLine, snippet);
        card.addEventListener('click', () => selectTestHit(idx));
        testCardEls.push(card);
        frag.appendChild(card);
      });
      testResults.replaceChildren(frag);
      selectTestHit(0);
    } catch (e) {
      if (seq !== testSeq) return;
      toast(ipc.describeError(e), { error: true });
      testResults.replaceChildren(el('div', 'kb-empty', ipc.describeError(e)));
    } finally {
      if (seq === testSeq) {
        activeTestOpId = null;
        testRunBtn.disabled = false;
        testRunBtn.textContent = tr('kbBrowser.testRun');
      }
    }
  }

  async function syncAndReloadFromBanner() {
    if (!currentBaseId || syncingFromBanner) return;
    const id = currentBaseId;
    const keepMode = currentMode;
    syncingFromBanner = true;
    renderStaleBanner();
    try {
      await knowledgeService.sync(id);
      syncingFromBanner = false;
      if (currentBaseId !== id || overlay.classList.contains('hidden')) return;
      await open(id, { mode: keepMode });
      if (keepMode === 'test' && testInput.value.trim()) {
        runQuickTest();
      }
    } catch (e) {
      syncingFromBanner = false;
      if (currentBaseId === id && !overlay.classList.contains('hidden')) {
        renderStaleBanner();
      }
      toast(ipc.describeError(e), { error: true });
    }
  }

  function render() {
    renderHeader();
    renderStaleBanner();
    renderTagOptions();
    renderTree();
    applyFilterAndRender();
  }

  function resetQuickTestUi() {
    if (activeTestOpId) {
      knowledgeService.cancel(activeTestOpId).catch(() => {});
      activeTestOpId = null;
    }
    testSeq++;
    testRunBtn.disabled = false;
    testRunBtn.textContent = tr('kbBrowser.testRun');
  }

  async function open(baseId, { mode = null } = {}) {
    if (!baseId || loading) return;
    const requestedTab = mode || (typeof knowledgeService.consumeNextBrowserTab === 'function'
      ? knowledgeService.consumeNextBrowserTab()
      : null);
    resetQuickTestUi();
    currentBaseId = baseId;
    loading = true;
    overlay.classList.remove('hidden');
    title.textContent = tr('kbBrowser.loading');
    subtitle.textContent = '';
    staleBanner.classList.add('hidden');
    tree.replaceChildren(el('div', 'kb-empty', tr('kbBrowser.loading')));
    list.replaceChildren();
    preview.replaceChildren();
    testHits = [];
    testRelatedHits = [];
    testCardEls = [];
    selectedTestIdx = -1;
    try {
      const raw = await knowledgeService.inventory(baseId);
      inventory = normalizeInventory(raw);
      browserIndex = buildBrowserIndex(inventory);
      selectedSourceId = '';
      selectedHeading = '';
      search.value = '';
      freshness.value = 'all';
      tagSelect.value = 'all';
      sortSelect.value = 'default';
      selectedNoteId = inventory.chunks[0]?.noteId || '';
      render();
      setMode(requestedTab === 'test' ? 'test' : 'browse');
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
      close();
    } finally {
      loading = false;
    }
  }

  function close() {
    searchDebouncer.cancel();
    if (scrollRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    resetQuickTestUi();
    syncingFromBanner = false;
    overlay.classList.add('hidden');
    currentBaseId = '';
    selectedNoteId = '';
    selectedSourceId = '';
    selectedHeading = '';
  }

  const searchDebouncer = createDebouncer(() => {
    applyFilterAndRender();
  }, SEARCH_DEBOUNCE_MS);

  search.addEventListener('input', () => {
    if (!search.value.trim()) {
      searchDebouncer.cancel();
      applyFilterAndRender();
    } else {
      searchDebouncer.trigger();
    }
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      searchDebouncer.flush();
    }
  });

  freshness.addEventListener('change', () => applyFilterAndRender());
  tagSelect.addEventListener('change', () => applyFilterAndRender());
  sortSelect.addEventListener('change', () => applyFilterAndRender());

  list.addEventListener('scroll', () => {
    if (renderedCount >= currentFiltered.length) return;
    if (scrollRafId !== null) return;
    const check = () => {
      scrollRafId = null;
      if (renderedCount < currentFiltered.length && list.scrollTop + list.clientHeight >= list.scrollHeight - 160) {
        appendNextPage();
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      scrollRafId = requestAnimationFrame(check);
    } else {
      check();
    }
  });

  browseTabBtn.addEventListener('click', () => setMode('browse'));
  testTabBtn.addEventListener('click', () => setMode('test'));
  staleSyncBtn.addEventListener('click', () => syncAndReloadFromBanner());
  testRunBtn.addEventListener('click', () => runQuickTest());
  testInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runQuickTest();
    }
  });

  refreshBtn.addEventListener('click', () => {
    if (currentBaseId) open(currentBaseId, { mode: currentMode });
  });
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', (e) => {
    if (overlay.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  return {
    open,
    close,
    normalizeInventory,
    formatSourceHeadings,
    formatChunkDisplay,
    buildBrowserIndex,
    filterBrowserEntries,
    createDebouncer,
    computeChunkWindow,
    formatRetrievalTelemetry,
  };
}
