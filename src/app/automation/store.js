import { validateRule } from './schema.js';
import { normalizeFsPath } from '../editor/path-wrap-utils.js';

function token(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error('Invalid identifier');
  return value;
}

const statuses = ['success', 'failed', 'skipped', 'cancelled', 'partial', 'queued', 'unchanged'];
const actions = ['update_frontmatter', 'ai_frontmatter', 'ai_transform', 'move_file', 'export_doc', 'sync_knowledge'];
function status(value) {
  if (!statuses.includes(value)) throw new Error('Invalid log status');
  return value;
}
function label(value) {
  return String(value ?? '').split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\b(?:sk-|Bearer\s+|(?:token|key|password)\s*[=:]\s*)\S+/gi, '[redacted]').slice(0, 96);
}

// 只持久化展示所需字段和错误类别，绝不复制原始异常、模型回复或文档正文。
export function sanitizeRunLog(entry) {
  const steps = (entry.steps ?? []).slice(0, 32).map(step => {
    if (!actions.includes(step.type)) throw new Error('Invalid log action');
    return { type: step.type, status: status(step.status) };
  });
  const errorCode = entry.errorCode;
  if (errorCode && !/^[A-Z][A-Z_0-9]{0,39}$/.test(errorCode)) throw new Error('Invalid error code');
  const time = entry.time ?? Date.now();
  const durationMs = entry.durationMs ?? 0;
  if (![time, durationMs].every(t => Number.isFinite(t) && t >= 0)) throw new Error('Invalid log time');
  return { ruleName: label(entry.ruleName), document: label(entry.document ?? entry.path),
    trigger: label(entry.trigger), time, durationMs, status: status(entry.status), steps,
    errorCode: errorCode || (entry.error ? 'EXECUTION_FAILED' : '') };
}

export function createAutomationStore(workspace, storage) {
  if (workspace != null && typeof workspace !== 'string') throw new Error('Invalid workspace');
  const key = 'lame.automation.v1.' + (workspace ? 'ws:' + normalizeFsPath(workspace) : 'global');
  // 同步读改写，同一个 localStorage 条目原子保存规则和提案映射。
  function access(change, persist = true) {
    try {
      const backend = storage ?? globalThis.localStorage;
      const raw = backend.getItem(key);
      const state = raw === null ? { rules: [], logs: [], proposals: {} } : JSON.parse(raw);
      if (!Array.isArray(state.rules) || !Array.isArray(state.logs) || !state.proposals
        || Object.getPrototypeOf(state.proposals) !== Object.prototype) throw new Error('Invalid automation store');
      state.rules = state.rules.map(r => validateRule(r));
      const ids = new Set(state.rules.map(r => token(r.id)));
      if (ids.size !== state.rules.length || Object.values(state.proposals).some(id => !ids.has(id))) {
        throw new Error('Inconsistent automation store');
      }
      state.logs = state.logs.slice(0, 30).map(sanitizeRunLog);
      const value = change(state);
      if (persist) backend.setItem(key, JSON.stringify(state));
      return { ok: true, value, error: null };
    } catch (error) {
      return { ok: false, error: error.message, code: error.name };
    }
  }
  function save(state, rule) {
    const normalized = validateRule(rule);
    const now = Date.now();
    const id = normalized.id ?? crypto.randomUUID();
    const i = state.rules.findIndex(r => r.id === id);
    const next = { ...normalized, id, createdAt: state.rules[i]?.createdAt ?? now, updatedAt: now };
    if (i === -1) state.rules.push(next);
    else state.rules[i] = next;
    return next;
  }
  const proposalKey = ({ workspaceKey = workspace, sessionId, messageId, proposalHash }) => {
    if (workspaceKey !== workspace) throw new Error('Proposal workspace changed');
    return JSON.stringify([sessionId, messageId, proposalHash].map(token));
  };
  const find = (s, k) => s.rules.find(r => r.id === s.proposals[k]) ?? null;
  return {
    listRules: () => access(s => s.rules, false),
    saveRule: rule => access(s => save(s, rule)),
    deleteRule: id => access(s => {
      s.rules = s.rules.filter(r => r.id !== token(id));
      for (const [k, linked] of Object.entries(s.proposals)) if (linked === id) delete s.proposals[k];
    }),
    getProposal: identity => access(s => find(s, proposalKey(identity)), false),
    enableProposal: (identity, rule = identity.rule) => access(s => {
      const k = proposalKey(identity);
      const normalized = validateRule(rule, { proposal: true });
      const existing = find(s, k);
      if (existing) return existing.enabled ? existing : save(s, { ...existing, enabled: true });
      const saved = save(s, { ...normalized, enabled: true });
      s.proposals[k] = saved.id;
      return saved;
    }),
    appendLog: entry => access(s => {
      s.logs.unshift(sanitizeRunLog(entry));
      s.logs.length = Math.min(s.logs.length, 30);
      return s.logs[0];
    }),
    listLogs: () => access(s => s.logs, false),
    clearLogs: () => access(s => { s.logs = []; }),
  };
}
