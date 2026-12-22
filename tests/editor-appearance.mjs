import assert from 'node:assert/strict';

export function testAppearance({ test, themePresetsMod, loadCjsSync, makeFakeStorage }) {
  const {
    resolveParams, defaultParams, isThemeParamsCustomized, getPresetDisplay, getCanvasDisplay,
    PRESETS, CANVASES, tokensFromColors, schemeTone, themeVars,
  } = themePresetsMod;
  const loadSchemes = (localStorage = makeFakeStorage()) =>
    loadCjsSync('src/app/color-schemes.js', undefined, { localStorage });
  const base = { canvas: 'dot', canvasStrength: 0.25, typography: { lineHeight: 1.8, maxWidth: 940, activeLine: false } };
  console.log('\n[appearance] Theme metadata, palettes and per-theme overrides');

  test('all presets and canvases provide zh/en names and descriptions without replacing original fields', () => {
    for (const [items, display, expected] of [
      [PRESETS, getPresetDisplay, ['Paper', 'Ink', 'Sepia', 'Forest', 'Dusk', 'Graphite']],
      [CANVASES, getCanvasDisplay, ['Solid', 'Dots', 'Grid', 'Ruled', 'Grain']],
    ]) {
      assert.deepEqual(items.map(item => display(item, 'en').name), expected);
      for (const item of items) {
        assert.deepEqual(display(item.id, 'zh'), { name: item.name, desc: item.desc });
        assert.match(display(item, 'en').desc, /^[A-Za-z ]+$/);
      }
    }
  });

  test('nested overrides restore the scheme base without mutating it or the defaults', () => {
    const theme = { params: { a: { canvasStrength: 0, typography: { maxWidth: 0 } }, b: { canvas: 'grid' } } };
    const params = resolveParams(theme, 'a', base);
    assert.equal(params.canvas, 'dot');
    assert.equal(params.canvasStrength, 0);
    assert.deepEqual(params.typography, { ...defaultParams().typography, lineHeight: 1.8, activeLine: false, maxWidth: 0 });
    assert.ok(isThemeParamsCustomized(params, base));
    assert.ok(!isThemeParamsCustomized({ typography: { maxWidth: 940 } }, base));
    assert.ok(isThemeParamsCustomized({ typography: { activeLine: true } }, base));
    assert.ok(!isThemeParamsCustomized(defaultParams()));
    delete theme.params.a;
    params.typography.lineHeight = 2;
    const reset = resolveParams(theme, 'a', base);
    assert.equal(reset.typography.lineHeight, 1.8);
    assert.ok(!isThemeParamsCustomized(reset, base));
    assert.equal(resolveParams(theme, 'b').canvas, 'grid');
    assert.equal(resolveParams(theme, 'c').typography.lineHeight, 1.72);
  });

  test('JSON import normalizes RGB, short hex and roles, whitelists parameters and activates bundled variables', () => {
    const api = loadSchemes();
    const raw = {
      name: 'Sky', colors: ['rgb(20, 30, 40)', { hex: '#abc' }], roles: { bg: '#fff', fg: '#222', accent: '#246' },
      params: { ...base, garbage: true, typography: { ...base.typography, stray: 20 } },
    };
    const result = api.importScheme(JSON.stringify(raw));
    assert.ok(result.ok, result.error);
    const saved = api.getScheme(result.scheme.id);
    assert.deepEqual(saved.colors.map(c => c.hex), ['#141E28', '#AABBCC']);
    assert.deepEqual(saved.params, base);
    assert.equal(schemeTone(saved), 'light');
    const params = resolveParams({ params: {} }, saved.id, saved.params);
    const vars = themeVars(tokensFromColors(saved.colors, schemeTone(saved), saved.roles), 'light', params);
    assert.equal(vars['--ed-accent'], '#224466');
    assert.equal(vars['--ed-line-height'], '1.8');
    assert.equal(vars['--ed-max-width'], '940px');
    assert.equal(vars['--ed-active-line'], 'transparent');
    assert.match(vars['--ed-canvas-image'], /radial-gradient/);
  });

  test('import rejects malformed documents, bad colors, unsafe images and invalid structure without partial writes', () => {
    const api = loadSchemes();
    const valid = { colors: ['#123'] };
    for (const raw of ['{', 'null', null, [], {}, { colors: 'abc' }, { colors: [] }, { colors: Array(25).fill('#abc') },
      { colors: ['#fff', 'rgb(256, 0, 0)'] }, { colors: [{ hex: 123 }] }, { ...valid, name: 3 },
      { ...valid, tone: 'sepia' }, { ...valid, roles: { bg: 'red' } }, { ...valid, params: [] },
      ...[{ typography: { lineHeight: '1.6' } }, { imageBlur: -1 }, { canvas: 'unknown' },
        { backgroundImage: 'https://outside.invalid/x' }, { typography: { activeLine: 1 } }].map(params => ({ ...valid, params })),
    ]) {
      const failure = api.importScheme(raw);
      assert.equal(failure.ok, false, JSON.stringify(raw));
      assert.ok(failure.error);
    }
    assert.equal(api.listSchemes().length, 0);
    assert.ok(api.importScheme(valid).ok);
  });

  test('update and rename keep IDs, creation dates and scheme parameters while validating collisions', () => {
    const api = loadSchemes();
    const a = api.saveScheme('A', ['#123'], base).scheme;
    const b = api.saveScheme('B', ['#fff']).scheme;
    for (const changes of [{ name: ' B ' }, { name: '' }, { name: 'x'.repeat(41) }, { colors: ['oops'] },
      { roles: { accent: 'oops' } }, { colors: [] }, { tone: 'blue' }]) assert.ok(!api.updateScheme(a.id, changes).ok);
    assert.deepEqual(api.getScheme(a.id), a);
    assert.ok(!api.updateScheme('absent', { name: 'C' }).ok);
    const update = api.updateScheme(a.id, { name: 'Sky', colors: ['#369'], tone: 'light', roles: { accent: '#369' } });
    assert.equal(update.scheme.id, a.id);
    assert.equal(update.scheme.createdAt, a.createdAt);
    assert.deepEqual(update.scheme.params, base);
    assert.equal(api.renameScheme(a.id, 'Cloud').scheme.roles.accent, '#336699');
    assert.deepEqual(api.getScheme(b.id), b);
    assert.equal(api.listSchemes().length, 2);
  });

  test('live exports round-trip current overrides, disambiguate duplicate names, and keep the saved base intact', () => {
    const api = loadSchemes();
    const { scheme } = api.saveScheme('Sky', ['#123'], base, { tone: 'dark' });
    const live = resolveParams({ params: { [scheme.id]: { canvas: 'grain', typography: { maxWidth: 640 } } } }, scheme.id, base);
    const json = api.exportScheme(scheme.id, live);
    assert.deepEqual(api.exportScheme(scheme.id).params, base);
    assert.equal(api.importScheme(json).scheme.name, 'Sky (2)');
    const copy = api.importScheme(JSON.stringify(json)).scheme;
    assert.equal(copy.name, 'Sky (3)');
    assert.notEqual(copy.id, scheme.id);
    assert.deepEqual(copy.params, live);
    assert.equal(copy.tone, 'dark');
    assert.equal(api.deleteScheme(copy.id).ok, true);
    assert.equal(api.getScheme(copy.id), null);
  });

  test('failed writes and unreadable scheme lists surface errors instead of losing existing data', () => {
    const tiny = loadSchemes(makeFakeStorage(24));
    assert.equal(tiny.saveScheme('A', ['#fff']).code, 'storage');
    const local = makeFakeStorage();
    local.setItem('lame.color-schemes.v1', '{broken');
    assert.throws(() => loadSchemes(local).listSchemes(), SyntaxError);
  });
}
