import * as ipc from '../ipc.js';
import { prefs } from '../store.js';
import { toast } from '../ui.js';
import { t } from '../i18n.js';
import { formatDisplayPath } from '../paths.js';
import { TEXT_ATTACH_RE } from './stream-utils.js';

function rank(name, path, query) {
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (path.includes(query)) return 3;
  let pos = 0;
  for (const char of query) {
    pos = path.indexOf(char, pos);
    if (pos < 0) return Infinity;
    pos++;
  }
  return 4;
}

export function mentionMatches(files, workspace, query) {
  const q = query.toLowerCase().replaceAll('\\', '/');
  const hits = [];
  for (const { path } of files) {
    if (!TEXT_ATTACH_RE.test(path) && !/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(path)) continue;
    const { relative, dir, name } = formatDisplayPath(path, workspace);
    if (!relative) continue;
    const score = rank(name.toLowerCase(), relative.toLowerCase(), q);
    if (Number.isFinite(score)) hits.push({ path, name, dir, relative, score });
  }
  hits.sort((a, b) => a.score - b.score || a.relative.length - b.relative.length || a.relative.localeCompare(b.relative));
  return hits.slice(0, 12);
}

export function installMentions(input, { getWorkspace, getWorkspaceFiles, getKnowledgeCoverage, addPaths }) {
  const list = document.createElement('div');
  list.className = 'chat-mentions popover';
  list.id = 'chat-mentions';
  list.setAttribute('role', 'listbox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  let generation = 0;
  let index = 0;
  let pending = false;

  function close() {
    generation++;
    pending = false;
    list.remove();
    input.removeAttribute('aria-activedescendant');
  }
  function highlight(i) {
    index = (i + list.childElementCount) % list.childElementCount;
    Array.from(list.children).forEach((row, j) => row.setAttribute('aria-selected', String(j === index)));
    input.setAttribute('aria-activedescendant', list.children[index].id);
    list.children[index].scrollIntoView({ block: 'nearest' });
  }
  function report(error) {
    close();
    toast(ipc.describeError(error), { error: true });
  }
  async function search() {
    close();
    const current = generation;
    const workspace = getWorkspace();
    const end = input.selectionStart;
    const before = input.value.slice(0, end);
    const match = before.match(/@([^@\s]*)$/);
    if (!workspace || !match || end !== input.selectionEnd) return;
    const valid = () => current === generation && getWorkspace() === workspace && input.selectionStart === end
      && input.selectionEnd === end && input.value.slice(0, end) === before;
    pending = true;
    const files = await (getWorkspaceFiles ? getWorkspaceFiles()
      : ipc.searchFiles(workspace, null, 20000, { showHidden: prefs.showHiddenFiles }));
    if (current !== generation) return;
    pending = false;
    if (!valid()) return;
    const hits = mentionMatches(files, workspace, match[1]);
    if (!hits.length) return;
    list.replaceChildren();
    list.setAttribute('aria-label', t('paths.matches'));
    hits.forEach((hit, i) => {
      const row = document.createElement('div');
      row.id = list.id + '-' + i;
      row.setAttribute('role', 'option');
      row.title = hit.path;
      const name = document.createElement('strong');
      name.textContent = hit.name;
      const dir = document.createElement('span');
      dir.textContent = hit.dir || '.';
      row.append(name, dir);
      const bases = getKnowledgeCoverage?.(hit.path);
      if (bases?.length) {
        const badge = document.createElement('small');
        badge.title = bases.map(b => b.name).join(' · ');
        badge.textContent = t('paths.kb');
        row.append(badge);
      }
      row.onmousedown = event => event.preventDefault();
      row.onpointerenter = () => highlight(i);
      row.onclick = () => {
        if (!valid()) return close();
        close();
        input.setRangeText('@' + hit.relative + ' ', match.index, end, 'end');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        addPaths([hit.path]).catch(report);
      };
      list.append(row);
    });
    input.parentElement.append(list);
    highlight(0);
  }
  input.addEventListener('input', () => search().catch(report));
  input.addEventListener('blur', close);
  input.addEventListener('click', close);
  input.addEventListener('keydown', event => {
    if (event.isComposing || (!pending && !list.isConnected)) return;
    if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) close();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'Escape') close();
    else if (!pending && event.key === 'Enter') list.children[index].click();
    else if (!pending) highlight(index + (event.key === 'ArrowDown' ? 1 : -1));
  });
  return close;
}
