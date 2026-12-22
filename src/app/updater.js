// 应用内版本更新推送控制器：静默定时检查、状态栏/菜单提示、更新详情弹窗、流式下载进度与受限安装包拉起。
import * as defaultIpc from './ipc.js';
import * as defaultUi from './ui.js';
import { t as defaultTr } from './i18n.js';
import { prefs as defaultPrefs, savePrefs as defaultSavePrefs } from './store.js';

export const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function shouldAutoCheck(prefsObj, now = Date.now(), intervalMs = AUTO_CHECK_INTERVAL_MS) {
  if (!prefsObj || prefsObj.autoCheckUpdates === false) return false;
  const last = Number(prefsObj.lastUpdateCheckAt || 0);
  if (!Number.isFinite(last) || last <= 0) return true;
  return now - last >= intervalMs;
}

export function isUpdateVisible(info, skippedVersion = '') {
  if (!info || !info.available || !info.latestVersion) return false;
  return String(info.latestVersion) !== String(skippedVersion || '');
}

function appendInlineFormatted(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let match;
  while ((match = re.exec(text))) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('`')) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      parent.append(strong);
    }
    last = re.lastIndex;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

/** 安全渲染发布说明（纯 DOM 文本构造，零 HTML 注入风险）。 */
export function renderReleaseNotes(container, rawText) {
  if (!container) return;
  container.replaceChildren();
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let list = null;
  const flushList = () => { list = null; };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      flushList();
      const h = document.createElement(heading[1].length === 1 ? 'h4' : 'h5');
      h.className = 'upd-notes-h';
      appendInlineFormatted(h, heading[2]);
      container.append(h);
      continue;
    }
    const bullet = trimmed.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      if (!list) {
        list = document.createElement('ul');
        list.className = 'upd-notes-list';
        container.append(list);
      }
      const li = document.createElement('li');
      appendInlineFormatted(li, bullet[1]);
      list.append(li);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    p.className = 'upd-notes-p';
    appendInlineFormatted(p, trimmed);
    container.append(p);
  }
}

