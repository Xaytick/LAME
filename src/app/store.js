// 偏好设置与会话状态的持久化。
// 分两份存：prefs 是「用户偏好」（主题、字号、分屏方式…），session 是「上次在做什么」
//（打开的标签、工作区、展开的目录）。分开的好处：重置设置不会把工作现场清掉。
const PREFS_KEY = 'lame.prefs.v1';
const SESSION_KEY = 'lame.session.v1';

// Theme Studio 的默认配置（与 theme-presets.js 的 DEFAULT_THEME 保持一致，
// 内联在此避免 store 依赖预设模块；新增字段时两处同步）。
// 常驻生效：active 为当前主题 id，params 按主题 id 存各自的外观参数。
export const DEFAULT_THEME = {
  active: 'ink',
  params: {},              // { [themeId]: { canvas, canvasStrength, backgroundImage, ... } }
};

export const DEFAULT_PREFS = {
  language: 'zh', // 界面语言：zh | en（原生菜单栏随之切换）
  scheme: 'ink', // 兼容旧字段：自定义强调色 id（新主题模型下不再作为入口）
  theme: JSON.parse(JSON.stringify(DEFAULT_THEME)), // Theme Studio 配置
  lastLightTheme: 'paper', // 标题栏明暗快捷切换记忆的浅色主题
  lastDarkTheme: 'ink',    // 标题栏明暗快捷切换记忆的深色主题
  editorFont: '',
  editorSize: 15,
  previewFont: '',
  previewSize: 15.5,
  codeFont: '',
  codeSize: 13,
  viewMode: 'split', // editor | split | preview
  splitDir: 'h', // h=左右 | v=上下
  splitRatio: 50,
  sidebarVisible: true,
  sidebarWidth: 248,
  sidebarPane: 'files',
  showBreadcrumb: true, // 编辑区顶部文档路径与当前章节栏
  kbCopyAbsolutePath: false,
  chatVisible: false,
  chatWidth: 380,
  chatEnterToSend: false, // false=⌘↵ 发送（默认），true=Enter 发送 / Shift+Enter 换行
  chatSessionsCollapsed: true, // 会话抽屉默认收起，给消息区留出更多视野
  lineWrap: true,
  lineNumbers: false,
  autoSave: false,
  historyEnabled: true, // 记录编辑历史（存应用私有 git 仓库，不影响用户仓库）
  autoPairs: true,
  softBreaks: false,
  spellcheck: false,
  typewriterMode: false,
  showHiddenFiles: false,
};

function storage() {
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null;
  } catch (_) {
    return null;
  }
}

function read(key) {
  try {
    const ls = storage();
    if (!ls) return null;
    return JSON.parse(ls.getItem(key) || 'null');
  } catch (_) {
    return null;
  }
}

function write(key, value) {
  try {
    const ls = storage();
    if (!ls) return false;
    ls.setItem(key, JSON.stringify(value));
    return true;
  } catch (_) {
    /* 隐私模式或配额超限等场景：由调用方决定是否降级 */
    return false;
  }
}

function isQuotaError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const code = err.code;
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014 ||
    /quota/i.test(String(err.message || ''))
  );
}

/** 序列化会话并优雅处理 localStorage 配额超限：优先淘汰体积最大的未保存缓冲区，避免静默丢弃全部会话。 */
export function writeSessionData(rawSession, key = SESSION_KEY) {
  const ls = storage();
  if (!ls) return false;
  const { _timer, save, ...base } = rawSession || {};
  const payload = {
    ...base,
    tabs: Array.isArray(base.tabs) ? base.tabs.map((t) => (t && typeof t === 'object' ? { ...t } : t)) : [],
    expanded: Array.isArray(base.expanded) ? base.expanded.slice() : [],
    recent: Array.isArray(base.recent) ? base.recent.slice() : [],
    recentWorkspaces: Array.isArray(base.recentWorkspaces) ? base.recentWorkspaces.slice() : [],
    closedTabs: Array.isArray(base.closedTabs) ? base.closedTabs.slice() : [],
  };

  const trySet = () => {
    ls.setItem(key, JSON.stringify(payload));
    return true;
  };

  try {
    return trySet();
  } catch (err) {
    if (!isQuotaError(err)) return false;
  }

  // 按顺序淘汰体积最大的未保存文档缓冲区（优先非当前活动标签、再按最旧优先）
  const activeIdx = Number.isInteger(payload.activeIndex) ? payload.activeIndex : -1;
  const candidates = payload.tabs
    .map((t, idx) => ({
      idx,
      isActive: idx === activeIdx,
      len: t && typeof t.doc === 'string' ? t.doc.length : 0,
    }))
    .filter((c) => c.len > 0)
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? 1 : -1;
      if (b.len !== a.len) return b.len - a.len;
      return a.idx - b.idx;
    });

  for (const c of candidates) {
    const tab = payload.tabs[c.idx];
    if (!tab) continue;
    delete tab.doc;
    try {
      return trySet();
    } catch (err) {
      if (!isQuotaError(err)) return false;
    }
  }

  // 仍超限时裁剪非关键历史元数据，尽量保住打开标签与工作区
  payload.closedTabs = [];
  payload.expanded = payload.expanded.slice(0, 64);
  try {
    return trySet();
  } catch (_) {
    return false;
  }
}

