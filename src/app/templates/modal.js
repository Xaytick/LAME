// Document Template Center Modal: browse, search, variable fill, live preview & custom template CRUD.
import { isTauri } from '@tauri-apps/api/core';
import {
  TEMPLATE_CATEGORIES,
  extractTemplateVariables,
  renderTemplate,
  validateTemplate,
  sanitizeTemplateFilename,
} from './schema.js';
import { getBuiltinTemplates } from './presets.js';
import { createTemplateStore } from './store.js';
import {
  btnNode,
  buildTemplateModalShell,
  categoryLabel,
  collectTemplateVariables,
  node,
  renderTemplateEditorForm,
  renderTemplateList,
  renderTemplateUsePane,
  svgIcon,
} from './editor-form.js';
import { t, locale } from '../i18n.js';
import { choiceDialog, toast } from '../ui.js';
import { pickSavePath, writeFile, describeError } from '../ipc.js';

const PREFILL_BUILTIN_VARS = new Set(['date', 'datetime', 'weekday', 'workspace']);

function workspaceBasename(ws) {
  if (!ws || typeof ws !== 'string') return '';
  const parts = ws.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

async function exportTemplateJsonFile(tpl, payload) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  const safeBase = sanitizeTemplateFilename(tpl.name || 'template').replace(/\.md$/i, '');
  const filename = `lame-template-${safeBase}.json`;
  if (isTauri()) {
    const dest = await pickSavePath(filename, [{ name: 'JSON', extensions: ['json'] }]);
    if (!dest) return false;
    await writeFile(dest, json);
    return true;
  }
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = node('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function createTemplateCenter({
  el,
  getWorkspace,
  getCurrentDoc,
  onCreateDocument,
  onInsertIntoDocument,
} = {}) {
  let category = 'all';
  let query = '';
  let selectedId = null;
  let rightMode = 'use';
  let editingId = null;
  let formDraft = null;
  let varValues = {};
  let templates = [];
  let prevFocus = null;
  let refs = null;

  const getStore = () => createTemplateStore(getWorkspace?.() || '');
  const currentTemplate = () => templates.find((item) => item.id === selectedId) || null;
  const isOpen = () => Boolean(el && !el.classList.contains('hidden'));

  function buildRenderCtx(tpl, extra = {}) {
    return {
      now: new Date(),
      lang: locale(),
      workspaceName: workspaceBasename(getWorkspace?.()),
      title: tpl?.name || '',
      filename: tpl?.defaultFileName || '',
      ...extra,
    };
  }

  function loadTemplates() {
    const builtins = getBuiltinTemplates(locale()) || [];
    const res = getStore().listCustom();
    let custom = [];
    if (res && res.ok && Array.isArray(res.value)) custom = res.value;
    else if (res && res.error) toast(t('tplCenter.loadFail', { reason: res.error }), { error: true });
    templates = [
      ...builtins.map((item) => ({ ...item, builtin: true })),
      ...custom.map((item) => ({ ...item, builtin: false })),
    ];
  }

  function filteredTemplates() {
    const q = query.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (category === 'custom' ? tpl.builtin : (category !== 'all' && tpl.category !== category)) return false;
      if (!q) return true;
      const hay = [tpl.name || '', tpl.description || '', ...(Array.isArray(tpl.tags) ? tpl.tags : [])].join(' ');
      return hay.toLowerCase().includes(q);
    });
  }

  function initVarsForTemplate(tpl) {
    varValues = {};
    if (!tpl) return;
    const ctx = buildRenderCtx(tpl);
    for (const v of collectTemplateVariables(tpl)) {
      varValues[v.name] = PREFILL_BUILTIN_VARS.has(v.name)
        ? renderTemplate(`{{${v.name}}}`, {}, ctx).content
        : (v.defaultValue || '');
    }
  }

  function renderResultFor(tpl) {
    const effective = {};
    for (const [k, v] of Object.entries(varValues)) {
      if (k === 'title' && !String(v).trim()) continue;
      effective[k] = v;
    }
    const ctx = buildRenderCtx(tpl, {
      title: (varValues.title && String(varValues.title).trim()) || tpl.name || '',
    });
    const out = renderTemplate(tpl.content || '', effective, ctx);
    const suggested = sanitizeTemplateFilename(out.suggestedFilename || `${ctx.title || tpl.name || 'untitled'}.md`);
    return { content: out.content, suggestedFilename: suggested, title: ctx.title };
  }

  function buildShell() {
    if (!el) return;
    refs = buildTemplateModalShell({
      el,
      onSearch: (val) => {
        query = val;
        renderList();
        if (rightMode === 'use') ensureValidSelection();
      },
      onImportFile: handleImportFile,
      onSaveCurrent: () => startSaveCurrentMode(),
      onNew: () => startCreateMode(),
      onClose: () => close(),
    });
  }

  function updateStaticChrome() {
    if (!refs) return;
    refs.titleEl.textContent = t('tplCenter.title');
    refs.searchInput.placeholder = t('tplCenter.searchPlaceholder');
    refs.searchInput.setAttribute('aria-label', t('tplCenter.searchPlaceholder'));
    refs.importBtn.textContent = t('tplCenter.importBtn');
    refs.saveCurrentBtn.textContent = t('tplCenter.saveCurrent');
    refs.newBtn.textContent = '';
    refs.newBtn.append(svgIcon('i-plus'), document.createTextNode(t('tplCenter.newBtn')));
    refs.closeBtn.title = t('tplCenter.close');
    refs.closeBtn.setAttribute('aria-label', t('tplCenter.close'));
    renderCategories();
  }

  function renderCategories() {
    if (!refs) return;
    refs.cats.textContent = '';
    for (const cat of TEMPLATE_CATEGORIES) {
      const btn = btnNode('tpl-cat-pill' + (cat === category ? ' active' : ''), categoryLabel(cat), () => {
        category = cat;
        renderCategories();
        renderList();
        if (rightMode === 'use') ensureValidSelection();
      });
      btn.dataset.cat = cat;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(cat === category));
      refs.cats.appendChild(btn);
    }
  }

  function renderList() {
    if (!refs) return;
    renderTemplateList({
      container: refs.list,
      items: filteredTemplates(),
      selectedId,
      isUseMode: rightMode === 'use',
      onSelect: (tpl) => {
        selectedId = tpl.id;
        rightMode = 'use';
        editingId = null;
        formDraft = null;
        initVarsForTemplate(tpl);
        renderList();
        renderDetail();
      },
      onEdit: startEditMode,
      onExport: handleExport,
      onDelete: handleDelete,
    });
  }

  function ensureValidSelection() {
    const items = filteredTemplates();
    if (!items.length) {
      selectedId = null;
      renderDetail();
      return;
    }
    if (!items.some((item) => item.id === selectedId)) {
      selectedId = items[0].id;
      initVarsForTemplate(items[0]);
      renderList();
      renderDetail();
    }
  }

  function renderDetail() {
    if (!refs) return null;
    if (rightMode !== 'use') {
      return renderTemplateEditorForm({
        container: refs.detail,
        mode: rightMode,
        draft: formDraft || { name: '', category: 'custom', description: '', defaultFileName: '{{date}}-{{title}}.md', content: '' },
        onDraftChange: (next) => { formDraft = next; },
        onCancel: () => {
          rightMode = 'use';
          editingId = null;
          formDraft = null;
          renderList();
          renderDetail();
        },
        onSave: handleSaveForm,
      });
    }

    const tpl = currentTemplate();
    if (!tpl) {
      refs.detail.textContent = '';
      refs.detail.appendChild(node('div', 'tpl-empty-detail', t('tplCenter.emptySelect')));
      return null;
    }

    renderTemplateUsePane({
      container: refs.detail,
      tpl,
      varValues,
      onVarChange: (name, val) => { varValues[name] = val; },
      computeRender: () => renderResultFor(tpl),
      onCreateDoc: (rendered) => {
        onCreateDocument?.({ title: rendered.title, filename: rendered.suggestedFilename, content: rendered.content });
        toast(t('tplCenter.createdDoc', { name: tpl.name }));
        close();
      },
      onInsertCurrent: (rendered) => {
        onInsertIntoDocument?.(rendered.content);
        toast(t('tplCenter.insertedDoc', { name: tpl.name }));
        close();
      },
    });
    return null;
  }

  function enterFormMode(mode, id, draft) {
    rightMode = mode;
    editingId = id;
    formDraft = draft;
    renderList();
    renderDetail()?.focusFirst?.();
  }

  function startCreateMode() {
    enterFormMode('create', null, {
      name: '',
      category: 'custom',
      description: '',
      defaultFileName: '{{date}}-{{title}}.md',
      content: '# {{title}}\n\n- Date: {{date}}\n\n',
      tags: [],
    });
  }

  function startEditMode(tpl) {
    enterFormMode('edit', tpl.id, {
      name: tpl.name || '',
      category: tpl.category || 'custom',
      description: tpl.description || '',
      defaultFileName: tpl.defaultFileName || '',
      content: tpl.content || '',
      tags: Array.isArray(tpl.tags) ? [...tpl.tags] : [],
    });
  }

  function startSaveCurrentMode() {
    const doc = getCurrentDoc?.();
    if (!doc || typeof doc.content !== 'string') {
      toast(t('tplCenter.noCurrentDoc'), { error: true });
      return false;
    }
    const baseName = String(doc.name || '').replace(/\.(md|markdown|mdown|mkd|txt)$/i, '').trim().slice(0, 40);
    const hasVars = extractTemplateVariables(doc.content).length > 0;
    enterFormMode('save-current', null, {
      name: baseName,
      category: 'custom',
      description: '',
      defaultFileName: doc.name ? sanitizeTemplateFilename(doc.name) : (hasVars ? '{{date}}-{{title}}.md' : 'untitled.md'),
      content: doc.content,
      tags: [],
    });
    return true;
  }

  function selectSavedTemplate(saved) {
    rightMode = 'use';
    editingId = null;
    formDraft = null;
    loadTemplates();
    if (category !== 'all' && category !== 'custom' && category !== saved.category) {
      category = 'all';
      renderCategories();
    }
    selectedId = saved.id;
    initVarsForTemplate(saved);
    renderList();
    renderDetail();
  }

  function handleSaveForm(validData) {
    const checked = validateTemplate(validData);
    if (!checked.ok) return checked.error;
    const store = getStore();
    const res = editingId ? store.updateCustom(editingId, checked.value) : store.saveCustom(checked.value);
    if (!res || !res.ok) {
      const msg = t('tplCenter.saveFail', { reason: (res && res.error) || 'Unknown error' });
      toast(msg, { error: true });
      return msg;
    }
    selectSavedTemplate(res.value);
    toast(t('tplCenter.saved', { name: res.value.name }));
    return null;
  }

  async function handleExport(tpl) {
    try {
      const res = getStore().exportTemplate(tpl.id);
      if (!res || !res.ok) {
        toast(t('tplCenter.exportFail', { reason: (res && res.error) || '' }), { error: true });
        return;
      }
      if (await exportTemplateJsonFile(tpl, res.json || res.value)) {
        toast(t('tplCenter.exported', { name: tpl.name }));
      }
    } catch (err) {
      toast(t('tplCenter.exportFail', { reason: describeError(err) }), { error: true });
    }
  }

  async function handleImportFile() {
    const file = refs?.importInput?.files?.[0];
    if (!file) return;
    refs.importInput.value = '';
    try {
      const res = getStore().importTemplate(await file.text());
      if (!res || !res.ok) {
        toast(t('tplCenter.importFail', { reason: (res && res.error) || '' }), { error: true });
        return;
      }
      selectSavedTemplate(res.value);
      toast(t('tplCenter.imported', { name: res.value.name }));
    } catch (err) {
      toast(t('tplCenter.importFail', { reason: describeError(err) }), { error: true });
    }
  }

  async function handleDelete(tpl) {
    const answer = await choiceDialog({
      title: t('tplCenter.deleteTitle'),
      message: t('tplCenter.deleteConfirm', { name: tpl.name }),
      buttons: [
        { id: 'cancel', label: t('cancel'), variant: 'ghost' },
        { id: 'delete', label: t('delete'), variant: 'danger' },
      ],
    });
    if (answer !== 'delete') return;
    const res = getStore().deleteCustom(tpl.id);
    if (!res || !res.ok) {
      toast(t('tplCenter.deleteFail', { reason: (res && res.error) || '' }), { error: true });
      return;
    }
    if (editingId === tpl.id) {
      rightMode = 'use';
      editingId = null;
      formDraft = null;
    }
    loadTemplates();
    renderList();
    if (rightMode === 'use') ensureValidSelection();
    toast(t('tplCenter.deleted', { name: tpl.name }));
  }

  function close() {
    if (!isOpen()) return;
    el.classList.add('hidden');
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) prevFocus.focus();
    prevFocus = null;
  }

  function refresh() {
    if (!refs) buildShell();
    loadTemplates();
    updateStaticChrome();
    if (refs) refs.searchInput.value = query;
    renderList();
    if (rightMode === 'use' && !currentTemplate()) ensureValidSelection();
    else renderDetail();
  }

  function open({ mode = 'browse' } = {}) {
    if (!el) return;
    if (!isOpen()) prevFocus = document.activeElement;
    if (!refs) buildShell();
    loadTemplates();
    updateStaticChrome();
    refs.searchInput.value = query;
    el.classList.remove('hidden');

    if (mode === 'save-current' && startSaveCurrentMode()) return;
    rightMode = 'use';
    editingId = null;
    formDraft = null;
    const visible = filteredTemplates();
    if (!selectedId || !visible.some((item) => item.id === selectedId)) {
      selectedId = visible[0]?.id || null;
    }
    if (selectedId) initVarsForTemplate(currentTemplate());
    renderList();
    renderDetail();
    refs.searchInput.focus();
  }

  if (el) {
    el.addEventListener('pointerdown', (e) => {
      if (e.target === el) close();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (!isOpen() || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && !document.querySelector('.prompt-overlay')) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  document.addEventListener('languagechange', () => {
    if (!refs) return;
    const prevSelected = selectedId;
    const prevVars = { ...varValues };
    loadTemplates();
    updateStaticChrome();
    if (rightMode === 'use' && prevSelected) {
      const tpl = templates.find((item) => item.id === prevSelected);
      if (tpl) {
        initVarsForTemplate(tpl);
        for (const [k, v] of Object.entries(prevVars)) {
          if (!PREFILL_BUILTIN_VARS.has(k) && v) varValues[k] = v;
        }
      }
    }
    renderList();
    renderDetail();
  });

  return { open, close, isOpen, refresh };
}
