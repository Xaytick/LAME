// Run after npm run assets with Chrome and Playwright available to Node.
// Uses a temporary loopback page containing the actual editor6 and shipped CM6.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';
import { testRichBrowser } from './editor-rich-browser.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const app = esbuild.buildSync({
  stdin: { contents: `import './src/app/preview.js';
    export { createEditor } from './src/app/editor6.js';
    export { applyLocale } from './src/app/i18n.js';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'iife', globalName: 'Editor',
}).outputFiles[0].contents;
const html = `<!doctype html><html data-mode="light" data-scheme="paper" data-theme-studio="paper">
<meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/katex/katex.min.css">
<style>#workspace{width:100vw;height:100vh}body{display:block}#editor-host{height:100vh}</style>
<body><div id="workspace" class="mode-preview"><div id="editor-pane"><div id="editor-host">
<textarea></textarea></div></div></div>
<script src="/unified-bundle.js"></script><script src="/cm6-bundle.js"></script>
<script src="/katex/katex.min.js"></script><script src="/editor6.js"></script>
<script>
const links = [], images = [];
const ed = Editor.createEditor({ textarea: document.querySelector('textarea'), prefs: { lineNumbers: true },
  onOpenLink: url => links.push(url), onImageClick: url => images.push(url) });
const cm = ed.cm, view = cm.cm6;
ed.setWysiwyg(true);
</script></body></html>`;
const assets = new Map([['/', html], ['/editor6.js', app]]);
for (const file of ['styles.css', 'cm6-bundle.js', 'unified-bundle.js', 'katex/katex.min.js']) {
  assets.set('/' + file, readFileSync('src/lib/' + file));
}
assets.set('/lib/mermaid-bundle.js', readFileSync('src/lib/mermaid-bundle.js'));
assets.set('/katex/katex.min.css', readFileSync('src/lib/katex/katex.min.css'));
for (const url of ['/photo.svg', '/new%20image.svg']) {
  assets.set(url, '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="96"><rect width="240" height="96" fill="teal"/></svg>');
}
const server = createServer((req, res) => {
  if (/^\/katex\/fonts\/KaTeX_[\w-]+\.woff2$/.test(req.url)) {
    res.writeHead(200, { 'Content-Type': 'font/woff2' }).end(readFileSync('src/lib' + req.url));
    return;
  }
  if (!assets.has(req.url)) return res.writeHead(404).end();
  res.setHeader('Content-Type', req.url === '/' ? 'text/html' : req.url.endsWith('.svg') ? 'image/svg+xml' : req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(assets.get(req.url));
});
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const p = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] });
  const errors = [];
  p.on('pageerror', error => { errors.push(error.message); console.error(error); });
  p.setDefaultTimeout(3000);
  await p.goto('http://127.0.0.1:' + server.address().port);
  const doc = ['Before', '', '| Name | Result |', '| :--- | ---: |', '| **Alpha** | $x$ |',
    '| Beta | [docs](https://example.com) |', '', 'After'].join('\n');
  const table = p.locator('.cm-pv-table-wrap');
  const cell = (r, c) => table.locator('.cm-pv-cell-editor[data-row="' + r + '"][data-col="' + c + '"]');
  const key = chord => p.keyboard.press(chord);
  const value = () => p.evaluate(() => cm.getValue());
  const button = action => table.locator('[data-action="' + action + '"]');
  const focus = async (r, c) => {
    assert.deepEqual(await p.evaluate(() => [document.activeElement.dataset.row, document.activeElement.dataset.col]), [String(r), String(c)]);
  };
  await p.evaluate(doc => ed.switchTab('a', doc, { line: 4, ch: 5 }), doc);
  assert.equal(await table.count(), 1);
  assert.equal(await p.locator('.cm-table-bar,.cm-md-table-line').count(), 0);
  assert.equal(await cell(1, 0).locator('strong').innerText(), 'Alpha');
  assert.equal(await cell(1, 1).locator('.katex').count(), 1);
  await cell(2, 1).locator('a').click({ modifiers: ['Control'] });
  assert.deepEqual(await p.evaluate(() => links), ['https://example.com']);
  await cell(1, 0).click();
  await focus(1, 0);
  assert.equal(await cell(1, 0).innerText(), '**Alpha**');
  await p.evaluate(() => { window.original = document.activeElement; window.wrapper = original.closest('.cm-pv-table-wrap'); });
  for (const [lang, label] of [['zh', '+ 行'], ['en', '+ Row'], ['zh', '+ 行']]) {
    await p.evaluate(language => Editor.applyLocale(language), lang);
    assert.equal(await button('addRow').textContent(), label);
    assert.ok(await p.evaluate(() => document.activeElement === original && wrapper.isConnected));
  }
  console.log('PASS live zh/en toolbar refresh retaining the focused table cell');
  await key('ControlOrMeta+a');
  await p.keyboard.type('Hello');
  await p.waitForFunction(() => cm.getValue().includes('Hello'));
  assert.ok(await p.evaluate(() => document.activeElement === original && wrapper.isConnected));
  await p.keyboard.type('!');
  await key('Tab');
  await focus(1, 1);
  assert.match(await value(), /Hello!/);
  console.log('PASS retained DOM, formatting, links, click, typing, debounce and Tab');

  await key('Shift+Tab');
  await focus(1, 0);
  const cdp = await p.context().newCDPSession(p);
  const before = await value();
  await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await p.waitForTimeout(180);
  assert.equal(await value(), before);
  assert.equal(await cell(1, 0).innerText(), 'zhong');
  await cdp.send('Input.insertText', { text: '中文' });
  await p.waitForFunction(() => cm.getValue().includes('中文'));
  await focus(1, 0);
  await key('Control+z');
  assert.equal(await value(), before);
  assert.equal(await cell(1, 0).innerText(), 'Hello!');
  await key('Control+Shift+z');
  assert.equal(await cell(1, 0).innerText(), '中文');
  await key('ControlOrMeta+a');
  await key('Control+b');
  await key('Tab');
  assert.equal(await cell(1, 0).locator('strong').innerText(), '中文');
  await key('Shift+Enter');
  await p.keyboard.type('second');
  await key('ArrowUp');
  await focus(1, 1);
  await key('ArrowUp');
  await focus(0, 1);
  assert.match(await value(), /<br>second/);
  await key('ArrowDown');
  await focus(1, 1);
  console.log('PASS CJK IME, undo, redo, inline wrap, Shift+Enter and multiline navigation');

  await button('alignCenter').click();
  assert.equal(await cell(1, 1).evaluate(el => el.parentNode.getAttribute('align')), 'center');
  assert.equal(await button('alignCenter').getAttribute('aria-pressed'), 'true');
  await button('addRow').click();
  await focus(2, 0);
  assert.equal(await table.locator('tbody tr').count(), 3);
  await button('delRow').click();
  assert.equal(await table.locator('tbody tr').count(), 2);
  await button('addCol').click();
  await focus(0, 1);
  assert.equal(await table.locator('th').count(), 3);
  assert.ok(await button('delRow').isDisabled());
  await button('delCol').click();
  assert.equal(await table.locator('th').count(), 2);
  await key('Control+z');
  assert.equal(await table.locator('th').count(), 3);
  await focus(0, 1);
  await key('Control+y');
  assert.equal(await table.locator('th').count(), 2);
  assert.ok(await p.evaluate(() => wrapper.isConnected));
  console.log('PASS alignment, add/delete rows and columns, structural undo and redo');

  await cell(2, 1).click();
  await key('Tab');
  await focus(3, 0);
  await p.keyboard.type('new row');
  await key('Enter');
  await focus(4, 0);
  await key('Enter');
  assert.equal(await table.locator('tbody tr').count(), 3);
  assert.equal(await p.evaluate(() => cm.getCursor().line), 7);
  await key('ArrowUp');
  await focus(3, 0);
  await key('Escape');
  assert.ok(await p.evaluate(() => view.hasFocus));
  await p.evaluate(() => cm.setCursor({ line: 1, ch: 0 }, { focus: true }));
  await key('ArrowDown');
  await focus(0, 0);
  await key('Shift+Tab');
  assert.equal(await p.evaluate(() => cm.getCursor().line), 1);
  console.log('PASS last-cell Tab, Enter append and exit, Escape, arrow entry and Shift+Tab');

  await cell(1, 0).click();
  await key('ControlOrMeta+a');
  await p.evaluate(() => navigator.clipboard.writeText('a | b\n<em>literal</em>'));
  await key('ControlOrMeta+v');
  await button('rawSource').click();
  assert.equal(await table.count(), 0);
  assert.equal(await p.locator('.cm-table-bar').count(), 1);
  assert.match(await value(), /a \\\| b<br><em>literal<\/em>/);
  await p.locator('.cm-table-btn').filter({ hasText: /表格视图|Table view/ }).click();
  assert.equal(await table.count(), 1);
  assert.equal(await cell(1, 0).locator('em').count(), 0);
  assert.equal(await p.locator('.cm-md-table-line').count(), 0);
  await p.evaluate(() => ed.setWysiwyg(false));
  assert.equal(await table.count(), 0);
  assert.ok(await p.locator('.cm-md-table-line').count() > 0);
  assert.equal(await p.locator('.cm-table-btn').filter({ hasText: /表格视图|Table view/ }).count(), 0);
  console.log('PASS plain paste, raw override, return to table and source mode');

  await p.evaluate(() => {
    ed.setWysiwyg(true);
    ed.switchTab('edge', '| Label |\n| --- |\n| Only |');
  });
  await cell(1, 0).click();
  assert.ok(await button('delCol').isDisabled());
  await button('delRow').click();
  await focus(1, 0);
  assert.equal(await cell(1, 0).textContent(), '');
  await p.keyboard.type('Cell');
  await key('ControlOrMeta+z');
  assert.equal(await cell(1, 0).textContent(), '');
  await key('ControlOrMeta+Shift+z');
  assert.equal(await cell(1, 0).textContent(), 'Cell');
  for (const [shortcut, tag] of [['i', 'em'], ['e', 'code']]) {
    await cell(1, 0).click();
    await key('ControlOrMeta+a');
    await p.keyboard.type('Label');
    await key('ControlOrMeta+a');
    await key('ControlOrMeta+' + shortcut);
    await cell(0, 0).click();
    assert.equal(await cell(1, 0).locator(tag).innerText(), 'Label');
  }
  await key('ArrowUp');
  assert.ok((await value()).startsWith('\n|'));
  await key('ArrowDown');
  await focus(0, 0);
  await key('Escape');
  assert.ok((await value()).endsWith('|\n'));
  assert.ok(await p.evaluate(() => view.hasFocus));
  await key('ArrowUp');
  await focus(1, 0);
  await p.keyboard.type('switch');
  await p.evaluate(() => ed.setWysiwyg(false));
  assert.match(await value(), /switch/);
  assert.deepEqual(errors, []);
  console.log('PASS one-column/row limits, pending undo, italic/code, document edges and mode flush');
  await testRichBrowser(p);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
