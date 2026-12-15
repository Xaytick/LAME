// 编辑历史面板：列出当前文档在**应用私有 git 仓库**里的版本，
// 选中版本与当前文档做 diff，支持恢复 / 另存 / 清空。
// 关闭历史开关时：数据仍可见、可另存，但恢复禁用（恢复会写入新版本）。
import * as ipc from './ipc.js';
import { toast } from './ui.js';
import { buildDiffView } from './diff-view.js';
import { t as tr } from './i18n.js';

function svgIcon(id, cls = 'ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

export function createHistoryPanel({ editor, getDocKey, getDoc, isEnabled }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('history-dialog');
  const listEl = $('history-list');
  const diffEl = $('history-diff');
  const scopeEl = $('history-scope');
  const metaEl = $('history-meta');
  const btnRestore = $('history-restore');
  const btnSaveAs = $('history-saveas');
  const btnClear = $('history-clear');
  const btnClearAll = $('history-clear-all');
  const hintEl = $('history-hint');

  let versions = [];
  let rowEls = [];
  let selectedIndex = -1;
  let selected = null;
  let selectedDoc = null;
  let currentDiffView = null;
  let loadSeq = 0;
  let selectSeq = 0;
  let lastError = '';

  const trOr = (key, fallback, vars) => {
    const out = tr(key, vars);
    return out && out !== key ? out : fallback;
  };

  if (listEl) listEl.setAttribute('role', 'listbox');

  function invalidate() {
    if (!dialog.classList.contains('hidden')) load();
  }
  function notifyError(msg) {
    lastError = msg || '';
    if (!dialog.classList.contains('hidden') && msg) metaEl.textContent = tr('hist.writeFailed') + msg;
  }

  function relativeTime(ts) {
    const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (s < 60) return tr('hist.justNow');
    if (s < 3600) return tr('hist.minAgo', { n: Math.floor(s / 60) });
    if (s < 86400) return tr('hist.hourAgo', { n: Math.floor(s / 3600) });
    return tr('hist.dayAgo', { n: Math.floor(s / 86400) });
  }

  function updateEnabledUI() {
    const on = isEnabled();
    const hasDoc = selected != null && selectedDoc != null;
    const hasChanges = currentDiffView && currentDiffView.changeCount > 0;
    const accepted = hasChanges ? currentDiffView.acceptedCount() : 0;
    const noneAccepted = hasChanges && accepted === 0;

    btnRestore.disabled = !on || !hasDoc || noneAccepted;
    if (hasChanges && accepted < currentDiffView.changeCount) {
      btnRestore.textContent = trOr('hist.restoreSelected', `恢复选中的 ${accepted} 处`, {
        a: accepted,
        t: currentDiffView.changeCount,
      });
    } else {
      btnRestore.textContent = tr('hist.restore');
    }
    if (btnSaveAs) btnSaveAs.disabled = !hasDoc;
    if (btnClear) btnClear.disabled = !getDocKey() || !versions.length;
    hintEl.textContent = on ? tr('hist.hint') : tr('hist.disabledHint');
    hintEl.classList.toggle('history-hint-off', !on);
  }

  async function load() {
    const seq = ++loadSeq;
    selectSeq++;
    const key = getDocKey();
    listEl.textContent = '';
    diffEl.textContent = '';
    versions = [];
    rowEls = [];
    selectedIndex = -1;
    selected = null;
    selectedDoc = null;
    currentDiffView = null;
    updateEnabledUI();
    if (!key) {
      metaEl.textContent = tr('hist.noFile');
      return;
    }
    scopeEl.textContent = key;
    metaEl.textContent = tr('hist.loading');
    try {
      const p = await ipc.historyStoragePath();
      if (seq !== loadSeq) return;
      scopeEl.title = tr('hist.storagePath') + ': ' + p;
    } catch (_) {}
    let loaded = [];
    try {
      loaded = await ipc.historyList(key);
    } catch (e) {
      if (seq !== loadSeq) return;
      metaEl.textContent = ipc.describeError(e);
      updateEnabledUI();
      return;
    }
    if (seq !== loadSeq) return;
    versions = Array.isArray(loaded) ? loaded : [];
    if (!versions.length) {
      metaEl.textContent = lastError ? tr('hist.writeFailed') + lastError : tr('hist.empty');
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = tr('hist.emptyHint');
      listEl.appendChild(empty);
      updateEnabledUI();
      return;
    }
    metaEl.textContent = tr('hist.count').replace('{n}', versions.length);
    versions.forEach((v, idx) => {
      const row = document.createElement('div');
      row.className = 'history-item';
      row.tabIndex = 0;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      const icon = svgIcon('i-file', 'ico hi-ico');
      const label = document.createElement('span');
      label.className = 'hi-label';
      label.textContent = v.label || tr('hist.editLabel');
      const time = document.createElement('span');
      time.className = 'hi-time';
      time.textContent = relativeTime(v.time);
      const id = document.createElement('span');
      id.className = 'hi-id';
      id.textContent = v.id;
      const arrow = svgIcon('i-chevron-right', 'ico hi-arrow');
      row.append(icon, label, time, id, arrow);
      row.addEventListener('click', () => selectVersion(v, row, idx));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectVersion(v, row, idx);
        }
      });
      listEl.appendChild(row);
      rowEls.push(row);
    });
    updateEnabledUI();
    selectVersion(versions[0], rowEls[0], 0);
  }

  async function selectVersion(v, row, idx = -1) {
    const resolvedIdx = idx >= 0 ? idx : versions.indexOf(v);
    selectedIndex = resolvedIdx;
    rowEls.forEach((el, i) => {
      const isCur = el === row || (resolvedIdx >= 0 && i === resolvedIdx);
      el.classList.toggle('active', isCur);
      el.setAttribute('aria-selected', String(isCur));
    });
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
    const seq = ++selectSeq;
    selected = v;
    selectedDoc = null;
    currentDiffView = null;
    updateEnabledUI();
    metaEl.textContent = tr('hist.loadingDoc');
    try {
      const doc = await ipc.historyDoc(v.full_id);
      if (seq !== selectSeq) return;
      selectedDoc = doc;
      // 正确方向：当前文档 (old, 红色 −) → 目标历史版本 (new, 绿色 +)，支持按块勾选选择性恢复且禁止改写历史内容
      const view = buildDiffView(getDoc(), selectedDoc, { editable: false });
      currentDiffView = view;
      view.onSelectionChange(updateEnabledUI);
      diffEl.textContent = '';
      diffEl.appendChild(view.node);
      metaEl.textContent = `${v.label} · ${v.id} · ${new Date(v.time * 1000).toLocaleString()}`;
    } catch (e) {
      if (seq !== selectSeq) return;
      metaEl.textContent = ipc.describeError(e);
    }
    updateEnabledUI();
  }

  function stepSelection(delta) {
    if (!versions.length || !rowEls.length) return;
    const base = selectedIndex < 0 ? 0 : selectedIndex;
    const nextIdx = Math.max(0, Math.min(versions.length - 1, base + delta));
    if (nextIdx === selectedIndex && selected) return;
    const targetRow = rowEls[nextIdx];
    selectVersion(versions[nextIdx], targetRow, nextIdx);
    if (targetRow && typeof targetRow.focus === 'function') {
      targetRow.focus({ preventScroll: true });
    }
  }

  async function restore() {
    if (!isEnabled() || !selected || selectedDoc == null) return;
    if (currentDiffView && currentDiffView.changeCount > 0 && currentDiffView.acceptedCount() === 0) return;
    const ok = await ipc.confirmDialog(
      tr('hist.restoreConfirm').replace('{label}', selected.label),
      { title: tr('hist.restoreTitle') }
    );
    if (!ok) return;
    const nextDoc =
      currentDiffView && currentDiffView.changeCount > 0
        ? currentDiffView.compose('accepted')
        : selectedDoc;
    // 恢复前先把「当前状态」存成版本，双向可回溯
    try {
      await ipc.historyRecord(getDocKey(), getDoc(), tr('hist.restorePoint'), { source: 'restore-before' });
    } catch (_) {}
    editor.cm.operation(() => editor.cm.replaceRange(nextDoc, { line: 0, ch: 0 }, {
      line: editor.cm.lineCount() - 1,
      ch: editor.cm.getLine(editor.cm.lineCount() - 1).length,
    }));
    editor.cm.focus();
    editor.cm.refresh();
    toast(tr('hist.restored'));
    close();
  }

  async function saveAs() {
    if (!selected || selectedDoc == null) return;
    const name = await ipc.pickSavePath((getDocKey() || 'document').split('/').pop(), [
      { name: 'Markdown', extensions: ['md', 'markdown'] },
    ]);
    if (!name) return;
    try {
      await ipc.writeFile(name, selectedDoc);
      toast(tr('hist.saved'));
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function clear() {
    if (!getDocKey()) return;
    const ok = await ipc.confirmDialog(tr('hist.clearConfirm'), { title: tr('hist.clearTitle') });
    if (!ok) return;
    try {
      await ipc.historyClear(getDocKey());
      toast(tr('hist.cleared'));
      load();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function clearAll() {
    const ok = await ipc.confirmDialog(tr('hist.clearAllConfirm'), { title: tr('hist.clearAllTitle') });
    if (!ok) return;
    try {
      const n = await ipc.historyClearAll();
      toast(tr('hist.clearedAll').replace('{n}', n));
      load();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  function open() {
    dialog.classList.remove('hidden');
    lastError = '';
    load();
  }
  function close() { dialog.classList.add('hidden'); }
  function isOpen() { return !dialog.classList.contains('hidden'); }

  const closeBtn = $('history-close');
  if (closeBtn) {
    if (!closeBtn.querySelector('svg')) {
      closeBtn.textContent = '';
      closeBtn.appendChild(svgIcon('i-close'));
    }
    closeBtn.addEventListener('click', close);
  }
  dialog.addEventListener('pointerdown', (e) => { if (e.target === dialog) close(); });
  btnRestore.addEventListener('click', restore);
  btnSaveAs.addEventListener('click', saveAs);
  btnClear.addEventListener('click', clear);
  if (btnClearAll) btnClearAll.addEventListener('click', clearAll);
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    const target = e.target;
    const isEditable = target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (isEditable) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      stepSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      stepSelection(-1);
    } else if (e.key === 'Enter' && selectedIndex >= 0 && versions[selectedIndex] && target === rowEls[selectedIndex]) {
      e.preventDefault();
      selectVersion(versions[selectedIndex], rowEls[selectedIndex], selectedIndex);
    }
  });
  document.addEventListener('languagechange', () => {
    if (isOpen()) load();
  });

  return { open, close, isOpen, invalidate, notifyError };
}
