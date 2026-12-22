// Live Preview keeps Markdown in the CM6 document. Only its presentation
// and the cursor boundaries change when entering preview mode.
import { locale } from './i18n.js';
import { previewPopoverExtension } from './editor/preview-popovers.js';
import { safeHref, scanInlineTokens, shouldRevealDelimitedToken } from './editor/preview-inline.js';
import { classifyBlocks, computePreviewBackspaceEdit, HR, parseLinePrefix } from './editor/preview-blocks.js';
import { createWidgets } from './editor/preview-widgets.js';
import { createInteractiveTableWidget, focusTable } from './editor/preview-table-widget.js';

export * from './editor/preview-rich-edits.js';
export { safeHref, scanInlineTokens, stripMathDelimiters, shouldRevealDelimitedToken } from './editor/preview-inline.js';
export { scanBlockquoteBlocks, scanFencedCodeBlocks, computePreviewBackspaceEdit } from './editor/preview-blocks.js';
export const CLS_MARK = 'cm-pv-mark';

const INLINE_CLASSES = {
  'strong-em': 'cm-pv-strong cm-pv-em',
  strong: 'cm-pv-strong',
  em: 'cm-pv-em',
  code: 'cm-pv-code',
  del: 'cm-pv-del',
  link: 'cm-pv-link',
};

function intersects(ranges, from, to) {
  return ranges.some(r => r.from === r.to
    ? r.from > from && r.from < to
    : r.from < to && r.to > from);
}

