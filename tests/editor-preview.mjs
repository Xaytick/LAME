import assert from 'node:assert/strict';
import * as State from '@codemirror/state';
import * as View from '@codemirror/view';
import { testRichPreview } from './editor-rich.mjs';
import { testInteractiveTables } from './editor-tables.mjs';

export function testPreview({ test, previewEditorMod, loadEditorSub, UnifiedRenderer }) {
  console.log('\n[preview] Editable Markdown, CM6 decorations, cursor boundaries and edits');
  const pv = previewEditorMod.createPreviewEditor({ State, View });
  const { scanFencedCodeBlocks, scanBlockquoteBlocks, shouldRevealDelimitedToken, computePreviewBackspaceEdit } = previewEditorMod;
  function previewState(doc, anchor, head = anchor) {
    return State.EditorState.create({
      doc, selection: { anchor, head }, extensions: pv.createExtension({ renderer: UnifiedRenderer }),
    });
  }
  function inspect(state) {
    const source = (a, b) => state.sliceDoc(a, b);
    const atoms = [], widgets = [], classes = [], hidden = [], levels = [];
    for (const provider of state.facet(View.EditorView.atomicRanges)) {
      provider({ state }).between(0, state.doc.length, (a, b) => { atoms.push(source(a, b)); });
    }
    for (const set of state.facet(View.EditorView.decorations)) {
      set.between(0, state.doc.length, (a, b, deco) => {
        if (deco.spec.class) classes.push(...deco.spec.class.split(' '));
        if (deco.spec.attributes?.['data-heading-level']) levels.push(deco.spec.attributes['data-heading-level']);
        if (deco.spec.widget) widgets.push(deco.spec.widget);
        else if (deco.point && b > a) hidden.push(source(a, b));
      });
    }
    for (const part of hidden) assert.ok(atoms.includes(part), 'non-atomic hidden syntax ' + part);
    assert.ok(!classes.includes(pv.CLS_MARK));
    return { atoms, widgets, classes, hidden, levels };
  }

  test('scanners distinguish fence lengths, info strings, unclosed blocks and callout boundaries', () => {
    const blocks = scanFencedCodeBlocks(['````js meta', '```', '~~~', '`````', '~~~ go', 'x']);
    assert.deepEqual(blocks.map(b => [b.start, b.end, b.closed, b.language]), [[0, 4, true, 'js'], [4, 6, false, 'go']]);
    assert.deepEqual(scanBlockquoteBlocks(['> [!TIP]', '> yes', '', '> plain']), [
      { start: 0, end: 2, callout: 'tip' }, { start: 3, end: 4, callout: null },
    ]);
  });

  test('active headings preserve inline rendering, hide prefixes, and expose only selected syntax', () => {
    for (let n = 1; n <= 6; n++) {
      const prefix = '#'.repeat(n) + ' ';
      const s = previewState(prefix + '**title**', prefix.length + 3);
      const d = inspect(s);
      assert.deepEqual(d.levels, [String(n)]);
      assert.ok(d.classes.includes('cm-pv-line-h' + n) && d.classes.includes('cm-pv-strong'));
      assert.deepEqual(d.atoms, [prefix, '**', '**']);
      assert.deepEqual(inspect(s.update({ selection: { anchor: 0, head: 1 } }).state).hidden, ['**', '**']);
    }
  });

  test('partial selections reveal one delimiter pair, never sibling tokens or whole-token selections', () => {
    const tok = previewEditorMod.scanInlineTokens('**abc**')[0];
    for (const [from, to, reveal] of [[1, 1, false], [2, 5, false], [0, 7, false], [1, 4, true], [3, 7, true]]) {
      assert.equal(shouldRevealDelimitedToken(tok, [{ from, to }]), reveal);
    }
    assert.deepEqual(inspect(previewState('**abc** *def*', 1, 4)).hidden, ['*', '*']);
    assert.deepEqual(inspect(previewState('[abc](url) ~~def~~', 4, 7)).hidden, ['~~', '~~']);
  });

  test('active inline styles and links retain exact atomic boundaries during typing', () => {
    for (const [open, close, cls] of [['**','**','strong'], ['*','*','em'], ['***','***','em'],
      ['`','`','code'], ['~~','~~','del'], ['[','](https://site/a_b)','link']]) {
      const pos = open.length + 1;
      const state = previewState(open + 'ab' + close, pos);
      for (const s of [state, state.update({ changes: { from: pos, insert: 'X' }, selection: { anchor: pos + 1 } }).state]) {
        const d = inspect(s);
        assert.deepEqual(d.hidden, [open, close]);
        assert.deepEqual(d.atoms, d.hidden);
        assert.ok(d.classes.includes('cm-pv-' + cls));
      }
    }
  });

  test('active lists, tasks and quoted callouts keep their markers and per-line styling', () => {
    for (const marker of ['- ', '1. ', '  - [x] ', '2) [ ] ']) {
      const d = inspect(previewState(marker + 'item', marker.length + 1));
      assert.ok(d.widgets[0] instanceof pv.ListMarkerWidget);
      assert.ok(d.classes.includes('cm-pv-line-list-lv' + (marker.startsWith('  ') ? 1 : 0)));
      assert.equal(d.classes.includes('cm-pv-line-task-done'), marker.includes('[x]'));
      assert.deepEqual(d.atoms, [marker]);
      assert.equal(inspect(previewState(marker + 'item', 1)).widgets.length, 0);
    }
    for (const type of ['note', 'info', 'tip', 'important', 'warning', 'caution']) {
      const doc = '> [!' + type.toUpperCase() + ']\n> - [x] **done**';
      const d = inspect(previewState(doc, doc.indexOf('done') + 1));
      assert.ok(d.widgets[0] instanceof pv.CalloutTitleWidget && d.widgets[1] instanceof pv.ListMarkerWidget);
      assert.deepEqual(d.hidden, ['> ', '> ', '**', '**']);
      for (const cls of ['line-quote-first', 'line-quote-last', 'callout-' + type, 'strong', 'line-task-done']) {
        assert.ok(d.classes.includes('cm-pv-' + cls));
      }
    }
    assert.deepEqual(inspect(previewState('> *yes*', 4)).hidden, ['> ', '*', '*']);
  });

  test('code cards exclude Markdown inside and reveal only the active closing cap', () => {
    for (const fence of ['```', '~~~']) {
      const doc = fence + 'js\n# **no**\n> - [x] hi\n' + fence;
      const state = previewState(doc, doc.indexOf('no'));
      const d = inspect(state);
      assert.ok(d.widgets[0] instanceof pv.CodeBlockHeaderWidget);
      assert.deepEqual(d.atoms, [fence + 'js', fence]);
      assert.equal(d.classes.filter(c => c === 'cm-pv-codeblock-line').length, 2);
      assert.deepEqual(inspect(state.update({ selection: { anchor: doc.length } }).state).atoms, [fence + 'js']);
    }
  });

  test('only intersected math expands, images remain rendered, HR returns when the cursor leaves', () => {
    const doc = '$x$ and $y$ ![pic](a.png)\n---';
    const d = inspect(previewState(doc, 1));
    assert.equal(d.widgets[0].latex, 'y');
    assert.ok(d.widgets[1] instanceof pv.ImageWidget && d.widgets[2] instanceof pv.HrWidget);
    assert.equal(inspect(previewState(doc, doc.indexOf('pic'))).widgets.filter(w => w instanceof pv.MathWidget).length, 2);
    assert.equal(inspect(previewState(doc, doc.length)).widgets.some(w => w instanceof pv.HrWidget), false);
  });

  test('renderer owns HTML, frontmatter and nested complex quotes', () => {
    for (const block of ['<section>Hi</section>',
      '---\na: b\n---', '> ```\n> **no**\n> ```', '> |a|b|\n> |-|-|\n> |1|2|']) {
      const doc = block + '\n\nend';
      assert.ok(inspect(previewState(doc, doc.length)).widgets[0] instanceof pv.RenderedBlockWidget, block);
      assert.deepEqual(inspect(previewState(doc, 1)).atoms, []);
    }
  });

  test('smart Backspace removes one prefix, indentation level or final grapheme in a single edit', () => {
    for (const [text, cursor, result] of [['## hi', 3, 'hi'], ['1. hi', 3, 'hi'], ['- [x] hi', 6, 'hi'],
      ['  - item', 4, '- item'], ['> > text', 4, '> text'], ['> - item', 4, '> item'], ['> hi', 2, 'hi'],
      ...['*', '**', '***', '~~', '`', '``', '__'].map(m => ['a ' + m + 'x' + m, 3 + m.length, 'a ']),
      ['**🙂**', 4, '']]) {
      const { from, to } = computePreviewBackspaceEdit(text, cursor);
      assert.equal(text.slice(0, from) + text.slice(to), result);
    }
    assert.equal(computePreviewBackspaceEdit('**xy**', 4), null);
    assert.equal(computePreviewBackspaceEdit('prose', 5), null);
  });

  test('CM6 reconfiguration removes preview attributes, Backspace and atomic ranges together', () => {
    const mode = new State.Compartment();
    const preview = State.EditorState.create({
      doc: '**ok**', extensions: mode.of(pv.createExtension({ renderer: UnifiedRenderer })),
    });
    assert.ok(preview.facet(View.EditorView.editorAttributes).some(a => a.class === 'cm-pv-on'));
    assert.equal(preview.facet(View.keymap).flat()[0].key, 'Backspace');
    const source = preview.update({ effects: mode.reconfigure([]) }).state;
    assert.equal(source.facet(View.EditorView.editorAttributes).length, 0);
    assert.equal(source.facet(View.keymap).length, 0);
    assert.deepEqual(inspect(source).atoms, []);
  });

  test('inserting a fence invalidates cached prose and shields Markdown through EOF', () => {
    const prose = previewState('intro\n**body**', 8);
    assert.deepEqual(inspect(prose).atoms, ['**', '**']);
    const code = prose.update({ changes: { from: 0, to: 5, insert: '~~~js' } }).state;
    assert.deepEqual(inspect(code).atoms, ['~~~js']);
    assert.ok(inspect(code).classes.includes('cm-pv-codeblock-line'));
  });

  testRichPreview({ test, pv, UnifiedRenderer, inspect, previewState, helpers: previewEditorMod });
  testInteractiveTables({ test, loadEditorSub, pv, UnifiedRenderer });
}
