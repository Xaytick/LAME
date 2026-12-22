import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateRule, evaluateConditions, matchGlob, classifyAssistantReply, parseAutomationProposal,
  summarizeRule, detectAutomationIntent } from '../src/app/automation/schema.js';
import { parseFrontmatter, updateFrontmatter } from '../src/app/automation/frontmatter-ops.js';
import { getAutomationGuide } from '../src/app/automation/presets.js';
import { createLoopGuard, createCommitQueue, createAutomationRunner, planAutomation } from '../src/app/automation/runner.js';

const update = { type: 'update_frontmatter', set: { status: 'done' }, addTags: ['weekly'] };
const ai = { type: 'ai_frontmatter', fields: ['summary', 'tags'] };
const transform = { type: 'ai_transform', skillId: 'edit' };
const move = { type: 'move_file', targetDir: 'archive' };
const html = { type: 'export_doc', format: 'html', outputDir: 'out' };
const sync = { type: 'sync_knowledge' };
const rule = (...actions) => ({ version: 1, name: 'Weekly', trigger: { type: 'manual' }, actions });
const context = { workspaceKey: '/ws', workspaceSeq: 1, tabId: 'tab', path: '/ws/weekly/a.md',
  revision: 1, mtime: 42, snapshot: 'Original', skills: [{ id: 'edit', prompt: 'Edit {{filename}}' }] };
const wrap = value => '```lame-automation\n' + JSON.stringify(value) + '\n```';

test('v1 defaults and strict whitelist for all action payloads', () => {
  const v = validateRule(rule(update, ai, transform, move, html, sync));
  assert.equal(v.confirmBeforeRun, true);
  assert.equal(v.trigger.includeAutoSave, false);
  assert.equal(v.actions[2].applyMode, 'review');
  assert.equal(v.actions[1].overwrite, false);
  for (const bad of [
    rule(), { ...rule(sync), version: 2 }, { ...rule(sync), enabled: 1 }, { ...rule(sync), trigger: { type: 'timer' } },
    rule({ type: 'shell' }), rule({ ...move, shell: 'run' }), rule({ ...ai, fields: ['other'] }),
    rule({ ...transform, instruction: 'also' }), rule({ ...html, format: 'pdf' }), rule({ ...update, set: { x: '{{bad}}' } }),
    rule(sync, move), rule(move, move), rule(html, update), { ...rule(sync), conditions: { frontmatter: [{ key: 'x', op: 'exec' }] } },
    rule({ ...update, set: JSON.parse('{"__proto__":1}') }),
  ]) assert.throws(() => validateRule(bad));
  for (const targetDir of ['..', './other', '/', 'a/../b', 'a/.. ', 'C:/dir', '\\\\host\\x', 'a\\..\\b', '%2e%2e', 'NUL', 'a\0b', '//host', 'x:alt', 'd/*']) {
    assert.throws(() => validateRule(rule({ ...move, targetDir })), targetDir);
  }
});

test('globstar zero or many levels, single segment wildcards and case', () => {
  for (const p of ['weekly/a.md', 'weekly/2026/a.md', 'weekly/分组/日记/a.md']) assert.ok(matchGlob('weekly/**/*.md', p));
  assert.equal(matchGlob('weekly/*.md', 'weekly/sub/a.md'), false);
  assert.ok(matchGlob('weekly/?.md', 'WEEKLY\\字.MD', { caseInsensitive: true }));
  assert.equal(matchGlob('weekly/?.md', 'weekly/ab.md'), false);
  assert.equal(matchGlob('**/*.md', '../outside.md'), false);
  assert.equal(matchGlob('a.b', 'aXb'), false);
  assert.throws(() => matchGlob('../*', 'x'));
});

test('typed conditions distinguish missing, null, booleans, strings and tag elements', () => {
  const check = (key, op, value) => evaluateConditions(validateRule({ ...rule(sync),
    conditions: { pathGlob: '**/*.md', frontmatter: [{ key, op, value }] } }), {
    relativePath: 'a.md', snapshot: '---\ncount: 2\nok: true\ntags: ["x,y", b]\nnothing: null\n---',
  });
  assert.ok(check('count', 'equals', 2));
  assert.ok(!check('count', 'equals', '2'));
  assert.ok(check('ok', 'equals', true));
  assert.ok(check('nothing', 'exists'));
  assert.ok(check('missing', 'not_exists'));
  assert.ok(check('tags', 'contains', 'x,y'));
  assert.ok(!check('tags', 'contains', 'x'));
});

