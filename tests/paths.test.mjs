import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isCaseInsensitivePlatform, normalizePath, basename, dirname, joinPath, sepFor, samePath,
  isSameOrChildPath, relativeToWorkspace, shortenHomePath, formatDisplayPath, formatMarkdownLink, rebasePathPrefix,
} from '../src/app/paths.js';
import { scopeMatchesPath, scopeRootWithin } from '../src/app/knowledge-path.js';

const storage = new Map();
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (k,v) => storage.set(k,v) };
globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { readyState: 'loading', documentElement: { dataset: {} } });
const { createPathActions, moveDestinations } = await import('../src/app/path-actions.js');
const { createKnowledgeService } = await import('../src/app/knowledge-service.js');
const { knowledgeRelocateScopes } = await import('../src/app/ipc.js');
const { DICT } = await import('../src/app/i18n.js');

const linux = { os: 'linux' };
const mac = { os: 'macos' };
const win = { os: 'windows' };
const raw = String.raw;

test('platform selection honors explicit, DOM and Node environments', () => {
  assert.equal(isCaseInsensitivePlatform(), ['darwin', 'win32'].includes(process.platform));
  for (const os of ['darwin', 'macos', 'windows', 'win32']) assert.equal(isCaseInsensitivePlatform(os), true);
  document.documentElement.dataset.os = 'windows';
  assert.equal(isCaseInsensitivePlatform(), true);
  assert.equal(isCaseInsensitivePlatform('linux'), false);
  document.documentElement.dataset.os = 'linux';
  assert.equal(isCaseInsensitivePlatform(), false);
});

test('verbatim Windows paths, UNC shares, drive roots and lexical traversal', () => {
  for (const [path, expected] of [
    [null, ''], ['', ''], ['.', '.'], ['///', '/'], ['/a//b/./../../..', '/'],
    ['one/../../two', '../two'], ['a/..', '.'], ['C:/../', 'C:/'],
    [raw`\\?\C:\Users\MiXeD\..\File.md`, 'C:/Users/File.md'],
    [raw`\\.\D:\one\\two\.`, 'D:/one/two'],
    [raw`\\?\UNC\Host\Share\..\Notes`, '//Host/Share/Notes'],
    [raw`\\host\share\a\..\..\keep`, '//host/share/keep'],
    ['/One//Two///Three/', '/One/Two/Three'],
  ]) {
    assert.equal(normalizePath(path), expected);
    assert.equal(normalizePath(expected), expected);
  }
  assert.equal(normalizePath('C:/A/B', { caseInsensitive: true }), 'c:/a/b');
});

test('native separator, basename, dirname and join preserve roots', () => {
  assert.equal(sepFor('C:\\dir'), '\\');
  assert.equal(sepFor('/d'), '/');
  assert.equal(basename('C:\\dir\\file.md'), 'file.md');
  assert.equal(basename('/ws/dir/'), 'dir');
  assert.equal(dirname('note.md'), '');
  assert.equal(dirname('/note.md'), '/');
  assert.equal(dirname('C:\\note.md'), 'C:\\');
  assert.equal(dirname('//host/share/note.md'), '//host/share');
  assert.equal(joinPath('/', 'docs'), '/docs');
  assert.equal(joinPath('/ws/', '/docs/a.md'), '/ws/docs/a.md');
  assert.equal(joinPath('D:\\Data\\', 'docs/a.md'), 'D:\\Data\\docs\\a.md');
  assert.equal(joinPath('', 'one'), 'one');
  assert.equal(joinPath('/ws', ''), '/ws');
});

