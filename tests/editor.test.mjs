// Plan B Editor Overhaul & Upgrades — Comprehensive Regression Test Suite
// Covers: XSS Security, Parser & Frontmatter, Pure Logic (editor6 / preview-editor / preview /
// exporters / quickopen / store / tree), Bundle Size Audit, i18n Parity & CSS Contracts.
// Run: node tests/editor.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(import.meta.url);

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failed++;
    console.error('  ✗ ' + name + '\n    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e));
    process.exitCode = 1;
  }
}

function loadCjsSync(relPath, mockRequire, extraGlobals = {}) {
  const src = fs.readFileSync(path.join(root, relPath), 'utf8');
  const built = esbuild.transformSync(src, { loader: 'js', format: 'cjs', platform: 'node' });
  const mod = { exports: {} };
  const keys = Object.keys(extraGlobals);
  const vals = keys.map((k) => extraGlobals[k]);
  new Function('module', 'exports', 'require', ...keys, built.code)(
    mod,
    mod.exports,
    mockRequire,
    ...vals,
  );
  return mod.exports;
}

function makeFakeStorage(maxBytes = Infinity) {
  const map = new Map();
  return {
    _map: map,
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      const str = String(v);
      if (str.length > maxBytes) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        err.code = 22;
        throw err;
      }
      map.set(k, str);
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function withFakeLocalStorage(fakeStorage, fn) {
  const prev = globalThis.localStorage;
  globalThis.localStorage = fakeStorage;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
}

function loadI18n(language, os = 'macos') {
  const fakeDoc = {
    documentElement: { dataset: { os } },
    readyState: 'complete',
    querySelectorAll: () => [],
    dispatchEvent: () => {},
  };
  return loadCjsSync(
    'src/app/i18n.js',
    (id) => {
      if (id === './store.js') return { prefs: { language }, savePrefs: () => {} };
      throw new Error('unexpected require in i18n: ' + id);
    },
    { document: fakeDoc, navigator: { platform: os === 'macos' ? 'MacIntel' : 'Win32', userAgent: '' } },
  );
}

// Load UnifiedRenderer directly from source AND from the built browser IIFE bundle
const UnifiedRenderer = req('../src/unified-renderer.js');

function loadBuiltUnifiedBundle() {
  const bundlePath = path.join(root, 'src/lib/unified-bundle.js');
  const code = fs.readFileSync(bundlePath, 'utf8');
  const fakeDoc = {
    createElement: () => ({
      _html: '',
      set innerHTML(v) { this._html = String(v); },
      get innerHTML() { return this._html; },
      get textContent() { return this._html; },
    }),
  };
  const sandbox = { console, URL, URLSearchParams, TextEncoder, TextDecoder, document: fakeDoc };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'unified-bundle.js' });
  return sandbox.UnifiedRenderer;
}

const i18nZhMac = loadI18n('zh', 'macos');
const i18nEnMac = loadI18n('en', 'macos');
const i18nEnWin = loadI18n('en', 'windows');

const previewEditorMod = loadCjsSync('src/app/preview-editor.js', (id) => {
  throw new Error('unexpected require in preview-editor: ' + id);
});

const editorSubCache = new Map();
function loadEditorSub(relFromRoot) {
  if (editorSubCache.has(relFromRoot)) return editorSubCache.get(relFromRoot);
  const dir = path.dirname(relFromRoot);
  const mod = loadCjsSync(relFromRoot, (id) => {
    if (id.startsWith('./') || id.startsWith('../')) {
      const nextRel = path.posix.normalize(path.posix.join(dir, id));
      if (nextRel === 'src/app/preview-editor.js') return previewEditorMod;
      if (nextRel === 'src/app/ipc.js') return {};
      if (nextRel === 'src/app/i18n.js') return i18nZhMac;
      if (nextRel.startsWith('src/app/editor/')) return loadEditorSub(nextRel);
    }
    throw new Error(`unexpected require in ${relFromRoot}: ${id}`);
  });
  editorSubCache.set(relFromRoot, mod);
  return mod;
}

const editor6Mod = loadCjsSync('src/app/editor6.js', (id) => {
  if (id === './preview-editor.js') return previewEditorMod;
  if (id === './ipc.js') return {};
  if (id === './i18n.js') return i18nZhMac;
  if (id.startsWith('./editor/')) return loadEditorSub(path.posix.join('src/app', id.slice(2)));
  throw new Error('unexpected require in editor6: ' + id);
});

const quickopenMod = loadCjsSync('src/app/quickopen.js', (id) => {
  if (id === './i18n.js') return i18nZhMac;
  if (id === './ipc.js') return {};
  if (id === './store.js') return { prefs: { showHiddenFiles: false } };
  throw new Error('unexpected require in quickopen: ' + id);
});

const previewMod = loadCjsSync('src/app/preview.js', (id) => {
  if (id === './ipc.js') return { convertFileSrc: (p) => `asset://localhost/${encodeURIComponent(p)}` };
  if (id === './i18n.js') return i18nZhMac;
  if (id === './ui.js') return { openLightbox: () => {} };
  if (id.startsWith('highlight.js/')) return req(id);
  throw new Error('unexpected require in preview: ' + id);
});

const exportersMod = loadCjsSync('src/app/exporters.js', (id) => {
  if (id === './ipc.js') return {};
  if (id === './ui.js') return { toast: () => {} };
  if (id === './i18n.js') return i18nZhMac;
  if (id === './preview.js') return previewMod;
  throw new Error('unexpected require in exporters: ' + id);
});

const themePresetsMod = loadCjsSync('src/app/theme-presets.js', (id) => {
  throw new Error('unexpected require in theme-presets: ' + id);
});

/* =========================================================================
 * 1. XSS Security (UnifiedRenderer source + built browser IIFE bundle)
 * ========================================================================= */
console.log('\n[security] UnifiedRenderer XSS sanitization (source & built bundle)');

