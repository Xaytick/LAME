import { isTauri } from '@tauri-apps/api/core';
import { prefs } from '../store.js';
import { locale, t } from '../i18n.js';
import { choiceDialog, promptDialog, toast } from '../ui.js';
import { pickSavePath, writeFile } from '../ipc.js';
import { listSchemes, renameScheme, exportScheme, deleteScheme, importScheme } from '../color-schemes.js';
import { PRESETS, getPresetDisplay, resolveParams, schemeTone, tokensFromColors } from '../theme-presets.js';
import { button, element, group, row, segmented, svgIcon, toggle } from './controls.js';
import { themeCreator, schemeError } from './theme-creator.js';
import { themeParams } from './theme-params.js';

function interfaceGroup(apply, changeLanguage) {
  const section = group(t('set.interfaceLayout'), 'appearance');
  section.classList.add('ts-interface');
  section.append(
    row(t('set.language'), '', segmented([
      { label: '中文', value: 'zh' }, { label: 'English', value: 'en' },
    ], locale(), changeLanguage)),
    row(t('set.splitDefault'), '', segmented([
      { label: t('set.horizontal'), value: 'h' }, { label: t('set.vertical'), value: 'v' },
    ], prefs.splitDir, v => apply('splitDir', v))),
    row(t('set.showBreadcrumb'), t('set.showBreadcrumbDesc'),
      toggle(prefs.showBreadcrumb, v => apply('showBreadcrumb', v))),
  );
  return section;
}

function customCard(scheme) {
  const tone = schemeTone(scheme);
  return {
    id: scheme.id, name: scheme.name, desc: t('set.customTheme'), scheme, tone,
    tokens: tokensFromColors(scheme.colors, tone, scheme.roles),
  };
}

function presetCard(item, actions) {
  const wrap = element('div', 'ts-preset-wrap');
  wrap.dataset.tone = item.tone;
  const card = button('', 'ts-preset', () => actions.select(item));
  card.dataset.preset = item.id;
  const swatch = element('span', 'ts-preset-swatch');
  swatch.style.backgroundColor = item.tokens['--ed-bg'];
  swatch.style.color = item.tokens['--ed-fg'];
  const bar = element('span', 'ts-preset-bar');
  for (const key of ['fg', 'accent', 'string', 'keyword', 'number']) {
    const segment = element('span');
    segment.style.backgroundColor = item.tokens['--ed-' + key];
    bar.append(segment);
  }
  const badge = element('span', 'ts-preset-tone', item.tone === 'light' ? t('set.badgeLight') : t('set.badgeDark'));
  badge.prepend(svgIcon(item.tone === 'light' ? 'i-sun' : 'i-moon'));
  swatch.append(badge, bar);
  const name = element('span', 'ts-preset-name', item.name);
  name.title = item.name;
  const selected = element('span', 'ts-preset-check');
  selected.append(svgIcon('i-check'));
  card.append(swatch, name, element('span', 'ts-preset-desc', item.desc), selected);
  wrap.append(card);
  if (item.scheme) {
    const tools = element('div', 'ts-preset-tools');
    for (const [action, label, icon] of [
      ['edit', t('set.editTheme'), 'i-settings'], ['rename', t('set.renameTheme'), 'i-edit'],
      ['export', t('set.exportTheme'), 'i-download'], ['del', t('set.delTheme'), 'i-trash'],
    ]) {
      const tool = button('', 'ts-preset-tool ts-preset-' + action, () => actions[action](item));
      tool.title = label;
      tool.setAttribute('aria-label', label);
      tool.append(svgIcon(icon));
      tools.append(tool);
    }
    wrap.append(tools);
  }
  return wrap;
}

