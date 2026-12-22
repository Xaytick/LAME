import { guessImageExt } from './path-wrap-utils.js';

export function bindImageInput({ view, imageCallback, getActiveTabId, tabStates, onBackgroundTabEdit }) {
  // ---- 粘贴/拖入图片：保存前快照目标 tabId 与选区，切换标签也不串写 ----
  async function handleImageFile(file) {
    if (!file || !imageCallback) return;
    const targetTabId = getActiveTabId();
    const selSnap = view.state.selection.main;
    const snapFrom = selSnap.from;
    const snapTo = selSnap.to;
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const ext = guessImageExt(file);
    const inserted = await imageCallback({ bytes, ext, file, tabId: targetTabId });
    if (typeof inserted !== 'string' || !inserted) return;
    if (getActiveTabId() === targetTabId) {
      const docLen = view.state.doc.length;
      const from = Math.max(0, Math.min(docLen, snapFrom));
      const to = Math.max(from, Math.min(docLen, snapTo));
      view.dispatch({
        changes: { from, to, insert: inserted },
        selection: { anchor: from + inserted.length },
        scrollIntoView: true,
      });
      view.focus();
    } else if (targetTabId && tabStates.has(targetTabId)) {
      const entry = tabStates.get(targetTabId);
      const docLen = entry.state.doc.length;
      const from = Math.max(0, Math.min(docLen, snapFrom));
      const to = Math.max(from, Math.min(docLen, snapTo));
      const tr = entry.state.update({
        changes: { from, to, insert: inserted },
        selection: { anchor: from + inserted.length },
      });
      entry.state = tr.state;
      if (typeof onBackgroundTabEdit === 'function') {
        onBackgroundTabEdit(targetTabId, tr.state.doc.toString());
      }
    }
  }

  if (imageCallback) {
    view.contentDOM.addEventListener('paste', (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      if (dt.items) {
        for (const item of dt.items) {
          if (item.type && item.type.indexOf('image') === 0) {
            const file = item.getAsFile();
            if (file) {
              e.preventDefault();
              handleImageFile(file);
              return;
            }
          }
        }
      }
      if (dt.files && dt.files.length) {
        const imgFile = Array.from(dt.files).find((f) => f.type && f.type.indexOf('image') === 0);
        if (imgFile) {
          e.preventDefault();
          handleImageFile(imgFile);
        }
      }
    });
    view.contentDOM.addEventListener('drop', (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      const imgFiles = Array.from(files).filter((f) => f.type && f.type.indexOf('image') === 0);
      if (!imgFiles.length) return;
      e.preventDefault();
      e.stopPropagation();
      (async () => {
        for (const f of imgFiles) await handleImageFile(f);
      })();
    });
  }
}
