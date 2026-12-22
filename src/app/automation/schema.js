import { checkKey, isPrimitive, validTags, templateVariables, parseFrontmatter } from './frontmatter-ops.js';
import { unified } from 'unified';
import remarkParse from 'remark-parse';

function requireValid(valid, message) {
  if (!valid) throw new Error(message);
}

function object(v, keys) {
  requireValid(v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v)), 'Expected object');
  if (keys) for (const k of Object.keys(v)) requireValid(keys.includes(k), 'Unknown field: ' + k);
  return v;
}

function string(v, max = 256) {
  requireValid(typeof v === 'string' && v.trim() && v.length <= max && !v.includes('\0'), 'Invalid text');
  return v.trim();
}

function flag(v, initial) {
  requireValid(v === undefined || typeof v === 'boolean', 'Expected boolean');
  return v ?? initial;
}

function choice(value, options) {
  requireValid(options.includes(value), 'Invalid choice: ' + value);
  return value;
}

function list(v, max = 64) {
  requireValid(Array.isArray(v) && v.length <= max, 'Invalid list');
  return v;
}

function relativePath(raw, glob = false) {
  const path = string(raw, 1024);
  requireValid(path === raw && !/[\\:\x00-\x1f<>|"％%]/.test(path), 'Unsafe path');
  for (const part of path.split('/')) {
    requireValid(part && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part), 'Unsafe path');
    requireValid(glob || !/[*?]/.test(part), 'Wildcards only in globs');
    requireValid(!part.includes('**') || part === '**', 'Invalid globstar');
  }
  return path;
}

export function validateTemplate(text) {
  if (typeof text === 'string') {
    for (const key of templateVariables(text)) choice(key, ['today', 'datetime', 'filename']);
  }
}

function action(a) {
  const { type } = object(a);
  const only = (...keys) => object(a, ['type', ...keys]);
  switch (type) {
    case 'update_frontmatter': {
      only('set', 'addTags');
      const set = {};
      const addTags = a.addTags === undefined ? [] : list(a.addTags);
      requireValid(validTags(addTags), 'Invalid tags');
      addTags.forEach(validateTemplate);
      const entries = Object.entries(a.set === undefined ? {} : object(a.set));
      requireValid(entries.length + addTags.length > 0 && entries.length <= 64, 'Invalid field count');
      for (const [key, value] of entries) {
        checkKey(key);
        requireValid(isPrimitive(value) || (key === 'tags' && validTags(value)), 'Invalid scalar');
        if (Array.isArray(value)) list(value).forEach(validateTemplate);
        else validateTemplate(value);
        set[key] = Array.isArray(value) ? [...value] : value;
      }
      requireValid(!addTags.length || !Object.hasOwn(set, 'tags') || validTags(set.tags), 'Expected tags array');
      return { type, set, addTags: [...addTags] };
    }
    case 'ai_frontmatter': {
      only('fields', 'overwrite');
      const fields = list(a.fields, 2).map(k => choice(k, ['summary', 'tags']));
      requireValid(fields.length && new Set(fields).size === fields.length, 'Invalid AI fields');
      return { type, fields, overwrite: flag(a.overwrite, false) };
    }
    case 'ai_transform': {
      only('skillId', 'instruction', 'applyMode');
      const skillId = a.skillId == null ? null : string(a.skillId);
      const instruction = a.instruction == null ? null : string(a.instruction, 8000);
      requireValid(Boolean(skillId) !== Boolean(instruction), 'Expected one skill or instruction');
      validateTemplate(instruction);
      return { type, skillId, instruction, applyMode: choice(a.applyMode === undefined ? 'review' : a.applyMode, ['review', 'direct']) };
    }
    case 'move_file':
      only('targetDir', 'createDir');
      return { type, targetDir: relativePath(a.targetDir), createDir: flag(a.createDir, true) };
    case 'export_doc':
      only('format', 'outputDir');
      return { type, format: choice(a.format, ['html']), outputDir: a.outputDir === '.' ? '.' : relativePath(a.outputDir) };
    case 'sync_knowledge':
      only();
      return { type };
    default:
      throw new Error('Unknown action: ' + type);
  }
}

function condition(c) {
  object(c, ['key', 'op', 'value']);
  const key = checkKey(c.key);
  const op = choice(c.op, ['equals', 'contains', 'exists', 'not_exists']);
  if (op === 'exists' || op === 'not_exists') {
    requireValid(c.value === undefined || c.value === null, 'Unexpected condition value');
    return { key, op };
  }
  requireValid(isPrimitive(c.value) && (op !== 'contains' || typeof c.value === 'string'), 'Invalid condition');
  return { key, op, value: c.value };
}

export function validateRule(rule, { proposal = false } = {}) {
  const keys = ['version', 'name', 'description', 'trigger', 'conditions', 'actions', 'confirmBeforeRun', 'enabled'];
  if (!proposal) keys.push('id', 'presetId', 'createdAt', 'updatedAt');
  object(rule, keys);
  requireValid(rule.version === 1, 'Unsupported rule version');
  requireValid(!proposal || rule.enabled === undefined || rule.enabled === false, 'Model cannot enable a rule');
  const trigger = object(rule.trigger, ['type', 'includeAutoSave']);
  const type = choice(trigger.type, ['manual', 'on_save']);
  const includeAutoSave = flag(trigger.includeAutoSave, false);
  requireValid(!includeAutoSave || type === 'on_save', 'Invalid autosave trigger');
  const c = object(rule.conditions === undefined ? {} : rule.conditions, ['pathGlob', 'frontmatter']);
  const pathGlob = c.pathGlob === undefined || c.pathGlob === '' ? '' : relativePath(c.pathGlob, true);
  const frontmatter = list(c.frontmatter === undefined ? [] : c.frontmatter).map(condition);
  const actions = list(rule.actions, 32).map(action);
  requireValid(actions.length, 'Empty actions');
  let phase = 0;
  for (const a of actions) {
    const next = ['move_file', 'export_doc', 'sync_knowledge'].indexOf(a.type) + 1;
    requireValid(next > phase || (!next && !phase), 'Invalid action order or duplicate side effect');
    phase = next;
  }
  const result = {
    version: 1, name: string(rule.name), description: rule.description === undefined || rule.description === '' ? '' : string(rule.description, 2048),
    enabled: flag(rule.enabled, false), trigger: { type, includeAutoSave }, conditions: { pathGlob, frontmatter },
    actions, confirmBeforeRun: flag(rule.confirmBeforeRun, true),
  };
  for (const k of ['id', 'presetId']) if (rule[k] !== undefined) {
    result[k] = k === 'presetId' && rule[k] === null ? null : string(rule[k]);
  }
  for (const k of ['createdAt', 'updatedAt']) if (rule[k] !== undefined) {
    requireValid(Number.isSafeInteger(rule[k]) && rule[k] >= 0, 'Invalid timestamp');
    result[k] = rule[k];
  }
  return result;
}

export const normalizeRule = validateRule;

// 有界动态规划，避免把不可信通配符编成回溯正则。* 只匹配单段，** 匹配零到多层。
function matchParts(pattern, input, star, matches) {
  let states = new Set([0]);
  for (const token of pattern) {
    if (!states.size) return false;
    if (token === star) {
      for (let i = Math.min(...states); i <= input.length; i++) states.add(i);
    } else {
      const next = new Set();
      for (const i of states) if (i < input.length && matches(token, input[i])) next.add(i + 1);
      states = next;
    }
  }
  return states.has(input.length);
}

export function matchGlob(glob, relative, options = {}) {
  relativePath(glob, true);
  if (!relative || relative.length > 8192) return false;
  const parts = s => (options === true || options.caseInsensitive ? s.toLowerCase() : s).split('/');
  const path = parts(relative.replace(/\\/g, '/'));
  if (path.some(p => !p || p === '.' || p === '..' || p.includes(':'))) return false;
  return matchParts(parts(glob), path, '**', (p, s) =>
    matchParts([...p], [...s], '*', (a, b) => a === '?' || a === b));
}

export function evaluateConditions(rule, ctx) {
  const { pathGlob, frontmatter } = rule.conditions;
  if (pathGlob && !matchGlob(pathGlob, ctx.relativePath, ctx)) return false;
  if (!frontmatter.length) return true;
  const fm = ctx.frontmatter === undefined ? parseFrontmatter(ctx.snapshot) : null;
  const values = fm ? fm.values : object(ctx.frontmatter);
  return frontmatter.every(({ key, op, value }) => {
    const exists = fm ? fm.fields.has(key) : Object.hasOwn(values, key);
    if (op === 'exists') return exists;
    if (op === 'not_exists') return !exists;
    if (!exists) return false;
    if (fm && !fm.fields.get(key).supported) throw new Error('Unsupported condition field: ' + key);
    const actual = values[key];
    if (op === 'equals') return actual === value;
    if (op !== 'contains') throw new Error('Invalid operator');
    return (Array.isArray(actual) || typeof actual === 'string') && actual.includes(value);
  });
}

export function classifyAssistantReply(rawText) {
  const text = String(rawText ?? '').replace(/\r\n?/g, '\n');
  if (!/(?:`{3,}|~{3,})[ \t]*lame-automation/i.test(text)) {
    return { kind: /^(?:REPLACE|DELETE|INSERT)\s+\d+(?:\s*[-–~]\s*\d+)?\s*$/im.test(text) ? 'edit' : 'text', text };
  }
  const invalid = error => ({ kind: 'error', error });
  const fences = [...text.matchAll(/^.*(?:`{3,}|~{3,}).*$/gm)];
  if (fences.length !== 2 || !/^ {0,3}```lame-automation[ \t]*$/.test(fences[0][0])
    || !/^ {0,3}```[ \t]*$/.test(fences[1][0])) return invalid('Expected one closed top-level automation fence');
  if (/^\s*(?:EDIT\b|(?:DELETE|REPLACE|INSERT)\s+\d)/im.test(text)) return invalid('Mixed patch and automation');
  const blocks = unified().use(remarkParse).parse(text).children.filter(n => n.type === 'code');
  if (blocks.length !== 1 || blocks[0].lang !== 'lame-automation') return invalid('Nested proposal');
  const json = blocks[0].value;
  try {
    return { kind: 'proposal', rule: validateRule(JSON.parse(json), { proposal: true }) };
  } catch (error) {
    return invalid(error instanceof SyntaxError ? 'Invalid proposal JSON' : error.message);
  }
}

