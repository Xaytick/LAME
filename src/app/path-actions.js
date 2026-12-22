import * as ipc from './ipc.js';
import * as ui from './ui.js';
import { t } from './i18n.js';
import { prefs } from './store.js';
import {
  basename, dirname, joinPath, samePath, isSameOrChildPath, relativeToWorkspace, formatMarkdownLink,
} from './paths.js';

export async function moveDestinations(entry, workspace, listDir, { showHidden, os }) {
  if (!workspace) throw new Error(t('kb.noWorkspace'));
  const opts = { os };
  const current = dirname(entry.path);
  const excluded = path => isSameOrChildPath(path, entry.path, opts);
  const folders = [];
  const queue = excluded(workspace) ? [] : [workspace];
  for (const dir of queue) {
    if (!samePath(dir, current, opts)) {
      const relative = relativeToWorkspace(dir, workspace, opts);
      folders.push({ path: dir, label: relative || t('paths.root', { name: basename(workspace) }) });
    }
    const { entries, truncated } = await listDir(dir, { showHidden });
    if (truncated) throw new Error(t('paths.incomplete', { dir }));
    for (const child of entries) {
      if (!child.is_dir || excluded(child.path)) continue;
      if (!samePath(dirname(child.path), dir, opts)) throw new Error(t('paths.invalidFolder'));
      queue.push(child.path);
    }
  }
  return folders;
}

function selectDirectory(entry, folders) {
  const dialog = document.createElement('dialog');
  dialog.id = 'path-move-dialog';
  dialog.className = 'prompt-card';
  dialog.setAttribute('aria-labelledby', 'path-move-title');
  const body = document.createElement('div');
  body.className = 'prompt-body';
  const title = document.createElement('h2');
  title.className = 'prompt-title';
  title.id = 'path-move-title';
  title.textContent = t('paths.moveTitle', { name: basename(entry.path) });
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'prompt-input';
  search.placeholder = t('paths.search');
  search.setAttribute('aria-label', search.placeholder);
  const choices = document.createElement('select');
  choices.size = 8;
  choices.setAttribute('aria-label', t('paths.destination'));
  const actions = document.createElement('div');
  actions.className = 'prompt-actions';
  const cancel = document.createElement('button');
  cancel.className = 'btn ghost';
  cancel.textContent = t('cancel');
  const move = document.createElement('button');
  move.className = 'btn';
  move.textContent = t('paths.move');
  body.append(title, search, choices);
  actions.append(cancel, move);
  dialog.append(body, actions);

  function filter() {
    const query = search.value.trim().replaceAll('\\', '/').toLowerCase();
    const rows = folders.filter(f => f.label.toLowerCase().includes(query));
    choices.replaceChildren(...rows.map(({ path, label }) => new Option(label, path)));
    choices.selectedIndex = rows.length ? 0 : -1;
    move.disabled = !rows.length;
  }
  function confirm() {
    if (choices.value) dialog.close(choices.value);
  }
  search.oninput = filter;
  choices.ondblclick = confirm;
  cancel.onclick = () => dialog.close();
  move.onclick = confirm;
  dialog.onkeydown = event => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      dialog.close();
    } else if (event.target === search && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      choices.focus();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      choices.selectedIndex = Math.min(choices.length - 1, Math.max(0, choices.selectedIndex + step));
    } else if (event.key === 'Enter' && (event.target === search || event.target === choices)) {
      event.preventDefault();
      confirm();
    }
  };
  filter();
  document.body.append(dialog);
  dialog.showModal();
  search.focus();
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue || null);
    };
  });
}

