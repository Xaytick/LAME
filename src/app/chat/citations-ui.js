// 引用与知识库来源 UI：联网来源列表、知识库来源卡片（主引用/未引用折叠/关联文档/反馈）、KB 选择菜单与跳转。
import * as ipc from '../ipc.js';
import { prefs } from '../store.js';
import { showMenu, toast } from '../ui.js';
import { t as tr } from '../i18n.js';
import {
  formatKnowledgeHitCopy,
  extractCitedKnowledgeIds,
  formatCitationLabel,
} from '../citations.js';
import { trSafe } from './stream-utils.js';

export function createCitationsUi({
  dom,
  knowledgeService,
  onOpenPath,
  isPathDirty,
  onManageKnowledge,
  svgEl,
}) {
  const { kbBtn } = dom;

  async function copyKbCitation(cite) {
    if (!cite) return;
    const title = String(cite.title || cite.displayPath || '知识资料').replace(/[\[\]]/g, '');
    const file = String(cite.displayPath || '').trim().replace(/\s+/g, '%20');
    const anchor = String(cite.anchorTitle || '').split(' / ').pop().trim();
    const target = `${file}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`;
    const markdown = `[${title}](${target})`;
    try {
      await navigator.clipboard.writeText(markdown);
      toast(tr('chat.kbCitationCopied'));
    } catch (_) {
      toast(tr('chat.kbCitationCopyFailed'), { error: true });
    }
  }

  async function copyKbHit(cite) {
    if (!cite) return;
    const includeAbs = Boolean(prefs.kbCopyAbsolutePath);
    let absolutePath = '';
    if (includeAbs && knowledgeService && cite.sourceId) {
      try {
        const res = await knowledgeService.resolve(cite.sourceId, cite.revision || '', {
          noteId: cite.noteId || '',
          anchorHash: cite.anchorHash || '',
          line: Array.isArray(cite.lineRange) ? Number(cite.lineRange[0] || 0) : 0,
        });
        if (res && res.path) absolutePath = res.path;
      } catch (_) {}
    }
    const markdown = formatKnowledgeHitCopy(cite, { includeAbsolutePath: includeAbs, absolutePath });
    try {
      await navigator.clipboard.writeText(markdown);
      toast(tr('chat.kbHitCopied'));
    } catch (_) {
      toast(tr('chat.kbCitationCopyFailed'), { error: true });
    }
  }

  async function openKbCitation(cite, { viewMode = '' } = {}) {
    if (!knowledgeService || !cite || !cite.sourceId) return;
    try {
      const startLine = Array.isArray(cite.lineRange) ? Number(cite.lineRange[0] || 0) : 0;
      const res = await knowledgeService.resolve(cite.sourceId, cite.revision || '', {
        noteId: cite.noteId || '',
        anchorHash: cite.anchorHash || '',
        line: startLine,
      });
      if (res.status === 'unavailable' || !res.path) {
        toast(res.message || tr('chat.kbFailedTag'), { error: true });
        return;
      }
      if (res.status === 'stale') {
        toast(tr('chat.kbStaleWarn'), { duration: 4000 });
        if (onOpenPath) await onOpenPath(res.path, { line: 0, viewMode });
        return;
      }
      if (isPathDirty && isPathDirty(res.path)) {
        toast(tr('chat.kbDirtyWarn'), { duration: 4000 });
      }
      const targetLine = Number.isInteger(res.line) ? res.line : startLine;
      if (res.message && /锚点/.test(res.message)) toast(res.message, { duration: 3000 });
      if (onOpenPath) await onOpenPath(res.path, { line: targetLine, viewMode });
    } catch (e) {
      toast(ipc.describeError(e), { error: true });
    }
  }

  function renderWebSources(msg) {
    if (!(msg.role === 'assistant' && msg.status !== 'streaming' && msg.status !== 'searching'
        && msg.citations && msg.citations.length)) {
      return null;
    }
    const src = document.createElement('div');
    src.className = 'chat-sources';
    const label = document.createElement('div');
    label.className = 'chat-sources-label';
    label.textContent = tr('chat.sources');
    src.appendChild(label);
    const list = document.createElement('div');
    list.className = 'chat-sources-list';
    msg.citations.forEach((c, i) => {
      const a = document.createElement('a');
      a.className = 'chat-source';
      a.href = c.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = c.url;
      const idx = document.createElement('span');
      idx.className = 'cs-idx';
      idx.textContent = String(i + 1);
      const ttl = document.createElement('span');
      ttl.className = 'cs-title';
      ttl.textContent = c.title || c.url;
      a.append(idx, ttl);
      list.appendChild(a);
    });
    src.appendChild(list);
    return src;
  }

  function renderKbSourceCard(c, isCited) {
    const card = document.createElement('div');
    card.className = 'kb-source-card chat-cite-card' + (isCited ? ' cited' : '');
    const { primary, secondary } = formatCitationLabel(c);
    const rangeText = Array.isArray(c.lineRange) ? `L${c.lineRange[0]}–${c.lineRange[1]}` : '';

    // Row 1: [K1] badge + full-width readable title + concise filename
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-kb-source chat-cite-head';
    btn.title = [c.title || c.displayPath, c.displayPath, rangeText, c.updatedDate || ''].filter(Boolean).join(' · ');
    const idx = document.createElement('span');
    idx.className = 'cs-idx';
    idx.textContent = `[${c.citationId}]`;
    const ttl = document.createElement('span');
    ttl.className = 'cs-title';
    ttl.textContent = primary;
    btn.append(idx, ttl);
    if (secondary) {
      const fileSpan = document.createElement('span');
      fileSpan.className = 'kb-source-file';
      fileSpan.textContent = secondary;
      btn.appendChild(fileSpan);
    }
    btn.addEventListener('click', () => openKbCitation(c));
    card.appendChild(btn);

    // Row 2: metadata/score badges + quiet non-orphaning action buttons
    const foot = document.createElement('div');
    foot.className = 'chat-cite-foot';

    const meta = document.createElement('div');
    meta.className = 'chat-cite-meta';
    if (rangeText) {
      const line = document.createElement('span');
      line.className = 'cs-line';
      line.textContent = rangeText;
      meta.appendChild(line);
    }
    if (typeof c.score === 'number' && Number.isFinite(c.score) && c.score > 0) {
      const sc = document.createElement('span');
      sc.className = 'cs-score';
      sc.textContent = c.score <= 1 ? `${Math.round(c.score * 100)}%` : c.score.toFixed(2);
      meta.appendChild(sc);
    }
    if (c.profile && c.profile !== 'general') {
      const pf = document.createElement('span');
      pf.className = `kb-profile-tag pf-${c.profile}`;
      pf.textContent = tr(`kb.profile.${c.profile}`);
      meta.appendChild(pf);
    }
    if (c.updatedDate) {
      const dt = document.createElement('span');
      dt.className = 'kb-source-date';
      dt.textContent = c.updatedDate;
      meta.appendChild(dt);
    }
    if (isCited) {
      const cb = document.createElement('span');
      cb.className = 'kb-cited-badge';
      cb.textContent = tr('chat.kbCitedBadge');
      meta.appendChild(cb);
    }
    if (c.reranked) {
      const rb = document.createElement('span');
      rb.className = 'kb-reranked-badge';
      rb.textContent = trSafe(tr, 'chat.kbRerankedTag');
      meta.appendChild(rb);
    }
    if (Array.isArray(c.matchedTerms) && c.matchedTerms.length) {
      const mt = document.createElement('span');
      mt.className = 'cs-match';
      mt.textContent = tr('chat.kbMatched', { terms: c.matchedTerms.slice(0, 3).join('、') });
      meta.appendChild(mt);
    }
    if (c.freshness === 'stale') {
      const st = document.createElement('span');
      st.className = 'cs-stale';
      st.textContent = tr('chat.kbStaleShort');
      meta.appendChild(st);
    }
    if (meta.childNodes.length) foot.appendChild(meta);

    const actionBar = document.createElement('div');
    actionBar.className = 'kb-source-actions chat-cite-actions';
    const openSide = document.createElement('button');
    openSide.type = 'button';
    openSide.className = 'mini-btn kb-source-act';
    openSide.title = tr('chat.kbOpenToSide');
    openSide.setAttribute('aria-label', tr('chat.kbOpenToSide'));
    openSide.appendChild(svgEl('i-split'));
    openSide.addEventListener('click', (e) => {
      e.stopPropagation();
      openKbCitation(c, { viewMode: 'split' });
    });
    const openEd = document.createElement('button');
    openEd.type = 'button';
    openEd.className = 'mini-btn kb-source-act';
    openEd.title = tr('chat.kbOpenInEditor');
    openEd.setAttribute('aria-label', tr('chat.kbOpenInEditor'));
    openEd.appendChild(svgEl('i-edit'));
    openEd.addEventListener('click', (e) => {
      e.stopPropagation();
      openKbCitation(c, { viewMode: 'editor' });
    });
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'mini-btn kb-copy-cite';
    copy.title = tr('chat.kbCopyCitation');
    copy.append(svgEl('i-copy'), document.createTextNode(tr('chat.kbCopyCitation')));
    copy.addEventListener('click', (e) => {
      e.stopPropagation();
      copyKbCitation(c);
    });
    const copyHit = document.createElement('button');
    copyHit.type = 'button';
    copyHit.className = 'mini-btn kb-copy-cite';
    copyHit.title = tr('chat.kbCopyHit');
    copyHit.textContent = tr('chat.kbCopyHit');
    copyHit.addEventListener('click', (e) => {
      e.stopPropagation();
      copyKbHit(c);
    });
    actionBar.append(openSide, openEd, copy, copyHit);
    if (knowledgeService && c.noteId) {
      const fbGroup = document.createElement('span');
      fbGroup.className = 'kb-feedback-group';
      const useful = document.createElement('button');
      useful.type = 'button';
      useful.className = 'mini-btn kb-feedback' + (c.feedback === 'useful' ? ' active' : '');
      useful.textContent = tr('chat.kbUseful');
      const irrelevant = document.createElement('button');
      irrelevant.type = 'button';
      irrelevant.className = 'mini-btn kb-feedback' + (c.feedback === 'irrelevant' ? ' active' : '');
      irrelevant.textContent = tr('chat.kbIrrelevant');
      useful.addEventListener('click', (e) => {
        e.stopPropagation();
        knowledgeService.feedback(c.noteId, 'useful').then(() => {
          c.feedback = 'useful';
          useful.classList.add('active');
          irrelevant.classList.remove('active');
          toast(tr('chat.kbFeedbackSaved'));
        }).catch(() => {});
      });
      irrelevant.addEventListener('click', (e) => {
        e.stopPropagation();
        knowledgeService.feedback(c.noteId, 'irrelevant').then(() => {
          c.feedback = 'irrelevant';
          irrelevant.classList.add('active');
          useful.classList.remove('active');
          toast(tr('chat.kbFeedbackSaved'));
        }).catch(() => {});
      });
      fbGroup.append(useful, irrelevant);
      actionBar.appendChild(fbGroup);
    }
    foot.appendChild(actionBar);
    card.appendChild(foot);
    return card;
  }

  function renderKbSources(msg) {
    if (!(msg.role === 'assistant' && msg.status !== 'streaming' && msg.status !== 'searching' && msg.status !== 'searching_kb'
        && msg.kbCitations && msg.kbCitations.length)) {
      return null;
    }
    const src = document.createElement('div');
    src.className = 'chat-sources kb-sources';
    const label = document.createElement('div');
    label.className = 'chat-sources-label';
    label.textContent = tr('chat.kbSources');
    src.appendChild(label);

    const citedIds = extractCitedKnowledgeIds(msg.content || '', msg.kbCitations);
    const primarySources = citedIds.size > 0
      ? msg.kbCitations.filter((c) => citedIds.has(String(c.citationId || '').toUpperCase()))
      : msg.kbCitations;
    const extraSources = citedIds.size > 0
      ? msg.kbCitations.filter((c) => !citedIds.has(String(c.citationId || '').toUpperCase()))
      : [];

    const list = document.createElement('div');
    list.className = 'chat-sources-list';
    for (const c of primarySources) {
      list.appendChild(renderKbSourceCard(c, citedIds.has(String(c.citationId || '').toUpperCase())));
    }
    src.appendChild(list);

    if (extraSources.length) {
      const extraWrap = document.createElement('details');
      extraWrap.className = 'kb-uncited-group';
      const summary = document.createElement('summary');
      summary.className = 'kb-uncited-summary';
      summary.textContent = tr('chat.kbUncitedMore', { n: extraSources.length });
      const extraList = document.createElement('div');
      extraList.className = 'chat-sources-list';
      for (const c of extraSources) {
        extraList.appendChild(renderKbSourceCard(c, false));
      }
      extraWrap.append(summary, extraList);
      src.appendChild(extraWrap);
    }

    if (Array.isArray(msg.kbRelated) && msg.kbRelated.length) {
      const rel = document.createElement('div');
      rel.className = 'kb-related';
      const relLabel = document.createElement('div');
      relLabel.className = 'chat-sources-label';
      relLabel.textContent = tr('chat.kbRelated');
      rel.appendChild(relLabel);
      for (const r of msg.kbRelated) {
        const { primary, secondary } = formatCitationLabel(r);
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'kb-related-item';
        rb.title = `${r.title || r.displayPath} · ${r.reason}`;
        rb.textContent = [primary, secondary, r.reason].filter(Boolean).join(' · ');
        rb.addEventListener('click', () => openKbCitation({
          sourceId: r.sourceId,
          revision: r.revision || '',
          noteId: r.noteId,
          anchorHash: r.anchorHash || '',
          displayPath: r.displayPath,
          lineRange: r.lineRange,
        }));
        rel.appendChild(rb);
      }
      src.appendChild(rel);
    }
    return src;
  }

  function updateKbChip() {
    if (!kbBtn) return;
    if (!knowledgeService) {
      kbBtn.classList.add('hidden');
      return;
    }
    const ids = knowledgeService.getSelectedIds();
    const isOn = ids.length > 0;
    kbBtn.classList.toggle('on', isOn);
    kbBtn.setAttribute('aria-pressed', String(isOn));
    const label = isOn ? tr('chat.kbSelected', { n: ids.length }) : tr('chat.kbOff');
    const badge = kbBtn.querySelector('.ctb-badge');
    if (badge) {
      badge.hidden = !isOn;
      badge.textContent = isOn ? String(ids.length) : '';
    } else {
      kbBtn.textContent = label;
    }
    kbBtn.title = `${label} · ${tr('chat.kbHint')}`;
    kbBtn.setAttribute('aria-label', label);
  }

  async function toggleKbFromMenu(baseId) {
    if (!knowledgeService) return;
    const selected = knowledgeService.getSelectedIds();
    if (!selected.includes(baseId) && !knowledgeService.isDisclosed()) {
      const ok = await ipc.confirmDialog(tr('kb.disclosureMsg'), {
        title: tr('kb.disclosureTitle'),
        kind: 'info',
      });
      if (!ok) return;
      knowledgeService.markDisclosed();
    }
    knowledgeService.toggleBase(baseId);
    updateKbChip();
  }

  function showKbMenu(anchor) {
    if (!knowledgeService) return;
    const { bases, selectedIds } = knowledgeService.getState();
    const enabledBases = bases.filter((b) => !b.usageStatus || b.usageStatus === 'enabled');
    const items = enabledBases.map((b) => ({
      label: `${selectedIds.includes(b.id) ? '✓ ' : ''}${b.name}`,
      hint: tr('chat.kbFileCount', { n: b.sourceCount || 0 }),
      onClick: () => toggleKbFromMenu(b.id),
    }));
    if (items.length) items.push({ sep: true });
    items.push({
      label: tr('chat.kbManage'),
      onClick: () => { if (onManageKnowledge) onManageKnowledge(); },
    });
    showMenu(anchor, items);
  }

  if (kbBtn) kbBtn.addEventListener('click', (e) => showKbMenu(e.currentTarget));
  if (knowledgeService) {
    knowledgeService.subscribe(() => updateKbChip());
  }

  return {
    copyKbCitation,
    copyKbHit,
    openKbCitation,
    renderWebSources,
    renderKbSources,
    updateKbChip,
    showKbMenu,
  };
}
