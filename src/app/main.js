// LAME 主程序入口与编排器：汇总共享状态与子模块，绑定基础 UI 控件、窗口/系统事件与启动流程。
// 结构上保持「一个共享 ctx + 若干低耦合子模块」，子模块之间不互相 import，全部通过 ctx 注入回调，避免循环依赖。
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import * as ipc from './ipc.js';
import { createUpdater } from './updater.js';
import {
  prefs,
  savePrefs,
  session,
  removeRecent,
  removeRecentWorkspace,
  getRecentWorkspaces,
} from './store.js';
import { isSameOrChildPath, normalizeFsPath } from './editor6.js';
import { dirname } from './preview.js';
import * as exporters from './exporters.js';
import * as ui from './ui.js';
import { t as tr } from './i18n.js';
import { createThemeLayout } from './main/theme-layout.js';
import { createAutomationHost } from './main/automation-host.js';
import { createCommitQueue } from './automation/runner.js';
import { createTabsIo } from './main/tabs-io.js';
import { createOutlineSync } from './main/outline-sync.js';
import { createMenusShortcuts } from './main/menus-shortcuts.js';
import { createPanelsBridge } from './main/panels-bridge.js';

import { connectSafety } from './safety/recovery-modal.js';
import { installDiagnostics } from './safety/diagnostics.js';

installDiagnostics({ ipc });
const $ = (id) => document.getElementById(id);
const basename = (p) => (p || '').split(/[\\/]/).pop() || p;
const trOr = (key, fallback, vars) => {
  const out = tr(key, vars);
  return out && out !== key ? out : fallback;
};

function shortenParent(fullPath) {
  const norm = String(fullPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const shortened = norm
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/, '~');
  const idx = shortened.lastIndexOf('/');
  return idx <= 0 ? '' : shortened.slice(0, idx);
}

const state = {
  tabs: [],
  activeId: null,
  workspaceSeq: 0,
  workspace: session.workspace || null,
  untitledSeq: 1,
  syncSource: null, // 'editor' | 'preview' | null（方向性滚动同步锁，不阻断同面板连续滚动）
  syncUnlockAt: 0,
  renderTimer: null,
  previewStale: false,
  previewTabId: null,
  closeInProgress: false,
  allowWindowClose: false,
  os: 'linux',
  outline: [],
  activeHeading: null,
  cursorLine: 1,
  zenMode: false, // 严格瞬态，重启不持久化（防止陷入无框模式）
  preZenLayout: null,
  closedUntitledDocs: new Map(),
};

const refs = {
  editor: null,
  preview: null,
  selectionToolbar: null,
  tabs: null,
  tree: null,
  search: null,
  quickopen: null,
  settings: null,
  templateCenter: null,
  chat: null,
  historyPanel: null,
  knowledgeService: null,
  knowledgePanel: null,
  findByCtl: null,
};

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const isImeComposing = (e) => Boolean(e && (e.isComposing || e.keyCode === 229));
const isCaseInsensitiveOs = () => state.os === 'macos' || state.os === 'windows';
const samePath = (a, b) => Boolean(a && b && normalizeFsPath(a, isCaseInsensitiveOs()) === normalizeFsPath(b, isCaseInsensitiveOs()));
const inPath = (p, base) => isSameOrChildPath(p, base, isCaseInsensitiveOs());
const activeTab = () => state.tabs.find((t) => t.id === state.activeId) || null;
const uid = () => 't' + Math.random().toString(36).slice(2, 9);
const isMac = () => state.os === 'macos';
const fmtShortcut = (macStr, winStr) => (isMac() ? macStr : winStr);

function assetsDirForDoc(docPath) {
  const dir = dirname(docPath || '');
  if (!dir || dir === '.') return 'assets';
  if (dir === '/' || /^[A-Za-z]:[\\/]$/.test(dir)) return dir + 'assets';
  return `${dir.replace(/[\\/]+$/, '')}/assets`;
}

