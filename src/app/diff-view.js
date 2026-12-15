import { t as tr, locale as uiLocale } from './i18n.js';
// 可交互 diff 视图：把「原文 / 建议」按行聚成改动块，支持逐块接受与上下文点击展开。
// 从原 AI 编辑弹窗抽出，供 Agent 编辑模板流程复用。

function trExpandContext(n) {
  const out = typeof tr === 'function' ? tr('diff.expandContext', { n }) : '';
  if (out && out !== 'diff.expandContext') return out;
  const isEn = typeof uiLocale === 'function' && uiLocale() === 'en';
  return isEn ? `Click to expand ${n} hidden context lines` : `点击展开隐藏的 ${n} 行上下文`;
}

function makeExpandIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico dl-expand-ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-chevron-down');
  svg.appendChild(use);
  return svg;
}

/* ------------------------------------------------------------------ diff */
/** 行级 LCS。规模过大时返回 null，调用方退化成纯文本对照。 */
function diffLines(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ type: 'add', text }));
  if (m === 0) return a.map((text) => ({ type: 'del', text }));
  if (n * m > 600000) return null;

  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      rows.push({ type: 'del', text: a[i] });
      i++;
    } else {
      rows.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) rows.push({ type: 'del', text: a[i++] });
  while (j < m) rows.push({ type: 'add', text: b[j++] });
  return rows;
}

/** 把连续的增删行聚成一个「改动块」——块是逐块接受的最小单位。 */
function buildHunks(rows) {
  const hunks = [];
  let cur = null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type === 'same') {
      cur = null;
      continue;
    }
    if (!cur) {
      cur = { start: i, end: i, accepted: true };
      hunks.push(cur);
    } else {
      cur.end = i;
    }
  }
  return hunks;
}

/** 成对改写的行：截掉公共前后缀，只高亮真正变化的中段。 */
function splitCommon(oldText, newText) {
  const a = Array.from(oldText);
  const b = Array.from(newText);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return {
    oldPre: a.slice(0, p).join(''),
    oldMid: a.slice(p, a.length - s).join(''),
    oldPost: a.slice(a.length - s).join(''),
    newPre: b.slice(0, p).join(''),
    newMid: b.slice(p, b.length - s).join(''),
    newPost: b.slice(b.length - s).join(''),
  };
}

function lineNode(text, kind, segments, onEdit, { editable = true } = {}) {
  const row = document.createElement('div');
  row.className = 'dl ' + (kind === 'del' ? 'del' : kind === 'add' ? 'add' : '');
  const sign = document.createElement('span');
  sign.className = 'dl-sign';
  sign.textContent = kind === 'del' ? '−' : kind === 'add' ? '+' : ' ';
  const body = document.createElement('span');
  body.className = 'dl-text';
  // 建议的新增行在可编辑模式下可就地微调；只读或历史对照模式下禁止编辑
  if (kind === 'add' && editable) {
    body.contentEditable = 'true';
    body.spellcheck = false;
    body.title = tr('diff.editable');
    if (onEdit) {
      let currentText = text;
      const commit = () => {
        const next = body.innerText.replace(/\n/g, '');
        currentText = next;
        onEdit(next);
      };
      body.addEventListener('blur', commit);
      body.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); body.blur(); }
        if (e.key === 'Escape') { body.textContent = currentText; body.blur(); }
      });
    }
  }
  if (segments) {
    body.appendChild(document.createTextNode(segments.pre));
    if (segments.mid) {
      const mark = document.createElement('mark');
      mark.className = kind === 'del' ? 'del-hl' : 'add-hl';
      mark.textContent = segments.mid;
      body.appendChild(mark);
    }
    body.appendChild(document.createTextNode(segments.post));
  } else {
    body.textContent = text || ' ';
  }
  row.appendChild(sign);
  row.appendChild(body);
  return row;
}

/**
 * 构建差异视图。
 * options:
 *   - readOnly: true 时隐藏勾选框与全选按钮，作为纯对比视图（同时禁用行内编辑）
 *   - editable: 是否允许在 '+' 行上 contentEditable 就地编辑（默认 !readOnly）
 * compose() 按「各块是否勾选」重组最终文本：接受某块就取新增行、丢弃删除行；
 * 跳过某块则保留原行——所以「只应用其中几处」在文本层面是逐块拼接出来的。
 */
