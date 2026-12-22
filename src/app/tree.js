// 侧边栏文件树：懒加载目录、展开状态安全持久化（Pitfall #1）、
// 拖拽移动、复制副本、隐藏文件开关、递归工作区筛选、防覆盖校验与键盘导航。
import { normalizePath as normSlash, dirname as dirnameOf, joinPath, isSameOrChildPath,
  samePath, relativeToWorkspace, formatDisplayPath, rebasePathPrefix } from './paths.js';
import { t as tr } from './i18n.js';
import * as ipc from './ipc.js';
import { prefs, savePrefs } from './store.js';
import { showContextMenu, promptDialog, toast } from './ui.js';

const MD_EXT = /\.(md|markdown|mdown|mkd)$/i;
const TEXT_EXT = /\.(txt|json|ya?ml|toml|ini|js|ts|jsx|tsx|css|html?|py|rs|go|java|c|cpp|h|sh|sql|xml|log)$/i;

function trOr(key, fallback, vars) {
  const out = tr(key, vars);
  return out && out !== key ? out : fallback;
}

function iconFor(entry) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  // 保持静谧单色图标层级：不给每个 .md 涂亮蓝，只在激活行突出焦点
  const cls = ['ficon'];
  if (entry.is_dir) cls.push('is-dir');
  else if (MD_EXT.test(entry.name)) cls.push('is-md');
  else if (!TEXT_EXT.test(entry.name)) cls.push('is-muted');
  svg.setAttribute('class', cls.join(' '));
  svg.innerHTML = `<use href="#${entry.is_dir ? 'i-folder' : 'i-file'}" />`;
  return svg;
}

const isWithinRoot = isSameOrChildPath;

function isValidEntryName(raw) {
  const name = String(raw || '').trim();
  if (!name || name === '.' || name === '..') return false;
  if (/[\\/\0]/.test(name)) return false;
  return true;
}

async function pathExists(target) {
  const [meta, isDir] = await Promise.all([ipc.fileMeta(target), ipc.isDirectory(target)]);
  return Boolean(meta) || Boolean(isDir);
}

export async function confirmTrash(entry, os, files = ipc) {
  const title = tr(os === 'macos' ? 'tree.trashMac' : 'tree.trashBin');
  const options = { title, kind: 'warning' };
  if (!await files.confirmDialog(tr('tree.trashConfirm', { action: title, n: entry.name }), options)) return false;
  try {
    await files.trashPath(entry.path);
    return 'trash';
  } catch (error) {
    const message = tr('tree.trashFallbackConfirm', { n: entry.name, reason: ipc.describeError(error) });
    if (!await files.confirmDialog(message, { title: tr('tree.trashPermanent'), kind: 'warning' })) return false;
    await files.removePath(entry.path);
    return 'permanent';
  }
}

function splitNameExt(name, isDir) {
  if (isDir) return { stem: name, ext: '' };
  const idx = name.lastIndexOf('.');
  if (idx <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, idx), ext: name.slice(idx) };
}

