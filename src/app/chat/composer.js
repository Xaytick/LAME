// 输入区与上下文控制模块：输入框自适应高度、历史召回、模型切换、上下文/联网开关、模板菜单与 @ 引用。
import * as ipc from '../ipc.js';
import { prefs } from '../store.js';
import { showMenu, toast } from '../ui.js';
import { getEditTemplates, getChatTemplates, chatTemplateById } from '../edit-templates.js';
import { getModels, onModelsChange } from '../model-list.js';
import { estimateTokens } from '../token-budget.js';
import { buildContext } from '../context-builder.js';
import { t as tr } from '../i18n.js';
import {
  CONTEXT_MODE_KEY,
  WEB_SEARCH_KEY,
  INPUT_HISTORY_KEY,
  load,
  save,
  buildDocEstimateKey,
} from './stream-utils.js';

function listEditTemplatesSafe() {
  return typeof getEditTemplates === 'function' ? getEditTemplates() : [];
}

function listChatTemplatesSafe() {
  return typeof getChatTemplates === 'function' ? getChatTemplates() : [];
}

function sendIcon(name) {
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#${name}" /></svg>`;
}

export function createComposer({
  dom,
  editor,
  resolveEditor,
  getContext,
  getWorkspace,
  openSettings,
  agentEdit,
  knowledgeService,
  svgEl,
  getAttachments,
  addPaths,
  ensureSession,
  setOpen,
  isBusy,
  getStreamRequestId,
  onSend,
  onCancelStream,
  skillsUi,
}) {
  const {
    emptyEl,
    inputEl,
    contextBtn,
    webBtn,
    sendBtn,
    hintEl,
    modelSel,
    chatTemplatesBtn,
    chatEditBtn,
  } = dom;

  // 上下文模式：doc=整篇文档 | selection=仅选区 | off=不带文档（附件仍发送）
  let contextMode = load(CONTEXT_MODE_KEY, 'doc');
  if (!['doc', 'selection', 'off'].includes(contextMode)) contextMode = 'doc';

  // 联网搜索开关（写作/查证事实时让模型联网并标注来源）
  let webSearch = !!load(WEB_SEARCH_KEY, false);

  // 输入历史（按工作区隔离，↑/↓ 召回）
  let inputHistory = load(INPUT_HISTORY_KEY, []) || [];
  let historyCursor = -1;
  let inputDraft = '';
  let activeModel = '';
  let sendHintTimer = null;
  let cachedDocEstimate = { key: '', est: 0 };
  let lastAtPos = -1;

  function pushInputHistory(text) {
    const t = String(text || '').trim();
    if (!t || inputHistory[inputHistory.length - 1] === t) return;
    inputHistory.push(t);
    if (inputHistory.length > 60) inputHistory = inputHistory.slice(-60);
    save(INPUT_HISTORY_KEY, inputHistory);
  }

  function resetHistoryCursor() {
    historyCursor = -1;
  }

  function historyPrev(currentVal = '') {
    if (!inputHistory.length) return null;
    if (historyCursor < 0) {
      inputDraft = String(currentVal || '');
      historyCursor = inputHistory.length;
    }
    if (historyCursor > 0) historyCursor--;
    return inputHistory[historyCursor] ?? null;
  }

  function historyNext() {
    if (historyCursor < 0) return null;
    if (historyCursor >= inputHistory.length - 1) {
      historyCursor = -1;
      const draft = inputDraft;
      inputDraft = '';
      return draft;
    }
    historyCursor++;
    return inputHistory[historyCursor] ?? null;
  }

  function autoGrowInput() {
    if (!inputEl) return;
    const maxH = 160;
    inputEl.style.height = 'auto';
    const next = Math.min(maxH, Math.max(38, inputEl.scrollHeight || 38));
    inputEl.style.height = `${next}px`;
    inputEl.style.overflowY = (inputEl.scrollHeight || 0) > maxH ? 'auto' : 'hidden';
  }

  function buildContextMessage(attList = getAttachments(), knowledgeHits = [], rawHistory = [], userQuery = '') {
    const ctx = contextMode === 'off' ? null : getContext();
    let currentDoc = null;
    let selection = null;
    if (ctx) {
      const cm = editor.cm;
      const docStr = String(ctx.doc || cm.getValue());
      const hasSel = cm.somethingSelected();
      const onlySel = contextMode === 'selection' && hasSel;
      const a = cm.getCursor('from');
      const b = cm.getCursor('to');
      const headCursor = cm.getCursor('head') || a;
      const cursorLine = Math.max(1, (headCursor ? headCursor.line : 0) + 1);
      currentDoc = { path: ctx.path, name: ctx.name, doc: docStr, cursorLine };
      if (onlySel) {
        selection = {
          onlySelection: true,
          fromLine: Math.min(a.line, b.line) + 1,
          toLine: Math.max(a.line, b.line) + 1,
          cursorLine,
        };
      } else if (hasSel) {
        selection = {
          onlySelection: false,
          fromLine: Math.min(a.line, b.line) + 1,
          toLine: Math.max(a.line, b.line) + 1,
          cursorLine,
        };
      }
    }
    const viewModeName = { editor: '源码', split: '分屏', preview: '预览（所见即所得）' }[prefs.viewMode] || '分屏';
    return buildContext({
      currentDoc,
      selection,
      attachments: attList,
      history: rawHistory,
      knowledgeHits,
      viewModeName,
      query: userQuery,
    });
  }

  async function applyModel(name) {
    const clean = String(name || '').trim();
    if (!clean) return;
    try {
      const cfg = await ipc.aiConfigGet();
      await ipc.aiConfigSet({
        provider: cfg.provider || 'custom',
        baseUrl: cfg.base_url || '',
        model: clean,
        apiKey: null,
        temperature: cfg.temperature ?? 0.3,
        maxTokens: cfg.max_tokens ?? 4096,
        extraBody: cfg.extra_body || '{}',
        skipTemperature: !!cfg.skip_temperature,
      });
      activeModel = clean;
      if (knowledgeService && knowledgeService.getSelectedIds().length) {
        toast(tr('chat.kbModelChanged', { m: clean }), { duration: 4000 });
      } else {
        toast(tr('chat.modelSwitched', { m: clean }));
      }
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function renderModels() {
    const cfg = await ipc.aiConfigGet().catch(() => ({}));
    activeModel = cfg.model || activeModel || '';
    const list = getModels();
    if (activeModel && !list.includes(activeModel)) list.unshift(activeModel);
    modelSel.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = tr('chat.noModel');
      modelSel.appendChild(empty);
    }
    list.forEach((name) => {
      const o = document.createElement('option');
      o.value = name;
      o.textContent = name;
      modelSel.appendChild(o);
    });
    const add = document.createElement('option');
    add.value = '__add__';
    add.textContent = tr('chat.addModel');
    modelSel.appendChild(add);
    modelSel.value = activeModel || (list[0] || '');
  }

  function refreshTokenHintNow() {
    if (isBusy()) return;
    const ctx = contextMode === 'off' ? null : getContext();
    const cm = editor && editor.cm ? editor.cm : null;
    const docStr = ctx ? String(ctx.doc || (cm ? cm.getValue() : '')) : '';
    const hasSel = Boolean(ctx && cm && typeof cm.somethingSelected === 'function' && cm.somethingSelected());
    const a = hasSel && typeof cm.getCursor === 'function' ? cm.getCursor('from') : null;
    const b = hasSel && typeof cm.getCursor === 'function' ? cm.getCursor('to') : null;
    const headCur = ctx && cm && typeof cm.getCursor === 'function' ? (cm.getCursor('head') || a) : null;
    const selFromLine = a && b ? Math.min(a.line, b.line) + 1 : 0;
    const selToLine = a && b ? Math.max(a.line, b.line) + 1 : 0;
    const selLen = hasSel && typeof cm.getSelection === 'function' ? String(cm.getSelection() || '').length : 0;
    const cursorLine = headCur ? headCur.line + 1 : 0;
    const currentAttachments = getAttachments();
    const docKey = buildDocEstimateKey({
      contextMode,
      docStr,
      hasSel,
      selFromLine,
      selToLine,
      selLen,
      cursorLine,
      attachments: currentAttachments,
    });
    let baseEst = cachedDocEstimate.est;
    if (cachedDocEstimate.key !== docKey) {
      const built = buildContextMessage(currentAttachments);
      baseEst = built.ctxText ? estimateTokens(built.ctxText) : 0;
      cachedDocEstimate = { key: docKey, est: baseEst };
    }
    const inputVal = inputEl.value || '';
    const inputEst = inputVal ? estimateTokens(inputVal) : 0;
    let hintText = tr('chat.sendHint', { est: baseEst + inputEst });
    if (prefs.chatEnterToSend) {
      hintText = hintText.replace('⌘↵', '↵');
    }
    hintEl.textContent = hintText;
  }

  function updateSendState({ deferHint = false } = {}) {
    const hasText = !!inputEl.value.trim();
    if (isBusy()) {
      clearTimeout(sendHintTimer);
      sendBtn.disabled = false;
      sendBtn.innerHTML = `${sendIcon('i-close')} ` + tr('stop');
      hintEl.textContent = getStreamRequestId() ? tr('chat.generatingStop') : tr('chat.waiting');
      return;
    }
    sendBtn.disabled = !hasText;
    sendBtn.innerHTML = `${sendIcon('i-send')} ` + tr('send');
    if (deferHint) {
      clearTimeout(sendHintTimer);
      sendHintTimer = setTimeout(refreshTokenHintNow, 100);
    } else {
      clearTimeout(sendHintTimer);
      refreshTokenHintNow();
    }
  }

  function fillPrompt(text) {
    inputEl.value = text || '';
    autoGrowInput();
    inputEl.focus();
    updateSendState();
  }

  function askWithSelection(optsOrPrompt = {}, maybeOpts = {}) {
    let text = '';
    let prompt = '';
    let autoSend = false;
    if (typeof optsOrPrompt === 'string') {
      prompt = optsOrPrompt;
      text = String(maybeOpts?.text || '');
      autoSend = Boolean(maybeOpts?.autoSend);
    } else if (optsOrPrompt && typeof optsOrPrompt === 'object') {
      text = String(optsOrPrompt.text || '');
      prompt = String(optsOrPrompt.prompt || '');
      autoSend = Boolean(optsOrPrompt.autoSend);
    }
    setOpen(true);
    ensureSession();
    const ed = resolveEditor();
    const hasLiveSel = Boolean(ed && ed.cm && typeof ed.cm.somethingSelected === 'function' && ed.cm.somethingSelected());
    if (hasLiveSel) {
      setContextMode('selection');
    }
    let composed = prompt.trim();
    if (text.trim() && !hasLiveSel) {
      const quoted = text.trim().split('\n').map((l) => `> ${l}`).join('\n');
      composed = composed ? `${composed}\n\n${quoted}` : `${quoted}\n\n`;
    }
    if (composed) {
      inputEl.value = composed;
      autoGrowInput();
      updateSendState();
    }
    if (autoSend && inputEl.value.trim() && !isBusy()) {
      onSend();
    } else {
      setTimeout(() => {
        inputEl.focus();
        const end = inputEl.value.length;
        inputEl.setSelectionRange(end, end);
      }, 40);
    }
  }

  function showEditTemplates(anchor) {
    showMenu(anchor, [
      ...listEditTemplatesSafe().map((t) => ({
        label: `${t.label} · ${t.hint}`,
        onClick: () => agentEdit.open(t.id, { source: 'agent' }),
      })),
      { sep: true },
      { title: tr('chat.tplHint1') },
    ]);
  }

  function showTemplates(anchor) {
    showMenu(anchor, [
      ...listChatTemplatesSafe().map((t) => ({
        label: t.label,
        onClick: () => fillPrompt(t.prompt),
      })),
      { sep: true },
      { title: tr('chat.tplHint2') },
    ]);
  }

  function updateContextChip() {
    contextBtn.classList.toggle('on', contextMode !== 'off');
    const labels = { doc: tr('chat.ctxDoc'), selection: tr('chat.ctxSel'), off: tr('chat.ctxOff') };
    contextBtn.textContent = tr('chat.ctxButton', { m: labels[contextMode] || labels.doc });
    contextBtn.title = tr('chat.ctxHint');
  }

  function setContextMode(mode) {
    if (!['doc', 'selection', 'off'].includes(mode)) return;
    contextMode = mode;
    save(CONTEXT_MODE_KEY, mode);
    updateContextChip();
    updateSendState();
  }

  function updateWebChip() {
    if (!webBtn) return;
    webBtn.classList.toggle('on', webSearch);
    webBtn.innerHTML = '';
    webBtn.append(svgEl('i-globe'), document.createTextNode(tr('chat.webSearch')));
    webBtn.setAttribute('aria-pressed', String(webSearch));
    webBtn.title = tr('chat.webSearchHint');
  }

  function toggleWebSearch() {
    webSearch = !webSearch;
    save(WEB_SEARCH_KEY, webSearch);
    updateWebChip();
    toast(tr(webSearch ? 'chat.webOn' : 'chat.webOff'));
  }

  /** 输入 @ 时列出工作区 Markdown 文件供引用，选中后作为附件加入。 */
  async function handleAtMention() {
    const ws = getWorkspace();
    if (!ws || ws === '__global__') return false;
    try {
      const root = await ipc.listDir(ws);
      const files = (root.entries || root || [])
        .filter((e) => !e.is_dir && /\.(md|markdown|txt)$/i.test(e.name))
        .slice(0, 60);
      if (!files.length) return false;
      showMenu(inputEl, files.map((f) => ({
        label: f.name,
        hint: '@引用',
        onClick: () => {
          // 把 @文件名 插到光标处，并把文件作为附件加入
          const pos = inputEl.selectionStart;
          const before = inputEl.value.slice(0, pos).replace(/@[^@\s]*$/, '');
          inputEl.value = before + '@' + f.name + ' ' + inputEl.value.slice(pos);
          autoGrowInput();
          inputEl.focus();
          addPaths([f.path]);
        },
      })));
      return true;
    } catch (_) {
      return false;
    }
  }

  // 事件绑定
  if (chatTemplatesBtn) chatTemplatesBtn.addEventListener('click', (e) => showTemplates(e.currentTarget));
  if (chatEditBtn) chatEditBtn.addEventListener('click', (e) => showEditTemplates(e.currentTarget));
  modelSel.addEventListener('change', async () => {
    if (modelSel.value === '__add__') {
      modelSel.value = activeModel || (getModels()[0] || '');
      // 跳到设置里「添加模型」处，统一在设置中维护清单
      openSettings({ focus: 'ai-add-model' });
      return;
    }
    await applyModel(modelSel.value);
  });
  onModelsChange(() => renderModels());
  if (webBtn) webBtn.addEventListener('click', toggleWebSearch);
  if (contextBtn) {
    contextBtn.addEventListener('click', (e) => {
      showMenu(e.currentTarget, [
        { label: tr('chat.ctxDoc'), hint: contextMode === 'doc' ? '✓' : '', onClick: () => setContextMode('doc') },
        { label: tr('chat.ctxSel'), hint: contextMode === 'selection' ? '✓' : '', onClick: () => setContextMode('selection') },
        { sep: true },
        { label: tr('chat.ctxOffFull'), hint: contextMode === 'off' ? '✓' : '', onClick: () => setContextMode('off') },
      ]);
    });
  }

  inputEl.addEventListener('input', () => {
    autoGrowInput();
    updateSendState({ deferHint: true });
  });
  inputEl.addEventListener('input', () => {
    const pos = inputEl.selectionStart;
    const before = inputEl.value.slice(0, pos);
    const at = before.lastIndexOf('@');
    if (at >= 0 && pos - at <= 20 && !/\s/.test(before.slice(at + 1)) && at !== lastAtPos) {
      lastAtPos = at;
      handleAtMention();
    } else if (at < 0 || /\s/.test(before.slice(at + 1))) {
      lastAtPos = -1;
    }
    if (/(?:^|\s)\/([^\s]*)$/.test(before)) {
      skillsUi.handleSlash();
    } else {
      skillsUi.resetSlashSig();
    }
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        onSend();
        return;
      }
      if (prefs.chatEnterToSend && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        onSend();
        return;
      }
    }
    // ↑ 在光标位于首行且无选区时召回上一条输入历史（不干扰多行正常编辑）
    if (e.key === 'ArrowUp' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const pos = inputEl.selectionStart;
      if (pos === inputEl.selectionEnd && (pos === 0 || inputEl.value.lastIndexOf('\n', pos - 1) < 0)) {
        const next = historyPrev(inputEl.value);
        if (next != null) {
          e.preventDefault();
          inputEl.value = next;
          inputEl.setSelectionRange(next.length, next.length);
          autoGrowInput();
          updateSendState({ deferHint: true });
        }
      }
    }
    // ↓ 仅在光标位于末行且处于历史翻阅态时切换下一条历史（不干扰多行正常编辑）
    if (e.key === 'ArrowDown' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const pos = inputEl.selectionStart;
      if (historyCursor >= 0 && pos === inputEl.selectionEnd && inputEl.value.indexOf('\n', pos) < 0) {
        const next = historyNext();
        if (next != null) {
          e.preventDefault();
          inputEl.value = next;
          inputEl.setSelectionRange(next.length, next.length);
          autoGrowInput();
          updateSendState({ deferHint: true });
        }
      }
    }
  });

  sendBtn.addEventListener('click', () => {
    if (isBusy()) {
      onCancelStream();
      return;
    }
    onSend();
  });

  emptyEl.addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-edit-template]');
    if (editBtn) {
      agentEdit.open(editBtn.dataset.editTemplate, { source: 'agent' });
      return;
    }
    const btn = e.target.closest('[data-template]');
    if (!btn) return;
    const tpl = (typeof chatTemplateById === 'function' ? chatTemplateById(btn.dataset.template) : null)
      || listChatTemplatesSafe().find((x) => x.id === btn.dataset.template || x.label === btn.textContent.trim());
    if (tpl) fillPrompt(tpl.prompt);
  });

  return {
    pushInputHistory,
    resetHistoryCursor,
    getContextMode: () => contextMode,
    isWebSearchEnabled: () => webSearch,
    buildContextMessage,
    autoGrowInput,
    updateSendState,
    fillPrompt,
    askWithSelection,
    updateContextChip,
    setContextMode,
    updateWebChip,
    renderModels,
  };
}
