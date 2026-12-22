// View renderers for Template Center: list cards, Use/Preview pane & Create/Edit form.
import { extractTemplateVariables, validateTemplate } from './schema.js';
import { t } from '../i18n.js';

const EDITABLE_CATEGORIES = ['work', 'tech', 'study', 'personal', 'custom'];
const QUICK_VAR_CHIPS = ['{{title}}', '{{date}}', '{{datetime}}', '{{weekday}}', '{{workspace}}', '{{author:}}'];

const CAT_KEYS = {
  all: 'tplCenter.catAll',
  work: 'tplCenter.catWork',
  tech: 'tplCenter.catTech',
  study: 'tplCenter.catStudy',
  personal: 'tplCenter.catPersonal',
  custom: 'tplCenter.catCustom',
};

const VAR_LABEL_KEYS = {
  title: 'tplCenter.varTitle',
  date: 'tplCenter.varDate',
  datetime: 'tplCenter.varDatetime',
  weekday: 'tplCenter.varWeekday',
  workspace: 'tplCenter.varWorkspace',
  filename: 'tplCenter.varFilename',
};

export function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function btnNode(cls, text, onClick) {
  const b = node('button', cls, text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

export const categoryLabel = (cat) => t(CAT_KEYS[cat] || 'tplCenter.catCustom');

export function svgIcon(id, cls = 'ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

export function collectTemplateVariables(tpl) {
  const fromContent = extractTemplateVariables(tpl?.content || '');
  const fromFilename = extractTemplateVariables(tpl?.defaultFileName || '');
  const seen = new Set(fromContent.map((v) => v.name));
  const merged = [...fromContent];
  for (const v of fromFilename) {
    if (!seen.has(v.name)) {
      seen.add(v.name);
      merged.push(v);
    }
  }
  return merged;
}

function renderMarkdownSafely(target, markdown) {
  target.textContent = '';
  if (typeof window !== 'undefined' && window.UnifiedRenderer && typeof window.UnifiedRenderer.renderMarkdown === 'function') {
    try {
      target.innerHTML = window.UnifiedRenderer.renderMarkdown(markdown || '', { softBreaks: true });
      target.querySelectorAll('script, iframe, object, embed').forEach((n) => n.remove());
      target.querySelectorAll('input[type="checkbox"]').forEach((box) => { box.disabled = true; });
      return;
    } catch (err) {
      console.error('[templates] preview render failed:', err);
    }
  }
  target.appendChild(node('pre', 'tpl-preview-fallback', markdown || ''));
}

function makeField(labelText, control) {
  const wrap = node('label', 'tpl-field');
  wrap.append(node('span', 'tpl-field-label', labelText), control);
  return wrap;
}

function insertTokenAtCursor(textarea, token) {
  const val = textarea.value || '';
  const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : val.length;
  const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : val.length;
  textarea.value = val.slice(0, start) + token + val.slice(end);
  const caret = token.endsWith(':}}') ? start + token.length - 2 : start + token.length;
  textarea.focus();
  textarea.setSelectionRange(caret, caret);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeCardTool(iconId, label, actionKey, danger, onClick) {
  const btn = btnNode('tpl-card-tool' + (danger ? ' is-danger' : ''), '', (e) => {
    e.stopPropagation();
    onClick();
  });
  btn.dataset.tplCardAction = actionKey;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.appendChild(svgIcon(iconId));
  return btn;
}

export function buildTemplateModalShell({
  el,
  onSearch,
  onImportFile,
  onSaveCurrent,
  onNew,
  onClose,
}) {
  el.textContent = '';

  const box = node('div', 'templates-box');
  const head = node('div', 'tpl-head');
  const headLeft = node('div', 'tpl-head-left');
  const titleEl = node('h2', 'tpl-title');
  titleEl.id = 'tpl-modal-title';

  const searchWrap = node('div', 'tpl-search-wrap');
  const searchInput = node('input', 'tpl-search-input');
  searchInput.type = 'search';
  searchInput.dataset.tplSearch = 'true';
  searchInput.spellcheck = false;
  searchInput.addEventListener('input', () => onSearch(searchInput.value));
  searchWrap.append(svgIcon('i-search', 'ico tpl-search-ico'), searchInput);
  headLeft.append(titleEl, searchWrap);

  const headActions = node('div', 'tpl-head-actions');
  const importInput = node('input', 'tpl-import-input');
  importInput.type = 'file';
  importInput.accept = '.json,application/json';
  importInput.hidden = true;
  importInput.addEventListener('change', onImportFile);

  const importBtn = btnNode('btn ghost tpl-action-btn', '', () => importInput.click());
  importBtn.dataset.tplAction = 'import';
  const saveCurrentBtn = btnNode('btn ghost tpl-action-btn', '', onSaveCurrent);
  saveCurrentBtn.dataset.tplAction = 'save-current';
  const newBtn = btnNode('btn tpl-action-btn', '', onNew);
  newBtn.dataset.tplAction = 'new';
  const closeBtn = btnNode('icon-btn tpl-close-btn', '', onClose);
  closeBtn.dataset.tplAction = 'close';
  closeBtn.appendChild(svgIcon('i-close'));

  headActions.append(importInput, importBtn, saveCurrentBtn, newBtn, closeBtn);
  head.append(headLeft, headActions);

  const cats = node('div', 'tpl-cats');
  cats.setAttribute('role', 'tablist');
  const body = node('div', 'tpl-body');
  const list = node('div', 'tpl-list');
  list.setAttribute('role', 'listbox');
  const detail = node('div', 'tpl-detail');

  body.append(list, detail);
  box.append(head, cats, body);
  el.appendChild(box);
  return { titleEl, searchInput, importInput, importBtn, saveCurrentBtn, newBtn, closeBtn, cats, list, detail };
}

export function renderTemplateList({
  container,
  items,
  selectedId,
  isUseMode,
  onSelect,
  onEdit,
  onExport,
  onDelete,
}) {
  container.textContent = '';
  if (!items.length) {
    container.appendChild(node('div', 'tpl-list-empty', t('tplCenter.emptyList')));
    return;
  }

  for (const tpl of items) {
    const active = tpl.id === selectedId && isUseMode;
    const card = node('div', 'tpl-card' + (active ? ' active' : ''));
    card.dataset.tplId = tpl.id;
    card.dataset.tplBuiltin = String(Boolean(tpl.builtin));

    const mainBtn = btnNode('tpl-card-main', '', () => onSelect(tpl));
    mainBtn.setAttribute('role', 'option');
    mainBtn.setAttribute('aria-selected', String(active));

    const top = node('div', 'tpl-card-top');
    top.append(
      node('span', 'tpl-card-name', tpl.name || ''),
      node('span', 'tpl-badge ' + (tpl.builtin ? 'is-builtin' : 'is-custom'),
        tpl.builtin ? t('tplCenter.badgeBuiltin') : t('tplCenter.badgeCustom')),
    );
    const meta = node('div', 'tpl-card-meta');
    meta.appendChild(node('span', 'tpl-card-cat', categoryLabel(tpl.category)));
    mainBtn.append(top, node('span', 'tpl-card-desc', tpl.description || ''), meta);
    card.appendChild(mainBtn);

    if (!tpl.builtin) {
      const actions = node('div', 'tpl-card-actions');
      actions.append(
        makeCardTool('i-edit', t('tplCenter.editBtn'), 'edit', false, () => onEdit(tpl)),
        makeCardTool('i-download', t('tplCenter.exportBtn'), 'export', false, () => onExport(tpl)),
        makeCardTool('i-trash', t('tplCenter.deleteBtn'), 'delete', true, () => onDelete(tpl)),
      );
      card.appendChild(actions);
    }
    container.appendChild(card);
  }
}

export function renderTemplateUsePane({
  container,
  tpl,
  varValues,
  onVarChange,
  computeRender,
  onCreateDoc,
  onInsertCurrent,
}) {
  container.textContent = '';

  const head = node('div', 'tpl-detail-head');
  const titleRow = node('div', 'tpl-detail-title-row');
  titleRow.append(
    node('h3', 'tpl-detail-title', tpl.name || ''),
    node('span', 'tpl-badge ' + (tpl.builtin ? 'is-builtin' : 'is-custom'),
      tpl.builtin ? t('tplCenter.badgeBuiltin') : t('tplCenter.badgeCustom')),
  );
  head.appendChild(titleRow);
  if (tpl.description) head.appendChild(node('p', 'tpl-detail-desc', tpl.description));
  if (Array.isArray(tpl.tags) && tpl.tags.length) {
    const tagsRow = node('div', 'tpl-detail-tags');
    for (const tag of tpl.tags) tagsRow.appendChild(node('span', 'tpl-tag', `#${tag}`));
    head.appendChild(tagsRow);
  }

  const scroll = node('div', 'tpl-detail-scroll');
  const varsBox = node('div', 'tpl-vars-box');
  varsBox.appendChild(node('div', 'tpl-section-label', t('tplCenter.varsTitle')));

  const filenameBar = node('div', 'tpl-filename-bar');
  const fnVal = node('span', 'tpl-filename-value');
  fnVal.dataset.tplFilename = 'true';
  filenameBar.append(node('span', '', t('tplCenter.targetFilename')), fnVal);

  const previewSec = node('div', 'tpl-preview-section');
  const previewFrame = node('div', 'tpl-preview-frame');
  const previewBody = node('div', 'markdown-body tpl-preview-body');
  previewBody.dataset.tplPreview = 'true';
  previewBody.addEventListener('click', (e) => { if (e.target?.closest('a')) e.preventDefault(); });
  previewFrame.appendChild(previewBody);
  previewSec.append(node('div', 'tpl-section-label', t('tplCenter.previewTitle')), previewFrame);

  const updateLivePreview = () => {
    const rendered = computeRender();
    fnVal.textContent = rendered.suggestedFilename;
    renderMarkdownSafely(previewBody, rendered.content);
  };

  const vars = collectTemplateVariables(tpl);
  if (!vars.length) {
    varsBox.appendChild(node('div', 'tpl-vars-empty', t('tplCenter.varsEmpty')));
  } else {
    const grid = node('div', 'tpl-vars-grid');
    for (const v of vars) {
      const field = node('label', 'tpl-field');
      const lbl = node('span', 'tpl-field-label');
      lbl.append(
        node('span', '', VAR_LABEL_KEYS[v.name] ? t(VAR_LABEL_KEYS[v.name]) : v.name),
        node('span', 'tpl-field-token', `{{${v.name}}}`),
      );
      const input = node('input', 'tpl-input');
      input.type = 'text';
      input.dataset.tplVar = v.name;
      input.placeholder = t('tplCenter.varPlaceholder', { name: v.name });
      input.value = varValues[v.name] ?? '';
      input.addEventListener('input', () => {
        onVarChange(v.name, input.value);
        updateLivePreview();
      });
      field.append(lbl, input);
      grid.appendChild(field);
    }
    varsBox.appendChild(grid);
  }

  varsBox.appendChild(filenameBar);
  scroll.append(varsBox, previewSec);

  const foot = node('div', 'tpl-detail-foot');
  const insertBtn = btnNode('btn ghost', t('tplCenter.insertCurrentBtn'), () => onInsertCurrent(computeRender()));
  insertBtn.dataset.tplAction = 'insert-current';
  const createBtn = btnNode('btn', t('tplCenter.useNewBtn'), () => onCreateDoc(computeRender()));
  createBtn.dataset.tplAction = 'create-doc';
  foot.append(insertBtn, createBtn);

  container.append(head, scroll, foot);
  updateLivePreview();
}

export function renderTemplateEditorForm({ container, mode, draft, onDraftChange, onCancel, onSave }) {
  container.textContent = '';

  const head = node('div', 'tpl-detail-head');
  const titleText = mode === 'edit'
    ? t('tplCenter.formEditTitle')
    : mode === 'save-current'
      ? t('tplCenter.formSaveCurrentTitle')
      : t('tplCenter.formCreateTitle');
  const titleRow = node('div', 'tpl-detail-title-row');
  titleRow.appendChild(node('h3', 'tpl-detail-title', titleText));
  head.appendChild(titleRow);

  const form = node('form', 'tpl-detail-scroll');
  form.noValidate = true;

  const makeInput = (field, maxLen, placeholder, value) => {
    const inp = node('input', 'tpl-input');
    inp.type = 'text';
    inp.dataset.tplField = field;
    inp.maxLength = maxLen;
    inp.placeholder = placeholder;
    inp.value = value || '';
    return inp;
  };

  const nameInput = makeInput('name', 40, t('tplCenter.fieldNamePlaceholder'), draft.name);
  const descInput = makeInput('description', 160, t('tplCenter.fieldDescPlaceholder'), draft.description);
  const fileInput = makeInput('defaultFileName', 80, t('tplCenter.fieldFilenamePlaceholder'), draft.defaultFileName);

  const catSelect = node('select', 'tpl-select');
  catSelect.dataset.tplField = 'category';
  for (const cat of EDITABLE_CATEGORIES) {
    const opt = node('option', '', categoryLabel(cat));
    opt.value = cat;
    catSelect.appendChild(opt);
  }
  catSelect.value = EDITABLE_CATEGORIES.includes(draft.category) ? draft.category : 'custom';

  const grid = node('div', 'tpl-form-grid');
  grid.append(
    makeField(t('tplCenter.fieldName'), nameInput),
    makeField(t('tplCenter.fieldCategory'), catSelect),
    makeField(t('tplCenter.fieldDesc'), descInput),
    makeField(t('tplCenter.fieldFilename'), fileInput),
  );

  const contentArea = node('textarea', 'tpl-textarea');
  contentArea.dataset.tplField = 'content';
  contentArea.placeholder = t('tplCenter.fieldContentPlaceholder');
  contentArea.value = draft.content || '';
  contentArea.spellcheck = false;

  const chipsRow = node('div', 'tpl-chips-row');
  chipsRow.appendChild(node('span', 'tpl-chips-label', t('tplCenter.quickVarsLabel')));
  for (const token of QUICK_VAR_CHIPS) {
    const chip = btnNode('tpl-var-chip', token, () => insertTokenAtCursor(contentArea, token));
    chip.dataset.tplVarChip = token;
    chipsRow.appendChild(chip);
  }

  const errorBox = node('div', 'tpl-form-error');
  errorBox.setAttribute('role', 'alert');

  const syncDraft = () => {
    errorBox.textContent = '';
    onDraftChange?.({
      ...draft,
      name: nameInput.value,
      category: catSelect.value,
      description: descInput.value,
      defaultFileName: fileInput.value,
      content: contentArea.value,
    });
  };
  for (const ctrl of [nameInput, descInput, fileInput, contentArea]) ctrl.addEventListener('input', syncDraft);
  catSelect.addEventListener('change', syncDraft);

  form.append(grid, chipsRow, makeField(t('tplCenter.fieldContent'), contentArea), errorBox);

  const submit = () => {
    const candidate = {
      name: nameInput.value.trim(),
      category: catSelect.value,
      description: descInput.value.trim(),
      defaultFileName: fileInput.value.trim(),
      content: contentArea.value,
      tags: Array.isArray(draft.tags) ? draft.tags : [],
    };
    const checked = validateTemplate(candidate);
    if (!checked.ok) {
      errorBox.textContent = checked.error || t('tplCenter.saveFail', { reason: '' });
      if (!candidate.name) nameInput.focus();
      else if (!candidate.content.trim()) contentArea.focus();
      return;
    }
    const err = onSave?.(checked.value);
    if (typeof err === 'string' && err) errorBox.textContent = err;
  };

  const foot = node('div', 'tpl-detail-foot');
  const cancelBtn = btnNode('btn ghost', t('tplCenter.formCancel'), () => onCancel?.());
  cancelBtn.dataset.tplFormAction = 'cancel';
  const saveBtn = btnNode('btn', t('tplCenter.formSave'), submit);
  saveBtn.dataset.tplFormAction = 'save';
  foot.append(cancelBtn, saveBtn);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });

  container.append(head, form, foot);
  return { focusFirst: () => nameInput.focus() };
}