test('blocks <script>, <style>, quoted ">" attribute bypass, java\\tscript:, data:text/html, svg onload, iframe', () => {
  const builtUR = loadBuiltUnifiedBundle();
  for (const [label, UR] of [['source', UnifiedRenderer], ['unified-bundle.js', builtUR]]) {
    const payloads = [
      ['script tag + body', '<script>window.__TAURI__.invoke("pwn")</script>\n\nHello'],
      ['style tag + body', '<style>body{background:url(javascript:alert(1))}</style>\n\nHello'],
      ['quoted > attr bypass', '<div title="a>b" onclick="alert(1)">click me</div>'],
      ['tab-split javascript:', '<a href="java\tscript:alert(1)">bad</a>'],
      ['entity-encoded javascript:', '<a href="java&#x09;script:alert(1)">bad2</a>'],
      ['markdown javascript link', '[evil](javascript:alert(1))'],
      ['data:text/html link', '<a href="data:text/html,<script>alert(1)</script>">html</a>'],
      ['data:image/svg+xml img', '<img src="data:image/svg+xml,<svg onload=alert(1)>">'],
      ['img onerror', '<img src="x" onerror="alert(1)">'],
      ['svg onload', '<svg onload="alert(1)"><circle r="10"/></svg>'],
      ['iframe', '<iframe src="https://evil.example/x"></iframe>'],
    ];

    for (const [name, md] of payloads) {
      const html = UR.renderMarkdown(md);
      assert.ok(!/<script\b/i.test(html), `[${label}] ${name}: <script> survived:\n${html}`);
      assert.ok(!/<style\b/i.test(html), `[${label}] ${name}: <style> survived:\n${html}`);
      assert.ok(!/<iframe\b/i.test(html), `[${label}] ${name}: <iframe> survived:\n${html}`);
      assert.ok(!/\bon(?:click|error|load|mouseover|focus)\s*=/i.test(html), `[${label}] ${name}: event handler survived:\n${html}`);
      assert.ok(!/javascript\s*:/i.test(html), `[${label}] ${name}: javascript: survived:\n${html}`);
      assert.ok(!/data\s*:\s*text\/html/i.test(html), `[${label}] ${name}: data:text/html survived:\n${html}`);
      assert.ok(!/data\s*:\s*image\/svg\+xml/i.test(html), `[${label}] ${name}: data:image/svg+xml survived:\n${html}`);
      assert.ok(!html.includes('__TAURI__'), `[${label}] ${name}: script body leaked:\n${html}`);
      assert.ok(!html.includes('alert(1)'), `[${label}] ${name}: alert(1) payload survived:\n${html}`);
    }
    // Safe text inside quoted ">" div still renders cleanly
    const divHtml = UR.renderMarkdown('<div title="a>b" onclick="alert(1)">safe text</div>');
    assert.ok(divHtml.includes('safe text'), `[${label}] safe text stripped unexpectedly`);
  }
});