/* ================================================================= 空态与最近工作区/文件 */
function updateEmpty() {
  const has = state.tabs.length > 0;
  $('empty-state')?.classList.toggle('hidden', has);
  const ws = $('workspace');
  if (ws) {
    ws.classList.toggle('no-doc', !has);
    ws.classList.toggle('empty', !has);
  }
  if (has) {
    setTimeout(() => refs.editor && refs.editor.refresh(), 20);
    return;
  }
  // 最近工作区目录卡片芯片
  const emptyEl = $('empty-state');
  let wsHost = $('recent-workspaces');
  if (emptyEl && !wsHost) {
    wsHost = document.createElement('div');
    wsHost.id = 'recent-workspaces';
    wsHost.className = 'recent-ws-list';
    const recentHost = $('recent-list');
    if (recentHost && recentHost.parentNode === emptyEl) {
      emptyEl.insertBefore(wsHost, recentHost);
    } else {
      emptyEl.appendChild(wsHost);
    }
  }
  if (wsHost) {
    wsHost.innerHTML = '';
    const recentWs = (typeof getRecentWorkspaces === 'function' ? getRecentWorkspaces() : []).slice(0, 6);
    if (recentWs.length) {
      const wsTitle = document.createElement('div');
      wsTitle.className = 'recent-title';
      wsTitle.textContent = trOr('ws.recentTitle', '最近的工作区');
      wsHost.appendChild(wsTitle);
      const chips = document.createElement('div');
      chips.className = 'recent-ws-chips';
      for (const dir of recentWs) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'recent-ws-chip' + (samePath(dir, state.workspace) ? ' active' : '');
        chip.title = dir;
        chip.textContent = basename(dir) || dir;
        chip.addEventListener('click', () => ctx.setWorkspace(dir));
        chip.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          ui.showContextMenu(e.clientX, e.clientY, [
            {
              label: trOr('ws.clearRecent', '移除'),
              onClick: () => {
                if (typeof removeRecentWorkspace === 'function') removeRecentWorkspace(dir);
                updateEmpty();
              },
            },
          ]);
        });
        chips.appendChild(chip);
      }
      wsHost.appendChild(chips);
    }
  }

  const recent = (session.recent || []).slice(0, 5);
  const host = $('recent-list');
  if (!host) return;
  host.innerHTML = '';
  if (!recent.length) return;
  const title = document.createElement('div');
  title.className = 'recent-title';
  title.textContent = tr('main.recent');
  host.appendChild(title);

  for (const p of recent) {
    const row = document.createElement('div');
    row.className = 'recent-card';

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'recent-item';
    b.title = p;

    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = basename(p);
    b.appendChild(name);

    const parent = shortenParent(p);
    if (parent) {
      const dir = document.createElement('span');
      dir.className = 'recent-dir';
      dir.textContent = parent;
      b.appendChild(dir);
    }
    b.addEventListener('click', () => ctx.openPath(p));

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'recent-rm mini-btn';
    rm.title = tr('tb.close');
    rm.innerHTML = '<svg viewBox="0 0 24 24"><use href="#i-close" /></svg>';
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      removeRecent(p);
      updateEmpty();
    });

    row.append(b, rm);
    host.appendChild(row);
  }
}

/* ================================================================= 图片插入与拖入 */
async function handleImageInsert({ bytes, ext, tabId } = {}) {
  const tab = (tabId && state.tabs.find((t) => t.id === tabId)) || activeTab();
  if (!tab) return '';
  if (!tab.path) {
    ui.toast(tr('main.saveBeforeImage'), { error: true });
    return '';
  }
  try {
    const dir = assetsDirForDoc(tab.path);
    const info = await ipc.saveImageToAssets(bytes, ext, dir);
    return `![${info.filename}](assets/${info.filename})`;
  } catch (e) {
    ui.toast(ipc.describeError(e), { error: true });
    return '';
  }
}

async function handleDroppedImagePath(sourcePath) {
  const tab = activeTab();
  if (!tab) return false;
  if (!tab.path) {
    ui.toast(tr('main.saveBeforeImage'), { error: true });
    return false;
  }
  try {
    const assetsDir = assetsDirForDoc(tab.path);
    await ipc.ensureDir(assetsDir);
    const origName = basename(sourcePath) || 'image.png';
    const dot = origName.lastIndexOf('.');
    const rawExt = dot > 0 ? origName.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '') : 'png';
    const ext = rawExt || 'png';
    const rawStem = (dot > 0 ? origName.slice(0, dot) : origName).replace(/[^\w\u4e00-\u9fff.-]+/g, '-').slice(0, 40) || 'image';
    const stamp = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const filename = `${rawStem}-${stamp}.${ext}`;
    const destPath = `${assetsDir}/${filename}`;
    await ipc.copyPath(sourcePath, destPath);
    const md = `![${filename}](assets/${filename})`;
    refs.editor.insertAtCursor(md);
    if (state.workspace && inPath(destPath, state.workspace)) refs.tree.refresh();
    return true;
  } catch (e) {
    ui.toast(ipc.describeError(e), { error: true });
    return false;
  }
}

