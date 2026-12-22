// 附件管理与面板拖放模块：文件选择、图片压缩转 data URL、文本读取与面板拖放反馈。
import { formatDisplayPath, rebasePathPrefix, samePath } from '../paths.js';
import * as ipc from '../ipc.js';
import { toast } from '../ui.js';
import { t as tr } from '../i18n.js';
import {
  TEXT_ATTACH_RE,
  uid,
  imageMime,
} from './stream-utils.js';

export function createAttachments({
  dom,
  svgEl,
  getWorkspace, onOpenPath,
  onModeChanged,
  onDropText,
}) {
  const { panel, attachmentsEl, attachBtn } = dom;

  let attachments = [];
  let dropDepth = 0;

  /** 把本地图片读成压缩后的 data URL（长边≤1200，JPEG 0.82），避免大图撑爆 token/请求体。 */
  async function imageToCompressedDataUrl(path) {
    const b64 = await ipc.fetchImageAsBase64(path);
    const raw = `data:image/${imageMime(path)};base64,${b64}`;
    // SVG 无法用 canvas 栅格化时直接回退原值
    if (/svg/i.test(path)) return raw;
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error(path));
      img.src = raw;
    });
    const maxSide = 1200;
    const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
    if (scale >= 1 && raw.length < 700_000) return raw;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.82);
  }

  function relocatePaths(from, to) {
    for (const attachment of attachments) {
      const dest = rebasePathPrefix(attachment.path, from, to);
      if (!dest) continue;
      attachment.path = dest;
      if (attachment.isImage) attachment.preview = ipc.convertFileSrc(dest);
    }
    renderAttachments();
  }

  function renderAttachments() {
    const workspace = getWorkspace?.();
    for (const a of attachments) {
      if (!a.path) continue;
      const info = formatDisplayPath(a.path, workspace);
      a.name = info.name;
      a.displayPath = info.display;
      a.dir = info.dir;
    }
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
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'ca-link';
      link.title = [a.displayPath, a.path].filter(Boolean).join('\n');
      link.disabled = !a.path || !onOpenPath;
      link.onclick = async () => {
        try { await onOpenPath(a.path); }
        catch (error) { toast(ipc.describeError(error), { error: true }); }
      };
      const name = document.createElement('span');
      name.className = 'ca-name';
      name.textContent = a.name;
      link.append(name);
      if (a.dir || attachments.some(other => other !== a && other.name === a.name)) {
        const subtitle = document.createElement('span');
        subtitle.className = 'ca-dir';
        subtitle.textContent = a.dir || '.';
        link.append(subtitle);
      }
      const status = document.createElement('span');
      status.className = 'ca-status ' + (a.status || 'ready');
      status.textContent = a.status === 'sending'
        ? tr('chat.sending')
        : a.status === 'sent'
          ? tr('chat.sent')
          : a.status === 'error'
            ? tr('chat.failed')
            : tr('chat.ready');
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
          if (onModeChanged) onModeChanged();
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
      item.append(link, status, del);
      attachmentsEl.appendChild(item);
    }
  }

  async function addPaths(paths) {
    const list = Array.isArray(paths) ? paths : [paths];
    for (const path of list) {
      if (!path || attachments.some((a) => samePath(a.path, path))) continue;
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
            a.text = content;
            a.truncated = false;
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

  if (attachBtn) attachBtn.addEventListener('click', () => pickAttachments());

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
    if (text.trim() && onDropText) {
      onDropText(text);
    }
  });

  return {
    getAttachments: () => attachments,
    setAttachments: (next) => { attachments = Array.isArray(next) ? next : []; },
    clearAttachments: () => { attachments = []; },
    renderAttachments,
    relocatePaths,
    addPaths,
    pickAttachments,
  };
}
