// 消息与流式气泡渲染模块：消息 DOM 构建、单气泡 rAF 增量更新、滚动定位、代码复制与插入编辑器动作。
import * as ipc from '../ipc.js';
import { toast } from '../ui.js';
import { t as tr } from '../i18n.js';
import {
  annotateKnowledgeMarks,
  formatRetrievalTelemetry,
} from '../citations.js';
import {
  shortTime,
  trSafe,
  describeLiveStage,
  createStreamRenderer,
} from './stream-utils.js';

export function createMessageRenderer({
  dom,
  editor,
  resolveEditor,
  svgEl,
  getActiveSession,
  isBusy,
  openApply,
  onInsertAtCursor = null,
  onReplaceSelection = null,
  onEditUserMessage,
  onRegenerateMessage,
  onRetryMessage,
  citationsUi,
}) {
  const { messagesEl, emptyEl, jumpBottomBtn } = dom;

  const msgDomMap = new Map(); // msg.id -> { wrap, statusEl, bodyEl }
  let renderedSessionId = null;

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

  function refreshJumpBottomLabel() {
    if (!jumpBottomBtn) return;
    jumpBottomBtn.innerHTML = '';
    jumpBottomBtn.append(svgEl('i-arrow-down'), document.createTextNode(trSafe(tr, 'chat.jumpBottom')));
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
    const s = getActiveSession();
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
            annotateKnowledgeMarks(body, msg.kbCitations, citationsUi.openKbCitation);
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

    const webSourcesEl = citationsUi.renderWebSources(msg);
    if (webSourcesEl) body.appendChild(webSourcesEl);

    const kbSourcesEl = citationsUi.renderKbSources(msg);
    if (kbSourcesEl) body.appendChild(kbSourcesEl);

    wrap.append(head, body);

    if (msg.role === 'user' && msg.status !== 'error') {
      const actions = document.createElement('div');
      actions.className = 'chat-msg-actions';
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.append(svgEl('i-edit'), document.createTextNode(tr('chat.editMessage')));
      edit.title = tr('chat.editMessageHint');
      edit.addEventListener('click', () => onEditUserMessage(msg));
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
        diffBtn.addEventListener('click', () => { if (!isBusy()) openApply(msg); });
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
      regen.addEventListener('click', () => onRegenerateMessage(msg));
      actions.appendChild(regen);
      wrap.appendChild(actions);
    }

    if (msg.status === 'error') {
      const retry = document.createElement('div');
      retry.className = 'chat-msg-actions';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.append(svgEl('i-refresh'), document.createTextNode(tr('chat.retry')));
      btn.addEventListener('click', () => onRetryMessage(msg));
      retry.appendChild(btn);
      wrap.appendChild(retry);
    }

    if (msg.id) {
      msgDomMap.set(msg.id, { wrap, statusEl: status, bodyEl: body });
    }
    return wrap;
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

  function appendMessageNode(msg) {
    const s = getActiveSession();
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
    const s = getActiveSession();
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
    const s = getActiveSession();
    renderedSessionId = s ? s.id : null;
    messagesEl.classList.toggle('is-busy', isBusy());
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
      refreshJumpBottomLabel();
    }
    jumpBottomBtn.addEventListener('click', () => scrollMessagesToBottom({ smooth: true }));
  }

  return {
    streamRenderer,
    isRenderedSession: (id) => renderedSessionId === id,
    refreshJumpBottomLabel,
    pruneStaleMessageNodes,
    appendMessageNode,
    replaceMessageNode,
    renderMessages,
  };
}
