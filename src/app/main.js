// LAME 主程序：把编辑器、预览、标签、文件树、搜索、命令面板、选区浮条、导出与 AI 串起来。
// 结构上刻意保持「一个状态对象 + 若干纯模块」，模块之间不互相 import，
// 全部由这里注入回调，避免出现循环依赖。
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import * as ipc from './ipc.js';
import {
  prefs,
  savePrefs,
  session,
  saveSession,
  flushSession,
  pushRecent,
  removeRecent,
  pushRecentWorkspace,
  removeRecentWorkspace,
  getRecentWorkspaces,
  pushClosedTab,
  popClosedTab,
} from './store.js';
import { getScheme } from './color-schemes.js';
import { themeVars, getPreset, tokensFromColors, resolveParams, luminance, PRESETS } from './theme-presets.js';
import { createEditor, isSameOrChildPath, normalizeFsPath } from './editor6.js';
import { createPreview, dirname, resolvePath } from './preview.js';
import { createSelectionToolbar } from './selection-toolbar.js';
import { createTabs } from './tabs.js';
import { createTree } from './tree.js';
import { createSearch } from './search.js';
import { createQuickOpen } from './quickopen.js';
import { createSettings } from './settings.js';
import { createChat } from './chat.js';
import { createHistoryPanel } from './history-panel.js';
import { createKnowledgeService } from './knowledge-service.js';
import { createKnowledgePanel } from './knowledge-panel.js';
import { createKnowledgeBrowser } from './knowledge-browser.js';
import * as exporters from './exporters.js';
import * as ui from './ui.js';
import { t as tr, locale as uiLocale, setLocale } from './i18n.js';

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

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const isImeComposing = (e) => Boolean(e && (e.isComposing || e.keyCode === 229));
const isCaseInsensitiveOs = () => state.os === 'macos' || state.os === 'windows';
const samePath = (a, b) => Boolean(a && b && normalizeFsPath(a, isCaseInsensitiveOs()) === normalizeFsPath(b, isCaseInsensitiveOs()));
const inPath = (p, base) => isSameOrChildPath(p, base, isCaseInsensitiveOs());

function assetsDirForDoc(docPath) {
  const dir = dirname(docPath || '');
  if (!dir || dir === '.') return 'assets';
  if (dir === '/' || /^[A-Za-z]:[\\/]$/.test(dir)) return dir + 'assets';
  return `${dir.replace(/[\\/]+$/, '')}/assets`;
}

