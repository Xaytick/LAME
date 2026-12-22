import * as ipc from '../ipc.js';
import { t as tr } from '../i18n.js';
import { promptDialog, toast } from '../ui.js';

export function profileControls(result, applyConfigToForm) {
  return (kind, { getForm, clearKeyInput, onApplied } = {}) => {
    const bar = document.createElement('div');
    bar.className = 'ai-profile-bar';
    const select = document.createElement('select');
    select.className = 'ai-profile-select';
    const saveProfBtn = document.createElement('button');
    saveProfBtn.type = 'button';
    saveProfBtn.className = 'mini-btn';
    saveProfBtn.textContent = tr('set.profileSaveBtn');
    saveProfBtn.title = tr('set.profileSaveTip');
    const delProfBtn = document.createElement('button');
    delProfBtn.type = 'button';
    delProfBtn.className = 'mini-btn ai-profile-del';
    delProfBtn.textContent = tr('delete');
    delProfBtn.disabled = true;
    bar.append(select, saveProfBtn, delProfBtn);

    let currentList = [];

    const renderBar = (list, activeId) => {
      currentList = Array.isArray(list) ? list : [];
      select.innerHTML = '';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = currentList.length
        ? tr('set.profilePlaceholderCount', { n: currentList.length })
        : tr('set.profileEmpty');
      select.appendChild(placeholder);
      for (const p of currentList) {
        const opt = document.createElement('option');
        opt.value = p.id;
        const suffix = p.has_key && p.key_hint ? ` (${p.key_hint})` : '';
        opt.textContent = `${p.name} · ${p.model}${suffix}`;
        opt.title = `${p.name}\n${p.base_url}\n${p.model}${suffix}`;
        select.appendChild(opt);
      }
      const matched = currentList.some((p) => p.id === activeId);
      select.value = matched ? activeId : '';
      delProfBtn.disabled = !select.value;
    };

    select.addEventListener('change', async () => {
      const id = select.value;
      delProfBtn.disabled = !id;
      if (!id) return;
      select.disabled = true;
      try {
        const res = await ipc.aiProfileApply(kind, id);
        if (res && res.config) applyConfigToForm(res.config);
        if (clearKeyInput) clearKeyInput();
        if (onApplied && res && res.profile) onApplied(res.profile);
        const pname = res?.profile?.name || '';
        result.style.color = 'var(--accent)';
        result.textContent = tr('set.profileSwitched', { n: pname });
        toast(tr('set.profileSwitched', { n: pname }));
      } catch (e) {
        result.style.color = '#e5484d';
        result.textContent = ipc.describeError(e);
        toast(ipc.describeError(e), { error: true });
      } finally {
        select.disabled = false;
      }
    });

    saveProfBtn.addEventListener('click', async () => {
      const form = getForm();
      const modelVal = String(form.model || '').trim();
      if (!modelVal) {
        result.style.color = '#e5484d';
        result.textContent = tr('set.profileNeedModel');
        toast(tr('set.profileNeedModel'), { error: true });
        return;
      }
      const selected = currentList.find((p) => p.id === select.value);
      const defaultName = selected ? selected.name : (modelVal.split('/').pop() || modelVal);
      const remark = await promptDialog({
        title: tr('set.profileSaveTitle'),
        label: tr('set.profileNameLabel'),
        value: defaultName,
        placeholder: tr('set.profileNamePlaceholder'),
        confirmText: tr('save'),
      });
      if (!remark || !remark.trim()) return;
      saveProfBtn.disabled = true;
      try {
        const res = await ipc.aiProfileSave({
          kind,
          name: remark.trim(),
          baseUrl: String(form.baseUrl || ''),
          model: modelVal,
          apiKey: form.apiKey ? String(form.apiKey) : null,
        });
        if (res && res.config) applyConfigToForm(res.config);
        if (clearKeyInput) clearKeyInput();
        if (onApplied && res && res.profile) onApplied(res.profile);
        const pname = res?.profile?.name || remark.trim();
        result.style.color = 'var(--accent)';
        result.textContent = tr('set.profileSaved', { n: pname });
        toast(tr('set.profileSaved', { n: pname }));
      } catch (e) {
        result.style.color = '#e5484d';
        result.textContent = ipc.describeError(e);
        toast(ipc.describeError(e), { error: true });
      } finally {
        saveProfBtn.disabled = false;
      }
    });

    delProfBtn.addEventListener('click', async () => {
      const id = select.value;
      const target = currentList.find((p) => p.id === id);
      if (!id || !target) return;
      const ok = await ipc.confirmDialog(tr('set.profileDeleteConfirm', { n: target.name }), {
        title: tr('set.profileDeleteTitle'),
        kind: 'warning',
      });
      if (!ok) return;
      delProfBtn.disabled = true;
      try {
        const res = await ipc.aiProfileDelete(kind, id);
        if (res && res.config) applyConfigToForm(res.config);
        result.style.color = 'var(--text-faint)';
        result.textContent = tr('set.profileDeleted', { n: target.name });
        toast(tr('set.profileDeleted', { n: target.name }));
      } catch (e) {
        result.style.color = '#e5484d';
        result.textContent = ipc.describeError(e);
        toast(ipc.describeError(e), { error: true });
      }
    });

    return { el: bar, render: renderBar };
  };
}
