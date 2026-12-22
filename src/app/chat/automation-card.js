import { locale, t } from '../i18n.js';
import { describeError } from '../ipc.js';
import { summarizeRule } from '../automation/schema.js';
import { unwrap } from '../main/automation-host.js';
import { button, node } from './automation-editor.js';
import { report } from './automations-ui.js';

export function automationCard({ msg, retry, automation, automations, session, getWorkspace }) {
  const card = node('article', 'auto-card auto-proposal');
  const proposal = msg.automationProposal;
  const feedback = node('div', 'auto-feedback');
  feedback.setAttribute('role', 'status');
  const failure = error => {
    feedback.classList.add('error');
    feedback.textContent = describeError(error);
  };
  if (msg.status !== 'done' || proposal.status !== 'ready') {
    card.classList.add('invalid');
    card.append(node('strong', '', t('auto.proposalError')), node('p', '', proposal.error),
      button('retry', retry, 'accent'));
    return card;
  }

  const identity = { sessionId: session.id, messageId: msg.id, proposalHash: proposal.hash,
    workspaceKey: getWorkspace() };
  function store() {
    if ((identity.workspaceKey || '__global__') !== session.workspace || identity.workspaceKey !== getWorkspace()
        || !session.messages.includes(msg)) throw new Error(t('auto.stale'));
    return automation.store();
  }
  function enable(rule) {
    const backend = store();
    const saved = unwrap(backend.enableProposal({ ...identity, rule }));
    const persisted = unwrap(backend.getProposal(identity));
    if (!persisted?.enabled || persisted.id !== saved.id) throw new Error(t('auto.proposalError'));
    automations.refresh();
  }

  let linked;
  try {
    linked = unwrap(store().getProposal(identity));
  } catch (error) {
    failure(error);
    card.append(feedback, button('retry', () => automations.refresh()));
    return card;
  }

  const rule = linked ?? proposal.rule;
  const summary = summarizeRule(rule, locale());
  const header = node('div', 'auto-actions');
  const trigger = rule.trigger.includeAutoSave ? summary.trigger
    : t(rule.trigger.type === 'manual' ? 'auto.manual' : 'auto.onSaveBadge');
  header.append(node('strong', '', summary.name), node('span', 'auto-label', trigger));
  if (linked) header.append(node('span', 'auto-label auto-linked', t(linked.enabled ? 'auto.linked' : 'auto.inactive')));
  card.append(header);
  if (rule.description) card.append(node('p', '', rule.description));
  if (summary.conditions.length) card.append(node('p', 'auto-filter', summary.conditions.join(' · ')));
  const steps = node('ol');
  for (const step of summary.steps) steps.append(node('li', '', step));
  card.append(steps, node('small', '', t(rule.confirmBeforeRun ? 'auto.confirm' : 'auto.noConfirm')));

  const actions = node('div', 'auto-actions');
  const action = (key, fn, style) => button(key, async event => {
    const source = event.currentTarget;
    source.disabled = true;
    try {
      feedback.classList.remove('error');
      feedback.textContent = '';
      store();
      await fn();
    } catch (error) {
      failure(error);
    } finally {
      source.disabled = false;
    }
  }, style);
  actions.append(action('trial', async () => {
    feedback.textContent = report(await automation.run(rule, true));
  }), action('customize', () => automations.edit(rule, linked ? undefined : enable)));
  if (!linked?.enabled) actions.append(action('enable', () => enable(proposal.rule), 'primary'));
  card.append(feedback, actions);
  return card;
}
