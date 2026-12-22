// 界面语言：中文 / English。
// 设计：字典以稳定 key 索引；DOM 里需要翻译的静态元素标 data-i18n="key"，
// 可选 data-i18n-attr="title|placeholder" 指定翻译属性（默认 textContent）。
// 运行时文案用 t(key) 取，切换语言后已渲染的动态区域由各模块按需重绘。
import { prefs, savePrefs } from './store.js';

import { zhBase } from './locales/zh.js';
import { enBase } from './locales/en.js';

export const DICT = {
  zh: {
    ...zhBase,
    // —— Phase 2 视觉与交互重构新增双语键 ——
    'tb.sidebar': '切换侧栏 (⇧⌘B)',
    'tb.themeToggle': '切换明暗主题',
    'tb.cmdPalette': '命令面板 (⇧⌘P)',
    'tb.zen': '专注模式 (⇧⌘↵)',
    'tb.newTab': '新建标签 (⌘N)',
    'tb.splitDir': '切换分屏方向 (⌘\\)',
    'zen.exit': '退出专注模式 (⇧⌘↵)',
    'cmd.placeholder': '搜索文件，或输入 > 命令、@ 大纲、: 行号…',
    'cmd.footerHint': '文件 · > 命令 · @ 大纲 · : 行号 · ↑↓ 选择 · ↵ 确认',
    'cmd.openTab': '已打开',
    'cmd.recent': '最近',
    'cmd.gotoLine': '跳转到第 {n} 行（共 {total} 行）',
    'cmd.invalidLine': '输入 1–{total} 之间的行号',
    'cmd.noHeadings': '当前文档没有标题',
    'cmd.noCommands': '没有匹配的命令',
    'sel.bold': '粗体',
    'sel.italic': '斜体',
    'sel.code': '行内代码',
    'sel.strike': '删除线',
    'sel.link': '链接',
    'sel.heading': '标题',
    'sel.quote': '引用',
    'sel.polish': '润色',
    'sel.askAgent': '问 Agent',
    'edit.askAgent': '发给 Agent 对话',
    'edit.agentEdit': 'Agent 模板编辑',
    'find.title': '查找与替换',
    'find.case': '区分大小写',
    'find.toggleReplace': '切换替换',
    'find.replacePlaceholder': '替换为…',
    'tree.filterPlaceholder': '筛选文件…',
    'tree.collapseAll': '全部折叠',
    'tree.locateActive': '定位当前文件',
    'tree.openFolderBtn': '打开文件夹',
    'tree.copyPath': '复制路径',
    'tree.emptyPrompt': '还没有打开文件夹',
    'tab.closeRight': '关闭右侧标签',
    'tab.closeAll': '关闭全部标签',
    'tab.reopenClosed': '重新打开关闭的标签',
    'tab.revealSidebar': '在侧栏定位',
    'search.regex': '正则',
    'search.summary': '{files} 个文件共 {hits} 处匹配',
    'stats.title': '文档统计',
    'stats.chars': '字符（不含空白）',
    'stats.words': '词数',
    'stats.lines': '行数',
    'stats.paragraphs': '段落',
    'stats.readTime': '预计阅读',
    'stats.minRead': '约 {n} 分钟',
    'stats.selection': '已选中',
    'status.autoSaveOn': '自动保存：开',
    'status.autoSaveOff': '自动保存：关',
    'status.wrap': '换行',
    'status.splitDir': '左右',
    'status.sidebar': '侧栏',
    'chat.insertCursor': '插入光标处',
    'chat.replaceSelection': '替换选区',
    'chat.inserted': '已插入编辑器',
    'chat.replaced': '已替换选区',
    'chat.sessionFilter': '筛选会话…',
    'chat.enterToSend': 'Enter 直接发送',
    'chat.jumpBottom': '回到底部',
    'chat.templates': '模板',
    'chat.templatesTip': '聊天问题模板',
    'chat.editTemplate': '编辑',
    'chat.editTemplateTip': '编辑模板',
    'chat.skillsTip': '管理与切换技能',
    'chat.closeTip': '收起 (⌘L)',
    'chat.sessionsLabel': '会话',
    'chat.exportSession': '导出',
    'chat.exportSessionTip': '导出当前会话',
    'chat.clearSession': '清空',
    'chat.clearSessionTip': '清空当前会话',
    'chat.toggleSessions': '展开/收起会话列表',
    'chat.emptyTitle': '和 Agent 一起编辑',
    'chat.emptySub': '直接提问、修改当前文档，或拖入文件与图片作为参考。',
    'chat.starterPolish': '润色当前选区',
    'chat.starterLayout': '整理排版',
    'chat.contextDoc': '上下文：当前文档',
    'chat.contextBtnTip': '切换是否携带当前文档上下文',
    'chat.noSkill': '无技能',
    'chat.skillChipTip': '当前使用的技能',
    'chat.inputPlaceholder': '问点什么… (@ 文件 · / 技能)',
    'chat.modelSelectTip': '选择已配置的模型',
    'chat.attachTip': '添加文件或图片',
    'chat.sendShortcut': '⌘↵ 发送',
    'preview.copyCode': '复制',
    'preview.copied': '已复制',
    'set.searchPlaceholder': '搜索设置…',
    'set.showBreadcrumb': '显示文档路径栏',
    'set.showBreadcrumbDesc': '在编辑区顶部显示相对路径与当前章节',
    'set.chatEnterToSend': '对话按 Enter 发送',
    'set.chatEnterToSendDesc': 'Shift+Enter 换行',
    'set.reset': '恢复默认',
    'set.liveHint': '改动自动保存',
    'diff.expandContext': '点击展开隐藏的 {n} 行上下文',
    'empty.welcome': '查看使用说明',
    'empty.hintNew': '新建',
    'empty.hintOpen': '快速打开',
    'empty.hintCmd': '命令面板',
    'empty.hintAgent': 'Agent 对话',
    'skills.title': '管理技能',
    'skills.intro': '技能是可复用的提示词片段。用 /技能名 单次调用，或在 Agent 面板里持续启用。',
    'skills.emptySelect': '从左侧选择一个技能进行编辑，或点「新建技能」。',
    'skills.fieldName': '名称',
    'skills.namePlaceholder': '例如：技术写作',
    'skills.fieldDesc': '描述',
    'skills.descPlaceholder': '一句话说明何时使用',
    'skills.fieldBody': '正文（SKILL.md 内容）',
    'skills.exportMd': '导出 .md',
    'skills.saveBtn': '保存技能',
    'skills.meta': '支持 WorkBuddy 风格的 SKILL.md（frontmatter + 正文）',
    'skills.pasteBtn': '粘贴 SKILL.md',
    'skills.importBtn': '导入文件…',
    'skills.newBtn': '新建技能',
    'apply.title': '确认修改文档',
    'apply.intro': '以下是文档修改前后的差异。勾选要接受的改动，确认后才会写入文档。',
    'apply.allBtn': '全部应用',
    'apply.acceptBtn': '同意修改',
    'ai.title': 'Agent 编辑',
    'ai.hint': '选好动作后点「生成」。只把下面标明的范围发给模型，先看差异再决定应用。',
    'ai.regenBtn': '重新生成',
    'ai.generateBtn': '生成',
    'ai.applyAllBtn': '全部替换',
    // —— Plan B 补全与新增双语键 ——
    'cmd.commandsShort': '命令',
    'cmd.lineShort': '行号',
    'cmd.modeHeadings': '大纲',
    'cmd.insertTable': '插入表格',
    'cmd.formatTable': '格式化表格',
    'cmd.typewriterMode': '切换打字机居中模式',
    'cmd.switchWorkspace': '切换工作区',
    'sel.selection': '当前选区',
    'status.cursorTitle': '跳转到行 (Ctrl+G)',
    'set.typewriterMode': '打字机居中模式',
    'set.typewriterModeDesc': '光标行保持居中',
    'set.showHiddenFiles': '显示隐藏文件',
    'set.showHiddenFilesDesc': '在侧栏文件树中显示以点开头的配置文件（如 .github、.gitignore）',
    'close.unsavedTitle': '未保存的更改',
    'close.unsavedSingle': '「{name}」有未保存的更改，关闭前是否保存？',
    'close.unsavedMulti': '有 {n} 个标签包含未保存的更改，关闭前是否全部保存？',
    'close.saveAll': '全部保存',
    'close.save': '保存',
    'close.discard': '放弃修改',
    'close.cancel': '取消',
    'table.noTable': '光标当前不在 Markdown 表格内',
    'table.formatted': '已格式化表格',
    'table.align': '对齐列',
    'table.addRow': '+ 行',
    'table.addCol': '+ 列',
    'table.delRow': '删行',
    'table.delCol': '删列',
    'table.alignLeft': '左对齐',
    'table.alignCenter': '居中',
    'table.alignRight': '右对齐',
    'table.rawSource': '源码',
    'table.visualView': '表格视图',
    'table.column': '列',
    'table.hint': 'Tab 切格 · Enter 换行',
    'ws.recentTitle': '最近的工作区',
    'ws.openOther': '打开其他文件夹…',
    'ws.noRecent': '暂无最近工作区',
    'ws.clearRecent': '清除最近记录',
    'edit.phBold': '粗体文字',
    'edit.phItalic': '斜体文字',
    'edit.phCode': '代码',
    'edit.phStrike': '删除线',
    'edit.phLink': '链接文字',
    'main.tabDeleted': '「{n}」已被删除，已关闭对应标签',
    'tree.duplicate': '创建副本',
    'tree.showHidden': '显示隐藏文件',
    'tree.hideHidden': '隐藏点文件',
    'tree.invalidName': '名称不能包含路径分隔符（/ \\）或 ".."',
    'tree.exists': '「{n}」已存在，未覆盖',
    'tree.moved': '已移动「{n}」',
    'tree.duplicated': '已创建副本：{n}',
    'search.allFiles': '*.*',
    'search.allFilesTip': '搜索全部文本文件（默认仅 Markdown / TXT）',
    'search.truncated': '结果已截断',
    'search.truncatedHint': '匹配结果达到上限，已部分截断；请缩小关键词范围以查看全部。',
    'diff.readOnlySummary': '{t} 处改动 (+{add} / −{del})',
    'hist.restoreSelected': '恢复选中的 {a}/{t} 处',
    'ipc.filterAllFiles': '所有文件',
    'ipc.filterFilesImages': '文件与图片',
    'ipc.errNotFound': '文件不存在或已被移动',
    'ipc.errPermission': '没有访问权限',
    'ipc.errLocked': '文件被其他程序占用',
    'ipc.errIo': '读写失败',
    'ipc.errBinary': '无法以文本方式打开二进制文件',
    'ipc.errTooLarge': '文件体积过大（超过 20 MB），已拒绝直接加载',
    'ipc.errExists': '目标路径已存在，操作已取消',
    'preview.copySvg': '复制 SVG',
    'preview.copySource': '复制源码',
    'preview.zoomDiagram': '点击放大查看',
    'preview.mermaidError': 'Mermaid 渲染失败',
    'preview.frontmatter': '文档属性',
    'export.exporting': '正在导出…',
    'export.htmlDone': '已导出 HTML',
    'export.pngDone': '已导出 PNG 图片',
    'export.pdfPrintPrompt': '在系统打印弹窗中选择「另存为 PDF」即可输出可选中文字的矢量 PDF',
    'export.pdfPrintReady': '已准备矢量打印视图',
    'export.pngScaled': '文档较长，已自动适配分辨率导出 PNG',
    'export.richCopied': '已复制富文本 HTML',
    'export.plainCopied': '已复制纯文本',
    'export.filterHtml': 'HTML 网页',
    'export.filterPng': 'PNG 图片',
  },
  en: {
    ...enBase,
    // —— Phase 2 Visual & UX Redesign Keys ——
    'tb.sidebar': 'Toggle Sidebar (⇧⌘B)',
    'tb.themeToggle': 'Toggle Light / Dark Theme',
    'tb.cmdPalette': 'Command Palette (⇧⌘P)',
    'tb.zen': 'Focus Mode (⇧⌘↵)',
    'tb.newTab': 'New Tab (⌘N)',
    'tb.splitDir': 'Toggle Split Direction (⌘\\)',
    'zen.exit': 'Exit Focus Mode (⇧⌘↵)',
    'cmd.placeholder': 'Search files, or type > command, @ heading, : line…',
    'cmd.footerHint': 'Files · > Commands · @ Headings · : Line · ↑↓ Move · ↵ Run',
    'cmd.openTab': 'Open',
    'cmd.recent': 'Recent',
    'cmd.gotoLine': 'Go to line {n} (of {total})',
    'cmd.invalidLine': 'Enter a line number between 1 and {total}',
    'cmd.noHeadings': 'No headings in current document',
    'cmd.noCommands': 'No matching commands',
    'sel.bold': 'Bold',
    'sel.italic': 'Italic',
    'sel.code': 'Code',
    'sel.strike': 'Strike',
    'sel.link': 'Link',
    'sel.heading': 'Heading',
    'sel.quote': 'Quote',
    'sel.polish': 'Polish',
    'sel.askAgent': 'Ask Agent',
    'edit.askAgent': 'Ask Agent',
    'edit.agentEdit': 'Agent Edit',
    'find.title': 'Find & Replace',
    'find.case': 'Match Case',
    'find.toggleReplace': 'Toggle Replace',
    'find.replacePlaceholder': 'Replace with…',
    'tree.filterPlaceholder': 'Filter files…',
    'tree.collapseAll': 'Collapse All',
    'tree.locateActive': 'Reveal Active File',
    'tree.openFolderBtn': 'Open Folder',
    'tree.copyPath': 'Copy Path',
    'tree.emptyPrompt': 'No folder opened yet',
    'tab.closeRight': 'Close Tabs to the Right',
    'tab.closeAll': 'Close All Tabs',
    'tab.reopenClosed': 'Reopen Closed Tab',
    'tab.revealSidebar': 'Reveal in Sidebar',
    'search.regex': 'Regex',
    'search.summary': '{hits} matches in {files} files',
    'stats.title': 'Document Stats',
    'stats.chars': 'Characters (no spaces)',
    'stats.words': 'Words',
    'stats.lines': 'Lines',
    'stats.paragraphs': 'Paragraphs',
    'stats.readTime': 'Reading time',
    'stats.minRead': '~{n} min',
    'stats.selection': 'Selected',
    'status.autoSaveOn': 'Auto-save: On',
    'status.autoSaveOff': 'Auto-save: Off',
    'status.wrap': 'Wrap',
    'status.splitDir': 'Split',
    'status.sidebar': 'Sidebar',
    'chat.insertCursor': 'Insert at Cursor',
    'chat.replaceSelection': 'Replace Selection',
    'chat.inserted': 'Inserted into editor',
    'chat.replaced': 'Replaced selection',
    'chat.sessionFilter': 'Filter sessions…',
    'chat.enterToSend': 'Enter to send',
    'chat.jumpBottom': 'Jump to bottom',
    'chat.templates': 'Prompts',
    'chat.templatesTip': 'Chat prompt templates',
    'chat.editTemplate': 'Edit',
    'chat.editTemplateTip': 'Edit templates',
    'chat.skillsTip': 'Manage & toggle skills',
    'chat.closeTip': 'Collapse (⌘L)',
    'chat.sessionsLabel': 'Sessions',
    'chat.exportSession': 'Export',
    'chat.exportSessionTip': 'Export current session',
    'chat.clearSession': 'Clear',
    'chat.clearSessionTip': 'Clear current session',
    'chat.toggleSessions': 'Expand / collapse sessions',
    'chat.emptyTitle': 'Write with Agent',
    'chat.emptySub': 'Ask questions, edit the current document, or drop files and images for reference.',
    'chat.starterPolish': 'Polish selection',
    'chat.starterLayout': 'Tidy formatting',
    'chat.contextDoc': 'Context: Document',
    'chat.contextBtnTip': 'Toggle document context sent to Agent',
    'chat.noSkill': 'No skill',
    'chat.skillChipTip': 'Active skill',
    'chat.inputPlaceholder': 'Ask anything… (@ files · / skills)',
    'chat.modelSelectTip': 'Choose configured model',
    'chat.attachTip': 'Attach file or image',
    'chat.sendShortcut': '⌘↵ Send',
    'preview.copyCode': 'Copy',
    'preview.copied': 'Copied',
    'set.searchPlaceholder': 'Filter settings…',
    'set.showBreadcrumb': 'Show Breadcrumb Bar',
    'set.showBreadcrumbDesc': 'Display relative path and active heading above editor',
    'set.chatEnterToSend': 'Enter to Send in Chat',
    'set.chatEnterToSendDesc': 'Shift+Enter for newline',
    'set.reset': 'Reset Defaults',
    'set.liveHint': 'Changes save automatically',
    'diff.expandContext': 'Click to expand {n} hidden context lines',
    'empty.welcome': 'Open Guide',
    'empty.hintNew': 'New',
    'empty.hintOpen': 'Quick Open',
    'empty.hintCmd': 'Commands',
    'empty.hintAgent': 'Agent',
    'skills.title': 'Manage Skills',
    'skills.intro': 'Skills are reusable prompt snippets. Call once with /name or pin them in the Agent panel.',
    'skills.emptySelect': 'Select a skill on the left to edit, or click "New Skill".',
    'skills.fieldName': 'Name',
    'skills.namePlaceholder': 'e.g. Technical Writing',
    'skills.fieldDesc': 'Description',
    'skills.descPlaceholder': 'One-line summary of when to use',
    'skills.fieldBody': 'Body (SKILL.md content)',
    'skills.exportMd': 'Export .md',
    'skills.saveBtn': 'Save Skill',
    'skills.meta': 'Supports WorkBuddy-style SKILL.md (frontmatter + body)',
    'skills.pasteBtn': 'Paste SKILL.md',
    'skills.importBtn': 'Import File…',
    'skills.newBtn': 'New Skill',
    'apply.title': 'Review Document Changes',
    'apply.intro': 'Review the diff below. Check the hunks to accept before writing to the document.',
    'apply.allBtn': 'Apply All',
    'apply.acceptBtn': 'Accept Changes',
    'ai.title': 'Agent Edit',
    'ai.hint': 'Pick an action and click Generate. Only the indicated scope is sent; inspect the diff before applying.',
    'ai.regenBtn': 'Regenerate',
    'ai.generateBtn': 'Generate',
    'ai.applyAllBtn': 'Replace All',
    // —— Plan B Missing & New Bilingual Keys ——
    'cmd.commandsShort': 'Commands',
    'cmd.lineShort': 'Line',
    'cmd.modeHeadings': 'Headings',
    'cmd.insertTable': 'Insert Table',
    'cmd.formatTable': 'Format Table',
    'cmd.typewriterMode': 'Toggle Typewriter Centering Mode',
    'cmd.switchWorkspace': 'Switch Workspace',
    'sel.selection': 'Selection',
    'status.cursorTitle': 'Go to Line (Ctrl+G)',
    'set.typewriterMode': 'Typewriter Centering Mode',
    'set.typewriterModeDesc': 'Keep cursor line centered',
    'set.showHiddenFiles': 'Show Hidden Files',
    'set.showHiddenFilesDesc': 'Show dotfiles (such as .github, .gitignore) in the sidebar file tree',
    'close.unsavedTitle': 'Unsaved Changes',
    'close.unsavedSingle': '"{name}" has unsaved changes. Save before closing?',
    'close.unsavedMulti': '{n} tabs have unsaved changes. Save all before closing?',
    'close.saveAll': 'Save All',
    'close.save': 'Save',
    'close.discard': 'Discard',
    'close.cancel': 'Cancel',
    'table.noTable': 'Cursor is not inside a Markdown table',
    'table.formatted': 'Table formatted',
    'table.align': 'Align',
    'table.addRow': '+ Row',
    'table.addCol': '+ Col',
    'table.delRow': '- Row',
    'table.delCol': '- Col',
    'table.alignLeft': 'Align left',
    'table.alignCenter': 'Center',
    'table.alignRight': 'Align right',
    'table.rawSource': 'Source',
    'table.visualView': 'Table view',
    'table.column': 'Col',
    'table.hint': 'Tab cell · Enter row',
    'ws.recentTitle': 'Recent Workspaces',
    'ws.openOther': 'Open Another Folder…',
    'ws.noRecent': 'No recent workspaces',
    'ws.clearRecent': 'Clear Recent Workspaces',
    'edit.phBold': 'bold text',
    'edit.phItalic': 'italic text',
    'edit.phCode': 'code',
    'edit.phStrike': 'strikethrough',
    'edit.phLink': 'link text',
    'main.tabDeleted': '"{n}" was deleted; tab closed',
    'tree.duplicate': 'Duplicate',
    'tree.showHidden': 'Show Hidden Files',
    'tree.hideHidden': 'Hide Dotfiles',
    'tree.invalidName': 'Name cannot contain path separators (/ \\) or ".."',
    'tree.exists': '"{n}" already exists; not overwritten',
    'tree.moved': 'Moved "{n}"',
    'tree.duplicated': 'Duplicated as {n}',
    'search.allFiles': '*.*',
    'search.allFilesTip': 'Search all text files (default: Markdown / TXT only)',
    'search.truncated': 'Truncated',
    'search.truncatedHint': 'Match limit reached; refine your query to view all results.',
    'diff.readOnlySummary': '{t} changes (+{add} / −{del})',
    'hist.restoreSelected': 'Restore {a}/{t} Selected',
    'ipc.filterAllFiles': 'All Files',
    'ipc.filterFilesImages': 'Files & Images',
    'ipc.errNotFound': 'File not found or moved',
    'ipc.errPermission': 'Permission denied',
    'ipc.errLocked': 'File is in use by another program',
    'ipc.errIo': 'Read/write failed',
    'ipc.errBinary': 'Cannot open binary file as text',
    'ipc.errTooLarge': 'File is too large (> 20 MB) to open in editor',
    'ipc.errExists': 'Destination already exists',
    'preview.copySvg': 'Copy SVG',
    'preview.copySource': 'Copy Source',
    'preview.zoomDiagram': 'Click to zoom',
    'preview.mermaidError': 'Mermaid render error',
    'preview.frontmatter': 'Properties',
    'export.exporting': 'Exporting…',
    'export.htmlDone': 'Exported HTML',
    'export.pngDone': 'Exported PNG image',
    'export.pdfPrintPrompt': 'Choose "Save as PDF" in the print dialog for selectable vector PDF',
    'export.pdfPrintReady': 'Vector print sheet ready',
    'export.pngScaled': 'Long document auto-scaled for PNG export',
    'export.richCopied': 'Copied rich HTML',
    'export.plainCopied': 'Copied plain text',
    'export.filterHtml': 'HTML Document',
    'export.filterPng': 'PNG Image',
  },
};

