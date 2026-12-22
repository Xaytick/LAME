import { t } from '../i18n.js';
import { listSkills } from '../skills.js';
import { validateRule } from '../automation/schema.js';
import { checkKey } from '../automation/frontmatter-ops.js';

const autoText = key => t('auto.' + key);
const types = ['update_frontmatter', 'ai_frontmatter', 'ai_transform', 'move_file', 'export_doc', 'sync_knowledge'];

export function node(tag, cls = '', text = '') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
}

export function button(key, click, cls = '') {
  const el = node('button', 'auto-btn ' + cls, autoText(key));
  el.type = 'button';
  el.dataset.action = key;
  el.onclick = click;
  return el;
}

function field(parent, key, value = '', options = {}) {
  const { items, placeholder, multi, toggle } = options;
  const label = node('label', toggle ? 'auto-check' : 'auto-field');
  const el = node(items ? 'select' : multi ? 'textarea' : 'input');
  el.name = key;
  if (items) for (const item of items) {
    const [id, text] = Array.isArray(item) ? item : [item, autoText(item)];
    el.add(new Option(text, id));
  }
  if (toggle) {
    el.type = 'checkbox';
    el.checked = value;
    label.append(el, autoText(key));
  } else {
    el.value = String(value);
    if (placeholder) el.placeholder = placeholder;
    label.append(node('span', '', autoText(key)), el);
  }
  parent.append(label);
  return el;
}
const toggle = (parent, key, value) => field(parent, key, value, { toggle: true });
const parts = text => text.split(/[,，]/).map(s => s.trim()).filter(Boolean);

function typedValue(parent, initial, allowTags) {
  const row = node('div', 'auto-row');
  parent.append(row);
  const type = initial === null ? 'null' : Array.isArray(initial) ? 'tags' : typeof initial === 'string' ? 'text' : typeof initial;
  const kind = field(row, 'kind', type, { items: ['text', 'number', 'boolean', 'null', ...(allowTags ? ['tags'] : [])] });
  const input = field(row, 'value', Array.isArray(initial) ? initial.join(', ') : initial ?? '');
  const bool = field(row, 'value', String(initial === true), { items: [['true', 'true'], ['false', 'false']] });
  kind.onchange = () => {
    bool.parentNode.hidden = kind.value !== 'boolean';
    input.parentNode.hidden = ['boolean', 'null'].includes(kind.value);
  };
  kind.onchange();
  return { row, kind, read() {
    if (kind.value === 'boolean') return bool.value === 'true';
    if (kind.value === 'null') return null;
    if (kind.value === 'number') {
      if (!input.value.trim() || !Number.isFinite(Number(input.value))) throw new Error(autoText('invalid'));
      return Number(input.value);
    }
    if (kind.value === 'tags') return parts(input.value);
    return input.value;
  } };
}

function fieldRow(parent, name, value, operator) {
  const row = node('div', 'auto-property');
  const head = node('div', 'auto-row');
  row.append(head);
  const key = field(head, 'key', name);
  const op = operator && field(head, 'operator', operator, { items: ['equals', 'contains', 'exists', 'not_exists'] });
  head.append(button('remove', () => row.remove(), 'subtle'));
  const val = typedValue(row, value === undefined ? '' : value, !operator);
  if (op) {
    op.onchange = () => {
      val.row.hidden = !['equals', 'contains'].includes(op.value);
      if (op.value === 'contains') val.kind.value = 'text';
      val.kind.disabled = op.value === 'contains';
      val.kind.onchange();
    };
    op.onchange();
  }
  row.read = () => ({
    key: checkKey(key.value.trim()), ...(op ? { op: op.value } : {}),
    ...(!val.row.hidden ? { value: val.read() } : {}),
  });
  parent.append(row);
}

function actionInputs(card, data) {
  const { type } = data;
  if (type === 'update_frontmatter') {
    const rows = node('div', 'auto-fields');
    for (const [k, v] of Object.entries(data.set ?? {})) fieldRow(rows, k, v);
    card.append(rows, button('addField', () => fieldRow(rows, '', ''), 'subtle'));
    const tags = field(card, 'addTags', (data.addTags ?? []).join(', '));
    card.append(node('small', '', autoText('templates') + ' · {{today}} {{datetime}} {{filename}}'));
    return () => {
      const set = Object.create(null);
      for (const child of rows.children) {
        const { key, value } = child.read();
        if (Object.hasOwn(set, key)) throw new Error(autoText('duplicate'));
        set[key] = value;
      }
      return { type, set, addTags: parts(tags.value) };
    };
  }
  if (type === 'ai_frontmatter') {
    const cols = node('div', 'auto-actions');
    const checks = ['summary', 'tags'].map(k => toggle(cols, k, !data.fields || data.fields.includes(k)));
    card.append(cols);
    const overwrite = toggle(card, 'overwrite', !!data.overwrite);
    return () => ({ type, fields: checks.filter(c => c.checked).map(c => c.name), overwrite: overwrite.checked });
  }
  if (type === 'ai_transform') {
    const skills = listSkills({ readOnly: true });
    const items = [['', autoText('custom')], ...skills.map(s => [s.id, s.name])];
    if (data.skillId && !skills.some(s => s.id === data.skillId)) items.push([data.skillId, autoText('missingSkill')]);
    const skill = field(card, 'skill', data.skillId ?? '', { items });
    const prompt = field(card, 'instruction', data.instruction ?? '', { multi: true });
    skill.onchange = () => { prompt.parentNode.hidden = !!skill.value; };
    skill.onchange();
    const mode = field(card, 'mode', data.applyMode ?? 'review', { items: ['review', 'direct'] });
    return () => {
      if (skill.value && !skills.some(s => s.id === skill.value)) throw new Error(autoText('missingSkill'));
      return { type, applyMode: mode.value, ...(skill.value ? { skillId: skill.value } : { instruction: prompt.value }) };
    };
  }
  if (type === 'move_file') {
    const target = field(card, 'targetDir', data.targetDir, { placeholder: 'archive' });
    const create = toggle(card, 'createDir', data.createDir ?? true);
    return () => ({ type, targetDir: target.value, createDir: create.checked });
  }
  if (type === 'export_doc') {
    const dir = field(card, 'outputDir', data.outputDir ?? '.', { placeholder: 'exports' });
    return () => ({ type, outputDir: dir.value, format: 'html' });
  }
  card.append(node('small', '', autoText('queueHint')));
  return () => ({ type });
}

