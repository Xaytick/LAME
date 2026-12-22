import { t as tr } from './i18n.js';
// 通用 UI 零件：toast、弹出菜单、右键菜单、拖拽分隔条、图片查看器。
import { convertFileSrc } from './ipc.js';

/* ------------------------------------------------------------------ toast */
const toastHost = () => document.getElementById('toast-host');

export function toast(message, { error = false, duration, action = null } = {}) {
  const host = toastHost();
  if (!host) return;
  const ttl = Number.isFinite(duration) ? duration : (action ? 4200 : 2200);
  // 限制同时堆叠数量，避免高频提示遮挡界面
  while (host.children.length >= 4) host.firstElementChild?.remove();

  const el = document.createElement('div');
  el.className = 'toast' + (error ? ' error' : '') + (action ? ' has-action' : '');
  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = message;
  el.appendChild(text);

  let dismissed = false;
  let timer = null;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    el.style.transition = 'opacity .18s ease, transform .18s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(4px)';
    setTimeout(() => el.remove(), 200);
  };

  if (action && action.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      dismiss();
      action.onClick();
    });
    el.appendChild(btn);
  }

  host.appendChild(el);
  timer = setTimeout(dismiss, ttl);
  return { dismiss };
}

/** 短促按钮按压/完成脉冲反馈，让高频无弹窗动作也有明确视觉确认。 */
export function pulseButton(el, { duration = 360 } = {}) {
  if (!el || !el.classList) return;
  clearTimeout(el._pulseTimer);
  el.classList.remove('btn-pulsed');
  void el.offsetWidth;
  el.classList.add('btn-pulsed');
  el._pulseTimer = setTimeout(() => {
    el.classList.remove('btn-pulsed');
  }, duration);
}

/* ------------------------------------------------------------------ 快速悬停提示 */
let tooltipInited = false;
const TIP_SELECTOR = 'button[title], button[data-tip], .icon-btn[title], .icon-btn[data-tip], .mini-btn[title], .mini-btn[data-tip], .chat-tool-btn[title], .chat-tool-btn[data-tip], .sb-btn[title], .sb-btn[data-tip], .cmd-pill[title], .cmd-pill[data-tip], .chat-session-pill[title], .chat-session-pill[data-tip], .chat-send-icon[title], .chat-send-icon[data-tip], .tree-kb-dot[title], .tree-kb-dot[data-tip]';

/** 全局快速悬停提示：首次 ~180ms 弹出，相邻图标间移动零延迟平滑切换，替代迟缓的原生 title。 */
export function initFastTooltips() {
  if (tooltipInited || typeof document === 'undefined') return;
  tooltipInited = true;

  const tip = document.createElement('div');
  tip.id = 'fast-tooltip';
  tip.className = 'fast-tooltip hidden';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);

  let target = null;
  let showTimer = null;
  let lastHiddenAt = 0;

  function readTipText(el) {
    if (!el) return '';
    const liveTitle = el.getAttribute('title');
    if (liveTitle) {
      el.dataset.tip = liveTitle;
      el.removeAttribute('title');
    }
    return String(el.dataset.tip || '').trim();
  }

  function restoreTitle(el) {
    if (el && el.dataset && el.dataset.tip && !el.hasAttribute('title')) {
      el.setAttribute('title', el.dataset.tip);
      delete el.dataset.tip;
    }
  }

  function position(el) {
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    tip.classList.remove('hidden');
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const preferTop = rect.top > window.innerHeight * 0.55;
    let top = preferTop ? rect.top - th - 7 : rect.bottom + 7;
    if (top < 6) top = rect.bottom + 7;
    if (top + th > window.innerHeight - 6) top = Math.max(6, rect.top - th - 7);
    const left = Math.max(8, Math.min(window.innerWidth - tw - 8, rect.left + (rect.width - tw) / 2));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function hide() {
    clearTimeout(showTimer);
    showTimer = null;
    if (!tip.classList.contains('hidden')) {
      tip.classList.add('hidden');
      lastHiddenAt = Date.now();
    }
    restoreTitle(target);
    target = null;
  }

  function scheduleShow(el) {
    const text = readTipText(el);
    if (!text) return;
    if (target && target !== el) restoreTitle(target);
    target = el;
    clearTimeout(showTimer);
    const warm = !tip.classList.contains('hidden') || (Date.now() - lastHiddenAt < 450);
    const run = () => {
      if (target !== el || !el.isConnected) return;
      const latest = readTipText(el);
      if (!latest) { hide(); return; }
      tip.textContent = latest;
      position(el);
    };
    if (warm) run();
    else showTimer = setTimeout(run, 180);
  }

  document.addEventListener('pointerover', (e) => {
    const el = e.target && e.target.closest ? e.target.closest(TIP_SELECTOR) : null;
    if (!el) {
      if (target) hide();
      return;
    }
    if (el !== target) scheduleShow(el);
  });

  document.addEventListener('pointerout', (e) => {
    if (!target) return;
    const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest(TIP_SELECTOR) : null;
    if (to !== target) hide();
  });

  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', hide, true);
  window.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);
}

