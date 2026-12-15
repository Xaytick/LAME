// 统一命令面板与快速打开（⌘P 文件 / ⇧⌘P > 命令 / ⇧⌘O @ 标题 / Ctrl+G : 行号）。
// 即使未打开文件夹，仍可搜索已打开标签、最近文件、文档大纲、行号与全部命令。
import { t as tr } from './i18n.js';
import * as ipc from './ipc.js';
import { prefs } from './store.js';

function trOr(key, fallback, vars) {
  const out = tr(key, vars);
  return out && out !== key ? out : fallback;
}

function shortenPath(fullPath, workspace) {
  const norm = String(fullPath || '').replace(/\\/g, '/');
  if (workspace) {
    const ws = String(workspace).replace(/\\/g, '/').replace(/\/+$/, '');
    if (norm.startsWith(ws + '/')) {
      const rel = norm.slice(ws.length + 1);
      return rel.replace(/[^/]+$/, '').replace(/\/$/, '');
    }
  }
  const home = norm
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/, '~');
  return home.replace(/[^/]+$/, '').replace(/\/$/, '');
}

function isWordBoundary(raw, idx) {
  if (idx <= 0) return true;
  const prev = raw[idx - 1];
  if (prev === '/' || prev === '\\' || prev === '-' || prev === '_' || prev === ' ' || prev === '.') {
    return true;
  }
  const cur = raw[idx];
  // camelCase 边界：aB
  if (prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z') return true;
  return false;
}

/**
 * 模糊子序列最优打分（奖励连续命中与词边界，如 `readme` 在 `report_readme.md` 中优先匹配连续片段）
 * 并返回命中字符索引数组，用于 <mark> 高亮。
 */
export function fuzzyMatch(haystack, needle) {
  const raw = String(haystack || '');
  const q = String(needle || '').trim();
  if (!q) return { score: 1, indices: [] };

  const h = raw.toLowerCase();
  const n = q.toLowerCase();
  const m = n.length;
  const l = h.length;
  if (m > l) return null;

  // 快速子序列存在性检查（O(l)）
  let check = 0;
  for (let j = 0; j < l && check < m; j++) {
    if (h[j] === n[check]) check++;
  }
  if (check < m) return null;

  // 常规长度走 O(m*l) 动态规划寻找最优连续/词边界对齐
  if (m * l <= 24000) {
    const NEG = -1e9;
    // dp[i*l + j]：将 n[0..i] 对齐且 n[i] 落在 h[j] 时的最高得分
    const dp = new Float64Array(m * l);
    const prev = new Int32Array(m * l);
    const streak = new Uint16Array(m * l);
    dp.fill(NEG);
    prev.fill(-1);

    for (let j = 0; j < l; j++) {
      if (h[j] !== n[0]) continue;
      let sc = 1;
      if (j === 0) sc += 5;
      if (isWordBoundary(raw, j)) sc += 6;
      if (raw[j] === q[0]) sc += 0.5;
      sc -= j * 0.05;
      dp[j] = sc;
      streak[j] = 1;
    }

    for (let i = 1; i < m; i++) {
      const rowOff = i * l;
      const prevRowOff = (i - 1) * l;
      let bestPrevScore = NEG;
      let bestPrevIdx = -1;

      for (let j = i; j < l; j++) {
        // 维护 j-2 之前的最佳非连续前驱（含轻微距离衰减）
        if (j >= 2) {
          const candIdx = j - 2;
          const candVal = dp[prevRowOff + candIdx];
          if (candVal > NEG / 2) {
            // 用相对坐标比较，稍后减去 gap 惩罚
            const adj = candVal + candIdx * 0.2;
            if (adj > bestPrevScore) {
              bestPrevScore = adj;
              bestPrevIdx = candIdx;
            }
          }
        }

        if (h[j] !== n[i]) continue;

        const boundary = isWordBoundary(raw, j) ? 6 : 0;
        const exactCase = raw[j] === q[i] ? 0.5 : 0;

        // 选项 1：紧接上一个字符（连续命中，强奖励）
        let best = NEG;
        let from = -1;
        let st = 1;
        const contPrev = dp[prevRowOff + (j - 1)];
        if (contPrev > NEG / 2) {
          const prevStreak = streak[prevRowOff + (j - 1)];
          const nextStreak = prevStreak + 1;
          const contigBonus = 8 + Math.min(nextStreak, 12) * 1.5;
          best = contPrev + 1 + contigBonus + exactCase;
          from = j - 1;
          st = nextStreak;
        }

        // 选项 2：跳跃命中
        if (bestPrevIdx >= 0) {
          const rawPrev = dp[prevRowOff + bestPrevIdx];
          const gap = j - bestPrevIdx - 1;
          const gapPenalty = Math.min(5, gap * 0.2);
          const jumpScore = rawPrev + 1 + boundary + exactCase - gapPenalty;
          if (jumpScore > best) {
            best = jumpScore;
            from = bestPrevIdx;
            st = 1;
          }
        }

        if (best > NEG / 2) {
          dp[rowOff + j] = best;
          prev[rowOff + j] = from;
          streak[rowOff + j] = st;
        }
      }
    }

    const lastRow = (m - 1) * l;
    let bestEnd = -1;
    let bestScore = NEG;
    for (let j = m - 1; j < l; j++) {
      if (dp[lastRow + j] > bestScore) {
        bestScore = dp[lastRow + j];
        bestEnd = j;
      }
    }
    if (bestEnd < 0) return null;

    const indices = new Array(m);
    let cur = bestEnd;
    for (let i = m - 1; i >= 0; i--) {
      indices[i] = cur;
      cur = prev[i * l + cur];
    }

    if (h === n) bestScore += 20;
    else if (h.startsWith(n)) bestScore += 6;
    bestScore -= Math.max(0, l - m) * 0.02;
    return { score: bestScore, indices };
  }

  // 超长字符串回退：优先匹配完整连续子串，其次贪心子序列
  const exactPos = h.indexOf(n);
  if (exactPos !== -1) {
    const indices = [];
    for (let i = 0; i < m; i++) indices.push(exactPos + i);
    let score = m * 9 + (isWordBoundary(raw, exactPos) ? 8 : 0) - Math.max(0, l - m) * 0.02;
    if (exactPos === 0) score += 6;
    return { score, indices };
  }

  let score = 0;
  let hi = 0;
  let streakRun = 0;
  const indices = [];
  for (let i = 0; i < m; i++) {
    const found = h.indexOf(n[i], hi);
    if (found === -1) return null;
    indices.push(found);
    streakRun = found === hi ? streakRun + 1 : 0;
    score += 1 + streakRun * 2 + (isWordBoundary(raw, found) ? 4 : 0);
    hi = found + 1;
  }
  score -= Math.max(0, l - m) * 0.02;
  return { score, indices };
}

function appendHighlighted(parent, text, indices) {
  const s = String(text || '');
  if (!indices || !indices.length) {
    parent.textContent = s;
    return;
  }
  const hitSet = new Set(indices);
  let buf = '';
  let inMark = false;
  const flush = () => {
    if (!buf) return;
    if (inMark) {
      const m = document.createElement('mark');
      m.textContent = buf;
      parent.appendChild(m);
    } else {
      parent.appendChild(document.createTextNode(buf));
    }
    buf = '';
  };
  for (let i = 0; i < s.length; i++) {
    const hit = hitSet.has(i);
    if (hit !== inMark) {
      flush();
      inMark = hit;
    }
    buf += s[i];
  }
  flush();
}

export function createQuickOpen({
  overlay,
  input,
  list,
  getWorkspace,
  getTabs = () => [],
  getRecent = () => [],
  getRecentWorkspaces = null,
  getOutline = () => [],
  getLineCount = () => 1,
  getCommands = () => [],
  onOpen,
  onSelectTab = null,
  onSwitchWorkspace = null,
  onInsertTable = null,
  onFormatTable = null,
  onToggleTypewriter = null,
  onJumpLine = null,
  onRunCommand = null,
  onClose = null,
}) {
  let wsFiles = [];
  let items = [];
  let cursor = 0;
  let cacheRoot = null;
  let cacheShowHidden = null;
  let loadingWs = false;
  let indexSeq = 0;
  let inFlightPromise = null;
  let inFlightRoot = null;
  let inFlightShowHidden = null;
  let lastRenderedMode = null;

  const box = overlay.querySelector('.quickopen-box') || overlay.firstElementChild;

  // 模式切换条（若 HTML 未内置则动态插入）
  let modeBar = box ? box.querySelector('.qo-modes') : null;
  if (box && !modeBar) {
    modeBar = document.createElement('div');
    modeBar.className = 'qo-modes';
    box.insertBefore(modeBar, box.firstChild);
  }
  let footerEl = box ? box.querySelector('.qo-footer') : null;
  if (box && !footerEl) {
    footerEl = document.createElement('div');
    footerEl.className = 'qo-footer';
    box.appendChild(footerEl);
  }

  const MODES = [
    { id: 'files', prefix: '', labelKey: 'side.files', fallback: '文件' },
    { id: 'commands', prefix: '>', labelKey: 'cmd.modeCommands', fallback: '> 命令' },
    { id: 'headings', prefix: '@', labelKey: 'cmd.modeHeadings', fallback: '@ 大纲' },
    { id: 'line', prefix: ':', labelKey: 'cmd.modeLine', fallback: ': 行号' },
  ];

  function detectMode(rawVal) {
    const v = String(rawVal || '');
    if (v.startsWith('>')) return { mode: 'commands', query: v.slice(1).trim() };
    if (v.startsWith('@')) return { mode: 'headings', query: v.slice(1).trim() };
    if (v.startsWith(':')) return { mode: 'line', query: v.slice(1).trim() };
    return { mode: 'files', query: v.trim() };
  }

  function renderModeBar(activeMode, force = false) {
    if (!modeBar) return;
    if (!force && lastRenderedMode === activeMode && modeBar.children.length === MODES.length) {
      return;
    }
    lastRenderedMode = activeMode;
    modeBar.textContent = '';
    for (const m of MODES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qo-mode-chip' + (m.id === activeMode ? ' active' : '');
      const label =
        m.id === 'files'
          ? trOr('side.files', '文件')
          : m.id === 'commands'
            ? `> ${trOr('cmd.commandsShort', '命令')}`
            : m.id === 'headings'
              ? `@ ${trOr('cmd.modeHeadings', trOr('side.outline', '大纲'))}`
              : `: ${trOr('cmd.lineShort', '行号')}`;
      btn.textContent = label;
      btn.addEventListener('pointerdown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        const { query } = detectMode(input.value);
        input.value = m.prefix + (m.id === 'line' ? '' : query);
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        refreshList();
      });
      modeBar.appendChild(btn);
    }
    if (footerEl) {
      footerEl.textContent = trOr(
        'cmd.footerHint',
        '文件 · > 命令 · @ 大纲 · : 行号 · ↑↓ 选择 · ↵ 确认'
      );
    }
  }

  const isOpen = () => !overlay.classList.contains('hidden');

  function buildFileItems(query) {
    const ws = getWorkspace();
    const seenPaths = new Set();
    const pool = [];

    // 1. 已打开标签（优先）
    for (const tab of getTabs() || []) {
      if (tab.path) seenPaths.add(tab.path);
      pool.push({
        kind: 'tab',
        tabId: tab.id,
        path: tab.path || '',
        name: tab.name || tr('untitled'),
        dir: tab.path ? shortenPath(tab.path, ws) : '',
        searchKey: tab.path ? `${tab.name} ${shortenPath(tab.path, ws)}` : tab.name || '',
        badge: trOr('cmd.openTab', '已打开'),
        boost: 4,
      });
    }

    // 2. 最近打开文件（即使未打开文件夹也可用）
    for (const p of getRecent() || []) {
      if (!p || seenPaths.has(p)) continue;
      seenPaths.add(p);
      const name = p.split(/[\\/]/).pop() || p;
      const dir = shortenPath(p, ws);
      pool.push({
        kind: 'file',
        path: p,
        name,
        dir,
        searchKey: dir ? `${dir}/${name}` : name,
        badge: trOr('cmd.recent', '最近'),
        boost: 2,
      });
    }

    // 3. 工作区文件
    for (const f of wsFiles) {
      if (!f || !f.path || seenPaths.has(f.path)) continue;
      seenPaths.add(f.path);
      const dir = String(f.relative_path || '').replace(/[^\\/]+$/, '').replace(/[\\/]$/, '');
      pool.push({
        kind: 'file',
        path: f.path,
        name: f.name,
        dir,
        searchKey: f.relative_path || f.name,
        badge: '',
        boost: 0,
      });
    }

    if (!query) {
      return pool.slice(0, 60).map((item) => ({ ...item, nameHits: [] }));
    }

    const scored = [];
    for (const item of pool) {
      const nameMatch = fuzzyMatch(item.name, query);
      const pathMatch = fuzzyMatch(item.searchKey, query);
      if (!nameMatch && !pathMatch) continue;
      const bestScore = Math.max(
        nameMatch ? nameMatch.score + 4 : -Infinity,
        pathMatch ? pathMatch.score : -Infinity
      ) + item.boost;
      scored.push({
        ...item,
        score: bestScore,
        nameHits: nameMatch ? nameMatch.indices : [],
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 60);
  }

  function formatCommandLabel(cmd) {
    const raw = String(cmd.label || '');
    if (!cmd.hint) return raw;
    return raw.replace(/\s*\([^)]+\)\s*$/, '').trim() || raw;
  }

  function collectCommands() {
    const base = Array.isArray(getCommands()) ? getCommands().slice() : [];
    const ids = new Set(base.map((c) => c && c.id).filter(Boolean));
    // 兼容可选独立钩子：若调用方未在 getCommands 中注册这 4 个 Plan B 命令，按需自动补充（避免重复）
    if (onSwitchWorkspace && !ids.has('ws.switch') && !ids.has('file.switchWorkspace')) {
      const recentWs = typeof getRecentWorkspaces === 'function' ? getRecentWorkspaces() || [] : [];
      if (recentWs.length) {
        for (const dir of recentWs) {
          const name = dir.split(/[\\/]/).pop() || dir;
          base.push({
            id: `ws.switch.${dir}`,
            category: trOr('cmd.switchWorkspace', '切换工作区'),
            label: name,
            keywords: `switch workspace folder recent ${dir}`,
            run: () => onSwitchWorkspace(dir),
          });
        }
      } else {
        base.push({
          id: 'ws.switch',
          category: tr('side.files'),
          label: trOr('cmd.switchWorkspace', '切换工作区'),
          keywords: 'switch workspace folder recent',
          run: () => onSwitchWorkspace(null),
        });
      }
    }
    if (onInsertTable && !ids.has('edit.insertTable') && !ids.has('table.insert')) {
      base.push({
        id: 'edit.insertTable',
        category: tr('set.editor'),
        label: trOr('cmd.insertTable', '插入表格'),
        keywords: 'insert table markdown gfm',
        run: () => onInsertTable(),
      });
    }
    if (onFormatTable && !ids.has('edit.formatTable') && !ids.has('table.format')) {
      base.push({
        id: 'edit.formatTable',
        category: tr('set.editor'),
        label: trOr('cmd.formatTable', '格式化表格'),
        keywords: 'format align table markdown',
        run: () => onFormatTable(),
      });
    }
    if (onToggleTypewriter && !ids.has('view.typewriter') && !ids.has('view.typewriterMode')) {
      base.push({
        id: 'view.typewriter',
        category: tr('set.appearance'),
        label: trOr('cmd.typewriterMode', '切换打字机居中模式'),
        keywords: 'typewriter center scroll focus',
        run: () => onToggleTypewriter(),
      });
    }
    return base;
  }

  function buildCommandItems(query) {
    const cmds = collectCommands();
    if (!query) {
      return cmds.map((c) => ({
        kind: 'command',
        command: c,
        name: formatCommandLabel(c),
        dir: c.category || '',
        hint: c.hint || '',
        nameHits: [],
      }));
    }
    const scored = [];
    for (const c of cmds) {
      const displayLabel = formatCommandLabel(c);
      const labelMatch = fuzzyMatch(displayLabel, query);
      const fullMatch = fuzzyMatch(`${c.category || ''} ${displayLabel} ${c.keywords || ''}`, query);
      if (!labelMatch && !fullMatch) continue;
      const score = Math.max(
        labelMatch ? labelMatch.score + 5 : -Infinity,
        fullMatch ? fullMatch.score : -Infinity
      );
      scored.push({
        kind: 'command',
        command: c,
        name: displayLabel,
        dir: c.category || '',
        hint: c.hint || '',
        nameHits: labelMatch ? labelMatch.indices : [],
        score,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  function buildHeadingItems(query) {
    const outline = getOutline() || [];
    if (!outline.length) return [];
    const mapped = [];
    for (const h of outline) {
      const m = query ? fuzzyMatch(h.text, query) : { score: 1, indices: [] };
      if (!m) continue;
      mapped.push({
        kind: 'heading',
        line: h.line,
        level: h.level || 1,
        name: h.text || tr('main.emptyHeading'),
        dir: `L${h.line}`,
        badge: `H${h.level || 1}`,
        nameHits: m.indices,
        score: m.score,
      });
    }
    if (query) mapped.sort((a, b) => b.score - a.score);
    return mapped;
  }

  function buildLineItems(query) {
    const total = Math.max(1, Number(getLineCount()) || 1);
    const num = parseInt(query, 10);
    if (!query || !Number.isFinite(num) || num < 1) {
      return [
        {
          kind: 'line-hint',
          line: Math.min(total, Math.max(1, num || 1)),
          name: trOr('cmd.invalidLine', `输入 1–${total} 之间的行号`, { total }),
          dir: '',
          nameHits: [],
        },
      ];
    }
    const clamped = Math.min(total, Math.max(1, num));
    return [
      {
        kind: 'line',
        line: clamped,
        name: trOr('cmd.gotoLine', `跳转到第 ${clamped} 行（共 ${total} 行）`, {
          n: clamped,
          total,
        }),
        dir: `L${clamped}`,
        nameHits: [],
      },
    ];
  }

  function setCursor(nextIdx) {
    if (!items.length) return;
    const clamped = ((nextIdx % items.length) + items.length) % items.length;
    if (clamped === cursor) return;
    const prev = list.children[cursor];
    if (prev) prev.classList.remove('sel');
    cursor = clamped;
    const active = list.children[cursor];
    if (active) {
      active.classList.add('sel');
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  function refreshList() {
    const { mode, query } = detectMode(input.value);
    renderModeBar(mode);

    if (mode === 'commands') items = buildCommandItems(query);
    else if (mode === 'headings') items = buildHeadingItems(query);
    else if (mode === 'line') items = buildLineItems(query);
    else items = buildFileItems(query);

    cursor = 0;
    paint(mode);
  }

  function paint(mode) {
    list.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'tree-empty';
      if (mode === 'files' && loadingWs) empty.textContent = tr('quick.indexing');
      else if (mode === 'commands') empty.textContent = trOr('cmd.noCommands', '没有匹配的命令');
      else if (mode === 'headings') empty.textContent = trOr('cmd.noHeadings', '当前文档没有标题');
      else empty.textContent = tr('quick.noMatch');
      list.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    items.forEach((entry, i) => {
      const row = document.createElement('div');
      row.className = 'qo-item' + (i === cursor ? ' sel' : '') + ` qo-kind-${entry.kind}`;
      if (entry.kind === 'heading' && entry.level > 1) {
        row.style.paddingLeft = `${14 + Math.min(entry.level - 1, 5) * 12}px`;
      }

      if (entry.badge) {
        const badge = document.createElement('span');
        badge.className = 'qo-badge' + (entry.kind === 'heading' ? ' is-heading' : '');
        badge.textContent = entry.badge;
        row.appendChild(badge);
      }

      const name = document.createElement('span');
      name.className = 'qo-name';
      appendHighlighted(name, entry.name, entry.nameHits);
      row.appendChild(name);

      if (entry.dir) {
        const dir = document.createElement('span');
        dir.className = 'qo-dir';
        dir.textContent = entry.dir;
        row.appendChild(dir);
      }

      if (entry.hint) {
        const kbd = document.createElement('kbd');
        kbd.className = 'qo-kbd';
        kbd.textContent = entry.hint;
        row.appendChild(kbd);
      }

      row.addEventListener('pointerenter', () => setCursor(i));
      row.addEventListener('click', () => choose(i));
      frag.appendChild(row);
    });
    list.appendChild(frag);

    const active = list.children[cursor];
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function choose(i) {
    const entry = items[i];
    if (!entry) return;
    if (entry.kind === 'line-hint') return;
    close(false);
    if (entry.kind === 'tab') {
      if (onSelectTab) onSelectTab(entry.tabId);
      else if (entry.path && onOpen) onOpen(entry.path);
    } else if (entry.kind === 'file') {
      if (onOpen) onOpen(entry.path);
    } else if (entry.kind === 'command') {
      if (onRunCommand) onRunCommand(entry.command);
      else if (entry.command && entry.command.run) entry.command.run();
    } else if (entry.kind === 'heading' || entry.kind === 'line') {
      if (onJumpLine) onJumpLine(entry.line);
    }
  }

  async function ensureWorkspaceIndex() {
    const ws = getWorkspace();
    const showHidden = Boolean(prefs.showHiddenFiles);
    if (!ws) {
      indexSeq++;
      wsFiles = [];
      cacheRoot = null;
      cacheShowHidden = null;
      inFlightPromise = null;
      inFlightRoot = null;
      inFlightShowHidden = null;
      loadingWs = false;
      return [];
    }
    if (cacheRoot === ws && cacheShowHidden === showHidden) return wsFiles;
    if (inFlightPromise && inFlightRoot === ws && inFlightShowHidden === showHidden) {
      return inFlightPromise;
    }

    const seq = ++indexSeq;
    inFlightRoot = ws;
    inFlightShowHidden = showHidden;
    loadingWs = true;

    const p = ipc
      .searchFiles(ws, null, 20000, { showHidden })
      .then((res) => {
        if (seq !== indexSeq || getWorkspace() !== ws) return [];
        wsFiles = Array.isArray(res) ? res : [];
        cacheRoot = ws;
        cacheShowHidden = showHidden;
        return wsFiles;
      })
      .catch(() => {
        if (seq === indexSeq && getWorkspace() === ws) wsFiles = [];
        return [];
      })
      .finally(() => {
        if (seq === indexSeq) {
          loadingWs = false;
          inFlightPromise = null;
          inFlightRoot = null;
          inFlightShowHidden = null;
          if (isOpen()) refreshList();
        }
      });

    inFlightPromise = p;
    return p;
  }

  async function open(initialPrefix = '') {
    overlay.classList.remove('hidden');
    input.placeholder = trOr(
      'cmd.placeholder',
      '搜索文件，或输入 > 命令、@ 大纲、: 行号…'
    );
    input.value = typeof initialPrefix === 'string' ? initialPrefix : '';
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    renderModeBar(detectMode(input.value).mode, true);
    refreshList();
    ensureWorkspaceIndex();
  }

  function close(restoreFocus = true) {
    if (overlay.classList.contains('hidden')) return;
    overlay.classList.add('hidden');
    if (restoreFocus && onClose) onClose();
  }

  input.addEventListener('input', refreshList);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      // O(1) 切换 .sel，不重建 60 行 DOM
      setCursor(cursor + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor(cursor - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(cursor);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    }
  });
  overlay.addEventListener('pointerdown', (e) => {
    if (e.target === overlay) close(true);
  });
  document.addEventListener('languagechange', () => {
    lastRenderedMode = null;
    if (isOpen()) {
      renderModeBar(detectMode(input.value).mode, true);
      refreshList();
    }
  });

  return {
    open,
    close,
    isOpen,
    ensureWorkspaceIndex,
    getWorkspaceFiles: () => ensureWorkspaceIndex(),
    invalidate: () => {
      indexSeq++;
      cacheRoot = null;
      cacheShowHidden = null;
      wsFiles = [];
      inFlightPromise = null;
      inFlightRoot = null;
      inFlightShowHidden = null;
      loadingWs = false;
    },
  };
}
