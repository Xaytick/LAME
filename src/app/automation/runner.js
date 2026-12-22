import { evaluateConditions, validateRule } from './schema.js';
import { expandTemplate, parseFrontmatter, updateFrontmatter, validTags } from './frontmatter-ops.js';
import { normalizeFsPath, isSameOrChildPath } from '../editor/path-wrap-utils.js';

const basename = path => path.slice(path.lastIndexOf('/') + 1);
const join = (root, leaf) => root.replace(/\/$/, '') + '/' + leaf;
const contentTypes = new Set(['update_frontmatter', 'ai_frontmatter', 'ai_transform']);
const ownOrigin = origin => origin === 'automation' || origin?.type === 'automation';
function check(value, message, code = 'INVALID_PLAN') {
  if (!value) throw Object.assign(new Error(message), { code });
}

export function createCommitQueue() {
  const pending = new Map();
  return async function enqueue(tabId, task) {
    const previous = pending.get(tabId);
    let release;
    const current = new Promise(resolve => { release = resolve; });
    pending.set(tabId, current);
    try {
      if (previous) await previous;
      return await task();
    } finally {
      release();
      if (pending.get(tabId) === current) pending.delete(tabId);
    }
  };
}

export function createLoopGuard(clock = Date.now) {
  const paths = new Map();
  const cooldown = new Map();
  const running = new Set();
  function clean() {
    for (const map of [paths, cooldown]) for (const [k, until] of map) if (clock() >= until) map.delete(k);
  }
  return {
    suppress(path) {
      clean();
      paths.set(normalizeFsPath(path), clock() + 2000);
    },
    begin(id, path, origin, { manual = false } = {}) {
      clean();
      const p = normalizeFsPath(path);
      const key = JSON.stringify([id, p]);
      if (ownOrigin(origin) || running.has(key)) return null;
      if (!manual && (paths.has(p) || cooldown.has(key))) return null;
      running.add(key);
      return (applyCooldown = !manual) => {
        running.delete(key);
        if (applyCooldown) cooldown.set(key, clock() + 3000);
      };
    },
  };
}

