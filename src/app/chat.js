// Agent 会话侧边栏：与编辑器共享当前文档上下文，但自己管理会话、消息和附件。
//
// 设计取舍：
// - 会话存 localStorage（按工作区隔离），不新建数据库；离线可用、重启可恢复。
// - 附件不把二进制塞进 localStorage：图片默认只给路径（省 token），可切到多模态模式
//   把图片以 data URL 随请求发送（需服务商支持 vision）；文本文件读前若干字符作摘要。
// - AI 请求复用 ipc.aiChat（密钥仍只在 Rust 侧），失败不静默重试，直接显示可操作错误。
import { listen } from '@tauri-apps/api/event';
import * as ipc from './ipc.js';
import { prefs, savePrefs } from './store.js';
import { showMenu, toast, promptDialog } from './ui.js';
import { getEditTemplates, getChatTemplates, chatTemplateById } from './edit-templates.js';
import { createAgentEdit } from './agent-edit.js';
import { buildDiffView } from './diff-view.js';
import { getModels, onModelsChange } from './model-list.js';
import { parseEdits, applyEdits, attachEditAnchors, fencesBalanced, contentSignature } from './agent.js';
import {
  extractCitations,
  linkCitationMarks,
  normalizeKnowledgeHits,
  normalizeRelatedHits,
  formatKnowledgeHitCopy,
  annotateKnowledgeMarks,
  extractCitedKnowledgeIds,
  formatCitationLabel,
  formatDurationShort,
  extractRetrievalTelemetry,
  formatRetrievalTelemetry,
} from './citations.js';
import { estimateTokens, outputBudget, DEFAULT_KB_BUDGET } from './token-budget.js';
import {
  buildContext,
  buildSourceSystemPrompt,
  mergeReferenceIntoLastUser,
  resolveRetrievalQuery,
  shouldSkipKnowledgeQuery,
  shouldSkipWebSearch,
} from './context-builder.js';
import { t as tr, locale as uiLocale } from './i18n.js';
import { listSkills, getSkill, upsertSkill, deleteSkill, parseSkillMarkdown, toSkillMarkdown, skillVariables, fillSkillVariables, MAX_SKILLS } from './skills.js';

const SESSION_KEY = 'lame.agent.sessions.v1';
const MAX_TEXT_ATTACH = 4000;
const MAX_SESSIONS = 30;          // 每个工作区的会话上限
const MAX_SESSIONS_TOTAL = 120;   // 所有工作区合计的硬上限（防 localStorage 撑爆）
const MAX_MESSAGES = 50;
const TEXT_ATTACH_RE = /\.(md|markdown|txt|json|ya?ml|js|mjs|cjs|ts|tsx|jsx|css|html|htm|xml|csv|log|ini|conf|toml|sql|sh|py|rs|go|java|c|h|cpp|hpp|rb|php|swift|kt|scala|vue|svelte)$/i;

// 聊天用问题模板。会修改文档的编辑能力统一放在 EDIT_TEMPLATES，避免重复入口。
// 编辑器自我认知：注入 system prompt，让 Agent 知道这个编辑器支持什么、文档有什么约定。
// 只保留「影响回答正确性」的事实（约 400 字），不写营销性描述，避免白白占用上下文预算。
const EDITOR_KNOWLEDGE = [
  '【编辑器环境】',
  'LAME 是本地 Markdown 编辑器（Tauri + CodeMirror 6 + remark 渲染管线）。Markdown 源码是唯一真相，预览由源码实时渲染。',
  '支持的语法：',
  '- 标准 Markdown + GFM：表格、任务列表 - [ ]、删除线 ~~x~~、自动链接、有序/无序列表',
  '- 数学：行内 $...$、块级 $$...$$（KaTeX 渲染）',
  '- 图表：```mermaid 围栏代码块',
  '- 提示块：> [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION]，可接自定义标题',
  '- 脚注 [^1]、定义列表（定义行以 ": " 开头）',
  '- 围栏代码块按语言高亮（highlight.js）',
  '文档约定：',
  '- 图片写作 ![说明](assets/文件名.png)；本地图片存放在当前文档同目录的 assets/ 下',
  '- 界面有源码 / 分屏 / 预览三种视图，预览模式是所见即所得：直接在渲染结果上改字，格式保留、实时同步回 Markdown 源码；导出支持单文件 HTML、长图 PNG、PDF',
  '【界面功能与设置路径】（用户问「怎么设置 XX」时据此回答，不要说没有此功能或让用户改配置文件）：',
  '- 设置弹窗左侧导航分四区：外观（主题 · 配色）、编辑器（字体 · 编辑）、AI（模型 · 接口）、关于（版本 · 快捷键）',
  '- 外观 → 主题：6 套内置主题与自定义主题以卡片展示，点选即换整套配色和明暗',
  '- 外观 → 主题 → 当前主题的外观：每个主题各自绑定一套参数——背景画布（纯色/点阵/网格/稿纸/纸纹）与纹理强度、',
  '  背景图片（「选择图片」选取，自动压缩存本地；「清除」移除）、图片透明度、图片模糊度、填充方式（铺满/适应/平铺）、',
  '  行高、字距、正文宽度、光标宽度、当前行高亮。切换主题时这些参数一起切换',
  '- 外观 → 主题 → 新建主题：粘贴 hex / RGB 颜色或让 AI 生成，命名保存后成为一个自定义主题卡片',
  '- 编辑器 → 字体可设编辑器/预览/代码三处字体字号；编辑器 → 编辑可设自动换行、行号、自动配对、软换行',
  '- AI 分区配置接口地址、密钥、模型与额外参数；明暗由主题决定，标题栏按钮可快速切换明暗主题',
  '【改动文档的约定】',
  '- 行号必须严格取自「带行号的原文」，不要自行推算或重排',
  '- 多条指令的先后顺序随意：编辑器会从文档末尾往前依次应用，不会互相影响行号',
  '- 保留原文的缩进、列表符号与空行风格；只输出需要改动的行',
  '- 代码围栏必须成对（``` 开闭各一个），否则后续内容会被当成代码',
].join('\n');

function listEditTemplatesSafe() {
  return typeof getEditTemplates === 'function' ? getEditTemplates() : [];
}

function listChatTemplatesSafe() {
  return typeof getChatTemplates === 'function' ? getChatTemplates() : [];
}

function svgEl(id, cls = 'ico') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || '') || fallback;
  } catch (_) {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}
const uid = () => 'c' + Math.random().toString(36).slice(2, 9);
const imageMime = (path) => ({ jpg: 'jpeg', jpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp', bmp: 'bmp', svg: 'svg+xml' }[
  (path.split('.').pop() || 'png').toLowerCase()
] || 'png');
const shortTime = (ts) => {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

const LIVE_STAGE_FALLBACKS = {
  'chat.stageKbSearching': '正在检索知识库…',
  'chat.stageKbReranking': '命中 {n} 条 · 交叉精排中…',
  'chat.stageKbRerankingPlain': '交叉精排中…',
  'chat.stageWebSearching': '正在联网查证…',
  'chat.stageThinking': '正在深度思考…',
  'chat.stageGenerating': '正在生成回答…',
  'chat.stageKbDoneSub': '知识库命中 {n} 条 · {ms}',
  'chat.stageKbCacheSub': '知识库命中 {n} 条 · 缓存命中',
  'chat.stageKbEmptySub': '知识库未命中 · {ms}',
  'chat.kbRerankedTag': '精排',
  'chat.patchRelocated': '已自动校准 {n} 处行号偏移（±3 行精确匹配）',
  'chat.patchPartialWarn': '已安全应用 {applied}/{total} 处改动，跳过 {skipped} 处无效指令：{reason}。请核对差异后决定应用，或重新生成补全。',
  'chat.patchFailedHint': '本次补丁未能安全定位到文档行号：{reason}。建议选中目标段落后用 ⌘J 局部编辑，或点击「重新生成」。',
  'chat.insertCursor': '插入光标处',
  'chat.replaceSelection': '替换选区',
  'chat.inserted': '已插入编辑器',
  'chat.replaced': '已替换选区',
  'chat.sessionFilter': '筛选会话…',
  'chat.enterToSend': 'Enter 直接发送',
  'chat.jumpBottom': '回到底部',
};

const LIVE_STAGE_FALLBACKS_EN = {
  'chat.insertCursor': 'Insert at Cursor',
  'chat.replaceSelection': 'Replace Selection',
  'chat.inserted': 'Inserted into editor',
  'chat.replaced': 'Replaced selection',
  'chat.sessionFilter': 'Filter sessions…',
  'chat.enterToSend': 'Enter to send',
  'chat.jumpBottom': 'Jump to bottom',
};

function trSafe(trFn, key, params = {}) {
  const out = typeof trFn === 'function' ? trFn(key, params) : '';
  if (out && out !== key) return out;
  const isEn = typeof uiLocale === 'function' && uiLocale() === 'en';
  let tpl = (isEn && LIVE_STAGE_FALLBACKS_EN[key]) || LIVE_STAGE_FALLBACKS[key] || key;
  for (const [k, v] of Object.entries(params || {})) {
    tpl = tpl.replaceAll(`{${k}}`, String(v));
  }
  return tpl;
}

/**
 * 纯函数：把助手消息当前的流式前状态映射为可读、友好的管线阶段描述符。
 * 一旦进入正文输出（content 非空）或终态，返回 null。
 */
export function describeLiveStage(msg, trFn = tr) {
  if (!msg || msg.role !== 'assistant') return null;
  if (String(msg.content || '').length > 0) return null;
  const st = String(msg.status || '');
  const meta = msg.liveStage || {};

  let subLabel = '';
  if (meta.kbDone && st !== 'searching_kb' && st !== 'reranking_kb') {
    const msText = formatDurationShort(meta.kbElapsedMs);
    if (meta.kbHitCount > 0) {
      subLabel = meta.kbCacheHit
        ? trSafe(trFn, 'chat.stageKbCacheSub', { n: meta.kbHitCount })
        : trSafe(trFn, 'chat.stageKbDoneSub', { n: meta.kbHitCount, ms: msText || '<1ms' });
    } else if (meta.kbState === 'empty') {
      subLabel = trSafe(trFn, 'chat.stageKbEmptySub', { ms: msText || '<1ms' });
    }
  }

  if (st === 'searching_kb') {
    return {
      phase: 'kb',
      className: 'stage-kb',
      label: trSafe(trFn, 'chat.stageKbSearching'),
      subLabel: '',
    };
  }
  if (st === 'reranking_kb') {
    const n = Number(meta.rerankCandidates || meta.hitCount || 0);
    return {
      phase: 'rerank',
      className: 'stage-rerank',
      label: n > 0
        ? trSafe(trFn, 'chat.stageKbReranking', { n })
        : trSafe(trFn, 'chat.stageKbRerankingPlain'),
      subLabel: '',
    };
  }
  if (st === 'searching') {
    return {
      phase: 'web',
      className: 'stage-web',
      label: trSafe(trFn, 'chat.stageWebSearching'),
      subLabel,
    };
  }
  if (st === 'thinking') {
    return {
      phase: 'thinking',
      className: 'stage-thinking',
      label: trSafe(trFn, 'chat.stageThinking'),
      subLabel,
    };
  }
  if (st === 'sending' || st === 'streaming') {
    return {
      phase: 'gen',
      className: 'stage-gen',
      label: trSafe(trFn, 'chat.stageGenerating'),
      subLabel,
    };
  }
  return null;
}

/**
 * 单气泡 rAF 合并节流器：
 * - 在同一渲染帧内到来的多个流式 chunk 合并为 1 次局部更新，彻底消除 O(M × chunks) 全列表重绘；
 * - 首帧零延迟（保持 TTFT 瞬时响应），长文流式自适应拉大最小重渲染间隔以稳住主线程帧率；
 * - 纯逻辑可注入 rAF/timer/now，便于 Node 原生单测与基准压测。
 */
export function createStreamRenderer({
  renderBubble,
  requestFrame = (cb) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : setTimeout(cb, 16)),
  cancelFrame = (id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id)),
  scheduleTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (id) => clearTimeout(id),
  now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
  adaptiveThrottle = true,
} = {}) {
  let pendingMsg = null;
  let rafId = null;
  let timerId = null;
  let lastRenderAt = 0;
  let lastMsgId = null;
  let scheduled = 0;
  let rendered = 0;
  let coalesced = 0;
  let flushed = 0;

  function minIntervalFor(msg) {
    if (!adaptiveThrottle || !msg) return 0;
    const len = String(msg.content || '').length;
    if (len < 2500) return 0;
    if (len < 8000) return 40;
    return 75;
  }

  function runRender(msg) {
    lastRenderAt = now();
    lastMsgId = msg ? msg.id || null : null;
    rendered++;
    if (typeof renderBubble === 'function') renderBubble(msg);
  }

  function kickFrame() {
    if (rafId != null) return;
    rafId = requestFrame(() => {
      rafId = null;
      const msg = pendingMsg;
      if (!msg) return;
      const elapsed = now() - lastRenderAt;
      const minGap = msg.id && msg.id === lastMsgId ? minIntervalFor(msg) : 0;
      if (minGap > 0 && elapsed < minGap && lastRenderAt > 0) {
        if (timerId == null) {
          timerId = scheduleTimer(() => {
            timerId = null;
            if (pendingMsg) kickFrame();
          }, Math.max(4, Math.ceil(minGap - elapsed)));
        }
        return;
      }
      pendingMsg = null;
      runRender(msg);
    });
  }

  function schedule(msg) {
    if (!msg) return;
    scheduled++;
    if (pendingMsg !== null || rafId != null || timerId != null) {
      coalesced++;
    }
    pendingMsg = msg;
    if (timerId == null) kickFrame();
  }

  function flushNow(msg = null) {
    if (rafId != null) {
      cancelFrame(rafId);
      rafId = null;
    }
    if (timerId != null) {
      clearTimer(timerId);
      timerId = null;
    }
    const target = msg || pendingMsg;
    pendingMsg = null;
    if (!target) return;
    flushed++;
    runRender(target);
  }

  function cancel() {
    if (rafId != null) {
      cancelFrame(rafId);
      rafId = null;
    }
    if (timerId != null) {
      clearTimer(timerId);
      timerId = null;
    }
    pendingMsg = null;
  }

  function stats() {
    return { scheduled, rendered, coalesced, flushed };
  }

  return { schedule, flushNow, cancel, stats };
}

/** 生成上下文 token 估算缓存键：纳入选区范围/长度、光标行、文档指纹与附件签名，避免切换选区返回陈旧估算。 */
export function buildDocEstimateKey({
  contextMode = 'doc',
  docStr = '',
  hasSel = false,
  selFromLine = 0,
  selToLine = 0,
  selLen = 0,
  cursorLine = 0,
  attachments = [],
} = {}) {
  const s = String(docStr || '');
  const mid = s.length >> 1;
  const attSig = (Array.isArray(attachments) ? attachments : [])
    .map((a) => `${a.id}:${a.mode || ''}:${(a.text || '').length}`)
    .join(',');
  const selSig = hasSel ? `sel:${selFromLine}-${selToLine}:${selLen}:${cursorLine}` : `cur:${cursorLine}`;
  return `${contextMode}|${selSig}|${s.length}|${s.slice(0, 48)}|${s.slice(mid, mid + 32)}|${s.slice(-48)}|${attSig}`;
}

