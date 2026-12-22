// 上下文菜单、命令面板清单、原生菜单动作分发、标签/工作区菜单与全局快捷键。
import * as ipc from '../ipc.js';
import { prefs, savePrefs, session, getRecentWorkspaces } from '../store.js';
import { PRESETS } from '../theme-presets.js';
import * as exporters from '../exporters.js';
import * as ui from '../ui.js';
import { t as tr } from '../i18n.js';

export function createMenusShortcuts(ctx) {
  const {
    state,
    refs,
    $,
    basename,
    trOr,
    shortenParent,
    isImeComposing,
    activeTab,
    isMac,
    fmtShortcut,
    samePath,
  } = ctx;

  const reportActionError = error => ui.toast(ipc.describeError(error), { error: true });

  /* ================================================================= 上下文菜单 */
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
              onClick: () => ctx.askAgentAboutSelection(),
            },
            {
              label: trOr('edit.agentEdit', 'Agent 模板编辑'),
              hint: fmtShortcut('⌘J', 'Ctrl+J'),
              onClick: () => refs.chat && refs.chat.openEditor('polish', { source: 'selection' }),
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
          onClick: () => ctx.setWorkspace(dir),
        });
      }
      items.push({ sep: true });
    }
    items.push({
      label: trOr('ws.openOther', '打开其他文件夹…'),
      onClick: () => ctx.pickFolderAndOpen(),
    });
    ui.showMenu(target, items);
  }

  /* ================================================================= 命令面板清单 */
  function buildPaletteCommands() {
    const path = activeTab()?.path;
    const actions = ctx.pathActions;
    const pathCommand = (id, label, run) => ({
      id: 'path.' + id, label, category: tr('side.files'),
      keywords: 'path ' + id, run: () => Promise.resolve().then(run).catch(reportActionError),
    });
    const cmds = [
      ...(path ? [
        pathCommand('copyRelative', tr('paths.relative'), () => actions.copyRelativePath(path)),
        pathCommand('copyMarkdownLink', tr('paths.markdown'), () => actions.copyMarkdownLink(path)),
        pathCommand('moveCurrent', tr('paths.moveTo'), () => actions.openMoveDialog({ path, name: basename(path), is_dir: false })),
        pathCommand('attachAgent', tr('paths.attach'), () => actions.attachToAgent(path)),
        pathCommand('addToKb', tr('paths.add'), () => ui.showMenu($('btn-cmd-palette'), actions.buildAddToKbItems(path, false))),
      ] : []),
      { id: 'file.new', category: tr('side.files'), label: tr('menu.new'), hint: fmtShortcut('⌘N', 'Ctrl+N'), keywords: 'new file create', run: () => ctx.newFile() },
      { id: 'tpl.open', category: tr('side.files'), label: tr('tplCenter.cmdOpen'), hint: fmtShortcut('⇧⌘M', 'Ctrl+Shift+M'), keywords: 'template center new from template 模板 模板中心 新建', run: () => ctx.openTemplates({ mode: 'browse' }) },
      { id: 'tpl.saveCurrent', category: tr('side.files'), label: tr('tplCenter.cmdSaveCurrent'), keywords: 'save current document as template 存为模板 保存模板', run: () => ctx.openTemplates({ mode: 'save-current' }) },
      { id: 'file.open', category: tr('side.files'), label: tr('menu.openFile'), hint: fmtShortcut('⌘O', 'Ctrl+O'), keywords: 'open file', run: () => ctx.pickAndOpen() },
      { id: 'file.folder', category: tr('side.files'), label: tr('menu.openFolder'), keywords: 'folder workspace open', run: () => ctx.pickFolderAndOpen() },
      { id: 'file.save', category: tr('side.files'), label: tr('menu.save'), hint: fmtShortcut('⌘S', 'Ctrl+S'), keywords: 'save', run: () => ctx.saveTab() },
      { id: 'file.saveAs', category: tr('side.files'), label: tr('menu.saveAs'), hint: fmtShortcut('⇧⌘S', 'Ctrl+Shift+S'), keywords: 'save as', run: () => ctx.saveTab(activeTab(), { as: true }) },
      { id: 'tab.close', category: tr('side.files'), label: tr('tab.close'), hint: fmtShortcut('⌘W', 'Ctrl+W'), keywords: 'close tab', run: () => state.activeId && ctx.closeTab(state.activeId) },
      { id: 'tab.reopen', category: tr('side.files'), label: trOr('tab.reopenClosed', '重新打开关闭的标签'), hint: fmtShortcut('⇧⌘T', 'Ctrl+Shift+T'), keywords: 'reopen undo close tab', run: () => ctx.reopenClosedTab() },
      { id: 'view.editor', category: tr('set.appearance'), label: tr('tb.editor'), hint: fmtShortcut('⌥⌘1', 'Ctrl+Alt+1'), keywords: 'source editor mode', run: () => ctx.setViewMode('editor') },
      { id: 'view.split', category: tr('set.appearance'), label: tr('tb.split'), hint: fmtShortcut('⌥⌘2', 'Ctrl+Alt+2'), keywords: 'split view mode', run: () => ctx.setViewMode('split') },
      { id: 'view.preview', category: tr('set.appearance'), label: tr('tb.preview'), hint: fmtShortcut('⌥⌘3', 'Ctrl+Alt+3'), keywords: 'preview wysiwyg mode', run: () => ctx.setViewMode('preview') },
      { id: 'view.splitDir', category: tr('set.appearance'), label: tr('set.splitDefault'), hint: fmtShortcut('⌘\\', 'Ctrl+\\'), keywords: 'horizontal vertical split direction', run: () => ctx.switchSplitDir() },
      { id: 'view.sidebar', category: tr('set.appearance'), label: trOr('tb.sidebar', '切换侧栏'), hint: fmtShortcut('⇧⌘B', 'Ctrl+Shift+B'), keywords: 'sidebar toggle', run: () => ctx.toggleSidebar() },
      { id: 'view.zen', category: tr('set.appearance'), label: trOr('tb.zen', '专注模式'), hint: fmtShortcut('⇧⌘↵', 'F11'), keywords: 'zen focus mode distraction free', run: () => ctx.toggleZenMode() },
      { id: 'view.themeToggle', category: tr('set.theme'), label: trOr('tb.themeToggle', '切换明暗主题'), keywords: 'dark light theme mode toggle', run: () => ctx.toggleLightDarkTheme() },
      { id: 'view.breadcrumb', category: tr('set.editor'), label: trOr('set.showBreadcrumb', '显示文档路径栏'), keywords: 'breadcrumb path header', run: () => { prefs.showBreadcrumb = prefs.showBreadcrumb === false; savePrefs(); ctx.applyLayout(); } },
      { id: 'view.wrap', category: tr('set.editor'), label: tr('set.lineWrap'), keywords: 'word wrap', run: () => { prefs.lineWrap = !prefs.lineWrap; savePrefs(); ctx.applyLayout(); } },
      { id: 'view.lineNumbers', category: tr('set.editor'), label: tr('set.lineNumbers'), keywords: 'line numbers gutter', run: () => { prefs.lineNumbers = !prefs.lineNumbers; savePrefs(); ctx.applyLayout(); } },
      { id: 'view.typewriter', category: tr('set.editor'), label: trOr('cmd.typewriterMode', '打字机居中模式'), keywords: 'typewriter center scroll focus', run: () => ctx.toggleTypewriterMode() },
      { id: 'view.autoSave', category: tr('set.editor'), label: tr('set.autoSave'), keywords: 'autosave', run: () => { prefs.autoSave = !prefs.autoSave; savePrefs(); ctx.onPrefChange('autoSave', prefs.autoSave); ctx.applyLayout(); } },
      { id: 'table.insert', category: tr('set.editor'), label: trOr('cmd.insertTable', '插入表格'), keywords: 'table insert markdown grid', run: () => refs.editor && refs.editor.actions && refs.editor.actions.insertTable && refs.editor.actions.insertTable() },
      {
        id: 'table.format',
        category: tr('set.editor'),
        label: trOr('cmd.formatTable', '格式化当前表格'),
        keywords: 'table format align markdown',
        run: () => {
          if (!refs.editor || !refs.editor.actions || !refs.editor.actions.formatTable || !refs.editor.actions.formatTable()) {
            ui.toast(trOr('table.noTable', '光标不在 Markdown 表格内'));
          } else {
            ui.toast(trOr('table.formatted', '表格已对齐格式化'));
          }
        },
      },
      { id: 'ws.switch', category: tr('side.files'), label: trOr('cmd.switchWorkspace', '切换工作区'), keywords: 'switch workspace folder recent', run: () => openWorkspaceMenu($('workspace-name') || $('btn-cmd-palette')) },
      { id: 'nav.find', category: tr('side.search'), label: tr('find.title') !== 'find.title' ? tr('find.title') : '查找', hint: fmtShortcut('⌘F', 'Ctrl+F'), keywords: 'find search in document', run: () => refs.findByCtl && refs.findByCtl.open(false) },
      { id: 'nav.replace', category: tr('side.search'), label: trOr('find.toggleReplace', '查找并替换'), hint: fmtShortcut('⌥⌘F', 'Ctrl+H'), keywords: 'replace find', run: () => refs.findByCtl && refs.findByCtl.open(true) },
      { id: 'nav.searchWs', category: tr('side.search'), label: tr('side.workspaceSearch'), hint: fmtShortcut('⇧⌘F', 'Ctrl+Shift+F'), keywords: 'workspace grep search', run: () => { ctx.selectPane('search'); refs.search.focus(); } },
      { id: 'nav.outline', category: tr('side.outline'), label: tr('side.outline'), hint: fmtShortcut('⇧⌘O', 'Ctrl+Shift+O'), keywords: 'headings outline toc', run: () => refs.quickopen && refs.quickopen.open('@') },
      { id: 'nav.gotoLine', category: tr('side.outline'), label: trOr('cmd.lineShort', '跳转到行'), hint: 'Ctrl+G', keywords: 'goto line number', run: () => refs.quickopen && refs.quickopen.open(':') },
      { id: 'nav.kb', category: tr('kb.title'), label: tr('kb.title'), hint: fmtShortcut('⇧⌘K', 'Ctrl+Shift+K'), keywords: 'knowledge base rag', run: () => ctx.selectPane('knowledge') },
      { id: 'ai.chat', category: 'Agent', label: tr('tb.chat'), hint: fmtShortcut('⌘L', 'Ctrl+L'), keywords: 'agent chat ai panel', run: () => refs.chat && refs.chat.toggle() },
      { id: 'auto.open', category: 'Agent', label: tr('auto.open'), keywords: 'automation workflow rules auto 自动化 规则 流程', run: () => refs.chat.openAutomations() },
      { id: 'ai.edit', category: 'Agent', label: tr('menu.chatTemplate'), hint: fmtShortcut('⌘J', 'Ctrl+J'), keywords: 'agent edit polish translate', run: () => refs.chat && refs.chat.openEditor(null, { source: 'shortcut' }) },
      { id: 'ai.askSel', category: 'Agent', label: trOr('edit.askAgent', '发给 Agent 对话'), hint: fmtShortcut('⇧⌘L', 'Ctrl+Shift+L'), keywords: 'ask agent selection', run: () => ctx.askAgentAboutSelection() },
      { id: 'doc.history', category: tr('side.files'), label: tr('menu.history'), hint: fmtShortcut('⌥⌘Y', 'Ctrl+Alt+H'), keywords: 'version history git', run: () => refs.historyPanel && refs.historyPanel.open() },
      { id: 'exp.html', category: tr('menu.export'), label: tr('menu.exportHtml'), hint: fmtShortcut('⇧⌘E', 'Ctrl+Shift+E'), keywords: 'export html', run: () => ctx.doExport('html') },
      { id: 'exp.png', category: tr('menu.export'), label: tr('menu.exportPng'), keywords: 'export png image', run: () => ctx.doExport('png') },
      { id: 'exp.pdf', category: tr('menu.export'), label: tr('menu.exportPdf'), keywords: 'export pdf', run: () => ctx.doExport('pdf') },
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
      { id: 'safety.recovery', category: tr('safety.title'), label: tr('safety.recovery'), keywords: 'recover drafts', run: () => ctx.safety.view().catch(reportActionError) },
      { id: 'safety.exportDiag', category: tr('safety.title'), label: tr('safety.exportDiag'), keywords: 'export diagnostics logs', run: () => ctx.safety.exportReport().catch(reportActionError) },
      { id: 'app.settings', category: tr('menu.settings'), label: tr('menu.settings'), hint: fmtShortcut('⌘,', 'Ctrl+,'), keywords: 'settings preferences', run: () => ctx.openSettings() },
      { id: 'app.checkUpdates', category: tr('menu.settings'), label: tr('upd.checkBtn'), keywords: 'update version upgrade release 检查更新 升级 版本', run: () => ctx.updater?.checkNow({ manual: true }) },
      { id: 'app.devtools', category: tr('menu.settings'), label: tr('menu.devtools'), keywords: 'devtools inspect', run: () => ipc.openDevtools().catch(reportActionError) },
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
        run: () => ctx.setWorkspace(dir),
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
          ctx.applyTheme();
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
    const cm = refs.editor && refs.editor.cm;
    switch (id) {
      case 'file.new': return ctx.newFile();
      case 'file.open': return ctx.pickAndOpen();
      case 'file.open_folder': return ctx.pickFolderAndOpen();
      case 'file.save': return ctx.saveTab();
      case 'file.save_as': return ctx.saveTab(activeTab(), { as: true });
      case 'file.export_html': return ctx.doExport('html');
      case 'file.export_png': return ctx.doExport('png');
      case 'file.export_pdf': return ctx.doExport('pdf');
      case 'file.close': return state.activeId && ctx.closeTab(state.activeId);
      case 'app.check_updates': return ctx.updater?.checkNow({ manual: true });
      case 'app.quit': return ctx.requestAppExit({ quit: true });
      case 'edit.undo': return cm && cm.execCommand('undo');
      case 'edit.redo': return cm && cm.execCommand('redo');
      case 'edit.cut': return cm && navigator.clipboard.writeText(cm.getSelection()).then(() => cm.replaceSelection(''));
      case 'edit.copy': return cm && navigator.clipboard.writeText(cm.getSelection());
      case 'edit.paste': return cm && navigator.clipboard.readText().then((t) => cm.replaceSelection(t)).catch(reportActionError);
      case 'edit.select_all': return cm && cm.execCommand('selectAll');
      case 'edit.find': return refs.findByCtl && refs.findByCtl.open(false);
      case 'edit.find_in_files': ctx.selectPane('search'); if (refs.search) refs.search.focus(); return undefined;
      case 'edit.settings': return ctx.openSettings();
      case 'view.editor': return ctx.setViewMode('editor');
      case 'view.split': return ctx.setViewMode('split');
      case 'view.preview': return ctx.setViewMode('preview');
      case 'view.typewriter': return ctx.toggleTypewriterMode();
      case 'view.sidebar': return ctx.toggleSidebar();
      case 'view.outline': return ctx.selectPane('outline');
      case 'view.devtools': return ipc.openDevtools().catch(reportActionError);
      case 'help.shortcuts': return ctx.openSettings({ section: 'about' });
      default: return undefined;
    }
  }

  function openMoreMenu() {
    const anchor = $('btn-menu');
    ui.showMenu(anchor, [
      { label: tr('menu.new'), hint: fmtShortcut('⌘N', 'Ctrl+N'), onClick: () => ctx.newFile() },
      { label: tr('tplCenter.cmdOpen'), hint: fmtShortcut('⇧⌘M', 'Ctrl+Shift+M'), onClick: () => ctx.openTemplates({ mode: 'browse' }) },
      { label: tr('tplCenter.cmdSaveCurrent'), disabled: !activeTab(), onClick: () => ctx.openTemplates({ mode: 'save-current' }) },
      { label: tr('menu.openFile'), hint: fmtShortcut('⌘O', 'Ctrl+O'), onClick: () => ctx.pickAndOpen() },
      { label: tr('menu.openFolder'), onClick: () => ctx.pickFolderAndOpen() },
      { label: trOr('tb.cmdPalette', '命令面板'), hint: fmtShortcut('⇧⌘P', 'Ctrl+Shift+P'), onClick: () => refs.quickopen.open('>') },
      { label: tr('menu.chatTemplate'), hint: fmtShortcut('⌘J', 'Ctrl+J'), onClick: () => refs.chat && refs.chat.openEditor(null, { source: 'shortcut' }) },
      { sep: true },
      { label: tr('menu.save'), hint: fmtShortcut('⌘S', 'Ctrl+S'), onClick: () => ctx.saveTab() },
      { label: tr('menu.saveAs'), hint: fmtShortcut('⇧⌘S', 'Ctrl+Shift+S'), onClick: () => ctx.saveTab(activeTab(), { as: true }) },
      { label: tr('menu.history'), hint: fmtShortcut('⌥⌘Y', 'Ctrl+Alt+H'), onClick: () => refs.historyPanel && refs.historyPanel.open() },
      { sep: true },
      { label: trOr('cmd.typewriterMode', '打字机居中模式'), checked: !!prefs.typewriterMode, onClick: () => ctx.toggleTypewriterMode() },
      { label: trOr('cmd.insertTable', '插入表格'), onClick: () => refs.editor && refs.editor.actions && refs.editor.actions.insertTable && refs.editor.actions.insertTable() },
      { sep: true },
      { title: tr('menu.export') },
      { label: tr('menu.exportHtml'), onClick: () => ctx.doExport('html') },
      { label: tr('menu.exportPng'), onClick: () => ctx.doExport('png') },
      { label: tr('menu.exportPdf'), onClick: () => ctx.doExport('pdf') },
      {
        label: tr('menu.copyRich'),
        onClick: () => {
          const tab = activeTab();
          exporters.copyRichHTML($('preview'), tab ? { markdown: tab.doc, docPath: tab.path, softBreaks: !!prefs.softBreaks } : {});
        },
      },
      { sep: true },
      { label: tr('menu.settings'), hint: fmtShortcut('⌘,', 'Ctrl+,'), onClick: () => ctx.openSettings() },
      {
        label: ctx.updater?.getState()?.info?.available
          ? tr('upd.availableMenu', { v: ctx.updater.getState().info.tag || `v${ctx.updater.getState().info.latestVersion}` })
          : tr('upd.checkBtn'),
        onClick: () => ctx.updater?.checkNow({ manual: true }),
      },
      { label: tr('menu.quickOpen'), hint: fmtShortcut('⌘P', 'Ctrl+P'), onClick: () => refs.quickopen.open('') },
      { sep: true },
      { label: tr('menu.devtools'), onClick: () => ipc.openDevtools().catch(reportActionError) },
      { label: tr('menu.quit'), danger: true, onClick: () => ctx.requestAppExit({ quit: true }) },
    ]);
  }

  function tabMenu(tab, x, y) {
    const idx = state.tabs.findIndex((t) => t.id === tab.id);
    const hasRight = idx >= 0 && idx < state.tabs.length - 1;
    const hasClosed = Array.isArray(session.closedTabs) && session.closedTabs.length > 0;

    ui.showContextMenu(x, y, [
      { label: tr('tab.close'), hint: fmtShortcut('⌘W', 'Ctrl+W'), onClick: () => ctx.closeTab(tab.id) },
      {
        label: tr('tab.closeOthers'),
        disabled: state.tabs.length <= 1,
        onClick: () => ctx.closeMultipleTabs(state.tabs.filter((t) => t.id !== tab.id), tab.id),
      },
      {
        label: trOr('tab.closeRight', '关闭右侧标签'),
        disabled: !hasRight,
        onClick: () => ctx.closeMultipleTabs(state.tabs.slice(idx + 1), tab.id),
      },
      {
        label: trOr('tab.closeAll', '关闭全部标签'),
        onClick: () => ctx.closeMultipleTabs(state.tabs),
      },
      { sep: true },
      {
        label: trOr('tab.reopenClosed', '重新打开关闭的标签'),
        hint: fmtShortcut('⇧⌘T', 'Ctrl+Shift+T'),
        disabled: !hasClosed,
        onClick: () => ctx.reopenClosedTab(),
      },
      ...(tab.path ? [{ sep: true }, ...ctx.pathActions.menuItems({ path: tab.path, name: tab.name, is_dir: false })] : []),
    ]);
  }

  /* ================================================================= 快捷键 */
  function isBlockingModalOpen() {
    if (document.querySelector('dialog[open]')) return 'dialog';
    const modalIds = ['settings', 'templates-modal', 'skills-dialog', 'apply-dialog', 'ai-dialog', 'history-dialog'];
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
      if (isImeComposing(e) || document.querySelector('dialog.safety-modal[open], dialog.update-modal[open]')) return;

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
      if (refs.quickopen.isOpen()) {
        if (mod(e) && !e.altKey && (k === 'p' || (e.shiftKey && k === 'o'))) {
          e.preventDefault();
          const wantPrefix = e.shiftKey ? (k === 'o' ? '@' : '>') : '';
          const qInput = $('quickopen-input');
          const curVal = qInput ? qInput.value : '';
          const curPrefix = curVal.startsWith('>') ? '>' : curVal.startsWith('@') ? '@' : curVal.startsWith(':') ? ':' : '';
          if (curPrefix === wantPrefix && typeof refs.quickopen.close === 'function') refs.quickopen.close();
          else refs.quickopen.open(wantPrefix);
        }
        return;
      }
      if (isBlockingModalOpen()) return;

      // 独立功能键（无修饰符）
      if (e.key === 'F1') {
        e.preventDefault();
        refs.quickopen.open('>');
        return;
      }
      if (e.key === 'F3' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (refs.findByCtl && refs.findByCtl.isOpen()) {
          e.preventDefault();
          if (e.shiftKey) refs.findByCtl.prev();
          else refs.findByCtl.next();
        }
        return;
      }
      if (e.key === 'F11' && !isMac()) {
        e.preventDefault();
        ctx.toggleZenMode();
        return;
      }

      // Ctrl+Tab / Ctrl+Shift+Tab（全平台通用切标签）
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
        e.preventDefault();
        ctx.switchTabByOffset(e.shiftKey ? -1 : 1);
        return;
      }

      // Ctrl+G（全平台安全 Go to Line，不与 macOS ⌘G Find Next 冲突）
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && k === 'g') {
        e.preventDefault();
        refs.quickopen.open(':');
        return;
      }

      // Win/Linux Find & Replace (Ctrl+H) — macOS 上 ⌘H 为系统隐藏，绝不劫持
      if (!isMac() && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && k === 'h') {
        e.preventDefault();
        if (activeTab()) refs.findByCtl.open(true);
        return;
      }

      const inField = focusInTextField();
      const editorFocused = isEditorFocusedForFormatting();

      // Mod + Alt 组合（用 e.code 兜底：macOS 按住 Option 时 e.key 会变成 ƒ/¥/¡ 等特殊字符）
      if (mod(e) && e.altKey && !e.shiftKey) {
        if (e.code === 'Digit1' || k === '1') { e.preventDefault(); ctx.setViewMode('editor'); return; }
        if (e.code === 'Digit2' || k === '2') { e.preventDefault(); ctx.setViewMode('split'); return; }
        if (e.code === 'Digit3' || k === '3') { e.preventDefault(); ctx.setViewMode('preview'); return; }
        if (e.code === 'KeyF' || k === 'f') { e.preventDefault(); if (activeTab()) refs.findByCtl.open(true); return; }
        if (e.code === 'KeyY' || k === 'y' || (!isMac() && (e.code === 'KeyH' || k === 'h'))) {
          e.preventDefault();
          if (refs.historyPanel) refs.historyPanel.open();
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
            ctx.applyFonts();
            return;
          }
        }
        if (k === 'p') { e.preventDefault(); refs.quickopen.open('>'); return; }
        if (k === 'o') { e.preventDefault(); refs.quickopen.open('@'); return; }
        if (k === 's') { e.preventDefault(); ctx.saveTab(activeTab(), { as: true }); return; }
        if (k === 't') { e.preventDefault(); ctx.reopenClosedTab(); return; }
        if (k === 'b') {
          e.preventDefault();
          if (state.zenMode) ctx.toggleZenMode(false);
          ctx.toggleSidebar();
          return;
        }
        if (e.key === 'Enter') { e.preventDefault(); ctx.toggleZenMode(); return; }
        if (k === 'f') {
          e.preventDefault();
          if (state.zenMode) ctx.toggleZenMode(false);
          ctx.selectPane('search');
          refs.search.focus();
          return;
        }
        if (k === 'k') {
          e.preventDefault();
          if (state.zenMode) ctx.toggleZenMode(false);
          ctx.selectPane('knowledge');
          return;
        }
        if (k === 'e') { e.preventDefault(); ctx.doExport('html'); return; }
        if (k === 'm') { e.preventDefault(); ctx.openTemplates({ mode: 'browse' }); return; }
        if (e.key === '[' || e.code === 'BracketLeft') { e.preventDefault(); ctx.switchTabByOffset(-1); return; }
        if (e.key === ']' || e.code === 'BracketRight') { e.preventDefault(); ctx.switchTabByOffset(1); return; }
        if (isMac() && k === 'g' && refs.findByCtl && refs.findByCtl.isOpen()) {
          e.preventDefault();
          refs.findByCtl.prev();
          return;
        }
        // 编辑区专属 Mod+Shift 快捷键（仅编辑器聚焦时触发，避免在预览/侧栏/空态误改隐藏编辑器）
        if (editorFocused) {
          if (k === 'x' && refs.editor.actions.strike) { e.preventDefault(); refs.editor.actions.strike(); return; }
        }
        if (!inField && k === 'l') { e.preventDefault(); ctx.askAgentAboutSelection(); return; }
        return;
      }

      // Mod 单修饰符组合
      if (mod(e) && !e.shiftKey && !e.altKey) {
        switch (k) {
          case 'n': e.preventDefault(); ctx.newFile(); return;
          case 'o': e.preventDefault(); ctx.pickAndOpen(); return;
          case 's': e.preventDefault(); ctx.saveTab(); return;
          case 'w': e.preventDefault(); if (state.activeId) ctx.closeTab(state.activeId); return;
          case 'p': e.preventDefault(); refs.quickopen.open(''); return;
          case 'f': e.preventDefault(); if (activeTab()) refs.findByCtl.open(false); return;
          case ',': e.preventDefault(); ctx.openSettings(); return;
          case 'l':
            e.preventDefault();
            if (state.zenMode) ctx.toggleZenMode(false);
            if (refs.chat) refs.chat.toggle();
            return;
          case 'g':
            if (isMac() && refs.findByCtl && refs.findByCtl.isOpen()) {
              e.preventDefault();
              refs.findByCtl.next();
              return;
            }
            break;
          default:
            break;
        }

        // Mod+1..9 切换标签（全局安全）
        if (k >= '1' && k <= '9') {
          e.preventDefault();
          ctx.switchTabByIndex(Number(k));
          return;
        }

        if (inField) return;

        // 缩放与布局快捷键
        switch (k) {
          case 'j': e.preventDefault(); if (refs.chat && activeTab()) refs.chat.openEditor(null, { source: 'shortcut' }); return;
          case '\\': e.preventDefault(); ctx.switchSplitDir(); return;
          case '=':
          case '+':
            e.preventDefault();
            prefs.editorSize = Math.min(28, prefs.editorSize + 1);
            prefs.previewSize = Math.min(28, prefs.previewSize + 1);
            savePrefs();
            ctx.applyFonts();
            return;
          case '-':
            e.preventDefault();
            prefs.editorSize = Math.max(11, prefs.editorSize - 1);
            prefs.previewSize = Math.max(11, prefs.previewSize - 1);
            savePrefs();
            ctx.applyFonts();
            return;
          case '0':
            e.preventDefault();
            prefs.editorSize = 15;
            prefs.previewSize = 15.5;
            savePrefs();
            ctx.applyFonts();
            return;
          default:
            break;
        }

        // 编辑格式化快捷键仅在编辑器本身获得焦点且存在打开文档时执行
        if (!editorFocused) return;
        switch (k) {
          case 'b': e.preventDefault(); refs.editor.actions.bold(); return;
          case 'i': e.preventDefault(); refs.editor.actions.italic(); return;
          case 'k': e.preventDefault(); refs.editor.actions.link(); return;
          case 'e': e.preventDefault(); refs.editor.actions.code(); return;
          default:
            break;
        }
      }

      if (e.key === 'Escape') {
        const pop = $('stats-popover');
        if (pop && !pop.classList.contains('hidden')) {
          ctx.hideStatsPopover();
          return;
        }
        if (refs.findByCtl && refs.findByCtl.isOpen()) {
          refs.findByCtl.close();
          return;
        }
        if (state.zenMode) {
          e.preventDefault();
          ctx.toggleZenMode(false);
        }
      }
    });
  }

  return {
    editorContextMenu,
    openWorkspaceMenu,
    buildPaletteCommands,
    focusInTextField,
    isEditorFocusedForFormatting,
    handleMenuAction,
    openMoreMenu,
    tabMenu,
    isBlockingModalOpen,
    setupShortcuts,
  };
}