test('case policy, segment boundaries, non-ASCII folding and root isolation', () => {
  assert.equal(samePath(null, ''), false);
  assert.equal(samePath('/Docs', '/docs', linux), false);
  assert.ok(samePath('/Docs/', '/docs', mac));
  assert.ok(samePath('D:/Docs/./File', 'd:\\docs\\file', win));
  assert.ok(!samePath('/Docs', '/docs', { ...mac, caseInsensitive: false }));
  assert.ok(isSameOrChildPath('./x', '.'));
  assert.ok(!isSameOrChildPath('../outside', '.'));
  assert.ok(!isSameOrChildPath('//host/share', '/'));
  assert.ok(!isSameOrChildPath('/docs-old', '/docs'));
  assert.equal(relativeToWorkspace('/a/../b', '/a'), null);
  assert.equal(relativeToWorkspace('/a', ''), null);
  assert.equal(relativeToWorkspace('/ws', '/ws/'), '');
  assert.equal(relativeToWorkspace('/A/b', '/'), 'A/b');
  assert.equal(relativeToWorkspace('/İ/Foo.md', '/i\u0307', mac), 'Foo.md');
  assert.equal(relativeToWorkspace('c:\\Work\\README.md', 'C:/', win), 'Work/README.md');
  assert.equal(relativeToWorkspace('C:/work/a', 'D:/work', win), null);
  assert.equal(relativeToWorkspace('//host/share/Data', '//HOST/SHARE', win), 'Data');
});

test('display and home shortening do not expose the username or lose the full path', () => {
  assert.equal(shortenHomePath('/home/alex'), '~');
  assert.equal(shortenHomePath('C:\\Users\\Alex\\Notes'), '~/Notes');
  assert.equal(shortenHomePath('/homework/a'), '/homework/a');
  assert.deepEqual(formatDisplayPath('/Users/a/doc.md', '/other'), {
    full: '/Users/a/doc.md', name: 'doc.md', dir: '~', display: '~/doc.md', relative: null, inWorkspace: false,
  });
  assert.deepEqual(formatDisplayPath('D:\\Docs\\A\\b.md', 'd:/docs', win), {
    full: 'D:/Docs/A/b.md', name: 'b.md', dir: 'A', display: 'A/b.md', relative: 'A/b.md', inWorkspace: true,
  });
  assert.equal(formatDisplayPath('/ws/a.md','/ws').dir, '');
  assert.equal(formatDisplayPath('/ws','/ws').display, 'ws');
});

test('Markdown links choose the document, workspace or filename, escaping labels and URL delimiters', () => {
  assert.equal(formatMarkdownLink('/w/images/A (1).png', '/w/docs/a.md','/w'),
    '[A (1).png](../images/A%20%281%29.png)');
  assert.equal(formatMarkdownLink('/w/b#1?.md','/w/a.md','/w',{ label:'a[b]' }), '[a\\[b\\]](b%231%3F.md)');
  assert.equal(formatMarkdownLink('/w/子/Note.md', null, '/w'), '[Note.md](子/Note.md)');
  assert.equal(formatMarkdownLink('/other/A B.md', null, '/w'), '[A B.md](A%20B.md)');
  assert.equal(formatMarkdownLink('C:\\Docs\\A.md','c:/docs/sub/b.md', null, win), '[A.md](../A.md)');
  assert.equal(formatMarkdownLink('D:/Out/a.md','C:/docs/b.md', null, win), '[a.md](D:/Out/a.md)');
});

test('rebasing retains suffix spelling without matching neighbors', () => {
  assert.equal(rebasePathPrefix('/ws/a.md', '/ws/a.md', '/ws/new.md'), '/ws/new.md');
  assert.equal(rebasePathPrefix('C:\\WS\\One\\A.md','c:/ws/one','D:/New',win),'D:\\New\\A.md');
  assert.equal(rebasePathPrefix('/docs/sub/a','/docs','/'), '/sub/a');
  assert.equal(rebasePathPrefix('/docs-backup/file','/docs','/new'), null);
  assert.equal(rebasePathPrefix('/DOCS/n','/docs','/new',linux), null);
});