async function download(data) {
  const name = 'lame-theme-' + data.name.replace(/[\\/:*?"<>|\s]+/g, '-') + '.json';
  const json = JSON.stringify(data, null, 2);
  if (isTauri()) {
    const path = await pickSavePath(name, [{ name: 'JSON', extensions: ['json'] }]);
    if (path) await writeFile(path, json);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function buildAppearance({ body, apply, changeLanguage, applySettingsFilter }) {
  const theme = prefs.theme;
  const section = group(t('set.themeGroup'), 'appearance');
  section.classList.add('ts-themes');
  const toolbar = element('div', 'ts-toolbar');
  const grid = element('div', 'ts-presets');
  const actions = element('div', 'ts-actions');
  let items, drawer, editingId, tone = 'all', query = '', expanded = false;
  let params = element('div');
  const update = () => apply('theme', theme);
  const current = () => {
    const item = items.find(item => item.id === theme.active);
    if (!item) throw new Error(t('set.scheme.missing') + ' (' + theme.active + ')');
    return item;
  };
  const resolved = item => resolveParams(theme, item.id, item.scheme?.params);
  const notify = result => toast(schemeError(result), { error: true });
  const preserve = work => {
    const top = body.scrollTop;
    work();
    body.scrollTop = top;
  };

  const tones = segmented([
    { value: 'all', label: t('set.toneAll') },
    { value: 'light', label: t('set.toneLight') },
    { value: 'dark', label: t('set.toneDark') },
  ], tone, next => preserve(() => {
    tone = next;
    filter(query);
  }), { small: true });
  tones.classList.add('ts-tones');
  const file = element('input', 'ts-import-file');
  file.type = 'file';
  file.accept = '.json';
  file.hidden = true;
  file.addEventListener('change', async () => {
    const [chosen] = file.files;
    if (!chosen) return;
    file.value = '';
    try {
      const result = importScheme(await chosen.text(), t('set.importedTheme'));
      if (!result.ok) return notify(result);
      saved(result.scheme);
    } catch (error) {
      toast(error.message, { error: true });
    }
  });
  const upload = button(t('set.importTheme'), 'btn ghost ts-import', () => file.click());
  const create = button(t('set.newThemeBtn'), 'btn ts-new', () => {
    if (!drawer.hidden) collapse();
    else openCreator();
  });
  create.prepend(svgIcon('i-plus'));
  create.setAttribute('aria-controls', 'ts-creator');
  actions.append(file, upload, create);
  toolbar.append(tones, actions);
  section.append(toolbar, grid);
  body.append(section, params, interfaceGroup(apply, changeLanguage));

  function makeDrawer(item) {
    editingId = item?.id;
    drawer?.remove();
    drawer = themeCreator({
      seed: item ?? current(), editing: Boolean(item), getParams: () => resolved(current()),
      onSaved: saved, onCollapse: collapse,
    });
    section.insertBefore(drawer, grid);
    drawer.hidden = !expanded;
    create.setAttribute('aria-expanded', String(expanded));
  }

  function openCreator(item) {
    expanded = true;
    makeDrawer(item);
    drawer.scrollIntoView({ block: 'nearest' });
    drawer.querySelector(item ? '#cs-name-input' : '#cs-ai-input').focus({ preventScroll: true });
  }

  function collapse() {
    expanded = false;
    drawer.hidden = true;
    create.setAttribute('aria-expanded', 'false');
    create.focus({ preventScroll: true });
  }

  function refreshParams() {
    preserve(() => {
      const next = themeParams(theme, current(), update, refreshParams);
      params.replaceWith(next);
      params = next;
      applySettingsFilter();
    });
  }

  function select(item) {
    preserve(() => {
      theme.active = item.id;
      if (item.tone === 'light') prefs.lastLightTheme = item.id;
      else prefs.lastDarkTheme = item.id;
      update();
      markSelected();
      refreshParams();
    });
  }

  function markSelected() {
    for (const card of grid.querySelectorAll('.ts-preset')) {
      const active = card.dataset.preset === theme.active;
      card.classList.toggle('on', active);
      card.setAttribute('aria-pressed', String(active));
    }
  }

  function saved(scheme) {
    preserve(() => {
      collapse();
      rebuildGrid();
      const item = items.find(x => x.id === scheme.id);
      if (prefs.lastLightTheme === item.id && item.tone !== 'light') prefs.lastLightTheme = 'paper';
      if (prefs.lastDarkTheme === item.id && item.tone !== 'dark') prefs.lastDarkTheme = 'ink';
      if (tone !== 'all' && tone !== item.tone) tones.querySelector('[data-value="all"]').click();
      select(item);
      makeDrawer();
    });
  }

  async function rename(item) {
    const name = await promptDialog({ title: t('set.renameTheme'), value: item.name, confirmText: t('save') });
    if (name === null) return;
    const result = renameScheme(item.id, name);
    if (!result.ok) return notify(result);
    preserve(() => {
      rebuildGrid();
      if (editingId === item.id) {
        drawer.querySelector('#cs-name-input').value = result.scheme.name;
        drawer.querySelector('strong').textContent = t('set.editThemeTitle', { name: result.scheme.name });
      }
      refreshParams();
    });
  }

  async function remove(item) {
    const answer = await choiceDialog({
      title: t('set.delTheme'), message: t('set.deleteThemeConfirm', { name: item.name }),
      buttons: [{ id: 'cancel', label: t('cancel') }, { id: 'delete', variant: 'danger', label: t('delete') }],
    });
    if (answer !== 'delete') return;
    const result = deleteScheme(item.id);
    if (!result.ok) return notify(result);
    preserve(() => {
      delete theme.params[item.id];
      if (prefs.lastLightTheme === item.id) prefs.lastLightTheme = 'paper';
      if (prefs.lastDarkTheme === item.id) prefs.lastDarkTheme = 'ink';
      if (theme.active === item.id) theme.active = item.tone === 'light' ? 'paper' : 'ink';
      rebuildGrid();
      if (editingId === item.id) { collapse(); makeDrawer(); }
      update();
      refreshParams();
    });
  }

  function rebuildGrid() {
    items = [
      ...PRESETS.map(p => ({ ...p, ...getPresetDisplay(p, locale()) })),
      ...listSchemes().map(customCard),
    ];
    const tools = {
      select, edit: openCreator, rename, del: remove,
      export: item => download(exportScheme(item.id, resolved(item))).catch(error => toast(error.message, { error: true })),
    };
    grid.replaceChildren(...items.map(item => presetCard(item, tools)));
    markSelected();
  }

  function filter(q) {
    query = q;
    const matches = el => q && el.textContent.toLowerCase().includes(q);
    const cards = [...grid.children];
    const groupHit = matches(section.firstChild) || (q && t('set.appearance').toLowerCase().includes(q));
    const specific = !groupHit && cards.some(matches);
    const toolsMatch = q && !groupHit && !specific &&
      [...grid.querySelectorAll('.ts-preset-tool')].some(tool => tool.title.toLowerCase().includes(q));
    for (const card of cards) {
      card.classList.toggle('ts-show-tools', Boolean(toolsMatch));
      card.hidden = toolsMatch ? !card.querySelector('.ts-preset-tools')
        : specific ? !matches(card) : tone !== 'all' && card.dataset.tone !== tone;
    }
    const reveal = q && !groupHit && !matches(toolbar) && (matches(drawer) ||
      [...drawer.querySelectorAll('[placeholder]')].some(field => field.placeholder.toLowerCase().includes(q)));
    drawer.hidden = !(expanded || reveal);
    create.setAttribute('aria-expanded', String(!drawer.hidden));
    section.dataset.search = [...section.querySelectorAll('[placeholder], .ts-preset-tool')]
      .map(el => el.placeholder || el.title).join(' ');
  }

  rebuildGrid();
  makeDrawer();
  const initial = themeParams(theme, current(), update, refreshParams);
  params.replaceWith(initial);
  params = initial;
  return { filter };
}
