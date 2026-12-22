import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export function testContracts({ test, root, i18nEnMac, i18nEnWin, editor6Mod, themePresetsMod }) {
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

    const { DICT } = i18nEnMac;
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
}