let current = normalize(prefs.language);

function normalize(lang) {
  const s = typeof lang === 'string' ? lang.toLowerCase() : '';
  return s.startsWith('zh') ? 'zh' : 'en';
}

export function isMac() {
  if (typeof document !== 'undefined' && document.documentElement) {
    const os = document.documentElement.dataset.os;
    if (os === 'macos') return true;
    if (os === 'windows' || os === 'linux') return false;
  }
  if (typeof navigator !== 'undefined') {
    return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
  }
  return false;
}

/** 将 macOS 快捷键符号自动适配到 Windows/Linux（macOS 保持原样）。 */
export function adaptShortcut(text) {
  const s = String(text ?? '');
  if (!s || isMac()) return s;
  if (!/[⌘⇧⌥↵⌫]/.test(s)) return s;
  return s
    .replace(/⇧⌘↵/g, 'F11')
    .replace(/⌥⌘/g, 'Ctrl+Alt+')
    .replace(/⇧⌘/g, 'Ctrl+Shift+')
    .replace(/⌘⇧/g, 'Ctrl+Shift+')
    .replace(/⌘↵/g, 'Ctrl+Enter')
    .replace(/⇧↵/g, 'Shift+Enter')
    .replace(/⌘⌫/g, 'Delete')
    .replace(/⌘/g, 'Ctrl+')
    .replace(/⌥/g, 'Alt+')
    .replace(/⇧/g, 'Shift+')
    .replace(/⌫/g, 'Backspace')
    .replace(/↵/g, 'Enter');
}

