import { t, locale } from '../i18n.js';
import { choiceDialog } from '../ui.js';
import { describeError } from '../ipc.js';
import { getAutomationGuide } from '../automation/presets.js';
import { summarizeRule } from '../automation/schema.js';
import { describePlan, unwrap } from '../main/automation-host.js';
import { button, node, createAutomationEditor } from './automation-editor.js';

const autoText = key => t('auto.' + key);
export function report(result) {
  if (result.status === 'planned') return autoText('dryTitle') + '\n' + describePlan(result);
  if (result.reason === 'conditions') return autoText('noMatch');
  if (result.reason === 'cooldown') return autoText('cooldown');
  return [autoText(result.status), ...(result.steps ?? []).map(s => autoText(s.type) + ' · ' + autoText(s.status))].join('\n');
}

export function createAutomationsUI({ automation, onUseExample, onRulesChanged, isBusy }) {
  const drawer = document.getElementById('automation-drawer');
  const titlebar = document.getElementById('btn-automations');
  const chip = document.getElementById('chat-auto-chip');
  const chipText = chip?.querySelector('span') || null;
  const badge = titlebar.querySelector('.auto-count');
  const banner = node('div', 'auto-feedback');
  banner.setAttribute('role', 'status');
  let editing = false;
  let helpOpen;
  let generation = 0;
  let running = false;

  function message(text = '', error = false) {
    banner.textContent = text;
    banner.classList.toggle('error', error);
    if (text && !drawer.hidden) drawer.scrollTop = 0;
  }

  function act(key, fn, cls) {
    return button(key, async event => {
      const source = event.currentTarget;
      const epoch = generation;
      source.disabled = true;
      try {
        await fn();
      } catch (error) {
        if (epoch === generation) message((error.partial ? autoText('partial') + ' · ' : '') + describeError(error), true);
      } finally {
        source.disabled = false;
      }
    }, cls);
  }

  function setExpanded(expanded) {
    drawer.hidden = !expanded;
    titlebar.classList.toggle('active', expanded);
    titlebar.setAttribute('aria-pressed', String(expanded));
    if (chip) chip.setAttribute('aria-expanded', String(expanded));
  }

  function close() {
    setExpanded(false);
    editing = false;
  }

  function toolbar(title) {
    const bar = node('div', 'auto-actions auto-title');
    const hide = button('close', () => { close(); titlebar.focus(); }, 'icon');
    hide.setAttribute('aria-label', autoText('close'));
    hide.textContent = '×';
    bar.append(node('h3', '', title));
    if (!editing) bar.append(act('new', () => edit(), 'primary'));
    bar.append(hide);
    drawer.replaceChildren(bar, banner);
  }

  function edit(rule, onSave) {
    setExpanded(true);
    editing = true;
    message();
    toolbar(rule ? autoText('edit') : autoText('new'));
    const back = () => { editing = false; refresh(); drawer.scrollTop = 0; };
    const epoch = generation;
    const form = createAutomationEditor({
      rule, proposal: Boolean(onSave),
      onCancel: back,
      onDryRun: async draft => report(await automation.run(draft, true)),
      onSave: async draft => {
        if (epoch !== generation) throw new Error(autoText('stale'));
        if (onSave) await onSave(draft);
        else unwrap(automation.store().saveRule(draft));
        if (epoch === generation) back();
      },
    });
    drawer.append(form);
    drawer.scrollTop = 0;
    form.elements.namedItem('name').focus();
  }

  function useExample(prompt) {
    if (isBusy()) return message(autoText('busy'), true);
    close();
    onUseExample(prompt);
  }

  async function execute(rule, dryRun) {
    if (running) return;
    const epoch = generation;
    running = true;
    message(autoText('running'));
    try {
      const result = await automation.run(rule, dryRun);
      if (epoch === generation) message(report(result));
    } finally {
      running = false;
      if (!editing) refresh();
    }
  }

  function card(rule, preset, rules) {
    const el = node('article', 'auto-card ' + (preset ? 'auto-preset' : 'auto-rule'));
    const summary = summarizeRule(rule, locale());
    const head = node('div', 'auto-actions');
    head.append(node('strong', '', rule.name), node('span', 'auto-label', summary.trigger));
    if (!preset) {
      const check = node('input', 'auto-toggle');
      check.type = 'checkbox';
      check.setAttribute('role', 'switch');
      check.setAttribute('aria-label', autoText('toggle') + ' · ' + rule.name);
      check.checked = rule.enabled;
      check.onchange = () => {
        const stored = automation.store().saveRule({ ...rule, enabled: check.checked });
        if (!stored.ok) {
          check.checked = rule.enabled;
          message(stored.error, true);
        } else refresh();
      };
      head.append(check);
    }
    el.append(head);
    if (rule.description) el.append(node('p', '', rule.description));
    if (summary.conditions.length) el.append(node('small', 'auto-filter', summary.conditions.join(' · ')));
    el.append(node('small', '', summary.steps.join('  →  ')));
    const buttons = node('div', 'auto-actions');
    if (preset) {
      buttons.append(act('trial', () => execute(rule, true)));
      const added = rules.some(r => r.presetId === rule.presetId);
      const add = act(added ? 'added' : 'add', () => {
        unwrap(automation.store().saveRule({ ...rule, enabled: true }));
        helpOpen = false;
        message();
        refresh();
      }, 'accent');
      add.disabled = added;
      buttons.append(add);
    } else {
      buttons.append(act('run', () => execute(rule, false), 'accent'), act('dry', () => execute(rule, true)),
        act('edit', () => edit(rule), 'subtle'), act('delete', async () => {
          const epoch = generation;
          const answer = await choiceDialog({
            title: autoText('delete'), message: t('auto.deletePrompt', { name: rule.name }),
            buttons: [{ id: 'cancel', label: autoText('cancel') }, { id: 'delete', label: autoText('delete'), variant: 'danger' }],
          });
          if (answer !== 'delete' || epoch !== generation) return;
          unwrap(automation.store().deleteRule(rule.id));
          message();
          refresh();
        }, 'subtle danger'));
    }
    el.append(buttons);
    return el;
  }

  function render(rules, logs) {
    const guide = getAutomationGuide(locale());
    toolbar(autoText('title'));
    const help = node('details', 'auto-help');
    help.open = helpOpen ?? !rules.length;
    help.ontoggle = () => { if (help.isConnected) helpOpen = help.open; };
    help.append(node('summary', '', autoText('help')), node('p', '', guide.help));
    for (const { text } of guide.examples) {
      const chip = node('button', 'auto-example', text);
      chip.type = 'button';
      chip.onclick = () => useExample(text);
      help.append(chip);
    }
    drawer.append(help);
    const presets = node('details', 'auto-presets');
    presets.open = !rules.length || !!drawer.dataset.showPresets;
    presets.ontoggle = () => {
      if (presets.isConnected) drawer.dataset.showPresets = presets.open ? 'yes' : '';
    };
    presets.append(node('summary', '', autoText('presets') + ' · 4'));
    for (const rule of guide.presets) presets.append(card(rule, true, rules));
    drawer.append(presets, node('h4', '', autoText('mine') + ' · ' + rules.length));
    if (!rules.length) drawer.append(node('p', 'auto-empty', autoText('noRules')));
    for (const rule of rules) drawer.append(card(rule, false, rules));
    const log = node('section', 'auto-logs');
    log.append(node('h4', '', autoText('logs')));
    if (!logs.length) log.append(node('p', 'auto-empty', autoText('noLogs')));
    for (const entry of logs) {
      const row = node('details', 'auto-log');
      row.dataset.status = entry.status;
      const title = node('summary');
      title.append(node('strong', '', entry.ruleName), node('span', 'auto-label', autoText(entry.status)));
      title.append(node('small', '', [entry.document, autoText(entry.trigger), new Date(entry.time).toLocaleString(locale())].join(' · ')));
      row.append(title);
      for (const step of entry.steps) row.append(node('p', '', autoText(step.type) + ' · ' + autoText(step.status)));
      if (entry.errorCode) row.append(node('p', 'error', entry.errorCode));
      log.append(row);
    }
    drawer.append(log);
  }

  function updateIndicators(n, error = '') {
    const label = error || (n ? t('auto.count', { n }) : autoText('title'));
    const tip = error || autoText('open');
    badge.hidden = !n && !error;
    badge.textContent = error ? '!' : String(n);
    titlebar.setAttribute('aria-label', label);
    titlebar.title = tip;
    if (chip) {
      chip.classList.toggle('on', n > 0);
      if (chipText) chipText.textContent = error ? autoText('title') + ' !' : label;
      chip.title = tip;
    }
  }

  function refresh() {
    try {
      const store = automation.store();
      const rules = unwrap(store.listRules());
      const n = rules.filter(r => r.enabled).length;
      updateIndicators(n);
      onRulesChanged();
      if (!drawer.hidden && !editing) {
        const top = drawer.scrollTop;
        render(rules, unwrap(store.listLogs()));
        drawer.scrollTop = top;
      }
    } catch (error) {
      updateIndicators(0, describeError(error));
      toolbar(autoText('title'));
      message(describeError(error), true);
    }
  }

  function open() {
    if (!drawer.hidden) return;
    setExpanded(true);
    refresh();
    drawer.focus({ preventScroll: true });
  }

  function toggleDrawer() {
    if (drawer.hidden) open();
    else close();
  }

  if (chip) chip.onclick = toggleDrawer;
  const emptyAutoOpen = document.getElementById('chat-empty-auto-open');
  if (emptyAutoOpen) emptyAutoOpen.onclick = open;
  const emptyAutoTry = document.getElementById('chat-empty-auto-try');
  if (emptyAutoTry) emptyAutoTry.onclick = () => useExample(getAutomationGuide(locale()).examples[0].text);
  drawer.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); titlebar.focus(); }
  });
  function workspaceChanged() {
    generation++;
    editing = false;
    helpOpen = undefined;
    delete drawer.dataset.showPresets;
    message();
    refresh();
  }
  document.addEventListener('languagechange', workspaceChanged);
  refresh();
  return { edit, open, close, toggle: toggleDrawer, refresh, workspaceChanged };
}