export function parseAutomationProposal(rawText) {
  const result = classifyAssistantReply(rawText);
  return ['proposal', 'error'].includes(result.kind) ? result : { kind: 'error', error: 'Missing automation proposal' };
}

export function detectAutomationIntent(userText) {
  return /自动化|工作流|每当|保存.{0,8}自动|自动.{0,8}(?:归档|导出|保存)|(?:创建|添加|新建|设置|建).{0,10}(?:规则|流程)|\b(?:automations?|workflows?|on save|automatically|(?:create|add|make) (?:a )?rule)\b/i.test(userText);
}

const labels = {
  update_frontmatter: ['更新元数据', 'Update metadata'], ai_frontmatter: ['AI 生成', 'AI generate'],
  ai_transform: ['AI 编辑', 'AI edit'], move_file: ['移动到', 'Move to'],
  export_doc: ['导出 HTML 到', 'Export HTML to'], sync_knowledge: ['同步知识库', 'Sync knowledge base'],
};
export function summarizeRule(rule, lang = 'zh') {
  const en = lang.startsWith('en');
  const label = (zh, eng) => en ? eng : zh;
  const { trigger, conditions, actions } = rule;
  const ops = { equals: label('等于', 'equals'), contains: label('包含', 'contains'), exists: label('存在', 'exists'), not_exists: label('不存在', 'absent') };
  return {
    name: rule.name,
    trigger: trigger.type === 'manual' ? label('手动', 'Manual') : trigger.includeAutoSave ? label('保存及自动保存', 'Save and autosave') : label('显式保存', 'Explicit save'),
    conditions: [conditions.pathGlob, ...conditions.frontmatter.map(c => [c.key, ops[c.op], Object.hasOwn(c, 'value') ? JSON.stringify(c.value) : ''].join(' ').trim())].filter(Boolean),
    steps: actions.map(a => {
      let detail = a.targetDir || a.outputDir || '';
      if (a.fields) detail = a.fields.join(', ') + (a.overwrite ? label('（覆盖）', ' (overwrite)') : '');
      if (a.set) detail = [...Object.keys(a.set), ...a.addTags.map(t => '#' + t)].join(', ');
      if (a.applyMode) detail = (a.applyMode === 'direct' ? label('直接写入', 'direct') : label('审核', 'review')) + ' · ' + (a.skillId || a.instruction);
      return (labels[a.type][Number(en)] + ' ' + detail).trim();
    }),
  };
}
