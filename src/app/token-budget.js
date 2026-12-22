// token 估算与预算：对话链路与编辑链路共用，避免两处实现漂移。
// 估算不求精确，只求「同向且不偏离数量级」——中文约 1 token/字，英文约 4 字符/token，
// 数字按半字符折算。给用户的提示与给模型的预算都用这一份。

export function estimateTokens(text) {
  const s = String(text || '');
  let units = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code > 0x2e80) units += 1.0;      // CJK（现代主流模型实测约 0.6–0.9 token/字，按 1.0 留余量）
    else if (/[0-9]/.test(ch)) units += 0.5;
    else if (/\s/.test(ch)) units += 0.25;
    else units += 0.25;                   // 英文约 4 字符 1 token
  }
  return Math.max(1, Math.round(units));
}

/** 按任务类型给输出预算：写作/翻译类需要更长输出，问答/补丁较短。 */
export function outputBudget(kind, contextText = '') {
  const ctxTokens = estimateTokens(contextText);
  const caps = {
    chat: 2048,
    write: 4096,
    translate: 4096,
    patch: Math.max(1200, Math.min(8192, Math.round(ctxTokens * 0.5) + 400)),
  };
  return caps[kind] || caps.chat;
}

export const DEFAULT_INPUT_BUDGET = 128000;
export const DEFAULT_KB_BUDGET = 2400;
export const DEFAULT_DOC_BUDGET = Infinity;
export const DEFAULT_ATTACH_BUDGET = Infinity;
export const DEFAULT_HISTORY_BUDGET = 16000;

/** 按估算 token 上限按行或字符截断文本。 */
export function trimTextToTokens(text, maxTokens) {
  const s = String(text || '');
  if (!s || maxTokens <= 0) return { text: '', truncated: !!s };
  if (!Number.isFinite(maxTokens)) return { text: s, truncated: false };
  if (estimateTokens(s) <= maxTokens) return { text: s, truncated: false };
  const ratio = maxTokens / Math.max(1, estimateTokens(s));
  let cut = Math.max(1, Math.floor(s.length * ratio));
  while (cut > 1 && estimateTokens(s.slice(0, cut)) > maxTokens) {
    cut = Math.max(1, Math.floor(cut * 0.85));
  }
  return { text: s.slice(0, cut), truncated: true };
}

/**
 * 统一上下文配额分配：默认不截断当前文档与文本附件（doc/attachments 为 Infinity），
 * 仅在显式传入有限预算时裁剪；知识命中与多轮历史按预算控制。
 */
export function allocateContextBudgets({
  totalBudget = DEFAULT_INPUT_BUDGET,
  kbBudget = DEFAULT_KB_BUDGET,
  docBudget = DEFAULT_DOC_BUDGET,
  attachBudget = DEFAULT_ATTACH_BUDGET,
  historyBudget = DEFAULT_HISTORY_BUDGET,
  skillTokens = 0,
  hasKnowledge = false,
} = {}) {
  const safeTotal = Math.max(2000, totalBudget);
  const reserveSkill = Math.min(Math.max(0, skillTokens), Math.round(safeTotal * 0.3));
  let remaining = Math.max(1200, safeTotal - reserveSkill);

  const doc = Number.isFinite(docBudget) && docBudget > 0
    ? Math.min(docBudget, Math.round(remaining * 0.5))
    : Infinity;
  if (Number.isFinite(doc)) remaining -= doc;

  const knowledge = hasKnowledge ? Math.min(kbBudget, Math.round(remaining * 0.45)) : 0;
  remaining -= knowledge;

  const attachments = Number.isFinite(attachBudget) && attachBudget > 0
    ? Math.min(attachBudget, Math.round(remaining * 0.4))
    : Infinity;
  if (Number.isFinite(attachments)) remaining -= attachments;

  const history = Math.min(historyBudget, Math.max(800, remaining));

  return { totalBudget: safeTotal, doc, knowledge, attachments, history, skill: reserveSkill };
}

/**
 * 按 token 预算挑选最近的历史消息。
 * @param {Array<{role,content}>} history 从旧到新
 * @param {number} budget 可用 token 预算（默认 6000）
 * @returns {Array} 被保留的消息（仍是最近的、顺序不变）
 */
export function selectHistory(history, budget = 6000) {
  const kept = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    const cost = estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    if (used + cost > budget && kept.length) break;
    kept.unshift(m);
    used += cost;
  }
  return kept;
}
