// Agent 会话纯工具模块（100% 无 DOM 依赖，可供 Node 单测直接导入）。
// 包含：常量与编辑器自我认知提示词、流式阶段映射、单气泡 rAF 合并节流器、上下文估算缓存键。
import { formatDurationShort } from '../citations.js';
import { t as tr, locale as uiLocale } from '../i18n.js';

export const SESSION_KEY = 'lame.agent.sessions.v1';
export const CONTEXT_MODE_KEY = 'lame.agent.context-mode.v1';
export const WEB_SEARCH_KEY = 'lame.agent.web-search.v1';
export const INPUT_HISTORY_KEY = 'lame.agent.input-history.v1';
export const PINNED_SKILLS_KEY = 'lame.agent.pinned-skills.v1';

export const MAX_TEXT_ATTACH = Infinity;
export const MAX_SESSIONS = 30;          // 每个工作区的会话上限
export const MAX_SESSIONS_TOTAL = 120;   // 所有工作区合计的硬上限（防 localStorage 撑爆）
export const MAX_MESSAGES = 50;
export const TEXT_ATTACH_RE = /\.(md|markdown|txt|json|ya?ml|js|mjs|cjs|ts|tsx|jsx|css|html|htm|xml|csv|log|ini|conf|toml|sql|sh|py|rs|go|java|c|h|cpp|hpp|rb|php|swift|kt|scala|vue|svelte)$/i;

// 聊天用问题模板。会修改文档的编辑能力统一放在 EDIT_TEMPLATES，避免重复入口。
// 编辑器自我认知：注入 system prompt，让 Agent 知道这个编辑器支持什么、文档有什么约定。
// 只保留「影响回答正确性」的事实（约 400 字），不写营销性描述，避免白白占用上下文预算。
export const EDITOR_KNOWLEDGE = [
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

export function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || '') || fallback;
  } catch (_) {
    return fallback;
  }
}

export function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

export const uid = () => 'c' + Math.random().toString(36).slice(2, 9);

export const imageMime = (path) => ({ jpg: 'jpeg', jpeg: 'jpeg', png: 'png', gif: 'gif', webp: 'webp', bmp: 'bmp', svg: 'svg+xml' }[
  (path.split('.').pop() || 'png').toLowerCase()
] || 'png');

export const shortTime = (ts) => {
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

export function trSafe(trFn, key, params = {}) {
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
