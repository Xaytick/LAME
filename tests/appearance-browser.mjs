// Run after npm run assets with Playwright and a local installation of Chrome.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');
const bundle = esbuild.buildSync({
  bundle: true, write: false, format: 'iife',
  stdin: { resolveDir: process.cwd(), contents: `
    import { createSettings } from './src/app/settings.js';
    import { createThemeLayout } from './src/app/main/theme-layout.js';
    import { applyLocale } from './src/app/i18n.js';
    const $ = id => document.getElementById(id);
    const layout = createThemeLayout({ $, refs: {} });
    layout.applyTheme();
    const settings = createSettings({
      body: $('settings-body'), changeLocale: applyLocale,
      onApply: key => { if (key === 'theme') layout.applyTheme(); },
    });
    $('settings').classList.remove('hidden');
    settings.render();
  ` },
}).outputFiles[0].contents;
const index = readFileSync('src/index.html', 'utf8');
const markup = index.slice(index.indexOf('<svg class="sprite"'), index.indexOf('</svg>') + 6)
  + index.slice(index.indexOf('<div id="settings"'), index.indexOf('</footer>', index.indexOf('<div id="settings"')) + 9);
const html = `<!doctype html><html><meta charset="UTF-8"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/styles.css"><body>` + markup +
  '</div></div><div id="toast-host"></div><script src="/settings.js"></script></body></html>';
