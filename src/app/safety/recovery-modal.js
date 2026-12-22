import { buildDiffView } from '../diff-view.js';
import { t as tr, locale } from '../i18n.js';
import { createDraftRecovery } from './draft-recovery.js';
import { createConflictModal } from './conflict-modal.js';
import { exportDiagnosticsReport } from './diagnostics.js';
import * as ui from '../ui.js';
import { describeError } from '../ipc.js';

const report = error => ui.toast(describeError(error), { error: true });

export function createRecoveryModal({ $, drafts }) {
  const dialog = $('recovery-modal');
  const list = $('recovery-list');
  const preview = $('recovery-preview');
  const restore = $('recovery-restore');
  const discard = $('recovery-discard');
  const later = $('recovery-later');
  let busy = false;

  function selected() {
    return [...list.querySelectorAll('input:checked')].map(box => box.value);
  }

  function sync() {
    restore.disabled = discard.disabled = busy || !selected().length;
    later.disabled = busy;
    list.inert = busy;
  }

  function item(draft) {
    const row = document.createElement('div');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = draft.draftId;
    box.checked = true;
    box.setAttribute('aria-label', draft.name);
    box.onchange = sync;
    const button = document.createElement('button');
    const status = !draft.path ? 'untitled' : draft.diskContent === null ? 'missing' : 'different';
    for (const [tag, text] of [
      ['strong', draft.name], ['span', draft.path || tr('safety.untitled')],
      ['time', new Date(draft.updatedAt).toLocaleString(locale())],
      ['span', tr('safety.stats', { chars: draft.doc.length, lines: draft.doc.split('\n').length })],
      ['small', tr(`safety.${status}`)],
    ]) {
      const el = document.createElement(tag);
      el.textContent = text;
      button.append(el);
    }
    function show() {
      list.querySelector('[aria-current]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'true');
      if (draft.diskContent === null) preview.textContent = draft.doc;
      else preview.replaceChildren(buildDiffView(draft.diskContent, draft.doc, { readOnly: true }).node);
      preview.scrollTop = 0;
    }
    button.onclick = show;
    box.onfocus = show;
    row.append(box, button);
    list.append(row);
    if (list.children.length === 1) show();
  }

  function open({ pendingDrafts, uncleanExit, corruptFiles }) {
    $('recovery-status').textContent = [
      uncleanExit && tr('safety.crash'),
      pendingDrafts.length ? tr('safety.preview') : tr('safety.empty'),
      corruptFiles.length && tr('safety.corrupt', { n: corruptFiles.length }),
    ].filter(Boolean).join(' ');
    list.replaceChildren();
    preview.replaceChildren();
    pendingDrafts.forEach(item);
    sync();
    dialog.showModal();
    (list.querySelector('input') || later).focus();
    return new Promise(resolve => dialog.addEventListener('close', () => {
      list.replaceChildren();
      preview.replaceChildren();
      resolve();
    }, { once: true }));
  }

  async function decide(keep) {
    const ids = selected();
    busy = true;
    sync();
    try {
      if (keep) await drafts.restoreSelected(ids);
      else await drafts.discardSelected(ids);
    } catch (error) {
      report(error);
    } finally {
      busy = false;
      dialog.close();
    }
  }
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  restore.onclick = () => decide(true);
  discard.onclick = () => decide(false);
  later.onclick = () => dialog.close();
  return { open };
}

export function connectSafety(ctx, ipc) {
  async function onRestoreDraft(draft) {
    const { path, doc, name, diskMtime, diskContent } = draft;
    const existing = path && ctx.state.tabs.find(t => ctx.samePath(t.path, path));
    const restore = async () => {
      if (existing) {
        if (!ctx.state.tabs.includes(existing) || !ctx.samePath(existing.path, path)) throw new Error(tr('auto.stale'));
        ctx.refs.editor.flushPending(existing.id);
        ctx.cancelAutoSave(existing.id);
        // Preserve a different unsaved buffer before replacing the bound tab.
        if (existing.dirty && existing.doc !== doc) {
          const copy = ctx.createTab({ name: existing.name, doc: existing.doc, dirty: true, savedDoc: '' });
          await ctx.drafts.flushAll([copy]);
        }
      }
      const tab = existing || ctx.createTab({ path, doc, name });
      Object.assign(tab, { doc, savedDoc: diskContent ?? '', dirty: diskContent !== doc,
        mtime: diskMtime, editOrigin: null, conflict: null });
      tab.revision++;
      ctx.refs.editor.reloadTab(tab.id, doc);
      await ctx.activateTab(tab.id);
      ctx.flushSessionNow();
      return tab;
    };
    return existing ? ctx.enqueue(existing.id, restore) : restore();
  }

  const drafts = createDraftRecovery({ ipc, getTabs: () => ctx.state.tabs, samePath: ctx.samePath,
    onRestoreDraft, onToast: report });
  ctx.drafts = drafts;
  ctx.conflictUI = createConflictModal(ctx);
  const modal = createRecoveryModal({ $: ctx.$, drafts });
  async function show(list) {
    await modal.open(list);
    await ctx.checkExternalChanges();
  }
  return {
    ipc,
    async boot() {
      const list = await drafts.bootCheck();
      if (list.uncleanExit || list.pendingDrafts.length || list.corruptFiles.length) await show(list);
      else await ctx.checkExternalChanges();
    },
    count: async () => (await drafts.refresh()).pendingDrafts.length,
    view: async () => show(await drafts.refresh()),
    exportReport: () => exportDiagnosticsReport({ ipc, ui, tr }),
  };
}