/* ------------------------------------------------------------------ 菜单 */
const menuEl = () => document.getElementById('menu-popover');
const ctxEl = () => document.getElementById('ctx-menu');
let activeMenuHost = null;

function menuFocusableItems(host) {
  if (!host) return [];
  return Array.from(host.querySelectorAll('button.menu-item:not(:disabled)'));
}

function focusMenuIndex(host, idx) {
  const items = menuFocusableItems(host);
  if (!items.length) return;
  const wrapped = ((idx % items.length) + items.length) % items.length;
  items.forEach((b, i) => b.classList.toggle('kb-focus', i === wrapped));
  items[wrapped].scrollIntoView({ block: 'nearest' });
}

function fillMenu(host, items) {
  host.innerHTML = '';
  host.setAttribute('role', 'menu');
  for (const item of items) {
    if (item.sep) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      sep.setAttribute('role', 'separator');
      host.appendChild(sep);
      continue;
    }
    if (item.title) {
      const t = document.createElement('div');
      t.className = 'set-group-title menu-group-title';
      t.textContent = item.title;
      host.appendChild(t);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.className = 'menu-item' + (item.danger ? ' danger' : '');
    if (item.disabled) {
      btn.disabled = true;
      btn.classList.add('is-disabled');
    }
    if (item.checked !== undefined) {
      const ck = document.createElement('span');
      ck.className = 'mi-check';
      ck.textContent = item.checked ? '✓' : '';
      btn.appendChild(ck);
    }
    const label = document.createElement('span');
    label.className = 'mi-label';
    label.textContent = item.label;
    btn.appendChild(label);
    if (item.hint) {
      const hint = document.createElement('span');
      hint.className = 'mi-hint';
      hint.textContent = item.hint;
      btn.appendChild(hint);
    }
    if (!item.disabled) {
      btn.addEventListener('pointerenter', () => {
        menuFocusableItems(host).forEach((b) => b.classList.toggle('kb-focus', b === btn));
      });
      if (item.onClick) {
        btn.addEventListener('click', () => {
          hideMenus();
          item.onClick();
        });
      }
    }
    host.appendChild(btn);
  }
}