export function buildDiffView(oldText, newText, options = {}) {
  const readOnly = Boolean(options && options.readOnly);
  const editable = options && options.editable !== undefined ? Boolean(options.editable) : !readOnly;
  const a = String(oldText).split('\n');
  const b = String(newText).split('\n');
  const rows = diffLines(a, b);

  const plainFallback = (message, displayText, composedText = newText) => {
    const node = document.createElement('div');
    if (message) {
      const bar = document.createElement('div');
      bar.className = 'ai-diff-bar';
      bar.textContent = message;
      node.appendChild(bar);
    }
    const plain = document.createElement('div');
    plain.className = 'ai-plain';
    plain.textContent = displayText;
    node.appendChild(plain);
    return {
      node,
      changeCount: 0,
      acceptedCount: () => 0,
      allAccepted: () => true,
      setAll: () => {},
      onSelectionChange: () => {},
      compose: () => String(composedText),
    };
  };

  // 改动规模过大（O(n·m) 表会太占内存）时退化为纯文本对照
  if (!rows) return plainFallback(tr('diff.tooLarge'), String(newText), String(newText));

  const hunks = buildHunks(rows);
  if (!hunks.length) return plainFallback(null, tr('diff.noChanges'), String(newText));

  const addLines = rows.filter((r) => r.type === 'add').length;
  const delLines = rows.filter((r) => r.type === 'del').length;

  const hunkAt = new Map(hunks.map((h, i) => [h.start, { hunk: h, index: i }]));
  const node = document.createElement('div');
  if (readOnly) node.className = 'diff-readonly';

  const bar = document.createElement('div');
  bar.className = 'ai-diff-bar';
  const barText = document.createElement('span');
  barText.className = 'ai-diff-count';
  bar.appendChild(barText);
  let barBtn = null;
  if (!readOnly) {
    barBtn = document.createElement('button');
    barBtn.className = 'mini-btn';
    bar.appendChild(barBtn);
  }
  node.appendChild(bar);

  const itemNodes = []; // [{ hunk, head, check, rowNodes }]

  function paint() {
    if (readOnly) {
      const roText = tr('diff.readOnlySummary', { t: hunks.length, add: addLines, del: delLines });
      barText.textContent =
        roText && roText !== 'diff.readOnlySummary'
          ? roText
          : `${hunks.length} changes (+${addLines} / −${delLines})`;
      return;
    }
    const accepted = hunks.filter((h) => h.accepted).length;
    barText.textContent = tr('diff.summary', { t: hunks.length, a: accepted });
    if (barBtn) barBtn.textContent = accepted === hunks.length ? tr('diff.skipAll') : tr('diff.acceptAll');
    for (const item of itemNodes) {
      if (item.check) item.check.checked = item.hunk.accepted;
      item.head.classList.toggle('off', !item.hunk.accepted);
      item.rowNodes.forEach((n) => n.classList.toggle('off', !item.hunk.accepted));
    }
  }

  // 上下文：每块前后各留 2 行，其余折叠
  const CONTEXT = 2;
  const visible = new Set();
  for (const h of hunks) {
    for (let k = h.start - CONTEXT; k <= h.end + CONTEXT; k++) {
      if (k >= 0 && k < rows.length) visible.add(k);
    }
  }

  function makeGapRow(startIdx, endIdx) {
    const count = endIdx - startIdx;
    const label = trExpandContext(count);
    const gap = document.createElement('button');
    gap.type = 'button';
    gap.className = 'dl-head dl-expand';
    gap.title = label;
    gap.setAttribute('aria-label', label);
    const text = document.createElement('span');
    text.className = 'dl-expand-label';
    text.textContent = label;
    gap.append(makeExpandIcon(), text);
    gap.addEventListener('click', () => {
      const frag = document.createDocumentFragment();
      for (let k = startIdx; k < endIdx; k++) {
        const lineEl = lineNode(rows[k].text, '', null, null);
        lineEl.classList.add('dl-context-expanded');
        frag.appendChild(lineEl);
      }
      gap.replaceWith(frag);
    });
    return gap;
  }

  let skippedStart = -1;
  for (let idx = 0; idx < rows.length; idx++) {
    if (!visible.has(idx)) {
      if (skippedStart < 0) skippedStart = idx;
      continue;
    }
    if (skippedStart >= 0) {
      node.appendChild(makeGapRow(skippedStart, idx));
      skippedStart = -1;
    }

    const at = hunkAt.get(idx);
    let current = null;
    if (at) {
      const head = document.createElement('div');
      head.className = 'dh';
      let check = null;
      if (!readOnly) {
        const label = document.createElement('label');
        label.className = 'dh-check';
        check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = at.hunk.accepted;
        check.addEventListener('change', () => {
          at.hunk.accepted = check.checked;
          paint();
          if (typeof onChange === 'function') onChange();
        });
        label.appendChild(check);
        label.appendChild(document.createTextNode(tr('diff.accept')));
        head.appendChild(label);
      }
      const tag = document.createElement('span');
      tag.className = 'dh-tag';
      tag.textContent = tr('diff.changeNo', { n: at.index + 1 });
      head.appendChild(tag);
      node.appendChild(head);
      current = { hunk: at.hunk, head, check, rowNodes: [] };
      itemNodes.push(current);
    }

    const row = rows[idx];

    // 同一块内相邻的 删除+新增 → 字符级高亮
    if (row.type === 'del' && rows[idx + 1] && rows[idx + 1].type === 'add' && current && idx + 1 <= current.hunk.end) {
      const seg = splitCommon(row.text, rows[idx + 1].text);
      const n1 = lineNode(row.text, 'del', { pre: seg.oldPre, mid: seg.oldMid, post: seg.oldPost }, null, { editable });
      const addIdx = idx + 1;
      const n2 = lineNode(
        rows[addIdx].text,
        'add',
        { pre: seg.newPre, mid: seg.newMid, post: seg.newPost },
        editable ? (next) => { rows[addIdx].text = next; } : null,
        { editable }
      );
      node.appendChild(n1);
      node.appendChild(n2);
      current.rowNodes.push(n1, n2);
      idx++;
      continue;
    }

    const kind = row.type === 'same' ? '' : row.type;
    const thisIdx = idx;
    const n = lineNode(
      row.text,
      kind,
      kind ? { pre: '', mid: row.text, post: '' } : null,
      kind === 'add' && editable ? (next) => { rows[thisIdx].text = next; } : null,
      { editable }
    );
    node.appendChild(n);
    if (current) current.rowNodes.push(n);
  }

  if (skippedStart >= 0) {
    node.appendChild(makeGapRow(skippedStart, rows.length));
  }

  paint();

  // 勾选状态变化时通知外部（用于同步底部按钮文案）
  let onChange = null;
  if (barBtn) {
    barBtn.addEventListener('click', () => {
      const all = hunks.every((h) => h.accepted);
      hunks.forEach((h) => (h.accepted = !all));
      paint();
      if (onChange) onChange();
    });
  }

  return {
    node,
    changeCount: hunks.length,
    acceptedCount: () => hunks.filter((h) => h.accepted).length,
    allAccepted: () => hunks.every((h) => h.accepted),
    setAll(accepted) {
      hunks.forEach((h) => (h.accepted = accepted));
      paint();
      if (onChange) onChange();
    },
    onSelectionChange(fn) {
      onChange = fn;
    },
    /** 按当前勾选重组文本；mode='all' 表示忽略勾选、全部接受。 */
    compose(mode = 'accepted') {
      const byStart = new Map(hunks.map((h) => [h.start, h]));
      const out = [];
      for (let i = 0; i < rows.length; i++) {
        const h = byStart.get(i);
        if (!h) {
          if (rows[i].type === 'same') out.push(rows[i].text);
          continue;
        }
        const take = mode === 'all' ? true : h.accepted;
        for (let k = h.start; k <= h.end; k++) {
          const r = rows[k];
          if (take ? r.type === 'add' : r.type === 'del') out.push(r.text);
        }
        i = h.end;
      }
      return out.join('\n');
    },
  };
}