/* ================================================================= 欢迎页与导出 */
async function openWelcomeGuide() {
  try {
    const existing = state.tabs.find((t) => t.isWelcome);
    if (existing) {
      await ctx.activateTab(existing.id);
      return;
    }
    const bundled = await ipc.readBundledFile('welcome.md');
    // 保持 path: null（未绑定），避免 ⌘S 尝试覆盖只读 .app 资源包或仓库内 welcome.md
    const tab = ctx.createTab({ path: null, name: 'welcome.md', doc: bundled.content, isWelcome: true });
    await ctx.activateTab(tab.id);
  } catch (e) {
    ui.toast(ipc.describeError(e), { error: true });
  }
}

async function doExport(kind) {
  const tab = activeTab();
  if (!tab) {
    ui.toast(tr('toast.noDoc'), { error: true });
    return;
  }
  const base = (tab.path || tab.name).replace(/\.(md|markdown|mdown|mkd|txt)$/i, '');
  const sharedOpts = {
    previewEl: $('preview'),
    markdown: tab.doc,
    docPath: tab.path,
    softBreaks: !!prefs.softBreaks,
  };
  try {
    if (kind === 'html') await exporters.exportHTML({ ...sharedOpts, title: tab.name, defaultPath: `${base}.html` });
    else if (kind === 'png') await exporters.exportPNG({ ...sharedOpts, defaultPath: `${base}.png` });
    else if (kind === 'pdf') await exporters.exportPDF({ ...sharedOpts, defaultPath: `${base}.pdf` });
  } catch (e) {
    console.error(e);
    ui.toast(tr('main.exportFail') + (e && e.message ? e.message : e), { error: true });
  }
}

/* ================================================================= 共享上下文装配 */
const ctx = {
  enqueue: createCommitQueue(),
  state,
  refs,
  $,
  basename,
  trOr,
  shortenParent,
  uid,
  IMAGE_EXT_RE,
  isImeComposing,
  assetsDirForDoc,
  activeTab,
  isMac,
  fmtShortcut,
  isCaseInsensitiveOs,
  samePath,
  inPath,
  updateEmpty,
  handleImageInsert,
  handleDroppedImagePath,
  openWelcomeGuide,
  doExport,
};

Object.assign(
  ctx,
  createThemeLayout(ctx),
  createTabsIo(ctx),
  createOutlineSync(ctx),
  createMenusShortcuts(ctx),
  createPanelsBridge(ctx)
);
ctx.automation = createAutomationHost(ctx);