test('blocks XSS embedded inside Frontmatter, Alerts, Footnotes, DefLists & Wikilink images', () => {
  const md = [
    '---',
    'title: <script>alert(1)</script>Safe Title',
    'author: <img src=x onerror=alert(1)>Bob',
    '---',
    '',
    '> [!NOTE]',
    '> Alert body <div title="a>b" onclick="alert(1)">ok</div> <script>alert(1)</script>',
    '',
    'Term <img src=x onerror=alert(1)>',
    ': Definition <a href="java\tscript:alert(1)">bad</a>',
    '',
    'See note[^1] and ![[pic.png" onerror="alert(1)]]',
    '',
    '[^1]: Footnote <script>alert(1)</script><a href="data:text/html,<svg onload=alert(1)>">x</a>',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(!/<script\b/i.test(html), 'script tag leaked in composite doc');
  // Check actual HTML tags (not HTML-escaped literal text like &lt;img onerror=...&gt;)
  const tags = html.match(/<[^>]+>/g) || [];
  for (const tag of tags) {
    assert.ok(!/\bon(?:click|error|load|mouseover|focus)\s*=/i.test(tag), `event handler attribute leaked in tag: ${tag}`);
    assert.ok(!/javascript\s*:/i.test(tag), `javascript: leaked in tag: ${tag}`);
    assert.ok(!/data\s*:\s*text\/html/i.test(tag), `data:text/html leaked in tag: ${tag}`);
  }
  // Frontmatter must escape raw HTML rather than rendering live tags
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;Safe Title'), 'frontmatter script was not escaped');
  assert.ok(html.includes('Alert body'), 'alert text missing');
  assert.ok(!/<img[^>]*onerror/i.test(html), 'wikilink/img onerror survived');
});

test('preserves safe Markdown, GFM tables, checkboxes, callouts, KaTeX spans & raster data:image/png', () => {
  const md = [
    '# Title',
    '',
    '- [x] Done task',
    '- [ ] Open task',
    '',
    '> [!TIP]',
    '> Helpful **tip** with `code`',
    '',
    '| Left | Center | Right |',
    '| :--- | :---: | ---: |',
    '| a | b | c |',
    '',
    'Inline $x^2 + y^2 = z^2$ and safe [link](https://example.com)',
    '',
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel">',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(html.includes('<h1'), 'heading preserved');
  assert.ok(/<input[^>]*type="checkbox"[^>]*checked/i.test(html), 'checked checkbox preserved');
  assert.ok(/<input[^>]*type="checkbox"/i.test(html), 'unchecked checkbox preserved');
  assert.ok(html.includes('markdown-alert') || html.includes('alert'), 'callout preserved');
  assert.ok(html.includes('<table') && html.includes('align="center"') && html.includes('align="right"'), 'table + alignment preserved');
  assert.ok(html.includes('$x^2 + y^2 = z^2$'), 'inline math preserved');
  assert.ok(html.includes('href="https://example.com"'), 'safe https link preserved');
  assert.ok(html.includes('data:image/png;base64,iVBORw0KGgo='), 'safe base64 png preserved');
  assert.ok(html.includes('data-source-line="1"'), 'data-source-line preserved');
});

/* =========================================================================
 * 2. Parser, Frontmatter, Alerts, Tables, Math, Footnotes, Slugs & Lists
 * ========================================================================= */
console.log('\n[render-export] Parser, Frontmatter, Alerts, Math, Footnotes, Slugs, Tables & Lists');

test('YAML frontmatter renders as collapsible .fm-frontmatter pill (NOT <h2>/<hr>) with accurate line numbers', () => {
  const md = [
    '---',
    'title: My Spec',
    'tags: [rust, markdown]',
    'date: 2026-12-15',
    '---',
    '',
    '# Real Heading',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(html.includes('<details class="fm-frontmatter"'), 'missing collapsible .fm-frontmatter details');
  assert.ok(html.includes('fm-frontmatter-table'), 'missing .fm-frontmatter-table');
  assert.ok(html.includes('My Spec') && html.includes('2026-12-15'), 'frontmatter values missing');
  assert.ok(!/<h2\b/i.test(html), 'frontmatter must NOT turn into setext <h2>');
  assert.ok(!/<hr\b/i.test(html), 'frontmatter must NOT turn into <hr>');
  // Heading is on line 7 — verify data-source-line="7" (zero line drift!)
  assert.ok(/<h1[^>]*data-source-line="7"/.test(html), `expected h1 at line 7, got:\n${html}`);

  // Also verify renderMarkdownBlocks groups frontmatter as 1 block spanning lines [0, 5)
  const blocks = UnifiedRenderer.renderMarkdownBlocks(md);
  assert.ok(blocks.length >= 2);
  assert.equal(blocks[0].start, 0);
  assert.equal(blocks[0].end, 5);
  assert.ok(blocks[0].html.includes('fm-frontmatter'));
});

test('Alert with closing ``` fence does NOT swallow rest of document; supports >[!TIP] and ignores fenced alerts', () => {
  const md = [
    '> [!NOTE]',
    '> Example:',
    '> ```js',
    '> const x = 1;',
    '> ```',
    '',
    '## After Alert Heading',
    '',
    'Normal paragraph after alert.',
    '',
    '>[!TIP]',
    '> Tight syntax without space works too.',
    '',
    '~~~~markdown',
    '> [!WARNING]',
    '> Inside tilde fence — must stay literal!',
    '~~~~',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(html.includes('<h2') && html.includes('After Alert Heading'), `alert swallowed heading:\n${html}`);
  assert.ok(html.includes('<p data-source-line="9">Normal paragraph after alert.</p>') || html.includes('Normal paragraph after alert.'), 'paragraph after alert missing');
  assert.ok(!/<\/div>\s*<\/p>/.test(html), 'misnested </div></p> detected in alert output');
  assert.ok(html.includes('Tight syntax without space works too.'), '>[!TIP] without space failed');
  // Tilde-fenced warning must NOT become an alert container
  assert.ok(!html.includes('markdown-alert-warning') && !html.includes('alert-warning'), 'tilde-fenced alert wrongly parsed');
});

test('DefList inside code fences is untouched; real DefList supports inline Markdown', () => {
  const md = [
    '```yaml',
    'service',
    ': not a deflist',
    '```',
    '',
    'Term **Bold**',
    ': Meaning with `code` and *italic*',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  const dlMatches = html.match(/<dl\b/g) || [];
  assert.equal(dlMatches.length, 1, `expected exactly 1 <dl>, got ${dlMatches.length}:\n${html}`);
  assert.ok(html.includes('<pre') && html.includes(': not a deflist'), 'YAML code block corrupted');
  assert.ok(html.includes('<dt') && html.includes('<strong>Bold</strong>'), 'inline markdown in <dt> missing');
  assert.ok(html.includes('<dd') && html.includes('<code>code</code>') && html.includes('<em>italic</em>'), 'inline markdown in <dd> missing');
});

test('~~~ fences guard math, wikilinks & abbreviations; blockquote > $$ and \\$ math work', () => {
  const md = [
    '~~~markdown',
    '$$a + b$$',
    '![[fake.png]]',
    '*[HTML]: HyperText Markup Language',
    '~~~',
    '',
    '> $$',
    '> \\alpha + \\beta = \\gamma',
    '> $$',
    '',
    'Escaped dollar math: $\\$5 + \\$3 = \\$8$ and bracket \\[ x_1 + x_2 = 0 \\]',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(!html.includes('MATHBLOCK_') && !html.includes('WIKIIMG_'), 'leaked placeholder inside ~~~ fence');
  assert.ok(html.includes('![[fake.png]]'), 'wikilink inside ~~~ fence was mangled');
  assert.ok(html.includes('*[HTML]: HyperText Markup Language'), 'abbr inside ~~~ fence was stripped');
  assert.ok(!html.includes('id="abbr-data"'), 'fenced abbr wrongly emitted #abbr-data');
  assert.ok(html.includes('\\alpha + \\beta = \\gamma') && !html.includes('&gt; \\alpha'), 'blockquote > $$ kept leading >');
  assert.ok(html.includes('$\\$5 + \\$3 = \\$8$'), 'escaped \\$ inside inline math broke');
  assert.ok(html.includes('x_1 + x_2 = 0'), 'bracket math \\[ x_1 + x_2 = 0 \\] dropped');
});

test('$a == b$ and $x^{[^1]}$ survive ==highlight== and footnote passes; unique fnref IDs & escaped displayId', () => {
  const md = [
    'Math equality $a == b$ and ==real highlight== and $x^{[^1]}$ plus refs[^1] and again[^1].',
    '',
    '[^1]: First footnote text.',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(html.includes('$a == b$'), `math equality corrupted by highlight:\n${html}`);
  assert.ok(html.includes('<mark>real highlight</mark>'), 'real ==highlight== failed');
  assert.ok(html.includes('$x^{[^1]}$'), `math superscript corrupted by footnote:\n${html}`);
  // Two refs to [^1] must have distinct fnref IDs
  const fnrefs = Array.from(html.matchAll(/id="(fnref-[^"]+)"/g), (m) => m[1]);
  assert.equal(fnrefs.length, 2, `expected 2 fnref IDs, got ${fnrefs.length}`);
  assert.notEqual(fnrefs[0], fnrefs[1], `duplicate fnref IDs emitted: ${fnrefs.join(', ')}`);
});

test('Heading slugs deduplicate cleanly across # Foo / # Foo / # Foo 2', () => {
  const md = '# Foo\n\n# Foo\n\n# Foo 2\n';
  const html = UnifiedRenderer.renderMarkdown(md);
  const ids = Array.from(html.matchAll(/<h1[^>]*\bid="([^"]+)"/g), (m) => m[1]);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, `duplicate heading IDs generated: ${ids.join(', ')}`);
  assert.equal(ids[0], 'foo');
  assert.equal(ids[1], 'foo-2');
});

test('GFM table preserves inline-code | and align on th/td; container tables skip .md2-error and preserve line numbers', () => {
  // Container-embedded GFM table (no blank line after <div> -> handled by convertContainerTables/gfmTableToHtml)
  const containerMd = [
    '<div>',
    '| Expr | Center | Right |',
    '| :--- | :---: | ---: |',
    '| `a | b` | mid | 42 |',
    '</div>',
    '',
    '# Line Seven Heading',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(containerMd);
  assert.ok(html.includes('<code>a | b</code>'), `inline-code pipe split cell in container table:\n${html}`);
  assert.ok(/<th[^>]*align="center"/.test(html) && /<td[^>]*align="center"/.test(html), 'center align missing on th/td');
  assert.ok(/<th[^>]*align="right"/.test(html) && /<td[^>]*align="right"/.test(html), 'right align missing on th/td');
  assert.ok(/<h1[^>]*data-source-line="7"/.test(html), `line number drifted after container table:\n${html}`);

  // Standard top-level GFM table with escaped pipe in inline code
  const gfmMd = '| Expr | Center | Right |\n| :--- | :---: | ---: |\n| `a \\| b` | mid | 42 |';
  const gfmHtml = UnifiedRenderer.renderMarkdown(gfmMd);
  assert.ok(gfmHtml.includes('>a | b</code>'), `GFM table escaped pipe broken:\n${gfmHtml}`);
  assert.ok(/<th[^>]*align="center"/.test(gfmHtml) && /<td[^>]*align="right"/.test(gfmHtml));

  // Real invalid md2 merge table emits .md2-error <pre>, NOT converted into <table>, and preserves line numbers!
  const brokenMd2 = [
    '| A | B |',
    '| --- | --- |',
    '| ^^ | x |',
    '',
    '# After Error',
  ].join('\n');
  const md2Html = UnifiedRenderer.renderMarkdown(brokenMd2);
  assert.ok(md2Html.includes('<div class="md2-error">'), `expected .md2-error block:\n${md2Html}`);
  assert.ok(!/<div class="md2-error">[\s\S]*<table\b/.test(md2Html), 'convertContainerTables corrupted .md2-error <pre>');
  assert.ok(/<h1[^>]*data-source-line="5"/.test(md2Html), `line number drifted after .md2-error:\n${md2Html}`);
});

test('raw HTML <code>a &lt; b</code> is not double-escaped and footnotes with & in ID resolve cleanly', () => {
  const codeHtml = UnifiedRenderer.renderMarkdown('Raw <code>a &lt; b</code> stays single-escaped.');
  assert.ok(!codeHtml.includes('&amp;lt;') && !codeHtml.includes('&#x26;lt;'), `double-escaped entity in <code>:\n${codeHtml}`);
  assert.ok(/<code>a (?:&lt;|&#x3C;) b<\/code>/i.test(codeHtml), `expected single-escaped <code>a < b</code>:\n${codeHtml}`);

  const fnHtml = UnifiedRenderer.renderMarkdown('Ref[^a&b] here.\n\n[^a&b]: Ampersand footnote.');
  assert.ok(fnHtml.includes('Ampersand footnote.'), `footnote with & ID failed to resolve:\n${fnHtml}`);
  assert.ok(fnHtml.includes('class="footnote-ref"'), 'missing footnote-ref link');
});

test('normalizeListIndentation resets stack so nested ordered lists do NOT corrupt later 4-space code blocks', () => {
  const md = [
    '1. Outer item',
    '   1. Nested item',
    '',
    '## Section After List',
    '',
    '    const preserved = 42;',
    '    return preserved;',
  ].join('\n');

  const html = UnifiedRenderer.renderMarkdown(md);
  assert.ok(
    /<pre[^>]*><code[^>]*>[\s\S]*const preserved = 42;/.test(html),
    `4-space indented code block after nested ordered list degraded to <p>:\n${html}`,
  );
});

/* =========================================================================
 * 3. Pure Logic: editor6, preview-editor, preview, exporters, quickopen, store, tree
 * ========================================================================= */
console.log('\n[pure-logic] Paths, wrap delimiters, regex replace, Table Assistant, preview/exporters, fuzzyMatch & store');

test('isSameOrChildPath enforces separator boundaries (prevents /ws/doc matching /ws/docs/a.md)', () => {
  const { isSameOrChildPath, normalizeFsPath } = editor6Mod;
  assert.equal(normalizeFsPath('/ws/docs///a.md/'), '/ws/docs/a.md');
  assert.equal(normalizeFsPath('C:\\Users\\Me\\Notes\\'), 'C:/Users/Me/Notes');
  assert.equal(normalizeFsPath('/'), '/');

  assert.equal(isSameOrChildPath('/ws/doc', '/ws/doc'), true);
  assert.equal(isSameOrChildPath('/ws/doc/a.md', '/ws/doc'), true);
  assert.equal(isSameOrChildPath('/ws/doc/sub/b.md', '/ws/doc/'), true);
  assert.equal(isSameOrChildPath('/ws/docs/a.md', '/ws/doc'), false);
  assert.equal(isSameOrChildPath('/ws/doc2', '/ws/doc'), false);
  assert.equal(isSameOrChildPath('/a.md', '/'), true);
  assert.equal(isSameOrChildPath('', '/'), false);
  assert.equal(isSameOrChildPath('C:\\WS\\Doc\\a.md', 'c:/ws/doc', true), true);
  assert.equal(isSameOrChildPath('C:\\WS\\Docs\\a.md', 'c:/ws/doc', true), false);
  assert.equal(isSameOrChildPath('/WS/Doc/a.md', '/ws/doc', false), false);
});

test('computeWrapDelimiterEdit wraps all supported delimiters and preserves inner selection', () => {
  const { WRAP_DELIMITER_PAIRS, computeWrapDelimiterEdit } = editor6Mod;
  const expected = { '*': '*', '_': '_', '`': '`', '~': '~', '[': ']', '(': ')', '$': '$' };
  assert.deepEqual(WRAP_DELIMITER_PAIRS, expected);

  const doc = 'Hello world!';
  for (const [open, close] of Object.entries(expected)) {
    const edit = computeWrapDelimiterEdit(doc, 6, 11, open);
    assert.ok(edit, `expected edit for ${open}`);
    assert.equal(edit.insert, `${open}world${close}`);
    assert.equal(edit.anchor, 7);
    assert.equal(edit.head, 12);
  }
  assert.equal(computeWrapDelimiterEdit(doc, 6, 6, '*'), null);
  assert.equal(computeWrapDelimiterEdit(doc, 6, 11, 'a'), null);
  assert.equal(computeWrapDelimiterEdit(doc, -1, 5, '*'), null);
});

test('expandRegexReplacement expands $$, $&, $`, $\', $1..$n, and $<name>', () => {
  const { expandRegexReplacement } = editor6Mod;
  const text = 'foo 123-bar baz';
  const m = /(?<num>\d+)-(?<word>[a-z]+)/.exec(text);
  assert.equal(expandRegexReplacement('$2:$1', m, text), 'bar:123');
  assert.equal(expandRegexReplacement('[$&] = $<word>/$<num>', m, text), '[123-bar] = bar/123');
  assert.equal(expandRegexReplacement('$$100', m, text), '$100');
  assert.equal(expandRegexReplacement('($`|$' + "' )", m, text), '(foo | baz )');
});

test('Markdown Table Assistant parses inline-code pipes, formats CJK/alignment, navigates Tab/Shift-Tab & Enter', () => {
  const {
    displayWidth,
    parseTableRow,
    isTableSeparatorLine,
    findTableBounds,
    formatMarkdownTable,
    computeTableCellNav,
    computeTableEnter,
  } = editor6Mod;

  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('中文'), 4);
  assert.equal(displayWidth('A中B'), 4);

  const parsed = parseTableRow('| `a | b` | x \\| y | ok |');
  assert.equal(parsed.cells.length, 3);
  assert.equal(parsed.cells[0].trimmed, '`a | b`');
  assert.equal(parsed.cells[1].trimmed, 'x \\| y');

  assert.equal(isTableSeparatorLine('| --- | :---: | ---: |'), true);
  assert.equal(isTableSeparatorLine('| text | other |'), false);

  const docLines = [
    '# Heading',
    '',
    '| 名称 | Score | Note |',
    '| :--- | :---: | ---: |',
    '| Alpha | 10 | `a | b` |',
    '| 中文 | 200 | hi |',
    '',
    '```markdown',
    '| Fake | Table |',
    '| --- | --- |',
    '```',
  ];

  const bounds = findTableBounds(docLines, 4);
  assert.ok(bounds);
  assert.equal(bounds.start, 2);
  assert.equal(bounds.end, 5);
  assert.equal(bounds.colCount, 3);
  assert.equal(findTableBounds(docLines, 8), null);

  const formatted = formatMarkdownTable(docLines.slice(2, 6)).split('\n');
  assert.equal(formatted.length, 4);
  assert.ok(formatted[1].includes(':---') && formatted[1].includes(':---:') && formatted[1].includes('---:'));
  const widths = formatted.map((l) => displayWidth(l));
  assert.equal(new Set(widths).size, 1, `expected uniform table widths, got ${widths.join(',')}`);

  const nav1 = computeTableCellNav(docLines, 2, 3, 1);
  assert.equal(nav1.action, 'select');
  assert.equal(docLines[2].slice(nav1.fromCh, nav1.toCh), 'Score');

  const nav2 = computeTableCellNav(docLines, 2, docLines[2].indexOf('Note'), 1);
  assert.equal(nav2.line, 4);
  assert.equal(docLines[4].slice(nav2.fromCh, nav2.toCh), 'Alpha');

  const navEnd = computeTableCellNav(docLines, 5, docLines[5].indexOf('hi'), 1);
  assert.equal(navEnd.action, 'appendRow');
  assert.equal(parseTableRow(navEnd.rowText).cells.length, 3);

  const navBack = computeTableCellNav(docLines, 4, docLines[4].indexOf('Alpha'), -1);
  assert.equal(navBack.line, 2);
  assert.equal(docLines[2].slice(navBack.fromCh, navBack.toCh), 'Note');

  assert.equal(computeTableEnter(docLines, 4).action, 'insertRow');
  assert.equal(computeTableEnter([...docLines.slice(2, 6), '|   |   |   |'], 4).action, 'exitTable');
});

test('preview-editor scanInlineTokens enforces link/code precedence, blocks $5-$10 & intraword underscores', () => {
  const { scanInlineTokens, stripMathDelimiters } = previewEditorMod;

  assert.equal(stripMathDelimiters('$$ x^2 $$'), 'x^2');
  assert.equal(stripMathDelimiters('\\(a+b\\)'), 'a+b');
  assert.equal(stripMathDelimiters('\\[a+b\\]'), 'a+b');

  assert.equal(scanInlineTokens('Costs $5 to $10 today').filter((t) => t.type === 'math').length, 0);
  assert.equal(scanInlineTokens('Use foo_bar_baz and a_1+b_2 here').filter((t) => t.type === 'em' || t.type === 'strong').length, 0);

  const urlTokens = scanInlineTokens('See [docs](https://example.com/a_b_c/$price/foo_(bar)) now');
  assert.equal(urlTokens.find((t) => t.type === 'link')?.href, 'https://example.com/a_b_c/$price/foo_(bar)');
  assert.equal(urlTokens.filter((t) => t.type === 'em' || t.type === 'math').length, 0);

  const imgTokens = scanInlineTokens('![my pic](<assets/my photo.png>)');
  assert.equal(imgTokens.length, 1);
  assert.equal(imgTokens[0].rawSrc, 'assets/my photo.png');

  const rich = scanInlineTokens('***both*** and $E = mc^2$ and ~~old~~');
  assert.ok(rich.some((t) => t.type === 'strong-em'));
  assert.ok(rich.some((t) => t.type === 'math' && t.latex === 'E = mc^2'));
  assert.ok(rich.some((t) => t.type === 'del'));
});

test('preview.js resolvePath decodes %20, strips ?query/#hash, handles file:// & untitled; curated hljs loaded', () => {
  const { resolvePath, hljs } = previewMod;

  assert.equal(resolvePath('/ws/docs', 'my%20pic.png?v=2#top'), '/ws/docs/my pic.png');
  assert.equal(resolvePath('/ws/docs', '../img/a%20b.webp'), '/ws/img/a b.webp');
  assert.equal(resolvePath('/ws/docs', 'file:///Users/a/my%20pic.png?x=1'), '/Users/a/my pic.png');
  // Untitled doc (empty baseDir) must NOT resolve relative path to `/`
  assert.equal(resolvePath('', 'assets/pic.png'), 'assets/pic.png');
  assert.equal(resolvePath('C:\\Users\\me\\docs', '../img/a.png'), 'C:\\Users\\me\\img\\a.png');

  // Curated hljs registers common langs + aliases, NOT all 193
  assert.ok(hljs.getLanguage('javascript'));
  assert.ok(hljs.getLanguage('rust'));
  assert.ok(hljs.getLanguage('python'));
  assert.ok(hljs.getLanguage('toml'));
  assert.ok(hljs.getLanguage('tsx'));
  const langCount = hljs.listLanguages().length;
  assert.ok(langCount >= 30 && langCount <= 50, `expected curated ~35 hljs langs, got ${langCount}`);
});

test('exporters.js guessMime strips ?query/#hash and resolveCssColorToRgba converts color(srgb ...)', () => {
  const { guessMime, resolveCssColorToRgba } = exportersMod;
  assert.equal(guessMime('https://cdn.example.com/photo.webp?w=800#frag'), 'image/webp');
  assert.equal(guessMime('/tmp/pic.jpeg?t=1'), 'image/jpeg');
  assert.equal(guessMime('/tmp/diagram.svg#view'), 'image/svg+xml');
  assert.equal(resolveCssColorToRgba('color(srgb 1 0.5 0)'), 'rgb(255, 128, 0)');
  assert.equal(resolveCssColorToRgba('color(srgb 0 0 1 / 0.5)'), 'rgba(0, 0, 255, 0.5000)');
  assert.equal(resolveCssColorToRgba('rgb(10, 20, 30)'), 'rgb(10, 20, 30)');
});

test('fuzzyMatch prefers contiguous word-boundary matches (readme in report_readme.md)', () => {
  const { fuzzyMatch } = quickopenMod;

  const res = fuzzyMatch('report_readme.md', 'readme');
  assert.ok(res);
  assert.deepEqual(res.indices, [7, 8, 9, 10, 11, 12]);

  const contiguous = fuzzyMatch('src/notes/readme.md', 'readme');
  const scattered = fuzzyMatch('src/r_e_a_d_m_e.md', 'readme');
  assert.ok(contiguous && scattered && contiguous.score > scattered.score);

  assert.equal(fuzzyMatch('abc', 'xyz'), null);
  assert.deepEqual(fuzzyMatch('anything', ''), { score: 1, indices: [] });
});

test('store manages recentWorkspaces (dedup, cap 8), flushSession, quota eviction & empty dirty doc', () => {
  const storage = makeFakeStorage();
  withFakeLocalStorage(storage, () => {
    const store = loadCjsSync('src/app/store.js', (id) => {
      throw new Error('unexpected require in store: ' + id);
    });

    assert.equal(store.DEFAULT_PREFS.typewriterMode, false);
    assert.equal(store.DEFAULT_PREFS.showHiddenFiles, false);

    for (let i = 1; i <= 10; i++) store.pushRecentWorkspace(`/ws/proj-${i}`);
    store.pushRecentWorkspace('/ws/proj-5/');
    const list = store.getRecentWorkspaces();
    assert.equal(list.length, 8);
    assert.equal(list[0], '/ws/proj-5/');
    assert.equal(list.filter((p) => p.replace(/\/+$/, '') === '/ws/proj-5').length, 1);

    store.removeRecentWorkspace('/ws/proj-5');
    assert.equal(store.getRecentWorkspaces().length, 7);

    // flushSession writes synchronously & preserves entry.doc === "" for cleared dirty file!
    const ok = store.flushSession({
      activeIndex: 0,
      tabs: [
        { path: '/ws/cleared.md', name: 'cleared.md', dirty: true, doc: '' },
        { path: '/ws/other.md', name: 'other.md', dirty: false },
      ],
    });
    assert.equal(ok, true);
    const persisted = JSON.parse(storage.getItem('lame.session.v1'));
    assert.equal(persisted.tabs[0].doc, '');
    assert.equal(persisted.tabs[0].dirty, true);
  });

  // QuotaExceededError eviction drops largest inactive doc buffer first, preserving active tab!
  const tightStorage = makeFakeStorage(600);
  withFakeLocalStorage(tightStorage, () => {
    const tightStore = loadCjsSync('src/app/store.js', (id) => {
      throw new Error('unexpected require in store: ' + id);
    });
    const bigInactive = 'X'.repeat(800);
    const smallActive = 'keep active draft';
    const wrote = tightStore.writeSessionData({
      activeIndex: 1,
      workspace: '/ws/demo',
      tabs: [
        { path: '/ws/big.md', name: 'big.md', dirty: true, doc: bigInactive },
        { path: '/ws/active.md', name: 'active.md', dirty: true, doc: smallActive },
      ],
      expanded: [],
      recent: [],
      recentWorkspaces: ['/ws/demo'],
      closedTabs: [],
    });
    assert.equal(wrote, true);
    const savedAfterEvict = JSON.parse(tightStorage.getItem('lame.session.v1'));
    assert.equal(savedAfterEvict.tabs[0].doc, undefined, 'largest inactive buffer should be evicted');
    assert.equal(savedAfterEvict.tabs[1].doc, smallActive, 'active tab buffer should be preserved');
    assert.equal(savedAfterEvict.workspace, '/ws/demo');
  });
});

test('tree.js pathExists handles Rust file_meta returning null (missing path) without blocking create/rename', () => {
  const treeSrc = fs.readFileSync(path.join(root, 'src/app/tree.js'), 'utf8');
  const fnMatch = treeSrc.match(/async function pathExists\(target\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'pathExists function not found in tree.js');
  assert.ok(fnMatch[0].includes('Boolean(meta)'), 'pathExists must check truthiness of fileMeta result');
  assert.ok(fnMatch[0].includes('isDirectory'), 'pathExists must also check isDirectory for folders');
});

/* =========================================================================
 * 4. Bundle Size Audit (Lean release build — no 27.4 MB inline sourcemap!)
 * ========================================================================= */
console.log('\n[build] Bundle size audit & no inline sourcemap in release bundles');

test('src/lib/*.js bundles are lean (< 3 MB cold-start total), minified, and free of inline sourcemaps', () => {
  const coldFiles = ['unified-bundle.js', 'cm6-bundle.js', 'app-bundle.js'];
  const lazyFiles = ['mermaid-bundle.js', 'html2canvas-bundle.js'];
  let coldTotal = 0;

  for (const name of coldFiles) {
    const p = path.join(root, 'src/lib', name);
    assert.ok(fs.existsSync(p), `missing bundle: src/lib/${name}`);
    const st = fs.statSync(p);
    coldTotal += st.size;
    // Check tail for inline sourcemap
    const fd = fs.openSync(p, 'r');
    const tailLen = Math.min(4096, st.size);
    const buf = Buffer.alloc(tailLen);
    fs.readSync(fd, buf, 0, tailLen, st.size - tailLen);
    fs.closeSync(fd);
    assert.ok(!buf.toString('utf8').includes('sourceMappingURL=data:'), `inline sourcemap leaked into ${name}`);
  }
  for (const name of lazyFiles) {
    const p = path.join(root, 'src/lib', name);
    assert.ok(fs.existsSync(p), `missing lazy bundle: src/lib/${name}`);
    assert.ok(fs.statSync(p).size > 10_000, `lazy bundle looks empty: ${name}`);
  }
  // Baseline cold-start was ~41.93 MB (app-bundle 39.7 MB + cm6 1.24 MB + unified 1.01 MB)
  assert.ok(coldTotal < 3 * 1024 * 1024, `cold-start JS too large: ${(coldTotal / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`    [bundle] cold-start JS = ${(coldTotal / (1024 * 1024)).toFixed(2)} MB (baseline 41.93 MB, -${((1 - coldTotal / 41_929_000) * 100).toFixed(1)}%)`);
});

/* =========================================================================
 * 5. i18n Parity, Platform Shortcut Adaptation & styles.css Contracts
 * ========================================================================= */
console.log('\n[contracts] i18n parity, platform shortcuts & styles.css contract checks');

test('i18n adapts shortcuts on Win/Linux and has 100% zh/en key & placeholder parity for all tr() & Plan B keys', () => {
  assert.equal(i18nEnMac.adaptShortcut('Save (⌘S)'), 'Save (⌘S)');
  assert.equal(i18nEnWin.adaptShortcut('Save (⌘S)'), 'Save (Ctrl+S)');
  assert.equal(i18nEnWin.adaptShortcut('Zen (⇧⌘↵)'), 'Zen (F11)');
  assert.equal(i18nEnWin.adaptShortcut('Palette (⇧⌘P)'), 'Palette (Ctrl+Shift+P)');
  assert.equal(i18nEnWin.adaptShortcut('Delete (⌘⌫)'), 'Delete (Delete)');
  assert.equal(i18nEnWin.adaptShortcut('Split (⌥⌘2)'), 'Split (Ctrl+Alt+2)');
  assert.ok(!/[⌘⇧⌥↵⌫]/.test(i18nEnWin.t('tb.new')), 'Win/Linux translation must not leak macOS glyphs');

  const i18nSrc = fs.readFileSync(path.join(root, 'src/app/i18n.js'), 'utf8');
  const dictMatch = i18nSrc.match(/const DICT = (\{[\s\S]*?\n\});/);
  assert.ok(dictMatch, 'could not locate DICT in src/app/i18n.js');
  const DICT = new Function('return ' + dictMatch[1])();
  const zhKeys = Object.keys(DICT.zh).sort();
  const enKeys = Object.keys(DICT.en).sort();
  assert.deepEqual(zhKeys.filter((k) => !(k in DICT.en)), [], 'keys in zh missing in en');
  assert.deepEqual(enKeys.filter((k) => !(k in DICT.zh)), [], 'keys in en missing in zh');

  const placeholders = (s) => Array.from(String(s).matchAll(/\{(\w+)\}/g), (m) => m[1]).sort();
  for (const k of zhKeys) {
    assert.deepEqual(
      placeholders(DICT.zh[k]),
      placeholders(DICT.en[k]),
      `placeholder mismatch on "${k}": zh="${DICT.zh[k]}" vs en="${DICT.en[k]}"`,
    );
  }

  // Every direct tr('...') across ALL src/app/**/*.js and every data-i18n="..." in src/index.html must exist
  const requiredKeys = new Set();
  const appDir = path.join(root, 'src/app');
  const collectJsFiles = (dir, prefix = '') => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...collectJsFiles(full, rel));
      else if (ent.name.endsWith('.js')) out.push({ rel, full });
    }
    return out;
  };
  const allAppJs = collectJsFiles(appDir);
  for (const { full } of allAppJs) {
    const text = fs.readFileSync(full, 'utf8');
    for (const m of text.matchAll(/\btr\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      requiredKeys.add(m[1]);
    }
  }
  // Every trOr('...') in Plan B touched files (including split editor/ & main/ submodules) must also exist in both zh & en
  const planBFiles = [
    'editor6.js', 'preview-editor.js', 'selection-toolbar.js', 'main.js',
    'preview.js', 'exporters.js', 'tabs.js', 'tree.js', 'quickopen.js',
    'search.js', 'history-panel.js', 'diff-view.js', 'ui.js', 'ipc.js',
  ];
  for (const { rel, full } of allAppJs) {
    if (!planBFiles.includes(rel) && !rel.startsWith('editor/') && !rel.startsWith('main/')) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const m of text.matchAll(/\btrOr\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      requiredKeys.add(m[1]);
    }
  }
  const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
  for (const m of html.matchAll(/data-i18n="([a-zA-Z0-9_.-]+)"/g)) {
    requiredKeys.add(m[1]);
  }
  for (const mustHave of [
    'cmd.commandsShort', 'cmd.lineShort', 'cmd.modeHeadings', 'sel.selection', 'status.cursorTitle',
    'close.unsavedTitle', 'close.unsavedSingle', 'close.unsavedMulti', 'close.saveAll', 'close.discard',
    'cmd.insertTable', 'cmd.formatTable', 'cmd.typewriterMode', 'cmd.switchWorkspace',
    'set.typewriterMode', 'set.showHiddenFiles', 'ipc.errBinary', 'ipc.errTooLarge', 'ipc.errExists',
    'preview.frontmatter', 'preview.copySvg', 'preview.copySource', 'preview.zoomDiagram',
    'preview.mermaidError', 'export.exporting', 'export.htmlDone', 'export.pngDone',
    'export.pdfPrintPrompt', 'export.pdfPrintReady', 'export.pngScaled',
    'export.richCopied', 'export.plainCopied', 'export.filterHtml', 'export.filterPng',
  ]) {
    requiredKeys.add(mustHave);
  }

  const missing = Array.from(requiredKeys).filter((k) => !(k in DICT.zh) || !(k in DICT.en));
  assert.deepEqual(missing, [], `required i18n keys missing from zh/en DICT: ${missing.join(', ')}`);
});

test('modular src/styles/*.css and bundled src/lib/styles.css include all Plan B selectors with balanced braces', () => {
  const stylesDir = path.join(root, 'src/styles');
  const styleFiles = fs.readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css') && f !== 'index.css')
    .sort();
  assert.ok(styleFiles.length >= 6, 'expected modular CSS files under src/styles/');
  let css = '';
  for (const fname of styleFiles) {
    const part = fs.readFileSync(path.join(stylesDir, fname), 'utf8');
    const partOpens = (part.match(/\{/g) || []).length;
    const partCloses = (part.match(/\}/g) || []).length;
    assert.equal(partOpens, partCloses, `unbalanced CSS braces in src/styles/${fname}: {=${partOpens} vs }=${partCloses}`);
    css += '\n' + part;
  }
  const bundledCssPath = path.join(root, 'src/lib/styles.css');
  assert.ok(fs.existsSync(bundledCssPath), 'src/lib/styles.css must be built by build.mjs');
  const bundledCss = fs.readFileSync(bundledCssPath, 'utf8');
  assert.ok(!/@import\b/.test(bundledCss), 'bundled src/lib/styles.css must have zero unresolved @import rules');
  const required = [
    ".markdown-body th[align='left']",
    ".markdown-body th[align='center']",
    ".markdown-body th[align='right']",
    '.markdown-body .md2-error',
    '.find-count.is-error',
    '.markdown-body .fm-frontmatter',
    '.markdown-body .fm-frontmatter-summary',
    '.markdown-body table.fm-frontmatter-table',
    '.markdown-body .mermaid-toolbar',
    '.markdown-body .mermaid-action-btn',
    '.markdown-body .mermaid-container.mermaid-zoomable',
    '#fm-print-sheet',
    '@media print',
    'html.print-light-paper',
    '.cm-foldGutter',
    '.cm-matchingBracket',
    '.cm-selectionMatch',
    '.cm-dropCursor',
    '.choice-actions',
    '.btn.danger',
    '.recent-ws-chip',
    '#workspace-name.is-clickable',
    '.tree-drop-target',
    '.zen-exit-btn',
  ];
  for (const sel of required) {
    assert.ok(css.includes(sel), `missing CSS selector/rule in src/styles/*.css: ${sel}`);
  }
  const opens = (css.match(/\{/g) || []).length;
  const closes = (css.match(/\}/g) || []).length;
  assert.equal(opens, closes, `unbalanced CSS braces: {=${opens} vs }=${closes}`);
  assert.ok(
    !/\.mermaid-container\s+svg\s*\{[^}]*width:\s*100%\s*!important/s.test(css),
    'mermaid-container svg must not force width: 100% !important',
  );
  assert.ok(css.includes('.cm-md-table-line'), 'missing .cm-md-table-line table editor styling');
  assert.ok(css.includes('.cm-table-bar'), 'missing .cm-table-bar inline toolbar styling');
  assert.ok(css.includes('.cs-theme-preview'), 'missing .cs-theme-preview styling');
});

test('Tauri capabilities allow window destroy/close so Windows & macOS apps can exit cleanly', () => {
  const cap = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/capabilities/default.json'), 'utf8'));
  assert.ok(Array.isArray(cap.permissions), 'capabilities.permissions must be an array');
  assert.ok(cap.permissions.includes('core:window:allow-close'), 'missing core:window:allow-close');
  assert.ok(cap.permissions.includes('core:window:allow-destroy'), 'missing core:window:allow-destroy');
});

test('table editing helpers: findPipeOffsets, findAllTableBlocks, addTableColumn, deleteTableRow', () => {
  const { findPipeOffsets, findAllTableBlocks, addTableColumn, deleteTableRow } = editor6Mod;
  const line = '| `a|b` | x\\|y | ok |';
  const pipes = findPipeOffsets(line);
  assert.deepEqual(
    pipes.map((i) => line[i]),
    ['|', '|', '|', '|'],
  );
  assert.equal(pipes.length, 4, 'must ignore | inside inline code and escaped \\|');

  const docLines = [
    '```md',
    '| fake | code |',
    '| --- | --- |',
    '| 1 | 2 |',
    '```',
    '',
    '| 名称 | 值 |',
    '| --- | ---: |',
    '| A | 10 |',
    '| B | 20 |',
  ];
  const blocks = findAllTableBlocks(docLines);
  assert.deepEqual(blocks, [{ start: 6, end: 9 }], 'must skip tables inside fenced code blocks');

  const added = addTableColumn(['| A | B |', '| --- | ---: |', '| 1 | 2 |'], 0, '中列');
  assert.equal(added.colIndex, 1);
  assert.ok(added.text.includes('中列'));
  assert.equal(added.text.split('\n').length, 3);

  const deleted = deleteTableRow(['| A | B |', '| --- | --- |', '| 1 | 2 |', '| 3 | 4 |'], 2);
  assert.equal(deleted.text.split('\n').length, 3);
  assert.ok(deleted.text.includes('| 3'));
  const cleared = deleteTableRow(['| A | B |', '| --- | --- |', '| 3 | 4 |'], 2);
  assert.equal(cleared.text.split('\n').length, 3, 'deleting last body row should clear rather than break table');
  assert.ok(!cleared.text.includes('3'));
});

test('AI theme prompt tone detection & parser strictly honor explicit light/dark background intent', () => {
  const { detectPromptTone, parseAiThemeResponse, tokensFromColors, luminance, contrastRatio } = themePresetsMod;
  assert.equal(detectPromptTone('浅色背景，深蓝色点缀，学院风'), 'light');
  assert.equal(detectPromptTone('背景为浅米白色，墨绿标题'), 'light');
  assert.equal(detectPromptTone('warm ivory light background with deep navy accent'), 'light');
  assert.equal(detectPromptTone('深色背景，亮青色文字，赛博朋克'), 'dark');
  assert.equal(detectPromptTone('dark charcoal background with pastel pink'), 'dark');

  // Even when a model ignores "浅色背景" and returns dark bg/accent, parser must enforce light bg + readable ink
  const badDarkReply = JSON.stringify({
    tone: 'dark',
    bg: '#121826',
    fg: '#E6EDF3',
    accent: '#1E3A5F',
    palette: ['#2B6CB0', '#2F855A', '#B7791F'],
  });
  const parsedLight = parseAiThemeResponse(badDarkReply, '浅色背景，深蓝点缀');
  assert.equal(parsedLight.tone, 'light');
  assert.ok(luminance(parsedLight.roles.bg) >= 195, `expected light bg, got ${parsedLight.roles.bg}`);
  assert.ok(contrastRatio(parsedLight.roles.bg, parsedLight.roles.fg) >= 5.5, 'ink contrast must be >= 5.5');

  const tokens = tokensFromColors(parsedLight.colors, parsedLight.tone, parsedLight.roles);
  assert.ok(luminance(tokens['--ed-bg']) >= 195, `tokensFromColors must keep light bg, got ${tokens['--ed-bg']}`);

  // Explicit warm ivory light background from JSON is preserved verbatim
  const goodLightReply = '```json\n{"tone":"light","bg":"#FAF5E8","fg":"#231F1A","accent":"#2E6F5E","palette":["#9C4221","#3B5998","#7C4D8B"]}\n```';
  const parsedIvory = parseAiThemeResponse(goodLightReply, '米白纸张浅色背景，抹茶绿主色');
  assert.equal(parsedIvory.tone, 'light');
  assert.equal(parsedIvory.roles.bg, '#FAF5E8');
  const ivoryTokens = tokensFromColors(parsedIvory.colors, parsedIvory.tone, parsedIvory.roles);
  assert.equal(ivoryTokens['--ed-bg'], '#FAF5E8');

  // Legacy hex-only fallback still respects explicit light prompt even with dark accent on line 1
  const legacyHex = '#1E3A5F\n#2F855A\n#B7791F\n#805AD5\n#C53030';
  const parsedLegacy = parseAiThemeResponse(legacyHex, '浅色背景，深蓝主色');
  assert.equal(parsedLegacy.tone, 'light');
  assert.ok(luminance(parsedLegacy.roles.bg) >= 195);
});

console.log(`\n${passed} passed, ${failed} failed`);
