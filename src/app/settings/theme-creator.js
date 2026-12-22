import { t } from '../i18n.js';
import * as ipc from '../ipc.js';
import { parseColors, saveScheme, updateScheme } from '../color-schemes.js';
import { parseAiThemeResponse, tokensFromColors } from '../theme-presets.js';
import { button, element, segmented, svgIcon } from './controls.js';

export function schemeError(result) {
  return t('set.scheme.' + result.code, { detail: result.error });
}

async function generateTheme(prompt) {
  const cfg = await ipc.aiConfigGet();
  const messages = [
    {
      role: 'system',
      content: 'Design a readable editor theme. Honor the requested background, text, accent and tone. ' +
        'Return only JSON with tone ("light" or "dark"), bg, fg, accent and palette (4–6 syntax colors). ' +
        'Use #RRGGBB for all colors. Choose high contrast text and a very light or very dark background.',
    },
    { role: 'user', content: prompt },
  ];
  const response = await ipc.aiChat(messages, { maxTokens: Math.max(1024, cfg.max_tokens ?? 4096) });
  if (!response.content?.trim()) throw new Error(t('set.aiNoContent'));
  const theme = parseAiThemeResponse(response.content, prompt);
  if (!theme) throw new Error(t('set.aiBadColors'));
  return theme;
}

function textInput(id, label) {
  const field = element('input', id);
  field.id = id;
  field.type = 'text';
  field.placeholder = label;
  field.setAttribute('aria-label', label);
  return field;
}

