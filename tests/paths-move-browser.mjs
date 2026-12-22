// Phase 1 exercises the shared actions independently of the Phase 2 entry points.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import esbuild from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');
const bundle = esbuild.buildSync({
  bundle:true, write:false, format:'iife', globalName:'Lame',
  stdin: { resolveDir:process.cwd(), contents:`
    export { createPathActions } from './src/app/path-actions.js';
    export { createAutomationHost } from './src/app/main/automation-host.js';
    export { createAttachments } from './src/app/chat/attachments.js';
    export { applyLocale } from './src/app/i18n.js';
  ` },
}).outputFiles[0].contents;

const html = `<!doctype html><html data-mode="light" data-scheme="paper"><meta charset="utf-8">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/styles.css">
<body><main><button id="move">Move</button><button id="attach">Agent</button>
<div id="panel" hidden><div id="attachments"></div></div><div id="toast-host"></div></main>
<script src="/app.js"></script></body></html>`;
const server = createServer((req, res) => {
  if (req.url === '/') return res.writeHead(200, { 'Content-Type':'text/html' }).end(html);
  if (req.url === '/app.js') return res.writeHead(200, { 'Content-Type':'text/javascript' }).end(bundle);
  if (req.url === '/styles.css') return res.writeHead(200, { 'Content-Type':'text/css' }).end(readFileSync('src/lib/styles.css'));
  res.writeHead(404).end();
});

async function mount() {
  const get = id => document.getElementById(id);
  const pending = [];
  const state = { workspace:'/ws', os:'linux', workspaceSeq:1, tabs:[] };
  const panel = get('panel');
  const attachments = Lame.createAttachments({
    dom:{ panel, attachmentsEl:get('attachments') },
    svgEl: id => { const node = document.createElementNS('http://www.w3.org/2000/svg','svg'); node.dataset.icon = id; return node; },
  });
  const refs = {
    chat: { open: () => { panel.hidden = false; }, addPaths: attachments.addPaths },
    knowledgeService: { relocateScopes: async (from, to) => { pending.push(from); pending.push(to); }, syncAffectedPath: path => pending.push(path) },
    tree: { refresh: async () => { get('move').dataset.tree = JSON.stringify(await listDir('/ws/archive/target')); } },
  };
  const ctx = { state, refs,
    renderTabs() { panel.dataset.tabs = state.tabs.length; },
    updateStatusbar() { panel.dataset.workspace = state.workspace; },
    updateBreadcrumb() { panel.dataset.breadcrumb = state.workspace; },
    saveSessionNow() { localStorage.setItem('session',JSON.stringify(state)); },
  };
  const entry = { path:'/ws/in/docs', name:'docs', is_dir:true };
  ctx.automation = Lame.createAutomationHost(ctx,{movePath});
  const actions = Lame.createPathActions(ctx,{listDir});
  window.__TAURI_INTERNALS__ = { invoke: async (cmd,{path}) => {
    if (cmd !== 'read_file') throw new Error(cmd);
    return window.readDocument(path);
  } };
  get('move').onclick = () => { window.moving = actions.openMoveDialog(entry); };
  get('attach').onclick = () => { window.attaching = actions.attachToAgent('/ws/archive/target/docs/nested/note.md'); };
  Object.assign(window,{ attachments, pending, listDir });
}

const root = await mkdtemp(join(tmpdir(),'lame-path-picker-'));
function local(path) {
  if (!/^\/ws(?:\/[a-z.-]+)*$/.test(path) || path.split('/').includes('..')) throw new Error(path);
  return join(root, path.slice(3));
}
const browser = await chromium.launch({ channel:'chrome', headless:true });
try {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const page = await browser.newPage({ viewport:{width:820,height:560} });
  const errors = [];
  for (const name of ['in/docs/nested','in/docs-old','archive/target']) await mkdir(join(root,name),{recursive:true});
  await writeFile(join(root,'in/docs/nested/note.md'),'original attachment');
  await page.exposeFunction('listDir',async path => {
    const items = await readdir(local(path),{withFileTypes:true});
    return { entries: items.map(item => ({path:path+'/'+item.name,is_dir:item.isDirectory()})), truncated:false };
  });
  await page.exposeFunction('movePath',(from,to) => rename(local(from),local(to)));
  await page.exposeFunction('readDocument',path => readFile(local(path),'utf8'));
  page.on('pageerror',error => { errors.push(error.message); console.error(error); });
  page.setDefaultTimeout(5000);
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.evaluate(mount);
  const dialog = page.locator('#path-move-dialog');
  const input = dialog.locator('input');
  await page.locator('#move').click();
  await dialog.waitFor();
  assert.ok(await input.evaluate(el => el === document.activeElement));
  assert.deepEqual((await dialog.locator('option').evaluateAll(rows => rows.map(r => r.value))).sort(),
    ['/ws','/ws/archive','/ws/archive/target','/ws/in/docs-old']);
  await input.fill('absent');
  assert.equal(await dialog.locator('.btn:not(.ghost)').isDisabled(),true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state:'detached' });
  assert.equal(await page.evaluate(() => moving),null);
  assert.deepEqual(await page.evaluate(() => pending),[]);
  console.log('PASS move picker subtree exclusions, empty filter, Escape cancellation and focus');

  await page.evaluate(() => { Lame.applyLocale('en'); document.documentElement.dataset.mode = 'dark'; });
  await page.locator('#move').click();
  await input.fill('ARCHIVE');
  assert.equal(await dialog.locator('option').count(),2);
  assert.match(await dialog.locator('h2').innerText(), /Move/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state:'detached' });
  assert.equal(await page.evaluate(() => moving),'/ws/archive/target/docs');
  assert.deepEqual(await page.evaluate(() => pending),['/ws/in/docs','/ws/archive/target/docs']);
  assert.deepEqual(await page.evaluate(async () => (await listDir('/ws/in')).entries.map(e => e.path)),['/ws/in/docs-old']);
  console.log('PASS English dark picker, ArrowDown and Enter relocate a real directory via the automation host');

  await page.locator('#attach').click();
  await page.evaluate(() => attaching);
  await page.locator('#panel .ca-status.ready').waitFor();
  assert.equal(await page.evaluate(() => attachments.getAttachments()[0].text),'original attachment');
  assert.deepEqual(errors,[]);
  console.log('PASS production Agent attachment reads the moved document');
} finally {
  await browser.close();
  server.close();
  await rm(root,{recursive:true,force:true});
}