const stored = read(PREFS_KEY) || {};
export const prefs = Object.assign({}, DEFAULT_PREFS, stored);

// theme 深合并 + 旧结构迁移：旧版是 { enabled, preset, canvas, canvasStrength, ..., typography }
// 全局单一参数；新版是 { active, params: { [id]: 参数 } } 每个主题各带一套。
const oldTheme = stored.theme || {};
if (oldTheme && (oldTheme.enabled !== undefined || oldTheme.preset !== undefined || oldTheme.canvas !== undefined)) {
  // 旧结构：把全局参数迁移为旧 preset 的专属参数
  const legacyId = oldTheme.preset || 'ink';
  const legacyParams = {};
  ['canvas', 'canvasStrength', 'backgroundImage', 'imageOpacity', 'imageBlur', 'imageSize'].forEach((k) => {
    if (oldTheme[k] !== undefined) legacyParams[k] = oldTheme[k];
  });
  if (oldTheme.typography) legacyParams.typography = oldTheme.typography;
  prefs.theme = { active: legacyId, params: { [legacyId]: legacyParams } };
} else {
  prefs.theme = {
    active: oldTheme.active || DEFAULT_THEME.active,
    params: oldTheme.params || {},
  };
  // 逐主题补全参数里的 typography（旧 params 可能缺字段）
  Object.keys(prefs.theme.params).forEach((id) => {
    const p = prefs.theme.params[id] || {};
    prefs.theme.params[id] = { ...p, typography: { lineHeight: 1.68, letterSpacing: 0, maxWidth: 860, activeLine: true, cursorWidth: 2, ...(p.typography || {}) } };
  });
}

export function savePrefs() {
  write(PREFS_KEY, prefs);
}

export function resetPrefs() {
  Object.assign(prefs, DEFAULT_PREFS, {
    theme: JSON.parse(JSON.stringify(DEFAULT_THEME)),
  });
  savePrefs();
}

/* ------------------------------------------------------------------ 会话 */
export const session = Object.assign(
  { tabs: [], activeIndex: 0, workspace: null, expanded: [], recent: [], recentWorkspaces: [], closedTabs: [] },
  read(SESSION_KEY) || {}
);
if (!Array.isArray(session.tabs)) session.tabs = [];
if (!Array.isArray(session.expanded)) session.expanded = [];
if (!Array.isArray(session.recent)) session.recent = [];
if (!Array.isArray(session.recentWorkspaces)) session.recentWorkspaces = [];
if (!Array.isArray(session.closedTabs)) session.closedTabs = [];

function normWsKey(p) {
  const s = String(p || '').trim().replace(/\\/g, '/');
  if (s === '/' || /^[A-Za-z]:\/?$/.test(s)) return s;
  return s.replace(/\/+$/, '');
}

/** 立即同步落盘会话（用于窗口关闭 / 退出前防丢数据）。 */
export function flushSession(patch) {
  if (patch && typeof patch === 'object') Object.assign(session, patch);
  if (session._timer) {
    clearTimeout(session._timer);
    session._timer = null;
  }
  return writeSessionData(session);
}

export function saveSession(patch) {
  if (patch && typeof patch === 'object') Object.assign(session, patch);
  // 会话不需要实时落盘到每个字节，节流一下避免输入时频繁写 localStorage
  if (session._timer) return;
  session._timer = setTimeout(() => {
    session._timer = null;
    writeSessionData(session);
  }, 400);
}

export function pushRecent(path) {
  if (!path) return;
  const list = (session.recent || []).filter((p) => p !== path);
  list.unshift(path);
  session.recent = list.slice(0, 8);
  saveSession({});
}

export function removeRecent(path) {
  if (!path) return;
  session.recent = (session.recent || []).filter((p) => p !== path);
  saveSession({});
}

export function getRecentWorkspaces() {
  return Array.isArray(session.recentWorkspaces) ? session.recentWorkspaces.slice() : [];
}

export function pushRecentWorkspace(path) {
  if (!path || typeof path !== 'string') return getRecentWorkspaces();
  const key = normWsKey(path);
  if (!key) return getRecentWorkspaces();
  const list = (session.recentWorkspaces || []).filter((p) => normWsKey(p) !== key);
  list.unshift(path);
  session.recentWorkspaces = list.slice(0, 8);
  saveSession({});
  return session.recentWorkspaces.slice();
}

export function removeRecentWorkspace(path) {
  if (!path) return getRecentWorkspaces();
  const key = normWsKey(path);
  session.recentWorkspaces = (session.recentWorkspaces || []).filter((p) => normWsKey(p) !== key);
  saveSession({});
  return session.recentWorkspaces.slice();
}

export function pushClosedTab(entry) {
  if (!entry || (!entry.path && !entry.name)) return;
  const item = { path: entry.path || null, name: entry.name || '' };
  const list = (session.closedTabs || []).filter((c) => !(item.path && c.path === item.path));
  list.unshift(item);
  session.closedTabs = list.slice(0, 15);
  saveSession({});
}

export function popClosedTab() {
  if (!Array.isArray(session.closedTabs) || !session.closedTabs.length) return null;
  const item = session.closedTabs.shift();
  saveSession({});
  return item || null;
}