function slugifyHeadingText(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\w\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff -]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** 轻量无 DOM 大纲提取（跳过 YAML Frontmatter 与围栏代码块），供 editor / preview 模式跳过隐藏预览渲染时使用。 */
function extractOutlineFromDoc(docText) {
  const lines = String(docText || '').split('\n');
  const items = [];
  const slugCounts = new Map();
  let i = 0;

  // 跳过文档开头的 YAML Frontmatter（---\n...\n---）
  if (lines.length >= 3 && /^---\s*$/.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)\s*$/.test(lines[j])) {
        i = j + 1;
        break;
      }
    }
  }

  let fenceChar = '';
  let fenceLen = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(/^\s*(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const hm = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (hm) {
      const rawText = hm[2]
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[`*_~]/g, '')
        .trim();
      const baseSlug = slugifyHeadingText(rawText) || `heading-${i + 1}`;
      const seen = slugCounts.get(baseSlug) || 0;
      slugCounts.set(baseSlug, seen + 1);
      const id = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
      items.push({ level: hm[1].length, text: rawText, id, line: i + 1 });
    }
  }
  return items;
}

let editor = null;
let preview = null;
let selectionToolbar = null;
let tabs = null;
let tree = null;
let search = null;
let quickopen = null;
let settings = null;
let chat = null;
let historyPanel = null;
let knowledgeService = null;
let knowledgePanel = null;
let findByCtl = null;

const activeTab = () => state.tabs.find((t) => t.id === state.activeId) || null;
const uid = () => 't' + Math.random().toString(36).slice(2, 9);
const isMac = () => state.os === 'macos';
const fmtShortcut = (macStr, winStr) => (isMac() ? macStr : winStr);

/* ================================================================= 编辑历史 */
function versionDocKey(tab = activeTab()) {
  if (!tab) return null;
  if (tab.path) return tab.path.replace(/\\/g, '/');
  return 'untitled/' + (tab.name || 'document');
}

async function recordVersion({ afterDoc, label, meta }) {
  if (!prefs.historyEnabled) return;
  const tab = activeTab();
  if (!tab || !afterDoc) return;
  const docKey = versionDocKey(tab);
  if (!docKey) return;
  try {
    await ipc.historyRecord(docKey, afterDoc, label, meta);
    if (historyPanel) historyPanel.invalidate();
  } catch (e) {
    console.warn('记录编辑历史失败（不影响编辑）:', e);
    if (historyPanel) historyPanel.notifyError(ipc.describeError(e));
  }
}

/* ================================================================= 主题与布局 */
function resolveActiveTheme() {
  const id = (prefs.theme && prefs.theme.active) || 'ink';
  const preset = getPreset(id);
  if (preset) return { id, tokens: preset.tokens, tone: preset.tone };
  const scheme = getScheme(id);
  if (scheme && scheme.colors && scheme.colors.length) {
    const inferredTone = scheme.tone || (scheme.roles && scheme.roles.bg
      ? (luminance(scheme.roles.bg) < 128 ? 'dark' : 'light')
      : (luminance(scheme.colors[0].hex) < 128 ? 'dark' : 'light'));
    const tokens = tokensFromColors(scheme.colors, inferredTone, scheme.roles);
    if (tokens) {
      return {
        id,
        tokens,
        tone: inferredTone,
      };
    }
  }
  const ink = getPreset('ink');
  return { id: 'ink', tokens: ink.tokens, tone: ink.tone };
}

function resolvedMode() {
  return resolveActiveTheme().tone;
}

function applyThemeStudio(root) {
  const active = resolveActiveTheme();
  const params = resolveParams(prefs.theme, active.id);
  const vars = themeVars(active.tokens, active.tone, params);
  Object.entries(vars).forEach(([k, v]) => root.style.setProperty(k, v));
  root.dataset.themeStudio = active.id;
}

function updateThemeToggleIcon(mode) {
  const btn = $('btn-theme-toggle');
  if (!btn) return;
  const use = btn.querySelector('use');
  if (use) use.setAttribute('href', mode === 'dark' ? '#i-sun' : '#i-moon');
  btn.classList.toggle('is-dark', mode === 'dark');
  btn.title = trOr('tb.themeToggle', '切换明暗主题');
}

function applyTheme() {
  const active = resolveActiveTheme();
  const mode = active.tone;
  const root = document.documentElement;
  const modeChanged = root.dataset.mode !== mode;
  const schemeChanged = root.dataset.scheme !== active.id;

  // 记忆最近一次浅色/深色主题，供标题栏一键明暗切换回切
  if (mode === 'dark' && prefs.lastDarkTheme !== active.id) {
    prefs.lastDarkTheme = active.id;
  } else if (mode !== 'dark' && prefs.lastLightTheme !== active.id) {
    prefs.lastLightTheme = active.id;
  }

  root.dataset.mode = mode;
  root.dataset.scheme = active.id;
  applyThemeStudio(root);
  updateThemeToggleIcon(mode);

  const hlLight = $('hljs-light');
  const hlDark = $('hljs-dark');
  if (hlLight) hlLight.disabled = mode === 'dark';
  if (hlDark) hlDark.disabled = mode !== 'dark';

  if (modeChanged || schemeChanged) {
    if (editor) editor.redecorate();
    if (preview && activeTab()) {
      if (prefs.viewMode === 'split') {
        if (typeof preview.refreshTheme === 'function') preview.refreshTheme();
        else if (typeof preview.refreshMermaidTheme === 'function') preview.refreshMermaidTheme(mode === 'dark');
      } else {
        state.previewStale = true;
      }
    }
  }
}

function toggleLightDarkTheme() {
  const curTone = resolvedMode();
  const desiredTone = curTone === 'dark' ? 'light' : 'dark';
  let candidate = desiredTone === 'dark' ? (prefs.lastDarkTheme || 'ink') : (prefs.lastLightTheme || 'paper');
  const preset = getPreset(candidate);
  const scheme = !preset ? getScheme(candidate) : null;
  const candTone = preset
    ? preset.tone
    : scheme && scheme.colors && scheme.colors.length
      ? (scheme.tone || (luminance(scheme.colors[0].hex) < 128 ? 'dark' : 'light'))
      : null;
  if (candTone !== desiredTone) {
    candidate = desiredTone === 'dark' ? 'ink' : 'paper';
  }
  prefs.theme.active = candidate;
  savePrefs();
  applyTheme();
}

function applyFonts() {
  const root = document.documentElement.style;
  root.setProperty('--editor-font', prefs.editorFont ? `"${prefs.editorFont}", var(--font-ui)` : 'var(--font-ui)');
  root.setProperty('--editor-size', `${prefs.editorSize}px`);
  root.setProperty('--preview-font', prefs.previewFont ? `"${prefs.previewFont}", var(--font-ui)` : 'var(--font-ui)');
  root.setProperty('--preview-size', `${prefs.previewSize}px`);
  root.setProperty('--code-font', prefs.codeFont ? `"${prefs.codeFont}", var(--font-mono)` : 'var(--font-mono)');
  root.setProperty('--code-size', `${prefs.codeSize}px`);
  if (editor) editor.refresh();
}

function syncModeButtons() {
  const mode = prefs.viewMode;
  const pairs = [
    ['editor', [$('mode-editor'), $('btn-mode-editor')]],
    ['split', [$('mode-split'), $('btn-mode-split')]],
    ['preview', [$('mode-preview'), $('btn-mode-preview')]],
  ];
  for (const [m, els] of pairs) {
    for (const btn of els) {
      if (!btn) continue;
      btn.classList.toggle('active', mode === m);
      btn.setAttribute('aria-pressed', String(mode === m));
    }
  }
}

function applyLayout() {
  const ws = $('workspace');
  if (ws) {
    ws.classList.remove('mode-editor', 'mode-source', 'mode-split', 'mode-preview', 'dir-h', 'dir-v', 'split-v');
    ws.classList.add('mode-' + prefs.viewMode, 'dir-' + (prefs.splitDir === 'v' ? 'v' : 'h'));
    if (prefs.viewMode === 'editor') ws.classList.add('mode-source');
    if (prefs.splitDir === 'v') ws.classList.add('split-v');
    const safeRatio = Number.isFinite(Number(prefs.splitRatio))
      ? Math.max(18, Math.min(86, Number(prefs.splitRatio)))
      : 50;
    ws.style.setProperty('--split', `${safeRatio}%`);
  }

  $('sidebar')?.classList.toggle('hidden', !prefs.sidebarVisible);
  $('splitter-side')?.classList.toggle('hidden', !prefs.sidebarVisible);
  document.documentElement.style.setProperty('--sidebar-w', `${prefs.sidebarWidth}px`);
  document.documentElement.style.setProperty('--chat-w', `${prefs.chatWidth || 380}px`);
  $('chat-panel')?.classList.toggle('hidden', !prefs.chatVisible);
  $('splitter-chat')?.classList.toggle('hidden', !prefs.chatVisible);

  $('btn-sidebar')?.classList.toggle('active', !!prefs.sidebarVisible);
  $('sb-sidebar')?.classList.toggle('on', !!prefs.sidebarVisible);
  $('btn-chat')?.classList.toggle('active', !!prefs.chatVisible);
  $('sb-chat')?.classList.toggle('on', !!prefs.chatVisible);
  $('btn-zen')?.classList.toggle('active', !!state.zenMode);

  syncModeButtons();

  const splitBtn = $('sb-split-dir');
  if (splitBtn) {
    splitBtn.textContent = prefs.splitDir === 'v' ? tr('set.vertical') : tr('set.horizontal');
    splitBtn.classList.toggle('on', prefs.viewMode === 'split');
  }
  const tbSplitDir = $('btn-split-dir');
  if (tbSplitDir) {
    tbSplitDir.classList.toggle('active', prefs.viewMode === 'split' && prefs.splitDir === 'v');
    tbSplitDir.title = prefs.splitDir === 'v' ? tr('set.vertical') : tr('set.horizontal');
  }
  $('sb-wrap')?.classList.toggle('on', !!prefs.lineWrap);

  const autoSaveBtn = $('sb-autosave');
  if (autoSaveBtn) {
    autoSaveBtn.classList.toggle('on', !!prefs.autoSave);
    autoSaveBtn.textContent = trOr(
      prefs.autoSave ? 'status.autoSaveOn' : 'status.autoSaveOff',
      prefs.autoSave ? '自动保存：开' : '自动保存：关'
    );
  }

  if (editor) {
    editor.setWrap(prefs.lineWrap);
    editor.setLineNumbers(prefs.lineNumbers);
    editor.setWysiwyg(prefs.viewMode === 'preview');
    editor.setTypewriterMode(!!prefs.typewriterMode);
    editor.setSoftBreaks(!!prefs.softBreaks);
  }
  if (prefs.viewMode === 'split') {
    const tab = activeTab();
    if (tab && (state.previewStale || state.previewTabId !== tab.id)) {
      scheduleRender(true);
    } else {
      scheduleRender(false);
    }
  } else {
    if (preview) preview.highlightCursorLine(0);
    const tab = activeTab();
    if (tab) {
      buildOutline(extractOutlineFromDoc(tab.doc));
      highlightOutline(state.cursorLine);
    }
  }

  updateBreadcrumb();
  setTimeout(() => editor && editor.refresh(), 30);
}

function toggleTypewriterMode(force) {
  const next = typeof force === 'boolean' ? force : !prefs.typewriterMode;
  prefs.typewriterMode = next;
  savePrefs();
  if (editor) editor.setTypewriterMode(next);
}

function toggleZenMode(force) {
  const next = typeof force === 'boolean' ? force : !state.zenMode;
  if (next === state.zenMode) return;
  state.zenMode = next;
  document.documentElement.classList.toggle('zen-mode', next);
  document.body.classList.toggle('zen-mode', next);
  const exitBtn = $('zen-exit-btn');
  if (exitBtn) exitBtn.classList.toggle('hidden', !next);

  if (next) {
    state.preZenLayout = {
      sidebarVisible: prefs.sidebarVisible,
      chatVisible: prefs.chatVisible,
    };
    hideStatsPopover();
  } else if (state.preZenLayout) {
    prefs.sidebarVisible = state.preZenLayout.sidebarVisible;
    prefs.chatVisible = state.preZenLayout.chatVisible;
    state.preZenLayout = null;
  }
  applyLayout();
  editor && editor.focus();
}

/* ================================================================= 上下文菜单 */
function askAgentAboutSelection(explicitText = null) {
  if (!chat) return;
  const sel =
    explicitText != null
      ? String(explicitText)
      : (editor && editor.cm ? editor.cm.getSelection() : '') || String(window.getSelection() || '').trim();
  if (typeof chat.askWithSelection === 'function') {
    chat.askWithSelection({ text: sel, prompt: '', autoSend: false });
  } else {
    chat.open();
    if (sel) chat.fillPrompt(`请针对以下内容帮我解答或改进：\n\n${sel}\n`);
  }
}

function editorContextMenu({ x, y, hasSelection, editor: cm, actions }) {
  const cut = async () => {
    const text = cm.getSelection();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); cm.replaceSelection(''); } catch (_) { cm.execCommand('cut'); }
  };
  const copy = async () => {
    const text = cm.getSelection();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); } catch (_) { cm.execCommand('copy'); }
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) cm.replaceSelection(text);
    } catch (_) {
      ui.toast(tr('edit.pasteFail'), { error: true });
    }
  };
  const items = [
    ...(hasSelection
      ? [
          {
            label: trOr('edit.askAgent', '发给 Agent 对话'),
            hint: fmtShortcut('⇧⌘L', 'Ctrl+Shift+L'),
            onClick: () => askAgentAboutSelection(),
          },
          {
            label: trOr('edit.agentEdit', 'Agent 模板编辑'),
            hint: fmtShortcut('⌘J', 'Ctrl+J'),
            onClick: () => chat && chat.openEditor('polish', { source: 'selection' }),
          },
          { sep: true },
        ]
      : []),
    { label: tr('edit.undo'), hint: fmtShortcut('⌘Z', 'Ctrl+Z'), onClick: () => cm.execCommand('undo') },
    { label: tr('edit.redo'), hint: fmtShortcut('⇧⌘Z', 'Ctrl+Y'), onClick: () => cm.execCommand('redo') },
    { sep: true },
    { label: tr('edit.cut'), hint: fmtShortcut('⌘X', 'Ctrl+X'), disabled: !hasSelection, onClick: cut },
    { label: tr('edit.copy'), hint: fmtShortcut('⌘C', 'Ctrl+C'), disabled: !hasSelection, onClick: copy },
    { label: tr('edit.paste'), hint: fmtShortcut('⌘V', 'Ctrl+V'), onClick: paste },
    { label: tr('edit.selectAll'), hint: fmtShortcut('⌘A', 'Ctrl+A'), onClick: () => cm.execCommand('selectAll') },
    { sep: true },
    { label: tr('edit.bold'), hint: fmtShortcut('⌘B', 'Ctrl+B'), onClick: () => actions.bold() },
    { label: tr('edit.italic'), hint: fmtShortcut('⌘I', 'Ctrl+I'), onClick: () => actions.italic() },
    { label: tr('edit.inlineCode'), hint: fmtShortcut('⌘E', 'Ctrl+E'), onClick: () => actions.code() },
    ...(actions.strike ? [{ label: trOr('edit.strike', '删除线'), hint: fmtShortcut('⇧⌘X', 'Ctrl+Shift+X'), onClick: () => actions.strike() }] : []),
    { label: tr('edit.insertLink'), hint: fmtShortcut('⌘K', 'Ctrl+K'), onClick: () => actions.link() },
    ...(actions.codeBlock ? [{ label: trOr('edit.codeBlock', '代码块'), onClick: () => actions.codeBlock() }] : []),
    { sep: true },
    { label: tr('edit.h1'), onClick: () => actions.h1() },
    { label: tr('edit.h2'), onClick: () => actions.h2() },
    { label: tr('edit.ul'), onClick: () => actions.ul() },
    { label: tr('edit.task'), onClick: () => actions.task() },
    { label: tr('edit.quote'), onClick: () => actions.quote() },
    { sep: true },
    { label: trOr('cmd.insertTable', '插入表格'), onClick: () => actions.insertTable && actions.insertTable() },
    {
      label: trOr('cmd.formatTable', '格式化当前表格'),
      onClick: () => {
        if (!actions.formatTable || !actions.formatTable()) {
          ui.toast(trOr('table.noTable', '光标不在 Markdown 表格内'));
        } else {
          ui.toast(trOr('table.formatted', '表格已对齐格式化'));
        }
      },
    },
  ];
  ui.showContextMenu(x, y, items);
}

function setViewMode(mode) {
  if (!['editor', 'split', 'preview'].includes(mode)) return;
  prefs.viewMode = mode;
  savePrefs();
  applyLayout();
}

function switchSplitDir() {
  if (prefs.viewMode !== 'split') prefs.viewMode = 'split';
  prefs.splitDir = prefs.splitDir === 'v' ? 'h' : 'v';
  savePrefs();
  applyLayout();
}

function toggleSidebar() {
  prefs.sidebarVisible = !prefs.sidebarVisible;
  savePrefs();
  applyLayout();
}

/* ================================================================= 标签 */
function createTab({ path = null, name, doc = '', savedDoc, dirty = false, isWelcome = false }) {
  const tab = {
    id: uid(),
    path,
    name: name || (path ? basename(path) : tr('untitledDoc', { n: state.untitledSeq++ })),
    doc,
    savedDoc: savedDoc !== undefined ? savedDoc : doc,
    dirty: !!dirty,
    isWelcome: !!isWelcome,
    cursor: null,
    mtime: 0,
    warnedExternalMtime: 0,
  };
  state.tabs.push(tab);
  return tab;
}

function renderTabs() {
  tabs.render(state.tabs, state.activeId);
  updateEmpty();
}

function findHeadingLineForAnchor(anchor) {
  if (!anchor) return 0;
  let decoded = anchor;
  try { decoded = decodeURIComponent(anchor); } catch (_) {}
  const target = decoded.replace(/^#/, '').trim().toLowerCase();
  if (!target) return 0;
  for (const h of state.outline) {
    if (h.id && h.id.toLowerCase() === target) return h.line;
    if (slugifyHeadingText(h.text) === target) return h.line;
  }
  return 0;
}

async function activateTab(id, { line = 0, col = 0, matchLen = 0, anchor = '' } = {}) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  const prev = activeTab();
  if (prev && prev.id !== id) prev.cursor = editor.cm.getCursor();
  state.activeId = id;
  state.activeHeading = null;
  if (selectionToolbar) selectionToolbar.hide();

  // P0 修复：通过每标签独立 EditorState 池切换，隔离撤销栈且不触发虚假 onChange / 自动保存
  editor.switchTab(tab.id, tab.doc, tab.cursor);
  editor.setModeForPath(tab.path || 'untitled.md');
  editor.redecorate();
  if (findByCtl && typeof findByCtl.onTabSwitch === 'function') {
    findByCtl.onTabSwitch();
  } else {
    editor.find.clear();
  }

  renderTabs();
  updateStatusbar();
  updateBreadcrumb();
  if (chat) chat.refreshContext();
  tree.setActive(tab.path);

  if (line > 0) {
    lockSyncFrom('editor', 160);
    if (col > 0 && matchLen > 0 && typeof editor.selectMatchAt === 'function') {
      editor.selectMatchAt(line, col, matchLen);
    } else {
      editor.scrollToLine(line);
    }
  }

  await scheduleRender(true, { jumpLine: line, jumpAnchor: anchor });
  saveSessionNow();
  if (prefs.viewMode !== 'preview' || line > 0) editor.focus();
}

async function openPath(path, { line = 0, col = 0, matchLen = 0, anchor = '', viewMode = '' } = {}) {
  if (!path) return;
  let targetPath = String(path);
  let targetAnchor = anchor || '';
  if (!targetAnchor && /\.(md|markdown|mdown|mkd)#.+$/i.test(targetPath)) {
    const hashIdx = targetPath.indexOf('#');
    targetAnchor = targetPath.slice(hashIdx + 1);
    targetPath = targetPath.slice(0, hashIdx);
  }
  try {
    if (await ipc.isDirectory(targetPath)) {
      await setWorkspace(targetPath);
      return;
    }
    if (viewMode === 'split' && prefs.viewMode !== 'split') {
      setViewMode('split');
    } else if (viewMode === 'editor' && prefs.viewMode === 'preview') {
      setViewMode('editor');
    }
    const existing = state.tabs.find((t) => samePath(t.path, targetPath));
    if (existing) {
      await activateTab(existing.id, { line, col, matchLen, anchor: targetAnchor });
      if (viewMode === 'editor') editor.focus();
      return;
    }
    const content = await ipc.readFile(targetPath);
    const meta = await ipc.fileMeta(targetPath);
    const tab = createTab({ path: targetPath, name: basename(targetPath), doc: content });
    tab.mtime = meta ? meta.mtime : 0;
    await activateTab(tab.id, { line, col, matchLen, anchor: targetAnchor });
    if (viewMode === 'editor') editor.focus();
    pushRecent(targetPath);
  } catch (e) {
    ui.toast(ipc.describeError(e), { error: true });
  }
}

function newFile() {
  const tab = createTab({ doc: '' });
  activateTab(tab.id);
  renderTabs();
}

async function saveTab(tab = activeTab(), { as = false } = {}) {
  if (!tab) return false;
  let path = tab.path;
  const prevPath = tab.path;
  const prevDocKey = versionDocKey(tab);
  try {
    if (!path || as) {
      const suggested = path || `${tab.name}`;
      path = await ipc.pickSavePath(suggested, [{ name: 'Markdown', extensions: ['md', 'markdown'] }]);
      if (!path) return false;
    }
    // P0 修复：写入前快照 doc，避免写入异步期间继续输入被错误清为 clean
    const snapshot = tab.doc;
    await ipc.writeFile(path, snapshot);

    // 若 Save As 目标路径已被另一个打开标签占用，合并关闭旧重复标签避免双标签互写覆盖
    const dupIdx = state.tabs.findIndex((t) => t.id !== tab.id && samePath(t.path, path));
    if (dupIdx >= 0) {
      const dup = state.tabs[dupIdx];
      cancelAutoSave(dup.id);
      editor.closeTab(dup.id);
      state.tabs.splice(dupIdx, 1);
    }

    tab.path = path;
    tab.name = basename(path);
    tab.isWelcome = false;
    tab.savedDoc = snapshot;
    tab.dirty = tab.doc !== snapshot;
    const meta = await ipc.fileMeta(path).catch(() => null);
    tab.mtime = meta ? meta.mtime : 0;
    tab.warnedExternalMtime = 0;

    if (prevPath !== path && prevDocKey && typeof ipc.historyRename === 'function') {
      ipc.historyRename(prevDocKey, versionDocKey(tab)).catch(() => {});
    }
    if (tab.id === state.activeId) {
      editor.setModeForPath(path);
      editor.redecorate();
    }
    if (knowledgeService) knowledgeService.syncAffectedPath(path);
    pushRecent(path);
    renderTabs();
    updateStatusbar();
    updateBreadcrumb();
    tree.setActive(path);
    if (state.workspace && inPath(path, state.workspace)) tree.refresh();
    if (quickopen) quickopen.invalidate();
    saveSessionNow();

    if (!tab.dirty) {
      cancelAutoSave(tab.id);
    } else if (prefs.autoSave) {
      scheduleAutoSave(tab);
    }
    ui.toast(tr('saved'));
    return true;
  } catch (e) {
    ui.toast(ipc.describeError(e), { error: true });
    return false;
  }
}

/* ================================================================= 自动保存（每标签独立定时器） */
const autoSaveTimers = new Map(); // tabId -> { timer, seq }

function cancelAutoSave(tabId) {
  const entry = autoSaveTimers.get(tabId);
  if (entry) {
    clearTimeout(entry.timer);
    autoSaveTimers.delete(tabId);
  }
}

function cancelAllAutoSaves() {
  for (const entry of autoSaveTimers.values()) clearTimeout(entry.timer);
  autoSaveTimers.clear();
}

async function autoSaveTab(tab, expectedDoc) {
  if (!tab || !state.tabs.includes(tab) || !tab.path || !tab.dirty || tab.doc !== expectedDoc) return;
  try {
    const meta = await ipc.fileMeta(tab.path).catch(() => null);
    if (meta && tab.mtime && meta.mtime !== tab.mtime) return;
  } catch (_) {}
  try {
    const snapshot = tab.doc;
    await ipc.writeFile(tab.path, snapshot);
    // P0 修复：无论写入期间是否又有新键入，先同步 mtime 与 savedDoc，避免 350ms 后误报外部修改
    const m = await ipc.fileMeta(tab.path).catch(() => null);
    tab.mtime = m ? m.mtime : tab.mtime;
    tab.warnedExternalMtime = 0;
    tab.savedDoc = snapshot;
    tab.dirty = tab.doc !== snapshot;
    if (knowledgeService) knowledgeService.syncAffectedPath(tab.path);
    renderTabs();
    updateStatusbar();
    if (tab.dirty) {
      if (prefs.autoSave) scheduleAutoSave(tab);
    } else if (tab.id === state.activeId) {
      showSavedHint();
    }
  } catch (e) {
    console.warn('自动保存失败:', e);
  }
}

function scheduleAutoSave(tab = activeTab()) {
  if (!prefs.autoSave || !tab || !tab.path || !tab.dirty) return;
  const prev = autoSaveTimers.get(tab.id);
  if (prev) clearTimeout(prev.timer);
  const nextSeq = (prev ? prev.seq : 0) + 1;
  const expectedDoc = tab.doc;
  const timer = setTimeout(() => {
    const cur = autoSaveTimers.get(tab.id);
    if (cur && cur.seq === nextSeq) {
      autoSaveTimers.delete(tab.id);
      autoSaveTab(tab, expectedDoc);
    }
  }, 1500);
  autoSaveTimers.set(tab.id, { timer, seq: nextSeq });
}

let savedHintTimer = null;
function showSavedHint() {
  const el = $('sb-dirty') || $('sb-saved');
  if (!el) return;
  el.textContent = tr('status.autoSaved');
  el.classList.remove('hidden');
  el.classList.remove('dirty');
  clearTimeout(savedHintTimer);
  savedHintTimer = setTimeout(() => {
    el.textContent = tr('status.dirty');
    el.classList.add('dirty');
    updateStatusbar();
  }, 1600);
}

/* ================================================================= 未保存保护与退出守卫 */
async function confirmUnsavedTabs(targetTabs) {
  const dirtyTabs = (targetTabs || []).filter((t) => t && t.dirty);
  if (!dirtyTabs.length) return 'proceed';

  const single = dirtyTabs.length === 1;
  const message = single
    ? trOr('close.unsavedSingle', `“${dirtyTabs[0].name}”有未保存的更改，关闭前是否保存？`, { name: dirtyTabs[0].name })
    : trOr('close.unsavedMulti', `有 ${dirtyTabs.length} 个文档包含未保存的更改，关闭前是否保存？`, { n: dirtyTabs.length });

  let choice = null;
  if (typeof ui.choiceDialog === 'function') {
    choice = await ui.choiceDialog({
      title: trOr('close.unsavedTitle', '未保存的更改'),
      message,
      buttons: [
        { id: 'cancel', label: trOr('close.cancel', '取消'), variant: 'ghost' },
        { id: 'discard', label: trOr('close.discard', '不保存'), variant: 'danger' },
        {
          id: 'save',
          label: single ? trOr('close.save', '保存') : trOr('close.saveAll', '全部保存'),
          variant: 'primary',
        },
      ],
    });
  } else {
    const ok = await ipc.confirmDialog(message, { title: tr('main.closeTabTitle'), kind: 'warning' });
    choice = ok ? 'discard' : 'cancel';
  }

  if (choice !== 'save' && choice !== 'discard') return 'cancel';
  if (choice === 'discard') return 'proceed';

  for (const t of dirtyTabs) {
    const ok = await saveTab(t);
    if (!ok) return 'cancel';
  }
  return 'proceed';
}

async function removeTabsBatch(idsToRemove, keepId = null) {
  const removeSet = new Set(idsToRemove);
  if (!removeSet.size) return;

  const activeIdxBefore = state.tabs.findIndex((t) => t.id === state.activeId);
  const activeWasRemoved = removeSet.has(state.activeId);

  for (const tab of state.tabs) {
    if (!removeSet.has(tab.id)) continue;
    cancelAutoSave(tab.id);
    editor.closeTab(tab.id);
    pushClosedTab({ path: tab.path, name: tab.name });
    if (!tab.path && tab.doc) {
      state.closedUntitledDocs.set(tab.name, tab.doc);
    }
  }

  state.tabs = state.tabs.filter((t) => !removeSet.has(t.id));

  if (keepId && state.tabs.some((t) => t.id === keepId)) {
    if (state.activeId !== keepId) {
      state.activeId = null;
      await activateTab(keepId);
    } else {
      renderTabs();
    }
  } else if (activeWasRemoved) {
    const next = state.tabs[Math.min(Math.max(0, activeIdxBefore), state.tabs.length - 1)];
    if (next) {
      state.activeId = null;
      await activateTab(next.id);
    } else {
      state.activeId = null;
      state.outline = [];
      state.activeHeading = null;
      state.previewStale = false;
      state.previewTabId = null;
      if (selectionToolbar) selectionToolbar.hide();
      editor.clearActive();
      if (findByCtl && typeof findByCtl.onTabSwitch === 'function') findByCtl.onTabSwitch();
      $('preview').innerHTML = '';
      buildOutline([]);
      renderTabs();
      updateStatusbar();
      updateBreadcrumb();
    }
  } else {
    renderTabs();
  }
  saveSessionNow();
}

async function closeTab(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return false;
  const decision = await confirmUnsavedTabs([tab]);
  if (decision !== 'proceed') return false;
  await removeTabsBatch([id]);
  return true;
}

async function closeMultipleTabs(targets, keepId = null) {
  const toClose = (targets || []).filter((t) => !(keepId && t.id === keepId));
  if (!toClose.length) return false;
  const decision = await confirmUnsavedTabs(toClose);
  if (decision !== 'proceed') return false;
  await removeTabsBatch(toClose.map((t) => t.id), keepId);
  return true;
}

async function requestAppExit({ quit = false } = {}) {
  if (state.closeInProgress) return false;
  state.closeInProgress = true;
  try {
    const decision = await confirmUnsavedTabs(state.tabs);
    if (decision !== 'proceed') {
      state.allowWindowClose = false;
      return false;
    }
    flushSessionNow();
    state.allowWindowClose = true;
    if (quit) {
      await ipc.quitApp().catch(() => {});
    } else {
      try {
        await ipc.windowAction('destroy');
      } catch (_) {
        try {
          await ipc.getCurrentWindow().destroy();
        } catch (__) {
          await ipc.quitApp().catch(() => {});
        }
      }
    }
    return true;
  } finally {
    state.closeInProgress = false;
  }
}

async function reopenClosedTab() {
  const entry = popClosedTab();
  if (!entry) return;
  if (entry.path) {
    await openPath(entry.path);
    return;
  }
  const doc = state.closedUntitledDocs.get(entry.name) || '';
  state.closedUntitledDocs.delete(entry.name);
  // 非空未命名恢复后保持 dirty: true，避免 ⌘W 静默丢弃
  const tab = createTab({ name: entry.name, doc, savedDoc: '', dirty: Boolean(doc) });
  await activateTab(tab.id);
  renderTabs();
}

function switchTabByOffset(delta) {
  if (state.tabs.length < 2) return;
  const idx = state.tabs.findIndex((t) => t.id === state.activeId);
  const next = (idx + delta + state.tabs.length) % state.tabs.length;
  activateTab(state.tabs[next].id);
}

function switchTabByIndex(oneBased) {
  const idx = oneBased - 1;
  if (idx >= 0 && idx < state.tabs.length) {
    activateTab(state.tabs[idx].id);
  }
}

function reorderTabs(fromId, toId, insertAfter = false) {
  const from = state.tabs.findIndex((t) => t.id === fromId);
  let to = state.tabs.findIndex((t) => t.id === toId);
  if (from < 0 || to < 0 || from === to) return;
  const [moved] = state.tabs.splice(from, 1);
  to = state.tabs.findIndex((t) => t.id === toId);
  if (to < 0) {
    state.tabs.push(moved);
  } else {
    state.tabs.splice(insertAfter ? to + 1 : to, 0, moved);
  }
  renderTabs();
  saveSessionNow();
}

/* ================================================================= 渲染与同步 */
function scheduleRender(immediate = false, { jumpLine = 0, jumpAnchor = '' } = {}) {
  clearTimeout(state.renderTimer);
  const run = async () => {
    const tab = activeTab();
    if (!tab) {
      $('preview').innerHTML = '';
      state.previewStale = false;
      state.previewTabId = null;
      buildOutline([]);
      return;
    }
    const snapshot = tab.id;
    // 非分屏模式下跳过隐藏 #preview 的重型 DOM / KaTeX / hljs / Mermaid 渲染，直接无 DOM 提取大纲
    if (prefs.viewMode !== 'split') {
      state.previewStale = true;
      buildOutline(extractOutlineFromDoc(tab.doc));
      highlightOutline(state.cursorLine);
      if (jumpAnchor) {
        const anchorLine = findHeadingLineForAnchor(jumpAnchor);
        if (anchorLine > 0) editor.scrollToLine(anchorLine);
      }
      return;
    }
    const outline = await preview.render(tab.doc, { docPath: tab.path });
    if (state.activeId !== snapshot) return;
    state.previewStale = false;
    state.previewTabId = tab.id;
    buildOutline(outline || []);
    if (preview && editor && prefs.viewMode === 'split') {
      preview.highlightCursorLine(editor.cursorLine());
    }
    highlightOutline(state.cursorLine);
    if (jumpLine > 0) {
      lockSyncFrom('editor', 160);
      preview.scrollToLine(jumpLine);
    } else if (jumpAnchor) {
      lockSyncFrom('preview', 160);
      if (typeof preview.scrollToAnchor === 'function') {
        preview.scrollToAnchor(jumpAnchor);
      }
      const anchorLine = findHeadingLineForAnchor(jumpAnchor);
      if (anchorLine > 0) editor.scrollToLine(anchorLine);
    }
  };
  if (immediate) return run();
  state.renderTimer = setTimeout(run, 170);
  return undefined;
}

function buildOutline(items) {
  state.outline = Array.isArray(items) ? items : [];
  const host = $('outline');
  if (!host) return;
  host.innerHTML = '';
  if (!state.outline.length) {
    host.innerHTML = tr('main.outlineEmpty');
    state.activeHeading = null;
    updateBreadcrumb();
    return;
  }
  for (const item of state.outline) {
    const a = document.createElement('div');
    a.className = 'outline-item';
    a.dataset.level = String(item.level);
    a.dataset.line = String(item.line);
    a.textContent = item.text || tr('main.emptyHeading');
    a.title = item.text;
    a.addEventListener('click', () => {
      lockSyncFrom('editor', 160);
      editor.scrollToLine(item.line);
      if (prefs.viewMode === 'split') preview.scrollToLine(item.line);
      host.querySelectorAll('.outline-item.active').forEach((n) => n.classList.remove('active'));
      a.classList.add('active');
      state.activeHeading = item;
      updateBreadcrumb();
      editor.focus();
    });
    host.appendChild(a);
  }
}

function lockSyncFrom(source, ms = 110) {
  state.syncSource = source;
  state.syncUnlockAt = Date.now() + ms;
}

// 方向性 1-based 滚动同步：仅屏蔽对端反跳，绝不阻塞同面板连续滚轮；全模式下保持大纲与面包屑同步
function onEditorScroll() {
  if (state.syncSource === 'preview' && Date.now() < state.syncUnlockAt) return;
  const info = editor.getScrollInfo();
  const line = editor.lineAtHeight(info.top);
  highlightOutline(line);
  if (prefs.viewMode !== 'split') return;
  lockSyncFrom('editor', 110);
  const lineTop = editor.heightAtLine(line);
  const lineBottom = editor.heightAtLine(line + 1);
  const frac = lineBottom > lineTop ? (info.top - lineTop) / (lineBottom - lineTop) : 0;
  preview.syncFromLine(line, Math.max(0, Math.min(1, frac)));
}

function onPreviewScroll() {
  if (state.syncSource === 'editor' && Date.now() < state.syncUnlockAt) return;
  if (prefs.viewMode !== 'split') return;
  if (findByCtl && findByCtl.isOpen()) return;
  lockSyncFrom('preview', 110);
  const info = preview.topLineInfo();
  const line = info.line;
  const nextLine = info.nextLine && info.nextLine > line ? info.nextLine : line + 1;
  const top = editor.heightAtLine(line);
  const bottom = editor.heightAtLine(nextLine);
  editor.cm.scrollTo(null, top + (bottom - top) * info.fraction);
  highlightOutline(line);
}

function highlightOutline(line) {
  const host = $('outline');
  let bestHeading = null;
  for (const h of state.outline) {
    if (h.line <= line) bestHeading = h;
    else break;
  }
  const headingChanged =
    (bestHeading && bestHeading.line) !== (state.activeHeading && state.activeHeading.line);
  state.activeHeading = bestHeading;
  if (headingChanged) updateBreadcrumb();

  if (!host) return;
  const items = host.querySelectorAll('.outline-item');
  let best = null;
  for (const item of items) {
    if (Number(item.dataset.line) <= line) best = item;
    else break;
  }
  items.forEach((i) => i.classList.remove('active'));
  if (best) {
    best.classList.add('active');
    if (prefs.sidebarVisible && prefs.sidebarPane === 'outline') {
      best.scrollIntoView({ block: 'nearest' });
    }
  }
}

/* ================================================================= 面包屑栏 */
function updateBreadcrumb() {
  const bar = $('doc-breadcrumb');
  if (!bar) return;
  const tab = activeTab();
  if (!tab || prefs.showBreadcrumb === false) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = '';

  const segs = [];
  if (tab.path) {
    const normPath = tab.path.replace(/\\/g, '/');
    const ws = state.workspace ? state.workspace.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    if (ws && inPath(tab.path, state.workspace) && !samePath(tab.path, state.workspace)) {
      const rel = normPath.slice(ws.length + 1).split('/').filter(Boolean);
      for (const s of rel) segs.push(s);
    } else {
      const parent = shortenParent(tab.path);
      if (parent) segs.push(parent);
      segs.push(tab.name);
    }
  } else {
    segs.push(tab.name || tr('untitled'));
  }

  segs.forEach((seg, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'bc-sep';
      sep.textContent = '›';
      bar.appendChild(sep);
    }
    const isFile = idx === segs.length - 1;
    const node = document.createElement(isFile ? 'button' : 'span');
    if (isFile) node.type = 'button';
    node.className = 'bc-seg' + (isFile ? ' is-file' : '');
    node.textContent = seg;
    if (isFile) {
      node.title = tab.path || tab.name;
      node.addEventListener('click', () => {
        if (!tab.path) return;
        navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))).catch(() => {});
      });
      node.addEventListener('contextmenu', (e) => {
        if (!tab.path) return;
        e.preventDefault();
        ui.showContextMenu(e.clientX, e.clientY, [
          { label: tr('tab.copyPath'), onClick: () => navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))) },
          ...(state.workspace && inPath(tab.path, state.workspace)
            ? [{ label: trOr('tab.revealSidebar', '在侧栏定位'), onClick: () => { selectPane('files'); tree.revealPath(tab.path); } }]
            : []),
          { label: tr('tab.reveal'), onClick: () => ipc.revealInFolder(tab.path, false).catch(() => {}) },
        ]);
      });
    }
    bar.appendChild(node);
  });

  if (state.activeHeading && state.activeHeading.text) {
    const sep = document.createElement('span');
    sep.className = 'bc-sep';
    sep.textContent = '›';
    bar.appendChild(sep);

    const hBtn = document.createElement('button');
    hBtn.type = 'button';
    hBtn.className = 'bc-seg bc-heading';
    hBtn.textContent = state.activeHeading.text;
    hBtn.title = trOr('cmd.modeHeadings', '@ 大纲');
    hBtn.addEventListener('click', () => quickopen && quickopen.open('@'));
    bar.appendChild(hBtn);
  }
}

/* ================================================================= 状态栏与统计浮窗 */
function computeDocStats(doc) {
  const text = String(doc || '');
  const charsNoSpace = text.replace(/\s/g, '').length;
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) || []).length;
  const latinWords = (text.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []).length;
  const words = cjk + latinWords;
  const lines = text ? text.split('\n').length : 1;
  const paragraphs = text.trim() ? text.trim().split(/\n\s*\n/).filter((p) => p.trim()).length : 0;
  const readMinutes = charsNoSpace === 0 ? 0 : Math.max(1, Math.ceil(cjk / 350 + latinWords / 220));
  return { charsNoSpace, words, lines, paragraphs, readMinutes };
}

function hideStatsPopover() {
  const pop = $('stats-popover');
  if (pop) pop.classList.add('hidden');
}

function renderStatsPopover() {
  const pop = $('stats-popover');
  if (!pop) return;
  const tab = activeTab();
  const s = computeDocStats(tab ? tab.doc : '');
  const sel = editor && editor.cm ? editor.cm.getSelection() : '';
  const rows = [
    [trOr('stats.chars', '字符（不含空白）'), s.charsNoSpace.toLocaleString()],
    [trOr('stats.words', '词数'), s.words.toLocaleString()],
    [trOr('stats.lines', '行数'), s.lines.toLocaleString()],
    [trOr('stats.paragraphs', '段落'), s.paragraphs.toLocaleString()],
    [trOr('stats.readTime', '预计阅读'), trOr('stats.minRead', `约 ${s.readMinutes} 分钟`, { n: s.readMinutes })],
  ];
  if (sel) {
    rows.push([trOr('sel.selection', '当前选区'), `${sel.length.toLocaleString()}`]);
  }
  pop.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'stats-title';
  head.textContent = trOr('stats.title', '文档统计');
  pop.appendChild(head);
  for (const [k, v] of rows) {
    const r = document.createElement('div');
    r.className = 'stats-row';
    const lk = document.createElement('span');
    lk.className = 'stats-k';
    lk.textContent = k;
    const lv = document.createElement('span');
    lv.className = 'stats-v';
    lv.textContent = v;
    r.append(lk, lv);
    pop.appendChild(r);
  }
}

function toggleStatsPopover() {
  const pop = $('stats-popover');
  const anchor = $('sb-words');
  if (!pop || !anchor) return;
  if (!pop.classList.contains('hidden')) {
    hideStatsPopover();
    return;
  }
  renderStatsPopover();
  pop.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth || 220;
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
  pop.style.bottom = `${Math.max(30, window.innerHeight - r.top + 6)}px`;
}

function updateStatusbar() {
  const tab = activeTab();
  const pathEl = $('sb-path');
  const wordsEl = $('sb-words');
  const cursorEl = $('sb-cursor');
  const dirtyEl = $('sb-dirty') || $('sb-saved');

  if (!tab) {
    if (pathEl) {
      pathEl.textContent = tr('untitled');
      pathEl.title = '';
    }
    if (wordsEl) wordsEl.textContent = tr('main.words', { n: 0 });
    if (cursorEl) cursorEl.textContent = tr('main.cursor', { l: 1, c: 1 });
    if (dirtyEl) dirtyEl.classList.add('hidden');
    return;
  }
  if (pathEl) {
    pathEl.textContent = tab.path || tab.name;
    pathEl.title = tab.path || tab.name;
  }
  if (dirtyEl) {
    dirtyEl.textContent = tr('status.dirty');
    dirtyEl.classList.add('dirty');
    dirtyEl.classList.toggle('hidden', !tab.dirty);
  }
  const s = computeDocStats(tab.doc);
  if (wordsEl) {
    const base = tr('main.words', { n: s.charsNoSpace.toLocaleString() });
    wordsEl.textContent = s.readMinutes > 0
      ? `${base} · ${trOr('stats.minRead', `约 ${s.readMinutes} 分钟`, { n: s.readMinutes })}`
      : base;
  }
  const pop = $('stats-popover');
  if (pop && !pop.classList.contains('hidden')) renderStatsPopover();
}

function updateCursor({ line, ch, selected }) {
  state.cursorLine = line;
  const cursorEl = $('sb-cursor');
  if (cursorEl) {
    cursorEl.textContent = selected
      ? tr('main.cursorSel', { l: line, c: ch, s: selected })
      : tr('main.cursor', { l: line, c: ch });
  }
  if (preview) {
    if (prefs.viewMode === 'split') preview.highlightCursorLine(line);
    else preview.highlightCursorLine(0);
  }
  highlightOutline(line);
  if (selectionToolbar && typeof selectionToolbar.update === 'function') {
    selectionToolbar.update();
  }
}

function updateEmpty() {
  const has = state.tabs.length > 0;
  $('empty-state')?.classList.toggle('hidden', has);
  const ws = $('workspace');
  if (ws) {
    ws.classList.toggle('no-doc', !has);
    ws.classList.toggle('empty', !has);
  }
  if (has) {
    setTimeout(() => editor && editor.refresh(), 20);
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
        chip.addEventListener('click', () => setWorkspace(dir));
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
    b.addEventListener('click', () => openPath(p));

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

/* ================================================================= 工作区 */
function openWorkspaceMenu(anchor) {
  const target = anchor || $('workspace-name');
  if (!target) return;
  const recentWs = typeof getRecentWorkspaces === 'function' ? getRecentWorkspaces() : [];
  const items = [];
  if (recentWs.length) {
    items.push({ title: trOr('ws.recentTitle', '最近的工作区') });
    for (const dir of recentWs) {
      const parent = shortenParent(dir);
      items.push({
        label: basename(dir) || dir,
        hint: parent || undefined,
        checked: samePath(dir, state.workspace),
        onClick: () => setWorkspace(dir),
      });
    }
    items.push({ sep: true });
  }
  items.push({
    label: trOr('ws.openOther', '打开其他文件夹…'),
    onClick: () => pickFolderAndOpen(),
  });
  ui.showMenu(target, items);
}

async function setWorkspace(dir) {
  state.workspace = dir;
  if (dir && typeof pushRecentWorkspace === 'function') {
    pushRecentWorkspace(dir);
  }
  const wsName = $('workspace-name');
  if (wsName) {
    wsName.classList.add('is-clickable');
    if (dir) {
      wsName.removeAttribute('data-i18n');
      wsName.textContent = basename(dir) || dir;
    } else {
      wsName.setAttribute('data-i18n', 'side.noFolder');
      wsName.textContent = tr('side.noFolder');
    }
    wsName.title = dir ? `${dir} — ${trOr('cmd.switchWorkspace', '切换工作区')}` : trOr('cmd.switchWorkspace', '切换工作区');
  }
  await tree.setRoot(dir);
  if (quickopen) quickopen.invalidate();
  try {
    await ipc.stopWatch();
    if (dir) await ipc.watchFolder(dir);
  } catch (e) {
    console.warn('监听目录失败', e);
  }
  saveSessionNow();
  updateBreadcrumb();
  updateEmpty();
  if (knowledgeService) knowledgeService.onWorkspaceChange();
}

/* ================================================================= 会话 */
function buildSessionPayload() {
  return {
    workspace: state.workspace,
    activeIndex: Math.max(0, state.tabs.findIndex((t) => t.id === state.activeId)),
    tabs: state.tabs.map((t) => ({
      path: t.path,
      name: t.name,
      dirty: t.dirty,
      // 保留空字符串 doc（如清空脏文件）与未命名草稿；干净有路径文件不重复存 doc 省空间
      doc: t.dirty || !t.path ? t.doc : undefined,
    })),
  };
}

function saveSessionNow() {
  saveSession(buildSessionPayload());
}

function flushSessionNow() {
  const payload = buildSessionPayload();
  if (typeof flushSession === 'function') {
    flushSession(payload);
  } else {
    saveSession(payload);
  }
}

async function restoreSession() {
  const saved = session.tabs || [];
  let maxUntitledNum = 0;
  for (const entry of saved) {
    if (entry.path) {
      try {
        const content = await ipc.readFile(entry.path);
        const meta = await ipc.fileMeta(entry.path);
        // P0 修复：使用 entry.doc !== undefined，保证清空后的脏文件 ("") 也能恢复而不丢失编辑
        const hasSavedBuffer = entry.doc !== undefined && (entry.dirty || entry.doc !== '');
        const doc = hasSavedBuffer ? entry.doc : content;
        const tab = createTab({
          path: entry.path,
          name: entry.name,
          doc,
          savedDoc: content,
          dirty: doc !== content,
        });
        tab.mtime = meta ? meta.mtime : 0;
      } catch (_) {}
    } else if (entry.doc !== undefined && entry.doc !== '') {
      const m = String(entry.name || '').match(/(\d+)\s*$/);
      if (m) maxUntitledNum = Math.max(maxUntitledNum, parseInt(m[1], 10));
      // P0 修复：非空未命名标签恢复后标记 dirty: true，避免 ⌘W 静默丢弃草稿
      createTab({ name: entry.name, doc: entry.doc, savedDoc: '', dirty: true });
    }
  }
  if (maxUntitledNum >= state.untitledSeq) {
    state.untitledSeq = maxUntitledNum + 1;
  }
  if (state.workspace) await setWorkspace(state.workspace);
  else {
    const wsName = $('workspace-name');
    if (wsName) wsName.classList.add('is-clickable');
    await tree.setRoot(null);
  }
  renderTabs();
  if (state.tabs.length) {
    const idx = Math.min(session.activeIndex || 0, state.tabs.length - 1);
    await activateTab(state.tabs[idx].id);
  } else {
    updateStatusbar();
    updateBreadcrumb();
  }
}

/* ================================================================= 图片 */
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
    editor.insertAtCursor(md);
    if (state.workspace && inPath(destPath, state.workspace)) tree.refresh();
    return true;
  } catch (e) {
    ui.toast(ipc.describeError(e), { error: true });
    return false;
  }
}

/* ================================================================= 查找替换 */
function setupFind() {
  const bar = $('findbar');
  const input = $('find-input');
  const replaceInput = $('replace-input');
  const count = $('find-count');
  const toggleRepBtn = $('find-toggle-replace');
  const replaceRow = $('find-replace-row');
  const caseEl = $('find-case');
  const regexEl = $('find-regex');
  const btnReplaceOne = $('replace-one') || $('find-replace');
  const btnReplaceAll = $('replace-all') || $('find-replace-all');
  let inputComposing = false;

  const isToggleActive = (el) => {
    if (!el) return false;
    if (el.tagName === 'INPUT' && el.type === 'checkbox') return el.checked;
    return el.classList.contains('active') || el.classList.contains('on');
  };

  const setReplaceVisible = (show) => {
    if (replaceRow) replaceRow.classList.toggle('hidden', !show);
    if (toggleRepBtn) {
      toggleRepBtn.classList.toggle('open', show);
      toggleRepBtn.setAttribute('aria-expanded', String(show));
    }
    bar.classList.toggle('with-replace', show);
  };

  const syncCountDisplay = () => {
    const q = input.value;
    if (editor.find.invalidRegex) {
      count.classList.add('is-error');
      count.textContent = '!';
      count.title = editor.find.regexError || 'Invalid regex';
      return;
    }
    count.classList.remove('is-error');
    count.title = '';
    const n = editor.find.hits.length;
    count.textContent = q ? (n ? `${Math.max(1, editor.find.index + 1)}/${n}` : tr('noResult')) : '';
  };

  const run = (scrollFirst = true, { preserveSelection = false } = {}) => {
    const q = input.value;
    const opts = {
      caseSensitive: isToggleActive(caseEl),
      useRegex: isToggleActive(regexEl),
      preserveSelection,
    };
    let n = 0;
    try {
      const searchFn = editor.find.setQuery || editor.find.search;
      n = searchFn.call(editor.find, q, opts);
      syncCountDisplay();
    } catch (e) {
      editor.find.clear();
      count.classList.add('is-error');
      count.textContent = '!';
      count.title = (e && e.message) || 'Invalid regex';
      return;
    }
    if (n && scrollFirst) editor.find.focusHit(Math.max(0, editor.find.index), { focusEditor: false });
  };

  const step = (dir) => {
    editor.find._ensureFresh?.();
    const n = editor.find.hits.length;
    if (!n) {
      syncCountDisplay();
      return;
    }
    editor.find.focusHit(editor.find.index + dir, { focusEditor: false });
    syncCountDisplay();
  };

  const open = (withReplace = false) => {
    if (!activeTab()) return;
    bar.classList.remove('hidden');
    if (withReplace || (replaceRow && !replaceRow.classList.contains('hidden'))) {
      setReplaceVisible(true);
    } else {
      setReplaceVisible(false);
    }
    const tab = activeTab();
    if (tab) {
      const sel = editor.cm.getSelection();
      if (sel && !sel.includes('\n')) input.value = sel;
    }
    // 保留当前选中命中位置，避免 ⌥⌘F 替换时跳回第 0 个命中
    run(false, { preserveSelection: true });
    const target = withReplace && replaceInput ? replaceInput : input;
    target.focus();
    target.select();
  };

  const close = () => {
    bar.classList.add('hidden');
    editor.find.clear();
    count.classList.remove('is-error');
    count.textContent = '';
    count.title = '';
    editor.focus();
  };

  const onTabSwitch = () => {
    if (!bar.classList.contains('hidden') && input.value && activeTab()) {
      run(false, { preserveSelection: true });
    } else {
      editor.find.clear();
      count.classList.remove('is-error');
      count.textContent = '';
      count.title = '';
    }
  };

  const doReplaceOne = () => {
    if (!input.value || !replaceInput) return;
    if (editor.find.replaceCurrent(replaceInput.value)) {
      // replaceCurrent 已推进到下一命中并重扫，直接刷新计数，绝不重置到 index 0
      syncCountDisplay();
    }
  };

  const doReplaceAll = () => {
    if (!input.value || !replaceInput) return;
    const n = editor.find.replaceAll(replaceInput.value);
    ui.toast(tr('main.replaced', { n }));
    syncCountDisplay();
  };

  if (typeof editor.setOnFindUpdate === 'function') {
    editor.setOnFindUpdate(() => {
      if (!bar.classList.contains('hidden')) syncCountDisplay();
    });
  }

  input.addEventListener('compositionstart', () => { inputComposing = true; });
  input.addEventListener('compositionend', () => {
    inputComposing = false;
    run(true);
  });
  input.addEventListener('input', () => {
    if (inputComposing) return;
    run(true);
  });
  input.addEventListener('keydown', (e) => {
    if (isImeComposing(e) || inputComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  if (replaceInput) {
    replaceInput.addEventListener('keydown', (e) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) doReplaceAll();
        else doReplaceOne();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });
  }

  if (toggleRepBtn) {
    toggleRepBtn.addEventListener('click', () => {
      const show = replaceRow ? replaceRow.classList.contains('hidden') : !bar.classList.contains('with-replace');
      setReplaceVisible(show);
      if (show && replaceInput) replaceInput.focus();
    });
  }

  for (const el of [caseEl, regexEl]) {
    if (!el) continue;
    if (el.tagName === 'INPUT' && el.type === 'checkbox') {
      el.addEventListener('change', () => run(true));
    } else {
      el.addEventListener('click', () => {
        const next = !el.classList.contains('active');
        el.classList.toggle('active', next);
        el.setAttribute('aria-pressed', String(next));
        run(true);
      });
    }
  }

  $('find-next')?.addEventListener('click', () => step(1));
  $('find-prev')?.addEventListener('click', () => step(-1));
  $('find-close')?.addEventListener('click', close);
  btnReplaceOne?.addEventListener('click', doReplaceOne);
  btnReplaceAll?.addEventListener('click', doReplaceAll);

  return {
    open,
    close,
    onTabSwitch,
    next: () => step(1),
    prev: () => step(-1),
    isOpen: () => !bar.classList.contains('hidden'),
  };
}

/* ================================================================= 命令面板清单 */
function buildPaletteCommands() {
  const cmds = [
    { id: 'file.new', category: tr('side.files'), label: tr('menu.new'), hint: fmtShortcut('⌘N', 'Ctrl+N'), keywords: 'new file create', run: () => newFile() },
    { id: 'file.open', category: tr('side.files'), label: tr('menu.openFile'), hint: fmtShortcut('⌘O', 'Ctrl+O'), keywords: 'open file', run: () => pickAndOpen() },
    { id: 'file.folder', category: tr('side.files'), label: tr('menu.openFolder'), keywords: 'folder workspace open', run: () => pickFolderAndOpen() },
    { id: 'file.save', category: tr('side.files'), label: tr('menu.save'), hint: fmtShortcut('⌘S', 'Ctrl+S'), keywords: 'save', run: () => saveTab() },
    { id: 'file.saveAs', category: tr('side.files'), label: tr('menu.saveAs'), hint: fmtShortcut('⇧⌘S', 'Ctrl+Shift+S'), keywords: 'save as', run: () => saveTab(activeTab(), { as: true }) },
    { id: 'tab.close', category: tr('side.files'), label: tr('tab.close'), hint: fmtShortcut('⌘W', 'Ctrl+W'), keywords: 'close tab', run: () => state.activeId && closeTab(state.activeId) },
    { id: 'tab.reopen', category: tr('side.files'), label: trOr('tab.reopenClosed', '重新打开关闭的标签'), hint: fmtShortcut('⇧⌘T', 'Ctrl+Shift+T'), keywords: 'reopen undo close tab', run: () => reopenClosedTab() },
    { id: 'view.editor', category: tr('set.appearance'), label: tr('tb.editor'), hint: fmtShortcut('⌥⌘1', 'Ctrl+Alt+1'), keywords: 'source editor mode', run: () => setViewMode('editor') },
    { id: 'view.split', category: tr('set.appearance'), label: tr('tb.split'), hint: fmtShortcut('⌥⌘2', 'Ctrl+Alt+2'), keywords: 'split view mode', run: () => setViewMode('split') },
    { id: 'view.preview', category: tr('set.appearance'), label: tr('tb.preview'), hint: fmtShortcut('⌥⌘3', 'Ctrl+Alt+3'), keywords: 'preview wysiwyg mode', run: () => setViewMode('preview') },
    { id: 'view.splitDir', category: tr('set.appearance'), label: tr('set.splitDefault'), hint: fmtShortcut('⌘\\', 'Ctrl+\\'), keywords: 'horizontal vertical split direction', run: () => switchSplitDir() },
    { id: 'view.sidebar', category: tr('set.appearance'), label: trOr('tb.sidebar', '切换侧栏'), hint: fmtShortcut('⇧⌘B', 'Ctrl+Shift+B'), keywords: 'sidebar toggle', run: () => toggleSidebar() },
    { id: 'view.zen', category: tr('set.appearance'), label: trOr('tb.zen', '专注模式'), hint: fmtShortcut('⇧⌘↵', 'F11'), keywords: 'zen focus mode distraction free', run: () => toggleZenMode() },
    { id: 'view.themeToggle', category: tr('set.theme'), label: trOr('tb.themeToggle', '切换明暗主题'), keywords: 'dark light theme mode toggle', run: () => toggleLightDarkTheme() },
    { id: 'view.breadcrumb', category: tr('set.editor'), label: trOr('set.showBreadcrumb', '显示文档路径栏'), keywords: 'breadcrumb path header', run: () => { prefs.showBreadcrumb = prefs.showBreadcrumb === false; savePrefs(); applyLayout(); } },
    { id: 'view.wrap', category: tr('set.editor'), label: tr('set.lineWrap'), keywords: 'word wrap', run: () => { prefs.lineWrap = !prefs.lineWrap; savePrefs(); applyLayout(); } },
    { id: 'view.lineNumbers', category: tr('set.editor'), label: tr('set.lineNumbers'), keywords: 'line numbers gutter', run: () => { prefs.lineNumbers = !prefs.lineNumbers; savePrefs(); applyLayout(); } },
    { id: 'view.typewriter', category: tr('set.editor'), label: trOr('cmd.typewriterMode', '打字机居中模式'), keywords: 'typewriter center scroll focus', run: () => toggleTypewriterMode() },
    { id: 'view.autoSave', category: tr('set.editor'), label: tr('set.autoSave'), keywords: 'autosave', run: () => { prefs.autoSave = !prefs.autoSave; savePrefs(); onPrefChange('autoSave', prefs.autoSave); applyLayout(); } },
    { id: 'table.insert', category: tr('set.editor'), label: trOr('cmd.insertTable', '插入表格'), keywords: 'table insert markdown grid', run: () => editor && editor.actions && editor.actions.insertTable && editor.actions.insertTable() },
    {
      id: 'table.format',
      category: tr('set.editor'),
      label: trOr('cmd.formatTable', '格式化当前表格'),
      keywords: 'table format align markdown',
      run: () => {
        if (!editor || !editor.actions || !editor.actions.formatTable || !editor.actions.formatTable()) {
          ui.toast(trOr('table.noTable', '光标不在 Markdown 表格内'));
        } else {
          ui.toast(trOr('table.formatted', '表格已对齐格式化'));
        }
      },
    },
    { id: 'ws.switch', category: tr('side.files'), label: trOr('cmd.switchWorkspace', '切换工作区'), keywords: 'switch workspace folder recent', run: () => openWorkspaceMenu($('workspace-name') || $('btn-cmd-palette')) },
    { id: 'nav.find', category: tr('side.search'), label: tr('find.title') !== 'find.title' ? tr('find.title') : '查找', hint: fmtShortcut('⌘F', 'Ctrl+F'), keywords: 'find search in document', run: () => findByCtl && findByCtl.open(false) },
    { id: 'nav.replace', category: tr('side.search'), label: trOr('find.toggleReplace', '查找并替换'), hint: fmtShortcut('⌥⌘F', 'Ctrl+H'), keywords: 'replace find', run: () => findByCtl && findByCtl.open(true) },
    { id: 'nav.searchWs', category: tr('side.search'), label: tr('side.workspaceSearch'), hint: fmtShortcut('⇧⌘F', 'Ctrl+Shift+F'), keywords: 'workspace grep search', run: () => { selectPane('search'); search.focus(); } },
    { id: 'nav.outline', category: tr('side.outline'), label: tr('side.outline'), hint: fmtShortcut('⇧⌘O', 'Ctrl+Shift+O'), keywords: 'headings outline toc', run: () => quickopen && quickopen.open('@') },
    { id: 'nav.gotoLine', category: tr('side.outline'), label: trOr('cmd.lineShort', '跳转到行'), hint: 'Ctrl+G', keywords: 'goto line number', run: () => quickopen && quickopen.open(':') },
    { id: 'nav.kb', category: tr('kb.title'), label: tr('kb.title'), hint: fmtShortcut('⇧⌘K', 'Ctrl+Shift+K'), keywords: 'knowledge base rag', run: () => selectPane('knowledge') },
    { id: 'ai.chat', category: 'Agent', label: tr('tb.chat'), hint: fmtShortcut('⌘L', 'Ctrl+L'), keywords: 'agent chat ai panel', run: () => chat && chat.toggle() },
    { id: 'ai.edit', category: 'Agent', label: tr('menu.chatTemplate'), hint: fmtShortcut('⌘J', 'Ctrl+J'), keywords: 'agent edit polish translate', run: () => chat && chat.openEditor(null, { source: 'shortcut' }) },
    { id: 'ai.askSel', category: 'Agent', label: trOr('edit.askAgent', '发给 Agent 对话'), hint: fmtShortcut('⇧⌘L', 'Ctrl+Shift+L'), keywords: 'ask agent selection', run: () => askAgentAboutSelection() },
    { id: 'doc.history', category: tr('side.files'), label: tr('menu.history'), hint: fmtShortcut('⌥⌘Y', 'Ctrl+Alt+H'), keywords: 'version history git', run: () => historyPanel && historyPanel.open() },
    { id: 'exp.html', category: tr('menu.export'), label: tr('menu.exportHtml'), hint: fmtShortcut('⇧⌘E', 'Ctrl+Shift+E'), keywords: 'export html', run: () => doExport('html') },
    { id: 'exp.png', category: tr('menu.export'), label: tr('menu.exportPng'), keywords: 'export png image', run: () => doExport('png') },
    { id: 'exp.pdf', category: tr('menu.export'), label: tr('menu.exportPdf'), keywords: 'export pdf', run: () => doExport('pdf') },
    {
      id: 'exp.rich',
      category: tr('menu.export'),
      label: tr('menu.copyRich'),
      keywords: 'copy rich html word wechat',
      run: () => {
        const tab = activeTab();
        exporters.copyRichHTML($('preview'), tab ? { markdown: tab.doc, docPath: tab.path, softBreaks: !!prefs.softBreaks } : {});
      },
    },
    { id: 'app.settings', category: tr('menu.settings'), label: tr('menu.settings'), hint: fmtShortcut('⌘,', 'Ctrl+,'), keywords: 'settings preferences', run: () => openSettings() },
    { id: 'app.devtools', category: tr('menu.settings'), label: tr('menu.devtools'), keywords: 'devtools inspect', run: () => ipc.openDevtools().catch(() => {}) },
  ];

  // 最近工作区直达切换命令
  const recentWs = typeof getRecentWorkspaces === 'function' ? getRecentWorkspaces() : [];
  recentWs.forEach((dir, idx) => {
    const parent = shortenParent(dir);
    cmds.push({
      id: `ws.recent.${idx}`,
      category: trOr('ws.recentTitle', '最近的工作区'),
      label: `${trOr('cmd.switchWorkspace', '切换工作区')}: ${basename(dir) || dir}${parent ? ` (${parent})` : ''}`,
      keywords: `workspace switch folder ${dir}`,
      run: () => setWorkspace(dir),
    });
  });

  // 内置 6 套主题直达命令
  for (const p of PRESETS) {
    cmds.push({
      id: `theme.${p.id}`,
      category: tr('set.theme'),
      label: `${tr('set.theme')}: ${p.name} (${p.desc})`,
      keywords: `theme preset ${p.id} ${p.name} ${p.tone}`,
      run: () => {
        prefs.theme.active = p.id;
        savePrefs();
        applyTheme();
      },
    });
  }
  return cmds;
}

/* ================================================================= 菜单 */
function focusInTextField() {
  const el = document.activeElement;
  if (!el) return false;
  if (el.closest && el.closest('.cm-editor')) return false;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

function isEditorFocusedForFormatting() {
  if (!activeTab()) return false;
  const el = document.activeElement;
  return Boolean(el && el.closest && el.closest('.cm-editor'));
}

function handleMenuAction(id) {
  const cm = editor && editor.cm;
  switch (id) {
    case 'file.new': return newFile();
    case 'file.open': return pickAndOpen();
    case 'file.open_folder': return pickFolderAndOpen();
    case 'file.save': return saveTab();
    case 'file.save_as': return saveTab(activeTab(), { as: true });
    case 'file.export_html': return doExport('html');
    case 'file.export_png': return doExport('png');
    case 'file.export_pdf': return doExport('pdf');
    case 'file.close': return state.activeId && closeTab(state.activeId);
    case 'app.quit': return requestAppExit({ quit: true });
    case 'edit.undo': return cm && cm.execCommand('undo');
    case 'edit.redo': return cm && cm.execCommand('redo');
    case 'edit.cut': return cm && navigator.clipboard.writeText(cm.getSelection()).then(() => cm.replaceSelection(''));
    case 'edit.copy': return cm && navigator.clipboard.writeText(cm.getSelection());
    case 'edit.paste': return cm && navigator.clipboard.readText().then((t) => cm.replaceSelection(t)).catch(() => {});
    case 'edit.select_all': return cm && cm.execCommand('selectAll');
    case 'edit.find': return findByCtl && findByCtl.open(false);
    case 'edit.find_in_files': selectPane('search'); if (search) search.focus(); return undefined;
    case 'edit.settings': return openSettings();
    case 'view.editor': return setViewMode('editor');
    case 'view.split': return setViewMode('split');
    case 'view.preview': return setViewMode('preview');
    case 'view.typewriter': return toggleTypewriterMode();
    case 'view.sidebar': return toggleSidebar();
    case 'view.outline': return selectPane('outline');
    case 'view.devtools': return ipc.openDevtools().catch(() => {});
    case 'help.shortcuts': return openSettings({ section: 'about' });
    default: return undefined;
  }
}

function openMoreMenu() {
  const anchor = $('btn-menu');
  ui.showMenu(anchor, [
    { label: tr('menu.new'), hint: fmtShortcut('⌘N', 'Ctrl+N'), onClick: () => newFile() },
    { label: tr('menu.openFile'), hint: fmtShortcut('⌘O', 'Ctrl+O'), onClick: () => pickAndOpen() },
    { label: tr('menu.openFolder'), onClick: () => pickFolderAndOpen() },
    { label: trOr('tb.cmdPalette', '命令面板'), hint: fmtShortcut('⇧⌘P', 'Ctrl+Shift+P'), onClick: () => quickopen.open('>') },
    { label: tr('menu.chatTemplate'), hint: fmtShortcut('⌘J', 'Ctrl+J'), onClick: () => chat && chat.openEditor(null, { source: 'shortcut' }) },
    { sep: true },
    { label: tr('menu.save'), hint: fmtShortcut('⌘S', 'Ctrl+S'), onClick: () => saveTab() },
    { label: tr('menu.saveAs'), hint: fmtShortcut('⇧⌘S', 'Ctrl+Shift+S'), onClick: () => saveTab(activeTab(), { as: true }) },
    { label: tr('menu.history'), hint: fmtShortcut('⌥⌘Y', 'Ctrl+Alt+H'), onClick: () => historyPanel && historyPanel.open() },
    { sep: true },
    { label: trOr('cmd.typewriterMode', '打字机居中模式'), checked: !!prefs.typewriterMode, onClick: () => toggleTypewriterMode() },
    { label: trOr('cmd.insertTable', '插入表格'), onClick: () => editor && editor.actions && editor.actions.insertTable && editor.actions.insertTable() },
    { sep: true },
    { title: tr('menu.export') },
    { label: tr('menu.exportHtml'), onClick: () => doExport('html') },
    { label: tr('menu.exportPng'), onClick: () => doExport('png') },
    { label: tr('menu.exportPdf'), onClick: () => doExport('pdf') },
    {
      label: tr('menu.copyRich'),
      onClick: () => {
        const tab = activeTab();
        exporters.copyRichHTML($('preview'), tab ? { markdown: tab.doc, docPath: tab.path, softBreaks: !!prefs.softBreaks } : {});
      },
    },
    { sep: true },
    { label: tr('menu.settings'), hint: fmtShortcut('⌘,', 'Ctrl+,'), onClick: () => openSettings() },
    { label: tr('menu.quickOpen'), hint: fmtShortcut('⌘P', 'Ctrl+P'), onClick: () => quickopen.open('') },
    { sep: true },
    { label: tr('menu.devtools'), onClick: () => ipc.openDevtools().catch(() => {}) },
    { label: tr('menu.quit'), danger: true, onClick: () => requestAppExit({ quit: true }) },
  ]);
}

function tabMenu(tab, x, y) {
  const idx = state.tabs.findIndex((t) => t.id === tab.id);
  const hasRight = idx >= 0 && idx < state.tabs.length - 1;
  const hasClosed = Array.isArray(session.closedTabs) && session.closedTabs.length > 0;
  const inWs = Boolean(tab.path && state.workspace && inPath(tab.path, state.workspace));

  ui.showContextMenu(x, y, [
    { label: tr('tab.close'), hint: fmtShortcut('⌘W', 'Ctrl+W'), onClick: () => closeTab(tab.id) },
    {
      label: tr('tab.closeOthers'),
      disabled: state.tabs.length <= 1,
      onClick: () => closeMultipleTabs(state.tabs.filter((t) => t.id !== tab.id), tab.id),
    },
    {
      label: trOr('tab.closeRight', '关闭右侧标签'),
      disabled: !hasRight,
      onClick: () => closeMultipleTabs(state.tabs.slice(idx + 1), tab.id),
    },
    {
      label: trOr('tab.closeAll', '关闭全部标签'),
      onClick: () => closeMultipleTabs(state.tabs),
    },
    { sep: true },
    {
      label: trOr('tab.reopenClosed', '重新打开关闭的标签'),
      hint: fmtShortcut('⇧⌘T', 'Ctrl+Shift+T'),
      disabled: !hasClosed,
      onClick: () => reopenClosedTab(),
    },
    { sep: true },
    {
      label: trOr('tab.revealSidebar', '在侧栏定位'),
      disabled: !inWs,
      onClick: () => {
        selectPane('files');
        tree.revealPath(tab.path);
      },
    },
    {
      label: tr('tab.copyPath'),
      disabled: !tab.path,
      onClick: () => tab.path && navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))),
    },
    {
      label: tr('tab.reveal'),
      disabled: !tab.path,
      onClick: () => tab.path && ipc.revealInFolder(tab.path, false).catch(() => {}),
    },
  ]);
}

async function pickAndOpen() {
  const files = await ipc.pickFiles();
  for (const f of files) await openPath(f);
}

async function pickFolderAndOpen() {
  const dir = await ipc.pickFolder();
  if (dir) await setWorkspace(dir);
}

async function openWelcomeGuide() {
  try {
    const existing = state.tabs.find((t) => t.isWelcome);
    if (existing) {
      await activateTab(existing.id);
      return;
    }
    const bundled = await ipc.readBundledFile('welcome.md');
    // 保持 path: null（未绑定），避免 ⌘S 尝试覆盖只读 .app 资源包或仓库内 welcome.md
    const tab = createTab({ path: null, name: 'welcome.md', doc: bundled.content, isWelcome: true });
    await activateTab(tab.id);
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

/* ================================================================= 设置 */
function openSettings(opts) {
  $('settings').classList.remove('hidden');
  settings.open(opts);
}

function onPrefChange(key, value) {
  if (key === '__reset__') {
    if (uiLocale() !== prefs.language) setLocale(prefs.language).catch(() => {});
    applyTheme();
    applyFonts();
    applyLayout();
    if (editor) {
      editor.setAutoPairs(prefs.autoPairs !== false);
      editor.setSpellcheck(!!prefs.spellcheck);
      editor.setTypewriterMode(!!prefs.typewriterMode);
      editor.setSoftBreaks(!!prefs.softBreaks);
    }
    if (tree) tree.refresh();
    scheduleRender(true);
    return;
  }
  if (key === 'theme') {
    applyTheme();
  } else if (['editorFont', 'editorSize', 'previewFont', 'previewSize', 'codeFont', 'codeSize'].includes(key)) {
    applyFonts();
  } else if (['viewMode', 'splitDir', 'sidebarVisible', 'showBreadcrumb', 'lineWrap', 'lineNumbers'].includes(key)) {
    applyLayout();
  } else if (key === 'autoPairs') {
    editor.setAutoPairs(value);
  } else if (key === 'typewriterMode') {
    editor.setTypewriterMode(value);
  } else if (key === 'autoSave') {
    if (!value) {
      cancelAllAutoSaves();
    } else {
      scheduleAutoSave();
    }
    applyLayout();
  } else if (key === 'spellcheck') {
    editor.setSpellcheck(value);
  } else if (key === 'softBreaks') {
    editor.setSoftBreaks(value);
    scheduleRender(true);
  } else if (key === 'showHiddenFiles') {
    if (tree) tree.refresh();
    if (quickopen) quickopen.invalidate();
  }
}

/* ================================================================= 快捷键 */
function isBlockingModalOpen() {
  const modalIds = ['settings', 'skills-dialog', 'apply-dialog', 'ai-dialog', 'history-dialog'];
  for (const id of modalIds) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) return id;
  }
  if (document.querySelector('.kb-browser-overlay:not(.hidden), .prompt-overlay')) return 'external-modal';
  return null;
}

function setupShortcuts() {
  const mod = (e) => (isMac() ? e.metaKey : e.ctrlKey);

  document.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;

    if (ui.lightboxOpen()) {
      if (e.key === 'Escape') {
        ui.closeLightbox();
        e.preventDefault();
      }
      return;
    }

    if (!$('settings').classList.contains('hidden')) {
      if (e.key === 'Escape') {
        $('settings').classList.add('hidden');
        e.preventDefault();
      }
      return;
    }

    const k = e.key.toLowerCase();

    // Quick Open 已打开时，允许 ⌘P / ⇧⌘P / ⇧⌘O 快速切模式或再次按下关闭
    if (quickopen.isOpen()) {
      if (mod(e) && !e.altKey && (k === 'p' || (e.shiftKey && k === 'o'))) {
        e.preventDefault();
        const wantPrefix = e.shiftKey ? (k === 'o' ? '@' : '>') : '';
        const qInput = $('quickopen-input');
        const curVal = qInput ? qInput.value : '';
        const curPrefix = curVal.startsWith('>') ? '>' : curVal.startsWith('@') ? '@' : curVal.startsWith(':') ? ':' : '';
        if (curPrefix === wantPrefix && typeof quickopen.close === 'function') quickopen.close();
        else quickopen.open(wantPrefix);
      }
      return;
    }
    if (isBlockingModalOpen()) return;

    // 独立功能键（无修饰符）
    if (e.key === 'F1') {
      e.preventDefault();
      quickopen.open('>');
      return;
    }
    if (e.key === 'F3' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (findByCtl && findByCtl.isOpen()) {
        e.preventDefault();
        if (e.shiftKey) findByCtl.prev();
        else findByCtl.next();
      }
      return;
    }
    if (e.key === 'F11' && !isMac()) {
      e.preventDefault();
      toggleZenMode();
      return;
    }

    // Ctrl+Tab / Ctrl+Shift+Tab（全平台通用切标签）
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
      e.preventDefault();
      switchTabByOffset(e.shiftKey ? -1 : 1);
      return;
    }

    // Ctrl+G（全平台安全 Go to Line，不与 macOS ⌘G Find Next 冲突）
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && k === 'g') {
      e.preventDefault();
      quickopen.open(':');
      return;
    }

    // Win/Linux Find & Replace (Ctrl+H) — macOS 上 ⌘H 为系统隐藏，绝不劫持
    if (!isMac() && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && k === 'h') {
      e.preventDefault();
      if (activeTab()) findByCtl.open(true);
      return;
    }

    const inField = focusInTextField();
    const editorFocused = isEditorFocusedForFormatting();

    // Mod + Alt 组合（用 e.code 兜底：macOS 按住 Option 时 e.key 会变成 ƒ/¥/¡ 等特殊字符）
    if (mod(e) && e.altKey && !e.shiftKey) {
      if (e.code === 'Digit1' || k === '1') { e.preventDefault(); setViewMode('editor'); return; }
      if (e.code === 'Digit2' || k === '2') { e.preventDefault(); setViewMode('split'); return; }
      if (e.code === 'Digit3' || k === '3') { e.preventDefault(); setViewMode('preview'); return; }
      if (e.code === 'KeyF' || k === 'f') { e.preventDefault(); if (activeTab()) findByCtl.open(true); return; }
      if (e.code === 'KeyY' || k === 'y' || (!isMac() && (e.code === 'KeyH' || k === 'h'))) {
        e.preventDefault();
        if (historyPanel) historyPanel.open();
        return;
      }
    }

    // Mod + Shift 组合（全局优先）
    if (mod(e) && e.shiftKey && !e.altKey) {
      // 标准美式键盘的 '+' 需要按住 Shift+=，放行放大快捷键
      if (e.key === '+' || e.code === 'Equal') {
        if (!inField) {
          e.preventDefault();
          prefs.editorSize = Math.min(28, prefs.editorSize + 1);
          prefs.previewSize = Math.min(28, prefs.previewSize + 1);
          savePrefs();
          applyFonts();
          return;
        }
      }
      if (k === 'p') { e.preventDefault(); quickopen.open('>'); return; }
      if (k === 'o') { e.preventDefault(); quickopen.open('@'); return; }
      if (k === 's') { e.preventDefault(); saveTab(activeTab(), { as: true }); return; }
      if (k === 't') { e.preventDefault(); reopenClosedTab(); return; }
      if (k === 'b') {
        e.preventDefault();
        if (state.zenMode) toggleZenMode(false);
        toggleSidebar();
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); toggleZenMode(); return; }
      if (k === 'f') {
        e.preventDefault();
        if (state.zenMode) toggleZenMode(false);
        selectPane('search');
        search.focus();
        return;
      }
      if (k === 'k') {
        e.preventDefault();
        if (state.zenMode) toggleZenMode(false);
        selectPane('knowledge');
        return;
      }
      if (k === 'e') { e.preventDefault(); doExport('html'); return; }
      if (e.key === '[' || e.code === 'BracketLeft') { e.preventDefault(); switchTabByOffset(-1); return; }
      if (e.key === ']' || e.code === 'BracketRight') { e.preventDefault(); switchTabByOffset(1); return; }
      if (isMac() && k === 'g' && findByCtl && findByCtl.isOpen()) {
        e.preventDefault();
        findByCtl.prev();
        return;
      }
      // 编辑区专属 Mod+Shift 快捷键（仅编辑器聚焦时触发，避免在预览/侧栏/空态误改隐藏编辑器）
      if (editorFocused) {
        if (k === 'x' && editor.actions.strike) { e.preventDefault(); editor.actions.strike(); return; }
      }
      if (!inField && k === 'l') { e.preventDefault(); askAgentAboutSelection(); return; }
      return;
    }

    // Mod 单修饰符组合
    if (mod(e) && !e.shiftKey && !e.altKey) {
      switch (k) {
        case 'n': e.preventDefault(); newFile(); return;
        case 'o': e.preventDefault(); pickAndOpen(); return;
        case 's': e.preventDefault(); saveTab(); return;
        case 'w': e.preventDefault(); if (state.activeId) closeTab(state.activeId); return;
        case 'p': e.preventDefault(); quickopen.open(''); return;
        case 'f': e.preventDefault(); if (activeTab()) findByCtl.open(false); return;
        case ',': e.preventDefault(); openSettings(); return;
        case 'l':
          e.preventDefault();
          if (state.zenMode) toggleZenMode(false);
          if (chat) chat.toggle();
          return;
        case 'g':
          if (isMac() && findByCtl && findByCtl.isOpen()) {
            e.preventDefault();
            findByCtl.next();
            return;
          }
          break;
        default:
          break;
      }

      // Mod+1..9 切换标签（全局安全）
      if (k >= '1' && k <= '9') {
        e.preventDefault();
        switchTabByIndex(Number(k));
        return;
      }

      if (inField) return;

      // 缩放与布局快捷键
      switch (k) {
        case 'j': e.preventDefault(); if (chat && activeTab()) chat.openEditor(null, { source: 'shortcut' }); return;
        case '\\': e.preventDefault(); switchSplitDir(); return;
        case '=':
        case '+':
          e.preventDefault();
          prefs.editorSize = Math.min(28, prefs.editorSize + 1);
          prefs.previewSize = Math.min(28, prefs.previewSize + 1);
          savePrefs();
          applyFonts();
          return;
        case '-':
          e.preventDefault();
          prefs.editorSize = Math.max(11, prefs.editorSize - 1);
          prefs.previewSize = Math.max(11, prefs.previewSize - 1);
          savePrefs();
          applyFonts();
          return;
        case '0':
          e.preventDefault();
          prefs.editorSize = 15;
          prefs.previewSize = 15.5;
          savePrefs();
          applyFonts();
          return;
        default:
          break;
      }

      // 编辑格式化快捷键仅在编辑器本身获得焦点且存在打开文档时执行
      if (!editorFocused) return;
      switch (k) {
        case 'b': e.preventDefault(); editor.actions.bold(); return;
        case 'i': e.preventDefault(); editor.actions.italic(); return;
        case 'k': e.preventDefault(); editor.actions.link(); return;
        case 'e': e.preventDefault(); editor.actions.code(); return;
        default:
          break;
      }
    }

    if (e.key === 'Escape') {
      const pop = $('stats-popover');
      if (pop && !pop.classList.contains('hidden')) {
        hideStatsPopover();
        return;
      }
      if (findByCtl && findByCtl.isOpen()) {
        findByCtl.close();
        return;
      }
      if (state.zenMode) {
        e.preventDefault();
        toggleZenMode(false);
      }
    }
  });
}

/* ================================================================= 侧栏 */
function selectPane(name, { show = true } = {}) {
  prefs.sidebarPane = name;
  if (show) prefs.sidebarVisible = true;
  savePrefs();
  document.querySelectorAll('.side-tab').forEach((b) => b.classList.toggle('active', b.dataset.pane === name));
  document.querySelectorAll('.side-body .pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
  applyLayout();
}

function openDocLink(href) {
  if (!href) return;
  if (/^(https?:|mailto:)/i.test(href)) {
    ipc.openPath(href).catch(() => {});
    return;
  }
  if (href.startsWith('#')) {
    const anchor = href.slice(1);
    if (prefs.viewMode === 'split' && preview && typeof preview.scrollToAnchor === 'function') {
      lockSyncFrom('preview', 160);
      preview.scrollToAnchor(anchor);
    }
    const line = findHeadingLineForAnchor(anchor);
    if (line > 0) editor.scrollToLine(line);
    return;
  }
  const hashIdx = href.indexOf('#');
  const rawFile = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const anchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';
  let decodedFile = rawFile;
  try { decodedFile = decodeURIComponent(rawFile); } catch (_) {}
  const tab = activeTab();
  const base = tab && tab.path ? dirname(tab.path) : '';
  const target = resolvePath(base, decodedFile);
  if (/\.(md|markdown|mdown|mkd|txt)$/i.test(target)) {
    openPath(target, { line: 0, anchor });
  } else {
    ipc.openPath(target).catch(() => {});
  }
}

/** 将预览区选区文本映射并选中到编辑器源码区间，确保 Agent 润色只作用于所选片段而非整篇文档。 */
function selectPreviewExcerptInEditor(previewText, meta) {
  const view = editor && editor.cm && editor.cm.cm6;
  if (!view || !previewText) return false;
  const doc = view.state.doc;
  const fullText = doc.toString();
  const needle = String(previewText).trim();
  if (!needle) return false;

  const startLine = meta && meta.startLine > 0 ? Math.max(1, Math.min(doc.lines, meta.startLine)) : 0;
  const endLine = meta && meta.endLine > 0 ? Math.max(startLine || 1, Math.min(doc.lines, meta.endLine)) : startLine;

  // 1) 优先在预览元素对应的源码行区间内精确匹配
  if (startLine > 0) {
    const rangeFrom = doc.line(startLine).from;
    const rangeTo = doc.line(endLine).to;
    const slice = fullText.slice(rangeFrom, rangeTo);
    const hit = slice.indexOf(needle);
    if (hit >= 0) {
      view.dispatch({ selection: { anchor: rangeFrom + hit, head: rangeFrom + hit + needle.length } });
      return true;
    }
  }

  // 2) 回退到全文精确匹配
  const globalHit = fullText.indexOf(needle);
  if (globalHit >= 0) {
    view.dispatch({ selection: { anchor: globalHit, head: globalHit + needle.length } });
    return true;
  }

  // 3) 若渲染剥离了 Markdown 语法导致字面不同，回退选中对应的源码块行区间
  if (startLine > 0) {
    const from = doc.line(startLine).from;
    const to = doc.line(endLine).to;
    if (to > from) {
      view.dispatch({ selection: { anchor: from, head: to } });
      return true;
    }
  }
  return false;
}

/* ================================================================= 启动 */
async function boot() {
  state.os = await ipc.getPlatform().catch(() => 'linux');
  document.documentElement.dataset.os = state.os;

  // 启动时同步原生菜单语言与前端 prefs.language，避免菜单栏与界面语言脱节
  try {
    const nativeLang = await ipc.getLanguage();
    if (nativeLang && prefs.language && nativeLang !== prefs.language) {
      ipc.setLanguage(prefs.language).catch(() => {});
    }
  } catch (_) {}

  applyTheme();
  applyFonts();

  // 编辑器（同时传 onImage 与 onPasteImage 确保与 editor6.js 契约无缝对齐）
  editor = createEditor({
    textarea: $('editor'),
    prefs,
    onTaskToggle: (line, checked) => toggleTask(line, checked),
    onImageClick: (src, opts) => ui.openLightbox(src, opts),
    onOpenFile: (path, opts) => openPath(path, opts || {}),
    onOpenLink: openDocLink,
    onChange: (doc) => {
      const tab = activeTab();
      if (!tab) return;
      const wasDirty = tab.dirty;
      tab.doc = doc;
      tab.dirty = doc !== tab.savedDoc;
      if (wasDirty !== tab.dirty) {
        renderTabs();
        updateStatusbar();
      } else {
        updateStatusbar();
      }
      saveSessionNow();
      scheduleAutoSave(tab);
      scheduleRender(false);
    },
    onBackgroundTabEdit: (tabId, doc) => {
      const bg = state.tabs.find((t) => t.id === tabId);
      if (!bg) return;
      bg.doc = doc;
      bg.dirty = doc !== bg.savedDoc;
      renderTabs();
      saveSessionNow();
      scheduleAutoSave(bg);
    },
    onCursor: updateCursor,
    onScroll: onEditorScroll,
    onImage: handleImageInsert,
    onPasteImage: handleImageInsert,
    onContextMenu: editorContextMenu,
  });

  // 启动时立即应用拼写检查 / 打字机模式 / 软换行
  editor.setSpellcheck(!!prefs.spellcheck);
  editor.setTypewriterMode(!!prefs.typewriterMode);
  editor.setSoftBreaks(!!prefs.softBreaks);

  // 即时渲染里内嵌图片：解析相对路径给 Tauri asset 协议
  editor.setResolveImage((src) => {
    if (/^(https?:|data:|asset:|blob:)/i.test(src)) return src;
    let clean = String(src || '').split(/[?#]/)[0];
    try { clean = decodeURIComponent(clean); } catch (_) {}
    if (/^file:\/\//i.test(clean)) {
      clean = clean.replace(/^file:\/\/(?:localhost)?/i, '');
    }
    const tab = activeTab();
    const base = tab && tab.path ? dirname(tab.path) : '';
    if (!base && !/^(?:\/|[A-Za-z]:[\\/])/.test(clean)) return '';
    return ipc.convertFileSrc(resolvePath(base, clean));
  });

  // 预览
  preview = createPreview({
    el: $('preview'),
    scrollEl: $('preview-scroll'),
    prefs,
    onOpenFile: (path, opts) => openPath(path, opts || {}),
    onTaskToggle: (line, checked) => toggleTask(line, checked),
    onImageClick: (src, opts) => ui.openLightbox(src, opts),
    onJumpToLine: (line) => {
      if (!line) return;
      lockSyncFrom('editor', 160);
      editor.scrollToLine(line);
      editor.focus();
    },
  });
  $('preview').addEventListener('click', (e) => preview.handleClick(e));
  $('preview-scroll').addEventListener('scroll', onPreviewScroll, { passive: true });

  // 预览区右键菜单
  $('preview').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const img = e.target.closest('img');
    const link = e.target.closest('a');
    const selected = String(window.getSelection() || '').trim();
    const items = [];
    if (selected) {
      items.push({ label: trOr('edit.askAgent', '发给 Agent 对话'), onClick: () => askAgentAboutSelection(selected) });
      items.push({ label: tr('main.copySelection'), onClick: () => navigator.clipboard.writeText(selected).catch(() => {}) });
      items.push({ sep: true });
    }
    if (img) {
      const src = img.dataset.localPath || img.src;
      items.push({ label: tr('edit.viewImage'), onClick: () => ui.openLightbox(img.src) });
      items.push({ label: tr('main.copyImagePath'), onClick: () => navigator.clipboard.writeText(src).catch(() => {}) });
      items.push({ sep: true });
    }
    if (link) {
      const href = link.getAttribute('href') || '';
      if (href) {
        items.push({ label: tr('edit.copyLink'), onClick: () => navigator.clipboard.writeText(href).catch(() => {}) });
        if (/^https?:/i.test(href)) {
          items.push({ label: tr('main.openInBrowser'), onClick: () => ipc.openPath(href).catch(() => {}) });
        }
        items.push({ sep: true });
      }
    }
    items.push({
      label: tr('main.selectAllPreview'),
      onClick: () => {
        const range = document.createRange();
        range.selectNodeContents($('preview'));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      },
    });
    ui.showContextMenu(e.clientX, e.clientY, items);
  });

  // 浮动选区格式 + Ask-AI 工具条
  selectionToolbar = createSelectionToolbar({
    el: $('selection-toolbar'),
    editor,
    previewEl: $('preview'),
    onAskAgent: (text) => askAgentAboutSelection(text),
    onAgentEdit: (tplId, previewText, meta) => {
      if (!chat) return;
      if (previewText) {
        selectPreviewExcerptInEditor(previewText, meta);
      }
      chat.openEditor(tplId || 'polish', { source: 'selection' });
    },
  });

  // 标签
  tabs = createTabs({
    el: $('tabstrip'),
    newBtn: $('tab-new'),
    onSelect: (id) => {
      if (id !== state.activeId) activateTab(id);
    },
    onClose: (id) => closeTab(id),
    onNew: () => newFile(),
    onMenu: (tab, x, y) => tabMenu(tab, x, y),
    onReorder: reorderTabs,
  });

  // 文件树
  session.save = () => saveSessionNow();
  tree = createTree({
    el: $('tree'),
    session,
    openFile: (p) => openPath(p),
    getActivePath: () => (activeTab() ? activeTab().path : null),
    getShowHidden: () => !!prefs.showHiddenFiles,
    setShowHidden: (v) => {
      prefs.showHiddenFiles = !!v;
      savePrefs();
      tree.refresh();
      if (quickopen) quickopen.invalidate();
    },
    getWorkspaceFiles: () => (quickopen && typeof quickopen.getWorkspaceFiles === 'function' ? quickopen.getWorkspaceFiles() : []),
    onOpenFolder: () => pickFolderAndOpen(),
    onWorkspaceChanged: ({ removed, renamed, moved, copied }) => {
      if (removed) {
        // 使用分隔符边界匹配 inPath，覆盖单文件及文件夹删除，脏标签保留为未保存草稿
        const cleanRemoveIds = [];
        let mutated = false;
        for (const tab of state.tabs) {
          if (!tab.path || !inPath(tab.path, removed)) continue;
          if (tab.dirty) {
            tab.path = null;
            tab.mtime = 0;
            tab.warnedExternalMtime = 0;
            mutated = true;
            ui.toast(trOr('main.tabDeleted', `“${tab.name}”已被移除，已转为未保存文档`, { n: tab.name }), { duration: 3200 });
          } else {
            cleanRemoveIds.push(tab.id);
          }
        }
        if (cleanRemoveIds.length) removeTabsBatch(cleanRemoveIds);
        if (mutated) {
          renderTabs();
          updateStatusbar();
          updateBreadcrumb();
          saveSessionNow();
        }
        if (knowledgeService) knowledgeService.syncAffectedPath(removed);
        if (quickopen) quickopen.invalidate();
      }
      const relocatePair = renamed || moved;
      if (relocatePair) {
        const [from, to] = relocatePair;
        const normFrom = normalizeFsPath(from, false);
        const normTo = normalizeFsPath(to, false);
        let activeChanged = false;
        for (const tab of state.tabs) {
          if (!tab.path || !inPath(tab.path, from)) continue;
          const oldKey = versionDocKey(tab);
          const normTab = normalizeFsPath(tab.path, false);
          const suffix = normTab.slice(normFrom.length);
          const sep = tab.path.includes('\\') && !tab.path.includes('/') ? '\\' : '/';
          const nextPath = (normTo + suffix).replace(/\//g, sep);
          tab.path = nextPath;
          tab.name = basename(nextPath);
          if (oldKey && typeof ipc.historyRename === 'function') {
            ipc.historyRename(oldKey, versionDocKey(tab)).catch(() => {});
          }
          if (tab.id === state.activeId) activeChanged = true;
        }
        if (activeChanged) {
          const cur = activeTab();
          if (cur) {
            editor.setModeForPath(cur.path || 'untitled.md');
            editor.redecorate();
            tree.setActive(cur.path);
          }
        }
        renderTabs();
        updateStatusbar();
        updateBreadcrumb();
        saveSessionNow();
        if (knowledgeService) {
          knowledgeService.syncAffectedPath(from);
          knowledgeService.syncAffectedPath(to);
        }
        if (quickopen) quickopen.invalidate();
      }
      if (copied) {
        if (quickopen) quickopen.invalidate();
      }
    },
  });

  // 搜索（支持精确跳转到 1-based 行、列与命中长度）
  search = createSearch({
    input: $('search-input'),
    caseBox: $('search-case'),
    regexBox: $('search-regex'),
    summaryEl: $('search-summary'),
    resultsEl: $('search-results'),
    getWorkspace: () => state.workspace,
    onOpen: (path, line, col = 0, matchLen = 0) => openPath(path, { line, col, matchLen }),
  });

  // 统一命令面板与快速打开
  quickopen = createQuickOpen({
    overlay: $('quickopen'),
    input: $('quickopen-input'),
    list: $('quickopen-list'),
    getWorkspace: () => state.workspace,
    getTabs: () => state.tabs,
    getRecent: () => session.recent || [],
    getOutline: () => state.outline,
    getLineCount: () => (editor && editor.cm ? editor.cm.lineCount() : 1),
    getCommands: buildPaletteCommands,
    onOpen: (path) => openPath(path),
    onSelectTab: (id) => activateTab(id),
    onJumpLine: (line) => {
      lockSyncFrom('editor', 160);
      editor.scrollToLine(line);
      if (prefs.viewMode === 'split') preview.scrollToLine(line);
      editor.focus();
    },
    onRunCommand: (cmd) => cmd && typeof cmd.run === 'function' && cmd.run(),
    onClose: () => editor && editor.focus(),
  });

  knowledgeService = createKnowledgeService({ getWorkspace: () => state.workspace });
  const knowledgeBrowser = createKnowledgeBrowser({
    knowledgeService,
    onOpenPath: (path, options) => openPath(path, options),
    getCopyAbsolutePath: () => Boolean(prefs.kbCopyAbsolutePath),
    toast: ui.toast,
    tr,
    ipc,
  });
  knowledgePanel = createKnowledgePanel({
    container: $('kb-panel'),
    newBtn: $('kb-new'),
    knowledgeService,
    getWorkspace: () => state.workspace,
    onBrowseBase: (baseId) => knowledgeBrowser.open(baseId),
  });

  // 设置
  settings = createSettings({
    body: $('settings-body'),
    onApply: onPrefChange,
    onClearKnowledge: async () => {
      await knowledgeService.clearAll();
    },
  });

  chat = createChat({
    editor,
    getEditor: () => editor,
    getContext: () => {
      const tab = activeTab();
      if (!tab) return null;
      return {
        path: tab.path,
        name: tab.name,
        doc: editor.getValue(),
        selection: editor.cm.getSelection(),
      };
    },
    getWorkspace: () => state.workspace,
    openSettings: (o) => openSettings(o),
    onVersionRecorded: recordVersion,
    knowledgeService,
    onOpenPath: (path, opts) => openPath(path, opts || {}),
    isPathDirty: (path) => state.tabs.some((t) => samePath(t.path, path) && t.dirty),
    onInsertAtCursor: (text) => {
      if (!text) return;
      if (!activeTab()) newFile();
      if (typeof editor.insertAtCursor === 'function') editor.insertAtCursor(text);
      else editor.cm.replaceSelection(text);
      editor.focus();
      ui.toast(trOr('chat.inserted', '已插入编辑器'));
    },
    onReplaceSelection: (text) => {
      if (!text) return;
      if (!activeTab()) newFile();
      if (typeof editor.replaceSelectionOrInsert === 'function') editor.replaceSelectionOrInsert(text);
      else editor.cm.replaceSelection(text);
      editor.focus();
      ui.toast(trOr('chat.replaced', '已替换选区'));
    },
    onManageKnowledge: () => {
      if (!prefs.sidebarVisible) {
        prefs.sidebarVisible = true;
        savePrefs();
        applyLayout();
      }
      selectPane('knowledge');
    },
  });
  chat.setRefresh(() => editor && editor.refresh());
  chat.init();
  knowledgeService.refresh().catch(() => {});

  historyPanel = createHistoryPanel({
    editor,
    getDocKey: () => versionDocKey(),
    getDoc: () => editor.getValue(),
    isEnabled: () => !!prefs.historyEnabled,
  });

  $('editor-pane').appendChild($('findbar'));
  findByCtl = setupFind();

  // 标题栏与基础按钮（兼顾新旧 ID，零空指针风险）
  $('btn-sidebar')?.addEventListener('click', () => toggleSidebar());
  $('btn-new')?.addEventListener('click', () => newFile());
  $('btn-open')?.addEventListener('click', () => pickAndOpen());
  $('btn-folder')?.addEventListener('click', () => pickFolderAndOpen());
  ($('mode-editor') || $('btn-mode-editor'))?.addEventListener('click', () => setViewMode('editor'));
  ($('mode-split') || $('btn-mode-split'))?.addEventListener('click', () => setViewMode('split'));
  ($('mode-preview') || $('btn-mode-preview'))?.addEventListener('click', () => setViewMode('preview'));
  $('btn-split-dir')?.addEventListener('click', () => switchSplitDir());
  $('btn-cmd-palette')?.addEventListener('click', () => quickopen.open('>'));
  $('btn-theme-toggle')?.addEventListener('click', () => toggleLightDarkTheme());
  $('btn-zen')?.addEventListener('click', () => toggleZenMode());
  $('zen-exit-btn')?.addEventListener('click', () => toggleZenMode(false));
  $('btn-chat')?.addEventListener('click', () => chat.toggle());
  $('sb-chat')?.addEventListener('click', () => chat.toggle());
  $('btn-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openMoreMenu();
  });
  $('btn-tree-refresh')?.addEventListener('click', () => tree.refresh());
  const wsNameEl = $('workspace-name');
  if (wsNameEl) {
    wsNameEl.classList.add('is-clickable');
    wsNameEl.addEventListener('click', (e) => {
      e.stopPropagation();
      openWorkspaceMenu(wsNameEl);
    });
  }
  $('empty-new')?.addEventListener('click', () => newFile());
  $('empty-open')?.addEventListener('click', () => pickAndOpen());
  $('empty-folder')?.addEventListener('click', () => pickFolderAndOpen());
  $('empty-welcome')?.addEventListener('click', () => openWelcomeGuide());
  $('settings-close')?.addEventListener('click', () => $('settings').classList.add('hidden'));
  $('settings-reset')?.addEventListener('click', () => settings.reset());
  $('settings')?.addEventListener('pointerdown', (e) => {
    if (e.target === $('settings')) $('settings').classList.add('hidden');
  });

  // 状态栏交互控件
  const sbPath = $('sb-path');
  if (sbPath) {
    sbPath.addEventListener('click', () => {
      const tab = activeTab();
      if (!tab || !tab.path) return;
      navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))).catch(() => {});
    });
    sbPath.addEventListener('contextmenu', (e) => {
      const tab = activeTab();
      if (!tab || !tab.path) return;
      e.preventDefault();
      ui.showContextMenu(e.clientX, e.clientY, [
        { label: tr('tab.copyPath'), onClick: () => navigator.clipboard.writeText(tab.path).then(() => ui.toast(tr('toast.pathCopied'))) },
        ...(state.workspace && inPath(tab.path, state.workspace)
          ? [{ label: trOr('tab.revealSidebar', '在侧栏定位'), onClick: () => { selectPane('files'); tree.revealPath(tab.path); } }]
          : []),
        { label: tr('tab.reveal'), onClick: () => ipc.revealInFolder(tab.path, false).catch(() => {}) },
      ]);
    });
  }
  $('sb-words')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleStatsPopover();
  });
  $('sb-cursor')?.addEventListener('click', () => quickopen.open(':'));
  $('sb-autosave')?.addEventListener('click', () => {
    prefs.autoSave = !prefs.autoSave;
    savePrefs();
    onPrefChange('autoSave', prefs.autoSave);
  });
  $('sb-wrap')?.addEventListener('click', () => {
    prefs.lineWrap = !prefs.lineWrap;
    savePrefs();
    applyLayout();
  });
  $('sb-split-dir')?.addEventListener('click', () => switchSplitDir());
  $('sb-sidebar')?.addEventListener('click', () => toggleSidebar());

  document.addEventListener(
    'pointerdown',
    (e) => {
      const pop = $('stats-popover');
      if (pop && !pop.classList.contains('hidden') && !pop.contains(e.target) && e.target !== $('sb-words')) {
        hideStatsPopover();
      }
    },
    true
  );

  document.querySelectorAll('.win-controls button').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.win === 'close') {
        requestAppExit({ quit: false });
      } else {
        ipc.windowAction(b.dataset.win).catch(() => {});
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
        await requestAppExit({ quit: false });
      });
    }
  } catch (_) {}
  window.addEventListener('beforeunload', () => flushSessionNow());

  document.querySelectorAll('.side-tab').forEach((b) => {
    b.addEventListener('click', () => {
      selectPane(b.dataset.pane);
      if (b.dataset.pane === 'search') $('search-input')?.focus();
    });
  });

  // 分隔条
  ui.dragSplitter($('splitter-side'), {
    onMove: (x) => {
      const w = Math.max(170, Math.min(460, x));
      prefs.sidebarWidth = w;
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
      editor.refresh();
    },
    onEnd: () => savePrefs(),
  });

  ui.dragSplitter($('splitter-chat'), {
    onMove: (x) => {
      const w = Math.max(300, Math.min(720, window.innerWidth - x));
      prefs.chatWidth = w;
      document.documentElement.style.setProperty('--chat-w', `${w}px`);
      if (editor) editor.refresh();
    },
    onEnd: () => savePrefs(),
  });

  ui.dragSplitter($('splitter-main'), {
    onMove: (x, y) => {
      const host = $('workspace-panes') || $('workspace');
      const ws = host.getBoundingClientRect();
      if (ws.width <= 0 || ws.height <= 0) return;
      const ratio =
        prefs.splitDir === 'v'
          ? ((y - ws.top) / ws.height) * 100
          : ((x - ws.left) / ws.width) * 100;
      if (!Number.isFinite(ratio)) return;
      prefs.splitRatio = Math.max(18, Math.min(86, ratio));
      $('workspace').style.setProperty('--split', `${prefs.splitRatio}%`);
      editor.refresh();
    },
    onEnd: () => savePrefs(),
  });

  setupShortcuts();
  ui.initLightbox();

  applyLayout();
  selectPane(prefs.sidebarPane || 'files', { show: prefs.sidebarVisible });

  // 语言切换后刷新动态文案
  document.addEventListener('languagechange', () => {
    renderTabs();
    updateStatusbar();
    updateBreadcrumb();
    applyLayout();
    buildOutline(state.outline);
    updateEmpty();
  });

  const ro = new ResizeObserver(() => editor && editor.refresh());
  ro.observe($('editor-host'));
  window.addEventListener('resize', () => {
    editor && editor.refresh();
    hideStatsPopover();
  });

  // 拖入文件（图片落在编辑区时自动拷贝至 assets/ 并插入 Markdown 引用，避免当文本打开报错）
  try {
    getCurrentWebview().onDragDropEvent(async (event) => {
      if (event.payload.type !== 'drop') return;
      const paths = event.payload.paths || [];
      const pos = event.payload.position;
      if (chat && chat.isOpen() && pos) {
        const r = chat.contextRect();
        if (pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom) {
          await chat.addPaths(paths);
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
          await openPath(p);
        }
      }
    });
  } catch (_) {}

  listen('menu-action', (e) => handleMenuAction(String(e.payload || '')));
  listen('open-files', async (e) => {
    for (const p of e.payload || []) await openPath(p);
  });

  let fsTimer = null;
  listen('fs-changed', () => {
    clearTimeout(fsTimer);
    fsTimer = setTimeout(async () => {
      if (state.workspace) tree.refresh();
      if (quickopen) quickopen.invalidate();
      await checkExternalChanges();
      if (knowledgeService) knowledgeService.syncWorkspaceChanges();
    }, 350);
  });

  await restoreSession();

  const args = await ipc.getCliArgs().catch(() => []);
  for (const a of args) await openPath(a);

  if (!state.tabs.length && !localStorage.getItem('lame.welcomed')) {
    localStorage.setItem('lame.welcomed', '1');
    try {
      const bundled = await ipc.readBundledFile('welcome.md');
      // 保持 path: null（未绑定），避免 ⌘S 尝试覆盖只读应用包资源
      const tab = createTab({ path: null, name: 'welcome.md', doc: bundled.content, isWelcome: true });
      await activateTab(tab.id);
    } catch (e) {
      console.warn('内置示例文档未能打开', e);
    }
  }

  document.body.classList.remove('booting');
  try {
    await ipc.getCurrentWindow().show();
  } catch (_) {}

  if (!state.tabs.length) updateStatusbar();
  updateEmpty();
}

async function checkExternalChanges() {
  for (const tab of state.tabs.slice()) {
    if (!tab.path) continue;
    const meta = await ipc.fileMeta(tab.path).catch(() => null);
    if (!meta) continue;
    if (meta.mtime === tab.mtime) continue;
    if (tab.dirty) {
      // P0 修复：脏标签绝不覆盖 tab.mtime，防止 autoSaveTab 冲突守卫失效并覆盖外部修改
      if (tab.warnedExternalMtime !== meta.mtime) {
        tab.warnedExternalMtime = meta.mtime;
        ui.toast(tr('main.externalModified', { n: tab.name }), { error: true, duration: 3200 });
      }
      continue;
    }
    try {
      const content = await ipc.readFile(tab.path);
      // P0 修复：异步读取后再次校验标签仍在且未被用户开始编辑，杜绝覆盖新键入内容
      if (!state.tabs.includes(tab)) continue;
      if (tab.dirty) {
        if (tab.warnedExternalMtime !== meta.mtime) {
          tab.warnedExternalMtime = meta.mtime;
          ui.toast(tr('main.externalModified', { n: tab.name }), { error: true, duration: 3200 });
        }
        continue;
      }
      tab.doc = content;
      tab.savedDoc = content;
      tab.mtime = meta.mtime;
      tab.warnedExternalMtime = 0;
      editor.reloadTab(tab.id, content);
      if (tab.id === state.activeId) {
        scheduleRender(true);
        updateStatusbar();
      }
      ui.toast(tr('main.reloaded', { n: tab.name }));
    } catch (_) {}
  }
}

/** 点预览/实时渲染里的复选框，单行定向回写 [ ] / [x]（保留撤销历史与滚动位置，修复 B11）。 */
function toggleTask(line, checked) {
  const tab = activeTab();
  if (!tab || !line) return;
  if (editor && typeof editor.toggleTaskLine === 'function') {
    editor.toggleTaskLine(line, checked);
    return;
  }
  const idx = line - 1;
  const orig = editor.cm.getLine(idx);
  if (orig == null) return;
  const next = checked ? orig.replace(/\[(\s*)\]/, '[x]') : orig.replace(/\[[xX]\]/, '[ ]');
  if (next === orig) return;
  editor.cm.replaceRange(next, { line: idx, ch: 0 }, { line: idx, ch: orig.length });
}

boot().catch((e) => {
  console.error('启动失败', e);
  document.body.classList.remove('booting');
  ui.toast(tr('main.bootFail') + (e && e.message ? e.message : e), { error: true, duration: 5000 });
});