test('scope matching checks canonical and display roots with file-only equality', () => {
  const dir = { kind: 'workspace', rootPath: '/var/docs', canonicalRoot: '/private/var/docs' };
  assert.ok(scopeMatchesPath(dir, '/var/docs/n.md'));
  assert.ok(scopeMatchesPath(dir, '/private/var/docs/n.md'));
  assert.ok(!scopeMatchesPath(dir, '/var/Docs/n.md', linux));
  assert.ok(scopeMatchesPath(dir, '/var/Docs/n.md', mac));
  assert.ok(!scopeMatchesPath(dir, '/var/docs-backup/n.md'));
  assert.ok(!scopeMatchesPath({ ...dir, kind: 'file' }, '/var/docs/n.md'));
  assert.ok(scopeRootWithin(dir,'/var'));
  assert.ok(!scopeRootWithin(dir,'/va'));
  assert.ok(!scopeRootWithin(dir,'/Var', linux));
  assert.ok(!scopeMatchesPath(null, '/ws'));
  assert.ok(!scopeRootWithin({}, '/'));
});

function serviceFor(ipc) {
  const events = new EventTarget();
  return createKnowledgeService({ ipc, listen: async (event, handler) => {
    events.addEventListener(event, handler);
    return () => events.removeEventListener(event, handler);
  } });
}

const base = (id, rootPath, usageStatus = 'enabled') => ({
  id, name: id.toUpperCase(), usageStatus, scopes: [{ kind: 'dir', rootPath }],
});

test('coverage is synchronous and unique per base, exact scope wins, disabled status retained', async () => {
  const parent = base('docs', '/docs');
  parent.scopes.push({ kind: 'file', rootPath: '/docs/a.md' });
  let reads = 0;
  const service = serviceFor({ knowledgeList: async () => {
    reads++;
    return [parent, base('disabled','/docs','disabled'), base('other','/docs-old')];
  } });
  assert.deepEqual(service.getCoverageForPath('/docs/a.md'), []);
  await service.refresh();
  assert.deepEqual(service.getCoverageForPath('/docs/a.md'), [
    { id:'docs', name:'DOCS', kind:'file', usageStatus:'enabled', exact:true },
    { id:'disabled', name:'DISABLED', kind:'dir', usageStatus:'disabled', exact:false },
  ]);
  assert.equal(service.getCoverageForPath('/docs')[0].exact, true);
  assert.equal(service.getCoverageForPath('/Docs').length, 0);
  assert.equal(reads, 1);
});

test('relocation sends camelCase IPC, refreshes and reconciles each enabled overlapping base once', async () => {
  const bases = [base('old','/one'),base('new','/two'),base('nested','/two/docs/nested'),
    base('explicit','/real/new'),base('disabled','/one','disabled'),base('unrelated','/one/docs-backup')];
  const events = [];
  window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
    events.push([cmd,args]);
    return ['explicit','new','disabled'];
  } };
  const svc = serviceFor({ knowledgeRelocateScopes, knowledgeList: async () => {
    events.push('read');
    return bases;
  }, knowledgeSync: async id => { events.push(['sync',id]); return { status:'ready' }; } });
  assert.deepEqual(await svc.relocateScopes('/one/docs','/two/docs'), ['explicit','new','disabled']);
  assert.deepEqual(events.slice(0,2), [['knowledge_relocate_scopes',{fromPath:'/one/docs',toPath:'/two/docs'}],'read']);
  assert.deepEqual(events.filter(e => e[0] === 'sync').map(e => e[1]), ['old','new','nested','explicit']);
  assert.ok(svc.getState().loaded);
});

test('relocation errors propagate before list refresh or sync', async () => {
  const service = serviceFor({ async knowledgeRelocateScopes() { throw new Error('grant refused'); } });
  await assert.rejects(service.relocateScopes('/a','/b'), /grant refused/);
  assert.equal(service.getState().loaded, false);
});

test('a move while indexing schedules one follow-up sync after publication', async () => {
  const busy = Promise.withResolvers();
  const started = Promise.withResolvers();
  let count = 0;
  const svc = serviceFor({
    knowledgeRelocateScopes: async () => ['kb'], knowledgeList: async () => [base('kb','/new')],
    async knowledgeSync() {
      if (++count === 1) { started.resolve(); await busy.promise; }
      return { status:'ready' };
    },
  });
  const indexing = svc.sync('kb');
  await started.promise;
  await svc.relocateScopes('/old','/new');
  assert.equal(count,1);
  busy.resolve();
  await indexing;
  assert.equal(count,2);
  assert.equal(svc.getStaleInfo('kb'),null);
});