export function formatShortcut(mac, other) {
  return isMac() ? mac : other;
}

export function locale() { return current; }

export function t(key, vars) {
  const d = DICT[current] || DICT.zh;
  let s = d[key] !== undefined ? d[key] : (DICT.zh[key] !== undefined ? DICT.zh[key] : key);
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll('{' + k + '}', String(v));
  return adaptShortcut(s);
}

/** 切换语言：更新字典 + 保存偏好 + 刷新所有 data-i18n 元素 + 通知原生菜单。 */
export function applyLocale(lang) {
  current = lang === 'en' ? 'en' : 'zh';
  prefs.language = current;
  savePrefs();
  applyStatic();
  document.dispatchEvent(new CustomEvent('languagechange', { detail: { locale: current } }));
}

export async function setLocale(lang) {
  applyLocale(lang);
  const ipc = await import('./ipc.js');
  await ipc.setLanguage(current);
}

/** 把带 data-i18n 标记的静态元素翻成当前语言，并适配非 macOS 平台的快捷键 <kbd> 展示。 */
export function applyStatic() {
  if (typeof document === 'undefined') return;
  const nodes = document.querySelectorAll('[data-i18n]');
  nodes.forEach((el) => {
    const key = el.getAttribute('data-i18n');
    const attr = el.getAttribute('data-i18n-attr');
    const value = t(key);
    if (attr) {
      el.setAttribute(attr, value);
    } else if (el.children && el.children.length > 0) {
      // 安全保护：若元素内含 <kbd>/<svg> 等子标签，仅更新首个非空文本节点或在首部插入文本节点
      let textNode = null;
      for (const child of el.childNodes) {
        if (child.nodeType === 3 && child.nodeValue && child.nodeValue.trim()) {
          textNode = child;
          break;
        }
      }
      if (textNode) textNode.nodeValue = value + ' ';
      else el.insertBefore(document.createTextNode(value + ' '), el.firstChild);
    } else {
      el.textContent = value;
    }
  });

  // 适配静态 <kbd> 快捷键标签（首次记录原始 macOS 文案，切换平台/重绘幂等）
  document.querySelectorAll('kbd').forEach((kbd) => {
    if (!kbd.dataset.shortcutRaw) {
      const raw = kbd.textContent || '';
      if (/[⌘⇧⌥↵⌫]/.test(raw)) kbd.dataset.shortcutRaw = raw;
    }
    if (kbd.dataset.shortcutRaw) {
      kbd.textContent = adaptShortcut(kbd.dataset.shortcutRaw);
    }
  });
}

// 初始化：页面加载后应用一次静态文案，并监听 html[data-os] 异步设置以刷新 Win/Linux 快捷键提示
if (typeof document !== 'undefined') {
  const initStatic = () => {
    applyStatic();
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      const mo = new MutationObserver(() => applyStatic());
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-os'] });
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStatic);
  } else {
    initStatic();
  }
}