export async function withAiTimeout(operation, ms, signal) {
  check(Number.isSafeInteger(ms) && ms > 0 && ms <= 2147483647, 'Invalid AI timeout');
  signal?.throwIfAborted();
  let timer;
  let abort;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('AI timeout'), { code: 'AI_TIMEOUT' })), ms);
    abort = () => reject(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([guard, Promise.resolve().then(operation)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function validateTextPath(raw) {
  check(typeof raw === 'string' && /^(?:[a-z]:[\\/]|[\\/])/i.test(raw)
    && !/(?:^|[\\/])\.\.?(?:[\\/]|$)|\0/.test(raw), 'Expected absolute path without traversal');
  return normalizeFsPath(raw);
}

function variables(time, filename) {
  const date = new Date(time);
  const today = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, '0')).join('-');
  return { today, datetime: date.toISOString(), filename };
}

function neededFields(doc, a) {
  const fm = parseFrontmatter(doc);
  return a.fields.filter(key => {
    if (!fm.fields.has(key)) return true;
    if (!a.overwrite) return false;
    const field = fm.fields.get(key);
    check(field.supported && !field.node.type?.startsWith('BLOCK_'), 'Unsupported AI target');
    return true;
  });
}

function aiUpdate(doc, fields, result) {
  const data = typeof result === 'string' ? JSON.parse(result) : result;
  check(data && typeof data === 'object' && !Array.isArray(data)
    && Object.keys(data).length === fields.length && fields.every(k => Object.hasOwn(data, k)), 'Invalid AI fields');
  if (fields.includes('summary')) check(typeof data.summary === 'string' && data.summary.trim(), 'Invalid AI summary');
  if (fields.includes('tags')) check(validTags(data.tags), 'Invalid AI tags');
  return updateFrontmatter(doc, { set: data }, {}, { literal: true });
}

// ctx.skills 是调用方提供的只读技能快照。计划阶段不触发技能迁移、模型调用或存储写入。
export function planAutomation(input, ctx, { matchingOnly = false } = {}) {
  const rule = validateRule(input);
  const { snapshot, workspaceKey, caseInsensitive = false } = ctx;
  check(typeof snapshot === 'string', 'Missing document snapshot');
  const path = validateTextPath(ctx.path);
  const root = workspaceKey ? validateTextPath(workspaceKey) : null;
  const filename = basename(path);
  check(filename && (!root || (isSameOrChildPath(path, root, caseInsensitive) && path.length > root.length)), 'Document outside workspace');
  const relativePath = root ? path.slice(root.length).replace(/^\//, '') : filename;
  const matches = evaluateConditions(rule, { snapshot, relativePath, caseInsensitive });
  if (matchingOnly && !matches) return { matches };
  const vars = variables(ctx.time ?? Date.now(), filename);
  const steps = [];
  let doc = snapshot;
  let target = path;
  let wouldInvokeAI = false;
  let review = false;
  for (const a of rule.actions) {
    const step = { ...a };
    switch (a.type) {
      case 'update_frontmatter':
        doc = updateFrontmatter(doc, a, vars);
        break;
      case 'ai_frontmatter':
        step.requested = neededFields(doc, a);
        if (step.requested.length) wouldInvokeAI = true;
        break;
      case 'ai_transform': {
        const skill = a.skillId && ctx.skills?.find(s => s.id === a.skillId);
        check(!a.skillId || skill?.prompt?.trim(), 'Missing skill: ' + a.skillId);
        step.prompt = expandTemplate(a.skillId ? skill.prompt : a.instruction, { ...ctx.variables, ...vars });
        review ||= a.applyMode === 'review';
        wouldInvokeAI = true;
        break;
      }
      case 'move_file':
        check(root, 'Move requires a workspace');
        target = join(join(root, a.targetDir), filename);
        check(normalizeFsPath(path, caseInsensitive) !== normalizeFsPath(target, caseInsensitive), 'Source equals destination');
        Object.assign(step, { root, from: path, to: target });
        break;
      case 'export_doc': {
        check(root || a.outputDir === '.', 'Only sibling export without workspace');
        const parent = target.slice(0, target.lastIndexOf('/') + 1);
        const dir = a.outputDir === '.' ? parent : join(root, a.outputDir);
        const dest = join(dir, filename.replace(/\.[^.]+$/, '') + '.html');
        check(normalizeFsPath(dest, caseInsensitive) !== normalizeFsPath(target, caseInsensitive), 'Export would replace source');
        Object.assign(step, { root: root ?? normalizeFsPath(parent), docPath: target, dest });
        break;
      }
      case 'sync_knowledge':
        step.paths = [...new Set([path, target])];
        break;
    }
    steps.push(Object.freeze(step));
  }
  return { rule, path, target, snapshot, virtualDoc: doc, vars, review, steps, wouldInvokeAI, matches };
}

function skipReason({ trigger, enabled }, ctx) {
  if (ownOrigin(ctx.origin)) return 'self-write';
  if (ctx.trigger === 'on_save') {
    if (!enabled || trigger.type !== 'on_save') return 'disabled';
    if (ctx.origin === 'autosave') return trigger.includeAutoSave ? null : 'autosave';
    if (!['save', 'saveAs'].includes(ctx.origin)) return 'save-source';
  }
  return null;
}

async function compose(plan, host, options, current) {
  let doc = plan.snapshot;
  const invoke = async fn => {
    await current();
    return withAiTimeout(fn, options.timeoutMs ?? 60000, options.signal);
  };
  for (const step of plan.steps) {
    if (step.type === 'update_frontmatter') doc = updateFrontmatter(doc, step, plan.vars);
    if (step.type === 'ai_frontmatter') {
      const fields = neededFields(doc, step);
      if (fields.length) {
        const data = await invoke(() => host.aiFrontmatter({ doc, fields: [...fields] }));
        doc = aiUpdate(doc, fields, data);
      }
    }
    if (step.type === 'ai_transform') {
      doc = await invoke(() => host.aiTransform({ doc, prompt: step.prompt }));
      check(typeof doc === 'string' && doc.trim(), 'Empty AI result');
    }
  }
  return doc;
}

// assertCurrent 检查绑定、磁盘快照和工作区代次。commit 返回新的 revision / mtime；
// move 在移动后同步标签与历史。宿主共享 enqueue，等待模型和 UI 时不占用写队列。
export function createAutomationRunner(host, { enqueue = createCommitQueue(), guard = createLoopGuard(), store } = {}) {
  async function execute(input, ctx, options) {
    const reason = skipReason(input, ctx);
    if (reason) return { status: 'skipped', reason };
    const plan = planAutomation(input, ctx, { matchingOnly: true });
    if (!plan.matches) return { status: 'skipped', reason: 'conditions' };
    const { rule, path, steps, snapshot } = plan;
    const { tabId, revision, mtime, workspaceKey, workspaceSeq } = ctx;
    check(tabId && [revision, mtime, workspaceSeq].every(Number.isFinite), 'Incomplete document binding');
    const runId = ctx.runId ?? crypto.randomUUID();
    const origin = Object.freeze({ type: 'automation', runId });
    let bound = Object.freeze({ workspaceKey, workspaceSeq, tabId, path, revision, mtime, snapshot, origin, runId });
    const content = steps.filter(a => contentTypes.has(a.type));
    const effects = steps.filter(a => !contentTypes.has(a.type));
    const required = ['assertCurrent'];
    if (rule.confirmBeforeRun) required.push('confirm');
    if (plan.review) required.push('review');
    if (content.length) required.push('historyRecord', 'commit');
    if (steps.some(a => a.type === 'ai_transform')) required.push('aiTransform');
    if (steps.some(a => a.type === 'ai_frontmatter')) required.push('aiFrontmatter');
    const handlers = { move_file: 'move', export_doc: 'exportDoc', sync_knowledge: 'syncKnowledge' };
    for (const a of effects) required.push(handlers[a.type]);
    for (const name of required) check(typeof host[name] === 'function', 'Missing host function: ' + name);
    const manual = (ctx.trigger ?? 'manual') === 'manual';
    const finish = guard.begin(rule.id ?? rule.name, normalizeFsPath(path, ctx.caseInsensitive), ctx.origin, { manual });
    if (!finish) return { status: 'skipped', reason: 'cooldown' };
    const progress = [];
    const current = async () => {
      options.signal?.throwIfAborted();
      check(await host.assertCurrent(bound) === true, 'Document changed', 'STALE_DOCUMENT');
      options.signal?.throwIfAborted();
    };
    try {
      await current();
      if (rule.confirmBeforeRun && await host.confirm(structuredClone(plan), bound) !== true) return { status: 'cancelled' };
      await current();
      let doc = await compose(plan, host, options, current);
      if (plan.review && doc !== snapshot) {
        await current();
        const accepted = await host.review({ bound, doc });
        if (accepted === null) return { status: 'cancelled' };
        check(typeof accepted === 'string', 'Invalid review response');
        doc = accepted;
      }
      return await enqueue(tabId, async () => {
        await current();
        const changed = doc !== snapshot;
        if (changed) {
          const version = await host.historyRecord(bound);
          check(typeof version === 'string' && version.length, 'History recording required', 'HISTORY_REQUIRED');
          await current();
          const saved = await host.commit(bound, doc);
          guard.suppress(normalizeFsPath(path, ctx.caseInsensitive));
          progress.push(...content.map(a => ({ type: a.type, status: 'success' })));
          check(Number.isFinite(saved?.revision) && Number.isFinite(saved?.mtime), 'Missing committed revision');
          bound = Object.freeze({ ...bound, snapshot: doc, revision: saved.revision, mtime: saved.mtime });
        } else {
          progress.push(...content.map(a => ({ type: a.type, status: 'unchanged' })));
        }
        for (const step of effects) {
          await current();
          if (step.type === 'move_file') {
            const moved = await host.move(bound, step);
            for (const p of [path, step.to]) guard.suppress(normalizeFsPath(p, ctx.caseInsensitive));
            progress.push({ type: step.type, status: 'success' });
            check(Number.isFinite(moved?.mtime), 'Missing moved metadata');
            bound = Object.freeze({ ...bound, path: step.to, mtime: moved.mtime, revision: moved.revision ?? bound.revision });
          } else if (step.type === 'export_doc') {
            await host.exportDoc(bound, step);
            progress.push({ type: step.type, status: 'success' });
          } else {
            await host.syncKnowledge(bound, step.paths);
            progress.push({ type: step.type, status: 'queued' });
          }
        }
        return { status: 'success', bound, steps: progress };
      });
    } catch (error) {
      if (error?.partial) {
        for (const p of [path, plan.target]) guard.suppress(normalizeFsPath(p, ctx.caseInsensitive));
      }
      const failedStep = steps[progress.length];
      if (failedStep && !contentTypes.has(failedStep.type)) {
        progress.push({ type: failedStep.type, status: error?.partial ? 'partial' : 'failed' });
      }
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), {
        code: error?.code ?? 'EXECUTION_FAILED', steps: progress, partial: error?.partial === true || progress.some(s => s.status === 'success'),
      });
    } finally {
      finish();
    }
  }
  async function run(input, ctx, options = {}) {
    if (options.dryRun === true) return { status: 'planned', ...planAutomation(input, ctx) };
    check(options.dryRun === undefined || options.dryRun === false, 'Invalid dryRun');
    const time = Date.now();
    const rule = validateRule(input);
    const record = (status, steps, errorCode) => {
      if (!store) return;
      const logged = store.appendLog({
        time, durationMs: Date.now() - time, trigger: ctx.trigger ?? 'manual',
        ruleName: rule.name, document: ctx.path, status, steps, errorCode,
      });
      check(logged.ok, logged.error, 'LOG_WRITE_FAILED');
    };
    let result;
    try {
      result = await execute(rule, ctx, options);
    } catch (error) {
      const code = /^[A-Z][A-Z_0-9]{0,39}$/.test(error.code) ? error.code : 'EXECUTION_FAILED';
      try {
        record(error.partial ? 'partial' : 'failed', error.steps, code);
      } catch (storageError) {
        throw new AggregateError([error, storageError], 'Execution and logging failed');
      }
      throw error;
    }
    try {
      record(result.status, result.steps);
    } catch (error) {
      throw Object.assign(error, { result });
    }
    return result;
  }
  return { run, enqueue, guard };
}
