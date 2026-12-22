// 主题解析与应用、字体、视图/分屏/专注/打字机布局、设置偏好联动与分隔条拖拽。
import { prefs, savePrefs } from '../store.js';
import { getScheme } from '../color-schemes.js';
import { themeVars, getPreset, tokensFromColors, resolveParams, schemeTone, ED_VAR_KEYS } from '../theme-presets.js';
import * as ui from '../ui.js';
import { t as tr, locale as uiLocale, setLocale } from '../i18n.js';

export function createThemeLayout(ctx) {
  const { state, refs, $, trOr, activeTab } = ctx;

  function resolveActiveTheme() {
    const id = (prefs.theme && prefs.theme.active) || 'ink';
    const preset = getPreset(id);
    if (preset) return { id, tokens: preset.tokens, tone: preset.tone };
    const scheme = getScheme(id);
    if (scheme) {
      const tone = schemeTone(scheme);
      return { id, tone, tokens: tokensFromColors(scheme.colors, tone, scheme.roles), schemeParams: scheme.params };
    }
    const ink = getPreset('ink');
    return { id: 'ink', tokens: ink.tokens, tone: ink.tone };
  }

  function resolvedMode() {
    return resolveActiveTheme().tone;
  }

  function applyThemeStudio(root, active = resolveActiveTheme()) {
    const params = resolveParams(prefs.theme, active.id, active.schemeParams);
    const vars = themeVars(active.tokens, active.tone, params);
    for (const key of ED_VAR_KEYS) if (!(key in vars)) root.style.removeProperty(key);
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
    applyThemeStudio(root, active);
    updateThemeToggleIcon(mode);

    const hlLight = $('hljs-light');
    const hlDark = $('hljs-dark');
    if (hlLight) hlLight.disabled = mode === 'dark';
    if (hlDark) hlDark.disabled = mode !== 'dark';

    if (modeChanged || schemeChanged) {
      if (refs.editor) refs.editor.redecorate();
      if (refs.preview && activeTab()) {
        if (prefs.viewMode === 'split') {
          if (typeof refs.preview.refreshTheme === 'function') refs.preview.refreshTheme();
          else if (typeof refs.preview.refreshMermaidTheme === 'function') refs.preview.refreshMermaidTheme(mode === 'dark');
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
    const candTone = preset ? preset.tone : scheme && schemeTone(scheme);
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
    if (refs.editor) refs.editor.refresh();
  }

  function syncModeButtons() {
    const mode = prefs.viewMode;
    const isV = prefs.splitDir === 'v';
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
        if (m === 'split') {
          btn.dataset.splitDir = isV ? 'v' : 'h';
          const use = btn.querySelector('use');
          if (use) use.setAttribute('href', isV ? '#i-split-v' : '#i-split');
          const tip = mode === 'split'
            ? tr(isV ? 'tb.splitActiveV' : 'tb.splitActiveH')
            : tr(isV ? 'tb.splitV' : 'tb.splitH');
          btn.title = tip;
          btn.setAttribute('aria-label', tip);
        }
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
    $('sb-wrap')?.classList.toggle('on', !!prefs.lineWrap);

    const autoSaveBtn = $('sb-autosave');
    if (autoSaveBtn) {
      autoSaveBtn.classList.toggle('on', !!prefs.autoSave);
      autoSaveBtn.textContent = trOr(
        prefs.autoSave ? 'status.autoSaveOn' : 'status.autoSaveOff',
        prefs.autoSave ? '自动保存：开' : '自动保存：关'
      );
    }

    if (refs.editor) {
      refs.editor.setWrap(prefs.lineWrap);
      refs.editor.setLineNumbers(prefs.lineNumbers);
      refs.editor.setWysiwyg(prefs.viewMode === 'preview');
      refs.editor.setTypewriterMode(!!prefs.typewriterMode);
      refs.editor.setSoftBreaks(!!prefs.softBreaks);
    }
    if (prefs.viewMode === 'split') {
      const tab = activeTab();
      if (tab && (state.previewStale || state.previewTabId !== tab.id)) {
        ctx.scheduleRender(true);
      } else {
        ctx.scheduleRender(false);
      }
    } else {
      if (refs.preview) refs.preview.highlightCursorLine(0);
      const tab = activeTab();
      if (tab) {
        ctx.buildOutline(ctx.extractOutlineFromDoc(tab.doc));
        ctx.highlightOutline(state.cursorLine);
      }
    }

    ctx.updateBreadcrumb();
    setTimeout(() => refs.editor && refs.editor.refresh(), 30);
  }

  function toggleTypewriterMode(force) {
    const next = typeof force === 'boolean' ? force : !prefs.typewriterMode;
    prefs.typewriterMode = next;
    savePrefs();
    if (refs.editor) refs.editor.setTypewriterMode(next);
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
      ctx.hideStatsPopover();
    } else if (state.preZenLayout) {
      prefs.sidebarVisible = state.preZenLayout.sidebarVisible;
      prefs.chatVisible = state.preZenLayout.chatVisible;
      state.preZenLayout = null;
    }
    applyLayout();
    refs.editor && refs.editor.focus();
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
    ui.toast(tr(prefs.splitDir === 'v' ? 'tb.switchedSplitV' : 'tb.switchedSplitH'), { duration: 1400 });
  }

  function toggleSidebar() {
    prefs.sidebarVisible = !prefs.sidebarVisible;
    savePrefs();
    applyLayout();
  }

  function selectPane(name, { show = true } = {}) {
    prefs.sidebarPane = name;
    if (show) prefs.sidebarVisible = true;
    savePrefs();
    document.querySelectorAll('.side-tab').forEach((b) => b.classList.toggle('active', b.dataset.pane === name));
    document.querySelectorAll('.side-body .pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
    applyLayout();
  }

  function openSettings(opts) {
    $('settings').classList.remove('hidden');
    refs.settings.open(opts);
  }

  function onPrefChange(key, value) {
    if (key === '__reset__') {
      if (uiLocale() !== prefs.language) setLocale(prefs.language).catch(error => ui.toast(String(error), { error: true }));
      applyTheme();
      applyFonts();
      applyLayout();
      if (refs.editor) {
        refs.editor.setAutoPairs(prefs.autoPairs !== false);
        refs.editor.setSpellcheck(!!prefs.spellcheck);
        refs.editor.setTypewriterMode(!!prefs.typewriterMode);
        refs.editor.setSoftBreaks(!!prefs.softBreaks);
      }
      if (refs.tree) refs.tree.refresh();
      ctx.scheduleRender(true);
      return;
    }
    if (key === 'theme') {
      applyTheme();
    } else if (['editorFont', 'editorSize', 'previewFont', 'previewSize', 'codeFont', 'codeSize'].includes(key)) {
      applyFonts();
    } else if (['viewMode', 'splitDir', 'sidebarVisible', 'showBreadcrumb', 'lineWrap', 'lineNumbers'].includes(key)) {
      applyLayout();
    } else if (key === 'autoPairs') {
      refs.editor.setAutoPairs(value);
    } else if (key === 'typewriterMode') {
      refs.editor.setTypewriterMode(value);
    } else if (key === 'autoSave') {
      if (!value) {
        ctx.cancelAllAutoSaves();
      } else {
        ctx.scheduleAutoSave();
      }
      applyLayout();
    } else if (key === 'spellcheck') {
      refs.editor.setSpellcheck(value);
    } else if (key === 'softBreaks') {
      refs.editor.setSoftBreaks(value);
      ctx.scheduleRender(true);
    } else if (key === 'showHiddenFiles') {
      if (refs.tree) refs.tree.refresh();
      if (refs.quickopen) refs.quickopen.invalidate();
    }
  }

  function setupSplitters() {
    ui.dragSplitter($('splitter-side'), {
      onMove: (x) => {
        const w = Math.max(170, Math.min(460, x));
        prefs.sidebarWidth = w;
        document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
        refs.editor.refresh();
      },
      onEnd: () => savePrefs(),
    });

    ui.dragSplitter($('splitter-chat'), {
      onMove: (x) => {
        const w = Math.max(300, Math.min(720, window.innerWidth - x));
        prefs.chatWidth = w;
        document.documentElement.style.setProperty('--chat-w', `${w}px`);
        if (refs.editor) refs.editor.refresh();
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
        refs.editor.refresh();
      },
      onEnd: () => savePrefs(),
    });

    const ro = new ResizeObserver(() => refs.editor && refs.editor.refresh());
    ro.observe($('editor-host'));
    window.addEventListener('resize', () => {
      refs.editor && refs.editor.refresh();
      ctx.hideStatsPopover();
    });
  }

  return {
    resolveActiveTheme,
    resolvedMode,
    applyThemeStudio,
    updateThemeToggleIcon,
    applyTheme,
    toggleLightDarkTheme,
    applyFonts,
    syncModeButtons,
    applyLayout,
    toggleTypewriterMode,
    toggleZenMode,
    setViewMode,
    switchSplitDir,
    toggleSidebar,
    selectPane,
    openSettings,
    onPrefChange,
    setupSplitters,
  };
}
