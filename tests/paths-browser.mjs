// Headless Chrome E2E verification for File & Path Management + Agent & Knowledge Base alignment.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import esbuild from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');

const bundle = esbuild.buildSync({
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'Lame',
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { createTree } from './src/app/tree.js';
      export { createOutlineSync } from './src/app/main/outline-sync.js';
      export { createPathActions } from './src/app/path-actions.js';
      export { createAutomationHost } from './src/app/main/automation-host.js';
      export { createAttachments } from './src/app/chat/attachments.js';
      export { installMentions } from './src/app/chat/mentions.js';
      export { createKnowledgePanel } from './src/app/knowledge-panel.js';
      export { createKnowledgeService } from './src/app/knowledge-service.js';
      export { createCommitQueue } from './src/app/automation/runner.js';
      export { buildContext } from './src/app/context-builder.js';
      export { applyLocale, t } from './src/app/i18n.js';
      export { prefs } from './src/app/store.js';
      export { basename, samePath, isSameOrChildPath } from './src/app/paths.js';
    `,
  },
}).outputFiles[0].contents;

const html = `<!doctype html>
<html data-mode="light" data-scheme="paper" data-os="macos">
<head>
  <meta charset="utf-8">
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <svg style="display:none">
    <symbol id="i-file" viewBox="0 0 24 24"><path d="M6 2h9l5 5v15H6z"/></symbol>
    <symbol id="i-folder" viewBox="0 0 24 24"><path d="M3 6h7l2 2h9v11H3z"/></symbol>
    <symbol id="i-chevron" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></symbol>
    <symbol id="i-close" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></symbol>
    <symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
    <symbol id="i-more" viewBox="0 0 24 24"><circle cx="12" cy="12" r="2"/></symbol>
    <symbol id="i-eye" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/></symbol>
    <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/></symbol>
    <symbol id="i-refresh" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></symbol>
    <symbol id="i-pin" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/></symbol>
  </svg>
  <div style="display:grid;grid-template-columns:248px 1fr 320px;gap:12px;padding:12px;height:100vh;box-sizing:border-box;">
    <aside style="display:flex;flex-direction:column;gap:8px;overflow:auto;">
      <div id="tree" class="tree"></div>
      <div id="kb-panel" class="kb-panel"></div>
      <button id="kb-new" type="button">New KB</button>
    </aside>
    <main style="display:flex;flex-direction:column;gap:8px;">
      <div id="doc-breadcrumb" class="doc-breadcrumb"></div>
      <div id="preview"></div>
      <div id="outline"></div>
      <div id="sb-path"></div>
      <div id="sb-words"></div>
      <div id="sb-cursor"></div>
      <div id="sb-dirty" class="hidden"></div>
      <div id="stats-popover" class="hidden"></div>
    </main>
    <section id="chat-panel" class="hidden" style="display:flex;flex-direction:column;gap:8px;">
      <div id="chat-attachments"></div>
      <div style="position:relative;">
        <textarea id="chat-input" rows="3" style="width:100%"></textarea>
      </div>
    </section>
  </div>
  <div id="menu-popover" class="menu-popover hidden"></div>
  <div id="ctx-menu" class="menu-popover hidden"></div>
  <div id="toast-host"></div>
  <script src="/app.js"></script>
</body>
</html>`;

const server = createServer((req, res) => {
  if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  if (req.url === '/app.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
  if (req.url === '/styles.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end(readFileSync('src/lib/styles.css'));
  res.writeHead(404).end();
});

const root = await mkdtemp(join(tmpdir(), 'lame-paths-e2e-'));
const wsRoot = join(root, 'ws');
const extRoot = join(root, 'ext');

await mkdir(join(wsRoot, 'docs/nested'), { recursive: true });
await mkdir(join(wsRoot, 'archive'), { recursive: true });
await mkdir(extRoot, { recursive: true });
await writeFile(join(wsRoot, 'README.md'), '# Root Readme\n');
await writeFile(join(wsRoot, 'docs/guide.md'), '# Guide\nOriginal guide content.\n');
await writeFile(join(wsRoot, 'docs/sibling.md'), '# Sibling\nSibling doc.\n');
await writeFile(join(wsRoot, 'docs/nested/spec.md'), '# Nested Spec\nDeep spec body.\n');
await writeFile(join(extRoot, 'outside.md'), '# Outside\nExternal file.\n');

async function walkFiles(dir) {
  const out = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, item.name);
    if (item.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else {
      out.push({ path: full, name: item.name, rel: relative(wsRoot, full).replaceAll('\\', '/') });
    }
  }
  return out;
}

const kbState = {
  bases: [
    {
      id: 'kb-docs',
      name: '产品文档',
      status: 'ready',
      usageStatus: 'enabled',
      profile: 'general',
      globalPinned: false,
      generation: 1,
      sourceCount: 2,
      chunkCount: 6,
      scopes: [
        { id: 'sc-docs', kind: 'dir', rootPath: join(wsRoot, 'docs'), canonicalRoot: join(wsRoot, 'docs') },
      ],
    },
    {
      id: 'kb-extra',
      name: '归档库',
      status: 'ready',
      usageStatus: 'enabled',
      profile: 'general',
      globalPinned: false,
      generation: 1,
      sourceCount: 0,
      chunkCount: 0,
      scopes: [],
    },
  ],
  relocatedCalls: [],
  revealedInOs: [],
};

const browser = await chromium.launch({ channel: 'chrome', headless: true });

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
    console.error('[pageerror]', err);
  });
  page.setDefaultTimeout(6000);

  await page.exposeFunction('hostInvoke', async (cmd, args = {}) => {
    switch (cmd) {
      case 'list_dir': {
        const entries = (await readdir(args.path, { withFileTypes: true })).map((item) => ({
          name: item.name,
          path: join(args.path, item.name),
          is_dir: item.isDirectory(),
        }));
        return { entries, truncated: false };
      }
      case 'search_files':
        return walkFiles(args.path);
      case 'read_file':
        return readFile(args.path, 'utf8');
      case 'file_meta': {
        try {
          const st = await stat(args.path);
          return { mtime: Math.floor(st.mtimeMs), size: st.size };
        } catch {
          return null;
        }
      }
      case 'move_path':
      case 'rename_path':
        await rename(args.from, args.to);
        return null;
      case 'history_rename':
        return null;
      case 'reveal_in_folder':
        kbState.revealedInOs.push(args);
        return null;
      case 'knowledge_list':
        return kbState.bases;
      case 'knowledge_default_memory_dir':
        return null;
      case 'knowledge_add_sources': {
        const base = kbState.bases.find((b) => b.id === args.baseId);
        if (!base) throw new Error('base not found');
        for (const s of args.sources || []) {
          if (!base.scopes.some((sc) => sc.rootPath === s.path)) {
            base.scopes.push({
              id: 'sc-' + Math.random().toString(36).slice(2, 8),
              kind: s.kind || 'file',
              rootPath: s.path,
              canonicalRoot: s.path,
            });
          }
        }
        return base;
      }
      case 'knowledge_remove_source': {
        const base = kbState.bases.find((b) => b.id === args.baseId);
        if (base) base.scopes = base.scopes.filter((s) => s.id !== args.scopeId);
        return base;
      }
      case 'knowledge_sync':
        return { status: 'ready', processed: 1, skipped: 0, failed: 0 };
      case 'knowledge_relocate_scopes': {
        kbState.relocatedCalls.push({ from: args.fromPath, to: args.toPath });
        const changed = [];
        for (const base of kbState.bases) {
          let hit = false;
          for (const sc of base.scopes) {
            if (sc.rootPath === args.fromPath || sc.rootPath.startsWith(args.fromPath + '/')) {
              const suffix = sc.rootPath.slice(args.fromPath.length);
              sc.rootPath = args.toPath + suffix;
              sc.canonicalRoot = sc.rootPath;
              hit = true;
            }
          }
          if (hit) changed.push(base.id);
        }
        return changed;
      }
      case 'plugin:event|listen':
        return 1;
      case 'plugin:event|unlisten':
        return null;
      default:
        throw new Error('Unhandled IPC command: ' + cmd);
    }
  });

  await page.goto('http://127.0.0.1:' + server.address().port);

  await page.evaluate(async ({ wsRoot, extRoot }) => {
    const $ = (id) => document.getElementById(id);
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__copied.push(text);
        },
      },
    });
    window.__TAURI_INTERNALS__ = {
      invoke: (cmd, args) => window.hostInvoke(cmd, args),
      convertFileSrc: (p) => 'asset://' + p,
      transformCallback: () => 1,
    };

    Lame.applyLocale('zh');
    Lame.prefs.showHiddenFiles = false;
    Lame.prefs.showBreadcrumb = true;

    const svgEl = (id) => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#' + id);
      svg.appendChild(use);
      return svg;
    };

    const state = {
      workspace: wsRoot,
      workspaceSeq: 1,
      os: 'macos',
      tabs: [],
      activeId: null,
      outline: [],
      activeHeading: null,
    };
    const openedPaths = [];
    const selectedPanes = [];

    const refs = {};
    const ctx = {
      state,
      refs,
      $,
      basename: Lame.basename,
      samePath: Lame.samePath,
      inPath: Lame.isSameOrChildPath,
      trOr: (k, fb) => {
        const v = Lame.t(k);
        return v && v !== k ? v : fb;
      },
      shortenParent: (p) => p,
      enqueue: Lame.createCommitQueue(),
      activeTab: () => state.tabs.find((t) => t.id === state.activeId) || null,
      versionDocKey: (t) => t?.path || '',
      selectPane: (pane) => selectedPanes.push(pane),
      renderTabs() {},
      saveSessionNow() {},
      scheduleRender() {},
      updateStatusbar() {},
      updateBreadcrumb() { outlineSync.updateBreadcrumb(); },
      setWorkspace: async (dir) => {
        state.workspace = dir;
        state.workspaceSeq++;
        await refs.tree.setRoot(dir);
        outlineSync.updateBreadcrumb();
      },
      openPath: async (p) => {
        openedPaths.push(p);
        let tab = state.tabs.find((t) => Lame.samePath(t.path, p));
        if (!tab) {
          const doc = await window.hostInvoke('read_file', { path: p });
          tab = { id: 't_' + (state.tabs.length + 1), path: p, name: Lame.basename(p), doc, savedDoc: doc, dirty: false, mtime: 1, revision: 0 };
          state.tabs.push(tab);
        }
        state.activeId = tab.id;
        refs.tree.setActive(tab.path);
        outlineSync.updateBreadcrumb();
        refs.knowledgePanel.render();
      },
    };

    refs.editor = {
      cm: { getCursor: () => ({ line: 0, ch: 0 }), getSelection: () => '' },
      setModeForPath() {},
      redecorate() {},
      flushPending() {},
    };

    refs.knowledgeService = Lame.createKnowledgeService({ getWorkspace: () => state.workspace });
    await refs.knowledgeService.refresh();

    const attachments = Lame.createAttachments({
      dom: { panel: $('chat-panel'), attachmentsEl: $('chat-attachments') },
      svgEl,
      getWorkspace: () => state.workspace,
      onOpenPath: (p) => ctx.openPath(p),
    });

    refs.chat = {
      open: () => $('chat-panel').classList.remove('hidden'),
      addPaths: attachments.addPaths,
      relocatePaths: attachments.relocatePaths,
      refreshContext() {},
      getAttachments: attachments.getAttachments,
    };

    ctx.pathActions = Lame.createPathActions(ctx);
    ctx.automation = Lame.createAutomationHost(ctx);

    const outlineSync = Lame.createOutlineSync(ctx);
    refs.tree = Lame.createTree({
      el: $('tree'),
      session: { expanded: [], save() {} },
      openFile: (p) => ctx.openPath(p),
      getActivePath: () => ctx.activeTab()?.path || null,
      getShowHidden: () => false,
      getKnowledgeCoverage: (p) => refs.knowledgeService.getCoverageForPath(p),
      pathActions: ctx.pathActions,
      relocate: ctx.automation.relocateTree,
    });
    refs.knowledgeService.subscribe(() => refs.tree.refreshCoverage());

    refs.knowledgePanel = Lame.createKnowledgePanel({
      container: $('kb-panel'),
      newBtn: $('kb-new'),
      knowledgeService: refs.knowledgeService,
      getWorkspace: () => state.workspace,
      getActiveTab: () => ctx.activeTab(),
      onOpenPath: (p) => ctx.openPath(p),
      pathActions: ctx.pathActions,
    });

    Lame.installMentions($('chat-input'), {
      getWorkspace: () => state.workspace,
      getWorkspaceFiles: () => window.hostInvoke('search_files', { path: state.workspace }),
      getKnowledgeCoverage: (p) => refs.knowledgeService.getCoverageForPath(p),
      addPaths: attachments.addPaths,
    });

    await refs.tree.setRoot(wsRoot);
    await ctx.openPath(wsRoot + '/docs/guide.md');

    window.__e2e = { state, refs, ctx, attachments, openedPaths, selectedPanes, wsRoot, extRoot, outlineSync };
  }, { wsRoot, extRoot });

  // 1. Tree KB coverage dot + expand docs + context menu copy relative / attach / move cascade
  const docsRow = page.locator(`.tree-row[data-path="${join(wsRoot, 'docs')}"]`);
  await docsRow.waitFor();
  const docsDotTitle = await docsRow.locator('.tree-kb-dot').getAttribute('title');
  assert.match(docsDotTitle || '', /产品文档/);
  await docsRow.click();
  const guideRow = page.locator(`.tree-row[data-path="${join(wsRoot, 'docs/guide.md')}"]`);
  await guideRow.waitFor();
  assert.equal(await guideRow.locator('.tree-kb-dot').count(), 1);

  await guideRow.click({ button: 'right' });
  await page.locator('#ctx-menu .menu-item', { hasText: '复制相对路径' }).click();
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), 'docs/guide.md');

  await guideRow.click({ button: 'right' });
  await page.locator('#ctx-menu .menu-item', { hasText: '附加到 Agent' }).click();
  await page.locator('#chat-attachments .chat-attach').waitFor();
  assert.equal(await page.locator('#chat-attachments .ca-dir').innerText(), 'docs');
  console.log('PASS 1: tree KB dot, copy relative path, and attach to Agent with relative dir subtitle');

  // 2. Move docs/guide.md -> archive/guide.md via Move dialog; verify tab + Agent attachment + KB scope relocation
  await guideRow.click({ button: 'right' });
  await page.locator('#ctx-menu .menu-item', { hasText: '移动到' }).click();
  const moveDialog = page.locator('#path-move-dialog');
  await moveDialog.waitFor();
  await moveDialog.locator('input').fill('archive');
  await page.keyboard.press('Enter');
  await moveDialog.waitFor({ state: 'detached' });
  await page.locator('#toast-host .toast', { hasText: '已移动' }).waitFor();

  const movedGuide = join(wsRoot, 'archive/guide.md');
  assert.equal(await readFile(movedGuide, 'utf8'), '# Guide\nOriginal guide content.\n');
  assert.equal(await page.evaluate(() => window.__e2e.ctx.activeTab().path), movedGuide);
  assert.equal(await page.evaluate(() => window.__e2e.attachments.getAttachments()[0].path), movedGuide);
  assert.equal(await page.locator('#chat-attachments .ca-dir').innerText(), 'archive');
  assert.ok(kbState.relocatedCalls.some((c) => c.from === join(wsRoot, 'docs/guide.md') && c.to === movedGuide));
  console.log('PASS 2: Move dialog cascades cleanly to disk, active tab, Agent attachment, and KB relocation');

  // 3. Interactive breadcrumb folder picker + external file badge
  await page.evaluate(() => window.__e2e.ctx.openPath(window.__e2e.wsRoot + '/docs/nested/spec.md'));
  const dirBtns = page.locator('#doc-breadcrumb button.bc-seg.is-dir');
  assert.equal(await dirBtns.count(), 3); // ws, docs, nested
  await dirBtns.nth(1).click(); // click 'docs'
  await page.locator('#menu-popover:not(.hidden)').waitFor();
  await page.locator('#menu-popover .menu-item', { hasText: 'sibling.md' }).click();
  assert.equal(await page.evaluate(() => window.__e2e.ctx.activeTab().path), join(wsRoot, 'docs/sibling.md'));

  await page.evaluate(() => window.__e2e.ctx.openPath(window.__e2e.extRoot + '/outside.md'));
  await page.locator('#doc-breadcrumb .bc-ext-badge', { hasText: '外部' }).waitFor();
  console.log('PASS 3: clickable breadcrumb folder sibling navigation & external file badge');

  // 4. Recursive @ mention in Agent composer + click attachment opens file + context-builder uses displayPath
  const chatInput = page.locator('#chat-input');
  await chatInput.click();
  await chatInput.fill('请分析 @spec');
  await page.locator('#chat-mentions [role="option"]').first().waitFor();
  assert.match(await page.locator('#chat-mentions').innerText(), /spec\.md/);
  assert.match(await page.locator('#chat-mentions').innerText(), /docs\/nested/);
  await page.keyboard.press('Enter');
  assert.equal(await chatInput.inputValue(), '请分析 @docs/nested/spec.md ');
  await page.locator('#chat-attachments .ca-link', { hasText: 'spec.md' }).click();
  assert.equal(await page.evaluate(() => window.__e2e.ctx.activeTab().path), join(wsRoot, 'docs/nested/spec.md'));

  const builtCtx = await page.evaluate(() => {
    const atts = window.__e2e.attachments.getAttachments();
    return Lame.buildContext({
      docText: '# Doc',
      docPath: window.__e2e.wsRoot + '/README.md',
      docName: 'README.md',
      userMessage: '总结附件',
      attachments: atts,
    }).ctxText;
  });
  assert.match(builtCtx, /docs\/nested\/spec\.md/);
  assert.match(builtCtx, /archive\/guide\.md/);
  console.log('PASS 4: recursive @ mention, keyboard Enter, click-to-open attachment, and relative path in Agent context');

  // 5. KB panel workspace-relative scope display, Reveal in Tree, Add Active Document, and zh/en switching
  const firstToggle = page.locator('.kb-card .kb-card-toggle').first();
  if ((await firstToggle.getAttribute('aria-expanded')) === 'false') await firstToggle.click();
  const scopeRow = page.locator('.kb-scope-row').first();
  await scopeRow.waitFor();
  assert.equal(await scopeRow.locator('.kb-scope-name').innerText(), 'docs');
  await scopeRow.locator('.kb-scope-more').click();
  await page.locator('#menu-popover .menu-item', { hasText: '在文件树中定位' }).click();
  assert.ok(await page.evaluate(() => window.__e2e.selectedPanes.includes('files')));

  const secondToggle = page.locator('.kb-card').nth(1).locator('.kb-card-toggle');
  if ((await secondToggle.getAttribute('aria-expanded')) === 'false') await secondToggle.click();
  await page.locator('.kb-card').nth(1).locator('.kb-add-scope-btn').click();
  await page.locator('#menu-popover .menu-item', { hasText: '添加当前文档' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.kb-card')[1]?.innerText.includes('spec.md'));

  await page.evaluate(() => {
    Lame.applyLocale('en');
    window.__e2e.ctx.openPath(window.__e2e.extRoot + '/outside.md');
  });
  await page.locator('#doc-breadcrumb .bc-ext-badge', { hasText: 'External' }).waitFor();
  assert.deepEqual(pageErrors, []);
  console.log('PASS 5: KB workspace-relative scopes, reveal in tree, add active doc, and zh/en locale parity');
} finally {
  await browser.close();
  server.close();
  await rm(root, { recursive: true, force: true });
}
