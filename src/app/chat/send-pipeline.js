// 消息发送与流式响应管线：知识库检索、技能/上下文/多模态组装、SSE 事件监听、来源固化与取消控制。
import { classifyAssistantReply, detectAutomationIntent } from '../automation/schema.js';
import { listen } from '@tauri-apps/api/event';
import * as ipc from '../ipc.js';
import { toast } from '../ui.js';
import { t as tr } from '../i18n.js';
import { parseEdits, attachEditAnchors } from '../agent.js';
import {
  extractCitations,
  linkCitationMarks,
  normalizeKnowledgeHits,
  normalizeRelatedHits,
  extractRetrievalTelemetry,
} from '../citations.js';
import { outputBudget, DEFAULT_KB_BUDGET } from '../token-budget.js';
import {
  buildSourceSystemPrompt,
  mergeReferenceIntoLastUser,
  resolveRetrievalQuery,
  shouldSkipKnowledgeQuery,
  shouldSkipWebSearch,
} from '../context-builder.js';
import { EDITOR_KNOWLEDGE, uid } from './stream-utils.js';

// The transport has finished. Keep protocol parsing out of streaming and replay.
export async function finishReply(msg, result, snapshot, interrupted) {
  const raw = String(result.content ?? msg.content);
  const reason = result.finish_reason;
  const stopped = interrupted() || result.cancelled || ['cancelled', 'stopped'].includes(reason)
    || ['cancelled', 'stopped'].includes(result.status);
  const done = !stopped && !result.truncated && !result.error && (!result.status || result.status === 'done')
    && (['stop', 'end_turn', 'done', 'completed'].includes(reason) || (!reason && result.status === 'done'));
  msg.content = raw.trim();
  msg.status = stopped ? 'stopped' : done ? 'done' : 'truncated';
  msg.finishReason = reason;
  if (msg.status !== 'done') {
    msg.edits = [];
    if (msg.automationIntent || /(?:`{3,}|~{3,})[ \t]*lame-automation/i.test(raw)) {
      msg.automationProposal = { status: 'error', error: tr(stopped ? 'chat.stopped' : 'auto.incomplete') };
    }
    return;
  }

  const reply = classifyAssistantReply(raw);
  if (reply.kind === 'proposal' || reply.kind === 'error') {
    msg.edits = [];
    if (reply.kind === 'error') {
      msg.automationProposal = { status: 'error', error: reply.error };
      return;
    }
    const bytes = new TextEncoder().encode(JSON.stringify(reply.rule));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    if (interrupted()) {
      msg.status = 'stopped';
      msg.automationProposal = { status: 'error', error: tr('chat.stopped') };
      return;
    }
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
    msg.automationProposal = { status: 'ready', rule: reply.rule, hash };
    return;
  }
  const detected = parseEdits(msg.content);
  if (detected.edits.length) msg.patch = attachEditAnchors(detected.edits, snapshot, 1);
  const cites = extractCitations(msg.content, result.citations);
  if (cites.length) {
    msg.citations = cites;
    msg.content = linkCitationMarks(msg.content, cites);
  }
}

export function createSendPipeline({
  automation,
  service = ipc,
  listenStream = listen,
  dom,
  editor,
  knowledgeService,
  sessionsCtrl,
  rendererCtrl,
  attachmentsCtrl,
  skillsCtrl,
  composerCtrl,
}) {
  const { messagesEl, inputEl } = dom;

  let busy = false;
  let streamRequestId = null;
  let activeTurnId = null;
  let activeKbOpId = null;
  let activeAssistantMsg = null;
  let turnCancelled = false;

  function setBusyState(on) {
    busy = !!on;
    messagesEl.classList.toggle('is-busy', busy);
  }

  async function cancelStream() {
    turnCancelled = true;
    try {
      if (activeKbOpId && knowledgeService) await knowledgeService.cancel(activeKbOpId);
      if (streamRequestId) await service.aiChatStreamCancel(streamRequestId);
    } catch (error) {
      toast(ipc.describeError(error), { error: true });
    }
  }

  async function send(text, overrideAttachments = null, options = {}) {
    const content = String(text || inputEl.value || '').trim();
    if (!content || busy) return;
    const automationIntent = options.automationIntent === true || detectAutomationIntent(content);
    composerCtrl.pushInputHistory(content);
    composerCtrl.resetHistoryCursor();
    const suggested = skillsCtrl.recommendSkill(content);
    if (suggested) toast(tr('chat.skillSuggest', { n: suggested.name }), { duration: 3500 });
    const s = sessionsCtrl.ensureSession();
    const usedAttachments = overrideAttachments || attachmentsCtrl.getAttachments().map((a) => ({ ...a }));
    if (s.messages.length === 0) s.title = sessionsCtrl.titleFrom(content);

    const userMsg = {
      id: uid(),
      role: 'user',
      automationIntent, content,
      ts: Date.now(),
      status: 'sending',
      attachments: usedAttachments.map((a) => ({ ...a, status: 'sending' })),
    };
    s.messages.push(userMsg);
    const assistantMsg = { id: uid(), role: 'assistant', automationIntent, content: '', ts: Date.now(), status: 'sending', liveStage: {} };
    s.messages.push(assistantMsg);
    activeAssistantMsg = assistantMsg;
    setBusyState(true);
    inputEl.value = '';
    composerCtrl.autoGrowInput();
    attachmentsCtrl.clearAttachments();
    attachmentsCtrl.renderAttachments();
    if (rendererCtrl.isRenderedSession(s.id)) {
      rendererCtrl.appendMessageNode(userMsg);
      rendererCtrl.appendMessageNode(assistantMsg);
    } else {
      rendererCtrl.renderMessages();
    }
    sessionsCtrl.persist();
    composerCtrl.updateSendState();

    const turnId = uid();
    activeTurnId = turnId;
    turnCancelled = false;
    const turnDocSnapshot = editor && editor.cm ? String(editor.cm.getValue() || '').split('\n') : [];
    const { streamRenderer } = rendererCtrl;
    const interrupted = () => turnCancelled || activeTurnId !== turnId || sessionsCtrl.getActiveId() !== s.id
      || sessionsCtrl.workspace() !== s.workspace;

    try {
      const prevHistory = s.messages
        .filter((m) => !['error', 'stopped', 'truncated'].includes(m.status) && !m.automationProposal && (!m.automationIntent || m === userMsg) && m !== assistantMsg && m !== userMsg)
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
        composerCtrl.updateSendState();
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
          if (activeTurnId !== turnId || sessionsCtrl.getActiveId() !== s.id || turnCancelled || kbRes.status === 'cancelled') {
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
          if (activeTurnId !== turnId || sessionsCtrl.getActiveId() !== s.id || turnCancelled) {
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

      if (turnCancelled || activeTurnId !== turnId || sessionsCtrl.getActiveId() !== s.id) {
        assistantMsg.status = 'stopped';
        userMsg.status = 'stopped';
        userMsg.attachments.forEach((a) => (a.status = 'ready'));
        return;
      }

      const rawHistory = s.messages
        .filter((m) => !['error', 'stopped', 'truncated'].includes(m.status) && !m.automationProposal && (!m.automationIntent || m === userMsg) && m !== assistantMsg)
        .map((m) => ({ role: m.role, content: m.content }));
      const skillPrompts = skillsCtrl.buildActiveSkillPrompts();
      const hasSelection = composerCtrl.getContextMode() === 'selection'
        || Boolean(editor && editor.cm && typeof editor.cm.somethingSelected === 'function' && editor.cm.somethingSelected());
      const effectiveWebSearch = composerCtrl.isWebSearchEnabled() && !shouldSkipWebSearch(content, { hasSelection });
      const hints = automationIntent ? await automation.proposalHints() : null;
      if (interrupted()) {
        assistantMsg.status = userMsg.status = 'stopped';
        userMsg.attachments.forEach(a => { a.status = 'ready'; });
        return;
      }
      const ctxBuilt = composerCtrl.buildContextMessage(usedAttachments, kbHits, rawHistory, content, hints, skillPrompts);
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
        ctxBuilt.automationPrompt || [
          '当用户要求修改文档/选区时，只输出编辑指令，不要输出解释或整篇文档：',
          'REPLACE 起-止\n新内容（可多行）\nDELETE 起-止\nINSERT N\n新内容（可多行）\nEND',
          '行号必须取自带行号的原文；只输出改动行，没改的行不要重复。只是问问题时正常回答，不要输出编辑指令。',
        ].join('\n'),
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
      composerCtrl.updateSendState();
      let searchState = effectiveWebSearch ? 'pending' : 'off';
      let searchError = '';
      const unlisten = await listenStream('ai-chat-stream', (event) => {
        const p = event.payload || {};
        if (p.request_id !== requestId || turnCancelled) return;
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
        } else if (p.type === 'cancelled' || p.type === 'stopped') {
          turnCancelled = true;
          assistantMsg.status = 'stopped';
        }
      });

      let res;
      try {
        const writeIntent = /(写|创作|扩写|续写|翻译|rewrite|translate|写一篇|起草)/i.test(content);
        const budgetKind = writeIntent ? 'write' : 'chat';
        if (interrupted()) {
          assistantMsg.status = userMsg.status = 'stopped';
          userMsg.attachments.forEach(a => { a.status = 'ready'; });
          return;
        }
        res = await service.aiChatStream(requestId, messages, {
          maxTokens: outputBudget(budgetKind), temperature: 0.3, webSearch: effectiveWebSearch,
        });
      } finally {
        unlisten();
        streamRenderer.cancel();
        streamRequestId = null;
      }

      await finishReply(assistantMsg, res, turnDocSnapshot, interrupted);
      assistantMsg.model = res.model;
      assistantMsg.latency = res.latency_ms;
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
      userMsg.status = assistantMsg.status === 'done' ? 'sent' : assistantMsg.status;
      userMsg.attachments.forEach(a => { a.status = userMsg.status === 'sent' ? 'sent' : 'ready'; });
      s.updatedAt = Date.now();
    } catch (e) {
      delete assistantMsg.patch;
      delete assistantMsg.automationProposal;
      if (turnCancelled) {
        assistantMsg.status = userMsg.status = 'stopped';
        userMsg.attachments.forEach(a => { a.status = 'ready'; });
        return;
      }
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
      streamRequestId = null;
      turnCancelled = false;
      setBusyState(false);
      skillsCtrl.clearOnceSkill(); // 斜杠命令只作用于本次请求
      s.updatedAt = Date.now();
      sessionsCtrl.persist();
      const replacedUser = rendererCtrl.replaceMessageNode(userMsg);
      const replacedAsst = rendererCtrl.replaceMessageNode(assistantMsg);
      if (!replacedUser || !replacedAsst) {
        rendererCtrl.renderMessages();
      } else {
        rendererCtrl.pruneStaleMessageNodes(s);
      }
      sessionsCtrl.renderSessions();
      composerCtrl.updateSendState();
    }
  }

  if (knowledgeService && typeof knowledgeService.subscribeProgress === 'function') {
    knowledgeService.subscribeProgress((p) => {
      if (!p || !activeKbOpId || p.operationId !== activeKbOpId || !activeAssistantMsg) return;
      if (p.type === 'reranking' || p.messageCode === 'reranking') {
        activeAssistantMsg.status = 'reranking_kb';
        activeAssistantMsg.liveStage = {
          ...(activeAssistantMsg.liveStage || {}),
          rerankCandidates: Number(p.total || p.done || 0),
        };
        rendererCtrl.streamRenderer.flushNow(activeAssistantMsg);
      }
    });
  }

  return {
    isBusy: () => busy,
    getStreamRequestId: () => streamRequestId,
    cancelStream,
    send,
  };
}
