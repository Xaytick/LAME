// Mount the production drawer, editor and save controllers on the shipped page.
// Chromium's origin-private file system is the disk for this test, isolated per browser context.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import esbuild from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');
const app = esbuild.buildSync({
  bundle: true, write: false, format: 'iife', globalName: 'Lame',
  stdin: { resolveDir: process.cwd(), contents: `
    export { createAutomationHost } from './src/app/main/automation-host.js';
    export { createKnowledgeService } from './src/app/knowledge-service.js';
    export { createQuickOpen } from './src/app/quickopen.js';
    export { createMenusShortcuts } from './src/app/main/menus-shortcuts.js';
    export { createChat } from './src/app/chat.js';
    export { createTabsIo } from './src/app/main/tabs-io.js';
    export { createCommitQueue } from './src/app/automation/runner.js';
    export { createEditor, isSameOrChildPath } from './src/app/editor6.js';
    export { createTabs } from './src/app/tabs.js';
    export { promptDialog } from './src/app/ui.js';
    export { applyLocale } from './src/app/i18n.js';
    export { prefs } from './src/app/store.js';
    export { buildStandaloneHTML } from './src/app/exporters.js';
  ` },
}).outputFiles[0].contents;
const html = readFileSync('src/index.html', 'utf8').replace('lib/app-bundle.js', 'mounted.js');
// Local HTTP peer. Feed deterministic model responses across a real stream, with
// an explicit barrier between the last content chunk and the terminal record.
const requests = [];
const replies = [];
let release;
const server = createServer(async (req, res) => {
  if (req.url === '/model' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const reply = replies.shift();
    if (!reply) return res.writeHead(409).end('Unexpected model request');
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const send = event => res.write(JSON.stringify(event) + '\n');
    for (const delta of reply.content.match(/[\s\S]{1,19}/g)) send({type:'chunk', payload:{delta}});
    if (reply.hold) await new Promise(resolve => { release = resolve; res.once('close', resolve); });
    if (reply.event) send({type:reply.event});
    res.end(JSON.stringify({type:'result', finish_reason:reply.reason ?? 'stop'}));
    return;
  }
  if (req.url === '/favicon.ico') return res.writeHead(204).end();
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  if (req.url === '/mounted.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(app);
  if (!/^\/lib\/(?:katex\/(?:fonts\/)?)?[\w-]+(?:\.min)?\.(?:js|woff2|css)$/.test(req.url)) return res.writeHead(404).end();
  const type = req.url.endsWith('.js') ? 'text/javascript' : req.url.endsWith('.css') ? 'text/css' : 'font/woff2';
  res.writeHead(200, { 'Content-Type': type }).end(readFileSync('src' + req.url));
});

async function mount() {
  const $ = id => document.getElementById(id);
  document.body.classList.remove('booting');
  $('chat-panel').classList.remove('hidden');
  Lame.applyLocale('zh');
  Lame.prefs.autoSave = false;
  Lame.prefs.historyEnabled = true;
  const storage = await navigator.storage.getDirectory();
  async function locationOf(path, create = false) {
    const [root, ...names] = path.split('/').filter(Boolean);
    if (root !== 'ws') throw new Error(path);
    const name = names.pop();
    let parent = storage;
    for (const dir of names) parent = await parent.getDirectoryHandle(dir, { create });
    return { parent, name };
  }
  async function handle(path, create = false) {
    const { parent, name } = await locationOf(path, create);
    return parent.getFileHandle(name, { create });
  }
  const events = new EventTarget();
  const inflight = new Map();
  async function request(id, messages) {
    const controller = new AbortController();
    inflight.set(id, controller);
    try {
      const response = await fetch('/model', {
        method:'POST', body:JSON.stringify(messages), signal: controller.signal,
      });
      if (!response.ok) throw new Error(await response.text());
      let buffer = '', content = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const item = JSON.parse(line);
          if (item.type === 'chunk') content += item.payload.delta;
          events.dispatchEvent(new CustomEvent('ai-chat-stream', {detail:{request_id:id, ...item}}));
        }
      }
      return {content, ...JSON.parse(buffer)};
    } catch (error) {
      if (error.name === 'AbortError') return {cancelled:true,finish_reason:'cancelled'};
      throw error;
    } finally {
      inflight.delete(id);
    }
  }
  const disk = {
    aiConfigGet: async () => ({model:'localhost'}),
    aiChatStream: request,
    aiChatStreamCancel: id => inflight.get(id).abort(),
    aiChat: messages => request(crypto.randomUUID(), messages),
    async listDir(path) {
      if (path !== '/ws') throw new Error('Unexpected root');
      const entries = [];
      for await (const [name, h] of storage.entries()) entries.push({name, is_dir:h.kind==='directory'});
      return {entries};
    },
    pickSavePath: path => Lame.promptDialog({ title: 'Save As', value: path }),
    async writeFile(path, text) {
      const writer = await (await handle(path, true)).createWritable();
      await writer.write(text);
      await writer.close();
    },
    async readFile(path) { return (await (await handle(path)).getFile()).text(); },
    async fileMeta(path) {
      try {
        const file = await (await handle(path)).getFile();
        return { mtime: file.lastModified, size: file.size };
      } catch (error) {
        if (error.name === 'NotFoundError') return null;
        throw error;
      }
    },
    async historyRecord(path, text) {
      await disk.writeFile(path + '.history', text);
      return path + '.history';
    },
    async historyRename(from, to) {
      if (!await disk.fileMeta(from + '.history')) return false;
      if (await disk.fileMeta(to + '.history')) throw new Error('History conflict');
      await disk.moveFileInRoot('/ws', from + '.history', to + '.history', false);
      return true;
    },
    async moveFileInRoot(root, from, to, create) {
      if (await disk.fileMeta(to)) throw new Error('Conflict');
      const { parent, name } = await locationOf(to, create);
      await (await handle(from)).move(parent, name);
    },
    async writeFileExclusiveInRoot(root, path, content) {
      if (await disk.fileMeta(path)) throw new Error('Conflict');
      await disk.writeFile(path, content);
    },
  };

  const state = { tabs: [], workspace: '/ws', workspaceSeq: 1, closedUntitledDocs: new Map() };
  const pending = new Set();
  const refs = {
    tabs: Lame.createTabs({ el: $('tabstrip') }),
    knowledgeService: { relocateScopes: async (from, to) => { pending.add(from); pending.add(to); }, syncAffectedPath: path => pending.add(path) },
    tree: {
      setActive(path) { $('tree').dataset.active = path; },
      async refresh() {
        const names = [];
        for await (const k of storage.keys()) names.push(k);
        $('tree').textContent = names.join(' ');
      },
    },
  };
  const ctx = {
    state, refs, $, enqueue: Lame.createCommitQueue(), uid: () => crypto.randomUUID(),
    activeTab: () => state.tabs.find(t => t.id === state.activeId),
    basename: path => path.split('/').at(-1), samePath: (a, b) => a === b,
    isCaseInsensitiveOs: () => false, inPath: Lame.isSameOrChildPath,
    versionDocKey: tab => tab.path, trOr: (key, text) => text,
    updateStatusbar() { $('sb-path').textContent = ctx.activeTab()?.path ?? ''; },
    updateEmpty() { $('editor-pane').hidden = !state.tabs.length; },
    updateBreadcrumb() { $('workspace').dataset.path = ctx.activeTab()?.path ?? ''; },
    scheduleRender() { $('preview').innerHTML = UnifiedRenderer.renderMarkdown(ctx.activeTab()?.doc ?? ''); },
    buildOutline(lines) { state.outline = lines; },
  };
  Object.assign(ctx, Lame.createTabsIo(ctx, disk));
  refs.editor = Lame.createEditor({ textarea: $('editor'), prefs: Lame.prefs,
    onChange: (doc, origin, tabId) => ctx.updateTabDocument(tabId, doc, origin),
    onBackgroundTabEdit: ctx.updateTabDocument,
  });
  ctx.automation = Lame.createAutomationHost(ctx, disk);
  const source = '# Fresh\n\nOriginal';
  const path = '/ws/weekly/note.md';
  await disk.writeFile(path, source);
  const tab = ctx.createTab({ name: 'note.md', path, doc: source });
  tab.mtime = (await disk.fileMeta(path)).mtime;
  await ctx.activateTab(tab.id);
  Lame.prefs.chatVisible = true;
  refs.chat = Lame.createChat({
    editor:refs.editor, getContext:ctx.activeTab, getWorkspace:() => state.workspace,
    automation:ctx.automation, service:disk,
    knowledgeService:Lame.createKnowledgeService({getWorkspace:() => state.workspace}),
    async listenStream(type, handler) {
      const forward = event => handler({payload:event.detail});
      events.addEventListener(type, forward);
      return () => events.removeEventListener(type, forward);
    },
  });
  refs.chat.init();
  const menus = Lame.createMenusShortcuts({ ...ctx, fmtShortcut: mac => mac });
  refs.quickopen = Lame.createQuickOpen({
    overlay: $('quickopen'), input: $('quickopen-input'), list: $('quickopen-list'),
    getWorkspace: () => state.workspace, getCommands: menus.buildPaletteCommands,
  });
  Object.assign(window, { ctx, tab, disk, pending, view: refs.editor.cm.cm6 });
}