// Avoid reparsing the whole Markdown document on ordinary prose keystrokes.
// Lines in rendered blocks and boundaries that can affect parsing always
// go through the renderer. Prefixes and inline tokens are scanned separately.
function canReuseLayout(tr, layout) {
  const before = tr.startState.doc, after = tr.newDoc;
  if (before.lines !== after.lines) return false;
  const structural = /^(?:\s*$| {4}|\t| {0,3}(?:>|[-*_]{3}|={3}|:|\[))|`{3}|~{3}|\$\$|[|<]/;
  let reuse = true;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    const a = before.lineAt(fromA), b = after.lineAt(fromB);
    if (a.number !== b.number || toA > a.to || toB > b.to ||
        structural.test(a.text) || structural.test(b.text)) reuse = false;
    for (let i = a.number - 2; i <= a.number; i++) {
      if (layout.opaque.has(i) || layout.quotes.has(i)) reuse = false;
    }
  });
  return reuse;
}

// Cache only the last document's block HTML, not the entire edit history.
function createLayoutReader(renderer, hooks) {
  let cachedDoc, cachedBreaks, layout;
  let htmlCache = new Map();
  return function readLayout(doc, tr) {
    const softBreaks = Boolean(hooks.getSoftBreaks?.());
    if (doc === cachedDoc && softBreaks === cachedBreaks) return layout;
    if (tr?.docChanged && tr.startState.doc === cachedDoc && softBreaks === cachedBreaks && canReuseLayout(tr, layout)) {
      cachedDoc = doc;
      return layout;
    }
    const text = doc.toString();
    const lines = text.split('\n');
    if (cachedBreaks !== softBreaks) htmlCache.clear();
    const blocks = renderer ? renderer.renderMarkdownBlocks(text, { softBreaks, htmlCache }) : [];
    if (!Array.isArray(blocks)) throw new Error('Preview block parser produced no block list');
    layout = classifyBlocks(lines, blocks);
    htmlCache = new Map(blocks.map(b => [lines.slice(b.start, b.end).join('\n'), b.html]));
    cachedDoc = doc;
    cachedBreaks = softBreaks;
    return layout;
  };
}

export function createPreviewEditor({ State, View }) {
  const { Decoration, EditorView } = View;
  const widgets = createWidgets(View.WidgetType);
  const { RenderedBlockWidget, ListMarkerWidget, CalloutTitleWidget, CodeBlockHeaderWidget, HrWidget, ImageWidget, MathWidget, MathBlockWidget } = widgets;
  const redecorateEffect = State.StateEffect.define();
  const toggleRawTableEffect = State.StateEffect.define();
  const tableMode = State.Facet.define();
  const InteractiveTableWidget = createInteractiveTableWidget(View.WidgetType);
  const hidden = Decoration.replace({});

  function isTableInteractiveAt(state, start) {
    return state.facet(tableMode)[0]?.interactive.has(start) ?? false;
  }

  function isRawTableAt(state, start) {
    return state.facet(tableMode)[0]?.rawTables.has(start) ?? false;
  }

  function toggleRawTable(view, start) {
    const { state } = view;
    const toRaw = isTableInteractiveAt(state, start);
    if (!toRaw && !isRawTableAt(state, start)) throw new RangeError('No preview table at line ' + start);
    view.dispatch({
      effects: toggleRawTableEffect.of(start),
      selection: { anchor: state.doc.line(start + 1).from },
      scrollIntoView: true,
    });
    if (toRaw) view.focus();
    else focusTable(view, start, false);
  }

  function mapRawTables(previous, tr) {
    const mapped = new Set();
    for (const index of previous) {
      const { from, to } = tr.startState.doc.line(index + 1);
      // Follow insertions before the header, but keep its start on replacement.
      const pos = tr.changes.mapPos(from, 1, State.MapMode.TrackAfter);
      if (pos === null && tr.changes.mapPos(to + 1, 1) === tr.changes.mapPos(from, -1)) continue;
      mapped.add(tr.newDoc.lineAt(pos ?? tr.changes.mapPos(from, -1)).number - 1);
    }
    for (const effect of tr.effects) {
      if (!effect.is(toggleRawTableEffect)) continue;
      if (!mapped.delete(effect.value)) mapped.add(effect.value);
    }
    return mapped;
  }

  function createBuilder(renderer, hooks) {
    const readLayout = createLayoutReader(renderer, hooks);
    const tableHooks = { ...hooks, toggleRawTable };
    const tableWidgets = new WeakMap();
    return function build(state, tr, raw = new Set()) {
      const { doc, selection } = state;
      const ranges = selection.ranges;
      const { rendered, interactiveTables, opaque, quotes, fences } = readLayout(doc, tr);
      const interactive = new Map(), rawTables = new Set();
      const decorations = [], atoms = [];
      const theme = hooks.getThemeKey?.();
      const langKey = hooks.getLanguage?.() ?? locale();
      const active = ranges.map(r => [doc.lineAt(r.from).number, doc.lineAt(r.to).number]);
      const isActive = (first, last = first) => active.some(([a, b]) => a <= last && b >= first);

      function lineStyle(line, cls, attributes) {
        decorations.push(Decoration.line({ class: cls, attributes }).range(line.from));
      }
      function replace(from, to, widget, atomic = true) {
        const deco = widget ? Decoration.replace({ widget }) : hidden;
        const range = deco.range(from, to);
        decorations.push(range);
        if (atomic) atoms.push(range);
      }
      function inline(text, base) {
        for (const tok of scanInlineTokens(text)) {
          const from = base + tok.start, to = base + tok.end;
          if (tok.type === 'math' || tok.type === 'image') {
            if (tok.type === 'math') {
              if (intersects(ranges, from, to)) continue;
              replace(from, to, new MathWidget(tok.latex), false);
            } else {
              const src = hooks.resolveImage ? hooks.resolveImage(tok.rawSrc) : tok.rawSrc;
              replace(from, to, new ImageWidget(tok.alt, tok.rawSrc, src, hooks.onImageClick));
            }
            continue;
          }
          const left = base + (tok.textStart ?? tok.start + tok.delimLen);
          const right = base + (tok.textEnd ?? tok.end - tok.delimLen);
          if (!shouldRevealDelimitedToken(tok, ranges, base)) {
            replace(from, left);
            replace(right, to);
          }
          const attributes = tok.type === 'link' ? { 'data-href': tok.href, title: tok.href } : undefined;
          decorations.push(Decoration.mark({ class: INLINE_CLASSES[tok.type], attributes }).range(left, right));
        }
      }

      for (const b of interactiveTables) {
        if (raw.has(b.start)) {
          rawTables.add(b.start);
          continue;
        }
        interactive.set(b.start, b.end);
        const from = doc.line(b.start + 1).from, to = doc.line(b.end).to;
        let widget = tableWidgets.get(b);
        if (!widget || widget.langKey !== langKey) {
          widget = new InteractiveTableWidget(b, doc.sliceString(from, to), tableHooks, langKey);
          tableWidgets.set(b, widget);
        }
        decorations.push(Decoration.replace({ widget, block: true }).range(from, to));
      }

      for (const b of rendered) {
        if (!b.kind && isActive(b.start + 1, b.end)) continue;
        const from = doc.line(b.start + 1).from, to = doc.line(b.end).to;
        const source = b.kind ? doc.sliceString(from, to) : null;
        const widget = b.kind === 'math' ? new MathBlockWidget(source)
          : new RenderedBlockWidget(b.html, b.start, b.end, theme, hooks, source);
        const range = Decoration.replace({ widget, block: true }).range(from, to);
        decorations.push(range);
        if (b.kind) atoms.push(range);
      }

      for (let i = 0; i < doc.lines; i++) {
        const fence = fences.get(i);
        if (!fence && opaque.has(i)) continue;
        const line = doc.line(i + 1);
        const { from, to, text, number } = line;
        const current = isActive(number);
        if (fence) {
          if (i === fence.start) {
            lineStyle(line, 'cm-pv-codeblock-open');
            replace(from, to, new CodeBlockHeaderWidget(fence));
          } else if (fence.closed && i === fence.end - 1) {
            lineStyle(line, 'cm-pv-codeblock-close' + (current ? '' : ' cm-pv-codeblock-cap'));
            if (!current) replace(from, to);
          } else {
            lineStyle(line, 'cm-pv-codeblock-line');
          }
          continue;
        }

        const block = quotes.get(i);
        const classes = [];
        let attributes;
        const { quote, list, heading, offset } = parseLinePrefix(text);
        let content = offset;
        if (block) {
          classes.push('cm-pv-line-quote');
          if (i === block.start) classes.push('cm-pv-line-quote-first');
          if (i === block.end - 1) classes.push('cm-pv-line-quote-last');
          if (quote && !intersects(ranges, from, from + quote.length)) replace(from, from + quote.length);
          if (block.callout) {
            classes.push('cm-pv-callout', 'cm-pv-callout-' + block.callout);
            if (i === block.start) {
              content = quote.length + block.callout.length + 3;
              if (!intersects(ranges, from + quote.length, from + content)) {
                replace(from + quote.length, from + content, new CalloutTitleWidget(block.callout));
              }
            }
          }
        }

        const markerFrom = from + quote.length;
        const reveal = intersects(ranges, markerFrom, from + offset);
        if (heading) {
          classes.push('cm-pv-line-h' + heading);
          if (current) attributes = { 'data-heading-level': String(heading) };
          if (!reveal) replace(markerFrom, from + offset);
        } else if (list) {
          classes.push('cm-pv-line-list', 'cm-pv-line-list-lv' + Math.min(3, list.level));
          if (list.checked) classes.push('cm-pv-line-task-done');
          if (!reveal) {
            const toggle = list.kind === 'task' ? checked => hooks.onTaskToggle(number, checked) : null;
            replace(markerFrom, from + offset, new ListMarkerWidget(list.kind, list.text, list.checked, list.level, toggle, number));
          }
        } else if (HR.test(text.slice(quote.length))) {
          if (!current) replace(markerFrom, to, new HrWidget());
          content = text.length;
        }
        if (classes.length) lineStyle(line, classes.join(' '), attributes);
        if (content < text.length) inline(text.slice(content), from + content);
      }
      return {
        decorations: Decoration.set(decorations, true),
        atoms: Decoration.set(atoms, true),
        opaque, interactive, rawTables,
      };
    };
  }

  function createExtension({ renderer, hooks = {} } = {}) {
    const build = createBuilder(renderer, hooks);
    const field = State.StateField.define({
      create: build,
      update(value, tr) {
        return tr.docChanged || tr.selection || tr.effects.some(ef => ef.is(redecorateEffect) || ef.is(toggleRawTableEffect))
          ? build(tr.state, tr, mapRawTables(value.rawTables, tr)) : value;
      },
      provide: f => [
        EditorView.decorations.from(f, value => value.decorations),
        tableMode.from(f),
        EditorView.atomicRanges.of(view => view.state.field(f).atoms),
      ],
    });

    function backspace(view) {
      const { state } = view;
      const { main, ranges } = state.selection;
      if (state.readOnly || view.composing || !main.empty || ranges.length !== 1) return false;
      const line = state.doc.lineAt(main.head);
      if (state.field(field).opaque.has(line.number - 1)) return false;
      const edit = computePreviewBackspaceEdit(line.text, main.head - line.from);
      if (!edit) return false;
      view.dispatch({
        changes: { from: line.from + edit.from, to: line.from + edit.to },
        userEvent: 'delete.backward',
        scrollIntoView: true,
      });
      return true;
    }
    function enterTable(view, up) {
      const { state } = view;
      if (!state.selection.main.empty || view.composing) return false;
      const line = state.doc.lineAt(state.selection.main.head).number - 1;
      for (const [start, end] of state.field(field).interactive) {
        if (line !== (up ? end : start - 1)) continue;
        if (!focusTable(view, start, up)) {
          view.dispatch({ effects: EditorView.scrollIntoView(state.doc.line(start + 1).from) });
          requestAnimationFrame(() => focusTable(view, start, up));
        }
        return true;
      }
      return false;
    }
    const shortcuts = State.Prec.highest(View.keymap.of([
      { key: 'Backspace', run: backspace },
      { key: 'ArrowDown', run: view => enterTable(view, false) },
      { key: 'ArrowUp', run: view => enterTable(view, true) },
    ]));
    const linkHandler = EditorView.domEventHandlers({
      mousedown(event) {
        if (!(event.metaKey || event.ctrlKey)) return false;
        const link = event.target.closest('.cm-pv-link[data-href]');
        if (!link) return false;
        event.preventDefault();
        event.stopPropagation();
        if (safeHref(link.dataset.href)) hooks.onOpenLink?.(link.dataset.href);
        return true;
      },
    });
    // CM6 rewrites root classes on focus changes and setState.
    return [field, EditorView.editorAttributes.of({ class: 'cm-pv-on' }), shortcuts, linkHandler,
      previewPopoverExtension(View, hooks, redecorateEffect)];
  }

  return { createExtension, ...widgets, redecorateEffect, CLS_MARK,
    InteractiveTableWidget, toggleRawTableEffect, isTableInteractiveAt, isRawTableAt, toggleRawTable };
}