export function createChat({
  editor,
  getEditor = null,
  getContext,
  getWorkspace,
  openSettings,
  onLayoutChange,
  onVersionRecorded,
  onInsertAtCursor = null,
  onReplaceSelection = null,
  knowledgeService = null,
  onOpenPath = null,
  isPathDirty = null,
  onManageKnowledge = null,
}) {
  const $ = (id) => document.getElementById(id);
  const panel = $('chat-panel');
  const splitter = $('splitter-chat');
  const sessionsEl = $('chat-sessions');
  const sessionPill = $('chat-session-pill');
  const sessionFilterEl = $('chat-session-filter');
  const sessionsToggleBtn = $('chat-sessions-toggle');
  const searchSessionBtn = $('chat-search-session');
  const jumpBottomBtn = $('chat-jump-bottom');
  const messagesEl = $('chat-messages');
  const emptyEl = $('chat-empty');
  const inputEl = $('chat-input');
  const attachmentsEl = $('chat-attachments');
  const contextBtn = $('chat-context-btn');
  const kbBtn = $('chat-kb-btn');
  const skillChip = $('chat-skill-chip');
  const webBtn = $('chat-web-btn');
  const sendBtn = $('chat-send');
  const hintEl = $('chat-hint');
  const modelSel = $('chat-model');
  const applyDialog = $('apply-dialog');
  const applyScopeEl = $('apply-scope');
  const applyDiffEl = $('apply-diff');
  const applyMetaEl = $('apply-meta');
  const btnApplyAccept = $('apply-accept');
  const btnApplyAll = $('apply-all');
  const applyWarningEl = $('apply-warning');

  const resolveEditor = () => (typeof getEditor === 'function' ? getEditor() : null) || editor;

  // Agent 编辑模板流程由 Agent 模块统一持有；状态栏、快捷键、菜单都通过本模块调用。
  const agentEdit = createAgentEdit({
    editor,
    onNeedConfig: openSettings,
    onVersionRecorded,
    knowledgeService,
  });

  let allSessions = load(SESSION_KEY, []);
  let activeId = null;
  let attachments = [];
  // 上下文模式：doc=整篇文档 | selection=仅选区 | off=不带文档（附件仍发送）
  const CONTEXT_MODE_KEY = 'lame.agent.context-mode.v1';
  let contextMode = load(CONTEXT_MODE_KEY, 'doc');
  if (!['doc', 'selection', 'off'].includes(contextMode)) contextMode = 'doc';
  // 联网搜索开关（写作/查证事实时让模型联网并标注来源）
  const WEB_SEARCH_KEY = 'lame.agent.web-search.v1';
  let webSearch = !!load(WEB_SEARCH_KEY, false);
  // 输入历史（按工作区隔离，↑/↓ 召回）
  const INPUT_HISTORY_KEY = 'lame.agent.input-history.v1';
  let inputHistory = load(INPUT_HISTORY_KEY, []) || [];
  let historyCursor = -1;
  let inputDraft = '';
  function pushInputHistory(text) {
    const t = String(text || '').trim();
    if (!t || inputHistory[inputHistory.length - 1] === t) return;
    inputHistory.push(t);
    if (inputHistory.length > 60) inputHistory = inputHistory.slice(-60);
    save(INPUT_HISTORY_KEY, inputHistory);
  }
  function historyPrev(currentVal = '') {
    if (!inputHistory.length) return null;
    if (historyCursor < 0) {
      inputDraft = String(currentVal || '');
      historyCursor = inputHistory.length;
    }
    if (historyCursor > 0) historyCursor--;
    return inputHistory[historyCursor] ?? null;
  }
  function historyNext() {
    if (historyCursor < 0) return null;
    if (historyCursor >= inputHistory.length - 1) {
      historyCursor = -1;
      const draft = inputDraft;
      inputDraft = '';
      return draft;
    }
    historyCursor++;
    return inputHistory[historyCursor] ?? null;
  }
  let busy = false;
  let dropDepth = 0;
  let applyView = null;
  let applyScope = null;
  let applyMsg = null;
  let applyErrors = [];
  let applyAppliedCount = 0;
  let applyPartial = false;
  let streamRequestId = null;
  let activeTurnId = null;
  let activeKbOpId = null;
  let activeAssistantMsg = null;
  let turnCancelled = false;
  let lastLimitToast = 0;
  let activeModel = '';
  const msgDomMap = new Map(); // msg.id -> { wrap, statusEl, bodyEl }
  let renderedSessionId = null;
  let sendHintTimer = null;
  let cachedDocEstimate = { key: '', est: 0 };

  function setBusyState(on) {
    busy = !!on;
    messagesEl.classList.toggle('is-busy', busy);
  }

  // 持续启用的技能（chip 切换，可多个，持久化）与单次引用（斜杠命令）分开持有
  const PINNED_SKILLS_KEY = 'lame.agent.pinned-skills.v1';
  let pinnedSkillIds = load(PINNED_SKILLS_KEY, []) || [];
  if (!Array.isArray(pinnedSkillIds)) pinnedSkillIds = [];
  let pinnedSkillId = pinnedSkillIds[0] || null; // 兼容旧逻辑：首个固定的技能
  let onceSkillId = null;
  function savePinnedSkills() {
    pinnedSkillId = pinnedSkillIds[0] || null;
    save(PINNED_SKILLS_KEY, pinnedSkillIds);
  }
  const workspace = () => getWorkspace() || '__global__';
  const sessions = () => allSessions.filter((s) => s.workspace === workspace());
  const active = () => allSessions.find((s) => s.id === activeId) || null;

  function enforceSessionLimits() {
    let dropped = false;
    // 按工作区分别限额：旧实现全局截断，一个工作区会话多时会把别的工作区的会话删掉。
    const groups = new Map();
    for (const s of allSessions) {
      const ws = s.workspace || '__global__';
      if (!groups.has(ws)) groups.set(ws, []);
      groups.get(ws).push(s);
    }
    const kept = [];
    for (const [ws, list] of groups) {
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (list.length > MAX_SESSIONS) dropped = true;
      // 当前工作区优先保留；其余工作区各留 MAX_SESSIONS 个
      for (const s of list.slice(0, MAX_SESSIONS)) kept.push(s);
    }
    // 全局硬上限：按更新时间保留最近的
    if (kept.length > MAX_SESSIONS_TOTAL) {
      dropped = true;
      kept.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      kept.length = MAX_SESSIONS_TOTAL;
    }
    allSessions = kept;
    for (const s of allSessions) {
      if (s.messages && s.messages.length > MAX_MESSAGES) {
        s.messages = s.messages.slice(-MAX_MESSAGES);
        dropped = true;
      }
    }
    return dropped;
  }

  function persist() {
    const dropped = enforceSessionLimits();
    save(SESSION_KEY, allSessions);
    if (dropped && Date.now() - lastLimitToast > 4000) {
      lastLimitToast = Date.now();
      toast(tr('chat.trimmed', { n: MAX_SESSIONS, m: MAX_MESSAGES }), { duration: 3200 });
    }
  }

  function titleFrom(text) {
    const first = String(text || '').trim().split('\n')[0].replace(/^#+\s*/, '');
    return (first || tr('chat.newSession')).slice(0, 24);
  }

  function newSession() {
    const s = {
      id: uid(),
      workspace: workspace(),
      title: tr('chat.newSession'),
      updatedAt: Date.now(),
      messages: [],
    };
    allSessions.unshift(s);
    activeId = s.id;
    persist();
    renderSessions();
    renderMessages();
    inputEl.focus();
    return s;
  }

  function ensureSession() {
    if (active()) return active();
    const list = sessions();
    if (list.length) {
      activeId = list[0].id;
      return active();
    }
    return newSession();
  }

  function deleteSession(id) {
    allSessions = allSessions.filter((s) => s.id !== id);
    if (activeId === id) activeId = sessions()[0] ? sessions()[0].id : null;
    persist();
    renderSessions();
    renderMessages();
  }

  let sessionFilter = '';

  function isSessionsCollapsed() {
    return prefs.chatSessionsCollapsed !== false;
  }

  function setSessionsCollapsed(collapsed, { persistPref = true } = {}) {
    const on = Boolean(collapsed);
    if (sessionsEl) sessionsEl.classList.toggle('collapsed', on);
    const drawer = $('chat-sessions-drawer') || sessionsEl?.closest('.chat-sessions-drawer, .chat-session-drawer');
    if (drawer && drawer !== sessionsEl && drawer !== panel) {
      drawer.classList.toggle('collapsed', on);
    }
    if (sessionFilterEl && (!sessionsEl || !sessionsEl.contains(sessionFilterEl)) && (!drawer || !drawer.contains(sessionFilterEl))) {
      const wrap = sessionFilterEl.closest('.chat-session-filter-wrap, .chat-session-search');
      const target = (wrap && wrap !== panel) ? wrap : sessionFilterEl;
      target.classList.toggle('hidden', on);
    }
    if (sessionPill) {
      sessionPill.classList.toggle('open', !on);
      sessionPill.classList.toggle('active', !on);
      sessionPill.setAttribute('aria-expanded', String(!on));
    }
    if (sessionsToggleBtn) {
      sessionsToggleBtn.classList.toggle('collapsed', on);
      sessionsToggleBtn.setAttribute('aria-expanded', String(!on));
    }
    if (persistPref) {
      prefs.chatSessionsCollapsed = on;
      savePrefs();
    }
    if (!on && sessionFilterEl) {
      setTimeout(() => sessionFilterEl.focus(), 20);
    }
  }

  function updateSessionPill() {
    if (!sessionPill) return;
    const s = active();
    const count = sessions().length;
    const titleText = s ? (s.title || tr('chat.newSession')) : tr('chat.newSession');
    const titleSlot = sessionPill.querySelector('.csp-title, .chat-session-pill-title');
    const countSlot = sessionPill.querySelector('.csp-count, .chat-session-pill-count');
    if (titleSlot) {
      titleSlot.textContent = titleText;
      if (countSlot) countSlot.textContent = String(count);
    } else {
      sessionPill.innerHTML = '';
      const tEl = document.createElement('span');
      tEl.className = 'csp-title';
      tEl.textContent = titleText;
      const cEl = document.createElement('span');
      cEl.className = 'csp-count';
      cEl.textContent = String(count);
      const chev = svgEl('i-chevron-down', 'ico csp-chevron');
      sessionPill.append(tEl, cEl, chev);
    }
    sessionPill.title = `${titleText} (${count})`;
  }

  function renderSessions() {
    updateSessionPill();
    if (!sessionsEl) return;
    sessionsEl.innerHTML = '';
    let list = sessions().slice();
    if (sessionFilter) {
      const q = sessionFilter.toLowerCase();
      list = list.filter((s) => String(s.title || '').toLowerCase().includes(q) ||
        (s.messages || []).some((m) => String(m.content || '').toLowerCase().includes(q)));
    }
    list.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);
    if (!list.length) {
      sessionsEl.innerHTML = '<div class="tree-empty">' + (sessionFilter ? tr('chat.noSessionMatch') : tr('chat.noSessions')) + '</div>';
      return;
    }
    for (const s of list) {
      const row = document.createElement('div');
      row.className = 'chat-session-item' + (s.id === activeId ? ' active' : '');
      row.title = s.title;
      const title = document.createElement('span');
      title.className = 'cs-title';
      if (s.pinned) {
        title.appendChild(svgEl('i-pin', 'ico cs-pin-ico'));
      }
      title.appendChild(document.createTextNode(s.title));
      const time = document.createElement('span');
      time.className = 'cs-time';
      time.textContent = shortTime(s.updatedAt);
      const del = document.createElement('button');
      del.className = 'cs-del mini-btn';
      del.title = tr('chat.delSession');
      del.setAttribute('aria-label', tr('chat.delSession'));
      del.appendChild(svgEl('i-trash'));
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteSession(s.id);
      });
      row.addEventListener('dblclick', async () => {
        const name = await promptDialog({ title: tr('chat.renameSession'), value: s.title });
        if (name) {
          s.title = name;
          persist();
          renderSessions();
        }
      });
      row.addEventListener('click', () => {
        activeId = s.id;
        renderSessions();
        renderMessages();
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showMenu(row, [
          { label: s.pinned ? tr('chat.unpin') : tr('chat.pin'), onClick: () => {
            s.pinned = !s.pinned;
            persist();
            renderSessions();
          } },
          { label: tr('chat.renameSession'), onClick: async () => {
            const name = await promptDialog({ title: tr('chat.renameSession'), value: s.title });
            if (name) { s.title = name; persist(); renderSessions(); }
          } },
        ]);
      });
      row.append(title, time, del);
      sessionsEl.appendChild(row);
    }
  }