test('proposal and patch parsing are exclusive, including invalid and truncated replies', () => {
  const good = wrap(rule(update));
  const p = parseAutomationProposal('Plan\n' + good);
  assert.equal(p.kind, 'proposal');
  assert.equal(p.rule.enabled, false);
  assert.equal(classifyAssistantReply('DELETE 2-2\nEND').kind, 'edit');
  assert.equal(classifyAssistantReply('Hi').kind, 'text');
  for (const raw of ['DELETE 2-2\n' + good, good + '\nINSERT 0\nhi\nEND', good + '\n' + good, good.slice(0, -1),
    '```lame-automation\nDELETE 2-2\n```', '```lame-automation\n{bad}\n```', '> ' + good, '```md\n' + good + '\n```',
    '- example\n' + good.replace(/^/gm, '  '),
    wrap({ ...rule(move), enabled: true }), wrap({ ...rule(move), id: 'owned' }), wrap(rule({ type: 'exec' }))]) {
    assert.equal(classifyAssistantReply(raw).kind, 'error', raw);
    assert.ok(parseAutomationProposal(raw).error);
  }
});

test('bilingual examples activate intent and all presets are valid and disabled', () => {
  for (const lang of ['zh', 'en']) {
    const guide = getAutomationGuide(lang);
    assert.ok(guide.help.length && guide.presets.length === 4 && guide.examples.length === 4);
    for (const e of guide.examples) assert.ok(detectAutomationIntent(e.text), e.text);
    for (const preset of guide.presets) {
      const view = summarizeRule(validateRule(preset), lang);
      assert.ok(view.trigger && view.steps.length === preset.actions.length && !preset.enabled);
    }
  }
  assert.equal(detectAutomationIntent('解释这篇文章'), false);
});

test('range edits preserve BOM, CRLF, quoted commas, comments, opaque nodes, body and final newlines', () => {
  const doc = '\uFEFF---\r\n# lead\r\ntags: ["a,b", c] # list\r\nnested:\r\n  key: value\r\nstatus: false # inline\r\n...\r\nBody\r\n\r\n';
  const fm = parseFrontmatter(doc);
  const range = fm.fields.get('tags');
  assert.equal(doc.slice(range.from, range.to), '["a,b", c]');
  assert.deepEqual(fm.values.tags, ['a,b', 'c']);
  const action = { set: { status: true, name: '{{filename}}: {{today}} {{datetime}}' }, addTags: ['c', 'a,b', 'new', 'new'] };
  const vars = { filename: 'a.md', today: '2026-12-19', datetime: '10:00' };
  const next = updateFrontmatter(doc, action, vars);
  assert.equal(next, doc.replace('c]', 'c, "new"]').replace('false', 'true').replace('...', 'name: "a.md: 2026-12-19 10:00"\r\n...'));
  assert.equal(updateFrontmatter(next, action, vars), next);
  assert.throws(() => updateFrontmatter(doc, { set: { nested: 'x' } }));
});

test('block arrays preserve comments and indentation, including insertion at end of header', () => {
  const doc = '---\ntags:\n  - a # first\n  - b\n---\ntext';
  const next = updateFrontmatter(doc, update);
  assert.equal(next, doc.replace('  - b\n', '  - b\n  - "weekly"\nstatus: "done"\n'));
  assert.equal(updateFrontmatter(next, update), next);
  const empty = updateFrontmatter('---\n---\ntext', update);
  assert.equal(empty, updateFrontmatter('text', update));
  assert.equal(updateFrontmatter('\uFEFFtext', update), '\uFEFF' + empty);
  assert.equal(updateFrontmatter('---\nx: # hi\n---', { set: { x: 'null' } }), '---\nx: "null" # hi\n---');
  assert.deepEqual(parseFrontmatter(updateFrontmatter('---\n# header\n---', update)).values.tags, ['weekly']);
});

test('invalid, duplicate, truncated and overlong headers fail explicitly', () => {
  for (const header of ['---\nstatus: draft', '---\nx: [\n---', '---\nx: 1\nx: 2\n---',
    '---\n' + '#\n'.repeat(199) + '---', '---\ntags: [{a: 1}]\n---', '---\nstatus: |\n  old\n---']) {
    assert.throws(() => updateFrontmatter(header, update), header.slice(0, 40));
  }
  assert.throws(() => updateFrontmatter('a', { set: { x: '{{missing}}' } }));
  assert.ok(parseFrontmatter('---\n' + '#\n'.repeat(198) + '---').present);
});