/** 锚定某个按钮弹出下拉菜单（靠近视口底边时自动向上翻转）。 */
export function showMenu(anchor, items) {
  const ctx = ctxEl();
  if (ctx) ctx.classList.add('hidden');
  const host = menuEl();
  fillMenu(host, items);
  host.classList.remove('hidden');
  activeMenuHost = host;
  const rect = anchor.getBoundingClientRect();
  const w = host.offsetWidth;
  const h = host.offsetHeight;
  const top = rect.bottom + 6 + h > window.innerHeight - 8
    ? Math.max(8, rect.top - h - 6)
    : rect.bottom + 6;
  host.style.top = `${top}px`;
  host.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, rect.right - w))}px`;
}

/** 在鼠标位置弹出右键菜单。 */
export function showContextMenu(x, y, items) {
  const m = menuEl();
  if (m) m.classList.add('hidden');
  const host = ctxEl();
  fillMenu(host, items);
  host.classList.remove('hidden');
  activeMenuHost = host;
  const rect = host.getBoundingClientRect();
  host.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  host.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

export function hideMenus() {
  const m = menuEl();
  const c = ctxEl();
  if (m) m.classList.add('hidden');
  if (c) c.classList.add('hidden');
  activeMenuHost = null;
}

export function isMenuOpen() {
  const m = menuEl();
  const c = ctxEl();
  return Boolean((m && !m.classList.contains('hidden')) || (c && !c.classList.contains('hidden')));
}

document.addEventListener(
  'keydown',
  (e) => {
    if (!activeMenuHost || activeMenuHost.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hideMenus();
      return;
    }
    const items = menuFocusableItems(activeMenuHost);
    if (!items.length) return;
    const cur = items.findIndex((b) => b.classList.contains('kb-focus'));
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      focusMenuIndex(activeMenuHost, cur < 0 ? 0 : cur + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      focusMenuIndex(activeMenuHost, cur < 0 ? items.length - 1 : cur - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      focusMenuIndex(activeMenuHost, 0);
    } else if (e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      focusMenuIndex(activeMenuHost, items.length - 1);
    } else if (e.key === 'Enter' && cur >= 0) {
      e.preventDefault();
      e.stopPropagation();
      items[cur].click();
    }
  },
  true
);

document.addEventListener(
  'pointerdown',
  (e) => {
    const m = menuEl();
    const c = ctxEl();
    if (m && !m.classList.contains('hidden') && !m.contains(e.target)) {
      m.classList.add('hidden');
      if (activeMenuHost === m) activeMenuHost = null;
    }
    if (c && !c.classList.contains('hidden') && !c.contains(e.target)) {
      c.classList.add('hidden');
      if (activeMenuHost === c) activeMenuHost = null;
    }
  },
  true
);
window.addEventListener('blur', hideMenus);
window.addEventListener('resize', hideMenus);

/* ------------------------------------------------------------------ 输入对话框 */
/** 轻量输入框（WebView 里 window.prompt 不可用，重命名/新建都得靠它）。
 *  同时兼容 promptDialog({ title, label, value, confirmText, okText, placeholder })
 *  与旧式 promptDialog(titleString, opts) 调用方式。 */
export function promptDialog(arg1 = {}, arg2 = {}) {
  const opts = typeof arg1 === 'string' ? { ...(arg2 || {}), title: arg1 } : (arg1 || {});
  const {
    title = tr('ui.input'),
    label = '',
    value = '',
    confirmText = opts.okText || tr('ok'),
    placeholder = '',
  } = opts;

  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'overlay prompt-overlay';
    wrap.setAttribute('role', 'presentation');

    const card = document.createElement('div');
    card.className = 'prompt-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');

    const body = document.createElement('div');
    body.className = 'prompt-body';

    const titleEl = document.createElement('div');
    titleEl.className = 'prompt-title';
    titleEl.textContent = title;
    body.appendChild(titleEl);

    if (label) {
      const labelEl = document.createElement('div');
      labelEl.className = 'prompt-label';
      labelEl.textContent = label;
      body.appendChild(labelEl);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'prompt-input';
    input.placeholder = placeholder || '';
    input.value = value || '';
    input.spellcheck = false;
    body.appendChild(input);

    const actions = document.createElement('div');
    actions.className = 'prompt-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn ghost';
    cancelBtn.textContent = tr('cancel');
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'btn';
    okBtn.textContent = confirmText;
    actions.append(cancelBtn, okBtn);

    card.append(body, actions);
    wrap.appendChild(card);
    document.body.appendChild(wrap);

    const prevFocus = document.activeElement;
    const focusables = [input, cancelBtn, okBtn];

    setTimeout(() => {
      input.focus();
      const dot = input.value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
    }, 20);

    const close = (result) => {
      wrap.remove();
      document.removeEventListener('keydown', onKey, true);
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
        try { prevFocus.focus(); } catch (_) {}
      }
      resolve(result);
    };
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        const idx = focusables.indexOf(document.activeElement);
        const nextIdx = e.shiftKey
          ? (idx <= 0 ? focusables.length - 1 : idx - 1)
          : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
        focusables[nextIdx].focus();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(null);
      } else if (e.key === 'Enter') {
        if (document.activeElement === cancelBtn) {
          e.preventDefault();
          e.stopPropagation();
          close(null);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        close(input.value.trim() || null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    okBtn.addEventListener('click', () => close(input.value.trim() || null));
    cancelBtn.addEventListener('click', () => close(null));
    wrap.addEventListener('pointerdown', (e) => {
      if (e.target === wrap) close(null);
    });
  });
}

/**
 * 轻量多按钮选择对话框（用于关闭窗口时「全部保存 / 放弃修改 / 取消」等场景）。
 * 返回被点击按钮的 `id`，按 Esc 或点击遮罩返回 `null`。
 */
export function choiceDialog({ title = 'LAME', message = '', buttons = [] } = {}) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const wrap = document.createElement('div');
    wrap.className = 'overlay prompt-overlay';
    wrap.setAttribute('role', 'presentation');

    const card = document.createElement('div');
    card.className = 'prompt-card choice-card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');

    const body = document.createElement('div');
    body.className = 'prompt-body';

    const titleEl = document.createElement('div');
    titleEl.className = 'prompt-title';
    titleEl.textContent = title;
    body.appendChild(titleEl);

    if (message) {
      const msgEl = document.createElement('div');
      msgEl.className = 'prompt-label choice-message';
      msgEl.textContent = message;
      body.appendChild(msgEl);
    }

    const actions = document.createElement('div');
    actions.className = 'prompt-actions choice-actions';

    const focusables = [];
    const close = (result) => {
      wrap.remove();
      document.removeEventListener('keydown', onKey, true);
      if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
        try { prevFocus.focus(); } catch (_) {}
      }
      resolve(result);
    };

    const list = Array.isArray(buttons) && buttons.length
      ? buttons
      : [{ id: 'ok', label: tr('ok'), variant: 'primary' }];

    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const variant = item.variant || 'ghost';
      btn.className =
        variant === 'primary'
          ? 'btn'
          : variant === 'danger'
            ? 'btn danger'
            : variant === 'success'
              ? 'btn success'
              : 'btn ghost';
      btn.textContent = item.label || item.id;
      btn.addEventListener('click', () => close(item.id));
      actions.appendChild(btn);
      focusables.push(btn);
    }

    card.append(body, actions);
    wrap.appendChild(card);
    document.body.appendChild(wrap);

    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(null);
        return;
      }
      if (e.key === 'Tab' && focusables.length) {
        e.preventDefault();
        e.stopPropagation();
        const idx = focusables.indexOf(document.activeElement);
        const nextIdx = e.shiftKey
          ? (idx <= 0 ? focusables.length - 1 : idx - 1)
          : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
        focusables[nextIdx].focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    wrap.addEventListener('pointerdown', (e) => {
      if (e.target === wrap) close(null);
    });

    setTimeout(() => {
      const primary =
        focusables.find((b) => !b.classList.contains('ghost') && !b.classList.contains('danger')) ||
        focusables[focusables.length - 1];
      if (primary) primary.focus();
    }, 20);
  });
}

/* ------------------------------------------------------------------ 分隔条 */
/** 水平/垂直拖拽，回调给出像素位置与总长。 */
export function dragSplitter(el, { onStart, onMove, onEnd } = {}) {
  let dragging = false;
  el.addEventListener('pointerdown', (e) => {
    dragging = true;
    el.classList.add('dragging');
    el.setPointerCapture(e.pointerId);
    if (onStart) onStart();
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (onMove) onMove(e.clientX, e.clientY);
  });
  const stop = (e) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    try {
      el.releasePointerCapture(e.pointerId);
    } catch (_) {}
    if (onEnd) onEnd();
  };
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
}

/* ------------------------------------------------------------------ 图片查看器 */
let lbState = null;

export function initLightbox() {
  const host = document.createElement('div');
  host.id = 'lightbox';
  host.className = 'hidden';
  host.innerHTML = '<img alt="" /><div class="lb-hint"></div>';
  const hint = host.querySelector('.lb-hint');
  hint.textContent = tr('ui.lightboxHint');
  document.addEventListener('languagechange', () => {
    hint.textContent = tr('ui.lightboxHint');
  });
  document.body.appendChild(host);

  const img = host.querySelector('img');
  img.draggable = false;
  const st = { scale: 1, x: 0, y: 0, dragging: false, moved: false, sx: 0, sy: 0, downX: 0, downY: 0, pointerId: null };
  lbState = { host, img, st };

  const apply = () => {
    img.style.transform = `translate(${st.x}px, ${st.y}px) scale(${st.scale})`;
  };
  const reset = () => {
    st.scale = 1;
    st.x = 0;
    st.y = 0;
    apply();
  };
  const stopDrag = (e) => {
    if (!st.dragging) return;
    st.dragging = false;
    host.style.cursor = 'grab';
    const pid = e && e.pointerId != null ? e.pointerId : st.pointerId;
    st.pointerId = null;
    if (pid != null) {
      try {
        if (host.hasPointerCapture && host.hasPointerCapture(pid)) {
          host.releasePointerCapture(pid);
        }
      } catch (_) {}
    }
  };

  host.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const delta = -e.deltaY * 0.0016;
      const next = Math.min(8, Math.max(0.15, st.scale * (1 + delta)));
      // 以光标为锚点缩放：先把光标位置换算成图片坐标，缩放后补偿位移
      const rect = img.getBoundingClientRect();
      const cx = e.clientX - (rect.left + rect.width / 2);
      const cy = e.clientY - (rect.top + rect.height / 2);
      st.x -= cx * (next / st.scale - 1);
      st.y -= cy * (next / st.scale - 1);
      st.scale = next;
      apply();
    },
    { passive: false }
  );
  host.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    st.dragging = true;
    st.moved = false;
    st.downX = e.clientX;
    st.downY = e.clientY;
    st.sx = e.clientX - st.x;
    st.sy = e.clientY - st.y;
    st.pointerId = e.pointerId;
    host.style.cursor = 'grabbing';
    try {
      host.setPointerCapture(e.pointerId);
    } catch (_) {}
  });
  host.addEventListener('pointermove', (e) => {
    if (!st.dragging) return;
    if (!st.moved && Math.hypot(e.clientX - st.downX, e.clientY - st.downY) > 4) {
      st.moved = true;
    }
    st.x = e.clientX - st.sx;
    st.y = e.clientY - st.sy;
    apply();
  });
  host.addEventListener('pointerup', stopDrag);
  host.addEventListener('pointercancel', stopDrag);
  host.addEventListener('lostpointercapture', stopDrag);
  host.addEventListener('dblclick', reset);
  host.addEventListener('click', (e) => {
    if (st.moved) {
      st.moved = false;
      return;
    }
    if (e.target === host) closeLightbox();
  });
  return { host, img, reset };
}

export function openLightbox(src, opts = {}) {
  if (!lbState) initLightbox();
  const { host, img, st } = lbState;
  const raw = String(src || '');
  const isSvg = Boolean(opts && opts.isSvg) || /^data:image\/svg\+xml/i.test(raw);
  host.classList.toggle('lb-is-svg', isSvg);
  img.classList.toggle('lb-svg', isSvg);
  img.src = raw;
  st.scale = 1;
  st.x = 0;
  st.y = 0;
  st.dragging = false;
  st.moved = false;
  st.pointerId = null;
  img.style.transform = '';
  host.style.cursor = 'grab';
  host.classList.remove('hidden');
}

export function closeLightbox() {
  if (!lbState) return;
  const { host, st } = lbState;
  st.dragging = false;
  st.moved = false;
  st.pointerId = null;
  host.classList.add('hidden');
}

export function lightboxOpen() {
  return !!lbState && !lbState.host.classList.contains('hidden');
}

/** 把本地绝对路径转成 webview 能加载的 asset URL。 */
export function fileUrl(path) {
  return convertFileSrc(path);
}