function numberedLines(lines, startNo) {
  return lines.map((l, i) => `${startNo + i}|${l}`).join('\n');
}

  function isNearBottom(threshold = 110) {
    if (!messagesEl) return true;
    return (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight) <= threshold;
  }

  function updateJumpBottomBtn() {
    if (!jumpBottomBtn || !messagesEl) return;
    const scrollable = messagesEl.scrollHeight > messagesEl.clientHeight + 80;
    const near = isNearBottom(110);
    jumpBottomBtn.classList.toggle('hidden', !scrollable || near);
  }

  function scrollMessagesToBottom({ smooth = false } = {}) {
    if (!messagesEl) return;
    if (smooth && typeof messagesEl.scrollTo === 'function') {
      messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
    } else {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    if (jumpBottomBtn) jumpBottomBtn.classList.add('hidden');
  }

  function addCodeCopyButtons(container) {
    container.querySelectorAll('pre').forEach((pre) => {
      if (pre.querySelector('.code-copy')) return;
      const btn = document.createElement('button');
      btn.className = 'code-copy';
      btn.type = 'button';
      const setCopyLabel = (done) => {
        btn.innerHTML = '';
        btn.append(svgEl(done ? 'i-check' : 'i-copy'), document.createTextNode(done ? tr('copied') : tr('copy')));
      };
      setCopyLabel(false);
      btn.addEventListener('click', async () => {
        const code = pre.querySelector('code');
        const clone = (code || pre).cloneNode(true);
        clone.querySelectorAll('.code-lang, .code-copy').forEach((n) => n.remove());
        let text = clone.textContent || '';
        // 部分渲染器会把围栏和语言标记留在 code 文本里，复制时统一剥掉
        text = text.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '');
        try {
          await navigator.clipboard.writeText(text);
          setCopyLabel(true);
          toast(tr('chat.codeCopied'));
          setTimeout(() => setCopyLabel(false), 1600);
        } catch (_) {
          toast(tr('copyFailed'), { error: true });
        }
      });
      pre.appendChild(btn);
    });
  }

  function statusTextFor(msg) {
    if (msg.status === 'searching_kb') return tr('chat.kbSearching');
    if (msg.status === 'reranking_kb') return trSafe(tr, 'chat.kbModeHybridRerank');
    if (msg.status === 'searching') return tr('chat.searching');
    if (msg.status === 'thinking') return tr('chat.thinking');
    if (msg.status === 'streaming') return tr('chat.streaming');
    if (msg.status === 'stopped') return tr('chat.stopped');
    if (msg.status === 'error') return tr('chat.failed');
    if (msg.role === 'user' && msg.status === 'sent') return tr('chat.sent');
    return '';
  }

  function renderLiveStageDom(body, stage) {
    body.classList.remove('markdown-body');
    let box = body.firstElementChild;
    if (!box || !box.classList.contains('chat-live-stage')) {
      body.innerHTML = '';
      box = document.createElement('div');
      const dots = document.createElement('span');
      dots.className = 'chat-loading';
      dots.innerHTML = '<i></i><i></i><i></i>';
      const txt = document.createElement('span');
      txt.className = 'chat-live-stage-text';
      const sub = document.createElement('span');
      sub.className = 'chat-live-stage-sub hidden';
      box.append(dots, txt, sub);
      body.appendChild(box);
    }
    box.className = `chat-live-stage ${stage.className}`;
    const txt = box.querySelector('.chat-live-stage-text');
    if (txt && txt.textContent !== stage.label) txt.textContent = stage.label;
    const sub = box.querySelector('.chat-live-stage-sub');
    if (sub) {
      sub.textContent = stage.subLabel || '';
      sub.classList.toggle('hidden', !stage.subLabel);
    }
  }

  function updateStreamingBubble(msg) {
    if (!msg || !msg.id) return;
    const s = active();
    if (!s || renderedSessionId !== s.id) return;
    const entry = msgDomMap.get(msg.id);
    if (!entry || !entry.wrap.isConnected) return;

    if (msg.status === 'sending') {
      if (!entry.statusEl.querySelector('.chat-loading')) {
        entry.statusEl.innerHTML = '<span class="chat-loading"><i></i><i></i><i></i></span>';
      }
    } else {
      const label = statusTextFor(msg);
      if (entry.statusEl.textContent !== label) entry.statusEl.textContent = label;
    }

    const wasNearBottom = isNearBottom(110);
    const body = entry.bodyEl;
    const stage = describeLiveStage(msg, tr);
    if (stage) {
      renderLiveStageDom(body, stage);
    } else if (msg.status === 'streaming') {
      if (msg.role === 'assistant' && window.UnifiedRenderer) {
        try {
          body.classList.add('markdown-body');
          body.innerHTML = window.UnifiedRenderer.renderMarkdown(msg.content || '', { softBreaks: false });
          const cursor = document.createElement('span');
          cursor.className = 'stream-cursor';
          cursor.textContent = '▌';
          body.appendChild(cursor);
        } catch (_) {
          body.classList.remove('markdown-body');
          body.textContent = (msg.content || '') + ' ▌';
        }
      } else {
        body.textContent = (msg.content || '') + ' ▌';
      }
    }
    if (wasNearBottom) {
      scrollMessagesToBottom();
    } else {
      updateJumpBottomBtn();
    }
  }

  const streamRenderer = createStreamRenderer({
    renderBubble: updateStreamingBubble,
  });

  function messageNode(msg) {
    const wrap = document.createElement('div');
    wrap.className = `chat-msg ${msg.role}` + (msg.status === 'error' ? ' error' : '');
    if (msg.id) wrap.dataset.msgId = msg.id;

    const head = document.createElement('div');
    head.className = 'chat-msg-head';
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = msg.role === 'user' ? tr('chat.you') : msg.role === 'assistant' ? 'Agent' : tr('chat.system');
    const time = document.createElement('span');
    time.textContent = shortTime(msg.ts || Date.now());
    const status = document.createElement('span');
    status.className = 'status' + (msg.status === 'error' ? ' error' : '');
    if (msg.status === 'sending') status.innerHTML = '<span class="chat-loading"><i></i><i></i><i></i></span>';
    else status.textContent = statusTextFor(msg);
    head.append(who, time, status);
    if (msg.role === 'assistant' && msg.searchState === 'failed') {
      const tag = document.createElement('span');
      tag.className = 'chat-search-tag failed';
      tag.textContent = tr('chat.searchFailedTag');
      tag.title = msg.searchError || '';
      head.appendChild(tag);
    } else if (msg.role === 'assistant' && msg.searchState === 'ok' && msg.citations && msg.citations.length) {
      const tag = document.createElement('span');
      tag.className = 'chat-search-tag';
      tag.textContent = tr('chat.searchedTag', { n: msg.citations.length });
      head.appendChild(tag);
    }
    if (msg.role === 'assistant' && (msg.kbState || (msg.kbCitations && msg.kbCitations.length))) {
      const tel = formatRetrievalTelemetry({
        kbState: msg.kbState || (msg.kbCitations && msg.kbCitations.length ? 'ok' : 'off'),
        usedCount: msg.kbCitations ? msg.kbCitations.length : (msg.kbTelemetry?.usedCount || 0),
        hitCount: msg.kbTelemetry?.hitCount || (msg.kbCitations ? msg.kbCitations.length : 0),
        retrievalMode: msg.kbTelemetry?.retrievalMode || '',
        cacheHit: Boolean(msg.kbTelemetry?.cacheHit),
        elapsedMs: msg.kbTelemetry?.elapsedMs ?? null,
        rerankUsed: Boolean(msg.kbTelemetry?.rerankUsed),
        query: msg.kbTelemetry?.query || msg.knowledgeTrace?.query || '',
        kbError: msg.kbError || '',
      }, tr);
      if (tel) {
        const chip = document.createElement('span');
        const variantCls = tel.variant && tel.variant !== 'normal' ? ` is-${tel.variant}` : '';
        chip.className = `chat-telemetry-chip${variantCls}`;
        chip.textContent = tel.label;
        if (tel.tooltip) chip.title = tel.tooltip;
        head.appendChild(chip);
      }
    }

    const body = document.createElement('div');
    body.className = 'chat-msg-body';
    const liveStage = describeLiveStage(msg, tr);
    if (liveStage) {
      renderLiveStageDom(body, liveStage);
    } else if (msg.status === 'streaming') {
      // 流式也走 markdown（同步部分），让代码块/列表在生成过程中可读；
      // 异步的公式/Mermaid 留到终态再渲染，避免每个 chunk 重跑。
      if (msg.role === 'assistant' && window.UnifiedRenderer) {
        try {
          body.classList.add('markdown-body');
          body.innerHTML = window.UnifiedRenderer.renderMarkdown(msg.content || '', { softBreaks: false });
          const cursor = document.createElement('span');
          cursor.className = 'stream-cursor';
          cursor.textContent = '▌';
          body.appendChild(cursor);
        } catch (_) {
          body.textContent = (msg.content || '') + ' ▌';
        }
      } else {
        body.textContent = (msg.content || '') + ' ▌';
      }
    } else if (msg.content) {
      if (msg.role === 'assistant' && window.UnifiedRenderer) {
        try {
          body.classList.add('markdown-body');
          body.innerHTML = window.UnifiedRenderer.renderMarkdown(msg.content, { softBreaks: false });
          if (msg.role === 'assistant' && editor && editor.postProcess) {
            try { editor.postProcess(body); } catch (_) {}
          }
          if (msg.role === 'assistant' && msg.kbCitations && msg.kbCitations.length) {
            annotateKnowledgeMarks(body, msg.kbCitations, openKbCitation);
          }
        } catch (_) {
          body.textContent = msg.content;
        }
      } else {
        body.textContent = msg.content;
      }
      if (msg.role === 'assistant') addCodeCopyButtons(body);
    } else if (msg.status === 'sending') {
      body.innerHTML = '<span class="chat-loading"><i></i><i></i><i></i></span> ' + tr('chat.thinkingEllipsis');
    }

    if (msg.attachments && msg.attachments.length) {
      const box = document.createElement('div');
      box.className = 'chat-attachments';
      for (const a of msg.attachments) {
        const item = document.createElement('div');
        item.className = 'chat-attach';
        if (a.isImage && a.preview) {
          const img = document.createElement('img');
          img.src = a.preview;
          item.appendChild(img);
        } else {
          const icon = document.createElement('span');
          icon.className = 'ca-icon';
          icon.appendChild(svgEl('i-file'));
          item.appendChild(icon);
        }
        const name = document.createElement('span');
        name.className = 'ca-name';
        name.textContent = a.name;
        item.appendChild(name);
        box.appendChild(item);
      }
      body.insertBefore(box, body.firstChild);
    }

    // 联网来源：消息下方展示可点击链接（仅终态、有 citations 时）
    if (msg.role === 'assistant' && msg.status !== 'streaming' && msg.status !== 'searching'
        && msg.citations && msg.citations.length) {
      const src = document.createElement('div');
      src.className = 'chat-sources';
      const label = document.createElement('div');
      label.className = 'chat-sources-label';
      label.textContent = tr('chat.sources');
      src.appendChild(label);
      const list = document.createElement('div');
      list.className = 'chat-sources-list';
      msg.citations.forEach((c, i) => {
        const a = document.createElement('a');
        a.className = 'chat-source';
        a.href = c.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = c.url;
        const idx = document.createElement('span');
        idx.className = 'cs-idx';
        idx.textContent = String(i + 1);
        const ttl = document.createElement('span');
        ttl.className = 'cs-title';
        ttl.textContent = c.title || c.url;
        a.append(idx, ttl);
        list.appendChild(a);
      });
      src.appendChild(list);
      body.appendChild(src);
    }

    // 知识库来源：与联网来源分开渲染，优先展示正文实际引用的条目，未直接引用条目折叠收起
    if (msg.role === 'assistant' && msg.status !== 'streaming' && msg.status !== 'searching' && msg.status !== 'searching_kb'
        && msg.kbCitations && msg.kbCitations.length) {
      const src = document.createElement('div');
      src.className = 'chat-sources kb-sources';
      const label = document.createElement('div');
      label.className = 'chat-sources-label';
      label.textContent = tr('chat.kbSources');
      src.appendChild(label);

      const citedIds = extractCitedKnowledgeIds(msg.content || '', msg.kbCitations);
      const primarySources = citedIds.size > 0
        ? msg.kbCitations.filter((c) => citedIds.has(String(c.citationId || '').toUpperCase()))
        : msg.kbCitations;
      const extraSources = citedIds.size > 0
        ? msg.kbCitations.filter((c) => !citedIds.has(String(c.citationId || '').toUpperCase()))
        : [];

      const renderKbSourceCard = (c, isCited) => {
        const card = document.createElement('div');
        card.className = 'kb-source-card chat-cite-card' + (isCited ? ' cited' : '');
        const { primary, secondary } = formatCitationLabel(c);
        const rangeText = Array.isArray(c.lineRange) ? `L${c.lineRange[0]}–${c.lineRange[1]}` : '';

        // Row 1: [K1] badge + full-width readable title + concise filename
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chat-kb-source chat-cite-head';
        btn.title = [c.title || c.displayPath, c.displayPath, rangeText, c.updatedDate || ''].filter(Boolean).join(' · ');
        const idx = document.createElement('span');
        idx.className = 'cs-idx';
        idx.textContent = `[${c.citationId}]`;
        const ttl = document.createElement('span');
        ttl.className = 'cs-title';
        ttl.textContent = primary;
        btn.append(idx, ttl);
        if (secondary) {
          const fileSpan = document.createElement('span');
          fileSpan.className = 'kb-source-file';
          fileSpan.textContent = secondary;
          btn.appendChild(fileSpan);
        }
        btn.addEventListener('click', () => openKbCitation(c));
        card.appendChild(btn);

        // Row 2: metadata/score badges + quiet non-orphaning action buttons
        const foot = document.createElement('div');
        foot.className = 'chat-cite-foot';

        const meta = document.createElement('div');
        meta.className = 'chat-cite-meta';
        if (rangeText) {
          const line = document.createElement('span');
          line.className = 'cs-line';
          line.textContent = rangeText;
          meta.appendChild(line);
        }
        if (typeof c.score === 'number' && Number.isFinite(c.score) && c.score > 0) {
          const sc = document.createElement('span');
          sc.className = 'cs-score';
          sc.textContent = c.score <= 1 ? `${Math.round(c.score * 100)}%` : c.score.toFixed(2);
          meta.appendChild(sc);
        }
        if (c.profile && c.profile !== 'general') {
          const pf = document.createElement('span');
          pf.className = `kb-profile-tag pf-${c.profile}`;
          pf.textContent = tr(`kb.profile.${c.profile}`);
          meta.appendChild(pf);
        }
        if (c.updatedDate) {
          const dt = document.createElement('span');
          dt.className = 'kb-source-date';
          dt.textContent = c.updatedDate;
          meta.appendChild(dt);
        }
        if (isCited) {
          const cb = document.createElement('span');
          cb.className = 'kb-cited-badge';
          cb.textContent = tr('chat.kbCitedBadge');
          meta.appendChild(cb);
        }
        if (c.reranked) {
          const rb = document.createElement('span');
          rb.className = 'kb-reranked-badge';
          rb.textContent = trSafe(tr, 'chat.kbRerankedTag');
          meta.appendChild(rb);
        }
        if (Array.isArray(c.matchedTerms) && c.matchedTerms.length) {
          const mt = document.createElement('span');
          mt.className = 'cs-match';
          mt.textContent = tr('chat.kbMatched', { terms: c.matchedTerms.slice(0, 3).join('、') });
          meta.appendChild(mt);
        }
        if (c.freshness === 'stale') {
          const st = document.createElement('span');
          st.className = 'cs-stale';
          st.textContent = tr('chat.kbStaleShort');
          meta.appendChild(st);
        }
        if (meta.childNodes.length) foot.appendChild(meta);

        const actionBar = document.createElement('div');
        actionBar.className = 'kb-source-actions chat-cite-actions';
        const openSide = document.createElement('button');
        openSide.type = 'button';
        openSide.className = 'mini-btn kb-source-act';
        openSide.title = tr('chat.kbOpenToSide');
        openSide.setAttribute('aria-label', tr('chat.kbOpenToSide'));
        openSide.appendChild(svgEl('i-split'));
        openSide.addEventListener('click', (e) => {
          e.stopPropagation();
          openKbCitation(c, { viewMode: 'split' });
        });
        const openEd = document.createElement('button');
        openEd.type = 'button';
        openEd.className = 'mini-btn kb-source-act';
        openEd.title = tr('chat.kbOpenInEditor');
        openEd.setAttribute('aria-label', tr('chat.kbOpenInEditor'));
        openEd.appendChild(svgEl('i-edit'));
        openEd.addEventListener('click', (e) => {
          e.stopPropagation();
          openKbCitation(c, { viewMode: 'editor' });
        });
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'mini-btn kb-copy-cite';
        copy.title = tr('chat.kbCopyCitation');
        copy.append(svgEl('i-copy'), document.createTextNode(tr('chat.kbCopyCitation')));
        copy.addEventListener('click', (e) => {
          e.stopPropagation();
          copyKbCitation(c);
        });
        const copyHit = document.createElement('button');
        copyHit.type = 'button';
        copyHit.className = 'mini-btn kb-copy-cite';
        copyHit.title = tr('chat.kbCopyHit');
        copyHit.textContent = tr('chat.kbCopyHit');
        copyHit.addEventListener('click', (e) => {
          e.stopPropagation();
          copyKbHit(c);
        });
        actionBar.append(openSide, openEd, copy, copyHit);
        if (knowledgeService && c.noteId) {
          const fbGroup = document.createElement('span');
          fbGroup.className = 'kb-feedback-group';
          const useful = document.createElement('button');
          useful.type = 'button';
          useful.className = 'mini-btn kb-feedback' + (c.feedback === 'useful' ? ' active' : '');
          useful.textContent = tr('chat.kbUseful');
          const irrelevant = document.createElement('button');
          irrelevant.type = 'button';
          irrelevant.className = 'mini-btn kb-feedback' + (c.feedback === 'irrelevant' ? ' active' : '');
          irrelevant.textContent = tr('chat.kbIrrelevant');
          useful.addEventListener('click', (e) => {
            e.stopPropagation();
            knowledgeService.feedback(c.noteId, 'useful').then(() => {
              c.feedback = 'useful';
              useful.classList.add('active');
              irrelevant.classList.remove('active');
              toast(tr('chat.kbFeedbackSaved'));
            }).catch(() => {});
          });
          irrelevant.addEventListener('click', (e) => {
            e.stopPropagation();
            knowledgeService.feedback(c.noteId, 'irrelevant').then(() => {
              c.feedback = 'irrelevant';
              irrelevant.classList.add('active');
              useful.classList.remove('active');
              toast(tr('chat.kbFeedbackSaved'));
            }).catch(() => {});
          });
          fbGroup.append(useful, irrelevant);
          actionBar.appendChild(fbGroup);
        }
        foot.appendChild(actionBar);
        card.appendChild(foot);
        return card;
      };

      const list = document.createElement('div');
      list.className = 'chat-sources-list';
      for (const c of primarySources) {
        list.appendChild(renderKbSourceCard(c, citedIds.has(String(c.citationId || '').toUpperCase())));
      }
      src.appendChild(list);

      if (extraSources.length) {
        const extraWrap = document.createElement('details');
        extraWrap.className = 'kb-uncited-group';
        const summary = document.createElement('summary');
        summary.className = 'kb-uncited-summary';
        summary.textContent = tr('chat.kbUncitedMore', { n: extraSources.length });
        const extraList = document.createElement('div');
        extraList.className = 'chat-sources-list';
        for (const c of extraSources) {
          extraList.appendChild(renderKbSourceCard(c, false));
        }
        extraWrap.append(summary, extraList);
        src.appendChild(extraWrap);
      }

      if (Array.isArray(msg.kbRelated) && msg.kbRelated.length) {
        const rel = document.createElement('div');
        rel.className = 'kb-related';
        const relLabel = document.createElement('div');
        relLabel.className = 'chat-sources-label';
        relLabel.textContent = tr('chat.kbRelated');
        rel.appendChild(relLabel);
        for (const r of msg.kbRelated) {
          const { primary, secondary } = formatCitationLabel(r);
          const rb = document.createElement('button');
          rb.type = 'button';
          rb.className = 'kb-related-item';
          rb.title = `${r.title || r.displayPath} · ${r.reason}`;
          rb.textContent = [primary, secondary, r.reason].filter(Boolean).join(' · ');
          rb.addEventListener('click', () => openKbCitation({
            sourceId: r.sourceId,
            revision: r.revision || '',
            noteId: r.noteId,
            anchorHash: r.anchorHash || '',
            displayPath: r.displayPath,
            lineRange: r.lineRange,
          }));
          rel.appendChild(rb);
        }
        src.appendChild(rel);
      }
      body.appendChild(src);
    }

    wrap.append(head, body);

    if (msg.role === 'user' && msg.status !== 'error') {
      const actions = document.createElement('div');
      actions.className = 'chat-msg-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.append(svgEl('i-edit'), document.createTextNode(tr('chat.editMessage')));
      edit.title = tr('chat.editMessageHint');
      edit.addEventListener('click', () => {
        const s = active();
        if (!s || busy) return;
        const idx = s.messages.indexOf(msg);
        const atts = (msg.attachments || []).map((a) => ({ ...a, status: 'ready' }));
        // 把这条及之后的消息移除，内容回填输入框供用户修改后重发
        s.messages = s.messages.slice(0, idx);
        inputEl.value = msg.content;
        autoGrowInput();
        attachments = atts;
        renderAttachments();
        persist();
        renderMessages();
        inputEl.focus();
        updateSendState();
      });
      actions.appendChild(edit);
      wrap.appendChild(actions);
    }

    const isTerminalAssistant = msg.role === 'assistant'
      && !['sending', 'searching_kb', 'reranking_kb', 'searching', 'thinking', 'streaming'].includes(msg.status);
    if (isTerminalAssistant) {
      const actions = document.createElement('div');
      actions.className = 'chat-msg-actions';
      if (msg.patch && msg.patch.length) {
        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.append(svgEl('i-sparkles'), document.createTextNode(tr('chat.viewDiff')));
        diffBtn.title = tr('chat.viewDiffHint');
        diffBtn.addEventListener('click', () => { if (!busy) openApply(msg); });
        actions.appendChild(diffBtn);
      }
      if (msg.content && msg.status !== 'error') {
        const insertBtn = document.createElement('button');
        insertBtn.type = 'button';
        insertBtn.className = 'chat-act-insert';
        insertBtn.append(svgEl('i-plus'), document.createTextNode(trSafe(tr, 'chat.insertCursor')));
        insertBtn.title = trSafe(tr, 'chat.insertCursor');
        insertBtn.addEventListener('click', () => insertReplyAtCursor(msg.content));
        actions.appendChild(insertBtn);

        const replaceBtn = document.createElement('button');
        replaceBtn.type = 'button';
        replaceBtn.className = 'chat-act-replace-sel';
        replaceBtn.append(svgEl('i-edit'), document.createTextNode(trSafe(tr, 'chat.replaceSelection')));
        replaceBtn.title = trSafe(tr, 'chat.replaceSelection');
        replaceBtn.addEventListener('click', () => replaceReplySelection(msg.content));
        actions.appendChild(replaceBtn);
      }
      const copy = document.createElement('button');
      copy.type = 'button';
      const setCopyBtn = (done) => {
        copy.innerHTML = '';
        copy.append(svgEl(done ? 'i-check' : 'i-copy'), document.createTextNode(done ? tr('copied') : tr('copy')));
      };
      setCopyBtn(false);
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(msg.content);
          setCopyBtn(true);
          toast(tr('copied'));
          setTimeout(() => setCopyBtn(false), 1600);
        } catch (_) {
          toast(tr('copyFailed'), { error: true });
        }
      });
      actions.appendChild(copy);
      const regen = document.createElement('button');
      regen.type = 'button';
      regen.append(svgEl('i-refresh'), document.createTextNode(tr('chat.regenerate')));
      regen.title = tr('chat.regenerateHint');
      regen.addEventListener('click', () => {
        const s = active();
        if (!s || busy) return;
        const idx = s.messages.indexOf(msg);
        const prev = idx > 0 ? s.messages[idx - 1] : null;
        if (!prev || prev.role !== 'user') return;
        // 保留附件，删掉当前 assistant 让用户消息回到待发送态
        const atts = (prev.attachments || []).map((a) => ({ ...a, status: 'ready' }));
        s.messages = s.messages.filter((m) => m !== msg && m !== prev);
        persist();
        renderMessages();
        send(prev.content, atts);
      });
      actions.appendChild(regen);
      wrap.appendChild(actions);
    }

    if (msg.status === 'error') {
      const retry = document.createElement('div');
      retry.className = 'chat-msg-actions';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.append(svgEl('i-refresh'), document.createTextNode(tr('chat.retry')));
      btn.addEventListener('click', () => {
        const s = active();
        if (!s || busy) return;
        const idx = s.messages.indexOf(msg);
        const last = idx > 0 ? s.messages[idx - 1] : null;
        if (!last || last.role !== 'user') return;
        s.messages = s.messages.filter((m) => m !== msg);
        last.status = 'ready';
        last.attachments = (last.attachments || []).map((a) => ({ ...a, status: 'ready' }));
        persist();
        renderMessages();
        send(last.content, last.attachments);
      });
      retry.appendChild(btn);
      wrap.appendChild(retry);
    }

    if (msg.id) {
      msgDomMap.set(msg.id, { wrap, statusEl: status, bodyEl: body });
    }
    return wrap;
  }

  function updateApplyState() {
    if (!applyView) return;
    const total = applyView.changeCount;
    const accepted = applyView.acceptedCount();
    const partial = total > 0 && accepted < total;
    btnApplyAccept.textContent = total ? tr('chat.acceptChanges', { a: accepted, t: total }) : tr('chat.noApply');
    const needsConfirm = !applyWarningEl.classList.contains('hidden') && !!document.getElementById('apply-confirm');
    const confirmed = !needsConfirm || !!document.getElementById('apply-confirm')?.checked;
    const hardBlocked = applyErrors.length > 0 && applyAppliedCount === 0;
    btnApplyAccept.disabled = accepted === 0 || !confirmed || hardBlocked;
    btnApplyAll.classList.toggle('hidden', !partial || hardBlocked || !confirmed);
    applyMetaEl.textContent = total ? tr('chat.selectedChanges', { a: accepted, t: total }) : tr('chat.noChanges');
  }

  function showApplyWarnings(warnings, { infoHints = [], requireConfirm = false } = {}) {
    if (!warnings.length && !infoHints.length) {
      applyWarningEl.classList.add('hidden');
      applyWarningEl.innerHTML = '';
      return;
    }
    applyWarningEl.classList.remove('hidden');
    applyWarningEl.innerHTML = '';
    if (infoHints.length) {
      const info = document.createElement('div');
      info.className = 'chat-patch-hint is-info';
      info.textContent = infoHints.join('；');
      applyWarningEl.appendChild(info);
    }
    if (warnings.length) {
      const title = document.createElement('div');
      title.innerHTML = '<strong>' + tr('chat.attention') + '</strong>';
      const detail = document.createElement('div');
      detail.className = 'chat-patch-hint is-partial';
      detail.textContent = warnings.join('；') + '。';
      applyWarningEl.append(title, detail);
    }
    const mustConfirm = requireConfirm
      || warnings.some((w) => /截断|不完整|长度上限|围栏不成对|改动了正文文字|跳过/.test(w));
    if (mustConfirm && applyAppliedCount > 0) {
      const confirm = document.createElement('label');
      confirm.className = 'apply-confirm';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.id = 'apply-confirm';
      box.addEventListener('change', updateApplyState);
      confirm.appendChild(box);
      confirm.appendChild(document.createTextNode(tr('chat.confirmComplete')));
      applyWarningEl.appendChild(confirm);
    }
  }

  function openApply(msg) {
    if (!msg || !String(msg.content || '').trim()) {
      toast(tr('chat.noApplyContent'), { error: true });
      return;
    }
    const parsed = msg.patch && msg.patch.length ? { edits: msg.patch } : parseEdits(msg.content);
    if (!parsed.edits.length) {
      toast(tr('chat.notEditPatch'), { error: true });
      return;
    }

    const docText = editor.cm.getValue();
    const docLines = docText.split('\n');
    const applied = applyEdits(docLines, parsed.edits, 1);
    applyErrors = applied.errors || [];
    applyAppliedCount = applied.appliedCount || 0;
    applyPartial = Boolean(applied.partial);
    applyMsg = msg;
    applyScope = {
      snapshot: docText,
      from: { line: 0, ch: 0 },
      to: { line: docLines.length - 1, ch: (docLines[docLines.length - 1] || '').length },
    };
    applyScopeEl.textContent = tr('chat.applyScope', { n: docLines.length });

    const newText = applied.lines.join('\n');
    const warnings = [];
    const infoHints = [];
    if (Array.isArray(applied.relocated) && applied.relocated.length) {
      infoHints.push(trSafe(tr, 'chat.patchRelocated', { n: applied.relocated.length }));
    }
    if (applyMsg.finishReason === 'length') warnings.push('模型输出达到长度上限，补丁可能不完整');
    if (applyErrors.length) {
      if (applyPartial) {
        warnings.push(trSafe(tr, 'chat.patchPartialWarn', {
          applied: applyAppliedCount,
          total: parsed.edits.length,
          skipped: applied.skippedCount || applyErrors.length,
          reason: applyErrors[0],
        }));
      } else {
        warnings.push(trSafe(tr, 'chat.patchFailedHint', { reason: applyErrors[0] }));
      }
    }
    if (!fencesBalanced(newText)) warnings.push('补丁应用后代码围栏不成对，预览可能显示异常');
    // 若用户意图是「排版/整理格式」，复用 agent.js 的内容不变式，防止模型偷偷改文字
    if (/(排版|整理格式|统一格式|规范标题)/.test(String(msg.content || '')) &&
        contentSignature(docText) !== contentSignature(newText)) {
      warnings.push('这次是排版整理，但补丁改动了正文文字，请仔细核对');
    }
    showApplyWarnings(warnings, { infoHints, requireConfirm: applyPartial });

    applyView = buildDiffView(docText, newText);
    if (applyView.onSelectionChange) applyView.onSelectionChange(updateApplyState);
    applyDiffEl.className = 'ai-diff';
    applyDiffEl.innerHTML = '';
    applyDiffEl.appendChild(applyView.node);
    applyMetaEl.classList.remove('error');
    updateApplyState();
    applyDialog.classList.remove('hidden');
  }

  function closeApply() {
    applyDialog.classList.add('hidden');
    applyView = null;
    applyScope = null;
    applyMsg = null;
    applyErrors = [];
    applyAppliedCount = 0;
    applyPartial = false;
  }

  function acceptApply(mode) {
    if (!applyView || !applyScope) return;
    if (applyErrors.length && applyAppliedCount === 0) {
      applyMetaEl.textContent = tr('chat.invalidPatch');
      applyMetaEl.classList.add('error');
      return;
    }
    if (editor.cm.getValue() !== applyScope.snapshot) {
      applyMetaEl.textContent = tr('chat.docChanged');
      applyMetaEl.classList.add('error');
      return;
    }
    const confirmBox = document.getElementById('apply-confirm');
    if (!applyWarningEl.classList.contains('hidden') && confirmBox && !confirmBox.checked) {
      toast(tr('chat.needConfirm'), { error: true });
      return;
    }
    const total = applyView.changeCount;
    const accepted = mode === 'all' ? total : applyView.acceptedCount();
    if (!total || !accepted) {
      toast(tr('chat.noSelected'), { error: true });
      return;
    }
    const next = applyView.compose(mode);
    if (onVersionRecorded) {
      onVersionRecorded({
        afterDoc: next,
        label: tr('chat.applyLabel'),
        meta: { source: 'chat', model: applyMsg.model, edits: total },
      });
    }
    editor.cm.operation(() => editor.cm.replaceRange(next, applyScope.from, applyScope.to));
    editor.cm.focus();
    editor.cm.refresh();
    const applied = accepted;
    const all = total;
    closeApply();
    pushSystemNote(tr('chat.appliedNote', { a: applied, t: all }));
    toast(applied === all ? tr('chat.accepted') : tr('chat.appliedPartial', { a: applied, t: all }));
  }

  function pushSystemNote(text) {
    const s = ensureSession();
    const note = { id: uid(), role: 'system', content: text, ts: Date.now(), status: 'sent' };
    s.messages.push(note);
    s.updatedAt = Date.now();
    persist();
    if (renderedSessionId === s.id) appendMessageNode(note);
    else renderMessages();
    renderSessions();
  }

  function pruneStaleMessageNodes(session) {
    if (!session) return;
    const validIds = new Set((session.messages || []).map((m) => m.id).filter(Boolean));
    for (const [id, entry] of msgDomMap.entries()) {
      if (!validIds.has(id)) {
        if (entry.wrap && entry.wrap.parentNode === messagesEl) entry.wrap.remove();
        msgDomMap.delete(id);
      }
    }
  }

  function insertReplyAtCursor(text) {
    const content = String(text || '');
    if (!content) return;
    if (typeof onInsertAtCursor === 'function') {
      onInsertAtCursor(content);
      return;
    }
    const ed = resolveEditor();
    if (!ed || !ed.cm) return;
    const cm = ed.cm;
    if (typeof cm.somethingSelected === 'function' && cm.somethingSelected()
        && typeof cm.getCursor === 'function' && typeof cm.replaceRange === 'function') {
      const to = cm.getCursor('to');
      cm.replaceRange(content, to, to);
    } else if (typeof cm.replaceSelection === 'function') {
      cm.replaceSelection(content);
    } else if (typeof cm.replaceRange === 'function') {
      const cur = typeof cm.getCursor === 'function' ? cm.getCursor() : { line: 0, ch: 0 };
      cm.replaceRange(content, cur, cur);
    }
    if (typeof cm.focus === 'function') cm.focus();
    toast(trSafe(tr, 'chat.inserted'));
  }

  function replaceReplySelection(text) {
    const content = String(text || '');
    if (!content) return;
    if (typeof onReplaceSelection === 'function') {
      onReplaceSelection(content);
      return;
    }
    const ed = resolveEditor();
    if (!ed || !ed.cm) return;
    const cm = ed.cm;
    const hadSel = typeof cm.somethingSelected === 'function' && cm.somethingSelected();
    if (typeof cm.replaceSelection === 'function') {
      cm.replaceSelection(content);
    }
    if (typeof cm.focus === 'function') cm.focus();
    toast(trSafe(tr, hadSel ? 'chat.replaced' : 'chat.inserted'));
  }

  function autoGrowInput() {
    if (!inputEl) return;
    const maxH = 160;
    inputEl.style.height = 'auto';
    const next = Math.min(maxH, Math.max(38, inputEl.scrollHeight || 38));
    inputEl.style.height = `${next}px`;
    inputEl.style.overflowY = (inputEl.scrollHeight || 0) > maxH ? 'auto' : 'hidden';
  }

  function appendMessageNode(msg) {
    const s = active();
    if (!s || renderedSessionId !== s.id) {
      renderMessages();
      return;
    }
    emptyEl.classList.add('hidden');
    if (emptyEl.parentNode === messagesEl) emptyEl.remove();
    const node = messageNode(msg);
    messagesEl.appendChild(node);
    pruneStaleMessageNodes(s);
    requestAnimationFrame(() => scrollMessagesToBottom());
  }

  function replaceMessageNode(msg) {
    if (!msg || !msg.id) return false;
    const s = active();
    if (!s || renderedSessionId !== s.id) return false;
    const existing = msgDomMap.get(msg.id);
    if (!existing || !existing.wrap.isConnected) return false;
    const wasNearBottom = isNearBottom(110);
    const next = messageNode(msg);
    existing.wrap.replaceWith(next);
    if (wasNearBottom) {
      requestAnimationFrame(() => scrollMessagesToBottom());
    } else {
      updateJumpBottomBtn();
    }
    return true;
  }

  function renderMessages() {
    streamRenderer.cancel();
    msgDomMap.clear();
    messagesEl.innerHTML = '';
    const s = active();
    renderedSessionId = s ? s.id : null;
    messagesEl.classList.toggle('is-busy', busy);
    emptyEl.classList.toggle('hidden', !!(s && s.messages.length));
    if (!s || !s.messages.length) {
      messagesEl.appendChild(emptyEl);
      updateJumpBottomBtn();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const msg of s.messages) frag.appendChild(messageNode(msg));
    messagesEl.appendChild(frag);
    requestAnimationFrame(() => scrollMessagesToBottom());
  }

  function renderAttachments() {
    attachmentsEl.innerHTML = '';
    for (const a of attachments) {
      const item = document.createElement('div');
      item.className = 'chat-attach';
      if (a.isImage && a.preview) {
        const img = document.createElement('img');
        img.src = a.preview;
        img.title = a.name;
        item.appendChild(img);
      } else {
        const icon = document.createElement('span');
        icon.className = 'ca-icon';
        icon.appendChild(svgEl('i-file'));
        item.appendChild(icon);
      }
      const name = document.createElement('span');
      name.className = 'ca-name';
      name.title = a.path || a.name;
      name.textContent = a.name;
      const status = document.createElement('span');
      status.className = 'ca-status ' + (a.status || 'ready');
      status.textContent =
        a.status === 'sending' ? tr('chat.sending') : a.status === 'sent' ? tr('chat.sent') : a.status === 'error' ? tr('chat.failed') : tr('chat.ready');
      // 图片附件可切换发送方式：只给路径（省 token）/ 以 data URL 发送（多模态）
      if (a.isImage) {
        const modeBtn = document.createElement('button');
        modeBtn.className = 'ca-mode mini-btn' + (a.mode === 'dataurl' ? ' on' : '');
        modeBtn.title = a.mode === 'dataurl' ? tr('chat.imgModeDataTip') : tr('chat.imgModePathTip');
        modeBtn.textContent = a.mode === 'dataurl' ? tr('chat.imgModeImage') : tr('chat.imgModePath');
        modeBtn.addEventListener('click', async () => {
          if (a.mode === 'path') {
            try {
              a.dataUrl = await imageToCompressedDataUrl(a.path);
              a.mode = 'dataurl';
            } catch (e) {
              toast(tr('chat.readImageFail') + ipc.describeError(e), { error: true });
            }
          } else {
            a.mode = 'path';
          }
          renderAttachments();
          updateSendState();
        });
        item.appendChild(modeBtn);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ca-del mini-btn';
      del.title = tr('chat.removeAttach');
      del.setAttribute('aria-label', tr('chat.removeAttach'));
      del.appendChild(svgEl('i-close'));
      del.addEventListener('click', () => {
        attachments = attachments.filter((x) => x.id !== a.id);
        renderAttachments();
      });
      item.append(name, status, del);
      attachmentsEl.appendChild(item);
    }
  }

  /** 把本地图片读成压缩后的 data URL（长边≤1200，JPEG 0.82），避免大图撑爆 token/请求体。 */
  async function imageToCompressedDataUrl(path) {
    const b64 = await ipc.fetchImageAsBase64(path);
    const raw = `data:image/${imageMime(path)};base64,${b64}`;
    // SVG 无法用 canvas 栅格化时直接回退原值
    if (/svg/i.test(path)) return raw;
    try {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve; img.onerror = reject; img.src = raw;
      });
      const maxSide = 1200;
      const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
      if (scale >= 1 && raw.length < 700_000) return raw;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.82);
    } catch (_) {
      return raw; // 压缩失败仍发送原图
    }
  }

  async function addPaths(paths) {
    const list = Array.isArray(paths) ? paths : [paths];
    for (const path of list) {
      if (!path || attachments.some((a) => a.path === path)) continue;
      const name = path.split(/[\\/]/).pop() || path;
      const isImage = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(path);
      const a = {
        id: uid(),
        path,
        name,
        isImage,
        preview: isImage ? ipc.convertFileSrc(path) : '',
        // 图片发送模式：path=只给路径（省 token） | dataurl=以 data URL 发送（需模型支持视觉）
        mode: isImage ? 'path' : '',
        dataUrl: '',
        status: 'ready',
        text: '',
      };
      attachments.push(a);
      if (isImage) {
        toast(tr('chat.imgPathHint'), { duration: 3000 });
      }
      if (!isImage) {
        if (!TEXT_ATTACH_RE.test(path)) {
          a.text = tr('chat.binaryAttach');
        } else {
          try {
            const content = String(await ipc.readFile(path) || '');
            a.text = content.slice(0, MAX_TEXT_ATTACH);
            a.truncated = content.length > MAX_TEXT_ATTACH;
          } catch (e) {
            a.status = 'error';
            a.text = tr('chat.attachReadFail', { e: ipc.describeError(e) });
          }
        }
      }
    }
    renderAttachments();
  }

  async function pickAttachments() {
    const paths = await ipc.pickAnyFiles();
    if (paths.length) await addPaths(paths);
  }

  async function copyKbCitation(cite) {
    if (!cite) return;
    const title = String(cite.title || cite.displayPath || '知识资料').replace(/[\[\]]/g, '');
    const file = String(cite.displayPath || '').trim().replace(/\s+/g, '%20');
    const anchor = String(cite.anchorTitle || '').split(' / ').pop().trim();
    const target = `${file}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`;
    const markdown = `[${title}](${target})`;
    try {
      await navigator.clipboard.writeText(markdown);
      toast(tr('chat.kbCitationCopied'));
    } catch (_) {
      toast(tr('chat.kbCitationCopyFailed'), { error: true });
    }
  }

  async function copyKbHit(cite) {
    if (!cite) return;
    const includeAbs = Boolean(prefs.kbCopyAbsolutePath);
    let absolutePath = '';
    if (includeAbs && knowledgeService && cite.sourceId) {
      try {
        const res = await knowledgeService.resolve(cite.sourceId, cite.revision || '', {
          noteId: cite.noteId || '',
          anchorHash: cite.anchorHash || '',
          line: Array.isArray(cite.lineRange) ? Number(cite.lineRange[0] || 0) : 0,
        });
        if (res && res.path) absolutePath = res.path;
      } catch (_) {}
    }
    const markdown = formatKnowledgeHitCopy(cite, { includeAbsolutePath: includeAbs, absolutePath });
    try {
      await navigator.clipboard.writeText(markdown);
      toast(tr('chat.kbHitCopied'));
    } catch (_) {
      toast(tr('chat.kbCitationCopyFailed'), { error: true });
    }
  }

  async function openKbCitation(cite, { viewMode = '' } = {}) {
    if (!knowledgeService || !cite || !cite.sourceId) return;
    try {
      const startLine = Array.isArray(cite.lineRange) ? Number(cite.lineRange[0] || 0) : 0;
      const res = await knowledgeService.resolve(cite.sourceId, cite.revision || '', {
        noteId: cite.noteId || '',
        anchorHash: cite.anchorHash || '',
        line: startLine,
      });
      if (res.status === 'unavailable' || !res.path) {
        toast(res.message || tr('chat.kbFailedTag'), { error: true });
        return;
      }
      if (res.status === 'stale') {
        toast(tr('chat.kbStaleWarn'), { duration: 4000 });
        if (onOpenPath) await onOpenPath(res.path, { line: 0, viewMode });
        return;
      }
      if (isPathDirty && isPathDirty(res.path)) {
        toast(tr('chat.kbDirtyWarn'), { duration: 4000 });
      }
      const targetLine = Number.isInteger(res.line) ? res.line : startLine;
      if (res.message && /锚点/.test(res.message)) toast(res.message, { duration: 3000 });
      if (onOpenPath) await onOpenPath(res.path, { line: targetLine, viewMode });
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  function buildContextMessage(attList = attachments, knowledgeHits = [], rawHistory = [], userQuery = '') {
    const ctx = contextMode === 'off' ? null : getContext();
    let currentDoc = null;
    let selection = null;
    if (ctx) {
      const cm = editor.cm;
      const docStr = String(ctx.doc || cm.getValue());
      const hasSel = cm.somethingSelected();
      const onlySel = contextMode === 'selection' && hasSel;
      const a = cm.getCursor('from');
      const b = cm.getCursor('to');
      const headCursor = cm.getCursor('head') || a;
      const cursorLine = Math.max(1, (headCursor ? headCursor.line : 0) + 1);
      currentDoc = { path: ctx.path, name: ctx.name, doc: docStr, cursorLine };
      if (onlySel) {
        selection = {
          onlySelection: true,
          fromLine: Math.min(a.line, b.line) + 1,
          toLine: Math.max(a.line, b.line) + 1,
          cursorLine,
        };
      } else if (hasSel) {
        selection = {
          onlySelection: false,
          fromLine: Math.min(a.line, b.line) + 1,
          toLine: Math.max(a.line, b.line) + 1,
          cursorLine,
        };
      }
    }
    const viewModeName = { editor: '源码', split: '分屏', preview: '预览（所见即所得）' }[prefs.viewMode] || '分屏';
    return buildContext({
      currentDoc,
      selection,
      attachments: attList,
      history: rawHistory,
      knowledgeHits,
      viewModeName,
      query: userQuery,
    });
  }

  async function applyModel(name) {
    const clean = String(name || '').trim();
    if (!clean) return;
    try {
      const cfg = await ipc.aiConfigGet();
      await ipc.aiConfigSet({
        provider: cfg.provider || 'custom',
        baseUrl: cfg.base_url || '',
        model: clean,
        apiKey: null,
        temperature: cfg.temperature ?? 0.3,
        maxTokens: cfg.max_tokens ?? 4096,
        extraBody: cfg.extra_body || '{}',
        skipTemperature: !!cfg.skip_temperature,
      });
      activeModel = clean;
      if (knowledgeService && knowledgeService.getSelectedIds().length) {
        toast(tr('chat.kbModelChanged', { m: clean }), { duration: 4000 });
      } else {
        toast(tr('chat.modelSwitched', { m: clean }));
      }
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  async function renderModels() {
    const cfg = await ipc.aiConfigGet().catch(() => ({}));
    activeModel = cfg.model || activeModel || '';
    const list = getModels();
    if (activeModel && !list.includes(activeModel)) list.unshift(activeModel);
    modelSel.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = tr('chat.noModel');
      modelSel.appendChild(empty);
    }
    list.forEach((name) => {
      const o = document.createElement('option');
      o.value = name;
      o.textContent = name;
      modelSel.appendChild(o);
    });
    const add = document.createElement('option');
    add.value = '__add__';
    add.textContent = tr('chat.addModel');
    modelSel.appendChild(add);
    modelSel.value = activeModel || (list[0] || '');
  }

  async function cancelStream() {
    turnCancelled = true;
    if (activeKbOpId && knowledgeService) {
      try { await knowledgeService.cancel(activeKbOpId); } catch (_) {}
    }
    if (!streamRequestId) return;
    try {
      await ipc.aiChatStreamCancel(streamRequestId);
    } catch (_) {}
  }

  async function send(text, overrideAttachments = null) {
    const content = String(text || inputEl.value || '').trim();
    if (!content || busy) return;
    pushInputHistory(content);
    historyCursor = -1;
    const suggested = recommendSkill(content);
    if (suggested) toast(tr('chat.skillSuggest', { n: suggested.name }), { duration: 3500 });
    const s = ensureSession();
    const usedAttachments = overrideAttachments || attachments.map((a) => ({ ...a }));
    if (s.messages.length === 0) s.title = titleFrom(content);

    const userMsg = {
      id: uid(),
      role: 'user',
      content,
      ts: Date.now(),
      status: 'sending',
      attachments: usedAttachments.map((a) => ({ ...a, status: 'sending' })),
    };
    s.messages.push(userMsg);
    const assistantMsg = { id: uid(), role: 'assistant', content: '', ts: Date.now(), status: 'sending', liveStage: {} };
    s.messages.push(assistantMsg);
    activeAssistantMsg = assistantMsg;
    setBusyState(true);
    inputEl.value = '';
    autoGrowInput();
    attachments = [];
    renderAttachments();
    if (renderedSessionId === s.id) {
      appendMessageNode(userMsg);
      appendMessageNode(assistantMsg);
    } else {
      renderMessages();
    }
    persist();
    updateSendState();

    const turnId = uid();
    activeTurnId = turnId;
    turnCancelled = false;
    const turnDocSnapshot = editor && editor.cm ? String(editor.cm.getValue() || '').split('\n') : [];

    try {
      const prevHistory = s.messages
        .filter((m) => m.status !== 'error' && m !== assistantMsg && m !== userMsg)
        .map((m) => ({ role: m.role, content: m.content }));
      const selectedKbIds = knowledgeService ? knowledgeService.getSelectedIds() : [];
      let kbHits = [];
      let kbRelated = [];
      let kbState = 'off';
      let kbError = '';
      let kbTrace = null;
      let kbRawRes = null;
      let kbQueryUsed = '';
      let kbWallMs = null;

      const runKbQuery = selectedKbIds.length > 0 && knowledgeService && !shouldSkipKnowledgeQuery(content);
      if (runKbQuery) {
        const kbOpId = `kbq-${turnId}`;
        activeKbOpId = kbOpId;
        assistantMsg.status = 'searching_kb';
        streamRenderer.flushNow(assistantMsg);
        updateSendState();
        const kbQuery = resolveRetrievalQuery(content, prevHistory) || content;
        kbQueryUsed = kbQuery;
        const kbStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
        try {
          const kbRes = await knowledgeService.query({
            query: kbQuery,
            baseIds: selectedKbIds,
            maxHits: 6,
            tokenBudget: DEFAULT_KB_BUDGET,
            operationId: kbOpId,
          });
          kbWallMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - kbStart;
          if (activeTurnId !== turnId || activeId !== s.id || turnCancelled || kbRes.status === 'cancelled') {
            assistantMsg.status = 'stopped';
            userMsg.status = 'stopped';
            userMsg.attachments.forEach((a) => (a.status = 'ready'));
            return;
          }
          kbRawRes = kbRes;
          kbHits = Array.isArray(kbRes.hits) ? kbRes.hits : [];
          kbRelated = normalizeRelatedHits(kbRes.relatedHits);
          kbState = kbRes.status || (kbHits.length ? 'ok' : 'empty');
          kbTrace = {
            traceId: kbRes.traceId || `tr-${turnId}`,
            baseIds: selectedKbIds.slice(),
            query: kbQuery,
            createdAt: Date.now(),
          };
        } catch (err) {
          kbWallMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - kbStart;
          if (activeTurnId !== turnId || activeId !== s.id || turnCancelled) {
            assistantMsg.status = 'stopped';
            userMsg.status = 'stopped';
            userMsg.attachments.forEach((a) => (a.status = 'ready'));
            return;
          }
          kbState = 'failed';
          kbError = ipc.describeError(err);
          toast(tr('chat.kbFail') + ' ' + kbError, { error: true, duration: 5000 });
        } finally {
          if (activeKbOpId === kbOpId) activeKbOpId = null;
        }
      }

      if (turnCancelled || activeTurnId !== turnId || activeId !== s.id) {
        assistantMsg.status = 'stopped';
        userMsg.status = 'stopped';
        userMsg.attachments.forEach((a) => (a.status = 'ready'));
        return;
      }

      const rawHistory = s.messages
        .filter((m) => m.status !== 'error' && m !== assistantMsg)
        .map((m) => ({ role: m.role, content: m.content }));
      // 多技能叠加：所有固定技能 + 本次斜杠技能，限制总长度防止 prompt 膨胀
      const activeSkills = [...pinnedSkillIds.map((id) => getSkill(id)), onceSkillId ? getSkill(onceSkillId) : null]
        .filter(Boolean);
      let skillBudget = 6000;
      const skillPrompts = [];
      for (const sk of activeSkills) {
        const promptText = fillSkillVariables(sk.prompt, skillValues[sk.id]);
        const chunk = `\n当前启用的技能：${sk.name}\n${promptText}`.slice(0, skillBudget);
        if (chunk.length < 20) break;
        skillPrompts.push(chunk);
        skillBudget -= chunk.length;
      }
      const skill = skillPrompts.length ? { name: activeSkills[0].name } : null;
      const hasSelection = contextMode === 'selection'
        || Boolean(editor && editor.cm && typeof editor.cm.somethingSelected === 'function' && editor.cm.somethingSelected());
      const effectiveWebSearch = webSearch && !shouldSkipWebSearch(content, { hasSelection });
      const ctxBuilt = buildContextMessage(usedAttachments, kbHits, rawHistory, content);
      const kbTelemetry = kbState !== 'off'
        ? extractRetrievalTelemetry(kbRawRes, {
          usedCount: (ctxBuilt.usedSources || []).length,
          fallbackElapsedMs: kbWallMs,
          query: kbQueryUsed,
        })
        : null;
      if (kbState !== 'off') {
        assistantMsg.liveStage = {
          ...(assistantMsg.liveStage || {}),
          kbDone: true,
          kbState,
          kbHitCount: (ctxBuilt.usedSources || []).length,
          kbCacheHit: Boolean(kbTelemetry?.cacheHit),
          kbElapsedMs: kbTelemetry?.elapsedMs ?? kbWallMs,
        };
      }
      const sourceProtocol = buildSourceSystemPrompt({
        webSearch: effectiveWebSearch,
        kbState,
        kbHitCount: (ctxBuilt.usedSources || []).length,
        profiles: (ctxBuilt.usedSources || []).map((h) => h.profile).filter(Boolean),
        hasStale: (ctxBuilt.usedSources || []).some((h) => h.freshness === 'stale'),
      });
      const system = [
        '你是 LAME 编辑器内的 Markdown 协作 Agent。回答要简洁、具体、可执行。',
        '默认使用简体中文；用户用英文提问时用英文回答。',
        EDITOR_KNOWLEDGE,
        '当用户要求修改文档/选区时，只输出编辑指令，不要输出解释或整篇文档：',
        'REPLACE 起-止\n新内容（可多行）\nDELETE 起-止\nINSERT N\n新内容（可多行）\nEND',
        '行号必须取自带行号的原文；只输出改动行，没改的行不要重复。只是问问题时正常回答，不要输出编辑指令。',
        sourceProtocol,
        skillPrompts.join(''),
      ]
        .filter(Boolean)
        .join('\n');
      const history = ctxBuilt.history;
      let messages = [{ role: 'system', content: system }, ...history];
      if (ctxBuilt.ctxText) {
        messages = mergeReferenceIntoLastUser(messages, ctxBuilt.ctxText);
      }
      // 多模态图片：把以 data URL 发送的图片作为独立 content part 附在最后一条 user 消息上。
      // 没有图片时保持纯字符串 content，兼容所有 OpenAI 兼容服务商。
      const visionParts = usedAttachments
        .filter((a) => a.isImage && a.mode === 'dataurl' && a.dataUrl)
        .map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl } }));
      if (visionParts.length) {
        const last = messages[messages.length - 1];
        if (last && last.role === 'user') {
          if (Array.isArray(last.content)) {
            last.content = [...last.content, ...visionParts];
          } else {
            last.content = [
              { type: 'text', text: String(last.content || content) },
              ...visionParts,
            ];
          }
        } else {
          messages.push({ role: 'user', content: [{ type: 'text', text: content }, ...visionParts] });
        }
      }

      if (ctxBuilt.warnings.includes('doc_clipped')) {
        toast(tr('chat.ctxTruncated'), { duration: 3200 });
      }

      const requestId = uid();
      streamRequestId = requestId;
      assistantMsg.status = effectiveWebSearch ? 'searching' : 'streaming';
      streamRenderer.flushNow(assistantMsg);
      updateSendState();
      let searchState = effectiveWebSearch ? 'pending' : 'off';
      let searchError = '';
      const unlisten = await listen('ai-chat-stream', (event) => {
        const p = event.payload || {};
        if (p.request_id !== requestId) return;
        const payload = p.payload || {};
        if (p.type === 'searching') {
          if (!assistantMsg.content) {
            assistantMsg.status = 'searching';
            streamRenderer.flushNow(assistantMsg);
          }
        } else if (p.type === 'search_error') {
          searchState = 'failed';
          searchError = String(payload.message || '');
          toast(tr('chat.searchFail') + ' ' + searchError, { error: true, duration: 5000 });
        } else if (p.type === 'search_done') {
          searchState = 'ok';
          if (!assistantMsg.content) {
            assistantMsg.status = 'streaming';
            streamRenderer.flushNow(assistantMsg);
          }
        } else if (p.type === 'thinking') {
          if (!assistantMsg.content) {
            assistantMsg.status = 'thinking';
            streamRenderer.flushNow(assistantMsg);
          }
        } else if (p.type === 'chunk') {
          const delta = String(payload.delta || '');
          if (!delta) return;
          const isFirstChunk = assistantMsg.content.length === 0;
          assistantMsg.content += delta;
          assistantMsg.status = 'streaming';
          if (isFirstChunk) streamRenderer.flushNow(assistantMsg);
          else streamRenderer.schedule(assistantMsg);
        } else if (p.type === 'cancelled') {
          assistantMsg.status = 'stopped';
        }
      });

      let res;
      try {
        const writeIntent = /(写|创作|扩写|续写|翻译|rewrite|translate|写一篇|起草)/i.test(content);
        const budgetKind = writeIntent ? 'write' : 'chat';
        res = await ipc.aiChatStream(requestId, messages, {
          maxTokens: outputBudget(budgetKind), temperature: 0.3, webSearch: effectiveWebSearch,
        });
      } finally {
        unlisten();
        streamRenderer.cancel();
        streamRequestId = null;
      }

      assistantMsg.content = String(res.content || assistantMsg.content || '').trim();
      const detected = parseEdits(assistantMsg.content);
      if (detected.edits.length) {
        assistantMsg.patch = attachEditAnchors(detected.edits, turnDocSnapshot, 1);
      }
      assistantMsg.status = res.cancelled || res.finish_reason === 'cancelled' ? 'stopped' : 'sent';
      assistantMsg.model = res.model;
      assistantMsg.latency = res.latency_ms;
      assistantMsg.finishReason = res.finish_reason;
      // 联网来源：后端结构化的 url_citation + 正文里的链接标注，去重后随会话持久化
      const cites = extractCitations(assistantMsg.content, res.citations);
      if (cites.length) {
        assistantMsg.citations = cites;
        // 把正文里的 [1] [2] 编号标注转成指向来源的可点击链接
        assistantMsg.content = linkCitationMarks(assistantMsg.content, cites);
      }
      // 固化联网状态：失败或未联网时明确标记，避免用户误以为已查证
      if (effectiveWebSearch) {
        assistantMsg.searchState = searchState;
        if (searchState === 'failed') assistantMsg.searchError = searchError;
      }
      // 固化知识库审计、检索遥测与实际注入的来源（被预算裁掉的命中不写入 kbCitations）
      if (kbState !== 'off') {
        assistantMsg.kbState = kbState;
        if (kbError) assistantMsg.kbError = kbError;
        if (kbTelemetry) assistantMsg.kbTelemetry = kbTelemetry;
        if (kbTrace) {
          assistantMsg.knowledgeTrace = {
            ...kbTrace,
            usedHitIds: (ctxBuilt.usedSources || []).map((h) => h.citationId),
          };
        }
        const normKb = normalizeKnowledgeHits(ctxBuilt.usedSources);
        if (normKb.length) assistantMsg.kbCitations = normKb;
        if (kbRelated.length) assistantMsg.kbRelated = kbRelated;
      }
      userMsg.status = res.cancelled ? 'stopped' : 'sent';
      userMsg.attachments.forEach((a) => (a.status = res.cancelled ? 'ready' : 'sent'));
      s.updatedAt = Date.now();
    } catch (e) {
      const msg = ipc.describeError(e);
      assistantMsg.content = msg;
      assistantMsg.status = 'error';
      userMsg.status = 'error';
      userMsg.attachments.forEach((a) => (a.status = 'error'));
      if (/配置|API Key|Base URL|还没/i.test(msg)) {
        assistantMsg.content = `${msg}\n\n` + tr('chat.configureAI');
      }
    } finally {
      streamRenderer.cancel();
      delete assistantMsg.liveStage;
      if (activeTurnId === turnId) activeTurnId = null;
      if (activeAssistantMsg === assistantMsg) activeAssistantMsg = null;
      activeKbOpId = null;
      turnCancelled = false;
      setBusyState(false);
      onceSkillId = null; // 斜杠命令只作用于本次请求
      updateSkillChip();
      s.updatedAt = Date.now();
      persist();
      const replacedUser = replaceMessageNode(userMsg);
      const replacedAsst = replaceMessageNode(assistantMsg);
      if (!replacedUser || !replacedAsst) {
        renderMessages();
      } else {
        pruneStaleMessageNodes(s);
      }
      renderSessions();
      updateSendState();
    }
  }

  function sendIcon(name) {
    return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#${name}" /></svg>`;
  }

  function refreshTokenHintNow() {
    if (busy) return;
    const ctx = contextMode === 'off' ? null : getContext();
    const cm = editor && editor.cm ? editor.cm : null;
    const docStr = ctx ? String(ctx.doc || (cm ? cm.getValue() : '')) : '';
    const hasSel = Boolean(ctx && cm && typeof cm.somethingSelected === 'function' && cm.somethingSelected());
    const a = hasSel && typeof cm.getCursor === 'function' ? cm.getCursor('from') : null;
    const b = hasSel && typeof cm.getCursor === 'function' ? cm.getCursor('to') : null;
    const headCur = ctx && cm && typeof cm.getCursor === 'function' ? (cm.getCursor('head') || a) : null;
    const selFromLine = a && b ? Math.min(a.line, b.line) + 1 : 0;
    const selToLine = a && b ? Math.max(a.line, b.line) + 1 : 0;
    const selLen = hasSel && typeof cm.getSelection === 'function' ? String(cm.getSelection() || '').length : 0;
    const cursorLine = headCur ? headCur.line + 1 : 0;
    const docKey = buildDocEstimateKey({
      contextMode,
      docStr,
      hasSel,
      selFromLine,
      selToLine,
      selLen,
      cursorLine,
      attachments,
    });
    let baseEst = cachedDocEstimate.est;
    if (cachedDocEstimate.key !== docKey) {
      const built = buildContextMessage(attachments);
      baseEst = built.ctxText ? estimateTokens(built.ctxText) : 0;
      cachedDocEstimate = { key: docKey, est: baseEst };
    }
    const inputVal = inputEl.value || '';
    const inputEst = inputVal ? estimateTokens(inputVal) : 0;
    let hintText = tr('chat.sendHint', { est: baseEst + inputEst });
    if (prefs.chatEnterToSend) {
      hintText = hintText.replace('⌘↵', '↵');
    }
    hintEl.textContent = hintText;
  }

  function updateSendState({ deferHint = false } = {}) {
    const hasText = !!inputEl.value.trim();
    if (busy) {
      clearTimeout(sendHintTimer);
      sendBtn.disabled = false;
      sendBtn.innerHTML = `${sendIcon('i-close')} ` + tr('stop');
      hintEl.textContent = streamRequestId ? tr('chat.generatingStop') : tr('chat.waiting');
      return;
    }
    sendBtn.disabled = !hasText;
    sendBtn.innerHTML = `${sendIcon('i-send')} ` + tr('send');
    if (deferHint) {
      clearTimeout(sendHintTimer);
      sendHintTimer = setTimeout(refreshTokenHintNow, 100);
    } else {
      clearTimeout(sendHintTimer);
      refreshTokenHintNow();
    }
  }

  function fillPrompt(text) {
    inputEl.value = text || '';
    autoGrowInput();
    inputEl.focus();
    updateSendState();
  }

  function askWithSelection(optsOrPrompt = {}, maybeOpts = {}) {
    let text = '';
    let prompt = '';
    let autoSend = false;
    if (typeof optsOrPrompt === 'string') {
      prompt = optsOrPrompt;
      text = String(maybeOpts?.text || '');
      autoSend = Boolean(maybeOpts?.autoSend);
    } else if (optsOrPrompt && typeof optsOrPrompt === 'object') {
      text = String(optsOrPrompt.text || '');
      prompt = String(optsOrPrompt.prompt || '');
      autoSend = Boolean(optsOrPrompt.autoSend);
    }
    setOpen(true);
    ensureSession();
    const ed = resolveEditor();
    const hasLiveSel = Boolean(ed && ed.cm && typeof ed.cm.somethingSelected === 'function' && ed.cm.somethingSelected());
    if (hasLiveSel) {
      setContextMode('selection');
    }
    let composed = prompt.trim();
    if (text.trim() && !hasLiveSel) {
      const quoted = text.trim().split('\n').map((l) => `> ${l}`).join('\n');
      composed = composed ? `${composed}\n\n${quoted}` : `${quoted}\n\n`;
    }
    if (composed) {
      inputEl.value = composed;
      autoGrowInput();
      updateSendState();
    }
    if (autoSend && inputEl.value.trim() && !busy) {
      send();
    } else {
      setTimeout(() => {
        inputEl.focus();
        const end = inputEl.value.length;
        inputEl.setSelectionRange(end, end);
      }, 40);
    }
  }

  function showEditTemplates(anchor) {
    showMenu(anchor, [
      ...listEditTemplatesSafe().map((t) => ({
        label: `${t.label} · ${t.hint}`,
        onClick: () => agentEdit.open(t.id, { source: 'agent' }),
      })),
      { sep: true },
      { title: tr('chat.tplHint1') },
    ]);
  }

  function showTemplates(anchor) {
    showMenu(anchor, [
      ...listChatTemplatesSafe().map((t) => ({
        label: t.label,
        onClick: () => fillPrompt(t.prompt),
      })),
      { sep: true },
      { title: tr('chat.tplHint2') },
    ]);
  }

  function showSkills(anchor) {
    const all = listSkills();
    const items = [];
    if (!all.length) {
      items.push({ title: tr('chat.noSkills') });
      items.push({ label: tr('chat.importSkill'), onClick: () => openSkillsManager() });
      showMenu(anchor, items);
      return;
    }
    items.push({ title: tr('chat.skillsHint') });
    for (const skill of all) {
      const pinned = pinnedSkillIds.includes(skill.id);
      items.push({ title: `${skill.name} — ${skill.description || tr('noDesc')}` });
      items.push({
        label: pinned ? tr('chat.skillUnpin', { n: skill.name }) : tr('chat.skillPin', { n: skill.name }),
        checked: pinned,
        onClick: () => {
          if (pinned) pinnedSkillIds = pinnedSkillIds.filter((id) => id !== skill.id);
          else if (pinnedSkillIds.length < 5) pinnedSkillIds.push(skill.id); // 最多 5 个，防止 prompt 膨胀
          else { toast(tr('chat.tooManySkills'), { error: true }); return; }
          savePinnedSkills();
          updateSkillChip();
          toast(pinned ? tr('chat.skillDisabled', { n: skill.name }) : tr('chat.skillPinned', { n: skill.name }));
        },
      });
      items.push({ label: tr('chat.skillOnce', { n: skill.name }), onClick: () => useSkill(skill.id, true) });
      items.push({ sep: true });
    }
    items.push({ label: tr('chat.manageSkills'), onClick: () => openSkillsManager() });
    showMenu(anchor, items);
  }

  const skillValues = {}; // 技能 {{变量}} 的取值，按技能 id 存，随会话使用
  async function useSkill(id, once = false) {
    const skill = getSkill(id);
    if (!skill) return;
    // 含 {{变量}} 的技能：逐个询问取值（promptDialog 返回 Promise）
    const vars = skillVariables(skill.prompt);
    if (vars.length) {
      for (const v of vars) {
        const val = await promptDialog({ title: tr('chat.skillVarTitle', { v }), label: skill.name, value: skillValues[id]?.[v] || '' });
        if (val == null) return;
        (skillValues[id] ||= {})[v] = String(val);
      }
    }
    if (once) {
      onceSkillId = id;
      toast(tr('chat.skillThisTime', { n: skill.name }));
    } else {
      if (!pinnedSkillIds.includes(id)) {
        if (pinnedSkillIds.length >= 5) { toast(tr('chat.tooManySkills'), { error: true }); return; }
        pinnedSkillIds.push(id);
        savePinnedSkills();
      }
    }
    updateSkillChip();
    if (!inputEl.value.trim()) fillPrompt(`${fillSkillVariables(skill.prompt, skillValues[id])}\n\n请根据当前文档上下文回答。`);
    inputEl.focus();
  }

  function updateSkillChip() {
    const pinned = pinnedSkillIds.map((id) => getSkill(id)).filter(Boolean);
    const once = onceSkillId ? getSkill(onceSkillId) : null;
    const names = [...pinned.map((s) => s.name), ...(once ? [once.name] : [])];
    skillChip.textContent = names.length
      ? `${once && !pinned.length ? tr('chat.once') : tr('chat.skill')}：${names.join('、')}${names.length > 2 ? ` +${names.length - 2}` : ''}`
      : tr('chat.skill');
    skillChip.classList.toggle('on', names.length > 0);
  }

  // 输入框里敲 "/" 弹出技能列表，支持输入 "/关键词" 过滤，选中后带走 "/xxx"，技能只作用于本次请求
  let lastSlashSig = '';
  function handleSlash() {
    const all = listSkills();
    if (!all.length) return false;
    const val = inputEl.value;
    const pos = inputEl.selectionStart;
    const before = val.slice(0, pos);
    const match = /(?:^|\s)\/([^\s]*)$/.exec(before);
    if (!match) {
      lastSlashSig = '';
      return false;
    }
    const query = (match[1] || '').toLowerCase();
    const slashStart = before.length - match[1].length - 1;
    const sig = `${slashStart}:${query}`;
    if (sig === lastSlashSig) return false;
    const filtered = query
      ? all.filter((sk) => `${sk.name} ${sk.description || ''}`.toLowerCase().includes(query))
      : all;
    if (!filtered.length) return false;
    lastSlashSig = sig;
    const items = filtered.map((skill) => ({
      label: `/${skill.name}`,
      hint: skill.description,
      onClick: () => {
        const tail = inputEl.value.slice(pos).trimStart();
        const head = inputEl.value.slice(0, slashStart);
        inputEl.value = head + tail;
        inputEl.setSelectionRange(head.length, head.length);
        lastSlashSig = '';
        autoGrowInput();
        useSkill(skill.id, true);
        updateSendState();
      },
    }));
    items.push({ sep: true }, { title: tr('escCancel') });
    showMenu(inputEl, items);
    return true;
  }

  /* ---------------------------------------------------------------- 技能管理弹窗 */
  const skillsDialog = $('skills-dialog');
  const skillsListEl = $('skills-list');
  const skillsFormEl = $('skills-editor-form');
  const skillsEmptyEl = $('skills-editor-empty');
  const skillNameEl = $('skill-name');
  const skillDescEl = $('skill-desc');
  const skillPromptEl = $('skill-prompt');
  const skillMsgEl = $('skills-form-msg');
  let editingSkillId = null;

  function openSkillsManager() {
    skillsDialog.classList.remove('hidden');
    editingSkillId = null;
    renderSkillsList();
    showSkillEditor(null);
  }

  function closeSkillsManager() {
    skillsDialog.classList.add('hidden');
  }

  function renderSkillsList() {
    const all = listSkills();
    $('skills-count').textContent = `${all.length} / ${MAX_SKILLS}`;
    skillsListEl.innerHTML = '';
    if (!all.length) {
      const empty = document.createElement('div');
      empty.className = 'skills-list-empty';
      empty.textContent = tr('chat.skillMgrEmpty');
      skillsListEl.appendChild(empty);
      return;
    }
    all.forEach((sk) => {
      const isPinned = pinnedSkillIds.includes(sk.id);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'skills-list-item' + (editingSkillId === sk.id ? ' on' : '');
      const pin = document.createElement('span');
      pin.className = 'skills-list-pin' + (isPinned ? ' pinned' : '');
      if (isPinned) pin.appendChild(svgEl('i-pin', 'ico'));
      pin.title = isPinned ? tr('chat.skillEnabled') : tr('chat.skillNotEnabled');
      const name = document.createElement('span');
      name.className = 'skills-list-name';
      name.textContent = sk.name;
      const desc = document.createElement('span');
      desc.className = 'skills-list-desc';
      desc.textContent = sk.description || tr('noDesc');
      item.appendChild(pin); item.appendChild(name); item.appendChild(desc);
      item.addEventListener('click', () => showSkillEditor(sk));
      skillsListEl.appendChild(item);
    });
  }

  function showSkillEditor(skill) {
    const hasDraft = Boolean(skill);
    editingSkillId = skill && skill.id ? skill.id : null;
    skillsEmptyEl.classList.toggle('hidden', hasDraft);
    skillsFormEl.classList.toggle('hidden', !hasDraft);
    skillMsgEl.textContent = '';
    if (!hasDraft) { renderSkillsList(); return; }
    skillNameEl.value = skill.name || '';
    skillDescEl.value = skill.description || '';
    skillPromptEl.value = skill.prompt || '';
    const isSaved = Boolean(editingSkillId);
    $('skill-delete').classList.toggle('hidden', !isSaved);
    $('skill-export').classList.toggle('hidden', !isSaved);
    renderSkillsList();
    if (!isSaved) setTimeout(() => skillNameEl.focus(), 0);
  }

  function formMessage(text, error = false) {
    skillMsgEl.textContent = text;
    skillMsgEl.className = 'skills-form-msg' + (error ? ' err' : ' ok');
  }

  function saveCurrentSkill() {
    const r = upsertSkill(
      { name: skillNameEl.value, description: skillDescEl.value, prompt: skillPromptEl.value },
      editingSkillId
    );
    if (!r.ok) { formMessage(r.error, true); return; }
    pinnedSkillIds = pinnedSkillIds.map((id) => id === editingSkillId ? r.skill.id : id);
    savePinnedSkills();
    if (onceSkillId === editingSkillId) onceSkillId = r.skill.id;
    editingSkillId = r.skill.id;
    $('skill-delete').classList.toggle('hidden', false);
    $('skill-export').classList.toggle('hidden', false);
    updateSkillChip();
    renderSkillsList();
    formMessage(tr('saved'));
  }

  async function importSkillFiles() {
    const files = await ipc.pickAnyFiles();
    if (!files.length) return;
    let count = 0;
    let lastErr = '';
    for (const f of files) {
      if (!/\.(md|markdown|txt)$/i.test(f)) continue;
      try {
        const text = await ipc.readFile(f);
        const r = parseSkillMarkdown(text);
        if (!r.ok) { lastErr = `${f}：${r.error}`; continue; }
        const saved = upsertSkill(r.skill);
        if (!saved.ok) { lastErr = `${f}：${saved.error}`; continue; }
        count++;
      } catch (e) {
        lastErr = `${f}：${(e && e.message) || e}`;
      }
    }
    renderSkillsList();
    if (count) formMessage(tr('chat.skillImported', { n: count }));
    else if (lastErr) formMessage(lastErr, true);
  }

  function pasteSkill() {
    showMenu($('skill-paste'), [
      { title: tr('chat.skillPasteHint') },
      { label: tr('chat.skillFromClipboard'), onClick: async () => {
        try {
          const text = await navigator.clipboard.readText();
          const r = parseSkillMarkdown(text);
          if (!r.ok) { formMessage(r.error, true); return; }
          skillNameEl.value = r.skill.name;
          skillDescEl.value = r.skill.description || '';
          skillPromptEl.value = r.skill.prompt;
          editingSkillId = null;
          skillsEmptyEl.classList.add('hidden');
          skillsFormEl.classList.remove('hidden');
          $('skill-delete').classList.add('hidden');
          $('skill-export').classList.add('hidden');
          formMessage(tr('chat.skillParsed'));
          renderSkillsList();
        } catch (e) {
          formMessage(tr('chat.clipboardFail') + ((e && e.message) || e), true);
        }
      } },
    ]);
  }

  function exportCurrentSkill() {
    const sk = getSkill(editingSkillId);
    if (!sk) return;
    const blob = new Blob([toSkillMarkdown(sk)], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${sk.name.replace(/[\\/:*?"<>|]/g, '_')}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function updateContextChip() {
    contextBtn.classList.toggle('on', contextMode !== 'off');
    const labels = { doc: tr('chat.ctxDoc'), selection: tr('chat.ctxSel'), off: tr('chat.ctxOff') };
    contextBtn.textContent = tr('chat.ctxButton', { m: labels[contextMode] || labels.doc });
    contextBtn.title = tr('chat.ctxHint');
  }

  function setContextMode(mode) {
    if (!['doc', 'selection', 'off'].includes(mode)) return;
    contextMode = mode;
    save(CONTEXT_MODE_KEY, mode);
    updateContextChip();
    updateSendState();
  }

  function updateWebChip() {
    if (!webBtn) return;
    webBtn.classList.toggle('on', webSearch);
    webBtn.innerHTML = '';
    webBtn.append(svgEl('i-globe'), document.createTextNode(tr('chat.webSearch')));
    webBtn.setAttribute('aria-pressed', String(webSearch));
    webBtn.title = tr('chat.webSearchHint');
  }

  function toggleWebSearch() {
    webSearch = !webSearch;
    save(WEB_SEARCH_KEY, webSearch);
    updateWebChip();
    toast(tr(webSearch ? 'chat.webOn' : 'chat.webOff'));
  }

  function updateKbChip() {
    if (!kbBtn) return;
    if (!knowledgeService) {
      kbBtn.classList.add('hidden');
      return;
    }
    const ids = knowledgeService.getSelectedIds();
    kbBtn.classList.toggle('on', ids.length > 0);
    kbBtn.textContent = ids.length ? tr('chat.kbSelected', { n: ids.length }) : tr('chat.kbOff');
    kbBtn.title = tr('chat.kbHint');
  }

  async function toggleKbFromMenu(baseId) {
    if (!knowledgeService) return;
    const selected = knowledgeService.getSelectedIds();
    if (!selected.includes(baseId) && !knowledgeService.isDisclosed()) {
      const ok = await ipc.confirmDialog(tr('kb.disclosureMsg'), {
        title: tr('kb.disclosureTitle'),
        kind: 'info',
      });
      if (!ok) return;
      knowledgeService.markDisclosed();
    }
    knowledgeService.toggleBase(baseId);
    updateKbChip();
  }

  function showKbMenu(anchor) {
    if (!knowledgeService) return;
    const { bases, selectedIds } = knowledgeService.getState();
    const enabledBases = bases.filter((b) => !b.usageStatus || b.usageStatus === 'enabled');
    const items = enabledBases.map((b) => ({
      label: `${selectedIds.includes(b.id) ? '✓ ' : ''}${b.name}`,
      hint: tr('chat.kbFileCount', { n: b.sourceCount || 0 }),
      onClick: () => toggleKbFromMenu(b.id),
    }));
    if (items.length) items.push({ sep: true });
    items.push({
      label: tr('chat.kbManage'),
      onClick: () => { if (onManageKnowledge) onManageKnowledge(); },
    });
    showMenu(anchor, items);
  }

  function isOpen() {
    return !panel.classList.contains('hidden');
  }

  function setOpen(open) {
    panel.classList.toggle('hidden', !open);
    if (splitter) splitter.classList.toggle('hidden', !open);
    const btnChat = $('btn-chat');
    if (btnChat) btnChat.classList.toggle('active', open);
    const sbChat = $('sb-chat');
    if (sbChat) sbChat.classList.toggle('on', open);
    prefs.chatVisible = open;
    savePrefs();
    if (onLayoutChange) onLayoutChange();
    setTimeout(() => {
      if (editorRefresh) editorRefresh();
      if (open) inputEl.focus();
    }, 30);
  }

  let editorRefresh = null;
  function setRefresh(fn) {
    editorRefresh = fn;
  }

  // 拦截聊天消息/来源卡内的外链，避免 Tauri WebView 整页跳转
  messagesEl.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('#')) return;
    if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
      e.preventDefault();
      e.stopPropagation();
      ipc.openPath(href).catch((err) => toast(ipc.describeError(err), { error: true }));
    }
  });
  messagesEl.addEventListener('scroll', updateJumpBottomBtn, { passive: true });
  if (jumpBottomBtn) {
    if (!jumpBottomBtn.querySelector('svg')) {
      jumpBottomBtn.innerHTML = '';
      jumpBottomBtn.append(svgEl('i-arrow-down'), document.createTextNode(trSafe(tr, 'chat.jumpBottom')));
    }
    jumpBottomBtn.addEventListener('click', () => scrollMessagesToBottom({ smooth: true }));
  }

  // 事件绑定
  if ($('chat-new')) $('chat-new').addEventListener('click', () => newSession());
  if (sessionPill) {
    sessionPill.addEventListener('click', () => setSessionsCollapsed(!isSessionsCollapsed()));
  }
  if (sessionFilterEl) {
    sessionFilterEl.addEventListener('input', () => {
      sessionFilter = String(sessionFilterEl.value || '').trim();
      renderSessions();
    });
    sessionFilterEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (sessionFilterEl.value) {
          sessionFilterEl.value = '';
          sessionFilter = '';
          renderSessions();
        } else {
          setSessionsCollapsed(true);
          inputEl.focus();
        }
      }
    });
  }
  if (searchSessionBtn) {
    searchSessionBtn.addEventListener('click', async () => {
      if (sessionFilterEl) {
        setSessionsCollapsed(false);
        sessionFilterEl.focus();
        return;
      }
      const q = await promptDialog({ title: tr('chat.searchSession'), label: tr('chat.searchSessionHint'), value: sessionFilter });
      sessionFilter = String(q || '').trim();
      renderSessions();
    });
  }
  if ($('chat-close')) $('chat-close').addEventListener('click', () => setOpen(false));
  if ($('chat-templates')) $('chat-templates').addEventListener('click', (e) => showTemplates(e.currentTarget));
  if ($('chat-edit')) $('chat-edit').addEventListener('click', (e) => showEditTemplates(e.currentTarget));
  if ($('chat-skills')) $('chat-skills').addEventListener('click', (e) => showSkills(e.currentTarget));
  if ($('chat-attach')) $('chat-attach').addEventListener('click', () => pickAttachments());
  modelSel.addEventListener('change', async () => {
    if (modelSel.value === '__add__') {
      modelSel.value = activeModel || (getModels()[0] || '');
      // 跳到设置里「添加模型」处，统一在设置中维护清单
      openSettings({ focus: 'ai-add-model' });
      return;
    }
    await applyModel(modelSel.value);
  });
  onModelsChange(() => renderModels());
  if ($('apply-close')) $('apply-close').addEventListener('click', closeApply);
  if ($('apply-cancel')) $('apply-cancel').addEventListener('click', closeApply);
  if ($('apply-accept')) $('apply-accept').addEventListener('click', () => acceptApply('accepted'));
  if ($('apply-all')) $('apply-all').addEventListener('click', () => acceptApply('all'));
  applyDialog.addEventListener('pointerdown', (e) => {
    if (e.target === applyDialog) closeApply();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && skillsDialog && !skillsDialog.classList.contains('hidden')) {
      e.preventDefault();
      closeSkillsManager();
      return;
    }
    if (applyDialog.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeApply();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!btnApplyAccept.disabled) acceptApply('accepted');
    }
  });
  if ($('chat-export')) {
    $('chat-export').addEventListener('click', () => {
      const s = active();
      if (!s || !s.messages.length) {
        toast(tr('chat.sessionEmpty'), { error: true });
        return;
      }
      const blob = new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `lame-chat-${Date.now()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }
  if ($('chat-clear')) {
    $('chat-clear').addEventListener('click', async () => {
      const s = active();
      if (!s || !s.messages.length) return;
      const ok = await ipc.confirmDialog(tr('chat.clearSessionConfirm'));
      if (!ok) return;
      s.messages = [];
      s.title = tr('chat.newSession');
      s.updatedAt = Date.now();
      persist();
      renderSessions();
      renderMessages();
    });
  }
  if (sessionsToggleBtn) {
    if (!sessionsToggleBtn.querySelector('svg')) {
      sessionsToggleBtn.textContent = '';
      sessionsToggleBtn.appendChild(svgEl('i-chevron-down'));
    }
    sessionsToggleBtn.addEventListener('click', () => {
      setSessionsCollapsed(!isSessionsCollapsed());
    });
  }
  if (skillChip) skillChip.addEventListener('click', (e) => showSkills(e.currentTarget));
  if (kbBtn) kbBtn.addEventListener('click', (e) => showKbMenu(e.currentTarget));
  if (knowledgeService) {
    knowledgeService.subscribe(() => updateKbChip());
    if (typeof knowledgeService.subscribeProgress === 'function') {
      knowledgeService.subscribeProgress((p) => {
        if (!p || !activeKbOpId || p.operationId !== activeKbOpId || !activeAssistantMsg) return;
        if (p.type === 'reranking' || p.messageCode === 'reranking') {
          activeAssistantMsg.status = 'reranking_kb';
          activeAssistantMsg.liveStage = {
            ...(activeAssistantMsg.liveStage || {}),
            rerankCandidates: Number(p.total || p.done || 0),
          };
          streamRenderer.flushNow(activeAssistantMsg);
        }
      });
    }
  }
  if (webBtn) webBtn.addEventListener('click', toggleWebSearch);
  if (contextBtn) {
    contextBtn.addEventListener('click', (e) => {
      showMenu(e.currentTarget, [
        { label: tr('chat.ctxDoc'), hint: contextMode === 'doc' ? '✓' : '', onClick: () => setContextMode('doc') },
        { label: tr('chat.ctxSel'), hint: contextMode === 'selection' ? '✓' : '', onClick: () => setContextMode('selection') },
        { sep: true },
        { label: tr('chat.ctxOffFull'), hint: contextMode === 'off' ? '✓' : '', onClick: () => setContextMode('off') },
      ]);
    });
  }
  // 技能管理弹窗事件
  if ($('skills-close')) $('skills-close').addEventListener('click', closeSkillsManager);
  if (skillsDialog) {
    skillsDialog.addEventListener('pointerdown', (e) => { if (e.target === skillsDialog) closeSkillsManager(); });
  }
  if ($('skill-new')) {
    $('skill-new').addEventListener('click', () => showSkillEditor({ id: null, name: '', description: '', prompt: '', isNew: true }));
  }
  if ($('skill-import')) $('skill-import').addEventListener('click', importSkillFiles);
  if ($('skill-paste')) $('skill-paste').addEventListener('click', pasteSkill);
  if ($('skill-save')) $('skill-save').addEventListener('click', saveCurrentSkill);
  if ($('skill-cancel')) $('skill-cancel').addEventListener('click', () => showSkillEditor(null));
  if ($('skill-delete')) {
    $('skill-delete').addEventListener('click', () => {
      const sk = getSkill(editingSkillId);
      if (!sk) return;
      showMenu($('skill-delete'), [
        { title: tr('chat.skillDeleteConfirm', { n: sk.name }) },
        { label: tr('delete'), onClick: () => {
          deleteSkill(sk.id);
          pinnedSkillIds = pinnedSkillIds.filter((id) => id !== sk.id);
          savePinnedSkills();
          if (onceSkillId === sk.id) onceSkillId = null;
          updateSkillChip();
          showSkillEditor(null);
          formMessage(tr('deleted'));
        } },
      ]);
    });
  }
  if ($('skill-export')) $('skill-export').addEventListener('click', exportCurrentSkill);

  inputEl.addEventListener('input', () => {
    autoGrowInput();
    updateSendState({ deferHint: true });
  });
  /** 根据用户输入与技能 name/description 的关键词重合度推荐技能（不自动启用，只提示）。 */
  function recommendSkill(text) {
    const q = String(text || '').toLowerCase();
    if (q.length < 4 || pinnedSkillIds.length || onceSkillId) return null;
    let best = null; let bestScore = 0;
    for (const sk of listSkills()) {
      const terms = `${sk.name} ${sk.description || ''}`.toLowerCase().split(/[\s,，、/·]+/).filter((t) => t.length >= 2);
      let score = 0;
      for (const t of terms) if (q.includes(t)) score += t.length;
      if (score > bestScore) { bestScore = score; best = sk; }
    }
    return bestScore >= 4 ? best : null;
  }

  /** 输入 @ 时列出工作区 Markdown 文件供引用，选中后作为附件加入。 */
  async function handleAtMention() {
    const ws = getWorkspace();
    if (!ws || ws === '__global__') return false;
    try {
      const root = await ipc.listDir(ws);
      const files = (root.entries || root || [])
        .filter((e) => !e.is_dir && /\.(md|markdown|txt)$/i.test(e.name))
        .slice(0, 60);
      if (!files.length) return false;
      showMenu(inputEl, files.map((f) => ({
        label: f.name,
        hint: '@引用',
        onClick: () => {
          // 把 @文件名 插到光标处，并把文件作为附件加入
          const pos = inputEl.selectionStart;
          const before = inputEl.value.slice(0, pos).replace(/@[^@\s]*$/, '');
          inputEl.value = before + '@' + f.name + ' ' + inputEl.value.slice(pos);
          autoGrowInput();
          inputEl.focus();
          addPaths([f.path]);
        },
      })));
      return true;
    } catch (_) {
      return false;
    }
  }

  let lastAtPos = -1;
  inputEl.addEventListener('input', () => {
    const pos = inputEl.selectionStart;
    const before = inputEl.value.slice(0, pos);
    const at = before.lastIndexOf('@');
    if (at >= 0 && pos - at <= 20 && !/\s/.test(before.slice(at + 1)) && at !== lastAtPos) {
      lastAtPos = at;
      handleAtMention();
    } else if (at < 0 || /\s/.test(before.slice(at + 1))) {
      lastAtPos = -1;
    }
    if (/(?:^|\s)\/([^\s]*)$/.test(before)) {
      handleSlash();
    } else {
      lastSlashSig = '';
    }
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        send();
        return;
      }
      if (prefs.chatEnterToSend && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        send();
        return;
      }
    }
    // ↑ 在光标位于首行且无选区时召回上一条输入历史（不干扰多行正常编辑）
    if (e.key === 'ArrowUp' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const pos = inputEl.selectionStart;
      if (pos === inputEl.selectionEnd && (pos === 0 || inputEl.value.lastIndexOf('\n', pos - 1) < 0)) {
        const next = historyPrev(inputEl.value);
        if (next != null) {
          e.preventDefault();
          inputEl.value = next;
          inputEl.setSelectionRange(next.length, next.length);
          autoGrowInput();
          updateSendState({ deferHint: true });
        }
      }
    }
    // ↓ 仅在光标位于末行且处于历史翻阅态时切换下一条历史（不干扰多行正常编辑）
    if (e.key === 'ArrowDown' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const pos = inputEl.selectionStart;
      if (historyCursor >= 0 && pos === inputEl.selectionEnd && inputEl.value.indexOf('\n', pos) < 0) {
        const next = historyNext();
        if (next != null) {
          e.preventDefault();
          inputEl.value = next;
          inputEl.setSelectionRange(next.length, next.length);
          autoGrowInput();
          updateSendState({ deferHint: true });
        }
      }
    }
  });
  sendBtn.addEventListener('click', () => {
    if (busy) {
      cancelStream();
      return;
    }
    send();
  });

  emptyEl.addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-edit-template]');
    if (editBtn) {
      agentEdit.open(editBtn.dataset.editTemplate, { source: 'agent' });
      return;
    }
    const btn = e.target.closest('[data-template]');
    if (!btn) return;
    const tpl = (typeof chatTemplateById === 'function' ? chatTemplateById(btn.dataset.template) : null)
      || listChatTemplatesSafe().find((x) => x.id === btn.dataset.template || x.label === btn.textContent.trim());
    if (tpl) fillPrompt(tpl.prompt);
  });

  // 拖放事件由 Tauri 的全局路径事件转发进来；这里只维护视觉反馈
  panel.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dropDepth++;
    panel.classList.add('chat-dropping');
  });
  panel.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dropDepth = Math.max(0, dropDepth - 1);
    if (!dropDepth) panel.classList.remove('chat-dropping');
  });
  panel.addEventListener('dragover', (e) => e.preventDefault());
  panel.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropDepth = 0;
    panel.classList.remove('chat-dropping');
    // 文件路径统一交给 Tauri 的 onDragDropEvent 处理（main.js 按落点坐标分流）。
    // 这里若再用 dataTransfer.files 添加一次，两个路径会重复添加同一附件。
    // 浏览器原生 drop 只处理纯文本拖入，用于非 Tauri 环境。
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) return;
    const text = e.dataTransfer?.getData?.('text/plain') || '';
    if (text.trim()) {
      inputEl.value = (inputEl.value ? inputEl.value + '\n' : '') + text;
      autoGrowInput();
      updateSendState({ deferHint: true });
    }
  });

  function init() {
    setOpen(!!prefs.chatVisible);
    ensureSession();
    setSessionsCollapsed(isSessionsCollapsed(), { persistPref: false });
    renderSessions();
    renderMessages();
    renderAttachments();
    updateContextChip();
    updateKbChip();
    updateSkillChip();
    updateWebChip();
    autoGrowInput();
    updateSendState();
    renderModels();
    // 切换界面语言后重绘动态文案（会话/消息/上下文/技能/发送状态）
    document.addEventListener('languagechange', () => {
      if (jumpBottomBtn) {
        jumpBottomBtn.innerHTML = '';
        jumpBottomBtn.append(svgEl('i-arrow-down'), document.createTextNode(trSafe(tr, 'chat.jumpBottom')));
      }
      renderSessions();
      renderMessages();
      renderAttachments();
      updateContextChip();
      updateKbChip();
      updateSkillChip();
      updateWebChip();
      updateSendState();
    });
  }

  return {
    init,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen()),
    isOpen,
    setRefresh,
    refreshContext: () => {
      updateContextChip();
      updateSendState();
    },
    addPaths,
    attachFiles: pickAttachments,
    fillPrompt,
    askWithSelection,
    openEditor: (id = null, opts = {}) =>
      agentEdit.open(id, {
        source: opts.source || 'agent',
        initialInstruction: opts.initialInstruction || '',
      }),
    isEditOpen: () => agentEdit.isOpen(),
    getWorkspace,
    contextRect: () => panel.getBoundingClientRect(),
  };
}
