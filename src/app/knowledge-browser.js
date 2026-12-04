import { formatKnowledgeHitCopy } from './citations.js';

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

export function createKnowledgeBrowser({ knowledgeService, onOpenPath, getCopyAbsolutePath = () => false, toast, tr, ipc }) {
  const overlay = el('div', 'kb-browser-overlay hidden');
  overlay.setAttribute('role', 'presentation');
  const dialog = el('div', 'kb-browser');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');

  const header = el('div', 'kb-browser-header');
  const titleWrap = el('div', 'kb-browser-title-wrap');
  const title = el('div', 'kb-browser-title');
  const subtitle = el('div', 'kb-browser-subtitle');
  titleWrap.append(title, subtitle);
  const refreshBtn = el('button', 'mini-btn', tr('kbBrowser.refresh'));
  refreshBtn.type = 'button';
  const closeBtn = el('button', 'kb-browser-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', tr('kbBrowser.close'));
  header.append(titleWrap, refreshBtn, closeBtn);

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

  const body = el('div', 'kb-browser-body');
  const tree = el('div', 'kb-browser-tree');
  const list = el('div', 'kb-browser-list');
  const preview = el('div', 'kb-browser-preview');
  body.append(tree, list, preview);
  dialog.append(header, toolbar, body);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  let currentBaseId = '';
  let inventory = { base: {}, sources: [], chunks: [] };
  let selectedSourceId = '';
  let selectedNoteId = '';
  let selectedHeading = '';
  let loading = false;

  function renderTagOptions() {
    const prev = tagSelect.value || 'all';
    const tagSet = new Set();
    for (const c of inventory.chunks) {
      for (const tg of Array.isArray(c.tags) ? c.tags : []) {
        if (tg) tagSet.add(tg);
      }
    }
    const tags = Array.from(tagSet).sort((a, b) => a.localeCompare(b));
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

  function filteredChunks() {
    const q = search.value.trim().toLowerCase();
    const fresh = freshness.value;
    const tagVal = tagSelect.value || 'all';
    const sortVal = sortSelect.value || 'default';
    const sourceById = new Map(inventory.sources.map((s) => [s.id, s]));
    const out = inventory.chunks.filter((c) => {
      if (selectedSourceId && c.sourceId !== selectedSourceId) return false;
      if (selectedHeading) {
        const effectiveHeading = c.headingPath || sourceById.get(c.sourceId)?.displayName || '';
        if (effectiveHeading !== selectedHeading) return false;
      }
      if (fresh !== 'all' && c.freshness !== fresh) return false;
      if (tagVal !== 'all' && !(Array.isArray(c.tags) && c.tags.includes(tagVal))) return false;
      if (q && !`${c.title}\n${c.headingPath}\n${(c.tags || []).join(' ')}\n${c.excerpt}`.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sortVal === 'recent') {
      return out.slice().sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    }
    return out;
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
    tree.replaceChildren();
    const allBtn = el('button', 'kb-tree-item kb-tree-all', tr('kbBrowser.allSources'));
    allBtn.type = 'button';
    allBtn.classList.toggle('active', !selectedSourceId);
    allBtn.addEventListener('click', () => {
      selectedSourceId = '';
      selectedHeading = '';
      renderTree();
      renderList();
      renderPreview();
    });
    tree.appendChild(allBtn);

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
        renderList();
        renderPreview();
      });
      tree.appendChild(row);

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
            renderList();
            renderPreview();
          });
          tree.appendChild(headingBtn);
        }
      }
    }
  }

  function renderList() {
    list.replaceChildren();
    const chunks = filteredChunks();
    const meta = el('div', 'kb-list-meta', tr('kbBrowser.resultCount', { n: chunks.length }));
    list.appendChild(meta);
    if (!chunks.length) {
      const empty = el('div', 'kb-empty', tr('kbBrowser.empty'));
      list.appendChild(empty);
      return;
    }
    const sourceById = new Map(inventory.sources.map((s) => [s.id, s]));
    for (const chunk of chunks) {
      const source = sourceById.get(chunk.sourceId);
      const { primaryTitle, parentPath } = formatChunkDisplay(chunk, source);
      const card = el('button', 'kb-chunk-card');
      card.type = 'button';
      card.classList.toggle('active', selectedNoteId === chunk.noteId);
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
      const line = el('div', 'kb-chunk-line', subParts.join(' · '));
      line.title = subParts.join(' · ');
      const excerpt = el('div', 'kb-chunk-excerpt', chunk.excerpt.replace(/\s+/g, ' ').slice(0, 120));
      card.append(top, line, excerpt);
      card.addEventListener('click', () => {
        selectedNoteId = chunk.noteId;
        renderList();
        renderPreview();
      });
      list.appendChild(card);
    }
  }

  function renderPreview() {
    preview.replaceChildren();
    const visible = filteredChunks();
    const chunk = visible.find((c) => c.noteId === selectedNoteId) || visible[0];
    if (!chunk) {
      preview.appendChild(el('div', 'kb-empty', tr('kbBrowser.selectHint')));
      return;
    }
    selectedNoteId = chunk.noteId;
    const source = inventory.sources.find((s) => s.id === chunk.sourceId);
    const { primaryTitle, parentPath } = formatChunkDisplay(chunk, source);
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
    preview.append(head, note, content, actions);
  }

  async function openOriginal(chunk, { viewMode = '', closeAfter = false } = {}) {
    try {
      const res = await knowledgeService.resolve(chunk.sourceId, '', {
        noteId: chunk.noteId,
        anchorHash: chunk.anchorHash || '',
        line: chunk.lineRange[0],
      });
      if (!res.path || res.status === 'unavailable') {
        toast(res.message || tr('kbBrowser.openFailed'), { error: true });
        return;
      }
      if (res.status === 'stale') {
        toast(res.message || tr('chat.kbStaleWarn'), { duration: 4000 });
        if (onOpenPath) await onOpenPath(res.path, { line: 0, viewMode });
        if (closeAfter) close();
        return;
      }
      if (onOpenPath) await onOpenPath(res.path, { line: Number.isInteger(res.line) ? res.line : chunk.lineRange[0], viewMode });
      if (closeAfter) close();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function copyHit(chunk, source) {
    const md = formatKnowledgeHitCopy(
      {
        title: chunk.title || source?.displayName || '',
        displayPath: source?.displayName || '',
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
    const title = (chunk.title || source?.displayName || '').replace(/[\[\]]/g, '');
    const file = String(source?.displayName || '').replace(/\s+/g, '%20');
    const anchor = String(chunk.anchorTitle || '').split(' / ').pop().trim();
    const md = `[${title}](${file}${anchor ? `#${encodeURIComponent(anchor)}` : ''})`;
    try {
      await navigator.clipboard.writeText(md);
      toast(tr('kbBrowser.copied'));
    } catch (_) {
      toast(tr('kbBrowser.copyFailed'), { error: true });
    }
  }

  function render() {
    renderHeader();
    renderTagOptions();
    renderTree();
    renderList();
    renderPreview();
  }

  async function open(baseId) {
    if (!baseId || loading) return;
    currentBaseId = baseId;
    loading = true;
    overlay.classList.remove('hidden');
    title.textContent = tr('kbBrowser.loading');
    subtitle.textContent = '';
    tree.replaceChildren(el('div', 'kb-empty', tr('kbBrowser.loading')));
    list.replaceChildren();
    preview.replaceChildren();
    try {
      const raw = await knowledgeService.inventory(baseId);
      inventory = normalizeInventory(raw);
      selectedSourceId = '';
      selectedHeading = '';
      tagSelect.value = 'all';
      sortSelect.value = 'default';
      selectedNoteId = inventory.chunks[0]?.noteId || '';
      render();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
      close();
    } finally {
      loading = false;
    }
  }

  function close() {
    overlay.classList.add('hidden');
    currentBaseId = '';
    selectedNoteId = '';
    selectedSourceId = '';
    selectedHeading = '';
  }

  search.addEventListener('input', () => { renderList(); renderPreview(); });
  freshness.addEventListener('change', () => { renderList(); renderPreview(); });
  tagSelect.addEventListener('change', () => { renderList(); renderPreview(); });
  sortSelect.addEventListener('change', () => { renderList(); renderPreview(); });
  refreshBtn.addEventListener('click', () => { if (currentBaseId) open(currentBaseId); });
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', (e) => {
    if (overlay.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  return { open, close, normalizeInventory, formatSourceHeadings, formatChunkDisplay };
}
