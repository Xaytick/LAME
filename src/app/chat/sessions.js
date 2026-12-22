// Agent 会话管理模块：工作区隔离存储、容量裁剪、列表渲染、搜索筛选、置顶/重命名/导出/清空。
import * as ipc from '../ipc.js';
import { prefs, savePrefs } from '../store.js';
import { showMenu, toast, promptDialog, pulseButton } from '../ui.js';
import { t as tr } from '../i18n.js';
import {
  SESSION_KEY,
  MAX_SESSIONS,
  MAX_SESSIONS_TOTAL,
  MAX_MESSAGES,
  load,
  save,
  uid,
  shortTime,
} from './stream-utils.js';

export function createSessions({
  dom,
  getWorkspace,
  svgEl,
  onRenderMessages,
  onAppendMessageNode,
  isRenderedSession,
  onFocusInput,
}) {
  const {
    panel,
    sessionsEl,
    sessionPill,
    sessionFilterEl,
    sessionsToggleBtn,
    searchSessionBtn,
    chatNewBtn,
    chatExportBtn,
    chatClearBtn,
  } = dom;

  let allSessions = load(SESSION_KEY, []);
  let activeId = null;
  let lastLimitToast = 0;
  let sessionFilter = '';

  const workspace = () => getWorkspace() || '__global__';
  const sessions = () => allSessions.filter((s) => s.workspace === workspace());
  const active = () => sessions().find((s) => s.id === activeId) || null;
  const getActiveId = () => activeId;
  const setActiveId = (id) => { activeId = id; };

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
    for (const [, list] of groups) {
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
    onRenderMessages();
    if (onFocusInput) onFocusInput();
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
    onRenderMessages();
  }

  function isSessionsCollapsed() {
    return prefs.chatSessionsCollapsed !== false;
  }

  function setSessionsCollapsed(collapsed, { persistPref = true } = {}) {
    const on = Boolean(collapsed);
    if (sessionsEl) sessionsEl.classList.toggle('collapsed', on);
    const drawer = document.getElementById('chat-sessions-drawer')
      || sessionsEl?.closest('.chat-sessions-drawer, .chat-session-drawer');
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
      list = list.filter((s) => String(s.title || '').toLowerCase().includes(q)
        || (s.messages || []).some((m) => String(m.content || '').toLowerCase().includes(q)));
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
        onRenderMessages();
        setSessionsCollapsed(true);
        if (onFocusInput) onFocusInput();
      });
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showMenu(row, [
          {
            label: s.pinned ? tr('chat.unpin') : tr('chat.pin'),
            onClick: () => {
              s.pinned = !s.pinned;
              persist();
              renderSessions();
            },
          },
          {
            label: tr('chat.renameSession'),
            onClick: async () => {
              const name = await promptDialog({ title: tr('chat.renameSession'), value: s.title });
              if (name) { s.title = name; persist(); renderSessions(); }
            },
          },
        ]);
      });
      row.append(title, time, del);
      sessionsEl.appendChild(row);
    }
  }

  function pushSystemNote(text) {
    const s = ensureSession();
    const note = { id: uid(), role: 'system', content: text, ts: Date.now(), status: 'sent' };
    s.messages.push(note);
    s.updatedAt = Date.now();
    persist();
    if (isRenderedSession(s.id)) onAppendMessageNode(note);
    else onRenderMessages();
    renderSessions();
  }

  // 会话区事件绑定
  if (chatNewBtn) {
    chatNewBtn.addEventListener('click', () => {
      pulseButton(chatNewBtn);
      const cur = active();
      if (cur && cur.messages.length === 0) {
        if (onFocusInput) onFocusInput();
        toast(tr('chat.alreadyNewSession'), { duration: 1500 });
        return;
      }
      newSession();
      toast(tr('chat.newSessionCreated'), { duration: 1500 });
    });
  }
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
          if (onFocusInput) onFocusInput();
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
  function exportActiveSession() {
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
    toast(tr('chat.sessionExported'), { duration: 1600 });
  }

  async function clearActiveSession() {
    const s = active();
    if (!s || !s.messages.length) {
      toast(tr('chat.sessionEmpty'), { duration: 1600 });
      return;
    }
    const ok = await ipc.confirmDialog(tr('chat.clearSessionConfirm'));
    if (!ok) return;
    s.messages = [];
    s.title = tr('chat.newSession');
    s.updatedAt = Date.now();
    persist();
    renderSessions();
    onRenderMessages();
    toast(tr('chat.sessionCleared'), { duration: 1600 });
  }

  if (chatExportBtn) {
    chatExportBtn.addEventListener('click', () => {
      pulseButton(chatExportBtn);
      exportActiveSession();
    });
  }
  if (chatClearBtn) {
    chatClearBtn.addEventListener('click', async () => {
      pulseButton(chatClearBtn);
      await clearActiveSession();
    });
  }
  // 点击浮层外部自动收起会话下拉
  document.addEventListener('pointerdown', (e) => {
    if (isSessionsCollapsed()) return;
    const drawer = document.getElementById('chat-sessions-drawer');
    if (!drawer) return;
    if (drawer.contains(e.target) || (sessionPill && sessionPill.contains(e.target))) return;
    setSessionsCollapsed(true);
  });
  if (sessionsToggleBtn) {
    if (!sessionsToggleBtn.querySelector('svg')) {
      sessionsToggleBtn.textContent = '';
      sessionsToggleBtn.appendChild(svgEl('i-chevron-down'));
    }
    sessionsToggleBtn.addEventListener('click', () => {
      setSessionsCollapsed(!isSessionsCollapsed());
    });
  }

  return {
    workspace,
    sessions,
    active,
    getActiveId,
    setActiveId,
    persist,
    titleFrom,
    newSession,
    ensureSession,
    deleteSession,
    isSessionsCollapsed,
    setSessionsCollapsed,
    updateSessionPill,
    renderSessions,
    pushSystemNote,
    exportActiveSession,
    clearActiveSession,
  };
}
