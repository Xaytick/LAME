import assert from 'node:assert/strict';
import * as State from '@codemirror/state';
import * as View from '@codemirror/view';

export function testInteractiveTables({ test, loadEditorSub, pv, UnifiedRenderer }) {
  console.log('\n[interactive tables] GFM model, rendering, navigation and CM6 coordination');
  const {
    isStandardGfmTableLines, unescapeTableCell, escapeTableCell, parseGfmTableModel, serializeGfmTableModel,
    updateTableModelCell, insertTableModelRow, deleteTableModelRow, insertTableModelCol, deleteTableModelCol,
    setTableModelColAlign, computeInteractiveTableNav, renderTableCellHtml,
  } = loadEditorSub('src/app/editor/table-wysiwyg.js');
  const { createTableUI } = loadEditorSub('src/app/editor/table-ui.js');
  const lines = ['  | H | Name | A | B |', '  | :--- | --- | :---: | ---: |',
    '  | 一 | a\\|b | `x | y` | a<br />b |', '  | 二 | c | ^ | 10 |'];
  const model = parseGfmTableModel(lines);
  const roundtrip = m => parseGfmTableModel(serializeGfmTableModel(m).split('\n'));

  test('detects standard pipe tables and excludes invalid lines and merged md2 HTML', () => {
    assert.ok(isStandardGfmTableLines(lines));
    assert.ok(isStandardGfmTableLines(['a|b', ':-|-:']));
    for (const invalid of [[], ['a|b'], ['abc', '|---|'], ['a|b', '|no|'], [...lines, 'plain']]) {
      assert.equal(isStandardGfmTableLines(invalid), false);
      assert.throws(() => parseGfmTableModel(invalid), TypeError);
    }
    for (const attr of ['rowspan', 'COLSPAN']) {
      assert.equal(isStandardGfmTableLines(lines, '<td ' + attr + ' = "2">x</td>'), false);
    }
  });

  test('cell encoding respects escaped pipes, backslashes, code runs, CRLF and break variants', () => {
    assert.equal(unescapeTableCell('a\\|b<br>c<BR/>d<br />e'), 'a|b\nc\nd\ne');
    assert.equal(escapeTableCell('a|b\r\nc'), 'a\\|b<br>c');
    for (const text of ['plain', 'a | b\nc', 'x\\|y', '`x | y<br>`', '``a ` | b`` | `c\\|d`', '`unfinished |']) {
      assert.equal(unescapeTableCell(escapeTableCell(text)), text);
      const edited = updateTableModelCell(model, 1, 1, text);
      assert.deepEqual(roundtrip(edited), edited);
    }
    assert.equal(escapeTableCell('`a | b`'), '`a | b`');
    assert.equal(unescapeTableCell('`a\\|b<br/>`'), '`a\\|b<br/>`');
  });

  test('formatting preserves indentation, implicit/explicit left, CJK and ragged body cells', () => {
    assert.deepEqual(model, {
      indent: '  ', colCount: 4, alignments: ['left', 'left', 'center', 'right'],
      explicitLeft: [true, false, false, false], headers: ['H', 'Name', 'A', 'B'],
      rows: [['一', 'a|b', '`x | y`', 'a\nb'], ['二', 'c', '^', '10']],
    });
    assert.deepEqual(roundtrip(model), model);
    const ragged = parseGfmTableModel(['a | b', '---|---', '| x |', '|y|z|w|']);
    assert.deepEqual(ragged.rows[0], ['x', '', '']);
    assert.deepEqual(ragged.headers, ['a', 'b', '']);
    assert.deepEqual(roundtrip(ragged), ragged);
    assert.equal(serializeGfmTableModel(roundtrip(model)), serializeGfmTableModel(model));
  });

  test('immutable header/body editing, row focus, deletion and final-row clearing', () => {
    const header = updateTableModelCell(model, 0, 0, 'Title');
    const next = updateTableModelCell(header, 2, 3, '20');
    assert.equal(next.headers[0], 'Title');
    assert.equal(next.rows[1][3], '20');
    assert.equal(model.headers[0], 'H');
    assert.equal(model.rows[1][3], '10');
    assert.throws(() => updateTableModelCell(model, 9, 0, 'x'), RangeError);
    assert.throws(() => deleteTableModelRow(model, 0), RangeError);
    for (const row of [0, 1, 2]) {
      const added = insertTableModelRow(model, row);
      assert.deepEqual(added.focus, { row: row + 1, col: 0 });
      assert.deepEqual(added.model.rows[row], ['', '', '', '']);
      assert.deepEqual(deleteTableModelRow(added.model, row + 1), model);
    }
    const single = deleteTableModelRow(model, 1);
    assert.deepEqual(deleteTableModelRow(single, 1).rows, [['', '', '', '']]);
  });

  test('column mutation keeps alignments associated with cells and protects the last column', () => {
    const added = insertTableModelCol(model, 1, 'New');
    assert.deepEqual(added.focus, { row: 0, col: 2 });
    assert.deepEqual(added.model.headers, ['H', 'Name', 'New', 'A', 'B']);
    assert.deepEqual(added.model.rows[0], ['一', 'a|b', '', '`x | y`', 'a\nb']);
    assert.deepEqual(deleteTableModelCol(added.model, 2), model);
    const only = parseGfmTableModel(['| a |', '|---|']);
    assert.equal(deleteTableModelCol(only, 0), only);
    for (const align of ['right', 'center', 'left']) {
      const next = roundtrip(setTableModelColAlign(model, 1, align));
      assert.equal(next.alignments[1], align);
      assert.equal(next.explicitLeft[1], align === 'left');
      assert.equal(next.explicitLeft[0], true);
    }
    assert.throws(() => setTableModelColAlign(model, 0, 'invalid'), TypeError);
  });

  test('Tab wraps row boundaries, Enter appends or exits, vertical arrows preserve column', () => {
    const nav = (...args) => computeInteractiveTableNav(model, ...args);
    assert.deepEqual(nav(0, 0, 'Tab').focus, { row: 0, col: 1 });
    assert.deepEqual(nav(0, 3, 'Tab').focus, { row: 1, col: 0 });
    assert.deepEqual(nav(2, 0, 'Tab', true).focus, { row: 1, col: 3 });
    assert.deepEqual(nav(0, 2, 'Tab', true).focus, { row: 0, col: 1 });
    assert.equal(nav(0, 0, 'Tab', true).action, 'exitBefore');
    assert.deepEqual(nav(0, 2, 'Enter').focus, { row: 1, col: 2 });
    assert.equal(nav(1, 2, 'Enter', true).action, 'newline');
    assert.deepEqual(nav(1, 2, 'ArrowUp').focus, { row: 0, col: 2 });
    assert.deepEqual(nav(1, 1, 'ArrowDown').focus, { row: 2, col: 1 });
    assert.equal(nav(0, 2, 'ArrowUp').action, 'exitBefore');
    assert.equal(nav(2, 1, 'ArrowDown').action, 'exitAfter');
    for (const key of ['Tab', 'Enter']) {
      const appended = nav(2, 3, key);
      assert.equal(appended.action, 'appendRow');
      assert.deepEqual(appended.focus, { row: 3, col: 0 });
      const exit = computeInteractiveTableNav(appended.model, 3, 0, 'Enter');
      assert.equal(exit.action, 'exitAfter');
      assert.deepEqual(exit.model, model);
    }
  });

  test('renders inline formats, safe links, math and line breaks without exposing raw HTML', () => {
    assert.equal(renderTableCellHtml('***ab*** **b** *i* ~~d~~ `<x>`\n$x$'),
      '<strong><em>ab</em></strong> <strong>b</strong> <em>i</em> <del>d</del> <code>&lt;x&gt;</code><br>$x$');
    assert.equal(renderTableCellHtml('$x$', { renderMath: latex => '<math>' + latex + '</math>' }), '<math>x</math>');
    assert.equal(renderTableCellHtml('[**label**](a?x=1&b=2)'), '<a href="a?x=1&amp;b=2"><strong>label</strong></a>');
    for (const url of ['https://example.org', 'http://test', 'mailto:a@b', './doc.md', '/page', '#part', '../a']) {
      assert.equal(renderTableCellHtml('[l](' + url + ')'), '<a href="' + url + '">l</a>');
    }
    for (const url of ['javascript:alert(1)', 'VBScript:x', 'data:text/html,x', 'file:///path', '//host', 'java\tscript:x']) {
      assert.doesNotMatch(renderTableCellHtml('[click](<' + url + '>)'), /<a\b/);
    }
    assert.equal(renderTableCellHtml('<svg onload="x">&\''), '&lt;svg onload=&quot;x&quot;&gt;&amp;&#39;');
    assert.doesNotMatch(renderTableCellHtml('[<img>](<x" onclick="x>)'), /<img|href="x" onclick/);
  });

  const { tableVisualField } = createTableUI({
    StateField: State.StateField, ...View, previewEditor: pv, prefs: { language: 'en' },
  });
  const create = (doc, anchor = 0) => State.EditorState.create({
    doc, selection: { anchor }, extensions: [tableVisualField, pv.createExtension({ renderer: UnifiedRenderer })],
  });
  function widgets(state) {
    const result = [];
    for (const set of state.facet(View.EditorView.decorations)) {
      set.between(0, state.doc.length, (_a, _b, d) => { if (d.spec.widget) result.push(d.spec.widget); });
    }
    return result;
  }
  const table = '| A | B |\n| --- | --- |\n| a | b |';

  test('CM6 cursor inside a table never exposes pipes or the source toolbar', () => {
    let state = create(table + '\n\nend');
    for (const anchor of [0, 5, 14, table.length - 2, table.length + 2]) {
      state = state.update({ selection: { anchor } }).state;
      assert.ok(pv.isTableInteractiveAt(state, 0));
      assert.equal(state.field(tableVisualField).size, 0);
      assert.equal(widgets(state).length, 1);
      assert.ok(widgets(state)[0] instanceof pv.InteractiveTableWidget);
    }
    const headerCode = create(table.replace('A', '`x | y`'));
    assert.ok(pv.isTableInteractiveAt(headerCode, 0));
    assert.deepEqual(widgets(headerCode)[0].model.headers, ['`x | y`', 'B']);
  });

  test('raw overrides are local, survive line changes and restore both preview and source decorations', () => {
    let state = create('x\n\n' + table + '\n\n' + table, 5);
    const toggle = start => { state = state.update({ effects: pv.toggleRawTableEffect.of(start) }).state; };
    toggle(2);
    assert.equal(pv.isTableInteractiveAt(state, 2), false);
    assert.equal(pv.isTableInteractiveAt(state, 6), true);
    assert.ok(state.field(tableVisualField).size > 0);
    assert.ok(widgets(state).some(w => w.rawStart === 2));
    state = state.update({ changes: { from: state.doc.line(3).from, insert: 'line\n\n' } }).state;
    assert.equal(pv.isRawTableAt(state, 4), true);
    assert.equal(pv.isTableInteractiveAt(state, 8), true);
    state = state.update({ changes: { from: 0, to: 2 } }).state;
    assert.ok(pv.isRawTableAt(state, 3));
    toggle(3);
    assert.equal(state.field(tableVisualField).size, 0);
    assert.equal(widgets(state).filter(w => w instanceof pv.InteractiveTableWidget).length, 2);
    const source = State.EditorState.create({ doc: table, extensions: tableVisualField });
    assert.ok(source.field(tableVisualField).size > 0);
    assert.equal(widgets(source)[0].rawStart, null);
    state = create(table + '\n\n' + table);
    toggle(0);
    state = state.update({ changes: { from: 0, to: table.length + 2 } }).state;
    assert.ok(pv.isTableInteractiveAt(state, 0), 'deleting a raw table must not override its successor');
  });

  test('real md2 rowspan, blockquote and fenced table content remain outside interactive editing', () => {
    const merged = table + '\n| ^^ | c |\n\nend';
    const state = create(merged, merged.length);
    const block = widgets(state).find(w => w instanceof pv.RenderedBlockWidget);
    assert.match(block.html, /rowspan="2"/);
    assert.equal(pv.isTableInteractiveAt(state, 0), false);
    for (const doc of ['~~~\n' + table + '\n~~~', table.split('\n').map(s => '> ' + s).join('\n')]) {
      assert.ok(!widgets(create(doc)).some(w => w instanceof pv.InteractiveTableWidget));
    }
  });
}
