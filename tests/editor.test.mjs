import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import esbuild from 'esbuild';
import { testRenderer } from './editor-renderer.mjs';
import { testPreview } from './editor-preview.mjs';
import { testAppearance } from './editor-appearance.mjs';
import { testContracts } from './editor-contracts.mjs';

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
      if (id.startsWith('./locales/')) return loadCjsSync('src/app/' + id.slice(2));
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
      if (nextRel === 'src/app/paths.js' || nextRel.startsWith('src/app/editor/')) return loadEditorSub(nextRel);
    }
    throw new Error(`unexpected require in ${relFromRoot}: ${id}`);
  });
  editorSubCache.set(relFromRoot, mod);
  return mod;
}

const previewEditorMod = loadEditorSub('src/app/preview-editor.js');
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
  if (id === './paths.js') return loadCjsSync('src/app/paths.js');
  if (id === './ui.js') return { toast: () => {} };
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
  if (id === './editor/path-wrap-utils.js') return loadEditorSub('src/app/editor/path-wrap-utils.js');
  if (id === './ipc.js') return {};
  if (id === './ui.js') return { toast: () => {} };
  if (id === './i18n.js') return i18nZhMac;
  if (id === './preview.js') return previewMod;
  throw new Error('unexpected require in exporters: ' + id);
});

const themePresetsMod = loadCjsSync('src/app/theme-presets.js', (id) => {
  if (id === './theme-catalog.js') return loadCjsSync('src/app/theme-catalog.js');
  throw new Error('unexpected require in theme-presets: ' + id);
});

testRenderer({ test, UnifiedRenderer, loadBuiltUnifiedBundle });

/* =========================================================================
 * 3. Pure Logic: editor6, preview-editor, preview, exporters, quickopen, store, tree
 * ========================================================================= */
console.log('\n[pure-logic] Paths, wrap delimiters, regex replace, Table Assistant, preview/exporters, fuzzyMatch & store');

test('isSameOrChildPath enforces separator boundaries (prevents /ws/doc matching /ws/docs/a.md)', () => {
  const { isSameOrChildPath, normalizeFsPath } = editor6Mod;
  assert.equal(normalizeFsPath('/ws/docs///a.md/'), '/ws/docs/a.md');
  assert.equal(normalizeFsPath('C:\\Users\\Me\\Notes\\'), 'C:/Users/Me/Notes');
  assert.equal(normalizeFsPath('/'), '/');
  assert.equal(normalizeFsPath('/../../'), '/');
  assert.equal(normalizeFsPath('C:\\WS\\..\\..\\'), 'C:/');
  assert.equal(normalizeFsPath('a/../../b'), '../b');
  assert.equal(normalizeFsPath('\\\\host\\share\\..\\data'), '//host/share/data');
  assert.equal(isSameOrChildPath('/ws/../outside', '/ws'), false);
  assert.equal(isSameOrChildPath('C:\\WS\\..\\outside', 'c:/ws', true), false);
  assert.equal(isSameOrChildPath('/ws/./sub/../a.md', '/ws/.'), true);
  assert.equal(isSameOrChildPath('/ws/sub/../../a.md', '/ws'), false);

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

testContracts({ test, root, i18nEnMac, i18nEnWin, editor6Mod, themePresetsMod });

testPreview({ test, previewEditorMod, loadEditorSub, UnifiedRenderer });
testAppearance({ test, themePresetsMod, loadCjsSync, makeFakeStorage });
console.log(`\n${passed} passed, ${failed} failed`);