export function createUpdater({
  ipc = defaultIpc,
  ui = defaultUi,
  tr = defaultTr,
  prefs = defaultPrefs,
  savePrefs = defaultSavePrefs,
  listen = null,
  getPlatform = () => (typeof document !== 'undefined' ? document.documentElement.dataset.os || 'macos' : 'macos'),
  now = () => Date.now(),
} = {}) {
  const listeners = new Set();
  const state = {
    status: 'idle', // idle | checking | available | up-to-date | downloading | downloaded | error
    currentVersion: '',
    info: null,
    progress: null,
    download: null,
    error: '',
    activeOpId: null,
  };

  let progressUnlisten = null;
  let autoTimer = null;

  function notify() {
    syncIndicators();
    if (typeof document !== 'undefined') {
      const dialog = document.getElementById('update-modal');
      if (dialog && dialog.open) renderModal();
    }
    for (const fn of listeners) fn(getState());
  }

  function getState() {
    return { ...state };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function syncIndicators() {
    if (typeof document === 'undefined') return;
    const pill = document.getElementById('sb-update-pill');
    const moreBtn = document.getElementById('btn-menu');
    const visible = state.status === 'downloading'
      || state.status === 'downloaded'
      || isUpdateVisible(state.info, prefs.skippedUpdateVersion);

    if (moreBtn) moreBtn.classList.toggle('has-update', visible);
    if (!pill) return;

    pill.classList.toggle('hidden', !visible);
    if (!visible) return;

    const ver = state.info?.tag || (state.info?.latestVersion ? `v${state.info.latestVersion}` : '');
    if (state.status === 'downloading') {
      const pct = state.progress?.percent;
      pill.textContent = pct != null ? `↓ ${pct}%` : tr('upd.downloadingShort');
      pill.title = tr('upd.downloadingTitle', { v: ver });
    } else if (state.status === 'downloaded') {
      pill.textContent = `✓ ${ver}`;
      pill.title = tr('upd.readyTitle', { v: ver });
    } else {
      pill.textContent = `↑ ${ver}`;
      pill.title = tr('upd.availableTitle', { v: ver });
    }
  }

  async function ensureProgressListener() {
    if (progressUnlisten || typeof listen !== 'function') return;
    try {
      progressUnlisten = await listen('update-progress', (event) => {
        const payload = event && event.payload ? event.payload : null;
        if (!payload || payload.operationId !== state.activeOpId) return;
        state.progress = {
          downloaded: Number(payload.downloaded || 0),
          total: payload.total != null ? Number(payload.total) : null,
          percent: payload.percent != null ? Number(payload.percent) : null,
        };
        notify();
      });
    } catch (error) {
      console.warn('注册更新进度监听失败', error);
    }
  }

  async function initVersion() {
    if (state.currentVersion) return state.currentVersion;
    try {
      const v = await ipc.appVersion();
      if (v) state.currentVersion = String(v);
    } catch (error) {
      console.warn('读取应用版本号失败', error);
    }
    notify();
    return state.currentVersion;
  }

  async function checkNow({ manual = false } = {}) {
    if (state.status === 'checking' || state.status === 'downloading') {
      if (manual && state.info?.available) openModal();
      return state.info;
    }
    state.status = 'checking';
    state.error = '';
    notify();
    try {
      const res = await ipc.updateCheck();
      if (res?.currentVersion) state.currentVersion = res.currentVersion;
      prefs.lastUpdateCheckAt = now();
      savePrefs();
      state.info = res;
      if (res && res.available) {
        state.status = 'available';
        if (manual && prefs.skippedUpdateVersion === res.latestVersion) {
          prefs.skippedUpdateVersion = '';
          savePrefs();
        }
        notify();
        if (manual) {
          openModal();
        } else if (isUpdateVisible(res, prefs.skippedUpdateVersion)) {
          ui.toast(tr('upd.availableToast', { v: res.tag || `v${res.latestVersion}` }), {
            duration: 6500,
            action: { label: tr('upd.viewBtn'), onClick: () => openModal() },
          });
        }
      } else {
        state.status = 'up-to-date';
        notify();
        if (manual) {
          ui.toast(tr('upd.upToDate', { v: state.currentVersion || res?.currentVersion || '' }), { duration: 2400 });
        }
      }
      return res;
    } catch (error) {
      const msg = ipc.describeError(error);
      state.status = 'error';
      state.error = msg;
      notify();
      if (manual) {
        ui.toast(tr('upd.checkFailed', { e: msg }), { error: true, duration: 4200 });
      } else {
        console.warn('后台检查更新失败', msg);
      }
      return null;
    }
  }

  function scheduleAutoCheck(delayMs = 3500) {
    clearTimeout(autoTimer);
    if (!shouldAutoCheck(prefs, now())) return;
    autoTimer = setTimeout(() => {
      void checkNow({ manual: false });
    }, delayMs);
  }

  async function startDownload() {
    const asset = state.info?.asset;
    if (!asset || !asset.url || !asset.filename) {
      if (state.info?.releaseUrl) await ipc.openPath(state.info.releaseUrl);
      return null;
    }
    if (state.status === 'downloading') return null;
    await ensureProgressListener();
    const opId = `upd-${now()}-${Math.random().toString(36).slice(2, 7)}`;
    state.activeOpId = opId;
    state.status = 'downloading';
    state.error = '';
    state.download = null;
    state.progress = { downloaded: 0, total: asset.size ?? null, percent: 0 };
    notify();

    try {
      const result = await ipc.updateDownload(opId, asset.url, asset.filename, asset.sha256 || null);
      if (state.activeOpId !== opId) return null;
      state.activeOpId = null;
      state.download = result;
      state.status = 'downloaded';
      state.progress = { downloaded: result.bytes, total: result.bytes, percent: 100 };
      notify();
      ui.toast(tr('upd.downloadedToast', { name: result.filename }), { duration: 3500 });
      return result;
    } catch (error) {
      if (state.activeOpId !== opId) return null;
      state.activeOpId = null;
      const msg = ipc.describeError(error);
      state.status = 'available';
      state.error = msg;
      state.progress = null;
      notify();
      ui.toast(msg, { error: !/取消|cancel/i.test(msg), duration: 3600 });
      return null;
    }
  }

  async function cancelDownload() {
    if (!state.activeOpId) return;
    const opId = state.activeOpId;
    try {
      await ipc.updateCancel(opId);
    } catch (error) {
      ui.toast(ipc.describeError(error), { error: true });
    }
  }

  async function openInstaller() {
    if (!state.download?.path) return;
    try {
      await ipc.updateOpenInstaller(state.download.path);
      ui.toast(tr('upd.installerOpened'), { duration: 3200 });
    } catch (error) {
      ui.toast(ipc.describeError(error), { error: true });
    }
  }

  async function revealInstaller() {
    if (!state.download?.path) return;
    try {
      await ipc.revealInFolder(state.download.path, false);
    } catch (error) {
      ui.toast(ipc.describeError(error), { error: true });
    }
  }

  function skipCurrentVersion() {
    if (!state.info?.latestVersion) return;
    prefs.skippedUpdateVersion = state.info.latestVersion;
    savePrefs();
    closeModal();
    notify();
    ui.toast(tr('upd.skippedToast', { v: state.info.tag || `v${state.info.latestVersion}` }), { duration: 2400 });
  }

  function ensureModal() {
    let dialog = document.getElementById('update-modal');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'update-modal';
    dialog.className = 'update-modal';
    dialog.setAttribute('aria-labelledby', 'upd-modal-title');
    dialog.addEventListener('pointerdown', (e) => {
      if (e.target === dialog) dialog.close();
    });
    document.body.appendChild(dialog);
    return dialog;
  }

  function closeModal() {
    if (typeof document === 'undefined') return;
    const dialog = document.getElementById('update-modal');
    if (dialog && dialog.open) dialog.close();
  }

  function renderModal() {
    const dialog = ensureModal();
    const info = state.info;
    dialog.replaceChildren();

    const head = document.createElement('header');
    head.className = 'upd-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'upd-title-wrap';
    const title = document.createElement('h2');
    title.id = 'upd-modal-title';
    title.textContent = info?.available ? tr('upd.modalTitle') : tr('upd.title');
    titleWrap.append(title);

    if (info) {
      const ver = document.createElement('div');
      ver.className = 'upd-version-line';
      const cur = info.currentVersion ? `v${info.currentVersion}` : '';
      const next = info.tag || (info.latestVersion ? `v${info.latestVersion}` : '');
      const dateStr = info.pubDate ? String(info.pubDate).slice(0, 10) : '';
      ver.textContent = [cur && next ? `${cur} → ${next}` : next, dateStr].filter(Boolean).join(' · ');
      titleWrap.append(ver);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mini-btn';
    closeBtn.title = tr('find.close');
    closeBtn.setAttribute('aria-label', tr('find.close'));
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24"><use href="#i-close" /></svg>';
    closeBtn.onclick = () => dialog.close();
    head.append(titleWrap, closeBtn);

    const body = document.createElement('div');
    body.className = 'upd-body';

    const notesBox = document.createElement('div');
    notesBox.className = 'upd-notes';
    if (info?.notes && info.notes.trim()) {
      renderReleaseNotes(notesBox, info.notes);
    } else {
      const empty = document.createElement('p');
      empty.className = 'upd-notes-p';
      empty.textContent = tr('upd.noNotes');
      notesBox.append(empty);
    }
    body.append(notesBox);

    if (info?.asset) {
      const meta = document.createElement('div');
      meta.className = 'upd-asset-meta';
      const fileSpan = document.createElement('span');
      fileSpan.className = 'upd-asset-name';
      fileSpan.textContent = info.asset.filename;
      meta.append(fileSpan);
      if (info.asset.size) {
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'upd-asset-size';
        sizeSpan.textContent = formatBytes(info.asset.size);
        meta.append(sizeSpan);
      }
      if (info.asset.sha256 || state.download?.verified) {
        const shaBadge = document.createElement('span');
        shaBadge.className = 'upd-sha-badge' + (state.download?.verified ? ' verified' : '');
        shaBadge.textContent = state.download?.verified ? tr('upd.shaVerified') : tr('upd.shaAvailable');
        meta.append(shaBadge);
      }
      body.append(meta);
    }

    if (state.status === 'downloading') {
      const prog = document.createElement('div');
      prog.className = 'upd-progress';
      const pct = state.progress?.percent;
      const bar = document.createElement('div');
      bar.className = 'upd-progress-bar';
      const fill = document.createElement('div');
      fill.className = 'upd-progress-fill' + (pct == null ? ' indeterminate' : '');
      if (pct != null) fill.style.width = `${Math.max(3, pct)}%`;
      bar.append(fill);

      const progRow = document.createElement('div');
      progRow.className = 'upd-progress-meta';
      const dlText = document.createElement('span');
      const dl = formatBytes(state.progress?.downloaded || 0);
      const tot = state.progress?.total ? ` / ${formatBytes(state.progress.total)}` : '';
      dlText.textContent = pct != null ? `${pct}% · ${dl}${tot}` : dl;
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'mini-btn';
      cancelBtn.textContent = tr('cancel');
      cancelBtn.onclick = () => cancelDownload();
      progRow.append(dlText, cancelBtn);
      prog.append(bar, progRow);
      body.append(prog);
    } else if (state.status === 'downloaded' && state.download) {
      const ready = document.createElement('div');
      ready.className = 'upd-ready-box';
      const tip = document.createElement('div');
      tip.className = 'upd-ready-tip';
      tip.textContent = getPlatform() === 'macos' ? tr('upd.readyHintMac') : tr('upd.readyHintWin');
      ready.append(tip);
      body.append(ready);
    }

    if (state.error) {
      const err = document.createElement('div');
      err.className = 'upd-error';
      err.textContent = state.error;
      body.append(err);
    }

    const foot = document.createElement('footer');
    foot.className = 'upd-foot';
    const left = document.createElement('div');
    left.className = 'upd-foot-left';
    if (info?.available && state.status !== 'downloading') {
      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = 'btn ghost';
      skipBtn.id = 'upd-skip';
      skipBtn.textContent = tr('upd.skipBtn');
      skipBtn.onclick = () => skipCurrentVersion();
      left.append(skipBtn);
    }
    if (info?.releaseUrl) {
      const ghBtn = document.createElement('button');
      ghBtn.type = 'button';
      ghBtn.className = 'btn ghost';
      ghBtn.id = 'upd-open-release';
      ghBtn.textContent = tr('upd.githubBtn');
      ghBtn.onclick = () => ipc.openPath(info.releaseUrl).catch((e) => ui.toast(ipc.describeError(e), { error: true }));
      left.append(ghBtn);
    }

    const right = document.createElement('div');
    right.className = 'upd-foot-right';
    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'btn ghost';
    laterBtn.id = 'upd-later';
    laterBtn.textContent = tr('upd.laterBtn');
    laterBtn.onclick = () => dialog.close();
    right.append(laterBtn);

    if (state.status === 'downloaded' && state.download) {
      const revealBtn = document.createElement('button');
      revealBtn.type = 'button';
      revealBtn.className = 'btn ghost';
      revealBtn.id = 'upd-reveal';
      revealBtn.textContent = tr('safety.reveal');
      revealBtn.onclick = () => revealInstaller();

      const installBtn = document.createElement('button');
      installBtn.type = 'button';
      installBtn.className = 'btn';
      installBtn.id = 'upd-install';
      installBtn.textContent = tr('upd.installBtn');
      installBtn.onclick = () => openInstaller();
      right.append(revealBtn, installBtn);
    } else if (info?.asset && state.status !== 'downloading') {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn';
      dlBtn.id = 'upd-download';
      dlBtn.textContent = tr('upd.downloadBtn');
      dlBtn.onclick = () => startDownload();
      right.append(dlBtn);
    }

    foot.append(left, right);
    dialog.append(head, body, foot);
  }

  function openModal() {
    if (typeof document === 'undefined') return;
    if (!state.info) {
      void checkNow({ manual: true });
      return;
    }
    const dialog = ensureModal();
    renderModal();
    if (!dialog.open) dialog.showModal();
  }

  function bindPill() {
    if (typeof document === 'undefined') return;
    const pill = document.getElementById('sb-update-pill');
    if (pill) pill.addEventListener('click', () => openModal());
    document.addEventListener('languagechange', () => syncIndicators());
  }

  return {
    getState,
    subscribe,
    initVersion,
    checkNow,
    scheduleAutoCheck,
    startDownload,
    cancelDownload,
    openInstaller,
    revealInstaller,
    skipCurrentVersion,
    openModal,
    closeModal,
    bindPill,
    syncIndicators,
  };
}
