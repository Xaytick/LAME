// Agent 会话侧边栏（薄入口 / 门面，核心子模块位于 ./chat/*.js）。
// 与编辑器共享当前文档上下文，自己管理会话、消息、附件、技能、引用来源与补丁审核。
//
// 设计取舍：
// - 会话存 localStorage（按工作区隔离），不新建数据库；离线可用、重启可恢复。
// - 附件不把二进制塞进 localStorage：图片默认只给路径（省 token），可切到多模态模式
//   把图片以 data URL 随请求发送（需服务商支持 vision）；文本文件读前若干字符作摘要。
// - AI 请求复用 ipc.aiChat（密钥仍只在 Rust 侧），失败不静默重试，直接显示可操作错误。
import { prefs, savePrefs } from './store.js';
import { pulseButton, showMenu } from './ui.js';
import { t as tr } from './i18n.js';
import { createAgentEdit } from './agent-edit.js';
import { createSessions } from './chat/sessions.js';
import { createCitationsUi } from './chat/citations-ui.js';
import { createMessageRenderer } from './chat/render.js';
import { createPatchReview } from './chat/patch-review.js';
import { createAttachments } from './chat/attachments.js';
import { createSkillsUi } from './chat/skills-ui.js';
import { automationCard } from './chat/automation-card.js';
import { createAutomationsUI } from './chat/automations-ui.js';
import { createComposer } from './chat/composer.js';
import { createSendPipeline } from './chat/send-pipeline.js';

// ---- 纯逻辑工具函数 re-export（保持与既有调用方和 Node 单测 100% 兼容） ----
export {
  describeLiveStage,
  createStreamRenderer,
  buildDocEstimateKey,
} from './chat/stream-utils.js';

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

