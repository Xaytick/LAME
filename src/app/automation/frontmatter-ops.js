// YAML 仅用于类型检查和定位。绝不整体序列化用户的头部。
import { parseDocument, isMap, isScalar, isSeq } from 'yaml';

export function checkKey(key) {
  if (typeof key !== 'string' || !/^[\p{L}\p{N}_.-]+(?: [\p{L}\p{N}_.-]+)*$/u.test(key)
    || ['__proto__', 'prototype', 'constructor', '-', '...', '---'].includes(key)) {
    throw new Error('Invalid frontmatter key');
  }
  return key;
}

export const isPrimitive = v => v === null || ['string', 'boolean'].includes(typeof v) || Number.isFinite(v);
export const validTags = v => Array.isArray(v) && v.every(t => typeof t === 'string' && t.trim());
export function templateVariables(text) {
  const keys = [];
  const rest = text.replace(/\{\{\s*([\w\p{L}]+)\s*\}\}/gu, (_, key) => {
    keys.push(key);
    return '';
  });
  if (/\{\{|\}\}/.test(rest)) throw new Error('Invalid template');
  return keys;
}

export function expandTemplate(text, vars) {
  for (const key of templateVariables(text)) {
    if (!Object.hasOwn(vars, key) || !String(vars[key] ?? '').trim()) throw new Error('Missing variable: ' + key);
  }
  return text.replace(/\{\{\s*([\w\p{L}]+)\s*\}\}/gu, (_, key) => String(vars[key]));
}

function bounds(doc) {
  const start = doc.startsWith('\uFEFF') ? 1 : 0;
  const eol = doc.match(/\r?\n/)?.[0] || '\n';
  const open = /^---[ \t]*(?:\r?\n|$)/.exec(doc.slice(start));
  if (!open) return { present: false, start, from: start, to: start, eol };
  const from = start + open[0].length;
  let pos = from;
  for (let line = 2; line <= 200; line++) {
    const nl = doc.indexOf('\n', pos);
    const raw = doc.slice(pos, nl < 0 ? doc.length : nl);
    if (/^(---|\.\.\.)[ \t]*\r?$/.test(raw)) return { present: true, start, from, to: pos, eol };
    if (nl < 0) throw new Error('Unclosed frontmatter');
    pos = nl + 1;
  }
  throw new Error('Frontmatter exceeds 200 lines');
}

export function parseFrontmatter(doc) {
  if (typeof doc !== 'string') throw new Error('Expected Markdown text');
  const scope = bounds(doc);
  const { from, to } = scope;
  const values = Object.create(null);
  const fields = new Map();
  const result = { ...scope, fields, values };
  if (from === to) return result;
  const parsed = parseDocument(doc.slice(from, to), { uniqueKeys: true, prettyErrors: false });
  if (parsed.errors.length || parsed.warnings.length) {
    throw new Error('Invalid frontmatter: ' + (parsed.errors[0] || parsed.warnings[0]).code);
  }
  if (!parsed.contents) return result;
  if (!isMap(parsed.contents) || parsed.contents.flow) throw new Error('Expected block mapping');
  for (const { key, value: node } of parsed.contents.items) {
    if (!isScalar(key) || !node?.range) throw new Error('Unsupported YAML key');
    const name = String(key.value);
    if (fields.has(name)) throw new Error('Duplicate frontmatter key');
    const simple = n => isScalar(n) && !n.anchor && !n.tag && isPrimitive(n.value);
    const seq = name === 'tags' && isSeq(node) && !node.anchor && !node.tag
      && node.items.every(n => simple(n) && typeof n.value === 'string');
    const supported = simple(node) || seq;
    if (supported) values[name] = seq ? node.items.map(n => n.value) : node.value;
    fields.set(name, { node, supported, from: from + node.range[0], to: from + node.range[1] });
  }
  return result;
}

function appendTags(doc, fm, field, tags) {
  const { node, from, to } = field;
  const encoded = tags.map(t => JSON.stringify(t));
  if (node.flow) {
    const last = node.items.at(-1);
    const at = last ? fm.from + last.range[1] : from + 1;
    return [at, at, (last ? ', ' : '') + encoded.join(', ')];
  }
  const indent = doc.slice(doc.lastIndexOf('\n', from - 1) + 1, from);
  if (!/^ *$/.test(indent)) throw new Error('Unsupported sequence indentation');
  return [to, to, encoded.map(v => indent + '- ' + v + fm.eol).join('')];
}

export function updateFrontmatter(doc, { set = {}, addTags = [] }, vars = {}, { literal = false } = {}) {
  const fm = parseFrontmatter(doc);
  const changes = new Map();
  const expand = v => !literal && typeof v === 'string' ? expandTemplate(v, vars) : v;
  if (!validTags(addTags)) throw new Error('Invalid tags');
  for (const [key, raw] of Object.entries(set)) {
    checkKey(key);
    if (key === 'tags' && validTags(raw)) changes.set(key, [...new Set(raw.map(expand))]);
    else if (isPrimitive(raw)) changes.set(key, expand(raw));
    else throw new Error('Unsupported field value');
  }
  if (addTags.length) {
    const old = changes.has('tags') ? changes.get('tags') : fm.fields.has('tags') ? fm.values.tags : [];
    if (!validTags(old)) throw new Error('Expected tags array');
    changes.set('tags', [...new Set([...old, ...addTags.map(expand)])]);
  }
  const edits = [];
  const extra = [];
  for (const [key, value] of changes) {
    const field = fm.fields.get(key);
    const encoded = JSON.stringify(value);
    if (!field) {
      extra.push(key + ': ' + encoded);
      continue;
    }
    const { node, from, to, supported } = field;
    if (!supported || node.type?.startsWith('BLOCK_')) throw new Error('Unsupported target: ' + key);
    const prev = fm.values[key];
    if (JSON.stringify(prev) === encoded) continue;
    if (isSeq(node)) {
      if (!validTags(value)) throw new Error('Expected tags array');
      if (prev.every((tag, i) => tag === value[i])) {
        edits.push(appendTags(doc, fm, field, value.slice(prev.length)));
        continue;
      }
      if (node.items.some(n => n.comment || n.commentBefore) || doc.slice(from, to).includes('#')) {
        throw new Error('Cannot replace commented sequence');
      }
    }
    const empty = from === to;
    const prefix = empty && doc[from - 1] === ':' ? ' ' : '';
    const suffix = empty && doc[to] === '#' ? ' ' : isSeq(node) && !node.flow ? fm.eol : '';
    edits.push([from, to, prefix + encoded + suffix]);
  }
  if (extra.length) {
    const line = fm.eol;
    const body = extra.join(line) + line;
    edits.push([fm.to, fm.to, fm.present ? body : '---' + line + body + '---' + (doc.length > fm.start ? line : '')]);
  }
  let output = doc;
  for (const [a, b, value] of edits.reverse().sort((x, y) => y[0] - x[0])) {
    output = output.slice(0, a) + value + output.slice(b);
  }
  const check = parseFrontmatter(output);
  for (const [key, value] of changes) {
    if (JSON.stringify(check.values[key]) !== JSON.stringify(value)) throw new Error('Unsafe YAML update: ' + key);
  }
  return output;
}