export function createAutomationEditor({ rule, proposal = false, onSave, onCancel, onDryRun }) {
  const form = node('form', 'auto-editor');
  form.onsubmit = event => event.preventDefault();
  const name = field(form, 'name', rule?.name);
  const desc = field(form, 'description', rule?.description, { multi: true });
  const trigger = field(form, 'trigger', rule?.trigger.type ?? 'manual', { items: ['manual', 'on_save'] });
  const autoSave = toggle(form, 'optIn', rule?.trigger.includeAutoSave ?? false);
  trigger.onchange = () => { autoSave.parentNode.hidden = trigger.value !== 'on_save'; };
  trigger.onchange();
  form.append(node('h4', '', autoText('conditions')));
  const glob = field(form, 'glob', rule?.conditions.pathGlob, { placeholder: 'weekly/**/*.md' });
  const conditions = node('div', 'auto-fields');
  for (const c of rule?.conditions.frontmatter ?? []) fieldRow(conditions, c.key, c.value, c.op);
  form.append(conditions, button('addCondition', () => fieldRow(conditions, '', '', 'equals'), 'subtle'),
    node('h4', '', autoText('actions')), node('small', '', autoText('order')));
  const stack = node('div', 'auto-stack');
  function number() {
    [...stack.children].forEach((card, i) => {
      card.querySelector('strong').textContent = (i + 1) + ' · ' + autoText(card.dataset.type);
      card.querySelector('[data-action=up]').disabled = i === 0;
      card.querySelector('[data-action=down]').disabled = i === stack.children.length - 1;
    });
  }
  function addAction(data) {
    const card = node('section', 'auto-card');
    card.dataset.type = data.type;
    const controls = node('div', 'auto-actions');
    controls.append(node('strong'));
    for (const [key, icon] of [['up', '↑'], ['down', '↓'], ['remove', '×']]) {
      const control = button(key, () => {
        if (key === 'up') card.previousElementSibling.before(card);
        if (key === 'down') card.nextElementSibling.after(card);
        if (key === 'remove') card.remove();
        number();
      }, 'icon');
      control.title = autoText(key);
      control.setAttribute('aria-label', autoText(key));
      control.textContent = icon;
      controls.append(control);
    }
    card.append(controls);
    card.read = actionInputs(card, data);
    stack.append(card);
    number();
  }
  for (const a of rule?.actions ?? []) addAction(a);
  const picker = node('div', 'auto-row');
  const pick = field(picker, 'step', types[0], { items: types });
  picker.append(button('addAction', () => addAction({ type: pick.value })));
  form.append(stack, picker);
  const confirm = toggle(form, 'confirm', rule?.confirmBeforeRun ?? true);
  const enabled = proposal ? null : toggle(form, 'enabled', rule?.enabled ?? false);
  function read() {
    return validateRule({
      ...rule, version: 1, name: name.value, description: desc.value.trim(), enabled: proposal ? false : enabled.checked,
      trigger: { type: trigger.value, includeAutoSave: trigger.value === 'on_save' && autoSave.checked },
      conditions: { pathGlob: glob.value.trim(), frontmatter: [...conditions.children].map(c => c.read()) },
      actions: [...stack.children].map(c => c.read()), confirmBeforeRun: confirm.checked,
    });
  }
  const feedback = node('div', 'auto-feedback');
  feedback.setAttribute('role', 'status');
  const submit = callback => async () => {
    try {
      const message = await callback(read());
      feedback.textContent = message ?? '';
      feedback.classList.remove('error');
    } catch (error) {
      feedback.textContent = autoText('invalid') + ' ' + error.message;
      feedback.classList.add('error');
    }
    if (feedback.isConnected) feedback.scrollIntoView({ block: 'nearest' });
  };
  const actions = node('div', 'auto-actions auto-footer');
  actions.append(button('cancel', onCancel, 'subtle'), button('dry', submit(onDryRun)), button(proposal ? 'enable' : 'save', submit(onSave), 'primary'));
  form.append(feedback, actions);
  return form;
}