export function createPathActions(ctx, {
  clipboard = navigator.clipboard, listDir = ipc.listDir, choose = selectDirectory,
  prompt = ui.promptDialog, toast = ui.toast,
} = {}) {
  const { refs, state } = ctx;
  const copy = async (text, message) => {
    await clipboard.writeText(text);
    toast(t(message));
    return text;
  };
  function copyRelativePath(path) {
    const relative = relativeToWorkspace(path, state.workspace, { os: state.os });
    return relative === null ? copy(path, 'paths.outside') : copy(relative || '.', 'toast.pathCopied');
  }
  function copyAbsolutePath(path) {
    return copy(path, 'toast.pathCopied');
  }
  function copyMarkdownLink(path) {
    return copy(formatMarkdownLink(path, ctx.activeTab()?.path, state.workspace, { os: state.os }), 'paths.linkCopied');
  }
  async function attachToAgent(path) {
    refs.chat.open();
    await refs.chat.addPaths([path]);
    toast(t('paths.attached', { name: basename(path) }));
  }

  async function addToBase(sources, base) {
    const service = refs.knowledgeService;
    if (base) {
      await service.addSources(base.id, sources);
    } else {
      const name = await prompt({ title: t('paths.create'), value: basename(sources[0].path) });
      if (!name?.trim()) return;
      base = await service.createBase(name.trim(), sources);
    }
    const report = await service.sync(base.id);
    if (report.status === 'failed') throw new Error(t('kb.syncFailed'));
    if (report.status === 'cancelled') toast(t('kb.syncCancelled'));
    else if (report.status === 'partial') toast(t('kb.syncPartial', { s: report.skipped, f: report.failed }));
    else toast(t('paths.added', { name: base.name }));
  }

  function buildAddToKbItems(path, isDir, kind = isDir ? 'dir' : 'file') {
    const service = refs.knowledgeService;
    const covered = new Set(service.getCoverageForPath(path).map(item => item.id));
    const sources = [{ path, kind }];
    const click = base => () => addToBase(sources, base).catch(error => toast(ipc.describeError(error), { error: true }));
    return [
      { title: t(kind === 'workspace' ? 'paths.addWorkspace' : 'paths.add') },
      ...service.getState().bases.map(base => {
        const checked = covered.has(base.id);
        return { label: base.name, checked, disabled: checked, hint: checked ? t('paths.covered') : '',
          onClick: checked ? undefined : click(base) };
      }),
      { label: t('paths.create'), onClick: click(null) },
    ];
  }

  async function openMoveDialog(entry) {
    const { workspace, workspaceSeq, os } = state;
    const source = entry.path;
    const folders = await moveDestinations(entry, workspace, listDir, { os, showHidden: prefs.showHiddenFiles });
    if (!folders.length) {
      toast(t('paths.noFolders'));
      return null;
    }
    const selected = await choose(entry, folders);
    if (!selected) return null;
    if (state.workspace !== workspace || state.workspaceSeq !== workspaceSeq || entry.path !== source ||
        !folders.some(f => f.path === selected)) throw new Error(t('paths.invalidFolder'));
    const target = joinPath(selected, basename(source));
    await ctx.automation.relocateTree(entry, target, 'move');
    toast(t('paths.moved', { name: basename(source) }));
    return target;
  }

  async function revealInTree(path, expand = false) {
    ctx.selectPane('files');
    if (!await refs.tree.revealPath(path, { expand })) throw new Error(t('paths.notVisible', { path }));
  }

  const action = (key, run) => ({
    label: t(key),
    onClick: () => Promise.resolve().then(run).catch(error => toast(ipc.describeError(error), { error: true })),
  });

  function menuItems(entry, { sidebar = true, move = true } = {}) {
    const { path, is_dir: dir } = entry;
    const rel = relativeToWorkspace(path, state.workspace, { os: state.os });
    const items = [];
    if (rel !== null) {
      if (sidebar) items.push(action('paths.sidebar', () => revealInTree(path, dir)));
      if (rel && move) items.push(action('paths.moveTo', () => openMoveDialog(entry)));
      items.push(action('paths.relative', () => copyRelativePath(path)));
    }
    items.push(action('paths.absolute', () => copyAbsolutePath(path)));
    if (!dir) items.push(
      action('paths.markdown', () => copyMarkdownLink(path)),
      action('paths.attach', () => attachToAgent(path)),
    );
    return [...items, action('tab.reveal', () => ipc.revealInFolder(path, !!dir)),
      { sep: true }, ...buildAddToKbItems(path, dir, rel === '' ? 'workspace' : undefined)];
  }

  return { menuItems, action, revealInTree, copyRelativePath, copyAbsolutePath, copyMarkdownLink, attachToAgent, buildAddToKbItems, openMoveDialog };
}