const assets = new Map([['/', html], ['/settings.js', bundle], ['/styles.css', readFileSync('src/lib/styles.css')]]);
const server = createServer((req, res) => {
  if (!assets.has(req.url)) return res.writeHead(404).end();
  res.setHeader('Content-Type', req.url === '/' ? 'text/html' : req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(assets.get(req.url));
});

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const p = await browser.newPage({ viewport: { width: 1150, height: 920 } });
  p.setDefaultTimeout(4000);
  const errors = [];
  p.on('pageerror', error => { errors.push(error.message); console.error(error); });
  await p.goto('http://127.0.0.1:' + server.address().port);
  const $ = selector => p.locator(selector);
  const prefs = () => p.evaluate(() => JSON.parse(localStorage.getItem('lame.prefs.v1')));
  const schemes = () => p.evaluate(() => JSON.parse(localStorage.getItem('lame.color-schemes.v1')));
  const css = key => p.evaluate(key => document.documentElement.style.getPropertyValue(key), key);
  const card = id => $('.ts-preset[data-preset="' + id + '"]');
  const tool = (id, action) => card(id).locator('..').locator('.ts-preset-' + action);
  const choice = (group, value) => $(group + ' [data-value="' + value + '"]');
  const drawer = $('.ts-creator-drawer');
  const reset = $('.ts-reset');
  const strength = $('.ts-strength');
  const scroll = () => $('#settings-body').evaluate(el => el.scrollTop);
  const search = $('.settings-search-input');
  const screenshot = async name => {
    if (process.env.FM_SHOTS) await $('.settings-box').screenshot({ path: process.env.FM_SHOTS + '/' + name + '.png' });
  };
  assert.equal(await $('.set-group[data-section=appearance]').count(), 3);
  await drawer.waitFor({ state: 'hidden' });
  assert.equal(await $('.ts-preset:visible').count(), 6);
  assert.equal(await $('.ts-preset.on').getAttribute('data-preset'), 'ink');
  await screenshot('appearance-dark');
  for (const [tone, count] of [['light', 2], ['dark', 4], ['all', 6]]) {
    await choice('.ts-tones', tone).click();
    assert.equal(await $('.ts-preset:visible').count(), count);
  }
  await $('#settings-body').evaluate(el => { el.scrollTop = 82; });
  const top = await scroll();
  assert.ok(top > 0);
  await card('paper').click();
  assert.equal(await scroll(), top);
  assert.equal((await prefs()).lastLightTheme, 'paper');
  assert.equal(await css('--ed-bg'), '#FAF8F4');
  await $('#settings-body').evaluate(el => { el.scrollTop = 0; });
  await screenshot('appearance-light');
  console.log('PASS three groups, tone filtering, persistent active state and unchanged scroll');

  assert.ok(await reset.isDisabled() && await strength.isHidden());
  await choice('.ts-canvas', 'grid').click();
  assert.ok(await strength.isVisible() && await reset.isEnabled());
  await strength.locator('input').fill('0.65');
  await $('[data-param=lineHeight] input').fill('1.9');
  assert.equal(await css('--ed-line-height'), '1.9');
  await card('ink').click();
  assert.ok(await reset.isDisabled() && await strength.isHidden());
  await choice('.ts-canvas', 'grain').click();
  await reset.click();
  assert.equal((await prefs()).theme.params.ink, undefined);
  assert.equal((await prefs()).theme.params.paper.canvas, 'grid');
  await card('paper').click();
  assert.ok(await reset.isEnabled());
  console.log('PASS canvas visibility, live typography and isolated per-theme reset');

  await $('.ts-new').click();
  assert.ok(await drawer.isVisible());
  await $('.ts-collapse').click();
  assert.ok(await drawer.isHidden());
  await $('.ts-new').click();
  await $('#cs-input').fill('#123456, #078066, #a44011');
  await p.waitForFunction(() => document.querySelectorAll('.cs-chip').length === 3);
  await $('#cs-input').fill('#invalid');
  await $('.cs-parse-btn').click();
  assert.equal(await $('.cs-chip').count(), 3);
  assert.ok(await drawer.locator('[role=alert]').innerText());
  await $('#cs-input').fill('#123456, #abcdef');
  await $('#cs-input').press('ControlOrMeta+Enter');
  assert.equal(await $('.cs-chip').count(), 2);
  const pick = (role, color) => $('input[type=color][data-role=' + role + ']').fill(color);
  await pick('bg', '#fcfaf1');
  await pick('fg', '#382900');
  await pick('accent', '#00705b');
  assert.deepEqual(await $('#cs-preview').evaluate(el => [
    el.style.backgroundColor, el.style.color, el.querySelector('.cs-tp-title').style.color,
  ]), ['rgb(252, 250, 241)', 'rgb(56, 41, 0)', 'rgb(0, 112, 91)']);
  await $('#cs-name-input').fill('Coast');
  await screenshot('appearance-drawer');
  await $('.cs-save-btn').click();
  const [coast] = await schemes();
  assert.equal(coast.name, 'Coast');
  assert.equal(coast.roles.accent, '#00705B');
  assert.equal((await prefs()).theme.active, coast.id);
  assert.equal(await css('--ed-accent'), '#00705B');
  assert.ok(await drawer.isHidden() && await reset.isDisabled());
  console.log('PASS drawer, debounced/manual parsing, invalid input retaining preview, live role pickers and save');

  await search.fill('导出主题');
  assert.equal(await $('.ts-preset:visible').count(), 1);
  await tool(coast.id, 'export').waitFor();
  await search.fill('主题');
  assert.equal(await $('.ts-preset:visible').count(), 7);
  assert.ok(await drawer.isHidden());
  await search.press('Escape');
  await card(coast.id).focus();
  await tool(coast.id, 'edit').click();
  assert.equal(await $('#cs-name-input').inputValue(), 'Coast');
  await $('#cs-name-input').fill('Harbor');
  await pick('accent', '#1656a2');
  await $('.cs-save-btn').click();
  assert.equal((await schemes()).length, 1);
  assert.equal((await schemes())[0].id, coast.id);
  assert.equal((await schemes())[0].name, 'Harbor');
  assert.equal(await css('--ed-accent'), '#1656A2');
  await card(coast.id).hover();
  await tool(coast.id, 'rename').click();
  await $('.prompt-input').fill('Lagoon');
  await $('.prompt-input').press('Enter');
  assert.equal(await card(coast.id).locator('.ts-preset-name').innerText(), 'Lagoon');
  await choice('.ts-canvas', 'rule').click();
  await p.reload();
  assert.equal(await css('--ed-line-height'), '1.9');
  assert.ok((await css('--ed-canvas-image')).startsWith('repeating-linear-gradient'));
  await card(coast.id).hover();
  const [download] = await Promise.all([p.waitForEvent('download'), tool(coast.id, 'export').click()]);
  const json = readFileSync(await download.path());
  const exported = JSON.parse(json);
  assert.equal(exported.params.canvas, 'rule');
  assert.equal(exported.params.typography.lineHeight, 1.9);
  await reset.click();
  assert.ok(await reset.isDisabled());
  assert.equal(await $('.ts-canvas .on').getAttribute('data-value'), 'grid');
  assert.equal(await css('--ed-line-height'), '1.9');
  console.log('PASS keyboard-accessible tools, in-place edit, rename, restart, live export and scheme-base reset');

  const upload = async buffer => {
    const [chooser] = await Promise.all([p.waitForEvent('filechooser'), $('.ts-import').click()]);
    await chooser.setFiles({ name: 'theme.json', mimeType: 'application/json', buffer });
  };
  await upload(Buffer.from('bad json'));
  await $('.toast.error').waitFor();
  assert.equal((await schemes()).length, 1);
  await upload(json);
  await p.waitForFunction(() => document.querySelectorAll('.ts-preset').length === 8);
  const imported = (await schemes())[1];
  assert.equal(imported.name, 'Lagoon (2)');
  assert.equal((await prefs()).theme.active, imported.id);
  assert.equal(await $('.ts-canvas .on').getAttribute('data-value'), 'rule');
  assert.equal(await css('--ed-line-height'), '1.9');
  assert.ok(await reset.isDisabled());
  await card(imported.id).hover();
  await tool(imported.id, 'del').click();
  await $('.choice-card .ghost').click();
  assert.equal((await schemes()).length, 2);
  await card(imported.id).hover();
  await tool(imported.id, 'del').click();
  await $('.choice-card .danger').click();
  assert.equal((await schemes()).length, 1);
  assert.equal((await prefs()).theme.active, 'paper');
  assert.equal((await prefs()).lastLightTheme, 'paper');
  console.log('PASS invalid JSON rejection, file round-trip, duplicate name, delete cancellation and light restoration');

  await card(coast.id).hover();
  await tool(coast.id, 'edit').click();
  await choice('.cs-tone', 'dark').click();
  await $('.cs-save-btn').click();
  assert.equal((await prefs()).lastDarkTheme, coast.id);
  await card(coast.id).hover();
  await tool(coast.id, 'del').click();
  await $('.choice-card .danger').click();
  assert.equal((await prefs()).theme.active, 'ink');
  assert.equal((await prefs()).lastDarkTheme, 'ink');
  assert.ok(await $('.ts-img-controls').isHidden());
  const png = await card('paper').screenshot();
  const [file] = await Promise.all([p.waitForEvent('filechooser'), $('.ts-img-pick').click()]);
  await file.setFiles({ name: 'theme.png', mimeType: 'image/png', buffer: png });
  await $('.ts-img-controls').waitFor();
  assert.ok((await css('--ed-bg-image')).startsWith('url("data:image/png;base64,'));
  assert.ok(await $('.ts-img-thumb img').evaluate(el => el.naturalWidth > 0));
  await $('.ts-img-clear').click();
  assert.ok(await $('.ts-img-controls').isHidden() && await reset.isDisabled());
  console.log('PASS dark restoration, local image compression, thumbnail and conditional image controls');

  await search.fill('纹理强度');
  assert.ok(await $('.ts-canvas').isVisible() && await strength.isHidden());
  await choice('.ts-canvas', 'dot').click();
  assert.ok(await strength.isVisible());
  await choice('.ts-canvas', 'solid').click();
  await search.fill('强调色');
  assert.ok(await drawer.isVisible());
  await search.fill('界面语言');
  assert.equal(await $('.set-group[data-section=appearance]:visible').count(), 1);
  await choice('.ts-interface', 'en').click();
  await $('.ts-params .set-group-title').filter({ hasText: 'Typography' }).waitFor();
  assert.equal(await card('ink').locator('.ts-preset-name').innerText(), 'Ink');
  assert.deepEqual(await $('.ts-canvas button').allTextContents(), ['Solid', 'Dots', 'Grid', 'Ruled', 'Grain']);
  await screenshot('appearance-en');
  await choice('.ts-interface', 'v').click();
  assert.equal((await prefs()).splitDir, 'v');
  const old = (await prefs()).showBreadcrumb;
  await $('.ts-interface .switch').click();
  assert.equal((await prefs()).showBreadcrumb, !old);
  await search.fill('line height');
  assert.equal(await $('.set-group[data-section=appearance]:visible').count(), 1);
  assert.ok(await $('[data-param=lineHeight]').isVisible());
  await search.press('Escape');
  await choice('.ts-interface', 'zh').click();
  await card('ink').filter({ hasText: '墨砚' }).waitFor();
  console.log('PASS search across all groups, creator auto-reveal, zh/en, split direction and breadcrumb');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