export function createTree({
  el,
  session,
  openFile,
  getActivePath,
  onWorkspaceChanged,
  relocate,
  onOpenFolder = null,
  filterInput = null,
  buttons = {},
  getShowHidden = null,
  setShowHidden: onSetShowHidden = null,
  getWorkspaceFiles = null,
  pathActions, getKnowledgeCoverage,
}) {
  let root = null;
  // 记录上次持久化的工作区：仅在真正切换到「另一个」目录时才清空展开态（修复启动清库 Bug B6 & Pitfall #1）
  let lastRoot = session.workspace || null;
  let rootLoaded = false;
  const expanded = new Set(Array.isArray(session.expanded) ? session.expanded : []);
  let activePath = null;
  let focusedPath = null;
  let filterText = '';

  const entryByPath = new Map();
  const containerLoadSeq = new WeakMap();
  let refreshSeq = 0;
  let dragEntry = null;

  // 递归筛选缓存（优先复用外部索引，否则懒加载 ipc.searchFiles）
  let filterIndexRoot = null;
  let filterIndexShowHidden = null;
  let filterIndexFiles = null;
  let filterIndexPromise = null;
  let filterSeq = 0;

  el.tabIndex = 0;
  el.setAttribute('role', 'tree');

  function isShowHidden() {
    if (typeof getShowHidden === 'function') return !!getShowHidden();
    return !!prefs.showHiddenFiles;
  }

  function syncHiddenButton() {
    const btn = buttons.hidden || document.getElementById('btn-tree-hidden');
    if (!btn) return;
    const on = isShowHidden();
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
    const tip = on
      ? trOr('tree.hideHidden', '隐藏点文件（.xxx）')
      : trOr('tree.showHidden', '显示隐藏文件（.xxx）');
    btn.title = tip;
  }

  function toggleShowHidden(force) {
    const next = typeof force === 'boolean' ? force : !isShowHidden();
    if (typeof onSetShowHidden === 'function') {
      onSetShowHidden(next);
    } else {
      prefs.showHiddenFiles = next;
      savePrefs();
    }
    syncHiddenButton();
    invalidateFilterIndex();
    refresh();
  }

  function invalidateFilterIndex() {
    filterIndexRoot = null;
    filterIndexShowHidden = null;
    filterIndexFiles = null;
    filterIndexPromise = null;
  }

  function persist() {
    session.expanded = Array.from(expanded);
    if (session.save) session.save();
  }

  function migrateExpandedPrefix(fromPath, toPath) {
    let changed = false;
    for (const p of Array.from(expanded)) {
      const migrated = rebasePathPrefix(p, fromPath, toPath);
      if (migrated) {
        expanded.delete(p);
        expanded.add(migrated);
        changed = true;
      }
    }
    if (changed) persist();
  }

  function pruneExpandedPrefix(removedPath) {
    let changed = false;
    for (const p of Array.from(expanded)) {
      if (isSameOrChildPath(p, removedPath)) {
        expanded.delete(p);
        changed = true;
      }
    }
    if (changed) persist();
  }

  /** 展开状态恢复时推算缩进层级。 */
  const depthOf = (p) => {
    if (!root) return 0;
    const rel = relativeToWorkspace(p, root);
    return rel.split('/').filter(Boolean).length;
  };

  function targetDirForCreate() {
    const pick = focusedPath || activePath;
    if (pick && root && isWithinRoot(pick, root)) {
      const entry = entryByPath.get(pick);
      if (entry) return entry.is_dir ? entry.path : dirnameOf(entry.path);
      if (normSlash(pick) !== normSlash(root)) return dirnameOf(pick);
    }
    return root;
  }

  async function createFileIn(dirPath) {
    const dir = dirPath || root;
    if (!dir) {
      if (onOpenFolder) onOpenFolder();
      return;
    }
    const raw = await promptDialog({
      title: tr('tree.newFile'),
      value: tr('tree.untitledMd'),
      placeholder: tr('tree.untitledMd'),
    });
    if (!raw) return;
    const name = raw.trim();
    if (!isValidEntryName(name)) {
      toast(trOr('tree.invalidName', '名称不能包含路径分隔符（/ \\）或 ".."'), { error: true });
      return;
    }
    const target = joinPath(dir, name);
    if (await pathExists(target)) {
      toast(trOr('tree.exists', '「{n}」已存在，未覆盖', { n: name }), { error: true });
      return;
    }
    try {
      if (typeof ipc.createFileExclusive === 'function') {
        await ipc.createFileExclusive(target, '');
      } else {
        await ipc.writeFile(target, '');
      }
      if (normSlash(dir) !== normSlash(root)) expanded.add(dir);
      persist();
      invalidateFilterIndex();
      await refresh();
      openFile(target);
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function createFolderIn(dirPath) {
    const dir = dirPath || root;
    if (!dir) {
      if (onOpenFolder) onOpenFolder();
      return;
    }
    const raw = await promptDialog({
      title: tr('tree.newFolder'),
      value: tr('tree.newFolder'),
      placeholder: tr('tree.newFolder'),
    });
    if (!raw) return;
    const name = raw.trim();
    if (!isValidEntryName(name)) {
      toast(trOr('tree.invalidName', '名称不能包含路径分隔符（/ \\）或 ".."'), { error: true });
      return;
    }
    const target = joinPath(dir, name);
    if (await pathExists(target)) {
      toast(trOr('tree.exists', '「{n}」已存在，未覆盖', { n: name }), { error: true });
      return;
    }
    try {
      await ipc.ensureDir(target);
      if (normSlash(dir) !== normSlash(root)) expanded.add(dir);
      expanded.add(target);
      persist();
      invalidateFilterIndex();
      await refresh();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function renameEntry(entry) {
    if (!entry) return;
    const raw = await promptDialog({ title: tr('rename'), value: entry.name });
    if (!raw) return;
    const name = raw.trim();
    if (!name || name === entry.name) return;
    if (!isValidEntryName(name)) {
      toast(trOr('tree.invalidName', '名称不能包含路径分隔符（/ \\）或 ".."'), { error: true });
      return;
    }
    const target = joinPath(dirnameOf(entry.path), name);
    const sameCaseInsensitive = normSlash(target).toLowerCase() === normSlash(entry.path).toLowerCase();
    if (!sameCaseInsensitive && (await pathExists(target))) {
      toast(trOr('tree.exists', '「{n}」已存在，未覆盖', { n: name }), { error: true });
      return;
    }
    try {
      await relocate(entry, target, 'rename');
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function duplicateEntry(entry) {
    if (!entry) return;
    const dir = dirnameOf(entry.path);
    const { stem, ext } = splitNameExt(entry.name, entry.is_dir);
    let copyName = `${stem}-copy${ext}`;
    let target = joinPath(dir, copyName);
    let n = 2;
    while (await pathExists(target) && n < 1000) {
      copyName = `${stem}-copy-${n}${ext}`;
      target = joinPath(dir, copyName);
      n++;
    }
    try {
      await ipc.copyPath(entry.path, target);
      invalidateFilterIndex();
      await refresh();
      if (onWorkspaceChanged) onWorkspaceChanged({ copied: [entry.path, target] });
      toast(trOr('tree.duplicated', '已创建副本：{n}', { n: copyName }));
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function moveEntryToDir(entry, destDir) {
    if (!entry || !destDir) return;
    const srcDir = dirnameOf(entry.path);
    if (normSlash(srcDir) === normSlash(destDir)) return;
    if (entry.is_dir && isSameOrChildPath(destDir, entry.path)) return;
    const target = joinPath(destDir, entry.name);
    if (await pathExists(target)) {
      toast(trOr('tree.exists', '「{n}」已存在，未覆盖', { n: entry.name }), { error: true });
      return;
    }
    try {
      await relocate(entry, target, 'move');
      toast(trOr('tree.moved', '已移动「{n}」', { n: entry.name }));
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function deleteEntry(entry) {
    if (!entry) return;
    try {
      const result = await confirmTrash(entry, document.documentElement.dataset.os);
      if (!result) return;
      if (result === 'trash') toast(tr('tree.trashedToast', { n: entry.name }));
      pruneExpandedPrefix(entry.path);
      invalidateFilterIndex();
      if (onWorkspaceChanged) await onWorkspaceChanged({ removed: entry.path });
      await refresh();
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  function clearDropTargets() {
    el.classList.remove('tree-root-drop-target');
    el.querySelectorAll('.tree-row.tree-drop-target').forEach((r) => r.classList.remove('tree-drop-target'));
  }

  function setFocusedRow(row) {
    el.querySelectorAll('.tree-row.kb-focus').forEach((r) => r.classList.remove('kb-focus'));
    if (!row) {
      focusedPath = null;
      return;
    }
    row.classList.add('kb-focus');
    focusedPath = row.dataset.path || null;
    row.scrollIntoView({ block: 'nearest' });
  }

  function canDropOnto(entry, destDir) {
    if (!entry || !destDir) return false;
    if (normSlash(dirnameOf(entry.path)) === normSlash(destDir)) return false;
    if (entry.is_dir && isSameOrChildPath(destDir, entry.path)) return false;
    return true;
  }

  function rowFor(entry, depth, { autoExpand = false } = {}) {
    entryByPath.set(entry.path, entry);
    const node = document.createElement('div');
    node.className = 'tree-node';
    node.dataset.path = entry.path;

    const row = document.createElement('div');
    row.className = 'tree-row';
    row.setAttribute('role', 'treeitem');
    row.dataset.path = entry.path;
    row.dataset.name = (entry.name || '').toLowerCase();
    row.dataset.dir = entry.is_dir ? '1' : '0';
    row.dataset.depth = String(depth);
    row.style.paddingLeft = `${6 + depth * 2}px`;
    row.draggable = true;

    if (entry.is_dir) {
      const twisty = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      twisty.setAttribute('viewBox', '0 0 24 24');
      twisty.setAttribute('class', 'twisty' + (expanded.has(entry.path) ? ' open' : ''));
      twisty.innerHTML = '<use href="#i-chevron-right" />';
      row.appendChild(twisty);
      row.setAttribute('aria-expanded', String(expanded.has(entry.path)));
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'twisty-spacer';
      row.appendChild(spacer);
    }

    row.appendChild(iconFor(entry));

    const name = document.createElement('span');
    name.className = 'tname';
    name.textContent = entry.name;
    row.appendChild(name);
    paintCoverage(row);

    const children = document.createElement('div');
    children.className = 'tree-children';
    children.style.display = expanded.has(entry.path) ? '' : 'none';

    row.addEventListener('click', () => {
      setFocusedRow(row);
      if (entry.is_dir) toggleDir(entry, row, children, depth);
      else openFile(entry.path);
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setFocusedRow(row);
      fileMenu(entry, e.clientX, e.clientY);
    });

    // 树内拖拽移动（调用 ipc.movePath）
    row.addEventListener('dragstart', (e) => {
      dragEntry = entry;
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try {
        e.dataTransfer.setData('application/x-lame-tree-path', entry.path);
        e.dataTransfer.setData('text/plain', entry.path);
      } catch (error) { toast(ipc.describeError(error), { error: true }); }
    });
    row.addEventListener('dragend', () => {
      dragEntry = null;
      row.classList.remove('dragging');
      clearDropTargets();
    });
    row.addEventListener('dragover', (e) => {
      if (!dragEntry) return;
      const destDir = entry.is_dir ? entry.path : dirnameOf(entry.path);
      if (!canDropOnto(dragEntry, destDir)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      clearDropTargets();
      if (entry.is_dir) {
        row.classList.add('tree-drop-target');
      } else {
        const parentRow = el.querySelector(`.tree-row[data-path="${CSS.escape(destDir)}"]`);
        if (parentRow) parentRow.classList.add('tree-drop-target');
        else el.classList.add('tree-root-drop-target');
      }
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('tree-drop-target');
    });
    row.addEventListener('drop', (e) => {
      if (!dragEntry) return;
      const moving = dragEntry;
      const destDir = entry.is_dir ? entry.path : dirnameOf(entry.path);
      clearDropTargets();
      dragEntry = null;
      if (!canDropOnto(moving, destDir)) return;
      e.preventDefault();
      e.stopPropagation();
      moveEntryToDir(moving, destDir);
    });

    node.appendChild(row);
    if (entry.is_dir) node.appendChild(children);

    if (autoExpand && entry.is_dir && expanded.has(entry.path)) {
      loadChildren(entry.path, children, depth + 1, { autoExpand: true });
    }
    if (!entry.is_dir && entry.path === activePath) row.classList.add('active');
    if (entry.path === focusedPath) row.classList.add('kb-focus');

    return node;
  }

  async function loadChildren(dirPath, container, depth = 1, { autoExpand = false, clearEntryMap = false } = {}) {
    const seq = (containerLoadSeq.get(container) || 0) + 1;
    containerLoadSeq.set(container, seq);
    try {
      const listing = await ipc.listDir(dirPath, { showHidden: isShowHidden() });
      if (containerLoadSeq.get(container) !== seq) return false;
      if (clearEntryMap) entryByPath.clear();
      const frag = document.createDocumentFragment();
      const entries = (listing && listing.entries) || [];
      for (const entry of entries) {
        frag.appendChild(rowFor(entry, depth, { autoExpand }));
      }
      if (listing && listing.truncated) {
        const more = document.createElement('div');
        more.className = 'tree-empty';
        more.textContent = tr('tree.truncated');
        frag.appendChild(more);
      }
      // 仅在 await 完成且序号最新后才清空并替换容器，彻底避免竞态重复行与闪烁
      container.innerHTML = '';
      container.appendChild(frag);
      return true;
    } catch (e) {
      if (containerLoadSeq.get(container) !== seq) return false;
      container.innerHTML = '';
      const err = document.createElement('div');
      err.className = 'tree-empty';
      err.textContent = ipc.describeError(e);
      container.appendChild(err);
      return false;
    }
  }

  async function toggleDir(entry, row, children, depth) {
    const twisty = row.querySelector('.twisty');
    if (expanded.has(entry.path)) {
      expanded.delete(entry.path);
      children.style.display = 'none';
      if (twisty) twisty.classList.remove('open');
      row.setAttribute('aria-expanded', 'false');
    } else {
      expanded.add(entry.path);
      children.style.display = '';
      if (twisty) twisty.classList.add('open');
      row.setAttribute('aria-expanded', 'true');
      await loadChildren(entry.path, children, depth + 1, { autoExpand: true });
    }
    persist();
  }

  function paintCoverage(row) {
    const bases = getKnowledgeCoverage(row.dataset.path);
    row.querySelector('.tree-kb-dot')?.remove();
    if (!bases.length) return;
    const dot = document.createElement('span');
    dot.className = 'tree-kb-dot';
    dot.title = bases.map(base => base.name).join(' · ');
    dot.setAttribute('aria-label', dot.title);
    row.appendChild(dot);
  }

  function refreshCoverage() {
    el.querySelectorAll('.tree-row[data-path]').forEach(paintCoverage);
  }

  function fileMenu(entry, x, y) {
    const isMac = typeof document !== 'undefined' && document.documentElement.dataset.os === 'macos';
    showContextMenu(x, y, [
      ...(entry.is_dir
        ? [
            { label: tr('tree.newFile'), onClick: () => createFileIn(entry.path) },
            { label: tr('tree.newFolder'), onClick: () => createFolderIn(entry.path) },
            { sep: true },
          ]
        : [
            { label: tr('tree.open'), onClick: () => openFile(entry.path) },
            { sep: true },
          ]),
      { label: tr('rename'), hint: 'F2', onClick: () => renameEntry(entry) },
      { label: trOr('tree.duplicate', '创建副本'), onClick: () => duplicateEntry(entry) },
      {
        label: tr(isMac ? 'tree.trashMac' : 'tree.trashBin'),
        hint: isMac ? '⌘⌫' : 'Del',
        danger: true,
        onClick: () => deleteEntry(entry),
      },
      { sep: true },
      ...pathActions.menuItems(entry, { sidebar: false }),
      { sep: true },
      { label: tr('side.refresh'), onClick: () => refresh() },
    ]);
  }

  function rootContextMenu(x, y) {
    if (!root) return;
    showContextMenu(x, y, [
      { label: tr('tree.newFile'), onClick: () => createFileIn(root) },
      { label: tr('tree.newFolder'), onClick: () => createFolderIn(root) },
      { sep: true },
      {
        label: trOr('tree.showHidden', '显示隐藏文件'),
        checked: isShowHidden(),
        onClick: () => toggleShowHidden(),
      },
      { sep: true },
      {
        label: tr('tab.reveal'),
        onClick: () => ipc.revealInFolder(root, true).catch(error => toast(ipc.describeError(error), { error: true })),
      },
      pathActions.action('paths.copyWorkspace', () => pathActions.copyAbsolutePath(root)),
      { label: tr('side.refresh'), onClick: () => refresh() },
      { sep: true },
      ...pathActions.buildAddToKbItems(root, true, 'workspace'),
    ]);
  }

  function renderEmptyState() {
    el.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'tree-empty tree-empty-cta';
    const text = document.createElement('div');
    text.className = 'tree-empty-msg';
    text.textContent = trOr('tree.emptyPrompt', '还没有打开文件夹');
    box.appendChild(text);
    if (onOpenFolder) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn ghost tree-open-btn';
      btn.textContent = trOr('tree.openFolderBtn', '打开文件夹');
      btn.addEventListener('click', () => onOpenFolder());
      box.appendChild(btn);
    }
    el.appendChild(box);
  }

  async function ensureRecursiveIndex() {
    if (!root) return [];
    const showHidden = isShowHidden();
    if (typeof getWorkspaceFiles === 'function' && showHidden === Boolean(prefs.showHiddenFiles)) {
      return getWorkspaceFiles();
    }
    if (
      filterIndexRoot === root &&
      filterIndexShowHidden === showHidden &&
      Array.isArray(filterIndexFiles)
    ) {
      return filterIndexFiles;
    }
    if (
      filterIndexPromise &&
      filterIndexRoot === root &&
      filterIndexShowHidden === showHidden
    ) {
      return filterIndexPromise;
    }
    const targetRoot = root;
    filterIndexRoot = targetRoot;
    filterIndexShowHidden = showHidden;
    filterIndexPromise = ipc
      .searchFiles(targetRoot, null, 20000, { showHidden })
      .then((res) => {
        const arr = Array.isArray(res) ? res : [];
        if (filterIndexRoot === targetRoot && filterIndexShowHidden === showHidden) {
          filterIndexFiles = arr;
        }
        return arr;
      })
      .finally(() => {
        if (filterIndexRoot === targetRoot && filterIndexShowHidden === showHidden) {
          filterIndexPromise = null;
        }
      });
    return filterIndexPromise;
  }

  function removeFilterResultsOverlay() {
    const existing = el.querySelector(':scope > .tree-filter-results');
    if (existing) existing.remove();
    const oldNotice = el.querySelector(':scope > .tree-filter-empty');
    if (oldNotice) oldNotice.remove();
  }

  function setBaseNodesVisible(visible) {
    el.querySelectorAll(':scope > .tree-node').forEach((n) => {
      n.style.display = visible ? '' : 'none';
      if (visible) {
        n.querySelectorAll('.tree-node').forEach((child) => {
          child.style.display = '';
        });
        n.querySelectorAll('.tree-children').forEach((ch) => {
          const parentNode = ch.parentElement;
          const p = parentNode && parentNode.dataset.path;
          ch.style.display = p && expanded.has(p) ? '' : 'none';
        });
      }
    });
  }

  async function applyFilter() {
    const q = filterText.trim().toLowerCase();
    const seq = ++filterSeq;

    if (!q) {
      removeFilterResultsOverlay();
      setBaseNodesVisible(true);
      return;
    }

    if (!root) return;

    // 优先使用工作区递归索引，覆盖未展开目录中的文件
    let indexed;
    try {
      indexed = await ensureRecursiveIndex();
    } catch (error) {
      if (seq === filterSeq) toast(ipc.describeError(error), { error: true });
      return;
    }
    if (seq !== filterSeq) return;

    const showHidden = isShowHidden();
    const seen = new Set();
    const matches = [];

    const pushCandidate = (entry, relDir) => {
      if (!entry || !entry.path || seen.has(entry.path)) return;
      if (!showHidden && entry.name && entry.name.startsWith('.')) return;
      const hayName = (entry.name || '').toLowerCase();
      const hayRel = (relDir ? `${relDir}/${entry.name}` : entry.name || '').toLowerCase();
      if (!hayName.includes(q) && !hayRel.includes(q)) return;
      seen.add(entry.path);
      entryByPath.set(entry.path, entry);
      matches.push({ entry, relDir, nameHit: hayName.includes(q) });
    };

    // 1. 已加载 DOM 条目（含展开的目录和隐藏文件）
    for (const entry of entryByPath.values()) {
      if (!isWithinRoot(entry.path, root)) continue;
      const relDir = formatDisplayPath(entry.path, root).dir;
      pushCandidate(entry, relDir);
    }

    // 2. 递归工作区文件索引
    for (const f of indexed) {
      if (!f || !f.path) continue;
      const relDir = formatDisplayPath(f.path, root).dir;
      pushCandidate({ name: f.name, path: f.path, is_dir: false }, relDir);
    }


    matches.sort((a, b) => {
      if (a.nameHit !== b.nameHit) return a.nameHit ? -1 : 1;
      if (a.entry.is_dir !== b.entry.is_dir) return a.entry.is_dir ? -1 : 1;
      return a.entry.name.localeCompare(b.entry.name);
    });

    removeFilterResultsOverlay();
    setBaseNodesVisible(false);

    if (!matches.length) {
      const none = document.createElement('div');
      none.className = 'tree-empty tree-filter-empty';
      none.textContent = tr('quick.noMatch');
      el.appendChild(none);
      return;
    }

    const box = document.createElement('div');
    box.className = 'tree-filter-results';
    const max = Math.min(matches.length, 150);
    for (let i = 0; i < max; i++) {
      const { entry, relDir } = matches[i];
      const row = document.createElement('div');
      row.className = 'tree-row tree-filter-row';
      row.setAttribute('role', 'treeitem');
      row.dataset.path = entry.path;
      row.dataset.name = (entry.name || '').toLowerCase();
      row.dataset.dir = entry.is_dir ? '1' : '0';
      row.title = entry.path;
      if (!entry.is_dir && entry.path === activePath) row.classList.add('active');
      if (entry.path === focusedPath) row.classList.add('kb-focus');

      row.appendChild(iconFor(entry));
      const nameEl = document.createElement('span');
      nameEl.className = 'tname';
      nameEl.textContent = entry.name;
      row.appendChild(nameEl);

      if (relDir) {
        const dirEl = document.createElement('span');
        dirEl.className = 'tree-filter-dir';
        dirEl.textContent = relDir;
        row.appendChild(dirEl);
      }
      paintCoverage(row);

      row.addEventListener('click', () => {
        setFocusedRow(row);
        if (entry.is_dir) {
          if (fInput) {
            fInput.value = '';
            filterText = '';
            applyFilter();
          }
          revealPath(entry.path);
        } else {
          openFile(entry.path);
        }
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setFocusedRow(row);
        fileMenu(entry, e.clientX, e.clientY);
      });
      box.appendChild(row);
    }

    if (matches.length > max) {
      const more = document.createElement('div');
      more.className = 'tree-empty';
      more.textContent = tr('search.more', { n: matches.length - max });
      box.appendChild(more);
    }
    el.appendChild(box);
  }

  async function refresh() {
    if (!root) {
      renderEmptyState();
      return;
    }
    const rSeq = ++refreshSeq;
    const savedScrollTop = el.scrollTop;
    const keep = Array.from(expanded).filter((p) => isWithinRoot(p, root));
    invalidateFilterIndex();

    // refresh 阶段严格禁止 rowFor 隐式并发展开子目录，先 await 根目录，再逐层串行展开，消除 2^d 重复行
    const ok = await loadChildren(root, el, 0, { autoExpand: false, clearEntryMap: true });
    if (!ok || rSeq !== refreshSeq) return;
    rootLoaded = true;

    const surviving = new Set();
    for (const p of keep.sort((a, b) => a.length - b.length)) {
      if (rSeq !== refreshSeq) return;
      const row = el.querySelector(`.tree-row[data-path="${CSS.escape(p)}"]`);
      if (!row) continue;
      surviving.add(p);
      expanded.add(p);
      row.querySelector('.twisty')?.classList.add('open');
      row.setAttribute('aria-expanded', 'true');
      const children = row.parentElement.querySelector(':scope > .tree-children');
      if (children) {
        children.style.display = '';
        await loadChildren(p, children, depthOf(p), { autoExpand: false });
      }
    }
    if (rSeq !== refreshSeq) return;

    // Pitfall #1 安全清理：只在首次异步目录加载完成后才清理已失效的旧路径
    if (rootLoaded) {
      let pruned = false;
      for (const p of Array.from(expanded)) {
        if (!isWithinRoot(p, root) || !surviving.has(p)) {
          expanded.delete(p);
          pruned = true;
        }
      }
      if (pruned) persist();
    }
    setActive(activePath, { scroll: false });
    el.scrollTop = savedScrollTop;
    if (filterText) applyFilter();
  }

  async function setRoot(path) {
    const next = path || null;
    const switchedWorkspace = Boolean(next && lastRoot && normSlash(next) !== normSlash(lastRoot));
    root = next;
    rootLoaded = false;
    entryByPath.clear();
    invalidateFilterIndex();

    if (!root) {
      renderEmptyState();
      return;
    }
    if (switchedWorkspace) {
      expanded.clear();
      persist();
    }
    lastRoot = root;
    await refresh();
  }

  function setActive(path, { scroll = true } = {}) {
    activePath = path || null;
    el.querySelectorAll('.tree-row.active').forEach((r) => r.classList.remove('active'));
    if (!activePath) return;
    const row = el.querySelector(`.tree-row[data-path="${CSS.escape(activePath)}"]`);
    if (row) {
      row.classList.add('active');
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
  }

  async function revealPath(targetPath, { expand = false } = {}) {
    const path = targetPath || getActivePath();
    const relative = relativeToWorkspace(path, root);
    if (relative === null) return false;
    if (filterText) {
      filterText = '';
      fInput.value = '';
      await applyFilter();
    }
    if (!relative) {
      el.scrollTop = 0;
      el.focus();
      return true;
    }
    let current = root;
    const parts = relative.split('/');
    for (const [depth, part] of parts.entries()) {
      current = joinPath(current, part);
      const row = el.querySelector(`.tree-row[data-path="${CSS.escape(current)}"]`)
        || Array.from(el.querySelectorAll('.tree-row')).find(node => samePath(node.dataset.path, current));
      if (!row) return false;
      current = row.dataset.path;
      const entry = entryByPath.get(current);
      const last = depth === parts.length - 1;
      if ((!last || expand) && entry.is_dir && !expanded.has(current)) {
        await toggleDir(entry, row, row.parentElement.querySelector(':scope > .tree-children'), depth);
      }
      if (last) {
        setFocusedRow(row);
        row.scrollIntoView({ block: 'nearest' });
        return true;
      }
    }
  }

  function collapseAll() {
    if (!root) return;
    expanded.clear();
    persist();
    el.querySelectorAll('.tree-children').forEach((ch) => {
      ch.style.display = 'none';
    });
    el.querySelectorAll('.twisty.open').forEach((tw) => tw.classList.remove('open'));
    el.querySelectorAll('.tree-row[data-dir="1"]').forEach((r) => r.setAttribute('aria-expanded', 'false'));
  }

  // 右键空白处支持在根目录新建 / 切换隐藏文件
  el.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.tree-row')) return;
    e.preventDefault();
    rootContextMenu(e.clientX, e.clientY);
  });

  // 拖放到树空白处 → 移动到工作区根目录
  el.addEventListener('dragover', (e) => {
    if (!dragEntry || !root) return;
    if (e.target.closest('.tree-row')) return;
    if (!canDropOnto(dragEntry, root)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearDropTargets();
    el.classList.add('tree-root-drop-target');
  });
  el.addEventListener('dragleave', (e) => {
    if (e.target === el) el.classList.remove('tree-root-drop-target');
  });
  el.addEventListener('drop', (e) => {
    if (!dragEntry || !root) return;
    if (e.target.closest('.tree-row')) return;
    const moving = dragEntry;
    clearDropTargets();
    dragEntry = null;
    if (!canDropOnto(moving, root)) return;
    e.preventDefault();
    moveEntryToDir(moving, root);
  });

  // 文件树键盘导航：↑ ↓ ← → Home End Enter F2 Delete/⌘Backspace
  el.addEventListener('keydown', (e) => {
    const visibleRows = Array.from(el.querySelectorAll('.tree-row')).filter((r) => r.offsetParent !== null);
    if (!visibleRows.length) return;
    let idx = visibleRows.findIndex((r) => r.classList.contains('kb-focus'));
    if (idx < 0) idx = visibleRows.findIndex((r) => r.classList.contains('active'));

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setFocusedRow(visibleRows[Math.min(visibleRows.length - 1, idx + 1)]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusedRow(visibleRows[Math.max(0, idx <= 0 ? 0 : idx - 1)]);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setFocusedRow(visibleRows[0]);
    } else if (e.key === 'End') {
      e.preventDefault();
      setFocusedRow(visibleRows[visibleRows.length - 1]);
    } else if (e.key === 'ArrowRight' && idx >= 0) {
      e.preventDefault();
      const row = visibleRows[idx];
      const entry = entryByPath.get(row.dataset.path);
      if (entry && entry.is_dir) {
        if (!expanded.has(entry.path)) {
          row.click();
        } else if (visibleRows[idx + 1]) {
          setFocusedRow(visibleRows[idx + 1]);
        }
      }
    } else if (e.key === 'ArrowLeft' && idx >= 0) {
      e.preventDefault();
      const row = visibleRows[idx];
      const entry = entryByPath.get(row.dataset.path);
      if (entry && entry.is_dir && expanded.has(entry.path)) {
        row.click();
      } else {
        const parentNode = row.closest('.tree-children')?.closest('.tree-node');
        const parentRow = parentNode?.querySelector(':scope > .tree-row');
        if (parentRow) setFocusedRow(parentRow);
      }
    } else if (e.key === 'Enter' && idx >= 0) {
      e.preventDefault();
      visibleRows[idx].click();
    } else if (e.key === 'F2' && idx >= 0) {
      e.preventDefault();
      const entry = entryByPath.get(visibleRows[idx].dataset.path);
      if (entry) renameEntry(entry);
    } else if (
      idx >= 0 &&
      (e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey)))
    ) {
      e.preventDefault();
      const entry = entryByPath.get(visibleRows[idx].dataset.path);
      if (entry) deleteEntry(entry);
    }
  });

  // 筛选输入框与顶部操作按钮绑定
  const fInput = filterInput || document.getElementById('tree-filter-input');
  let filterDebounce = null;
  if (fInput) {
    fInput.addEventListener('input', () => {
      filterText = fInput.value || '';
      clearTimeout(filterDebounce);
      if (!filterText.trim()) {
        applyFilter();
      } else {
        filterDebounce = setTimeout(applyFilter, 90);
      }
    });
    fInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && fInput.value) {
        e.preventDefault();
        fInput.value = '';
        filterText = '';
        applyFilter();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        el.focus();
        const first = Array.from(el.querySelectorAll('.tree-row')).find((r) => r.offsetParent !== null);
        if (first) setFocusedRow(first);
      }
    });
  }

  const btnNewFile = buttons.newFile || document.getElementById('btn-tree-new-file');
  const btnNewFolder = buttons.newFolder || document.getElementById('btn-tree-new-folder');
  const btnLocate = buttons.locate || document.getElementById('btn-tree-locate');
  const btnCollapse = buttons.collapse || document.getElementById('btn-tree-collapse');
  const btnHidden = buttons.hidden || document.getElementById('btn-tree-hidden');
  if (btnNewFile) btnNewFile.addEventListener('click', () => createFileIn(targetDirForCreate()));
  if (btnNewFolder) btnNewFolder.addEventListener('click', () => createFolderIn(targetDirForCreate()));
  if (btnLocate) btnLocate.addEventListener('click', () => revealPath());
  if (btnCollapse) btnCollapse.addEventListener('click', () => collapseAll());
  if (btnHidden) btnHidden.addEventListener('click', () => toggleShowHidden());
  syncHiddenButton();

  document.addEventListener('languagechange', () => {
    syncHiddenButton();
    if (!root) renderEmptyState();
  });

  return {
    setRoot,
    refresh,
    setActive,
    revealPath,
    collapseAll,
    createFileIn,
    createFolderIn,
    setShowHidden: toggleShowHidden,
    getShowHidden: isShowHidden,
    getRoot: () => root,
    migrateExpandedPrefix,
    refreshCoverage,
  };
}