test('real Web Storage persists workspace proposals, caps and sanitizes logs, propagates quota errors', () => {
  execFileSync(process.execPath, ['--experimental-webstorage', '--localstorage-file=:memory:', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createAutomationStore } from './src/app/automation/store.js';
    import { createAutomationRunner } from './src/app/automation/runner.js';
    const data = ${JSON.stringify(rule(sync))};
    const store = createAutomationStore('/ws/');
    const identity = {sessionId:'s',messageId:'m',proposalHash:'hash'};
    const first = store.enableProposal(identity, data);
    assert.equal(first.ok, true, first.error);
    const second = createAutomationStore('/ws').enableProposal(identity, data);
    assert.deepEqual(second, first);
    assert.equal(store.listRules().value.length, 1);
    assert.equal(store.getProposal(identity).value.id, first.value.id);
    assert.equal(createAutomationStore('').listRules().value.length, 0);
    assert.equal(createAutomationStore('/another').getProposal(identity).value, null);
    const runner = createAutomationRunner({}, {store});
    const ctx = {workspaceKey:'/ws',path:'/ws/file.md',snapshot:'abc'};
    await runner.run(data,ctx,{dryRun:true});
    assert.equal(store.listLogs().value.length,0);
    await runner.run(data,{...ctx,origin:'automation'});
    assert.equal(store.listLogs().value[0].status,'skipped');
    await assert.rejects(runner.run(data,ctx), /binding/);
    assert.equal(store.listLogs().value[0].status,'failed');
    for (let i=0; i<35; i++) {
      assert.ok(store.appendLog({time:i,status:'failed',path:'/private/dir/a.md',ruleName:'sk-secret',error:'private',snapshot:'private'}).ok);
    }
    const logs = store.listLogs().value;
    assert.equal(logs.length, 30);
    assert.deepEqual([logs[0].time, logs[29].time], [34,5]);
    assert.equal(logs[0].document,'a.md');
    assert.doesNotMatch(JSON.stringify(logs),/private|secret/);
    const huge = { ...data, actions: Array.from({length:24},()=>({type:'update_frontmatter', set:{x:'x'.repeat(512*1024)}})) };
    const failure = store.saveRule(huge);
    assert.equal(failure.ok, false);
    assert.equal(failure.code, 'QuotaExceededError');
    assert.ok(failure.error);
    assert.equal(store.listRules().value.length, 1);
    assert.ok(store.deleteRule(first.value.id).ok);
    assert.equal(store.getProposal(identity).value, null);
    localStorage.setItem(localStorage.key(0), '{invalid');
    assert.equal(store.listRules().ok, false);
    assert.equal(store.saveRule(data).ok, false);
  `], { stdio: 'inherit' });
});

test('dry run uses the real planner without asking the host to execute any action', async () => {
  const runner = createAutomationRunner({});
  const plan = await runner.run(rule(update, ai, transform, move, html, sync), context, { dryRun: true });
  assert.ok(plan.wouldInvokeAI);
  assert.ok(plan.review);
  assert.equal(plan.target, '/ws/archive/a.md');
  assert.equal(plan.steps[4].docPath, plan.target);
  assert.equal(plan.steps[4].dest, '/ws/out/a.html');
  assert.equal(plan.steps[2].prompt, 'Edit a.md');
  assert.equal(parseFrontmatter(plan.virtualDoc).values.status, 'done');
  assert.equal(context.snapshot, 'Original');
  assert.throws(() => planAutomation(rule(update, transform), { ...context, skills: [] }), /Missing skill/);
  assert.throws(() => planAutomation(rule(transform), { ...context, skills: [{ id: 'edit', prompt: '{{missing}}' }] }), /Missing variable/);
  const global = { ...context, workspaceKey: '' };
  assert.throws(() => planAutomation(rule(move), global));
  assert.throws(() => planAutomation(rule(html), global));
  assert.equal(planAutomation(rule({ ...html, outputDir: '.' }), global).steps[0].dest, '/ws/weekly/a.html');
  assert.throws(() => planAutomation(rule(sync), { ...context, path: '/ws/../bad.md' }));
});

test('origin and cooldown guard prevents delayed loops and concurrent runs', () => {
  let time = 0;
  const guard = createLoopGuard(() => time);
  const done = guard.begin('a', '/ws/a.md', 'save');
  time += 4000;
  assert.equal(guard.begin('a', '/ws/a.md', 'save'), null);
  done();
  guard.suppress('/ws/b.md');
  assert.equal(guard.begin('b', '/ws/b.md', 'save'), null);
  time += 2500;
  assert.equal(guard.begin('a', '/ws/a.md', 'save'), null);
  time += 20000;
  assert.equal(guard.begin('b', '/ws/renamed.md', { type: 'automation', runId: 'r' }), null);
  assert.ok(guard.begin('a', '/ws/a.md', 'save'));
  // Manual runs still block concurrent double-clicks, but allow immediate retry after finish/cancel.
  const manualDone = guard.begin('m', '/ws/m.md', 'manual', { manual: true });
  assert.ok(manualDone);
  assert.equal(guard.begin('m', '/ws/m.md', 'manual', { manual: true }), null);
  manualDone();
  assert.ok(guard.begin('m', '/ws/m.md', 'manual', { manual: true }));
});

test('per-tab commit queue survives failure and allows unrelated tabs through', async () => {
  const enqueue = createCommitQueue();
  const order = [];
  const first = enqueue('x', async () => { await sleep(10); order.push(1); throw new Error('failed'); });
  const second = enqueue('x', () => order.push(2));
  await enqueue('y', () => order.push(0));
  await assert.rejects(first);
  await second;
  assert.deepEqual(order, [0, 1, 2]);
});

function disk(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'lame-run-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const path = join(root, 'a.md');
  fs.writeFileSync(path, context.snapshot);
  const ctx = { ...context, workspaceKey: root, path, mtime: fs.statSync(path).mtimeMs };
  const calls = [];
  const host = {
    assertCurrent: b => fs.readFileSync(b.path, 'utf8') === b.snapshot && fs.statSync(b.path).mtimeMs === b.mtime,
    confirm: () => true,
    historyRecord(b) {
      calls.push('history');
      fs.writeFileSync(join(root, 'history'), b.snapshot, { flag: 'wx' });
      return 'history';
    },
    commit(b, doc) {
      calls.push('commit');
      assert.equal(b.origin.type, 'automation');
      fs.writeFileSync(b.path, doc);
      return { revision: b.revision + 1, mtime: fs.statSync(b.path).mtimeMs };
    },
    move(b, step) {
      calls.push('move');
      fs.mkdirSync(dirname(step.to));
      fs.renameSync(b.path, step.to);
      return { mtime: fs.statSync(step.to).mtimeMs };
    },
    syncKnowledge(b, paths) {
      calls.push('sync');
      fs.writeFileSync(join(root, 'queue'), JSON.stringify(paths));
    },
  };
  return { ctx, host, calls, root };
}

test('real filesystem run commits once after review, moves and queues both paths', async t => {
  const { ctx, host, calls, root } = disk(t);
  host.aiFrontmatter = ({ fields }) => {
    assert.deepEqual(fields, ['summary']);
    return '{"summary":"literal {{today}}"}';
  };
  host.aiTransform = ({ doc, prompt }) => {
    assert.equal(prompt, 'Edit a.md');
    return doc.replace('Original', 'Revised');
  };
  host.review = ({ doc }) => {
    calls.push('review');
    assert.deepEqual(parseFrontmatter(doc).values.tags, ['weekly']);
    assert.equal(parseFrontmatter(doc).values.summary, 'literal {{today}}');
    return doc + '!';
  };
  const runner = createAutomationRunner(host);
  const input = rule(update, ai, transform, move, sync);
  await runner.run(input, ctx, { dryRun: true });
  assert.deepEqual(fs.readdirSync(root), ['a.md']);
  assert.deepEqual(calls, []);
  const result = await runner.run(input, ctx);
  assert.deepEqual(calls, ['review', 'history', 'commit', 'move', 'sync']);
  assert.equal(fs.readFileSync(join(root, 'history'), 'utf8'), ctx.snapshot);
  assert.equal(fs.existsSync(ctx.path), false);
  assert.match(fs.readFileSync(result.bound.path, 'utf8'), /Revised!$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(root, 'queue'))), [ctx.path, result.bound.path]);
  assert.equal((await runner.run(rule(sync), result.bound)).reason, 'self-write');
});

test('stale external edits and unavailable history stop the entire chain', async t => {
  const { ctx, host, calls, root } = disk(t);
  host.historyRecord = () => null;
  await assert.rejects(createAutomationRunner(host).run(rule(update, move), ctx), /History/);
  assert.deepEqual(calls, []);
  host.confirm = () => { fs.writeFileSync(ctx.path, 'external'); return true; };
  await assert.rejects(createAutomationRunner(host).run(rule(update, move), ctx), /changed/);
  assert.deepEqual(fs.readdirSync(root), ['a.md']);
  assert.equal(fs.readFileSync(ctx.path, 'utf8'), 'external');
});

test('save source, opt-in and rejection prevent effects', async t => {
  const { ctx, host, calls } = disk(t);
  const input = { ...rule(update, move), trigger: { type: 'on_save' }, enabled: true };
  const runner = createAutomationRunner(host);
  for (const origin of ['close', 'exit', 'autosave', 'automation']) {
    assert.equal((await runner.run(input, { ...ctx, trigger: 'on_save', origin })).status, 'skipped');
  }
  host.confirm = () => false;
  input.trigger.includeAutoSave = true;
  assert.equal((await runner.run(input, { ...ctx, trigger: 'on_save', origin: 'autosave' })).status, 'cancelled');
  assert.deepEqual(calls, []);
});

test('invalid AI responses, review cancellation and late AI results cannot commit', async t => {
  const { ctx, host, calls, root } = disk(t);
  host.aiFrontmatter = () => ({ summary: 'test', tags: ['x'], extra: 'bad' });
  await assert.rejects(createAutomationRunner(host).run(rule(ai, move), ctx), /Invalid AI fields/);
  host.aiTransform = () => 'review me';
  host.review = () => null;
  assert.equal((await createAutomationRunner(host).run(rule(transform, move), ctx)).status, 'cancelled');
  host.aiTransform = async () => { await sleep(20); return 'late'; };
  await assert.rejects(createAutomationRunner(host).run(rule({ ...transform, applyMode: 'direct' }, move), ctx, { timeoutMs: 2 }), /timeout/);
  await sleep(30);
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(root), ['a.md']);
  assert.equal(fs.readFileSync(ctx.path, 'utf8'), ctx.snapshot);
});

test('partial execution identifies completed steps and stops before sync', async t => {
  const { ctx, host, calls, root } = disk(t);
  fs.mkdirSync(join(root, 'archive'));
  await assert.rejects(createAutomationRunner(host).run(rule(update, move, sync), ctx),
    e => e.partial && e.steps.length === 2 && e.steps[0].status === 'success'
      && e.steps[1].type === 'move_file' && e.steps[1].status === 'failed' && e.code === 'EEXIST');
  assert.deepEqual(calls, ['history', 'commit', 'move']);
  assert.equal(parseFrontmatter(fs.readFileSync(ctx.path, 'utf8')).values.status, 'done');
});

test('on-save eligibility accepts Save As and rejects non-user origins, including delayed self writes', async t => {
  const { ctx, host, calls } = disk(t);
  const saved = { ...rule(sync), trigger: {type:'on_save',includeAutoSave:true}, enabled:true };
  const runner = createAutomationRunner(host);
  for (const origin of ['close', 'closeAll', 'quit', 'cancel', 'failed', {type:'automation',runId:'old'}]) {
    const result = await runner.run(saved, {...ctx,trigger:'on_save',origin});
    assert.equal(result.status, 'skipped');
  }
  assert.deepEqual(calls, []);
  const result = await runner.run(saved, {...ctx,trigger:'on_save',origin:'saveAs'});
  assert.equal(result.steps[0].status, 'queued');
  assert.deepEqual(calls, ['sync']);
});

test('review and workspace switch revalidate bound identity before history or disk mutation', async t => {
  const { ctx, host, calls } = disk(t);
  let seq = ctx.workspaceSeq;
  const checkDisk = host.assertCurrent;
  host.assertCurrent = bound => seq === bound.workspaceSeq && checkDisk(bound);
  host.aiTransform = ({doc}) => doc + ' edited';
  host.review = ({doc}) => { seq++; return doc; };
  await assert.rejects(createAutomationRunner(host).run(rule(transform,move),ctx),e => e.code === 'STALE_DOCUMENT');
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(ctx.path,'utf8'),ctx.snapshot);
});

test('drawer locale dictionaries cover every action, trigger, condition, status and placeholder symmetrically', async () => {
  const {zhBase} = await import('../src/app/locales/zh.js');
  const {enBase} = await import('../src/app/locales/en.js');
  const keys = base => Object.keys(base).filter(s => s.startsWith('auto.')).sort();
  assert.deepEqual(keys(zhBase),keys(enBase));
  for (const key of keys(zhBase)) {
    assert.deepEqual(zhBase[key].match(/\{\w+\}/g),enBase[key].match(/\{\w+\}/g));
  }
  for (const key of [update.type,ai.type,transform.type,move.type,html.type,sync.type,'equals','contains','exists',
    'not_exists','on_save','manual','autosave','queued','success','failed','partial','skipped','cancelled','unchanged']) {
    assert.ok(zhBase['auto.'+key] && enBase['auto.'+key],key);
  }
});
