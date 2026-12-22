import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TEMPLATE_CATEGORIES,
  BUILTIN_TEMPLATE_VARS,
  sanitizeTemplateFilename,
  extractTemplateVariables,
  renderTemplate,
  validateTemplate,
} from '../src/app/templates/schema.js';
import { getBuiltinTemplates } from '../src/app/templates/presets.js';
import { createTemplateStore } from '../src/app/templates/store.js';

function makeFakeStorage(maxBytes = Infinity) {
  const map = new Map();
  return {
    _map: map,
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      const str = String(v);
      if (str.length > maxBytes) {
        const err = new Error('The quota has been exceeded.');
        err.name = 'QuotaExceededError';
        err.code = 22;
        throw err;
      }
      map.set(k, str);
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function withFakeLocalStorage(storage, fn) {
  const prev = globalThis.localStorage;
  globalThis.localStorage = storage;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
}

test('schema constants match exact shared contract', () => {
  assert.deepEqual(TEMPLATE_CATEGORIES, ['all', 'work', 'tech', 'study', 'personal', 'custom']);
  assert.deepEqual(BUILTIN_TEMPLATE_VARS, ['title', 'date', 'datetime', 'weekday', 'workspace', 'filename']);
});

test('sanitizeTemplateFilename blocks traversal, invalid chars, reserved names, and normalizes .md', () => {
  assert.equal(sanitizeTemplateFilename('weekly-report'), 'weekly-report.md');
  assert.equal(sanitizeTemplateFilename('weekly-report.md'), 'weekly-report.md');
  assert.equal(sanitizeTemplateFilename('NOTES.MD'), 'NOTES.md');
  assert.equal(sanitizeTemplateFilename('  My   Sprint   Plan  '), 'My Sprint Plan.md');
  assert.equal(sanitizeTemplateFilename('a:b*c?d"e<f>g|h'), 'abcdefgh.md');
  assert.equal(sanitizeTemplateFilename('../../etc/passwd'), 'etcpasswd.md');
  assert.equal(sanitizeTemplateFilename('a\\b\\..\\..\\secret.md'), 'absecret.md');
  assert.equal(sanitizeTemplateFilename('..'), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('../..'), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('....'), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('.md'), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('   '), 'untitled.md');
  assert.equal(sanitizeTemplateFilename(''), 'untitled.md');
  assert.equal(sanitizeTemplateFilename(null), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('CON'), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('nul.md'), 'untitled.md');
  assert.equal(sanitizeTemplateFilename('hello\x00world\n.md'), 'helloworld.md');
  const longName = sanitizeTemplateFilename('x'.repeat(200));
  assert.ok(longName.endsWith('.md') && longName.length <= 120);
});

test('extractTemplateVariables deduplicates, parses defaults, and ignores fenced code blocks', () => {
  const doc = [
    '# {{title}} ({{date}})',
    'Author: {{author:Alice}} / {{author:IgnoredLater}}',
    'Link: {{url:https://example.com/a:b}}',
    'Empty default: {{owner:}} and later {{owner:Bob}}',
    '```js',
    'const x = "{{inside_backticks}}";',
    '```',
    '~~~yaml',
    'key: "{{inside_tildes}}"',
    '~~~',
    '````markdown',
    '```',
    '{{inside_nested_fence}}',
    '```',
    '````',
    'Inline `{{outside_inline}}` is outside fenced blocks.',
    '```python',
    '# unclosed fence {{unclosed_var}}',
  ].join('\n');

  const vars = extractTemplateVariables(doc);
  assert.deepEqual(vars, [
    { name: 'title', defaultValue: '', builtin: true },
    { name: 'date', defaultValue: '', builtin: true },
    { name: 'author', defaultValue: 'Alice', builtin: false },
    { name: 'url', defaultValue: 'https://example.com/a:b', builtin: false },
    { name: 'owner', defaultValue: 'Bob', builtin: false },
    { name: 'outside_inline', defaultValue: '', builtin: false },
  ]);
  assert.deepEqual(extractTemplateVariables(''), []);
  assert.deepEqual(extractTemplateVariables(null), []);
});

test('renderTemplate resolves zh/en built-ins, overrides, defaults, suggestedFilename, and protects fences', () => {
  const fixedNow = new Date(2026, 11, 21, 9, 5, 0); // 2026-12-21 Monday 09:05
  const tpl = [
    'Title: {{title}}',
    'Date: {{date}} | Time: {{datetime}} | Day: {{weekday}}',
    'WS: {{workspace}} | File: {{filename}}',
    'Team: {{team:Core}} | Owner: {{owner}} | Reviewer: {{reviewer:TBD}}',
    '```json',
    '{"keep": "{{title}}", "date": "{{date}}", "custom": "{{owner}}"}',
    '```',
  ].join('\r\n');

  const zhRes = renderTemplate(tpl, { owner: 'Alice' }, {
    now: fixedNow,
    lang: 'zh',
    workspaceName: 'LAME Docs',
    title: 'Q4 复盘',
    defaultFileName: '{{date}}-{{title}}.md',
  });
  assert.equal(zhRes.suggestedFilename, '2026-12-21-Q4 复盘.md');
  assert.deepEqual(zhRes.missingVars, []);
  assert.ok(zhRes.content.includes('Title: Q4 复盘\r\n'));
  assert.ok(zhRes.content.includes('Date: 2026-12-21 | Time: 2026-12-21 09:05 | Day: 星期一\r\n'));
  assert.ok(zhRes.content.includes('WS: LAME Docs | File: 2026-12-21-Q4 复盘.md\r\n'));
  assert.ok(zhRes.content.includes('Team: Core | Owner: Alice | Reviewer: TBD\r\n'));
  assert.ok(zhRes.content.includes('{"keep": "{{title}}", "date": "{{date}}", "custom": "{{owner}}"}'));

  const enRes = renderTemplate(
    'Day={{weekday}} Date={{date}} Team={{team:Core}} Missing={{assignee}}',
    { date: '2030-01-02', team: '' },
    { now: fixedNow, lang: 'en', defaultFileName: '{{date}}-{{title}}.md' },
  );
  assert.equal(enRes.content, 'Day=Monday Date=2030-01-02 Team= Missing=');
  assert.equal(enRes.suggestedFilename, '2030-01-02.md');
  assert.deepEqual(enRes.missingVars, ['team', 'assignee']);

  const directFile = renderTemplate('{{filename}}', { filename: '../evil:name' }, { now: fixedNow });
  assert.equal(directFile.suggestedFilename, 'evilname.md');
  assert.equal(directFile.content, 'evilname.md');
});

test('validateTemplate enforces bounds, categories, tags, and rejects invalid inputs', () => {
  const valid = validateTemplate({
    name: '  Sprint Review  ',
    category: 'work',
    description: '  Weekly sprint summary  ',
    defaultFileName: '{{date}}-sprint.md',
    content: '# {{title}}\n\nBody',
    tags: [' Sprint ', 'work', 'WORK'],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.value.name, 'Sprint Review');
  assert.equal(valid.value.description, 'Weekly sprint summary');
  assert.deepEqual(valid.value.tags, ['Sprint', 'work']);

  const invalidCases = [
    null,
    [],
    { name: '', category: 'work', content: 'x' },
    { name: 'a'.repeat(41), category: 'work', content: 'x' },
    { name: 'Ok', category: 'all', content: 'x' },
    { name: 'Ok', category: 'unknown', content: 'x' },
    { name: 'Ok', category: 'work', description: 'd'.repeat(161), content: 'x' },
    { name: 'Ok', category: 'work', description: 123, content: 'x' },
    { name: 'Ok', category: 'work', defaultFileName: 'f'.repeat(81), content: 'x' },
    { name: 'Ok', category: 'work', defaultFileName: 'bad\nname.md', content: 'x' },
    { name: 'Ok', category: 'work', content: '   ' },
    { name: 'Ok', category: 'work', content: 'c'.repeat(50001) },
    { name: 'Ok', category: 'work', content: 'x', tags: 'not-array' },
    { name: 'Ok', category: 'work', content: 'x', tags: Array.from({ length: 13 }, (_, i) => `t${i}`) },
    { name: 'Ok', category: 'work', content: 'x', tags: ['valid', 't'.repeat(25)] },
    { name: 'Ok', category: 'work', content: 'x', tags: [42] },
  ];
  for (const bad of invalidCases) {
    const res = validateTemplate(bad);
    assert.equal(res.ok, false, `expected invalid: ${JSON.stringify(bad)?.slice(0, 80)}`);
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  }
});

test('getBuiltinTemplates provides all 7 valid bilingual presets with rich Markdown & safe fences', () => {
  const expectedIds = ['weekly-report', 'meeting-notes', 'tech-rfc', 'reading-notes', 'postmortem', 'daily-note', 'adr'];
  const fixedNow = new Date(2026, 11, 21, 14, 30, 0);

  for (const lang of ['zh', 'en']) {
    const list = getBuiltinTemplates(lang);
    assert.deepEqual(list.map((t) => t.id), expectedIds);
    for (const tpl of list) {
      assert.equal(tpl.builtin, true);
      const checked = validateTemplate(tpl);
      assert.equal(checked.ok, true, `${lang}/${tpl.id}: ${checked.error}`);
      assert.ok(tpl.content.startsWith('---\n'), `${lang}/${tpl.id} should have YAML frontmatter`);
      assert.ok(tpl.content.includes('| --- |'), `${lang}/${tpl.id} should include a GFM table`);
      assert.ok(tpl.content.includes('- [ ]') || tpl.content.includes('> [!'), `${lang}/${tpl.id} should have task list or callout`);
      const vars = extractTemplateVariables(tpl.content);
      assert.ok(vars.length >= 2, `${lang}/${tpl.id} should contain variables`);
      const rendered = renderTemplate(tpl.content, { title: 'Demo', author: 'Tester', owner: 'Tester' }, {
        now: fixedNow,
        lang,
        workspaceName: 'Workspace',
        defaultFileName: tpl.defaultFileName,
      });
      assert.ok(rendered.suggestedFilename.endsWith('.md'));
      assert.ok(rendered.content.includes('2026-12-21'));
    }
    const rfc = list.find((t) => t.id === 'tech-rfc');
    const rfcRendered = renderTemplate(rfc.content, { title: 'Template Center', author: 'Dev' }, { now: fixedNow, lang });
    assert.ok(rfcRendered.content.includes('"feature": "{{example_placeholder}}"'));
  }

  // Returned items should be defensive clones
  const first = getBuiltinTemplates('zh');
  first[0].tags.push('mutated');
  assert.ok(!getBuiltinTemplates('zh')[0].tags.includes('mutated'));
});

test('createTemplateStore supports CRUD, cross-workspace sharing, export/import, and disambiguation', () => {
  const storage = makeFakeStorage();
  withFakeLocalStorage(storage, () => {
    const storeA = createTemplateStore('/ws/alpha');
    const storeB = createTemplateStore('/ws/beta');

    assert.deepEqual(storeA.listCustom(), { ok: true, value: [] });

    const saved = storeA.saveCustom({
      name: 'Release Checklist',
      category: 'tech',
      description: 'Pre-release checks',
      defaultFileName: 'release-{{date}}.md',
      content: '# Release {{title}}\n\n- [ ] Smoke test',
      tags: ['release'],
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.value.builtin, false);
    assert.equal(saved.value.workspace, '/ws/alpha');
    assert.ok(saved.value.id.startsWith('tpl-'));

    // Global store shares templates across workspaces
    const listB = storeB.listCustom();
    assert.equal(listB.ok, true);
    assert.equal(listB.value.length, 1);
    assert.equal(listB.value[0].id, saved.value.id);

    const fetched = storeB.getCustom(saved.value.id);
    assert.equal(fetched.ok, true);
    assert.equal(fetched.value.name, 'Release Checklist');

    const updated = storeA.updateCustom(saved.value.id, {
      description: 'Updated checks',
      tags: ['release', 'qa'],
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.value.description, 'Updated checks');
    assert.deepEqual(updated.value.tags, ['release', 'qa']);

    // Export & import envelope disambiguates duplicate names
    const exported = storeA.exportTemplate(saved.value.id);
    assert.equal(exported.ok, true);
    assert.equal(exported.value.app, 'LAME');
    assert.equal(exported.value.type, 'document-template');
    assert.equal(exported.value.version, 1);
    assert.equal(typeof exported.json, 'string');

    const imp1 = storeB.importTemplate(exported.json);
    assert.equal(imp1.ok, true);
    assert.equal(imp1.value.name, 'Release Checklist (2)');
    assert.notEqual(imp1.value.id, saved.value.id);

    const imp2 = storeB.importTemplate(exported.value);
    assert.equal(imp2.ok, true);
    assert.equal(imp2.value.name, 'Release Checklist (3)');

    // Plain object import works too
    const plainImp = storeB.importTemplate({
      name: 'Plain Note',
      category: 'personal',
      content: '# {{title}}',
    });
    assert.equal(plainImp.ok, true);
    assert.equal(plainImp.value.name, 'Plain Note');

    // Near 40-char duplicate name stays within 40-char validation limit
    const maxName = 'A'.repeat(40);
    assert.equal(storeA.saveCustom({ name: maxName, category: 'custom', content: '# x' }).ok, true);
    const dupLong = storeA.importTemplate({ name: maxName, category: 'custom', content: '# y' });
    assert.equal(dupLong.ok, true);
    assert.ok(dupLong.value.name.length <= 40 && dupLong.value.name.endsWith(' (2)'));

    // Delete & not-found handling
    const delRes = storeA.deleteCustom(saved.value.id);
    assert.equal(delRes.ok, true);
    assert.equal(storeA.getCustom(saved.value.id).value, null);
    assert.equal(storeA.deleteCustom('missing-id').ok, false);
    assert.equal(storeA.updateCustom('missing-id', { name: 'X' }).ok, false);
    assert.equal(storeA.exportTemplate('missing-id').ok, false);
  });
});

test('createTemplateStore rejects invalid imports, enforces 100-item cap, and propagates quota/storage errors', () => {
  const storage = makeFakeStorage();
  const store = createTemplateStore('/ws', storage);

  for (const bad of [
    '',
    '{not-json',
    '[]',
    123,
    { app: 'OTHER', type: 'document-template', version: 1, template: { name: 'A', category: 'work', content: 'x' } },
    { app: 'LAME', type: 'wrong-type', version: 1, template: { name: 'A', category: 'work', content: 'x' } },
    { app: 'LAME', type: 'document-template', version: 2, template: { name: 'A', category: 'work', content: 'x' } },
    { app: 'LAME', type: 'document-template', version: 1, template: 'not-object' },
    { name: '', category: 'work', content: 'x' },
  ]) {
    const res = store.importTemplate(bad);
    assert.equal(res.ok, false);
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  }

  // Enforce max 100 custom templates
  for (let i = 0; i < 100; i++) {
    const res = store.saveCustom({ name: `Tpl ${i}`, category: 'custom', content: `# Tpl ${i}` });
    assert.equal(res.ok, true, `save #${i} failed: ${res.error}`);
  }
  const overCap = store.saveCustom({ name: 'Tpl 101', category: 'custom', content: '# Over' });
  assert.equal(overCap.ok, false);
  assert.match(overCap.error, /100/);

  // Real storage quota failure propagation
  const tightStorage = makeFakeStorage(400);
  const tightStore = createTemplateStore('/ws', tightStorage);
  const first = tightStore.saveCustom({ name: 'Small', category: 'custom', content: '# Hi' });
  assert.equal(first.ok, true);
  const quotaFail = tightStore.saveCustom({
    name: 'Too Big',
    category: 'custom',
    content: '# ' + 'X'.repeat(500),
  });
  assert.equal(quotaFail.ok, false);
  assert.equal(quotaFail.code, 'QuotaExceededError');
  assert.match(quotaFail.error, /quota/i);
  // Prior valid state remains intact
  assert.equal(tightStore.listCustom().value.length, 1);

  // Corrupted storage JSON is surfaced explicitly (never silently wiped)
  tightStorage._map.set('lame.templates.custom.v1', '{corrupted');
  const corruptRes = tightStore.listCustom();
  assert.equal(corruptRes.ok, false);
  assert.match(corruptRes.error, /Corrupted/i);

  // Missing localStorage backend returns explicit error
  const noBackendStore = withFakeLocalStorage(undefined, () => createTemplateStore('/ws'));
  const noBackendRes = withFakeLocalStorage(undefined, () => noBackendStore.listCustom());
  assert.equal(noBackendRes.ok, false);
  assert.match(noBackendRes.error, /unavailable/i);
});
