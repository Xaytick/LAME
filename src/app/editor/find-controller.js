// 非抢焦点查找替换控制器（实时跟踪文档变更 + 多行 m + 正则 $1/$& + 防循环 + 保留命中位置）
import { expandRegexReplacement } from './path-wrap-utils.js';

const MAX_FIND_HITS = 20000;

export function createFindController({
  StateField,
  StateEffect,
  EditorView,
  Decoration,
  getView,
  getOnFindUpdate,
}) {
  // 查找高亮 Decoration StateField（全量命中 + 当前命中，绝不抢焦点）
  const setFindHighlightsEffect = StateEffect.define();
  const findMatchMark = Decoration.mark({ class: 'cm-find-match' });
  const findActiveMatchMark = Decoration.mark({ class: 'cm-find-match-active' });

  const findHighlightField = StateField.define({
    create() { return Decoration.none; },
    update(decos, tr) {
      for (const ef of tr.effects) {
        if (ef.is(setFindHighlightsEffect)) {
          const { hits = [], index = -1 } = ef.value || {};
          if (!hits.length) return Decoration.none;
          const docLen = tr.state.doc.length;
          const ranges = [];
          for (let i = 0; i < hits.length; i++) {
            const h = hits[i];
            const from = Math.max(0, Math.min(docLen, h.from));
            const to = Math.max(from, Math.min(docLen, h.to));
            if (to > from) {
              ranges.push((i === index ? findActiveMatchMark : findMatchMark).range(from, to));
            }
          }
          return Decoration.set(ranges, true);
        }
      }
      if (tr.docChanged) return decos.map(tr.changes);
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const find = {
    marks: [],
    hits: [],
    index: -1,
    query: '',
    caseSensitive: false,
    useRegex: false,
    invalidRegex: false,
    regexError: '',
    _docRef: null,
    _suppressDocSync: false,
    _syncHighlights() {
      const view = getView();
      view.dispatch({ effects: setFindHighlightsEffect.of({ hits: this.hits, index: this.index }) });
    },
    _scanDoc(doc, { nearPos = null, exactSel = null } = {}) {
      this.hits = [];
      this.index = -1;
      this.invalidRegex = false;
      this.regexError = '';
      this._docRef = doc;
      if (!this.query) return 0;

      const text = doc.toString();
      // 开启 m 多行标志，使 ^ / $ 在每一行均生效
      const flags = this.caseSensitive ? 'gm' : 'gim';
      let re;
      try {
        const pattern = this.useRegex
          ? this.query
          : this.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        re = new RegExp(pattern, flags);
      } catch (err) {
        this.invalidRegex = true;
        this.regexError = err && err.message ? err.message : String(err);
        throw err;
      }

      let m;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length > 0) {
          const hit = { from: m.index, to: m.index + m[0].length };
          if (this.useRegex) {
            hit.match = Array.from(m);
            hit.match.index = m.index;
            hit.match.groups = m.groups;
          }
          this.hits.push(hit);
          if (this.hits.length >= MAX_FIND_HITS) break;
        } else {
          re.lastIndex++;
        }
      }

      if (!this.hits.length) {
        this.index = -1;
        return 0;
      }

      if (exactSel && exactSel.to > exactSel.from) {
        const exactIdx = this.hits.findIndex((h) => h.from === exactSel.from && h.to === exactSel.to);
        if (exactIdx >= 0) {
          this.index = exactIdx;
          return this.hits.length;
        }
      }
      if (typeof nearPos === 'number' && nearPos >= 0) {
        const nextIdx = this.hits.findIndex((h) => h.from >= nearPos);
        this.index = nextIdx >= 0 ? nextIdx : 0;
      } else {
        this.index = 0;
      }
      return this.hits.length;
    },
    _ensureFresh() {
      const view = getView();
      if (this._docRef === view.state.doc) return;
      if (!this.query) {
        this.hits = [];
        this.index = -1;
        this._docRef = view.state.doc;
        return;
      }
      const sel = view.state.selection.main;
      try {
        this._scanDoc(view.state.doc, { nearPos: sel.from, exactSel: sel });
      } catch (_) {
        this.hits = [];
        this.index = -1;
      }
    },
    _recomputeOnDocChange(edState) {
      if (!this.query) return;
      const sel = edState.selection.main;
      try {
        this._scanDoc(edState.doc, { nearPos: sel.from, exactSel: sel });
      } catch (_) {
        this.hits = [];
        this.index = -1;
      }
      queueMicrotask(() => {
        if (this.query) this._syncHighlights();
        const onFindUpdateFn = getOnFindUpdate();
        if (typeof onFindUpdateFn === 'function') {
          onFindUpdateFn({
            count: this.hits.length,
            index: this.index,
            invalidRegex: this.invalidRegex,
            regexError: this.regexError,
          });
        }
      });
    },
    clear() {
      const view = getView();
      this.hits = [];
      this.index = -1;
      this.query = '';
      this.marks = [];
      this.invalidRegex = false;
      this.regexError = '';
      this._docRef = view.state.doc;
      this._syncHighlights();
    },
    search(q, opts = {}) {
      const view = getView();
      this.query = q == null ? '' : String(q);
      if (opts && opts.caseSensitive !== undefined) this.caseSensitive = !!opts.caseSensitive;
      if (opts && opts.useRegex !== undefined) this.useRegex = !!opts.useRegex;
      if (!this.query) {
        this.hits = [];
        this.index = -1;
        this.invalidRegex = false;
        this.regexError = '';
        this._docRef = view.state.doc;
        this._syncHighlights();
        return 0;
      }
      const sel = view.state.selection.main;
      const nearPos = opts && typeof opts.nearPos === 'number'
        ? opts.nearPos
        : (opts && opts.preserveSelection ? sel.from : null);
      const exactSel = opts && opts.preserveSelection ? sel : null;
      try {
        this._scanDoc(view.state.doc, { nearPos, exactSel });
      } catch (err) {
        this._syncHighlights();
        throw err;
      }
      this._syncHighlights();
      return this.hits.length;
    },
    setQuery(q, opts = {}) {
      return this.search(q, opts);
    },
    find(q, opts = {}) {
      const n = this.search(q, opts);
      if (n > 0) this.focusHit(Math.max(0, this.index), { focusEditor: false });
      return n;
    },
    focusHit(i, { focusEditor = false } = {}) {
      const view = getView();
      this._ensureFresh();
      if (!this.hits.length) return;
      const len = this.hits.length;
      this.index = ((i % len) + len) % len;
      const h = this.hits[this.index];
      view.dispatch({
        selection: { anchor: h.from, head: h.to },
        effects: [
          setFindHighlightsEffect.of({ hits: this.hits, index: this.index }),
          EditorView.scrollIntoView(h.from, { y: 'center' }),
        ],
      });
      if (focusEditor) view.focus();
    },
    next(dir = 1, opts) {
      this._ensureFresh();
      if (!this.hits.length) return -1;
      this.focusHit(this.index + dir, opts);
      return this.index;
    },
    replaceCurrent(replacement) {
      const view = getView();
      this._ensureFresh();
      if (this.index < 0 || !this.hits[this.index]) return false;
      const h = this.hits[this.index];
      const rawRep = replacement == null ? '' : String(replacement);
      const fullText = view.state.doc.toString();
      const inserted = this.useRegex && h.match
        ? expandRegexReplacement(rawRep, h.match, fullText)
        : rawRep;
      const afterPos = h.from + inserted.length;

      this._suppressDocSync = true;
      try {
        view.dispatch({
          changes: { from: h.from, to: h.to, insert: inserted },
          selection: { anchor: afterPos },
        });
        // 立刻重扫文档并跳到 afterPos 之后的下一个命中，彻底避免 foo -> foobar 无限循环或跳回第 1 个
        this._scanDoc(view.state.doc, { nearPos: afterPos });
        if (this.hits.length > 0) {
          this.focusHit(this.index, { focusEditor: false });
        } else {
          this._syncHighlights();
        }
      } finally {
        this._suppressDocSync = false;
      }
      return true;
    },
    replaceAll(replacement) {
      const view = getView();
      this._ensureFresh();
      if (!this.hits.length) return 0;
      const rawRep = replacement == null ? '' : String(replacement);
      const fullText = view.state.doc.toString();
      const changes = this.hits.map((h) => ({
        from: h.from,
        to: h.to,
        insert: this.useRegex && h.match ? expandRegexReplacement(rawRep, h.match, fullText) : rawRep,
      }));
      const n = this.hits.length;
      this._suppressDocSync = true;
      try {
        this.hits = [];
        this.index = -1;
        view.dispatch({
          changes,
          effects: setFindHighlightsEffect.of({ hits: [], index: -1 }),
        });
        this._docRef = view.state.doc;
      } finally {
        this._suppressDocSync = false;
      }
      return n;
    },
  };

  return { findHighlightField, find };
}
