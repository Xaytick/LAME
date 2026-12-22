// 设置面板：从「声明式 schema」生成 DOM，改一项立即生效并落盘。
import { prefs, savePrefs, resetPrefs } from './store.js';
import * as ipc from './ipc.js';
import { locale, setLocale, t as tr } from './i18n.js';
import { toast } from './ui.js';
import { group, row, segmented, numberInput, toggle } from './settings/controls.js';
import { buildAiSection } from './settings/ai.js';
import { buildAppearance } from './settings/appearance.js';

export function createSettings({ body, safety, updater = null, onApply, onClearKnowledge = null, changeLocale = setLocale }) {
  let fonts = null; // 系统字体列表，首次打开时才枚举（要解析上百个字体文件头）
  let events, appearance;
  const report = error => toast(ipc.describeError(error), { error: true });

  async function changeLanguage(lang) {
    if (lang === locale()) return;
    try {
      await changeLocale(lang);
    } catch (error) {
      report(error);
    } finally {
      filterQuery = '';
      render();
    }
  }

  const apply = (key, value, immediate = true) => {
    prefs[key] = value;
    savePrefs();
    if (immediate && onApply) onApply(key, value);
  };

  // 左侧导航分区：按当前语言动态生成，修复切语言不刷新与 AI 副标题重复（QA #7 / B12）
  function getSections() {
    return [
      { id: 'appearance', label: tr('set.appearance'), hint: tr('set.theme') },
      { id: 'editor', label: tr('set.editor'), hint: tr('set.editorHint') },
      { id: 'ai', label: tr('set.ai'), hint: tr('set.aiNavHint') },
      ...(safety ? [{ id: 'safety', label: tr('safety.title'), hint: tr('safety.hint') }] : []),
      { id: 'about', label: tr('set.about'), hint: tr('set.aboutHint') },
    ];
  }

  let filterQuery = '';

  function applySettingsFilter() {
    const q = filterQuery.trim().toLowerCase();
    appearance.filter(q);
    const matches = el => [el.textContent, el.dataset.search].some(text => text?.toLowerCase().includes(q));
    const groups = body.querySelectorAll('.set-group');
    let anyVisible = false;
    groups.forEach(g => {
      const titleHit = !q || matches(g.querySelector('.set-group-title')) ||
        (g.dataset.section === 'appearance' && tr('set.appearance').toLowerCase().includes(q));
      const rows = [...g.querySelectorAll('.set-row')];
      const hit = rows.some(matches);
      const whole = titleHit || (!hit && matches(g));
      for (const r of rows) r.style.display = whole || matches(r) ? '' : 'none';
      const image = g.querySelector('.ts-image');
      if (image) image.style.display = whole || matches(image) ? '' : 'none';
      const subtitle = g.querySelector('.ts-subtitle');
      if (subtitle) subtitle.style.display = whole || rows.some(r => r.matches('.ts-subtitle ~ .set-row') && matches(r)) ? '' : 'none';
      g.style.display = whole || hit ? '' : 'none';
      if (whole || hit) anyVisible = true;
    });
    body.onscroll?.();
    let emptyEl = body.querySelector('.settings-filter-empty');
    if (!anyVisible && q) {
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'tree-empty settings-filter-empty';
        body.appendChild(emptyEl);
      }
      emptyEl.textContent = tr('quick.noMatch');
    } else if (emptyEl) {
      emptyEl.remove();
    }
  }

  function scrollToSection(sectionId, smooth = true) {
    const nav = document.getElementById('settings-nav');
    const target = body.querySelector(`.set-group[data-section='${CSS.escape(sectionId)}']`);
    if (!target) return;
    if (nav) {
      nav.querySelectorAll('.settings-nav-item').forEach((x) => {
        x.classList.toggle('on', x.dataset.section === sectionId);
      });
    }
    const y = target.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    body.scrollTo({ top: Math.max(0, y - 48), behavior: smooth ? 'smooth' : 'auto' });
  }

  function buildNav() {
    const nav = document.getElementById('settings-nav');
    if (!nav) return;
    const sections = getSections();
    nav.innerHTML = '';

    // 快捷筛选输入框置于左侧导航顶部
    const searchWrap = document.createElement('div');
    searchWrap.className = 'settings-search-wrap';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'settings-search-input';
    searchInput.placeholder = tr('set.searchPlaceholder');
    searchInput.value = filterQuery;
    searchInput.spellcheck = false;
    searchInput.addEventListener('input', () => {
      filterQuery = searchInput.value;
      applySettingsFilter();
      body.scrollTop = 0;
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        e.stopPropagation();
        searchInput.value = '';
        filterQuery = '';
        applySettingsFilter();
      }
    });
    searchWrap.appendChild(searchInput);
    nav.appendChild(searchWrap);

    sections.forEach((s, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'settings-nav-item' + (i === 0 ? ' on' : '');
      b.dataset.section = s.id;
      const lbl = document.createElement('span');
      lbl.className = 'sn-label';
      lbl.textContent = s.label;
      const hint = document.createElement('span');
      hint.className = 'sn-hint';
      hint.textContent = s.hint;
      b.append(lbl, hint);
      b.addEventListener('click', () => {
        if (filterQuery) {
          filterQuery = '';
          searchInput.value = '';
          applySettingsFilter();
        }
        scrollToSection(s.id, true);
      });
      nav.appendChild(b);
    });

    // 滚动联动：根据滚动位置高亮当前分区
    body.onscroll = () => {
      let current = sections[0].id;
      const bodyTop = body.getBoundingClientRect().top;
      body.querySelectorAll('.set-group[data-section]').forEach((g) => {
        if (g.style.display !== 'none' && g.getBoundingClientRect().top - bodyTop <= 56) {
          current = g.dataset.section;
        }
      });
      nav.querySelectorAll('.settings-nav-item').forEach((x) => {
        x.classList.toggle('on', x.dataset.section === current);
      });
    };
  }

  function fontSelect(current, onChange) {
    const sel = document.createElement('select');
    sel.dataset.font = current;
    const def = document.createElement('option');
    def.value = '';
    def.textContent = tr('set.followUiFont');
    sel.appendChild(def);
    if (fonts) {
      for (const f of fonts) {
        const o = document.createElement('option');
        o.value = f;
        o.textContent = f;
        if (f === current) o.selected = true;
        sel.appendChild(o);
      }
    } else {
      const o = document.createElement('option');
      o.value = current || '';
      o.textContent = current || tr('set.loadingFonts');
      o.selected = Boolean(current);
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => onChange(sel.value));
    const wrap = document.createElement('div');
    wrap.className = 'set-control wide';
    wrap.appendChild(sel);
    return wrap;
  }


  function render() {
    const top = body.scrollTop;
    events?.abort();
    events = new AbortController();
    body.replaceChildren();
    appearance = buildAppearance({ body, apply, changeLanguage, applySettingsFilter });

    /* ---------------------------------------------------------- 字体 */
    const g2 = group(tr('set.fonts'), 'editor');
    g2.appendChild(row(tr('set.editorFont'), '', fontSelect(prefs.editorFont, (v) => apply('editorFont', v))));
    g2.appendChild(
      row(tr('set.editorSize'), '', numberInput(prefs.editorSize, { min: 11, max: 28 }, (v) => apply('editorSize', v)))
    );
    g2.appendChild(row(tr('set.previewFont'), '', fontSelect(prefs.previewFont, (v) => apply('previewFont', v))));
    g2.appendChild(
      row(tr('set.previewSize'), '', numberInput(prefs.previewSize, { min: 11, max: 28 }, (v) => apply('previewSize', v)))
    );
    g2.appendChild(row(tr('set.codeFont'), '', fontSelect(prefs.codeFont, (v) => apply('codeFont', v))));
    g2.appendChild(
      row(tr('set.codeSize'), '', numberInput(prefs.codeSize, { min: 10, max: 22 }, (v) => apply('codeSize', v)))
    );
    body.appendChild(g2);

    /* ---------------------------------------------------------- 编辑 */
    const g3 = group(tr('set.editor'), 'editor');
    g3.appendChild(
      row(
        tr('set.lineWrap'),
        '',
        toggle(prefs.lineWrap, (v) => {
          apply('lineWrap', v);
          document.getElementById('sb-wrap')?.classList.toggle('on', v);
        })
      )
    );
    g3.appendChild(row(tr('set.lineNumbers'), '', toggle(prefs.lineNumbers, (v) => apply('lineNumbers', v))));
    g3.appendChild(row(
      tr('set.autoSave'),
      tr('set.autoSaveDesc'),
      toggle(prefs.autoSave, (v) => apply('autoSave', v))
    ));
    g3.appendChild(row(
      tr('hist.settingLabel'),
      tr('hist.settingDesc'),
      toggle(prefs.historyEnabled, (v) => apply('historyEnabled', v))
    ));
    g3.appendChild(
      row(tr('set.autoPairs'), '', toggle(prefs.autoPairs, (v) => apply('autoPairs', v)))
    );
    g3.appendChild(
      row(
        tr('set.softBreaks'),
        tr('set.softBreaksDesc'),
        toggle(prefs.softBreaks, (v) => apply('softBreaks', v))
      )
    );
    g3.appendChild(row(tr('set.spellcheck'), '', toggle(prefs.spellcheck, (v) => apply('spellcheck', v))));
    g3.appendChild(
      row(
        tr('set.typewriterMode'),
        tr('set.typewriterModeDesc'),
        toggle(Boolean(prefs.typewriterMode), (v) => apply('typewriterMode', v))
      )
    );
    g3.appendChild(
      row(
        tr('set.showHiddenFiles'),
        '',
        toggle(Boolean(prefs.showHiddenFiles), (v) => apply('showHiddenFiles', v))
      )
    );
    body.appendChild(g3);

    /* ---------------------------------------------------------- AI */
    const gAi = group(tr('set.aiGroup'), 'ai');
    gAi.appendChild(buildAiSection(events.signal));
    gAi.appendChild(row(
      tr('set.chatEnterToSend'),
      tr('set.chatEnterToSendDesc'),
      toggle(Boolean(prefs.chatEnterToSend), (v) => apply('chatEnterToSend', v))
    ));
    gAi.appendChild(row(
      tr('set.kbCopyAbsTitle'),
      tr('set.kbCopyAbsDesc'),
      toggle(Boolean(prefs.kbCopyAbsolutePath), (v) => apply('kbCopyAbsolutePath', v, false))
    ));
    if (onClearKnowledge) {
      const clearKbBtn = document.createElement('button');
      clearKbBtn.className = 'btn ghost';
      clearKbBtn.textContent = tr('set.kbClearBtn');
      clearKbBtn.addEventListener('click', async () => {
        const ok = await ipc.confirmDialog(tr('set.kbClearConfirm'), {
          title: tr('set.kbClearTitle'),
          kind: 'warning',
        });
        if (!ok) return;
        try {
          await onClearKnowledge();
          clearKbBtn.textContent = tr('set.kbCleared');
          setTimeout(() => { clearKbBtn.textContent = tr('set.kbClearBtn'); }, 2200);
        } catch (e) {
          clearKbBtn.textContent = ipc.describeError(e);
        }
      });
      gAi.appendChild(row(tr('set.kbClearTitle'), tr('set.kbClearDesc'), clearKbBtn));
    }
    body.appendChild(gAi);
    if (safety) body.appendChild(safetySection());

    /* ---------------------------------------------------------- 关于 */
    const g4 = group(tr('set.aboutGroup'), 'about');
    if (updater) {
      const updState = updater.getState();
      const verText = updState.currentVersion ? `v${updState.currentVersion}` : 'v0.9.0';
      let desc = tr('upd.currentVersion', { v: verText });
      if (updState.status === 'checking') desc = tr('upd.checking');
      else if (updState.status === 'available' && updState.info?.latestVersion) {
        desc = `${verText} → ${updState.info.tag || `v${updState.info.latestVersion}`}`;
      } else if (updState.status === 'downloaded' && updState.info?.latestVersion) {
        desc = tr('upd.readyTitle', { v: updState.info.tag || `v${updState.info.latestVersion}` });
      } else if (updState.status === 'up-to-date') {
        desc = tr('upd.upToDate', { v: updState.currentVersion || '0.9.0' });
      }
      const actions = document.createElement('div');
      actions.className = 'set-update-actions';
      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.id = 'set-check-updates';
      checkBtn.className = 'btn ghost';
      const hasReady = updState.status === 'available' || updState.status === 'downloaded';
      checkBtn.textContent = updState.status === 'checking'
        ? tr('upd.checking')
        : hasReady
          ? tr('upd.viewBtn')
          : tr('upd.checkBtn');
      checkBtn.disabled = updState.status === 'checking' || updState.status === 'downloading';
      checkBtn.addEventListener('click', async () => {
        if (hasReady) {
          updater.openModal();
          return;
        }
        checkBtn.disabled = true;
        checkBtn.textContent = tr('upd.checking');
        try {
          await updater.checkNow({ manual: true });
        } finally {
          render();
        }
      });
      actions.append(checkBtn);
      g4.appendChild(row(tr('upd.title'), desc, actions));
      g4.appendChild(row(
        tr('upd.autoCheck'),
        tr('upd.autoCheckDesc'),
        toggle(prefs.autoCheckUpdates !== false, (v) => apply('autoCheckUpdates', v, false))
      ));
    }
    const about = document.createElement('div');
    about.className = 'about-block';
    about.innerHTML = tr('set.aboutHtml');
    g4.appendChild(about);
    body.appendChild(g4);

    const link = about.querySelector('#about-tizu');
    if (link) {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        ipc.openPath('https://github.com/tizuio/TizuMark-Markdown-Editor').catch(report);
      });
    }

    buildNav();
    applySettingsFilter();
    body.scrollTop = top;
    body.onscroll?.();
  }

  function safetySection() {
    const block = group(tr('safety.title'), 'safety');
    const { ipc: service } = safety;
    function button(id, action, variant = 'ghost') {
      const el = document.createElement('button');
      el.className = 'btn ' + variant;
      el.id = 'safety-' + id;
      el.textContent = tr(`safety.${id}`);
      el.onclick = async () => {
        el.disabled = true;
        try {
          await action();
          await refresh();
        } catch (error) {
          report(error);
        } finally {
          el.disabled = false;
        }
      };
      return el;
    }
    const draftRow = row(tr('safety.drafts'), '…', button('recovery', safety.view));
    const actions = document.createElement('div');
    actions.className = 'safety-actions';
    actions.append(
      button('exportDiag', safety.exportReport),
      button('openLogs', async () => service.revealInFolder((await service.diagSummary()).logDir, true)),
      button('clear', async () => {
        if (await service.confirmDialog(tr('safety.confirmClear'))) await service.diagClear();
      }, 'danger')
    );
    const logRow = row(tr('safety.logs'), '…', actions);
    block.append(draftRow, logRow);
    async function refresh() {
      await Promise.all([
        safety.count().then(n => {
          draftRow.querySelector('.set-desc').textContent = tr('safety.count', { n });
        }),
        service.diagSummary().then(({ totalBytes, fileCount }) => {
          logRow.querySelector('.set-desc').textContent = tr('safety.size', { bytes: totalBytes, n: fileCount });
        }),
      ]);
    }
    refresh().catch(report);
    return block;
  }

  async function loadFontsOnce() {
    if (fonts) return;
    try {
      fonts = await ipc.listSystemFonts();
      for (const sel of body.querySelectorAll('select[data-font]')) {
        sel.length = 1;
        for (const font of fonts) sel.add(new Option(font, font, false, sel.dataset.font === font));
      }
    } catch (error) {
      report(error);
    }
  }

  return {
    render,
    open(opts) {
      filterQuery = '';
      render();
      body.scrollTop = 0;
      loadFontsOnce();
      // 跳到指定分区（如 帮助 → 快捷键 { section: 'about' }）
      if (opts && opts.section) {
        requestAnimationFrame(() => scrollToSection(opts.section, false));
      }
      // 聊天输入框下拉选「添加模型…」时跳到这里，直接聚焦输入框
      if (opts && opts.focus === 'ai-add-model') {
        const input = body.querySelector('#ai-add-model-input');
        const target = body.querySelector('#ai-add-model');
        if (target) target.scrollIntoView({ block: 'center' });
        if (input) {
          input.focus();
          if (input.select) input.select();
        }
      }
    },
    reset() {
      filterQuery = '';
      resetPrefs();
      if (onApply) onApply('__reset__', null);
      render();
    },
  };
}