export function createChat({
  service, listenStream,
  automation,
  editor,
  getEditor = null,
  getContext,
  getWorkspace, getWorkspaceFiles, getKnowledgeCoverage,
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
  const inputEl = $('chat-input');

  const resolveEditor = () => (typeof getEditor === 'function' ? getEditor() : null) || editor;

  // Agent 编辑模板流程由 Agent 模块统一持有；状态栏、快捷键、菜单都通过本模块调用。
  const agentEdit = createAgentEdit({
    editor,
    onNeedConfig: openSettings,
    onVersionRecorded,
    knowledgeService,
  });

  let editorRefresh = null;
  function setRefresh(fn) {
    editorRefresh = fn;
  }

  function isOpen() {
    return !panel.classList.contains('hidden');
  }

  function setOpen(open) {
    if (!open) automations.close();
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
      if (open && isOpen() && $('automation-drawer').hidden) inputEl.focus();
    }, 30);
  }

  // 子模块实例（通过闭包回调解耦，零循环依赖）
  let rendererCtrl = null;
  let patchCtrl = null;
  let attachmentsCtrl = null;
  let skillsCtrl = null;
  let composerCtrl = null;
  let sendCtrl = null;

  const sessionsCtrl = createSessions({
    dom: {
      panel,
      sessionsEl: $('chat-sessions'),
      sessionPill: $('chat-session-pill'),
      sessionFilterEl: $('chat-session-filter'),
      sessionsToggleBtn: $('chat-sessions-toggle'),
      searchSessionBtn: $('chat-search-session'),
      chatNewBtn: $('chat-new'),
      chatExportBtn: $('chat-export'),
      chatClearBtn: $('chat-clear'),
    },
    getWorkspace,
    svgEl,
    onRenderMessages: () => rendererCtrl.renderMessages(),
    onAppendMessageNode: (msg) => rendererCtrl.appendMessageNode(msg),
    isRenderedSession: (id) => rendererCtrl.isRenderedSession(id),
    onFocusInput: () => inputEl.focus(),
  });

  const citationsUi = createCitationsUi({
    dom: {
      kbBtn: $('chat-kb-btn'),
    },
    knowledgeService,
    onOpenPath,
    isPathDirty,
    onManageKnowledge,
    svgEl,
  });

  patchCtrl = createPatchReview({
    captureDocument: automation.captureDocument, isCurrent: automation.isCurrent,
    dom: {
      applyDialog: $('apply-dialog'),
      applyScopeEl: $('apply-scope'),
      applyDiffEl: $('apply-diff'),
      applyMetaEl: $('apply-meta'),
      btnApplyAccept: $('apply-accept'),
      btnApplyAll: $('apply-all'),
      applyWarningEl: $('apply-warning'),
      applyCloseBtn: $('apply-close'),
      applyCancelBtn: $('apply-cancel'),
    },
    editor,
    onVersionRecorded,
    pushSystemNote: (text) => sessionsCtrl.pushSystemNote(text),
  });

  attachmentsCtrl = createAttachments({
    getWorkspace, onOpenPath,
    dom: {
      panel,
      attachmentsEl: $('chat-attachments'),
      attachBtn: $('chat-attach'),
    },
    svgEl,
    onModeChanged: () => composerCtrl.updateSendState(),
    onDropText: (text) => {
      inputEl.value = (inputEl.value ? inputEl.value + '\n' : '') + text;
      composerCtrl.autoGrowInput();
      composerCtrl.updateSendState({ deferHint: true });
    },
  });

  rendererCtrl = createMessageRenderer({
    dom: {
      messagesEl: $('chat-messages'),
      emptyEl: $('chat-empty'),
      jumpBottomBtn: $('chat-jump-bottom'),
    },
    editor,
    resolveEditor,
    svgEl,
    getActiveSession: () => sessionsCtrl.active(),
    isBusy: () => sendCtrl.isBusy(),
    renderProposal: (msg, retry) => automationCard({
      msg, retry, automation, automations, session: sessionsCtrl.active(), getWorkspace,
    }),
    openApply: (msg) => patchCtrl.openApply(msg),
    onInsertAtCursor,
    onReplaceSelection,
    citationsUi,
    onEditUserMessage: (msg) => {
      const s = sessionsCtrl.active();
      if (!s || sendCtrl.isBusy()) return;
      const idx = s.messages.indexOf(msg);
      const atts = (msg.attachments || []).map((a) => ({ ...a, status: 'ready' }));
      // 把这条及之后的消息移除，内容回填输入框供用户修改后重发
      s.messages = s.messages.slice(0, idx);
      inputEl.value = msg.content;
      composerCtrl.autoGrowInput();
      attachmentsCtrl.setAttachments(atts);
      attachmentsCtrl.renderAttachments();
      sessionsCtrl.persist();
      rendererCtrl.renderMessages();
      inputEl.focus();
      composerCtrl.updateSendState();
    },
    onRegenerateMessage: (msg) => {
      const s = sessionsCtrl.active();
      if (!s || sendCtrl.isBusy()) return;
      const idx = s.messages.indexOf(msg);
      const prev = idx > 0 ? s.messages[idx - 1] : null;
      if (!prev || prev.role !== 'user') return;
      // 保留附件，删掉当前 assistant 让用户消息回到待发送态
      const atts = (prev.attachments || []).map((a) => ({ ...a, status: 'ready' }));
      s.messages = s.messages.filter((m) => m !== msg && m !== prev);
      sessionsCtrl.persist();
      rendererCtrl.renderMessages();
      sendCtrl.send(prev.content, atts, { automationIntent: prev.automationIntent });
    },
    onRetryMessage: (msg) => {
      const s = sessionsCtrl.active();
      if (!s || sendCtrl.isBusy()) return;
      const idx = s.messages.indexOf(msg);
      const last = idx > 0 ? s.messages[idx - 1] : null;
      if (!last || last.role !== 'user') return;
      s.messages = s.messages.filter((m) => m !== msg && m !== last);
      last.status = 'ready';
      last.attachments = (last.attachments || []).map((a) => ({ ...a, status: 'ready' }));
      sessionsCtrl.persist();
      rendererCtrl.renderMessages();
      sendCtrl.send(last.content, last.attachments, { automationIntent: last.automationIntent });
    },
  });

  skillsCtrl = createSkillsUi({
    dom: {
      skillChip: $('chat-skill-chip'),
      chatSkillsBtn: $('chat-skills'),
      skillsDialog: $('skills-dialog'),
      skillsListEl: $('skills-list'),
      skillsFormEl: $('skills-editor-form'),
      skillsEmptyEl: $('skills-editor-empty'),
      skillNameEl: $('skill-name'),
      skillDescEl: $('skill-desc'),
      skillPromptEl: $('skill-prompt'),
      skillMsgEl: $('skills-form-msg'),
    },
    svgEl,
    getInputEl: () => inputEl,
    autoGrowInput: () => composerCtrl.autoGrowInput(),
    fillPrompt: (text) => composerCtrl.fillPrompt(text),
    updateSendState: () => composerCtrl.updateSendState(),
  });

  composerCtrl = createComposer({
    getWorkspaceFiles, getKnowledgeCoverage,
    readConfig: service?.aiConfigGet,
    dom: {
      emptyEl: $('chat-empty'),
      inputEl,
      contextBtn: $('chat-context-btn'),
      webBtn: $('chat-web-btn'),
      sendBtn: $('chat-send'),
      hintEl: $('chat-hint'),
      modelSel: $('chat-model'),
      chatTemplatesBtn: $('chat-templates'),
      chatEditBtn: $('chat-edit'),
    },
    editor,
    resolveEditor,
    getContext,
    getWorkspace,
    openSettings,
    agentEdit,
    knowledgeService,
    svgEl,
    getAttachments: () => attachmentsCtrl.getAttachments(),
    addPaths: (paths) => attachmentsCtrl.addPaths(paths),
    ensureSession: () => sessionsCtrl.ensureSession(),
    setOpen,
    isBusy: () => sendCtrl.isBusy(),
    getStreamRequestId: () => sendCtrl.getStreamRequestId(),
    onSend: (text, atts) => sendCtrl.send(text, atts),
    onCancelStream: () => sendCtrl.cancelStream(),
    skillsUi: skillsCtrl,
  });

  const automations = createAutomationsUI({
    automation, isBusy: () => sendCtrl.isBusy(),
    onUseExample: prompt => sendCtrl.send(prompt, null, { automationIntent: true }),
    onRulesChanged: () => rendererCtrl.refreshProposals(),
  });
  const resetDrawer = automations.workspaceChanged;
  automations.workspaceChanged = () => {
    sessionsCtrl.ensureSession();
    sessionsCtrl.renderSessions();
    rendererCtrl.renderMessages();
    resetDrawer();
  };

  sendCtrl = createSendPipeline({
    automation, service, listenStream,
    dom: {
      messagesEl: $('chat-messages'),
      inputEl,
    },
    editor,
    knowledgeService,
    sessionsCtrl,
    rendererCtrl,
    attachmentsCtrl,
    skillsCtrl,
    composerCtrl,
  });

  function openAutomations() {
    if (!isOpen()) setOpen(true);
    automations.open();
  }

  const toggleChat = (e) => {
    if (e?.currentTarget) pulseButton(e.currentTarget);
    setOpen(!isOpen());
  };
  $('btn-chat').addEventListener('click', toggleChat);
  $('sb-chat')?.addEventListener('click', toggleChat);
  $('btn-automations').addEventListener('click', (e) => {
    pulseButton(e.currentTarget);
    if (isOpen()) automations.toggle();
    else openAutomations();
  });
  $('chat-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    pulseButton(e.currentTarget);
    const hasMessages = Boolean(sessionsCtrl.active()?.messages?.length);
    showMenu(e.currentTarget, [
      { label: tr('chat.exportSessionTip'), disabled: !hasMessages, onClick: () => sessionsCtrl.exportActiveSession() },
      { label: tr('chat.clearSessionTip'), danger: true, disabled: !hasMessages, onClick: () => sessionsCtrl.clearActiveSession() },
      { sep: true },
      { label: tr('skills.title'), onClick: () => skillsCtrl.openSkillsManager() },
      { label: tr('auto.open'), onClick: () => openAutomations() },
    ]);
  });
  $('chat-close').addEventListener('click', () => setOpen(false));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && skillsCtrl.isManagerOpen()) {
      e.preventDefault();
      skillsCtrl.closeSkillsManager();
      return;
    }
    patchCtrl.handleKeydown(e);
  });

  function init() {
    setOpen(!!prefs.chatVisible);
    sessionsCtrl.ensureSession();
    sessionsCtrl.setSessionsCollapsed(sessionsCtrl.isSessionsCollapsed(), { persistPref: false });
    sessionsCtrl.renderSessions();
    rendererCtrl.renderMessages();
    attachmentsCtrl.renderAttachments();
    composerCtrl.updateContextChip();
    citationsUi.updateKbChip();
    skillsCtrl.updateSkillChip();
    composerCtrl.updateWebChip();
    composerCtrl.autoGrowInput();
    composerCtrl.updateSendState();
    composerCtrl.renderModels();
    // 切换界面语言后重绘动态文案（会话/消息/上下文/技能/发送状态）
    document.addEventListener('languagechange', () => {
      rendererCtrl.refreshJumpBottomLabel();
      sessionsCtrl.renderSessions();
      rendererCtrl.renderMessages();
      attachmentsCtrl.renderAttachments();
      composerCtrl.updateContextChip();
      citationsUi.updateKbChip();
      skillsCtrl.updateSkillChip();
      composerCtrl.updateWebChip();
      composerCtrl.updateSendState();
    });
  }

  return {
    init,
    automations,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: toggleChat,
    openAutomations,
    isOpen,
    setRefresh,
    relocatePaths: (from, to) => {
      composerCtrl.closeMentions();
      attachmentsCtrl.relocatePaths(from, to);
    },
    refreshContext: () => {
      attachmentsCtrl.renderAttachments();
      composerCtrl.updateContextChip();
      composerCtrl.updateSendState();
    },
    addPaths: attachmentsCtrl.addPaths,
    attachFiles: attachmentsCtrl.pickAttachments,
    fillPrompt: composerCtrl.fillPrompt,
    askWithSelection: composerCtrl.askWithSelection,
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