/* ================================================================= UI 控件与事件绑定 */
function setupUiControls() {
  // 标题栏与基础按钮（兼顾新旧 ID，零空指针风险）
  $('btn-sidebar')?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); ctx.toggleSidebar(); });
  $('btn-new')?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); ctx.newFile(); });
  $('btn-open')?.addEventListener('click', () => ctx.pickAndOpen());
  $('btn-folder')?.addEventListener('click', () => ctx.pickFolderAndOpen());
  ($('mode-editor') || $('btn-mode-editor'))?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); ctx.setViewMode('editor'); });
  ($('mode-split') || $('btn-mode-split'))?.addEventListener('click', (e) => {
    ui.pulseButton(e.currentTarget);
    if (prefs.viewMode === 'split') ctx.switchSplitDir();
    else ctx.setViewMode('split');
  });
  ($('mode-preview') || $('btn-mode-preview'))?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); ctx.setViewMode('preview'); });
  $('btn-cmd-palette')?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); refs.quickopen.open('>'); });
  $('btn-theme-toggle')?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); ctx.toggleLightDarkTheme(); });
  $('btn-zen')?.addEventListener('click', (e) => { ui.pulseButton(e.currentTarget); ctx.toggleZenMode(); });
  $('zen-exit-btn')?.addEventListener('click', () => ctx.toggleZenMode(false));
  $('btn-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    ui.pulseButton(e.currentTarget);
    ctx.openMoreMenu();
  });
  $('btn-tree-refresh')?.addEventListener('click', (e) => {
    ui.pulseButton(e.currentTarget);
    refs.tree.refresh();
  });
  $('btn-new-from-template')?.addEventListener('click', () => ctx.openTemplates({ mode: 'browse' }));
  const wsNameEl = $('workspace-name');
  if (wsNameEl) {
    wsNameEl.classList.add('is-clickable');
    wsNameEl.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.openWorkspaceMenu(wsNameEl);
    });
  }
  $('empty-new')?.addEventListener('click', () => ctx.newFile());
  $('empty-template')?.addEventListener('click', () => ctx.openTemplates({ mode: 'browse' }));
  $('empty-open')?.addEventListener('click', () => ctx.pickAndOpen());
  $('empty-folder')?.addEventListener('click', () => ctx.pickFolderAndOpen());
  $('empty-welcome')?.addEventListener('click', () => openWelcomeGuide());
  $('settings-close')?.addEventListener('click', () => $('settings').classList.add('hidden'));
  $('settings-reset')?.addEventListener('click', () => refs.settings.reset());
  $('settings')?.addEventListener('pointerdown', (e) => {
    if (e.target === $('settings')) $('settings').classList.add('hidden');
  });

  // 状态栏交互控件
  const sbPath = $('sb-path');
  if (sbPath) {
    sbPath.addEventListener('click', () => {
      const tab = activeTab();
      if (!tab || !tab.path) return;
      navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))).catch(error => ui.toast(ipc.describeError(error), { error: true }));
    });
    sbPath.addEventListener('contextmenu', (e) => {
      const tab = activeTab();
      if (!tab || !tab.path) return;
      e.preventDefault();
      ui.showContextMenu(e.clientX, e.clientY, [
        { label: tr('tab.copyPath'), onClick: () => navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))) },
        ...(state.workspace && inPath(tab.path, state.workspace)
          ? [{ label: trOr('tab.revealSidebar', '在侧栏定位'), onClick: () => { ctx.selectPane('files'); refs.tree.revealPath(tab.path); } }]
          : []),
        { label: tr('tab.reveal'), onClick: () => ipc.revealInFolder(tab.path, false).catch(error => ui.toast(ipc.describeError(error), { error: true })) },
      ]);
    });
  }
  $('sb-words')?.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.toggleStatsPopover();
  });
  $('sb-cursor')?.addEventListener('click', () => refs.quickopen.open(':'));
  $('sb-autosave')?.addEventListener('click', () => {
    prefs.autoSave = !prefs.autoSave;
    savePrefs();
    ctx.onPrefChange('autoSave', prefs.autoSave);
  });
  $('sb-wrap')?.addEventListener('click', () => {
    prefs.lineWrap = !prefs.lineWrap;
    savePrefs();
    ctx.applyLayout();
  });
  $('sb-split-dir')?.addEventListener('click', () => ctx.switchSplitDir());
  $('sb-sidebar')?.addEventListener('click', () => ctx.toggleSidebar());

  document.addEventListener(
    'pointerdown',
    (e) => {
      const pop = $('stats-popover');
      if (pop && !pop.classList.contains('hidden') && !pop.contains(e.target) && e.target !== $('sb-words')) {
        ctx.hideStatsPopover();
      }
    },
    true
  );

  document.querySelectorAll('.win-controls button').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.win === 'close') {
        ctx.requestAppExit({ quit: false });
      } else {
        ipc.windowAction(b.dataset.win).catch(error => ui.toast(ipc.describeError(error), { error: true }));
      }
    });
  });

  // 统一关闭守卫：拦截 Tauri 窗口关闭（红绿灯 × / Alt+F4 / Cmd+Shift+W）并同步刷新会话
  try {
    const win = ipc.getCurrentWindow();
    if (win && typeof win.onCloseRequested === 'function') {
      win.onCloseRequested(async (event) => {
        if (state.allowWindowClose) return;
        event.preventDefault();
        await ctx.requestAppExit({ quit: false });
      });
    }
  } catch (error) { ui.toast(ipc.describeError(error), { error: true }); }
  window.addEventListener('beforeunload', () => ctx.flushSessionNow());

  document.querySelectorAll('.side-tab').forEach((b) => {
    b.addEventListener('click', () => {
      ctx.selectPane(b.dataset.pane);
      if (b.dataset.pane === 'search') $('search-input')?.focus();
    });
  });
}

