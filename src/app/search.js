// 跨文件搜索面板：区分大小写、正则开关、文件类型切换（Markdown / 全部文本）、
// 取消在途检索、汇总计数与截断提示、安全纯文本渲染、精确 (line, col, matchLen) 跳转与键盘导航。
import { t as tr } from './i18n.js';
import * as ipc from './ipc.js';

function trOr(key, fallback, vars) {
  const out = tr(key, vars);
  return out && out !== key ? out : fallback;
}

function makeChevronSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'sf-chev');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-chevron-down');
  svg.appendChild(use);
  return svg;
}

export function createSearch({
  input,
  caseBox,
  regexBox = null,
  allFilesBox = null,
  summaryEl = null,
  resultsEl,
  getWorkspace,
  onOpen,
}) {
  let timer = null;
  let seq = 0;
  let focusHitIdx = -1;
  let activeOpId = null;

  const rxBox = regexBox || document.getElementById('search-regex');
  const allBox = allFilesBox || document.getElementById('search-all-files');
  const sumEl = summaryEl || document.getElementById('search-summary');

  function setSummary(text, isError = false) {
    if (!sumEl) return;
    sumEl.textContent = text || '';
    sumEl.classList.toggle('hidden', !text);
    sumEl.classList.toggle('is-error', !!isError);
  }

  function renderEmptyMessage(text) {
    resultsEl.textContent = '';
    if (!text) return;
    const div = document.createElement('div');
    div.className = 'tree-empty';
    div.textContent = text;
    resultsEl.appendChild(div);
  }

  function cancelActiveSearch() {
    if (!activeOpId) return;
    const op = activeOpId;
    activeOpId = null;
    if (typeof ipc.searchCancel === 'function') {
      ipc.searchCancel(op).catch(() => {});
    }
  }

  function buildMatcher(query, caseSensitive, useRegex) {
    const flags = caseSensitive ? 'g' : 'gi';
    if (useRegex) {
      return new RegExp(query, flags);
    }
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, flags);
  }

  function computeMatchLen(m, query, matcher) {
    if (m && Number.isFinite(m.match_len) && m.match_len > 0) return m.match_len;
    if (matcher && m && typeof m.line_text === 'string') {
      try {
        const re = new RegExp(matcher.source, matcher.flags.replace('g', ''));
        const hit = re.exec(m.line_text);
        if (hit && hit[0].length > 0) return hit[0].length;
      } catch (_) {}
    }
    return Math.max(1, String(query || '').length);
  }

  async function run() {
    // 保留首尾空格查询（例如缩进、双空格硬换行等）
    const query = input.value;
    const ws = getWorkspace();
    const useRegex = Boolean(rxBox && rxBox.checked);
    const caseSensitive = Boolean(caseBox && caseBox.checked);
    const allFiles = Boolean(allBox && allBox.checked);
    focusHitIdx = -1;

    cancelActiveSearch();

    if (!ws) {
      setSummary('');
      renderEmptyMessage(tr('search.openFolderFirst'));
      return;
    }
    if (!query) {
      setSummary('');
      resultsEl.textContent = '';
      return;
    }

    // 正则合法性预检，避免输入半截表达式时后端报错刷屏
    let matcher = null;
    try {
      matcher = buildMatcher(query, caseSensitive, useRegex);
    } catch (e) {
      setSummary(e && e.message ? e.message : 'Invalid regular expression', true);
      resultsEl.textContent = '';
      return;
    }

    const token = ++seq;
    const opId = `ws-search-${Date.now()}-${token}`;
    activeOpId = opId;
    setSummary('');
    renderEmptyMessage(tr('search.searching'));

    const extensions = allFiles ? ['*'] : [];
    try {
      const groups = await ipc.searchInFiles(ws, query, caseSensitive, useRegex, extensions, {
        operationId: opId,
      });
      if (activeOpId === opId) activeOpId = null;
      if (token !== seq) return;
      render(Array.isArray(groups) ? groups : [], query, matcher);
    } catch (e) {
      if (activeOpId === opId) activeOpId = null;
      if (token !== seq) return;
      const msg = ipc.describeError(e);
      setSummary(msg, true);
      renderEmptyMessage(msg);
    }
  }

  function highlight(text, matcher) {
    const s = String(text || ' ');
    if (!matcher) return document.createTextNode(s);
    const re = new RegExp(matcher.source, matcher.flags);
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    let guard = 0;
    while ((m = re.exec(s)) !== null && guard < 20) {
      guard++;
      if (m.index > last) {
        frag.appendChild(document.createTextNode(s.slice(last, m.index)));
      }
      const matched = m[0];
      if (matched.length === 0) {
        re.lastIndex++;
        continue;
      }
      const mark = document.createElement('mark');
      mark.textContent = matched;
      frag.appendChild(mark);
      last = m.index + matched.length;
    }
    if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
    return frag;
  }

  function visibleHits() {
    return Array.from(resultsEl.querySelectorAll('.search-hit[data-path]')).filter(
      (n) => n.offsetParent !== null
    );
  }

  function setFocusedHit(idx) {
    const hits = visibleHits();
    resultsEl.querySelectorAll('.search-hit.kb-focus').forEach((n) => n.classList.remove('kb-focus'));
    if (!hits.length) {
      focusHitIdx = -1;
      return;
    }
    focusHitIdx = ((idx % hits.length) + hits.length) % hits.length;
    const target = hits[focusHitIdx];
    target.classList.add('kb-focus');
    target.scrollIntoView({ block: 'nearest' });
  }

  function render(groups, query, matcher) {
    resultsEl.textContent = '';
    if (!groups.length) {
      setSummary('');
      renderEmptyMessage(tr('search.noResult'));
      return;
    }

    const totalHits = groups.reduce((acc, g) => acc + ((g.matches && g.matches.length) || 0), 0);
    const truncated =
      groups.some((g) => Boolean(g && g.truncated)) || totalHits >= 5000 || groups.length >= 2000;

    let summaryText = trOr('search.summary', `${groups.length} 个文件共 ${totalHits} 处匹配`, {
      files: groups.length,
      hits: totalHits,
    });
    if (truncated) {
      summaryText += ' · ' + trOr('search.truncated', '结果已截断');
    }
    setSummary(summaryText, false);

    const frag = document.createDocumentFragment();
    for (const group of groups) {
      const box = document.createElement('div');
      box.className = 'search-file';

      const head = document.createElement('div');
      head.className = 'search-file-head';
      head.title = group.path;

      head.appendChild(makeChevronSvg());

      const name = document.createElement('span');
      name.className = 'sf-name';
      name.textContent = group.path.split(/[\\/]/).pop();
      head.appendChild(name);

      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = String(group.matches.length);
      head.appendChild(count);

      const listWrap = document.createElement('div');
      listWrap.className = 'search-file-hits';

      head.addEventListener('click', () => {
        box.classList.toggle('collapsed');
      });
      head.addEventListener('dblclick', () => {
        const first = group.matches && group.matches[0];
        if (!first) return;
        const len = computeMatchLen(first, query, matcher);
        onOpen(group.path, first.line, first.col || 1, len);
      });
      box.appendChild(head);

      const max = Math.min(group.matches.length, 50);
      for (let i = 0; i < max; i++) {
        const m = group.matches[i];
        const matchLen = computeMatchLen(m, query, matcher);
        const hit = document.createElement('div');
        hit.className = 'search-hit';
        hit.dataset.path = group.path;
        hit.dataset.line = String(m.line);
        hit.dataset.col = String(m.col || 1);
        hit.dataset.len = String(matchLen);

        const ln = document.createElement('span');
        ln.className = 'ln';
        ln.textContent = String(m.line);
        hit.appendChild(ln);

        const snippet = document.createElement('span');
        snippet.className = 'search-hit-text';
        const displayLine = (m.line_text || '').replace(/^\s+/, '') || ' ';
        snippet.appendChild(highlight(displayLine, matcher));
        hit.appendChild(snippet);

        hit.addEventListener('click', () => onOpen(group.path, m.line, m.col || 1, matchLen));
        listWrap.appendChild(hit);
      }
      if (group.matches.length > max) {
        const more = document.createElement('div');
        more.className = 'search-hit search-more';
        more.textContent = tr('search.more', { n: group.matches.length - max });
        listWrap.appendChild(more);
      }
      box.appendChild(listWrap);
      frag.appendChild(box);
    }

    if (truncated) {
      const notice = document.createElement('div');
      notice.className = 'tree-empty search-truncated-notice';
      notice.textContent = trOr(
        'search.truncatedHint',
        '匹配结果达到上限，已部分截断；请缩小关键词范围以查看全部。'
      );
      frag.appendChild(notice);
    }
    resultsEl.appendChild(frag);
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 220);
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      if (focusHitIdx >= 0) {
        const hits = visibleHits();
        if (hits[focusHitIdx]) {
          e.preventDefault();
          hits[focusHitIdx].click();
          return;
        }
      }
      clearTimeout(timer);
      run();
    } else if (e.key === 'ArrowDown') {
      const hits = visibleHits();
      if (hits.length) {
        e.preventDefault();
        setFocusedHit(focusHitIdx + 1);
      }
    } else if (e.key === 'ArrowUp' && focusHitIdx >= 0) {
      e.preventDefault();
      setFocusedHit(focusHitIdx - 1);
    } else if (e.key === 'Escape' && input.value) {
      e.preventDefault();
      input.value = '';
      run();
    }
  });
  if (caseBox) caseBox.addEventListener('change', run);
  if (rxBox) rxBox.addEventListener('change', run);
  if (allBox) allBox.addEventListener('change', run);

  return {
    run,
    cancel: cancelActiveSearch,
    focus: () => {
      input.focus();
      input.select();
    },
  };
}