function actionFixture(overrides = {}) {
  const writes = [], notices = [], chat = [];
  const refs = { chat: { open: () => chat.push('open'), addPaths: paths => chat.push(paths) } };
  const ctx = { state: { workspace: '/w', os: 'linux', workspaceSeq: 1 }, refs,
    activeTab: () => ({ path: '/w/docs/file.md' }) };
  const actions = createPathActions(ctx, {
    clipboard: { writeText: text => writes.push(text) },
    toast: (text, opts) => notices.push({ text, opts }),
    ...overrides,
  });
  return { actions, writes, notices, chat, ctx };
}

test('copy actions read the current workspace and tab, notify on outside path and preserve clipboard errors', async () => {
  const { actions, writes, notices, ctx } = actionFixture();
  await actions.copyRelativePath('/w/one.md');
  await actions.copyRelativePath('/w');
  await actions.copyRelativePath('/w-old/external');
  await actions.copyAbsolutePath('/w/one.md');
  await actions.copyMarkdownLink('/w/new (1).md');
  ctx.activeTab = () => null;
  await actions.copyMarkdownLink('/w/docs/note.md');
  assert.deepEqual(writes, ['one.md','.','/w-old/external','/w/one.md',
    '[new (1).md](../new%20%281%29.md)','[note.md](docs/note.md)']);
  assert.match(notices[2].text, /工作区外/);
  const failed = actionFixture({ clipboard: { writeText: async () => { throw new Error('denied'); } } });
  await assert.rejects(failed.actions.copyAbsolutePath('/one'), /denied/);
  assert.deepEqual(failed.notices, []);
});

test('attachment opens Agent before awaiting addPaths', async () => {
  const { chat, actions, notices } = actionFixture();
  await actions.attachToAgent('/w/note.md');
  assert.deepEqual(chat, ['open',['/w/note.md']]);
  assert.match(notices[0].text, /note\.md/);
});

test('shared menu shows coverage, adds a file once, creates a named directory base, and syncs both', async () => {
  const calls = [];
  const bases = [base('included','/w'), base('other','/two')];
  const service = serviceFor({
    async knowledgeList() { return bases; },
    async knowledgeAddSources(id, sources) {
      calls.push(['add',id,sources]);
      bases[1].scopes.push(...sources.map(s => ({ kind:s.kind, rootPath:s.path })));
      return bases[1];
    },
    async knowledgeCreate(name, sources) {
      calls.push(['new',name,sources]);
      const added = base(name, sources[0].path);
      bases.push(added);
      return added;
    },
    async knowledgeSync(id) { calls.push(['sync',id]); return {status:'ready'}; },
  });
  const { actions, ctx } = actionFixture({ prompt: ({value}) => value });
  ctx.refs.knowledgeService = service;
  await service.refresh();
  const [heading, included, other] = actions.buildAddToKbItems('/w/a.md',false);
  assert.equal(heading.title,'加入知识库');
  assert.ok(included.checked && included.disabled && included.hint);
  assert.equal(other.checked,false);
  await other.onClick();
  assert.ok(actions.buildAddToKbItems('/w/a.md',false)[2].checked);
  await actions.buildAddToKbItems('/w/docs',true).at(-1).onClick();
  assert.deepEqual(calls, [
    ['add','other',[{path:'/w/a.md',kind:'file'}]],['sync','other'],
    ['new','docs',[{path:'/w/docs',kind:'dir'}]],['sync','docs'],
  ]);
});