async function verifyChat(p, errors) {
  p.setDefaultTimeout(5000);
  p.on('pageerror', error => { errors.push(error.message); console.error(error); });
  await p.goto('http://127.0.0.1:' + server.address().port);
  await p.evaluate(mount);
  const input = p.locator('#chat-input');
  const drawer = p.locator('#automation-drawer');
  const toggle = p.locator('#btn-automations');
  const last = p.locator('.chat-msg.assistant').last();
  const card = last.locator('.auto-proposal');
  const action = key => card.locator('[data-action="'+key+'"]');
  const messages = () => p.evaluate(() => JSON.parse(localStorage.getItem('lame.agent.sessions.v1'))[0].messages);
  const store = () => p.evaluate(() => ctx.automation.store().listRules().value);
  const rule = {version:1, name:'<img src=x onerror=alert(1)>', description:'Weekly [1]', trigger:{type:'on_save'},
    conditions:{pathGlob:'weekly/**/*.md'}, actions:[{type:'ai_frontmatter',fields:['summary','tags']}]};
  const content = '```lame-automation\n'+JSON.stringify(rule)+'\n```';
  const waitDone = async () => {
    await p.locator('#chat-messages.is-busy').waitFor({state:'detached'});
    assert.equal(replies.length, 0);
  };
  const send = async (reply, prompt = '创建一个自动化规则') => {
    replies.push(reply);
    await input.fill(prompt);
    await p.locator('#chat-send').click();
    if (!reply.hold) await waitDone();
  };
  const pending = async () => {
    await p.waitForFunction(() => document.querySelector('.chat-msg.assistant:last-child .chat-msg-body').textContent.includes('▌'));
    assert.equal(await last.locator('button').count(),0);
    assert.ok(await p.locator('#chat-messages').evaluate(el => el.classList.contains('is-busy')));
  };
  await p.evaluate(() => localStorage.setItem('lame.agent.skills.v2',JSON.stringify([
    {id:'skill1',name:'Edit text',prompt:'PRIVATE_BODY',description:'PRIVATE_DESCRIPTION'}])));
  await toggle.click();
  const chip = drawer.locator('.auto-example').first();
  const example = await chip.innerText();
  replies.push({content, hold:true});
  await chip.click();
  await pending();
  assert.ok(await drawer.isHidden());
  assert.ok(requests.at(-1).at(-1).content.includes(example));
  const system = requests.at(-1)[0].content;
  assert.match(system,/```lame-automation/);
  assert.match(system,/weekly/);
  assert.match(system,/skill1/);
  assert.doesNotMatch(system,/PRIVATE_|REPLACE 起-止/);
  release();
  await waitDone();
  await action('trial').waitFor();
  assert.equal(await card.locator('img').count(),0);
  assert.equal(await card.locator('strong').innerText(),rule.name);
  assert.equal(await card.locator('li').count(),1);
  assert.doesNotMatch(await card.innerText(),/lame-automation|ai_frontmatter/);
  assert.equal(await last.locator('.chat-msg-actions').count(),0);
  const first = (await messages()).at(-1);
  assert.equal(first.automationProposal.status,'ready');
  assert.deepEqual(first.edits,[]);
  assert.equal(first.patch,undefined);
  await action('trial').click();
  assert.match(await card.locator('.auto-feedback').innerText(),/未调用 AI/);
  assert.deepEqual(await store(),[]);
  assert.equal(requests.length,1);
  assert.deepEqual(await p.evaluate(() => ctx.automation.store().listLogs().value),[]);
  await action('customize').click();
  const name = drawer.locator('[name=name]');
  assert.equal(await name.inputValue(),rule.name);
  await name.fill('Summary workflow');
  await drawer.locator('form [data-action=enable]').click();
  assert.match(await drawer.locator('.auto-rule').innerText(),/Summary workflow/);
  await toggle.click();
  assert.equal(await card.locator('.auto-linked').innerText(),'已启用');
  assert.equal(await card.locator('strong').innerText(),'Summary workflow');
  assert.equal((await store())[0].enabled,true);
  console.log('PASS example → HTTP chunks → safe card → side-effect-free trial → customize → enabled drawer rule');

  await send({content:'REPLACE 1-1\n# Normal\nEND',hold:true},'润色第一行');
  await pending();
  assert.doesNotMatch(JSON.stringify(requests.at(-1)),/lame-automation|skill1/);
  assert.match(requests.at(-1)[0].content,/REPLACE 起-止/);
  release();
  await waitDone();
  assert.equal((await messages()).at(-1).patch.length,1);
  await last.locator('.chat-msg-actions button').first().click();
  await p.locator('#apply-dialog').waitFor();
  await p.evaluate(async () => {
    await disk.writeFile('/ws/other.md',tab.doc);
    const other = ctx.createTab({name:'other.md',path:'/ws/other.md',doc:tab.doc});
    other.mtime = (await disk.fileMeta(other.path)).mtime;
    window.other = other;
    await ctx.activateTab(other.id);
  });
  await p.locator('#apply-accept').click();
  assert.ok(await p.locator('#apply-meta.error').isVisible());
  assert.equal(await p.evaluate(() => ctx.refs.editor.cm.getValue()),'# Fresh\n\nOriginal');
  await p.locator('#apply-cancel').click();
  await p.evaluate(() => ctx.activateTab(tab.id));
  console.log('PASS ordinary edit retains patch instructions, no proposal history, identical-text tab switch refused');

  const rejectCard = async () => {
    await action('retry').waitFor();
    assert.equal(await last.locator('.chat-msg-actions, [data-action=enable], [data-action=customize]').count(),0);
    const rejected = (await messages()).at(-1);
    assert.equal(rejected.automationProposal.status,'error');
    assert.deepEqual(rejected.edits,[]);
    assert.equal(rejected.patch,undefined);
  };
  await send({content,hold:true});
  await pending();
  await p.locator('#chat-send').click();
  await waitDone();
  await rejectCard();
  for (const item of [{content,event:'cancelled'}, {content,reason:'stopped'}, {content,reason:'length'},
    {content:content.slice(0,-3)}, {content:content+'\n'+content},
    {content:'REPLACE 1-1\nbad\nEND\n'+content}]) {
    await send(item);
    await rejectCard();
  }
  assert.equal((await store()).length,1);
  const count = (await messages()).length;
  replies.push({content});
  await action('retry').click();
  await waitDone();
  assert.equal((await messages()).length,count);
  await action('enable').evaluate(el => { el.click(); el.click(); });
  const persisted = await store();
  assert.equal(persisted.length,2);
  assert.equal(await card.locator('.auto-linked').count(),1);
  await p.evaluate(() => Lame.applyLocale('en'));
  assert.equal(await card.locator('.auto-linked').innerText(),'Enabled');
  await p.reload();
  await p.evaluate(mount);
  assert.deepEqual(await store(),persisted);
  assert.equal(await p.locator('.auto-linked').count(),2);
  assert.equal(await action('enable').count(),0);
  assert.equal(await toggle.locator('.auto-count').innerText(),'2');
  console.log('PASS cancel, late stop, length, unclosed, multiple and mixed replies, retry, double-click, redraw and reload');

  const review = p.locator('.auto-review');
  const startReview = async () => {
    replies.push({content:'REPLACE 1-1\n# Revised\nEND'});
    await p.evaluate(() => {
      window.outcome = ctx.automation.run({version:1,name:'Review',trigger:{type:'manual'},confirmBeforeRun:false,
        actions:[{type:'ai_transform',instruction:'Edit heading',applyMode:'review'},
          {type:'move_file',targetDir:'approved'}, {type:'export_doc',format:'html',outputDir:'published'}]})
        .then(r=>r.status, e=>e.message);
    });
    await review.waitFor();
  };
  const checkUnchanged = async () => {
    assert.deepEqual(await p.evaluate(async () => [
      tab.path, await disk.readFile(tab.path), await disk.fileMeta(tab.path+'.history'),
      await disk.fileMeta('/ws/approved/note.md'), await disk.fileMeta('/ws/published/note.html'),
    ]),['/ws/weekly/note.md','# Fresh\n\nOriginal',null,null,null]);
  };
  await startReview();
  await review.locator('.auto-actions button').first().click();
  await review.waitFor({state:'detached'});
  assert.equal(await p.evaluate(() => outcome),'cancelled');
  await checkUnchanged();
  for (const field of ['tab','workspace','path','revision']) {
    await startReview();
    await p.evaluate(async field => {
      if (field === 'tab') {
        const other = ctx.createTab({name:'other.md',path:'/ws/other.md',doc:tab.doc});
        await ctx.activateTab(other.id);
      } else if (field === 'workspace') ctx.state.workspace = '/other';
      else if (field === 'path') tab.path = '/ws/other.md';
      else tab.revision++;
    },field);
    await review.locator('.auto-actions button').last().click();
    assert.match(await p.evaluate(() => outcome),/文档或工作区/);
    await p.evaluate(async () => {
      ctx.state.workspace = '/ws';
      tab.path = '/ws/weekly/note.md';
      await ctx.activateTab(tab.id);
    });
    await checkUnchanged();
  }
  await startReview();
  await review.locator('.auto-actions button').last().click();
  assert.equal(await p.evaluate(() => outcome),'success');
  assert.deepEqual(await p.evaluate(async () => [tab.path,await disk.readFile(tab.path),
    await disk.readFile(tab.path+'.history'), (await disk.readFile('/ws/published/note.html')).includes('Revised')]),
    ['/ws/approved/note.md','# Revised\n\nOriginal','# Fresh\n\nOriginal',true]);
  assert.deepEqual(errors,[]);
  console.log('PASS bound AI diff cancellation and stale tab/workspace/path/revision block writes, approval records history, moves and exports');
}

async function verifyEntries(p) {
  p.setDefaultTimeout(5000);
  const errors = [];
  p.on('pageerror', err => errors.push(err.message));
  p.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await p.goto('http://127.0.0.1:' + server.address().port);
  await p.evaluate(mount);
  const top = p.locator('#btn-automations');
  assert.equal(await p.locator('#chat-automations').count(), 0);
  assert.equal(await p.locator('#chat-auto-chip').count(), 0);
  const drawer = p.locator('#automation-drawer');
  const close = p.locator('#chat-close');
  const panel = p.locator('#chat-panel');
  const expanded = async state => {
    assert.equal(await drawer.isVisible(), state);
    assert.equal(await top.getAttribute('aria-pressed'), String(state));
    assert.equal(await top.evaluate(el => el.classList.contains('active')), state);
  };
  const count = async (n, lang = 'zh') => {
    const badge = top.locator('.auto-count');
    assert.equal(await badge.evaluate(b => b.hidden), n===0);
    assert.equal(await badge.textContent(), String(n));
    assert.equal(await top.locator('use[href="#i-zap"]').count(),1);
    assert.equal(await top.locator('[data-i18n="auto.title"]').count(),0);
    const label = lang==='zh' ? '自动化'+(n?'：'+n+' 条启用':'') : 'Automations'+(n?' · '+n+' enabled':'');
    assert.equal(await top.getAttribute('aria-label'),label);
  };
  const switchWorkspace = path => p.evaluate(path => {
    ctx.state.workspace = path;
    ctx.state.workspaceSeq++;
    ctx.refs.chat.automations.workspaceChanged();
  },path);
  await close.click();
  assert.ok(await panel.isHidden());
  await top.click();
  await expanded(true);
  await top.click();
  await expanded(false);
  assert.ok(await panel.isVisible());
  await p.locator('#chat-more').click();
  await p.locator('#menu-popover .menu-item', { hasText: '自动化' }).click();
  await expanded(true);
  await p.keyboard.press('Escape');
  await expanded(false);
  await close.click();
  await expanded(false);
  await switchWorkspace(null);
  await p.evaluate(() => ctx.refs.quickopen.open('>workflow'));
  assert.match(await p.locator('#quickopen-list').innerText(),/打开自动化工作流/);
  await p.locator('#quickopen-input').press('Enter');
  await expanded(true);
  await switchWorkspace('/ws');
  await count(0);
  console.log('PASS titlebar opens closed Agent, toggle, overflow menu, Escape, close and palette Enter');

  await drawer.locator('[data-action=add]').first().click();
  await count(1);
  const enabled = drawer.locator('.auto-rule [role=switch]').first();
  await enabled.click();
  await count(0);
  await enabled.click();
  await count(1);
  await switchWorkspace('/other');
  await count(0);
  await switchWorkspace('/ws');
  await count(1);
  await top.click();
  await expanded(false);
  const originalNodes = await p.evaluateHandle(() => Array.from(document.querySelectorAll(
    '#btn-automations svg, #btn-automations .auto-count')));
  for (const [lang,mode,width,height,pane] of [
    ['zh','light',1280,820,380], ['en','dark',820,560,300],
    ['zh','dark',820,560,300], ['en','light',960,680,380], ['zh','light',1100,740,410],
  ]) {
    await p.setViewportSize({width,height});
    await p.evaluate(({lang,mode,pane}) => {
      const root = document.documentElement;
      root.dataset.os = 'macos';
      root.dataset.mode = mode;
      root.style.setProperty('--chat-w',pane+'px');
      Lame.applyLocale(lang);
    },{lang,mode,pane});
    await count(1,lang);
    assert.equal(await originalNodes.evaluate(nodes => nodes.length === 2 && nodes.every(el => el.isConnected)), true);
    assert.equal(await top.locator('[data-i18n="auto.title"]').count(),0);
    assert.ok(await top.locator('svg').isVisible() && await top.locator('.auto-count').isVisible());
    const overflow = await p.evaluate(() => {
      const selectors = ['#titlebar','.tb-actions','#chat-panel','.chat-head','.chat-head-actions',
        '.chat-empty','#chat-messages','.chat-compose-actions'];
      return selectors.filter(selector => {
        const el = document.querySelector(selector);
        return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
      });
    });
    assert.deepEqual(overflow,[],[lang,mode,width,height,pane,...overflow].join(' '));
    assert.ok(await p.locator('#chat-jump-bottom').isHidden());
    await top.click();
    await expanded(true);
    assert.equal(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await top.click();
  }
  await top.click();
  await drawer.locator('.auto-rule [data-action=delete]').first().click();
  await p.locator('.choice-actions .danger').click();
  await drawer.locator('.auto-rule').waitFor({state:'detached'});
  await count(0);
  const example = await drawer.locator('.auto-example').first().textContent();
  console.log('PASS live counts across toggles, workspace and deletion, SVG identity, zh/en light/dark layouts down to 820×560');

  const before = requests.length;
  const proposal = {version:1,name:'Quick start',trigger:{type:'on_save'},actions:[{type:'ai_frontmatter',fields:['summary','tags']}]};
  replies.push({content:'```lame-automation\n'+JSON.stringify(proposal)+'\n```'});
  await drawer.locator('.auto-example').first().click();
  const card = p.locator('.auto-proposal');
  await card.waitFor();
  assert.equal(requests.length,before+1);
  assert.match(requests.at(-1)[0].content,/```lame-automation/);
  assert.equal(await p.locator('.chat-msg.user .chat-msg-body').textContent(),example);
  await count(0);
  await card.locator('[data-action=enable]').click();
  await count(1);
  await p.evaluate(() => Lame.applyLocale('en'));
  await p.locator('#chat-new').click();
  assert.match(await p.locator('.chat-empty-minimal').innerText(), /Ask anything/);
  assert.deepEqual(errors,[]);
  console.log('PASS drawer example sends first NL prompt once, proposal enables on confirmation, new session localized, console clean');
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const p = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  p.setDefaultTimeout(4500);
  const errors = [], remote = [];
  p.on('pageerror', error => { errors.push(error.message); console.error(error); });
  p.on('request', request => { if (request.url().startsWith('https:')) remote.push(request.url()); });
  await p.goto('http://127.0.0.1:' + server.address().port);
  await p.evaluate(mount);
  const drawer = p.locator('#automation-drawer');
  const entry = p.locator('#btn-automations');
  const click = (key, root = drawer) => root.locator('[data-action="' + key + '"]').first().click();
  const rule = drawer.locator('.auto-rule').first();
  const form = drawer.locator('form');
  const name = form.locator('[name=name]');
  const logs = () => p.evaluate(() => ctx.automation.store().listLogs().value);
  const read = () => p.evaluate(() => disk.readFile(tab.path));
  await entry.click();
  assert.equal(await drawer.locator('.auto-help[open] .auto-example').count(), 4);
  assert.equal(await drawer.locator('.auto-preset').count(), 4);
  await click('trial');
  assert.match(await drawer.locator('.auto-feedback').innerText(), /AI 服务/);
  assert.equal((await logs()).length, 0);
  assert.equal(await read(), '# Fresh\n\nOriginal');
  await click('add', drawer.locator('.auto-preset').nth(1));
  assert.equal(await entry.locator('.auto-count').innerText(), '1');
  assert.equal(await drawer.locator('[data-action=added]').count(), 1);
  await rule.locator('[role=switch]').click();
  assert.ok(await entry.locator('.auto-count').isHidden());
  await click('delete', rule);
  await p.locator('.choice-actions button').first().click();
  assert.equal(await drawer.locator('.auto-rule').count(), 1);
  await click('delete', rule);
  await p.locator('.choice-actions .danger').click();
  await rule.waitFor({ state: 'detached' });
  console.log('PASS presets, badge, dry run, toggle and confirmed deletion');

  await click('new');
  await click('save', form);
  assert.ok(await form.locator('.error').isVisible());
  await name.fill('Weekly');
  await form.locator('[name=trigger]').selectOption('on_save');
  await form.locator('[name=glob]').fill('weekly/**/*.md');
  await click('addCondition', form);
  await form.locator('[name=key]').fill('hidden');
  await form.locator('[name=operator]').selectOption('not_exists');
  await click('addAction', form);
  await form.locator('[name=addTags]').fill('weekly');
  await form.locator('[name=step]').selectOption('sync_knowledge');
  await click('addAction', form);
  await click('up', form.locator('[data-type=sync_knowledge]'));
  await click('save', form);
  assert.match(await form.locator('.error').innerText(), /order/);
  await click('down', form.locator('[data-type=sync_knowledge]'));
  await form.locator('[name=enabled]').check();
  await form.locator('[name=confirm]').uncheck();
  await click('dry', form);
  assert.match(await form.locator('.auto-feedback').innerText(), /tags: \["weekly"\]/);
  await click('save', form);
  await click('edit', rule);
  await name.fill('Edited');
  await click('save', form);
  assert.match(await rule.innerText(), /Edited/);
  assert.deepEqual(await logs(), []);
  console.log('PASS visual editor validation, conditions, ordering, preview, create and edit');

  await p.evaluate(async () => {
    view.dispatch({ changes: { from: view.state.doc.length, insert: ' auto' } });
    if (!await ctx.autoSaveTab(tab, tab.doc)) throw new Error('Autosave failed');
  });
  assert.deepEqual(await logs(), []);
  await p.evaluate(async () => {
    Lame.prefs.autoSave = true;
    view.dispatch({ changes: { from: view.state.doc.length, insert: ' saved' } });
    if (!await ctx.saveTab()) throw new Error('Save failed');
  });
  await drawer.locator('.auto-log[data-status=success]').waitFor();
  const before = '# Fresh\n\nOriginal auto saved';
  assert.equal(await p.evaluate(() => disk.readFile(tab.path + '.history')), before);
  assert.match(await read(), /tags: \["weekly"\]/);
  assert.equal(await p.evaluate(() => tab.editOrigin.type), 'automation');
  assert.equal((await logs())[0].steps.at(-1).status, 'queued');
  assert.ok(await p.evaluate(() => pending.has(tab.path)));
  // Pass both the 1.5s autosave timer and the runner's 2s self-write guard.
  await p.waitForTimeout(2100);
  assert.equal((await logs()).length, 1);
  console.log('PASS explicit save, excluded autosave, pre-image, one CM6 edit, queued sync and no recursion');

  await p.evaluate(async () => {
    const store = ctx.automation.store();
    const saved = store.listRules().value[0];
    const copy = { ...saved, actions: [{type:'sync_knowledge'}], name:'Autosave', trigger:{type:'on_save', includeAutoSave:true} };
    delete copy.id;
    if (!store.saveRule(copy).ok) throw new Error('Rule not saved');
    Lame.prefs.autoSave = false;
    view.dispatch({ changes: { from: 0, insert: 'changed\n' } });
    await ctx.autoSaveTab(tab, tab.doc);
  });
  await p.waitForFunction(() => ctx.automation.store().listLogs().value.length === 2);
  assert.equal((await logs())[0].ruleName, 'Autosave');
  assert.equal((await logs())[0].steps[0].status, 'queued');
  await p.evaluate(() => { view.dispatch({ selection: { anchor: 2 } }); });
  const moved = await p.evaluate(async () => {
    const previous = tab.path;
    const r = await ctx.automation.run({version:1,name:'Move',trigger:{type:'manual'},confirmBeforeRun:false,
      actions:[{type:'move_file',targetDir:'archive'},{type:'export_doc',format:'html',outputDir:'out'}]});
    if (r.status !== 'success') throw new Error(JSON.stringify(r));
    return [tab.path, view.state.selection.main.head, r.status, await disk.fileMeta(previous),
      (await disk.readFile('/ws/out/note.html')).includes('<article class="markdown-body export-doc">')];
  });
  assert.deepEqual(moved, ['/ws/archive/note.md', 2, 'success', null, true]);
  assert.equal(await p.evaluate(() => CM6.Commands.undo(view)), true);
  assert.ok(await p.evaluate(() => tab.dirty && !tab.doc.startsWith('changed')));
  const logCount = (await logs()).length;
  await p.evaluate(() => { window.closing = ctx.closeTab(tab.id); });
  await p.locator('.choice-actions button').last().click();
  assert.equal(await p.evaluate(() => window.closing), true);
  assert.equal((await logs()).length, logCount);
  console.log('PASS opt-in autosave, move, retained selection/undo, export publication, close-save exclusion');

  const conflicts = await p.evaluate(async () => {
    const path = '/ws/protected.md';
    const source = '# Original';
    await disk.writeFile(path, source);
    const note = ctx.createTab({ name: 'protected.md', path, doc: source });
    note.mtime = (await disk.fileMeta(path)).mtime;
    await ctx.activateTab(note.id);
    const run = (name, action) => ctx.automation.run({version:1,name,trigger:{type:'manual'},confirmBeforeRun:false,actions:[action]});
    const failure = async operation => {
      try { await operation(); }
      catch (error) { return [error.message, error.partial === true]; }
      throw new Error('Expected explicit failure');
    };
    Lame.prefs.historyEnabled = false;
    const denied = await failure(() => run('locked', {type:'update_frontmatter',addTags:['blocked']}));
    Lame.prefs.historyEnabled = true;
    const target = '/ws/existing/protected.md';
    const duplicate = ctx.createTab({ path: target, name: 'protected.md', doc:'buffer', dirty:true });
    const open = await failure(() => run('open', {type:'move_file',targetDir:'existing'}));
    await ctx.removeTabsBatch([duplicate.id]);
    await disk.writeFile(target,'untouched');
    const exists = await failure(() => run('existing',{type:'move_file',targetDir:'existing'}));
    await disk.historyRecord(path,'previous');
    await disk.historyRecord('/ws/moved/protected.md','independent');
    const partial = await failure(() => run('partial',{type:'move_file',targetDir:'moved'}));
    return [denied,open,exists,partial,note.path,await disk.readFile(note.path),
      await disk.readFile(note.path+'.history'),await disk.readFile(target),ctx.automation.store().listLogs().value[0].status];
  });
  assert.match(conflicts[0][0], /编辑历史/);
  assert.match(conflicts[1][0], /目标已存在/);
  assert.match(conflicts[2][0], /目标已存在/);
  assert.equal(conflicts[3][1], true);
  assert.deepEqual(conflicts.slice(4), ['/ws/moved/protected.md','# Original','independent','untouched','partial']);
  console.log('PASS disabled history, dirty open target, existing destination, retained new path on history conflict');

  await p.evaluate(async () => {
    const path = '/ws/standalone.md';
    await disk.writeFile(path, '# Another');
    const note = ctx.createTab({ path, doc: '# Another' });
    note.mtime = (await disk.fileMeta(path)).mtime;
    await ctx.activateTab(note.id);
    const store = ctx.automation.store();
    for (const item of store.listRules().value) {
      if (!store.deleteRule(item.id).ok) throw new Error('Could not delete rule');
    }
    const spec = {version:1,name:'Run via drawer',trigger:{type:'manual'},actions:[{type:'sync_knowledge'}]};
    if (!store.saveRule(spec).ok) throw new Error('Manual save failed');
    if (!store.saveRule({...spec, name:'Watch',trigger:{type:'on_save'},enabled:true,confirmBeforeRun:false}).ok) throw new Error('Watch save failed');
    ctx.refs.chat.automations.refresh();
  });
  await click('run',rule);
  await p.locator('.choice-actions button').last().click();
  await p.waitForFunction(() => ctx.automation.store().listLogs().value[0].ruleName === 'Run via drawer');
  assert.equal((await logs())[0].steps[0].status,'queued');
  const count = (await logs()).length;
  const saveAs = async target => {
    await p.evaluate(() => { window.saving = ctx.saveTab(ctx.activeTab(), {as:true}); });
    const input = p.locator('.prompt-card input');
    await input.waitFor();
    if (target === null) await p.keyboard.press('Escape');
    else { await input.fill(target); await input.press('Enter'); }
    return p.evaluate(() => window.saving);
  };
  assert.equal(await saveAs(null),false);
  assert.equal(await saveAs('/ws/weekly'),false);
  assert.equal((await logs()).length,count);
  assert.equal(await saveAs('/ws/renamed.md'),true);
  await p.waitForFunction(n => ctx.automation.store().listLogs().value.length === n+1,count);
  assert.equal((await logs())[0].document,'renamed.md');
  console.log('PASS manual run + confirm, Save As cancellation/failure exclusion and new-path dispatch');

  for (const mode of ['editor', 'split', 'preview']) {
    const result = await p.evaluate(async mode => {
      ctx.refs.editor.setWysiwyg(mode === 'preview');
      const workspace = document.getElementById('workspace');
      workspace.className = 'mode-' + mode;
      const preview = document.getElementById('preview');
      preview.innerHTML = '<h1>STALE</h1>';
      document.documentElement.style.setProperty('--ed-bg-image','url("data:image/png;base64,QUJD")');
      const html = await Lame.buildStandaloneHTML({markdown:'# Fresh title\n\n$x^2$',docPath:'/ws/a.md',previewEl:mode==='split'?preview:null,localOnly:true,rootDir:'/ws'});
      const doc = new DOMParser().parseFromString(html,'text/html');
      return [doc.querySelector('.export-doc h1').textContent, !!doc.querySelector('.katex'), html.includes('--ed-bg-image'), html.includes('QUJD")')];
    },mode);
    assert.deepEqual(result,['Fresh title',true,false,false]);
  }
  for (const url of ['https://example.invalid/leak.png','//example.invalid/x','../../outside.png','/other/file.jpg','%2e%2e/outside.png']) {
    await assert.rejects(p.evaluate(src => Lame.buildStandaloneHTML({markdown:'![unsafe]('+src+')',docPath:'/ws/a.md',previewEl:null,localOnly:true,rootDir:'/ws'}),url), /本地位图/);
  }
  assert.deepEqual(remote, []);
  await p.evaluate(() => { Lame.applyLocale('en'); document.documentElement.dataset.mode = 'dark'; });
  assert.equal(await drawer.locator('h3').innerText(), 'Automations');
  assert.ok(await drawer.evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(errors, []);
  console.log('PASS local-only export in all three views, blocked remote and outside images, English and dark mode');
  await verifyChat(await browser.newPage({viewport:{width:1280,height:850}}), errors);
  await verifyEntries(await browser.newPage({viewport:{width:1280,height:820}}));
} finally {
  await browser.close();
  server.close();
}
