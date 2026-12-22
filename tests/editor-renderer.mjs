import assert from 'node:assert/strict';

export function testRenderer({ test, UnifiedRenderer, loadBuiltUnifiedBundle }) {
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
}