test('cancelled KB creation never writes and failed indexing never reports success', async () => {
  const { ctx, actions, notices } = actionFixture({ prompt: () => null });
  ctx.refs.knowledgeService = serviceFor({
    knowledgeList: async () => [base('one','/other')],
    knowledgeAddSources: async () => { throw new Error('cannot add'); },
  });
  await ctx.refs.knowledgeService.refresh();
  const [, add, create] = actions.buildAddToKbItems('/w/doc',false);
  await create.onClick();
  assert.deepEqual(notices,[]);
  await add.onClick();
  assert.equal(notices[0].opts.error,true);
  assert.equal(notices[0].text,'cannot add');
});

async function listDir(path) {
  const entries = await readdir(path,{ withFileTypes: true });
  return { entries: entries.map(item => ({ path: join(path,item.name), is_dir:item.isDirectory() })), truncated:false };
}

test('real nested directory scan excludes self, descendants and current parent, moves once with unchanged name', async () => {
  const workspace = await mkdtemp(join(tmpdir(),'lame-paths-'));
  try {
    const entry = { path:join(workspace,'a','docs'), is_dir:true };
    await mkdir(join(entry.path,'nested'),{ recursive:true });
    await mkdir(join(workspace,'a','docs-backup'));
    await mkdir(join(workspace,'other','deep'),{ recursive:true });
    await writeFile(join(entry.path,'file.md'),'test content');
    const destination = join(workspace,'other','deep');
    const { ctx, actions } = actionFixture({ listDir, choose: (item, rows) => {
      assert.equal(item,entry);
      assert.deepEqual(rows.map(r => r.path).sort(), [workspace,join(workspace,'a','docs-backup'),join(workspace,'other'),destination].sort());
      return rows.find(r => r.label === 'other/deep').path;
    }});
    ctx.state.workspace = workspace;
    ctx.automation = { async relocateTree(item,target,mode) {
      assert.equal(mode,'move');
      await rename(item.path,target);
    } };
    assert.equal(await actions.openMoveDialog(entry),join(destination,'docs'));
    assert.equal(await readFile(join(destination,'docs','file.md'),'utf8'),'test content');
    await assert.rejects(readdir(entry.path),{code:'ENOENT'});
    const file = { path: join(workspace,'local.md'), is_dir:false };
    const items = await moveDestinations(file,workspace,listDir,linux);
    assert.ok(!items.some(item => item.path === workspace));
  } finally {
    await rm(workspace,{ recursive:true, force:true });
  }
});

test('cancel, workspace switch, illegal folder and incomplete enumeration prevent move', async () => {
  const entry = {path:'/w/f.md',is_dir:false};
  const tree = async path => ({ entries: path === '/w' ? [{path:'/w/d',is_dir:true}] : [], truncated:false });
  const cancelled = actionFixture({listDir:tree,choose:()=>null});
  assert.equal(await cancelled.actions.openMoveDialog(entry),null);
  const stale = actionFixture({listDir:tree,choose:()=>{ stale.ctx.state.workspaceSeq++; return '/w/d'; }});
  await assert.rejects(stale.actions.openMoveDialog(entry), /工作区已更改/);
  const invalid = actionFixture({listDir:tree,choose:()=>'/outside'});
  await assert.rejects(invalid.actions.openMoveDialog(entry), /目标目录无效/);
  await assert.rejects(moveDestinations(entry,'/w',async () => ({truncated:true}),linux),/目录过大/);
  await assert.rejects(moveDestinations(entry,null,tree,linux),/工作区/);
  await assert.rejects(moveDestinations(entry,'/w', async () => ({entries:[{path:'/else',is_dir:true}]}),linux),/目标目录无效/);
});

test('new action labels have identical keys and placeholders in both locales', () => {
  const keys = locale => Object.keys(DICT[locale]).filter(k => k.startsWith('paths.')).sort();
  assert.ok(keys('zh').length);
  assert.deepEqual(keys('zh'),keys('en'));
  const fields = text => [...text.matchAll(/\{\w+\}/g)].map(m => m[0]).sort();
  for (const key of keys('zh')) assert.deepEqual(fields(DICT.zh[key]),fields(DICT.en[key]));
});
