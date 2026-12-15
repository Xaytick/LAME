import { t as tr, locale as uiLocale } from './i18n.js';
// Agent 编辑模板流程。
//
// 这是原「AI 编辑」弹窗的收敛版：动作来自共享编辑模板，参数按模板动态渲染，
// 执行仍走补丁式 agent + 逐块 diff，交互习惯保持不变（先看差异、逐块接受、⌘Z 可撤销）。
import * as ipc from './ipc.js';
import { toast } from './ui.js';
import { runAgent } from './agent.js';
import { getEditTemplates, templateById, defaultParams, buildEditTask } from './edit-templates.js';
import { buildDiffView } from './diff-view.js';
import { buildKnowledgeReference } from './context-builder.js';
import { DEFAULT_KB_BUDGET } from './token-budget.js';

export function createAgentEdit({ editor, onNeedConfig, onVersionRecorded, knowledgeService = null }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('ai-dialog');
  const chipsEl = $('ai-chips');
  const paramsEl = $('ai-params');
  const sourceEl = $('ai-source');
  const scopeEl = $('ai-scope');
  const hintEl = $('ai-hint');
  const diffEl = $('ai-diff');
  const metaEl = $('ai-meta');
  const btnGen = $('ai-generate');
  const btnRegen = $('ai-regen');
  const btnApply = $('ai-apply');
  const btnApplyAll = $('ai-apply-all');
  const btnCancel = $('ai-cancel');

  let template = templateById('polish');
  let params = defaultParams(template);
  let lastSource = 'agent';
  let scope = null;
  let result = null;
  let view = null;
  let busy = false;
  let activeKbOpId = null;
  let generationSeq = 0;

  function renderChips() {
    chipsEl.innerHTML = '';
    for (const t of getEditTemplates()) {
      const b = document.createElement('button');
      b.className = 'chip' + (t.id === template.id ? ' active' : '');
      b.dataset.act = t.id;
      b.textContent = t.label;
      b.title = t.hint || '';
      b.addEventListener('click', () => {
        template = t;
        params = defaultParams(t);
        renderChips();
        renderParams();
        const first = paramsEl.querySelector('input,select,textarea');
        if (first) setTimeout(() => first.focus(), 0);
      });
      chipsEl.appendChild(b);
    }
  }

  function makeControl(p) {
    let control;
    if (p.type === 'select') {
      control = document.createElement('select');
      for (const opt of p.options || []) {
        const o = document.createElement('option');
        // options 支持字符串或 {value,label}：value 保持稳定（供逻辑判断），label 可本地化
        o.value = typeof opt === 'object' ? opt.value : opt;
        o.textContent = typeof opt === 'object' ? opt.label : opt;
        control.appendChild(o);
      }
      const first = (p.options || [])[0];
      control.value = params[p.key] || p.default || (typeof first === 'object' ? first.value : first) || '';
    } else if (p.type === 'textarea') {
      control = document.createElement('textarea');
      control.rows = 2;
      control.value = params[p.key] || '';
      control.placeholder = p.placeholder || '';
    } else {
      control = document.createElement('input');
      control.type = 'text';
      control.value = params[p.key] || '';
      control.placeholder = p.placeholder || '';
      control.spellcheck = false;
    }
    control.addEventListener('input', () => (params[p.key] = control.value));
    control.addEventListener('change', () => (params[p.key] = control.value));
    control.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && p.type !== 'textarea') {
        e.preventDefault();
        generate();
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        generate();
      }
    });
    return control;
  }

  function renderParams() {
    paramsEl.innerHTML = '';
    if (!template.params || !template.params.length) {
      const note = document.createElement('div');
      note.className = 'ai-param-note';
      note.textContent = tr('edit.noParams', { label: template.label, hint: template.hint });
      paramsEl.appendChild(note);
      return;
    }
    for (const p of template.params) {
      const row = document.createElement('div');
      row.className = 'ai-param';
      const label = document.createElement('label');
      label.textContent = p.label + (p.required ? ' *' : '');
      if (p.hint) label.title = p.hint;
      row.appendChild(label);
      row.appendChild(makeControl(p));
      paramsEl.appendChild(row);
    }
  }

  function captureScope() {
    const cm = editor.cm;
    const docText = cm.getValue();
    const docLines = docText.split('\n');
    const hasSel = cm.somethingSelected();

    let fromLine = 1;
    let toLine = docLines.length;
    if (hasSel) {
      const a = cm.getCursor('from');
      const b = cm.getCursor('to');
      fromLine = Math.min(a.line, b.line) + 1;
      toLine = Math.max(a.line, b.line) + 1;
    }

    const baseLines = docLines.slice(fromLine - 1, toLine);
    scope = {
      mode: hasSel ? 'selection' : 'doc',
      isSelection: hasSel,
      fromLine,
      toLine,
      docLines,
      text: baseLines.join('\n'),
      snapshot: docText,
      from: { line: fromLine - 1, ch: 0 },
      to: { line: toLine - 1, ch: (docLines[toLine - 1] || '').length },
    };
    scopeEl.textContent = hasSel
      ? tr('edit.scopeSel', { n: toLine - fromLine + 1 })
      : tr('edit.scopeDoc', { n: docLines.length });
    return scope;
  }

  function setBusy(on) {
    busy = on;
    btnGen.disabled = on;
    btnRegen.disabled = on;
    btnApply.disabled = on;
    btnApplyAll.disabled = on;
  }

  function showHint(text) {
    diffEl.classList.add('hidden');
    hintEl.classList.remove('hidden');
    hintEl.textContent = text;
  }

  function resetResult() {
    result = null;
    view = null;
    metaEl.textContent = '';
    metaEl.classList.remove('error');
    btnApply.classList.add('hidden');
    btnApplyAll.classList.add('hidden');
    btnGen.classList.remove('hidden');
    showHint(tr('edit.hint'));
  }

  const took = (ms) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);
  function trOr(key, vars, fallbackZh, fallbackEn) {
    const out = tr(key, vars);
    if (out && out !== key) return out;
    const isEn = typeof uiLocale === 'function' && uiLocale() === 'en';
    let s = String((isEn && fallbackEn) ? fallbackEn : (fallbackZh || key));
    for (const [k, v] of Object.entries(vars || {})) {
      s = s.replaceAll(`{${k}}`, String(v));
    }
    return s;
  }

  function renderSourceLabel() {
    sourceEl.textContent = lastSource === 'agent'
      ? trOr('edit.sourceAgent', {}, '由 Agent 面板发起 · 使用编辑模板', 'Started from Agent panel · Edit template')
      : trOr('edit.sourceShortcut', {}, '快捷入口 · 使用编辑模板', 'Quick entry · Edit template');
  }

  function refreshApplyState() {
    if (!view || !result) return;
    const total = view.changeCount;
    const accepted = view.acceptedCount();
    const partial = total > 0 && accepted < total;
    btnApply.textContent = partial ? tr('edit.applySelected', { n: accepted }) : tr('edit.apply');
    btnApply.disabled = accepted === 0;
    btnApplyAll.classList.toggle('hidden', !partial);
    metaEl.classList.remove('error');
    const parts = [result.model || tr('edit.model')];
    parts.push(tr('edit.patchCount', { n: result.edits || total }));
    if (Array.isArray(result.relocated) && result.relocated.length) {
      parts.push(trOr('edit.patchRelocated', { n: result.relocated.length }, '已校准 {n} 处行号', 'Relocated {n} line offset(s)'));
    }
    if (result.promptTokens || result.completionTokens) {
      parts.push(tr('edit.tokens', { p: result.promptTokens, c: result.completionTokens }));
    }
    parts.push(took(result.latency));
    if (result.rounds > 1) parts.push(tr('edit.retries', { n: result.rounds - 1 }));
    parts.push(tr('edit.changeCount', { n: total }));
    metaEl.textContent = parts.join(' · ');
  }

  function validateParams() {
    for (const p of template.params || []) {
      if (p.required && !String(params[p.key] || '').trim()) {
        metaEl.textContent = tr('edit.needParam', { t: template.label, p: p.label });
        metaEl.classList.add('error');
        const first = paramsEl.querySelector('textarea,input,select');
        if (first) first.focus();
        return false;
      }
    }
    return true;
  }

  async function generate() {
    if (busy) return;
    captureScope();
    if (!scope.text.trim()) {
      toast(tr('edit.noContent'), { error: true });
      return;
    }
    if (!validateParams()) return;

    const genSeq = ++generationSeq;
    setBusy(true);
    btnApply.classList.add('hidden');
    btnApplyAll.classList.add('hidden');
    hintEl.classList.add('hidden');
    diffEl.classList.remove('hidden');
    diffEl.className = 'ai-diff loading';
    diffEl.textContent = trOr('edit.generating', {}, '正在生成编辑指令…', 'Generating edit instructions…');
    metaEl.classList.remove('error');
    metaEl.textContent = '';

    try {
      const task = buildEditTask(template, params);
      const kbIds = knowledgeService ? knowledgeService.getSelectedIds() : [];
      let knowledgeContext = '';
      let usedKnowledgeCount = 0;
      const warnings = [];
      if (kbIds.length) {
        activeKbOpId = `kb-edit-${Date.now()}`;
        if (diffEl.className.includes('loading')) diffEl.textContent = tr('chat.kbSearchingEllipsis');
        try {
          const kbRes = await knowledgeService.query({
            query: task,
            baseIds: kbIds,
            maxHits: 4,
            tokenBudget: DEFAULT_KB_BUDGET,
            operationId: activeKbOpId,
          });
          if (genSeq !== generationSeq || kbRes.status === 'cancelled') return;
          const built = buildKnowledgeReference(kbRes.hits || [], DEFAULT_KB_BUDGET);
          knowledgeContext = built.text;
          usedKnowledgeCount = (built.usedSources || []).length;
          if (usedKnowledgeCount && diffEl.className.includes('loading')) {
            diffEl.textContent = trOr(
              'edit.kbMatchedGenerating',
              { n: usedKnowledgeCount },
              '命中 {n} 条知识资料 · 正在生成编辑指令…',
              'Matched {n} knowledge item(s) · Generating edit instructions…',
            );
          }
          if (kbRes.status === 'failed') {
            warnings.push(trOr('edit.kbFailedWarn', {}, '知识库检索失败，本次未使用知识资料', 'Knowledge search failed; continuing without knowledge context'));
          } else if (kbRes.status === 'empty') {
            warnings.push(trOr('edit.kbEmptyWarn', {}, '知识库未命中，本次按文档上下文生成', 'No knowledge matches; generating from document context'));
          }
        } catch (e) {
          warnings.push(
            trOr('edit.kbFailedDetail', { e: ipc.describeError(e) }, '知识库检索失败，本次未使用知识资料：{e}', 'Knowledge search failed; continuing without knowledge context: {e}'),
          );
        } finally {
          activeKbOpId = null;
        }
        if (genSeq !== generationSeq) return;
      }

      const res = await runAgent({
        task,
        actionId: template.id,
        docLines: scope.docLines,
        fromLine: scope.fromLine,
        toLine: scope.toLine,
        isSelection: scope.isSelection,
        knowledgeContext,
        onStage: (msg) => {
          if (diffEl.className.includes('loading')) diffEl.textContent = msg;
        },
      });
      if (usedKnowledgeCount) {
        warnings.push(trOr('edit.kbUsedWarn', { n: usedKnowledgeCount }, '本次参考了 {n} 条知识资料', 'Referenced {n} knowledge item(s)'));
      }

      result = {
        text: res.text,
        model: res.stats.model,
        latency: res.stats.latency,
        promptTokens: res.stats.promptTokens,
        completionTokens: res.stats.completionTokens,
        mode: res.mode,
        rounds: res.rounds,
        edits: res.edits,
        skippedEdits: res.skippedEdits || 0,
        relocated: Array.isArray(res.relocated) ? res.relocated : [],
        errors: Array.isArray(res.errors) ? res.errors : [],
        recoveryHint: res.recoveryHint || '',
        warnings: [...warnings, ...(res.warnings || [])],
      };
      view = buildDiffView(scope.text, res.text);
      view.onSelectionChange(refreshApplyState);

      diffEl.className = 'ai-diff';
      diffEl.innerHTML = '';
      if (result.mode === 'partial' && result.skippedEdits > 0) {
        const notice = document.createElement('div');
        notice.className = 'chat-patch-hint is-partial';
        notice.textContent = trOr(
          'edit.patchPartialWarn',
          {
            applied: result.edits,
            total: result.edits + result.skippedEdits,
            skipped: result.skippedEdits,
            reason: result.errors[0] || '',
          },
          result.recoveryHint || '部分补丁已安全应用（{applied}/{total}），跳过 {skipped} 处：{reason}；可先应用有效改动或点「重新生成」',
          'Partially applied ({applied}/{total}), skipped {skipped}: {reason}; apply valid changes or Regenerate',
        );
        diffEl.appendChild(notice);
      } else if (result.relocated.length > 0) {
        const notice = document.createElement('div');
        notice.className = 'chat-patch-hint is-info';
        notice.textContent = trOr(
          'chat.patchRelocated',
          { n: result.relocated.length },
          '已自动校准 {n} 处行号偏移（±3 行精确匹配）',
          'Auto-relocated {n} line offset(s) (±3 line exact match)',
        );
        diffEl.appendChild(notice);
      }
      diffEl.appendChild(view.node);

      if (result.warnings.length) toast(result.warnings[0], { duration: 3600 });
      btnApply.classList.remove('hidden');
      btnGen.classList.add('hidden');
      refreshApplyState();
    } catch (e) {
      const msg = ipc.describeError(e);
      diffEl.className = 'ai-diff';
      diffEl.innerHTML = '';
      const err = document.createElement('div');
      err.className = 'ai-plain';
      err.style.color = 'var(--danger, #e5484d)';
      err.textContent = msg;
      diffEl.appendChild(err);
      if (/超出可编辑范围|越界|行号|锚点|重叠|没有识别到可用的编辑指令/.test(msg)) {
        const tip = document.createElement('div');
        tip.className = 'chat-patch-hint is-partial';
        tip.textContent = trOr(
          'chat.patchFailedHint',
          { reason: msg },
          '本次补丁未能安全定位到文档行号：{reason}。建议选中目标段落后用 ⌘J 局部编辑，或点击「重新生成」。',
          'Could not safely anchor patch lines: {reason}. Try selecting a paragraph and pressing ⌘J, or Regenerate.',
        );
        diffEl.appendChild(tip);
      }
      metaEl.textContent = trOr('edit.requestFailed', {}, '请求失败', 'Request failed');
      metaEl.classList.add('error');
      if (/配置|API Key|Base URL/i.test(msg) && onNeedConfig) {
        const go = document.createElement('button');
        go.className = 'btn ghost';
        go.style.margin = '0 14px 14px';
        go.textContent = trOr('edit.openAiSettings', {}, '打开设置配置 AI', 'Open AI Settings');
        go.addEventListener('click', () => {
          close();
          onNeedConfig();
        });
        diffEl.appendChild(go);
      }
    } finally {
      setBusy(false);
    }
  }

  function applyChanges(mode) {
    if (!view || !scope) return;
    const cm = editor.cm;
    if (cm.getValue() !== scope.snapshot) {
      metaEl.textContent = trOr(
        'edit.docChanged',
        {},
        '文档在生成期间被改动，为避免覆盖你的编辑，请重新生成',
        'Document changed during generation. Please regenerate to avoid overwriting edits.',
      );
      metaEl.classList.add('error');
      return;
    }
    const total = view.changeCount;
    const accepted = mode === 'all' ? total : view.acceptedCount();
    if (total === 0) {
      toast(tr('chat.noChanges'), { error: true });
      return;
    }
    if (accepted === 0) {
      toast(tr('chat.noSelected'), { error: true });
      return;
    }
    const next = view.compose(mode);
    // 写回前记录历史版本（fire-and-forget：历史写入失败不应阻止编辑）。
    if (onVersionRecorded) {
      const fullSuffix = result.mode === 'fallback'
        ? trOr('edit.fullDocSuffix', {}, '（整篇）', ' (Full doc)')
        : '';
      onVersionRecorded({
        afterDoc: next,
        label: template.label + fullSuffix,
        meta: {
          source: 'template',
          model: result.model,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          edits: result.edits,
        },
      });
    }
    cm.operation(() => cm.replaceRange(next, scope.from, scope.to));
    cm.focus();
    close();
    toast(
      accepted === total
        ? trOr('edit.appliedAll', {}, '已应用全部修改，⌘Z 可撤销', 'Applied all changes (⌘Z to undo)')
        : tr('chat.appliedPartial', { a: accepted, t: total }),
    );
  }

  function open(templateId = null, { source = 'agent', initialInstruction = '' } = {}) {
    const s = captureScope();
    if (!s.text.trim()) {
      toast(tr('edit.docEmpty'), { error: true });
      return;
    }
    lastSource = source || 'agent';
    template = templateById(templateId || 'polish');
    params = defaultParams(template);
    if (initialInstruction && template.params.some((p) => p.key === 'instruction')) {
      params.instruction = initialInstruction;
    }
    renderSourceLabel();
    renderChips();
    renderParams();
    resetResult();
    dialog.classList.remove('hidden');
    setTimeout(() => {
      const first = paramsEl.querySelector('textarea,input,select') || btnGen;
      first.focus();
    }, 30);
  }

  function close() {
    generationSeq++;
    if (activeKbOpId && knowledgeService) {
      knowledgeService.cancel(activeKbOpId).catch(() => {});
      activeKbOpId = null;
    }
    dialog.classList.add('hidden');
    result = null;
    view = null;
  }

  btnGen.addEventListener('click', generate);
  btnRegen.addEventListener('click', generate);
  btnApply.addEventListener('click', () => applyChanges('accepted'));
  btnApplyAll.addEventListener('click', () => applyChanges('all'));
  btnCancel.addEventListener('click', close);
  $('ai-close').addEventListener('click', close);
  dialog.addEventListener('pointerdown', (e) => {
    if (e.target === dialog) close();
  });
  document.addEventListener('keydown', (e) => {
    if (dialog.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!btnApply.classList.contains('hidden')) applyChanges('accepted');
      else generate();
    }
  });

  document.addEventListener('languagechange', () => {
    template = templateById(template.id);
    if (dialog.classList.contains('hidden')) return;
    renderSourceLabel();
    renderChips();
    renderParams();
    if (scope) {
      scopeEl.textContent = scope.isSelection
        ? tr('edit.scopeSel', { n: scope.toLine - scope.fromLine + 1 })
        : tr('edit.scopeDoc', { n: scope.docLines.length });
    }
    if (view && result) refreshApplyState();
    else if (!busy) hintEl.textContent = tr('edit.hint');
  });

  return { open, close, isOpen: () => !dialog.classList.contains('hidden'), generate };
}
