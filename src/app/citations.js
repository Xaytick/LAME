// 联网搜索来源解析：把后端结构化的 url_citation 与正文里的链接标注合并、去重、归一化。
// 做成纯函数，便于用 Node 原生断言单测（见 tests/agent.test.mjs 的模式）。

const MAX_CITES = 12;

function cleanTitle(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function validHttp(url) {
  return /^https?:\/\/[^\s)]+$/i.test(url);
}

/**
 * 提取来源链接。
 * @param {string} content 回复正文
 * @param {Array<{url:string,title?:string}>} structured 后端采集的 url_citation / citations
 * @returns {Array<{url:string,title:string}>} 去重后的来源列表（结构化在前）
 */
export function extractCitations(content, structured) {
  const out = [];
  const seen = new Set();
  const push = (url, title) => {
    if (!validHttp(url)) return;
    const u = url.replace(/&amp;/g, '&');
    if (seen.has(u)) return;
    seen.add(u);
    out.push({ url: u, title: cleanTitle(title) || u.replace(/^https?:\/\//i, '').split('/')[0] });
  };

  // 1) 后端结构化的 url_citation（权威来源）
  for (const c of Array.isArray(structured) ? structured : []) {
    if (c && typeof c === 'object') push(c.url, c.title);
    else if (typeof c === 'string') push(c, '');
    if (out.length >= MAX_CITES) break;
  }

  // 2) 正文里的 markdown 链接 [文字](http...)
  const text = String(content || '');
  const mdRe = /\[([^\]]{1,120})\]\((https?:\/\/[^\s)]+)\)/gi;
  let m;
  while ((m = mdRe.exec(text)) && out.length < MAX_CITES) {
    push(m[2], m[1]);
  }

  // 3) 正文里的裸 URL（补漏，排在最后）。排除中英文标点，避免把句号/逗号吞进 URL。
  const bareRe = /(?:^|[\s(])(https?:\/\/[^\s)\]>"'，。！？；：、）】》]{6,})/gi;
  while ((m = bareRe.exec(text)) && out.length < MAX_CITES) {
    push(m[1], '');
  }

  return out;
}

/**
 * 把正文里的 [n] 编号标注转成 Markdown 链接，指向 citations[n-1] 的 URL。
 * 只在编号有效且未被链接包裹时替换；返回处理后的正文。
 */
export function linkCitationMarks(content, citations) {
  const text = String(content || '');
  if (!Array.isArray(citations) || !citations.length) return text;
  return text.replace(/(^|[^\w[\]])\[(\d{1,2})\](?!\()/g, (whole, pre, num) => {
    const idx = Number(num) - 1;
    const cite = citations[idx];
    if (!cite || !/^https?:\/\//i.test(cite.url)) return whole;
    return `${pre}[${num}](${cite.url})`;
  });
}

const KB_MARK_RE = /\[(K\d{1,2}(?:\s*[,，、;；]\s*K\d{1,2})*)\]/gi;

/** 规范化知识来源列表，只保留具备 citationId 与 sourceId 的条目。 */
export function normalizeKnowledgeHits(hits) {
  const out = [];
  const seen = new Set();
  for (const h of Array.isArray(hits) ? hits : []) {
    if (!h || typeof h !== 'object') continue;
    const cid = String(h.citationId || '').trim().toUpperCase();
    const sid = String(h.sourceId || '').trim();
    if (!/^K\d{1,2}$/.test(cid) || !sid || seen.has(cid)) continue;
    seen.add(cid);
    out.push({
      citationId: cid,
      baseId: String(h.baseId || ''),
      sourceId: sid,
      revision: String(h.revision || ''),
      noteId: String(h.noteId || ''),
      anchorTitle: String(h.anchorTitle || ''),
      anchorHash: String(h.anchorHash || ''),
      title: cleanTitle(h.title) || cleanTitle(h.displayPath) || cid,
      displayPath: String(h.displayPath || ''),
      excerpt: String(h.excerpt || '').trim().slice(0, 1200),
      lineRange: Array.isArray(h.lineRange) ? h.lineRange : [1, 1],
      freshness: h.freshness === 'stale' ? 'stale' : 'fresh',
      matchedTerms: Array.isArray(h.matchedTerms) ? h.matchedTerms.slice(0, 6).map((x) => String(x)) : [],
      profile: String(h.profile || ''),
      updatedDate: String(h.updatedDate || ''),
      reranked: Boolean(h.reranked),
    });
  }
  return out;
}

/** 规范化相关片段：只保留可回链的最小字段，最多 3 条。 */
export function normalizeRelatedHits(hits) {
  const out = [];
  const seen = new Set();
  for (const h of Array.isArray(hits) ? hits : []) {
    if (!h || typeof h !== 'object') continue;
    const noteId = String(h.noteId || '').trim();
    const sourceId = String(h.sourceId || '').trim();
    if (!noteId || !sourceId || seen.has(noteId)) continue;
    seen.add(noteId);
    out.push({
      sourceId,
      revision: String(h.revision || ''),
      noteId,
      title: cleanTitle(h.title) || cleanTitle(h.displayPath) || noteId,
      displayPath: String(h.displayPath || ''),
      anchorTitle: String(h.anchorTitle || ''),
      anchorHash: String(h.anchorHash || ''),
      lineRange: Array.isArray(h.lineRange) ? h.lineRange : [1, 1],
      reason: String(h.reason || ''),
    });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 格式化知识库命中结果为可粘贴到 Markdown 文档的引用块：包含标题、路径、行号/锚点与摘要。
 * 默认使用相对路径 displayPath；仅当 includeAbsolutePath 为 true 且提供 absolutePath 时输出绝对路径。
 */
export function formatKnowledgeHitCopy(hit, { includeAbsolutePath = false, absolutePath = '' } = {}) {
  if (!hit || typeof hit !== 'object') return '';
  const title = cleanTitle(hit.title || hit.displayPath || '知识资料');
  const chosenPath = includeAbsolutePath && String(absolutePath || '').trim()
    ? String(absolutePath).trim()
    : String(hit.displayPath || '').trim();
  const range = Array.isArray(hit.lineRange) && hit.lineRange.length >= 2
    ? `L${Number(hit.lineRange[0] || 1)}–${Number(hit.lineRange[1] || hit.lineRange[0] || 1)}`
    : '';
  const anchor = String(hit.anchorTitle || '').split(' / ').pop().trim();
  const metaParts = [];
  if (chosenPath) metaParts.push(`\`${chosenPath}\``);
  if (range) metaParts.push(range);
  if (anchor) metaParts.push(`#${anchor}`);
  const lines = [`> **${title}**`];
  if (metaParts.length) lines.push(`> 来源：${metaParts.join(' · ')}`);
  const excerpt = String(hit.excerpt || '').trim();
  if (excerpt) {
    lines.push('>');
    for (const line of excerpt.split(/\r?\n/)) {
      lines.push(`> ${line}`);
    }
  }
  return lines.join('\n');
}

/**
 * 纯函数切分文本中的 [K1]、[K1, K2] 标记，仅识别 validIds 中存在的编号，不信任模型自造编号。
 */
export function splitKnowledgeMarks(text, validIds) {
  const s = String(text || '');
  const allowed = validIds instanceof Set ? validIds : new Set(Array.isArray(validIds) ? validIds : []);
  if (!s || allowed.size === 0) return [{ type: 'text', value: s }];
  const tokens = [];
  let last = 0;
  KB_MARK_RE.lastIndex = 0;
  let m;
  while ((m = KB_MARK_RE.exec(s)) !== null) {
    const ids = m[1].split(/[,，、;；]/).map((x) => x.trim().toUpperCase()).filter(Boolean);
    const valid = ids.filter((id) => allowed.has(id));
    if (!valid.length) continue;
    if (m.index > last) tokens.push({ type: 'text', value: s.slice(last, m.index) });
    for (const id of valid) {
      tokens.push({ type: 'kb', id });
    }
    last = m.index + m[0].length;
  }
  if (last < s.length) tokens.push({ type: 'text', value: s.slice(last) });
  return tokens.length ? tokens : [{ type: 'text', value: s }];
}

/** 提取回复正文中实际引用的有效知识库编号集合（如 Set {'K1', 'K3'}）。 */
export function extractCitedKnowledgeIds(content, kbCitations) {
  const allowed = new Set(
    (Array.isArray(kbCitations) ? kbCitations : [])
      .map((c) => String(c?.citationId || '').trim().toUpperCase())
      .filter((id) => /^K\d{1,2}$/.test(id)),
  );
  const cited = new Set();
  if (!allowed.size || !content) return cited;
  for (const part of splitKnowledgeMarks(String(content), allowed)) {
    if (part.type === 'kb') cited.add(part.id);
  }
  return cited;
}

/** 为对话区知识来源卡片/行内引用提取易区分的末级章节标题与简洁文件名。 */
export function formatCitationLabel(cite) {
  const disp = String(cite?.displayPath || '').trim();
  const baseName = disp ? disp.split(/[/\\]/).pop() : '';
  const anchor = String(cite?.anchorTitle || '').trim();
  let primary = '';
  if (anchor) {
    const segs = anchor.split(' / ').map((s) => s.trim()).filter(Boolean);
    if (segs.length) primary = segs[segs.length - 1];
  }
  if (!primary) {
    const rawTitle = String(cite?.title || '').trim();
    const sepIdx = rawTitle.indexOf(' · ');
    const tail = sepIdx >= 0 ? rawTitle.slice(sepIdx + 3).trim() : rawTitle;
    const segs = tail.split(' / ').map((s) => s.trim()).filter(Boolean);
    primary = segs.length ? segs[segs.length - 1] : (baseName || rawTitle);
  }
  const secondary = baseName && baseName !== primary ? baseName : '';
  return { primary: primary || baseName || String(cite?.citationId || ''), secondary };
}

const DEFAULT_TELEMETRY_STRINGS = {
  'chat.kbFailedTag': '本次未使用知识库',
  'chat.kbEmptyTag': '知识库未命中',
  'chat.kbUsedTag': '知识 {n} 条',
  'chat.kbModeBm25': '关键词',
  'chat.kbModeHybrid': '混合检索',
  'chat.kbModeBm25Rerank': 'BM25 + 精排',
  'chat.kbModeHybridRerank': 'Rerank 精排',
  'chat.kbCacheHit': '缓存命中',
  'chat.kbTelemetryTag': '知识库 {n} 条 · {detail}',
  'chat.kbTelemetryEmpty': '知识库未命中 · {ms}',
};

function translateTelemetry(trFn, key, params = {}) {
  let out = typeof trFn === 'function' ? trFn(key, params) : '';
  if (!out || out === key) {
    let tpl = DEFAULT_TELEMETRY_STRINGS[key] || key;
    for (const [k, v] of Object.entries(params)) {
      tpl = tpl.replaceAll(`{${k}}`, String(v));
    }
    return tpl;
  }
  return out;
}

/** 格式化检索耗时（<1ms / 42ms / 1.2s）。 */
export function formatDurationShort(ms) {
  if (ms == null || !Number.isFinite(Number(ms)) || Number(ms) < 0) return '';
  const n = Number(ms);
  if (n < 1) return '<1ms';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

/** 从后端 RetrievalResult 归一化轻量遥测结构（兼容旧响应缺省字段）。 */
export function extractRetrievalTelemetry(kbRes, { usedCount = 0, fallbackElapsedMs = null, query = '' } = {}) {
  const res = kbRes && typeof kbRes === 'object' ? kbRes : {};
  const hits = Array.isArray(res.hits) ? res.hits : [];
  const rawMode = String(res.retrievalMode || '').trim().toLowerCase();
  const validModes = new Set(['bm25', 'hybrid', 'bm25+rerank', 'hybrid+rerank']);
  const rerankUsed = Boolean(res.rerankUsed)
    || rawMode.includes('rerank')
    || hits.some((h) => Boolean(h && h.reranked));
  const retrievalMode = validModes.has(rawMode)
    ? rawMode
    : (rerankUsed ? 'hybrid+rerank' : '');
  const rawElapsed = typeof res.elapsedMs === 'number' && Number.isFinite(res.elapsedMs)
    ? res.elapsedMs
    : (typeof fallbackElapsedMs === 'number' && Number.isFinite(fallbackElapsedMs) ? Math.max(0, Math.round(fallbackElapsedMs)) : null);
  return {
    retrievalMode,
    cacheHit: Boolean(res.cacheHit),
    elapsedMs: rawElapsed,
    rerankUsed,
    hitCount: hits.length,
    usedCount: Math.max(0, Number(usedCount) || 0),
    query: String(query || '').trim(),
  };
}

/**
 * 格式化对话消息头的知识库检索遥测徽标：
 * 如「知识库 3 条 · Rerank 精排 · 42ms」或「知识库 3 条 · 缓存命中 · <1ms」。
 */
export function formatRetrievalTelemetry(info, trFn = null) {
  if (!info || typeof info !== 'object') return null;
  const kbState = String(info.kbState || 'off');
  const usedCount = Math.max(0, Number(info.usedCount ?? info.hitCount ?? 0) || 0);
  if (kbState === 'off' && usedCount === 0) return null;

  const elapsedText = formatDurationShort(info.elapsedMs);
  if (kbState === 'failed') {
    return {
      label: translateTelemetry(trFn, 'chat.kbFailedTag'),
      tooltip: String(info.kbError || ''),
      variant: 'failed',
      modeLabel: '',
      elapsedText,
    };
  }

  const mode = String(info.retrievalMode || '').toLowerCase();
  const modeKeyMap = {
    bm25: 'chat.kbModeBm25',
    hybrid: 'chat.kbModeHybrid',
    'bm25+rerank': 'chat.kbModeBm25Rerank',
    'hybrid+rerank': 'chat.kbModeHybridRerank',
  };
  const modeLabel = modeKeyMap[mode]
    ? translateTelemetry(trFn, modeKeyMap[mode])
    : (info.rerankUsed ? translateTelemetry(trFn, 'chat.kbModeHybridRerank') : '');
  const cacheHit = Boolean(info.cacheHit);
  const rerankUsed = Boolean(info.rerankUsed) || mode.includes('rerank');

  if (kbState === 'empty' || usedCount === 0) {
    const label = elapsedText
      ? translateTelemetry(trFn, 'chat.kbTelemetryEmpty', { ms: elapsedText })
      : translateTelemetry(trFn, 'chat.kbEmptyTag');
    const tipParts = [label];
    if (modeLabel) tipParts.push(modeLabel);
    if (cacheHit) tipParts.push(translateTelemetry(trFn, 'chat.kbCacheHit'));
    if (info.query) tipParts.push(`Query: ${info.query}`);
    return {
      label,
      tooltip: tipParts.join(' · '),
      variant: 'empty',
      modeLabel,
      elapsedText,
    };
  }

  const detailParts = [];
  if (cacheHit) {
    detailParts.push(translateTelemetry(trFn, 'chat.kbCacheHit'));
  } else if (modeLabel) {
    detailParts.push(modeLabel);
  }
  if (elapsedText) detailParts.push(elapsedText);

  const label = detailParts.length
    ? translateTelemetry(trFn, 'chat.kbTelemetryTag', { n: usedCount, detail: detailParts.join(' · ') })
    : translateTelemetry(trFn, 'chat.kbUsedTag', { n: usedCount });

  const tipParts = [label];
  if (cacheHit && modeLabel) tipParts.push(modeLabel);
  if (info.hitCount && info.hitCount > usedCount) {
    tipParts.push(`${usedCount}/${info.hitCount}`);
  }
  if (info.query) tipParts.push(`Query: ${info.query}`);

  const variant = cacheHit ? 'cache' : (rerankUsed ? 'rerank' : 'normal');
  return {
    label,
    tooltip: tipParts.join(' · '),
    variant,
    modeLabel,
    elapsedText,
  };
}

/**
 * DOM 后处理：把已渲染回答中的有效 [K1] 转为安全本地交互按钮（不写自定义 URL 链接）。
 */
export function annotateKnowledgeMarks(container, kbCitations, onSelect) {
  if (!container || !Array.isArray(kbCitations) || !kbCitations.length) return;
  const byId = new Map(kbCitations.map((c) => [String(c.citationId || '').toUpperCase(), c]));
  const allowed = new Set(byId.keys());
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const targets = [];
  let node;
  while ((node = walker.nextNode())) {
    if (!node.nodeValue || !/\[k\d/i.test(node.nodeValue)) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest('pre, code, a, button, .kb-cite-mark')) continue;
    targets.push(node);
  }
  for (const textNode of targets) {
    const parts = splitKnowledgeMarks(textNode.nodeValue, allowed);
    if (!parts.some((p) => p.type === 'kb')) continue;
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      if (part.type === 'text') {
        frag.appendChild(document.createTextNode(part.value));
      } else {
        const cite = byId.get(part.id);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'kb-cite-mark';
        btn.textContent = `[${part.id}]`;
        if (cite) {
          const { primary } = formatCitationLabel(cite);
          const range = Array.isArray(cite.lineRange) ? `L${cite.lineRange[0] || 1}–${cite.lineRange[1] || cite.lineRange[0] || 1}` : 'L1';
          const metaLine = [primary, cite.displayPath || '', range, cite.updatedDate || ''].filter(Boolean).join(' · ');
          const snippet = String(cite.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 140);
          btn.title = snippet ? `${metaLine}\n${snippet}` : metaLine;
        } else {
          btn.title = part.id;
        }
        if (cite && typeof onSelect === 'function') {
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            onSelect(cite);
          });
        }
        frag.appendChild(btn);
      }
    }
    textNode.parentNode.replaceChild(frag, textNode);
  }
}