function setupSystemEvents() {
  // 语言切换后刷新动态文案
  document.addEventListener('languagechange', () => {
    ctx.renderTabs();
    ctx.updateStatusbar();
    ctx.updateBreadcrumb();
    ctx.applyLayout();
    ctx.buildOutline(state.outline);
    updateEmpty();
  });

  // 拖入文件（图片落在编辑区时自动拷贝至 assets/ 并插入 Markdown 引用，避免当文本打开报错）
  try {
    getCurrentWebview().onDragDropEvent(async (event) => {
      if (event.payload.type !== 'drop') return;
      const paths = event.payload.paths || [];
      const pos = event.payload.position;
      if (refs.chat && refs.chat.isOpen() && pos) {
        const r = refs.chat.contextRect();
        if (pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom) {
          await refs.chat.addPaths(paths);
          return;
        }
      }
      const editorPane = $('editor-pane');
      const overEditor = Boolean(
        activeTab() &&
        editorPane &&
        (!pos || (() => {
          const r = editorPane.getBoundingClientRect();
          const dpr = window.devicePixelRatio || 1;
          const hitCss = pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom;
          const hitPhys = pos.x / dpr >= r.left && pos.x / dpr <= r.right && pos.y / dpr >= r.top && pos.y / dpr <= r.bottom;
          return hitCss || hitPhys;
        })())
      );
      for (const p of paths) {
        if (overEditor && IMAGE_EXT_RE.test(p)) {
          await handleDroppedImagePath(p);
        } else {
          await ctx.openPath(p);
        }
      }
    });
  } catch (error) { ui.toast(ipc.describeError(error), { error: true }); }

  listen('menu-action', (e) => ctx.handleMenuAction(String(e.payload || '')));
  listen('open-files', async (e) => {
    for (const p of e.payload || []) await ctx.openPath(p);
  });

  let fsTimer = null;
  listen('fs-changed', () => {
    clearTimeout(fsTimer);
    fsTimer = setTimeout(async () => {
      if (state.workspace) refs.tree.refresh();
      if (refs.quickopen) refs.quickopen.invalidate();
      await ctx.checkExternalChanges();
      if (refs.knowledgeService) refs.knowledgeService.syncWorkspaceChanges();
    }, 350);
  });
}

/* ================================================================= 启动 */
async function boot() {
  state.os = await ipc.getPlatform();
  document.documentElement.dataset.os = state.os;

  // 启动时同步原生菜单语言与前端 prefs.language，避免菜单栏与界面语言脱节
  try {
    const nativeLang = await ipc.getLanguage();
    if (nativeLang && prefs.language && nativeLang !== prefs.language) {
      ipc.setLanguage(prefs.language).catch(error => ui.toast(ipc.describeError(error), { error: true }));
    }
  } catch (error) { ui.toast(ipc.describeError(error), { error: true }); }

  ctx.applyTheme();
  ctx.applyFonts();
  ctx.safety = connectSafety(ctx, ipc);
  ctx.initPanels();
  setupUiControls();
  ctx.setupSplitters();
  ctx.setupShortcuts();
  ui.initLightbox();
  ui.initFastTooltips();
  ctx.updater = createUpdater({ listen, getPlatform: () => state.os });
  ctx.updater.bindPill();

  ctx.applyLayout();
  ctx.selectPane(prefs.sidebarPane || 'files', { show: prefs.sidebarVisible });
  setupSystemEvents();

  await ctx.restoreSession();

  const args = await ipc.getCliArgs();
  for (const a of args) await ctx.openPath(a);

  if (!state.tabs.length && !localStorage.getItem('lame.welcomed')) {
    localStorage.setItem('lame.welcomed', '1');
    try {
      const bundled = await ipc.readBundledFile('welcome.md');
      // 保持 path: null（未绑定），避免 ⌘S 尝试覆盖只读应用包资源
      const tab = ctx.createTab({ path: null, name: 'welcome.md', doc: bundled.content, isWelcome: true });
      await ctx.activateTab(tab.id);
    } catch (e) {
      console.warn('内置示例文档未能打开', e);
    }
  }

  document.body.classList.remove('booting');
  try {
    await ipc.getCurrentWindow().show();
  } catch (error) { ui.toast(ipc.describeError(error), { error: true }); }

  await ctx.safety.boot();
  window.addEventListener('focus', () => ctx.checkExternalChanges());
  if (!state.tabs.length) ctx.updateStatusbar();
  updateEmpty();
  if (ctx.updater) {
    void ctx.updater.initVersion();
    ctx.updater.scheduleAutoCheck();
  }
}

boot().catch((e) => {
  console.error('启动失败', e);
  document.body.classList.remove('booting');
  ui.toast(tr('main.bootFail') + (e && e.message ? e.message : e), { error: true, duration: 5000 });
});
