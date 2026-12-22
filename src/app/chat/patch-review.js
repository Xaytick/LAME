// 补丁差异审核与应用弹窗：解析 Agent 编辑补丁、安全警告校验、逐项勾选 Diff 并写回编辑器。
import { toast } from '../ui.js';
import { t as tr } from '../i18n.js';
import {
  parseEdits,
  applyEdits,
  fencesBalanced,
  contentSignature,
} from '../agent.js';
import { buildDiffView } from '../diff-view.js';
import { trSafe } from './stream-utils.js';

export function reviewBoundDiff({ bound, doc, isCurrent }) {
  if (!isCurrent(bound)) throw new Error(tr('auto.stale'));
  const diff = buildDiffView(bound.snapshot, doc);
  const dialog = document.createElement('dialog');
  dialog.className = 'auto-review';
  const title = document.createElement('h3');
  title.textContent = tr('auto.review') + ' · ' + bound.path;
  const body = document.createElement('div');
  body.className = 'ai-diff';
  body.append(diff.node);
  const actions = document.createElement('div');
  actions.className = 'auto-actions';
  const cancel = document.createElement('button');
  cancel.className = 'btn ghost';
  cancel.textContent = tr('auto.cancel');
  cancel.onclick = () => dialog.close('cancel');
  const accept = document.createElement('button');
  accept.className = 'btn';
  accept.textContent = tr('auto.apply');
  accept.onclick = () => dialog.close('apply');
  diff.onSelectionChange(() => { accept.disabled = !diff.acceptedCount(); });
  actions.append(cancel, accept);
  dialog.append(title, body, actions);
  document.body.append(dialog);
  return new Promise((resolve, reject) => {
    dialog.onclose = () => {
      dialog.remove();
      if (dialog.returnValue !== 'apply') return resolve(null);
      try {
        if (!isCurrent(bound)) throw new Error(tr('auto.stale'));
        resolve(diff.compose());
      } catch (error) {
        reject(error);
      }
    };
    dialog.showModal();
  });
}

