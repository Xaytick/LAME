import assert from 'node:assert/strict';
import * as State from '@codemirror/state';

export function testRichPreview({ test, pv, UnifiedRenderer, inspect, previewState, helpers }) {
  const {
    scanInlineTokens, findLinkTokenAt, formatMarkdownLink, computeLinkEdit, computeUnlinkEdit,
    computeImageEdit, formatInlineMath, formatBlockMath, safeHref,
  } = helpers;
  const apply = (line, edit) => line.slice(0, edit.from) + edit.insert + line.slice(edit.to);

  test('link anchors include both label edges and exclude syntax, image alt, URL and code', () => {
    const line = '🙂 [笔记](https://e.test/a_(b)) ![a](photo) `[b](c)`';
    const start = line.indexOf('笔');
    for (let i = 0; i <= line.length; i++) {
      const token = findLinkTokenAt(line, i);
      assert.equal(token?.href ?? null, i >= start && i <= start + 2 ? 'https://e.test/a_(b)' : null);
    }
    for (const unsafe of ['', 'javascript:alert(1)', '//host', 'data:text/plain,X', 'f\nt:', 'file:///a']) {
      assert.equal(safeHref(unsafe), false);
    }
    for (const safe of ['https://example.com', 'mailto:a@b.c', '#frag', './read me.md']) assert.ok(safeHref(safe));
  });

  test('link edits preserve labels, titles and adjacent text through destination round trips', () => {
    const line = '前 [**Doc**](<old url> "title") 后';
    const link = findLinkTokenAt(line, 5);
    assert.equal(apply(line, computeUnlinkEdit(line, link)), '前 **Doc** 后');
    for (const [href, formatted] of [['', ''], ['a(b)c', 'a(b)c'], ['a b', '<a b>'], ['a(', '<a(>'], [')(', '<)(>']]) {
      assert.equal(formatMarkdownLink('Doc', href), '[Doc](' + formatted + ')');
      const updated = apply(line, computeLinkEdit(line, link, href));
      assert.equal(updated, '前 [**Doc**](' + formatted + ' "title") 后');
      assert.equal(findLinkTokenAt(updated, 5).href, href);
    }
    assert.throws(() => formatMarkdownLink('x', 'a\nb'), TypeError);
  });

  test('image edits escape brackets and backslashes and retain title and paths', () => {
    const line = '① ![old](a.png "title") ②';
    const [image] = scanInlineTokens(line);
    const alt = '新]图\\片', src = 'note images/(cover.png';
    const updated = apply(line, computeImageEdit(line, image, alt, src));
    assert.equal(updated, '① ![新\\]图\\\\片](<note images/(cover.png> "title") ②');
    const [result] = scanInlineTokens(updated);
    assert.equal(result.alt, alt);
    assert.equal(result.rawSrc, src);
    assert.equal(apply(updated, computeImageEdit(updated, result, alt, src)), updated);
  });

  test('math formatters normalize display, inline and escaped delimiters without corrupting LaTeX', () => {
    for (const source of [' $$\nx^2\n$$ ', ' $x^2$ ', '\\(x^2\\)', '\\[x^2\\]', 'x^2']) {
      assert.equal(formatInlineMath(source), '$x^2$');
      assert.equal(formatBlockMath(source), '$$\nx^2\n$$');
    }
    assert.equal(formatInlineMath('a\n + b'), '$a + b$');
    assert.equal(formatBlockMath('a\r\n+ b'), '$$\na\n+ b\n$$');
    assert.equal(formatBlockMath('x + \\$'), '$$\nx + \\$\n$$');
    assert.equal(formatInlineMath('69228'), '$69228$');
  });

  test('display math and Mermaid retain interactive block widgets on selection and caret movement', () => {
    for (const [source, Widget] of [['$$\nx^2\n$$', pv.MathBlockWidget],
      ['$$x^2$$', pv.MathBlockWidget], ['  $$\n  x\n  $$', pv.MathBlockWidget],
      ['\\[a+b\\]', pv.MathBlockWidget], ['```mermaid\ngraph TD\n```', pv.RenderedBlockWidget]]) {
      const doc = source + '\n\nend';
      const state = previewState(doc, doc.length);
      const [initial] = inspect(state).widgets;
      assert.ok(initial instanceof Widget, source);
      for (const selection of [{ anchor: 0 }, { anchor: 4 }, { anchor: 1, head: source.length }]) {
        const { widgets, atoms } = inspect(state.update({ selection }).state);
        assert.deepEqual(atoms, [source]);
        assert.ok(widgets[0] instanceof Widget && widgets[0].eq(initial));
      }
    }
    assert.equal(inspect(previewState('69228\nx\n69228', 0)).widgets.length, 0);
    const doc = '![alt](pic.png)';
    assert.ok(inspect(previewState(doc, 4)).widgets[0] instanceof pv.ImageWidget);
  });

  test('table decorations invalidate their language key even when Markdown is unchanged', () => {
    let lang = 'zh';
    const state = State.EditorState.create({
      doc: '| a | b |\n| --- | --- |\n| 1 | 2 |',
      extensions: pv.createExtension({ renderer: UnifiedRenderer, hooks: { getLanguage: () => lang } }),
    });
    const [zh] = inspect(state).widgets;
    assert.equal(zh.langKey, 'zh');
    lang = 'en';
    const enState = state.update({ effects: pv.redecorateEffect.of(null) }).state;
    const [en] = inspect(enState).widgets;
    assert.equal(en.langKey, 'en');
    assert.equal(en.eq(zh), false);
    assert.equal(en.eq(inspect(enState.update({ selection: { anchor: 3 } }).state).widgets[0]), true);
  });
}