export function themeCreator({ seed, editing, getParams, onSaved, onCollapse }) {
  const drawer = element('section', 'ts-creator-drawer');
  drawer.id = 'ts-creator';
  const head = element('div', 'ts-section-head');
  const heading = editing ? t('set.editThemeTitle', { name: seed.name }) : t('set.newCustomTheme');
  head.append(element('strong', '', heading), button(t('set.collapseTheme'), 'mini-btn ts-collapse', onCollapse));

  const ai = element('div', 'cs-ai-row');
  const prompt = textInput('cs-ai-input', t('set.aiColorsPlaceholder'));
  const generate = button(t('set.aiColorsGen'), 'btn ghost', requestTheme);
  generate.id = 'cs-ai-btn';
  generate.prepend(svgIcon('i-sparkles'));
  const status = element('div', 'cs-save-msg');
  status.id = 'cs-ai-msg';
  status.setAttribute('role', 'status');
  ai.append(prompt, generate);
  prompt.addEventListener('keydown', event => {
    if (!event.isComposing && event.key === 'Enter') generate.click();
  });

  const preview = element('div', 'cs-theme-preview');
  preview.id = 'cs-preview';
  const title = element('div', 'cs-tp-title', t('set.aiThemePreviewSample'));
  const sample = element('div', 'cs-tp-body', t('set.themeSample'));
  const toneBox = element('div', 'cs-tone');
  const copy = element('div');
  copy.append(title, sample);
  preview.append(copy, toneBox);

  const pickers = element('div', 'cs-role-pickers');
  const roles = {};
  const swatches = element('div', 'cs-swatches');
  const bulk = element('div', 'cs-bulk');
  const input = element('textarea', 'cs-input');
  input.id = 'cs-input';
  input.rows = 2;
  input.placeholder = t('set.colorFormats');
  input.setAttribute('aria-label', input.placeholder);
  input.spellcheck = false;
  const parseButton = button(t('set.parseColors'), 'btn ghost cs-parse-btn', parse);
  parseButton.title = t('set.parsePreview');
  bulk.append(input, parseButton);
  const error = element('div', 'cs-save-msg err');
  error.setAttribute('role', 'alert');
  const saveRow = element('div', 'cs-save-row');
  saveRow.id = 'cs-save-row';
  const name = textInput('cs-name-input', t('set.themeName'));
  name.maxLength = 40;
  if (editing) name.value = seed.name;
  const save = button(editing ? t('save') : t('set.saveAsTheme'), 'btn cs-save-btn', commit);
  saveRow.append(name, save);
  drawer.append(head, ai, status, preview, pickers, swatches, bulk, saveRow, error);

  let tone = seed.tone;
  let colors = editing ? seed.scheme.colors.map(c => c.hex) :
    ['accent', 'keyword', 'string', 'number'].map(key => seed.tokens['--ed-' + key]);
  let timer;
  const fields = {};
  for (const [key, label] of [['bg', t('set.roleBg')], ['fg', t('set.roleFg')], ['accent', t('set.roleAccent')]]) {
    const chip = element('label', 'cs-role-picker');
    const picker = element('input');
    picker.type = 'color';
    picker.dataset.role = key;
    picker.setAttribute('aria-label', label);
    const hex = element('span', 'cs-role-value');
    chip.append(picker, element('span', '', label), hex);
    pickers.append(chip);
    fields[key] = { picker, hex };
    roles[key] = seed.tokens['--ed-' + key];
    picker.addEventListener('input', () => {
      const value = picker.value.toUpperCase();
      if (key === 'accent') {
        if (!parse()) return;
        colors[0] = value;
        input.value = colors.join(', ');
      }
      roles[key] = value;
      paint();
    });
  }

  function paint() {
    preview.style.backgroundColor = roles.bg;
    preview.style.color = roles.fg;
    title.style.color = roles.accent;
    for (const [key, { picker, hex }] of Object.entries(fields)) {
      picker.value = roles[key];
      hex.textContent = roles[key].toUpperCase();
    }
    swatches.replaceChildren(...colors.map(color => {
      const chip = element('span', 'cs-chip');
      chip.title = color;
      chip.style.backgroundColor = color;
      return chip;
    }));
  }

  function drawTone() {
    toneBox.replaceChildren(segmented([
      { value: 'light', label: t('set.toneLight') }, { value: 'dark', label: t('set.toneDark') },
    ], tone, next => {
      if (tone === next) return;
      tone = next;
      const tokens = tokensFromColors(colors, tone);
      roles.bg = tokens['--ed-bg'];
      roles.fg = tokens['--ed-fg'];
      paint();
    }, { small: true }));
  }

  function parse() {
    clearTimeout(timer);
    const result = parseColors(input.value);
    if (result.errors.length || !result.colors.length || result.colors.length > 24) {
      error.textContent = result.errors.length
        ? t('set.invalidColors', { colors: result.errors.map(e => e.raw).join(', ') }) : t('set.scheme.count');
      return false;
    }
    error.textContent = '';
    const next = result.colors.map(c => c.hex);
    if (colors[0] !== next[0]) roles.accent = next[0];
    colors = next;
    paint();
    return true;
  }

  async function requestTheme() {
    const description = prompt.value.trim();
    status.className = 'cs-save-msg';
    if (!description) {
      status.textContent = t('set.aiColorsNeedDesc');
      prompt.focus();
      return;
    }
    generate.disabled = true;
    status.textContent = t('generating');
    try {
      const result = await generateTheme(description);
      clearTimeout(timer);
      tone = result.tone;
      Object.assign(roles, result.roles);
      colors = result.colors;
      input.value = colors.join(', ');
      if (!name.value) name.value = description.slice(0, name.maxLength);
      drawTone();
      paint();
      error.textContent = '';
      status.textContent = t('set.aiColorsDone', { n: colors.length });
    } catch (cause) {
      status.classList.add('err');
      status.textContent = t('set.aiColorsFail') + ipc.describeError(cause);
    } finally {
      generate.disabled = false;
    }
  }

  function commit() {
    if (!parse()) return;
    const result = editing
      ? updateScheme(seed.id, { name: name.value, colors, tone, roles })
      : saveScheme(name.value, colors, getParams(), { tone, roles });
    if (!result.ok) {
      error.textContent = schemeError(result);
      return;
    }
    onSaved(result.scheme);
  }
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(parse, 180);
  });
  input.addEventListener('keydown', event => {
    if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      parse();
    }
  });
  name.addEventListener('keydown', event => {
    if (!event.isComposing && event.key === 'Enter') commit();
  });
  input.value = colors.join(', ');
  drawTone();
  paint();
  return drawer;
}