export function createPatchReview({
  captureDocument, isCurrent,
  dom,
  editor,
  onVersionRecorded,
  pushSystemNote,
}) {
  const {
    applyDialog,
    applyScopeEl,
    applyDiffEl,
    applyMetaEl,
    btnApplyAccept,
    btnApplyAll,
    applyWarningEl,
    applyCloseBtn,
    applyCancelBtn,
  } = dom;

  let applyView = null;
  let applyScope = null;
  let applyMsg = null;
  let applyErrors = [];
  let applyAppliedCount = 0;
  let applyPartial = false;

  function updateApplyState() {
    if (!applyView) return;
    const total = applyView.changeCount;
    const accepted = applyView.acceptedCount();
    const partial = total > 0 && accepted < total;
    btnApplyAccept.textContent = total ? tr('chat.acceptChanges', { a: accepted, t: total }) : tr('chat.noApply');
    const needsConfirm = !applyWarningEl.classList.contains('hidden') && !!document.getElementById('apply-confirm');
    const confirmed = !needsConfirm || !!document.getElementById('apply-confirm')?.checked;
    const hardBlocked = applyErrors.length > 0 && applyAppliedCount === 0;
    btnApplyAccept.disabled = accepted === 0 || !confirmed || hardBlocked;
    btnApplyAll.classList.toggle('hidden', !partial || hardBlocked || !confirmed);
    applyMetaEl.textContent = total ? tr('chat.selectedChanges', { a: accepted, t: total }) : tr('chat.noChanges');
  }

  function showApplyWarnings(warnings, { infoHints = [], requireConfirm = false } = {}) {
    if (!warnings.length && !infoHints.length) {
      applyWarningEl.classList.add('hidden');
      applyWarningEl.innerHTML = '';
      return;
    }
    applyWarningEl.classList.remove('hidden');
    applyWarningEl.innerHTML = '';
    if (infoHints.length) {
      const info = document.createElement('div');
      info.className = 'chat-patch-hint is-info';
      info.textContent = infoHints.join('；');
      applyWarningEl.appendChild(info);
    }
    if (warnings.length) {
      const title = document.createElement('div');
      title.innerHTML = '<strong>' + tr('chat.attention') + '</strong>';
      const detail = document.createElement('div');
      detail.className = 'chat-patch-hint is-partial';
      detail.textContent = warnings.join('；') + '。';
      applyWarningEl.append(title, detail);
    }
    const mustConfirm = requireConfirm
      || warnings.some((w) => /截断|不完整|长度上限|围栏不成对|改动了正文文字|跳过/.test(w));
    if (mustConfirm && applyAppliedCount > 0) {
      const confirm = document.createElement('label');
      confirm.className = 'apply-confirm';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.id = 'apply-confirm';
      box.addEventListener('change', updateApplyState);
      confirm.appendChild(box);
      confirm.appendChild(document.createTextNode(tr('chat.confirmComplete')));
      applyWarningEl.appendChild(confirm);
    }
  }

  function openApply(msg) {
    if (!msg || msg.automationProposal || !['done', 'sent'].includes(msg.status) || !String(msg.content || '').trim()) {
      toast(tr('chat.noApplyContent'), { error: true });
      return;
    }
    const parsed = msg.patch && msg.patch.length ? { edits: msg.patch } : parseEdits(msg.content);
    if (!parsed.edits.length) {
      toast(tr('chat.notEditPatch'), { error: true });
      return;
    }

    const identity = captureDocument();
    const docText = editor.cm.getValue();
    const docLines = docText.split('\n');
    const applied = applyEdits(docLines, parsed.edits, 1);
    applyErrors = applied.errors || [];
    applyAppliedCount = applied.appliedCount || 0;
    applyPartial = Boolean(applied.partial);
    applyMsg = msg;
    applyScope = {
      identity, snapshot: docText,
      from: { line: 0, ch: 0 },
      to: { line: docLines.length - 1, ch: (docLines[docLines.length - 1] || '').length },
    };
    applyScopeEl.textContent = tr('chat.applyScope', { n: docLines.length });

    const newText = applied.lines.join('\n');
    const warnings = [];
    const infoHints = [];
    if (Array.isArray(applied.relocated) && applied.relocated.length) {
      infoHints.push(trSafe(tr, 'chat.patchRelocated', { n: applied.relocated.length }));
    }
    if (applyMsg.finishReason === 'length') warnings.push('模型输出达到长度上限，补丁可能不完整');
    if (applyErrors.length) {
      if (applyPartial) {
        warnings.push(trSafe(tr, 'chat.patchPartialWarn', {
          applied: applyAppliedCount,
          total: parsed.edits.length,
          skipped: applied.skippedCount || applyErrors.length,
          reason: applyErrors[0],
        }));
      } else {
        warnings.push(trSafe(tr, 'chat.patchFailedHint', { reason: applyErrors[0] }));
      }
    }
    if (!fencesBalanced(newText)) warnings.push('补丁应用后代码围栏不成对，预览可能显示异常');
    // 若用户意图是「排版/整理格式」，复用 agent.js 的内容不变式，防止模型偷偷改文字
    if (/(排版|整理格式|统一格式|规范标题)/.test(String(msg.content || ''))
        && contentSignature(docText) !== contentSignature(newText)) {
      warnings.push('这次是排版整理，但补丁改动了正文文字，请仔细核对');
    }
    showApplyWarnings(warnings, { infoHints, requireConfirm: applyPartial });

    applyView = buildDiffView(docText, newText);
    if (applyView.onSelectionChange) applyView.onSelectionChange(updateApplyState);
    applyDiffEl.className = 'ai-diff';
    applyDiffEl.innerHTML = '';
    applyDiffEl.appendChild(applyView.node);
    applyMetaEl.classList.remove('error');
    updateApplyState();
    applyDialog.classList.remove('hidden');
  }

  function closeApply() {
    applyDialog.classList.add('hidden');
    applyView = null;
    applyScope = null;
    applyMsg = null;
    applyErrors = [];
    applyAppliedCount = 0;
    applyPartial = false;
  }

  function acceptApply(mode) {
    if (!applyView || !applyScope) return;
    if (applyErrors.length && applyAppliedCount === 0) {
      applyMetaEl.textContent = tr('chat.invalidPatch');
      applyMetaEl.classList.add('error');
      return;
    }
    if (!isCurrent(applyScope.identity) || editor.cm.getValue() !== applyScope.snapshot) {
      applyMetaEl.textContent = tr('chat.docChanged');
      applyMetaEl.classList.add('error');
      return;
    }
    const confirmBox = document.getElementById('apply-confirm');
    if (!applyWarningEl.classList.contains('hidden') && confirmBox && !confirmBox.checked) {
      toast(tr('chat.needConfirm'), { error: true });
      return;
    }
    const total = applyView.changeCount;
    const accepted = mode === 'all' ? total : applyView.acceptedCount();
    if (!total || !accepted) {
      toast(tr('chat.noSelected'), { error: true });
      return;
    }
    const next = applyView.compose(mode);
    if (onVersionRecorded) {
      onVersionRecorded({
        afterDoc: next,
        label: tr('chat.applyLabel'),
        meta: { source: 'chat', model: applyMsg.model, edits: total },
      });
    }
    editor.cm.operation(() => editor.cm.replaceRange(next, applyScope.from, applyScope.to));
    editor.cm.focus();
    editor.cm.refresh();
    const applied = accepted;
    const all = total;
    closeApply();
    pushSystemNote(tr('chat.appliedNote', { a: applied, t: all }));
    toast(applied === all ? tr('chat.accepted') : tr('chat.appliedPartial', { a: applied, t: all }));
  }

  function handleKeydown(e) {
    if (applyDialog.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeApply();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!btnApplyAccept.disabled) acceptApply('accepted');
    }
  }

  if (applyCloseBtn) applyCloseBtn.addEventListener('click', closeApply);
  if (applyCancelBtn) applyCancelBtn.addEventListener('click', closeApply);
  if (btnApplyAccept) btnApplyAccept.addEventListener('click', () => acceptApply('accepted'));
  if (btnApplyAll) btnApplyAll.addEventListener('click', () => acceptApply('all'));
  applyDialog.addEventListener('pointerdown', (e) => {
    if (e.target === applyDialog) closeApply();
  });

  return {
    openApply,
    closeApply,
    acceptApply,
    handleKeydown,
  };
}
