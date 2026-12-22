// 技能系统 UI 模块：技能菜单、固定/单次启用 chip、斜杠命令补全、关键词推荐与技能管理弹窗。
import * as ipc from '../ipc.js';
import { showMenu, toast, promptDialog } from '../ui.js';
import { t as tr } from '../i18n.js';
import {
  listSkills,
  getSkill,
  upsertSkill,
  deleteSkill,
  parseSkillMarkdown,
  toSkillMarkdown,
  skillVariables,
  fillSkillVariables,
  MAX_SKILLS,
} from '../skills.js';
import { PINNED_SKILLS_KEY, load, save } from './stream-utils.js';

export function createSkillsUi({
  dom,
  svgEl,
  getInputEl,
  autoGrowInput,
  fillPrompt,
  updateSendState,
}) {
  const $ = (id) => document.getElementById(id);
  const {
    skillChip,
    chatSkillsBtn,
    skillsDialog,
    skillsListEl,
    skillsFormEl,
    skillsEmptyEl,
    skillNameEl,
    skillDescEl,
    skillPromptEl,
    skillMsgEl,
  } = dom;

  // 持续启用的技能（chip 切换，可多个，持久化）与单次引用（斜杠命令）分开持有
  let pinnedSkillIds = load(PINNED_SKILLS_KEY, []) || [];
  if (!Array.isArray(pinnedSkillIds)) pinnedSkillIds = [];
  let pinnedSkillId = pinnedSkillIds[0] || null; // 兼容旧逻辑：首个固定的技能
  let onceSkillId = null;
  const skillValues = {}; // 技能 {{变量}} 的取值，按技能 id 存，随会话使用
  let lastSlashSig = '';
  let editingSkillId = null;

  function savePinnedSkills() {
    pinnedSkillId = pinnedSkillIds[0] || null;
    save(PINNED_SKILLS_KEY, pinnedSkillIds);
  }

  function showSkills(anchor) {
    const all = listSkills();
    const items = [];
    if (!all.length) {
      items.push({ title: tr('chat.noSkills') });
      items.push({ label: tr('chat.importSkill'), onClick: () => openSkillsManager() });
      showMenu(anchor, items);
      return;
    }
    items.push({ title: tr('chat.skillsHint') });
    for (const skill of all) {
      const pinned = pinnedSkillIds.includes(skill.id);
      items.push({ title: `${skill.name} — ${skill.description || tr('noDesc')}` });
      items.push({
        label: pinned ? tr('chat.skillUnpin', { n: skill.name }) : tr('chat.skillPin', { n: skill.name }),
        checked: pinned,
        onClick: () => {
          if (pinned) pinnedSkillIds = pinnedSkillIds.filter((id) => id !== skill.id);
          else if (pinnedSkillIds.length < 5) pinnedSkillIds.push(skill.id); // 最多 5 个，防止 prompt 膨胀
          else { toast(tr('chat.tooManySkills'), { error: true }); return; }
          savePinnedSkills();
          updateSkillChip();
          toast(pinned ? tr('chat.skillDisabled', { n: skill.name }) : tr('chat.skillPinned', { n: skill.name }));
        },
      });
      items.push({ label: tr('chat.skillOnce', { n: skill.name }), onClick: () => useSkill(skill.id, true) });
      items.push({ sep: true });
    }
    items.push({ label: tr('chat.manageSkills'), onClick: () => openSkillsManager() });
    showMenu(anchor, items);
  }

  async function useSkill(id, once = false) {
    const skill = getSkill(id);
    if (!skill) return;
    // 含 {{变量}} 的技能：逐个询问取值（promptDialog 返回 Promise）
    const vars = skillVariables(skill.prompt);
    if (vars.length) {
      for (const v of vars) {
        const val = await promptDialog({
          title: tr('chat.skillVarTitle', { v }),
          label: skill.name,
          value: skillValues[id]?.[v] || '',
        });
        if (val == null) return;
        (skillValues[id] ||= {})[v] = String(val);
      }
    }
    if (once) {
      onceSkillId = id;
      toast(tr('chat.skillThisTime', { n: skill.name }));
    } else {
      if (!pinnedSkillIds.includes(id)) {
        if (pinnedSkillIds.length >= 5) { toast(tr('chat.tooManySkills'), { error: true }); return; }
        pinnedSkillIds.push(id);
        savePinnedSkills();
      }
    }
    updateSkillChip();
    const inputEl = getInputEl();
    if (!inputEl.value.trim()) {
      fillPrompt(`${fillSkillVariables(skill.prompt, skillValues[id])}\n\n请根据当前文档上下文回答。`);
    }
    inputEl.focus();
  }

  function updateSkillChip() {
    if (!skillChip) return;
    const pinned = pinnedSkillIds.map((id) => getSkill(id)).filter(Boolean);
    const once = onceSkillId ? getSkill(onceSkillId) : null;
    const names = [...pinned.map((s) => s.name), ...(once ? [once.name] : [])];
    const isOn = names.length > 0;
    const label = isOn
      ? `${once && !pinned.length ? tr('chat.once') : tr('chat.skill')}：${names.join('、')}${names.length > 2 ? ` +${names.length - 2}` : ''}`
      : tr('chat.skillChipTip');
    const badge = skillChip.querySelector('.ctb-badge');
    if (badge) {
      badge.hidden = !isOn;
      badge.textContent = isOn ? String(names.length) : '';
    } else {
      skillChip.textContent = isOn ? label : tr('chat.skill');
    }
    skillChip.classList.toggle('on', isOn);
    skillChip.setAttribute('aria-pressed', String(isOn));
    skillChip.title = label;
    skillChip.setAttribute('aria-label', label);
  }

  // 输入框里敲 "/" 弹出技能列表，支持输入 "/关键词" 过滤，选中后带走 "/xxx"，技能只作用于本次请求
  function handleSlash() {
    const all = listSkills();
    if (!all.length) return false;
    const inputEl = getInputEl();
    const val = inputEl.value;
    const pos = inputEl.selectionStart;
    const before = val.slice(0, pos);
    const match = /(?:^|\s)\/([^\s]*)$/.exec(before);
    if (!match) {
      lastSlashSig = '';
      return false;
    }
    const query = (match[1] || '').toLowerCase();
    const slashStart = before.length - match[1].length - 1;
    const sig = `${slashStart}:${query}`;
    if (sig === lastSlashSig) return false;
    const filtered = query
      ? all.filter((sk) => `${sk.name} ${sk.description || ''}`.toLowerCase().includes(query))
      : all;
    if (!filtered.length) return false;
    lastSlashSig = sig;
    const items = filtered.map((skill) => ({
      label: `/${skill.name}`,
      hint: skill.description,
      onClick: () => {
        const tail = inputEl.value.slice(pos).trimStart();
        const head = inputEl.value.slice(0, slashStart);
        inputEl.value = head + tail;
        inputEl.setSelectionRange(head.length, head.length);
        lastSlashSig = '';
        autoGrowInput();
        useSkill(skill.id, true);
        updateSendState();
      },
    }));
    items.push({ sep: true }, { title: tr('escCancel') });
    showMenu(inputEl, items);
    return true;
  }

  function resetSlashSig() {
    lastSlashSig = '';
  }

  /** 根据用户输入与技能 name/description 的关键词重合度推荐技能（不自动启用，只提示）。 */
  function recommendSkill(text) {
    const q = String(text || '').toLowerCase();
    if (q.length < 4 || pinnedSkillIds.length || onceSkillId) return null;
    let best = null;
    let bestScore = 0;
    for (const sk of listSkills()) {
      const terms = `${sk.name} ${sk.description || ''}`.toLowerCase().split(/[\s,，、/·]+/).filter((t) => t.length >= 2);
      let score = 0;
      for (const t of terms) if (q.includes(t)) score += t.length;
      if (score > bestScore) { bestScore = score; best = sk; }
    }
    return bestScore >= 4 ? best : null;
  }

  /** 多技能叠加：所有固定技能 + 本次斜杠技能，限制总长度防止 prompt 膨胀。 */
  function buildActiveSkillPrompts() {
    const activeSkills = [...pinnedSkillIds.map((id) => getSkill(id)), onceSkillId ? getSkill(onceSkillId) : null]
      .filter(Boolean);
    let skillBudget = 6000;
    const skillPrompts = [];
    for (const sk of activeSkills) {
      const promptText = fillSkillVariables(sk.prompt, skillValues[sk.id]);
      const chunk = `\n当前启用的技能：${sk.name}\n${promptText}`.slice(0, skillBudget);
      if (chunk.length < 20) break;
      skillPrompts.push(chunk);
      skillBudget -= chunk.length;
    }
    return skillPrompts;
  }

  function clearOnceSkill() {
    onceSkillId = null;
    updateSkillChip();
  }

  /* ---------------------------------------------------------------- 技能管理弹窗 */
  function isManagerOpen() {
    return Boolean(skillsDialog && !skillsDialog.classList.contains('hidden'));
  }

  function openSkillsManager() {
    skillsDialog.classList.remove('hidden');
    editingSkillId = null;
    renderSkillsList();
    showSkillEditor(null);
  }

  function closeSkillsManager() {
    skillsDialog.classList.add('hidden');
  }

  function renderSkillsList() {
    const all = listSkills();
    $('skills-count').textContent = `${all.length} / ${MAX_SKILLS}`;
    skillsListEl.innerHTML = '';
    if (!all.length) {
      const empty = document.createElement('div');
      empty.className = 'skills-list-empty';
      empty.textContent = tr('chat.skillMgrEmpty');
      skillsListEl.appendChild(empty);
      return;
    }
    all.forEach((sk) => {
      const isPinned = pinnedSkillIds.includes(sk.id);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'skills-list-item' + (editingSkillId === sk.id ? ' on' : '');
      const pin = document.createElement('span');
      pin.className = 'skills-list-pin' + (isPinned ? ' pinned' : '');
      if (isPinned) pin.appendChild(svgEl('i-pin', 'ico'));
      pin.title = isPinned ? tr('chat.skillEnabled') : tr('chat.skillNotEnabled');
      const name = document.createElement('span');
      name.className = 'skills-list-name';
      name.textContent = sk.name;
      const desc = document.createElement('span');
      desc.className = 'skills-list-desc';
      desc.textContent = sk.description || tr('noDesc');
      item.appendChild(pin);
      item.appendChild(name);
      item.appendChild(desc);
      item.addEventListener('click', () => showSkillEditor(sk));
      skillsListEl.appendChild(item);
    });
  }

  function showSkillEditor(skill) {
    const hasDraft = Boolean(skill);
    editingSkillId = skill && skill.id ? skill.id : null;
    skillsEmptyEl.classList.toggle('hidden', hasDraft);
    skillsFormEl.classList.toggle('hidden', !hasDraft);
    skillMsgEl.textContent = '';
    if (!hasDraft) { renderSkillsList(); return; }
    skillNameEl.value = skill.name || '';
    skillDescEl.value = skill.description || '';
    skillPromptEl.value = skill.prompt || '';
    const isSaved = Boolean(editingSkillId);
    $('skill-delete').classList.toggle('hidden', !isSaved);
    $('skill-export').classList.toggle('hidden', !isSaved);
    renderSkillsList();
    if (!isSaved) setTimeout(() => skillNameEl.focus(), 0);
  }

  function formMessage(text, error = false) {
    skillMsgEl.textContent = text;
    skillMsgEl.className = 'skills-form-msg' + (error ? ' err' : ' ok');
  }

  function saveCurrentSkill() {
    const r = upsertSkill(
      { name: skillNameEl.value, description: skillDescEl.value, prompt: skillPromptEl.value },
      editingSkillId
    );
    if (!r.ok) { formMessage(r.error, true); return; }
    pinnedSkillIds = pinnedSkillIds.map((id) => id === editingSkillId ? r.skill.id : id);
    savePinnedSkills();
    if (onceSkillId === editingSkillId) onceSkillId = r.skill.id;
    editingSkillId = r.skill.id;
    $('skill-delete').classList.toggle('hidden', false);
    $('skill-export').classList.toggle('hidden', false);
    updateSkillChip();
    renderSkillsList();
    formMessage(tr('saved'));
  }

  async function importSkillFiles() {
    const files = await ipc.pickAnyFiles();
    if (!files.length) return;
    let count = 0;
    let lastErr = '';
    for (const f of files) {
      if (!/\.(md|markdown|txt)$/i.test(f)) continue;
      try {
        const text = await ipc.readFile(f);
        const r = parseSkillMarkdown(text);
        if (!r.ok) { lastErr = `${f}：${r.error}`; continue; }
        const saved = upsertSkill(r.skill);
        if (!saved.ok) { lastErr = `${f}：${saved.error}`; continue; }
        count++;
      } catch (e) {
        lastErr = `${f}：${(e && e.message) || e}`;
      }
    }
    renderSkillsList();
    if (count) formMessage(tr('chat.skillImported', { n: count }));
    else if (lastErr) formMessage(lastErr, true);
  }

  function pasteSkill() {
    showMenu($('skill-paste'), [
      { title: tr('chat.skillPasteHint') },
      {
        label: tr('chat.skillFromClipboard'),
        onClick: async () => {
          try {
            const text = await navigator.clipboard.readText();
            const r = parseSkillMarkdown(text);
            if (!r.ok) { formMessage(r.error, true); return; }
            skillNameEl.value = r.skill.name;
            skillDescEl.value = r.skill.description || '';
            skillPromptEl.value = r.skill.prompt;
            editingSkillId = null;
            skillsEmptyEl.classList.add('hidden');
            skillsFormEl.classList.remove('hidden');
            $('skill-delete').classList.add('hidden');
            $('skill-export').classList.add('hidden');
            formMessage(tr('chat.skillParsed'));
            renderSkillsList();
          } catch (e) {
            formMessage(tr('chat.clipboardFail') + ((e && e.message) || e), true);
          }
        },
      },
    ]);
  }

  function exportCurrentSkill() {
    const sk = getSkill(editingSkillId);
    if (!sk) return;
    const blob = new Blob([toSkillMarkdown(sk)], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${sk.name.replace(/[\\/:*?"<>|]/g, '_')}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // 事件绑定
  if (chatSkillsBtn) chatSkillsBtn.addEventListener('click', (e) => showSkills(e.currentTarget));
  if (skillChip) skillChip.addEventListener('click', (e) => showSkills(e.currentTarget));
  if ($('skills-close')) $('skills-close').addEventListener('click', closeSkillsManager);
  if (skillsDialog) {
    skillsDialog.addEventListener('pointerdown', (e) => {
      if (e.target === skillsDialog) closeSkillsManager();
    });
  }
  if ($('skill-new')) {
    $('skill-new').addEventListener('click', () => showSkillEditor({ id: null, name: '', description: '', prompt: '', isNew: true }));
  }
  if ($('skill-import')) $('skill-import').addEventListener('click', importSkillFiles);
  if ($('skill-paste')) $('skill-paste').addEventListener('click', pasteSkill);
  if ($('skill-save')) $('skill-save').addEventListener('click', saveCurrentSkill);
  if ($('skill-cancel')) $('skill-cancel').addEventListener('click', () => showSkillEditor(null));
  if ($('skill-delete')) {
    $('skill-delete').addEventListener('click', () => {
      const sk = getSkill(editingSkillId);
      if (!sk) return;
      showMenu($('skill-delete'), [
        { title: tr('chat.skillDeleteConfirm', { n: sk.name }) },
        {
          label: tr('delete'),
          onClick: () => {
            deleteSkill(sk.id);
            pinnedSkillIds = pinnedSkillIds.filter((id) => id !== sk.id);
            savePinnedSkills();
            if (onceSkillId === sk.id) onceSkillId = null;
            updateSkillChip();
            showSkillEditor(null);
            formMessage(tr('deleted'));
          },
        },
      ]);
    });
  }
  if ($('skill-export')) $('skill-export').addEventListener('click', exportCurrentSkill);

  // 避免 lint 提示未使用兼容字段
  void pinnedSkillId;

  return {
    showSkills,
    useSkill,
    updateSkillChip,
    handleSlash,
    resetSlashSig,
    recommendSkill,
    buildActiveSkillPrompts,
    clearOnceSkill,
    isManagerOpen,
    openSkillsManager,
    closeSkillsManager,
  };
}
