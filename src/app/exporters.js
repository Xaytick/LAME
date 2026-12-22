// 导出：单文件 HTML、长图 PNG（按需加载 html2canvas）、矢量打印/PDF（@media print）、富文本复制。
// 全部离线完成，不依赖 Pandoc，也不在启动包里静态打入 html2canvas / jsPDF。
import * as ipc from './ipc.js';
import { isSameOrChildPath, normalizeFsPath } from './editor/path-wrap-utils.js';
import { toast } from './ui.js';
import { t as tr } from './i18n.js';
import {
  dirname,
  resolvePath,
  resolveResourcesIn,
  postProcessMarkdown,
  refreshMermaidIn,
  resetMermaidThemeCache,
} from './preview.js';

const KATEX_WOFF2 = [
  'KaTeX_AMS-Regular',
  'KaTeX_Caligraphic-Bold',
  'KaTeX_Caligraphic-Regular',
  'KaTeX_Fraktur-Bold',
  'KaTeX_Fraktur-Regular',
  'KaTeX_Main-Bold',
  'KaTeX_Main-BoldItalic',
  'KaTeX_Main-Italic',
  'KaTeX_Main-Regular',
  'KaTeX_Math-BoldItalic',
  'KaTeX_Math-Italic',
  'KaTeX_SansSerif-Bold',
  'KaTeX_SansSerif-Italic',
  'KaTeX_SansSerif-Regular',
  'KaTeX_Script-Regular',
  'KaTeX_Size1-Regular',
  'KaTeX_Size2-Regular',
  'KaTeX_Size3-Regular',
  'KaTeX_Size4-Regular',
  'KaTeX_Typewriter-Regular',
];

const CHROME_SELECTORS = [
  '.fm-cursor-mark',
  '.code-copy',
  '.code-lang',
  '.mermaid-toolbar',
  '#abbr-data',
  '.stream-cursor',
].join(', ');

function trOr(key, fallback) {
  const val = tr(key);
  return val && val !== key ? val : fallback;
}

async function asset(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} (HTTP ${response.status})`);
  return response;
}
const fetchText = async url => (await asset(url)).text();

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function escapeHTML(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 懒加载 html2canvas（仅在点击「导出长图 PNG」时加载 lib/html2canvas-bundle.js）。 */
let html2canvasPromise = null;
function loadHtml2Canvas() {
  if (typeof window !== 'undefined' && (window.__LAME_HTML2CANVAS__ || window.html2canvas)) {
    return Promise.resolve(window.__LAME_HTML2CANVAS__ || window.html2canvas);
  }
  if (html2canvasPromise) return html2canvasPromise;
  html2canvasPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'lib/html2canvas-bundle.js';
    script.async = true;
    script.onload = () => {
      const fn = window.__LAME_HTML2CANVAS__ || window.html2canvas;
      if (fn) resolve(fn);
      else {
        html2canvasPromise = null;
        reject(new Error('html2canvas bundle loaded without global export'));
      }
    };
    script.onerror = () => {
      html2canvasPromise = null;
      reject(new Error('Failed to load lib/html2canvas-bundle.js'));
    };
    document.head.appendChild(script);
  });
  return html2canvasPromise;
}

/** KaTeX 样式里把 woff2 字体全部内联成 base64（仅在文档确实包含数学公式时调用）。 */
async function katexCss() {
  let css = await fetchText('lib/katex/katex.min.css');
  const map = new Map();
  await Promise.all(
    KATEX_WOFF2.map(async (name) => {
      const buf = await (await asset(`lib/katex/fonts/${name}.woff2`)).arrayBuffer();
      map.set(name, toBase64(buf));
    })
  );
  css = css.replace(/url\(fonts\/([\w-]+)\.woff2\)/g, (m, name) =>
    map.has(name) ? `url(data:font/woff2;base64,${map.get(name)})` : m
  );
  css = css.replace(/,\s*url\(fonts\/[\w-]+\.(woff|ttf)\)\s*format\("(woff|truetype)"\)/g, '');
  return css;
}

const hljsCss = (mode) => fetchText(mode === 'dark' ? 'lib/hljs-github-dark.css' : 'lib/hljs-github.css');

/** 剥离 ?query / #hash 再猜 MIME，修复带查询串的远程图片被误判为 png 的问题。 */
export function guessMime(p) {
  const clean = String(p || '').split(/[?#]/)[0];
  const ext = (clean.split('.').pop() || 'png').toLowerCase();
  const map = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    avif: 'image/avif',
    ico: 'image/x-icon',
  };
  return map[ext] || 'image/png';
}

function stripExportChrome(root) {
  if (!root) return;
  root.querySelectorAll(CHROME_SELECTORS).forEach((n) => n.remove());
  // 把任务列表勾选状态同步到 DOM 属性，保证序列化 innerHTML 时保留勾选状态
  root.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    if (cb.checked) cb.setAttribute('checked', '');
    else cb.removeAttribute('checked');
    cb.setAttribute('disabled', '');
  });
}

function waitForImageDecode(img, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!img) { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const tryDecode = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(finish, finish);
      } else {
        finish();
      }
    };
    if (img.complete) {
      if (img.naturalWidth > 0) tryDecode();
      else finish();
      return;
    }
    img.addEventListener('load', tryDecode, { once: true });
    img.addEventListener('error', finish, { once: true });
  });
}

/** 把预览里的图片内联为 data URL 并等待全部解码，避免 PNG / 打印中图片空白。 */
async function inlineAndDecodeImages(root, { decode = true } = {}) {
  const imgs = Array.from(root.querySelectorAll('img'));
  await Promise.all(
    imgs.map(async (img) => {
      const local = img.dataset.localPath;
      const src = img.getAttribute('src') || '';
      try {
        if (local) {
          const b64 = await ipc.fetchImageAsBase64(local);
          img.setAttribute('src', `data:${guessMime(local)};base64,${b64}`);
        } else if (/^https?:/i.test(src)) {
          const b64 = await ipc.fetchImageAsBase64(src);
          img.setAttribute('src', `data:${guessMime(src)};base64,${b64}`);
        }
      } catch (error) {
        throw new Error(tr('auto.imageError') + ' ' + ipc.describeError(error), { cause: error });
      }
      img.removeAttribute('loading');
      img.removeAttribute('data-local-path');
      if (decode) await waitForImageDecode(img);
    })
  );
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** 收集当前 documentElement 上的内联主题/字体 CSS 变量，导出 HTML 才能 100% 还原 Theme Studio。 */
function collectRootInlineVars(localOnly) {
  const style = document.documentElement.style;
  const pairs = [];
  for (let i = 0; i < style.length; i++) {
    const prop = style[i];
    if (!prop.startsWith('--')) continue;
    const val = style.getPropertyValue(prop).trim();
    if (localOnly && (/^--ed-(?:bg-|image)/.test(prop) || /url\s*\(|[<>]/i.test(val))) continue;
    if (val) pairs.push(`  ${prop}: ${val};`);
  }
  return pairs.length ? `:root {\n${pairs.join('\n')}\n}` : '';
}

/**
 * 准备干净、完成布局与资源就绪的导出 DOM：
 * - 若当前处于纯源码 / 即时预览模式（#preview 隐藏或未刷新），且传入了 markdown，则离屏完整渲染；
 * - 若克隆出的 Mermaid 在隐藏容器里渲染成 0×0 或需要切换浅色打印纸张，则离屏重绘 Mermaid；
 * - 剥离所有交互 UI 残留并内联/解码图片。
 */
async function localArticle(html, root, docPath) {
  const template = document.createElement('template');
  // template.content 不激活图片加载。先验证所有资源，再读取允许的文件。
  template.innerHTML = html;
  const content = template.content;
  const denied = () => { throw new Error(tr('auto.imageError')); };
  if (content.querySelector('source,video,audio,object,embed,iframe,link,style,script,svg,[srcset],[poster],[background],[src]:not(img)')) denied();
  for (const el of content.querySelectorAll('[style]')) {
    if (/url\s*\(|image-set|@import|\\/i.test(el.getAttribute('style'))) denied();
  }
  for (const el of content.querySelectorAll('code.language-mermaid, .mermaid')) {
    if (/(?:\b(?:image|img|icon)\b|https?:|url\s*\(|\/\/|<\s*img)/i.test(el.textContent)) denied();
  }
  const images = [...content.querySelectorAll('img')].map(img => {
    const src = img.getAttribute('src')?.trim();
    if (!src || !root || !docPath) denied();
    img.removeAttribute('data-local-path');
    img.removeAttribute('loading');
    if (/^data:image\/(?:png|gif|jpeg|webp|avif|bmp);base64,[\w+/=]+$/i.test(src)) return { img };
    const decoded = decodeURIComponent(src).replace(/\\/g, '/');
    if (/^\/\/|[\x00-\x1f]|^(?![a-z]:\/)[a-z][a-z0-9+.-]*:/i.test(decoded)) denied();
    const dir = dirname(docPath) || '/';
    const path = normalizeFsPath(resolvePath(dir, src));
    if (!isSameOrChildPath(path, root)) denied();
    return { img, path };
  });
  for (const { img, path } of images) {
    if (path) img.src = await ipc.readImageInRoot(root, path);
    const probe = new Image();
    probe.src = img.getAttribute('src');
    await probe.decode();
  }
  return content;
}

async function prepareExportArticle({
  previewEl,
  localOnly = false,
  rootDir,
  markdown,
  docPath = '',
  softBreaks = false,
  width = 860,
  inlineImg = true,
  decodeImg = true,
  forceLightMermaid = false,
} = {}) {
  const isDark = document.documentElement.dataset.mode === 'dark';
  const host = document.createElement('div');
  const bgColor = forceLightMermaid
    ? '#ffffff'
    : resolveCssColorToRgba(getComputedStyle(document.body).backgroundColor) || (isDark ? '#191c22' : '#ffffff');
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${width}px;background:${bgColor};pointer-events:none;z-index:-1;`;

  const article = document.createElement('article');
  article.className = 'markdown-body';
  article.style.padding = '32px 24px';
  article.style.maxWidth = 'none';
  article.style.margin = '0';
  host.appendChild(article);
  document.body.appendChild(host);

  try {
    if (localOnly) previewEl = null;
    if (!previewEl && (typeof markdown !== 'string' || !window.UnifiedRenderer)) throw new Error(tr('auto.renderer'));
    const previewVisible = isElementVisible(previewEl);
    const shouldRenderFresh =
      typeof markdown === 'string' &&
      (!previewEl || !previewVisible || previewEl.querySelectorAll(':scope > :not(.fm-cursor-mark)').length === 0);

    if (shouldRenderFresh && typeof window !== 'undefined' && window.UnifiedRenderer) {
      const html = window.UnifiedRenderer.renderMarkdown(markdown, { softBreaks: !!softBreaks });
      if (localOnly) article.append(await localArticle(html, rootDir, docPath));
      else {
        article.innerHTML = html;
        resolveResourcesIn(article, dirname(docPath || ''));
      }
      await postProcessMarkdown(article, {
        isDark: forceLightMermaid ? false : isDark,
        forceInit: !!forceLightMermaid,
        forceLightPalette: !!forceLightMermaid,
        addLangBadge: false,
        addCopyButton: false,
        addMermaidToolbar: false,
      });
      if (localOnly && article.querySelector('.mermaid-error,.katex-error')) throw new Error(tr('auto.renderer'));
      if (forceLightMermaid && isDark) resetMermaidThemeCache();
    } else if (previewEl) {
      article.innerHTML = previewEl.innerHTML;
      stripExportChrome(article);

      // 若原 #preview 隐藏导致 Mermaid SVG 为 0x0，或需要浅色纸张重绘 Mermaid，则离屏重绘
      const mermaidNodes = Array.from(article.querySelectorAll('.mermaid-container[data-mermaid-src]'));
      const needsMermaidRerender = forceLightMermaid || mermaidNodes.some((node) => {
        const svg = node.querySelector('svg');
        if (!svg) return true;
        const r = svg.getBoundingClientRect();
        return r.width === 0 || r.height === 0;
      });
      if (mermaidNodes.length && needsMermaidRerender) {
        await refreshMermaidIn(article, {
          isDark: forceLightMermaid ? false : isDark,
          forceInit: true,
          forceLightPalette: !!forceLightMermaid,
          addToolbar: false,
        });
        if (forceLightMermaid && isDark) resetMermaidThemeCache();
      }
    }

    stripExportChrome(article);
    if (inlineImg && !localOnly) {
      await inlineAndDecodeImages(article, { decode: decodeImg });
    }
    return { host, article };
  } catch (err) {
    host.remove();
    throw err;
  }
}

/* ================================================================ 现代 CSS 颜色解析（修复 html2canvas 崩溃） */

let _colorCanvasCtx = null;
function getColorCtx() {
  if (_colorCanvasCtx !== null) return _colorCanvasCtx;
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    _colorCanvasCtx = c.getContext('2d', { willReadFrequently: true }) || false;
  } catch (_) {
    _colorCanvasCtx = false;
  }
  return _colorCanvasCtx;
}

const UNSUPPORTED_COLOR_FN_RE = /(?:color-mix|color|oklch|oklab|lab|lch|hwb)\(/i;

/** 将 color(srgb ...) / color-mix(...) / oklch(...) 等现代 CSS 颜色精确换算为 html2canvas 支持的 rgb/rgba。 */
export function resolveCssColorToRgba(cssColor) {
  if (!cssColor) return cssColor;
  const s = String(cssColor).trim();
  if (!s || s === 'transparent' || s === 'none' || s === 'inherit' || s === 'initial') return s;
  if (!UNSUPPORTED_COLOR_FN_RE.test(s)) return s;

  // 快速路径：WKWebView / Blink 计算后的 color(srgb r g b / a)
  const srgb = s.match(/^color\(\s*srgb\s+([\d.e+-]+)\s+([\d.e+-]+)\s+([\d.e+-]+)(?:\s*\/\s*([\d.e+-]+))?\s*\)$/i);
  if (srgb) {
    const r = Math.max(0, Math.min(255, Math.round(Number(srgb[1]) * 255)));
    const g = Math.max(0, Math.min(255, Math.round(Number(srgb[2]) * 255)));
    const b = Math.max(0, Math.min(255, Math.round(Number(srgb[3]) * 255)));
    const a = srgb[4] !== undefined ? Math.max(0, Math.min(1, Number(srgb[4]))) : 1;
    return a >= 0.999 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a.toFixed(4)})`;
  }

  // 通用 Canvas 2D 回退（支持任意嵌套 color-mix / oklch / lab / display-p3）
  const ctx = getColorCtx();
  if (ctx) {
    try {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0, 0, 0, 0)';
      ctx.fillStyle = s;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      if (d[3] === 0) return 'rgba(0, 0, 0, 0)';
      return d[3] === 255
        ? `rgb(${d[0]}, ${d[1]}, ${d[2]})`
        : `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${(d[3] / 255).toFixed(4)})`;
    } catch (error) { throw new Error('Canvas color conversion failed', { cause: error }); }
  }
  return 'transparent';
}

/** 替换复合属性（如 box-shadow / linear-gradient）中嵌入的 color(...) 函数。 */
function resolveEmbeddedColors(value) {
  if (!value || !UNSUPPORTED_COLOR_FN_RE.test(value)) return value;
  let out = '';
  let i = 0;
  const len = value.length;
  while (i < len) {
    const m = value.slice(i).match(/^(?:color-mix|color|oklch|oklab|lab|lch|hwb)\(/i);
    if (m) {
      let depth = 1;
      let j = i + m[0].length;
      while (j < len && depth > 0) {
        if (value[j] === '(') depth++;
        else if (value[j] === ')') depth--;
        j++;
      }
      const token = value.slice(i, j);
      out += resolveCssColorToRgba(token);
      i = j;
    } else {
      out += value[i];
      i++;
    }
  }
  return out;
}

const COLOR_PROPS = [
  'color',
  'backgroundColor',
  'borderTopColor',
  'borderRightColor',
  'borderBottomColor',
  'borderLeftColor',
  'outlineColor',
  'textDecorationColor',
  'columnRuleColor',
];

function normalizeColorsForCanvas(root) {
  const nodes = [root, ...root.querySelectorAll('*')];
  for (const el of nodes) {
    if (!(el instanceof HTMLElement)) continue;
    const cs = getComputedStyle(el);
    for (const prop of COLOR_PROPS) {
      const val = cs[prop];
      if (val && UNSUPPORTED_COLOR_FN_RE.test(val)) {
        el.style[prop] = resolveCssColorToRgba(val);
      }
    }
    if (cs.boxShadow && cs.boxShadow !== 'none' && UNSUPPORTED_COLOR_FN_RE.test(cs.boxShadow)) {
      el.style.boxShadow = resolveEmbeddedColors(cs.boxShadow);
    }
    if (cs.backgroundImage && cs.backgroundImage !== 'none' && UNSUPPORTED_COLOR_FN_RE.test(cs.backgroundImage)) {
      el.style.backgroundImage = resolveEmbeddedColors(cs.backgroundImage);
    }
  }
}

/* ================================================================ 1. 单文件 HTML 导出 */

export async function buildStandaloneHTML({ localOnly = false, rootDir, previewEl, title = 'Document', markdown, docPath, softBreaks } = {}) {
  const rootEl = document.documentElement;
  const mode = rootEl.dataset.mode || 'light';
  const scheme = rootEl.dataset.scheme || 'paper';
  const themeStudio = rootEl.dataset.themeStudio || '';
  const rootVarsCss = collectRootInlineVars(localOnly);

  const { host, article } = await prepareExportArticle({
    previewEl,
    localOnly,
    rootDir,
    markdown,
    docPath,
    softBreaks,
    width: 860,
    inlineImg: true,
    decodeImg: false,
  });

  try {
    const hasMath = !!article.querySelector('.katex, .katex-display, .math-display');
    const hasCode = !!article.querySelector('pre > code');
    const [base, katex, hljs] = await Promise.all([
      fetchText('lib/styles.css'),
      hasMath ? katexCss() : Promise.resolve(''),
      hasCode ? hljsCss(mode) : Promise.resolve(''),
    ]);

    const studioAttr = themeStudio ? ` data-theme-studio="${escapeHTML(themeStudio)}"` : '';
    const langAttr = rootEl.getAttribute('lang') || 'zh-CN';

    return `<!DOCTYPE html>
<html lang="${escapeHTML(langAttr)}" data-mode="${escapeHTML(mode)}" data-scheme="${escapeHTML(scheme)}"${studioAttr}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHTML(title)}</title>
<style>${localOnly ? base.replace(/\.ed-bg-layer\s*\{[^}]*\}/g, '') : base}</style>
${katex ? `<style>${katex}</style>` : ''}
${hljs ? `<style>${hljs}</style>` : ''}
${rootVarsCss ? `<style>${rootVarsCss}</style>` : ''}
<style>
  html, body {
    height: auto !important;
    max-height: none !important;
    overflow: auto !important;
    margin: 0;
    background: var(--bg);
    color: var(--text);
  }
  .export-doc {
    max-width: var(--ed-max-width, 860px);
    margin: 0 auto;
    padding: 48px 28px 96px;
    user-select: text;
  }
  .export-doc img { max-width: 100%; }
  @media print {
    @page { margin: 16mm 14mm; }
    html, body { height: auto !important; max-height: none !important; overflow: visible !important; }
    .export-doc { padding: 0; max-width: none; }
    .export-doc h1, .export-doc h2, .export-doc h3, .export-doc h4, .export-doc h5, .export-doc h6 { break-after: avoid; page-break-after: avoid; }
    .export-doc pre, .export-doc blockquote, .export-doc table, .export-doc .alert, .export-doc .mermaid-container, .export-doc .katex-display, .export-doc img, .export-doc .fm-frontmatter { break-inside: avoid; page-break-inside: avoid; }
  }
</style>
</head>
<body>
<article class="markdown-body export-doc">${article.innerHTML}</article>
</body>
</html>`;
  } finally {
    host.remove();
  }
}

export async function exportHTML({ previewEl, title, defaultPath, markdown, docPath, softBreaks } = {}) {
  // 先询问保存路径，用户取消时零渲染开销
  const target = await ipc.pickExportPath(defaultPath, [
    { name: trOr('export.filterHtml', 'HTML'), extensions: ['html', 'htm'] },
  ]);
  if (!target) return false;
  toast(trOr('export.exporting', '正在导出…'));
  const html = await buildStandaloneHTML({ previewEl, title, markdown, docPath, softBreaks });
  await ipc.writeFile(target, html);
  toast(trOr('export.htmlDone', 'HTML 已导出'));
  return target;
}

/* ================================================================ 2. 长图 PNG 导出 */

const MAX_CANVAS_DIM = 14000;
const MAX_CANVAS_PIXELS = 24_000_000;

export async function exportPNG({ previewEl, defaultPath, markdown, docPath, softBreaks } = {}) {
  // 先选路径再执行重度渲染
  const target = await ipc.pickExportPath(defaultPath, [
    { name: trOr('export.filterPng', 'PNG 图片'), extensions: ['png'] },
  ]);
  if (!target) return false;

  toast(trOr('export.exporting', '正在导出…'));
  const [html2canvas, prepared] = await Promise.all([
    loadHtml2Canvas(),
    prepareExportArticle({
      previewEl,
      markdown,
      docPath,
      softBreaks,
      width: 860,
      inlineImg: true,
      decodeImg: true,
    }),
  ]);
  const { host, article } = prepared;

  try {
    // 规整所有 color-mix() / color(srgb) 为 rgb/rgba，避免 html2canvas@1.4.1 抛错崩溃
    const resolvedBg = resolveCssColorToRgba(getComputedStyle(document.body).backgroundColor) || '#ffffff';
    host.style.background = resolvedBg;
    article.style.background = resolvedBg;
    normalizeColorsForCanvas(article);

    // 防止超长文档在 WKWebView 触发 16,384px 画布上限 OOM / 返回空 data:,
    const rect = article.getBoundingClientRect();
    const w = Math.max(1, Math.ceil(article.scrollWidth || rect.width || 860));
    const h = Math.max(1, Math.ceil(article.scrollHeight || rect.height || 600));
    let scale = 2;
    if (h * scale > MAX_CANVAS_DIM) scale = Math.min(scale, MAX_CANVAS_DIM / h);
    if (w * scale > MAX_CANVAS_DIM) scale = Math.min(scale, MAX_CANVAS_DIM / w);
    if (w * h * scale * scale > MAX_CANVAS_PIXELS) {
      scale = Math.min(scale, Math.sqrt(MAX_CANVAS_PIXELS / (w * h)));
    }
    scale = Math.max(0.5, Math.min(2, Number(scale.toFixed(2))));

    const canvas = await html2canvas(article, {
      backgroundColor: resolvedBg,
      scale,
      useCORS: true,
      logging: false,
      windowWidth: 900,
      onclone(clonedDoc) {
        // 清理克隆样式表中可能导致解析异常的 color-mix() 兜底
        clonedDoc.querySelectorAll('style').forEach((st) => {
          if (st.textContent && /color-mix\(/i.test(st.textContent)) {
            st.textContent = st.textContent.replace(/color-mix\([^;{}]*\)/gi, 'transparent');
          }
        });
      },
    });

    const dataUrl = canvas.toDataURL('image/png');
    if (!dataUrl || dataUrl === 'data:,') {
      throw new Error('Canvas exceeded browser PNG size limit');
    }
    await ipc.saveBase64File(target, dataUrl);
    toast(scale < 2
      ? trOr('export.pngScaled', '文档较长，已自动适配分辨率导出 PNG')
      : trOr('export.pngDone', '长图已导出'));
    return target;
  } finally {
    host.remove();
  }
}

/* ================================================================ 3. 矢量打印 / PDF 导出 */

function cleanupPrintSheet() {
  const prev = document.getElementById('fm-print-sheet');
  if (prev) prev.remove();
  const prevHljs = document.getElementById('fm-print-hljs');
  if (prevHljs) prevHljs.remove();
  document.body.classList.remove('fm-printing');
  document.documentElement.classList.remove('print-light-paper');
}

/**
 * 矢量 PDF 导出：使用 @media print + 系统打印「存储为 PDF」。
 * - 文字可选中、KaTeX / Mermaid 全程保持矢量清晰、零跨行裁切；
 * - 深色主题下可选一键套用白底浅色纸张样式（且屏幕 UI 零闪烁）。
 */
export async function exportPDF({ previewEl, markdown, docPath, softBreaks, lightPaper } = {}) {
  const isDark = document.documentElement.dataset.mode === 'dark';
  let useLightPaper = false;
  if (typeof lightPaper === 'boolean') {
    useLightPaper = lightPaper;
  } else if (isDark) {
    try {
      useLightPaper = await ipc.confirmDialog(
        trOr('export.pdfPrintPrompt', '当前为深色主题，是否使用浅色纸张样式打印 / 导出 PDF？（选择“否”将保留深色背景）'),
        { title: 'LAME', kind: 'info' }
      );
    } catch (_) {
      useLightPaper = true;
    }
  }

  cleanupPrintSheet();

  const { host, article } = await prepareExportArticle({
    previewEl,
    markdown,
    docPath,
    softBreaks,
    width: 820,
    inlineImg: true,
    decodeImg: true,
    forceLightMermaid: useLightPaper && isDark,
  });

  try {
    const sheet = document.createElement('article');
    sheet.id = 'fm-print-sheet';
    sheet.className = 'markdown-body fm-print-sheet';
    sheet.innerHTML = article.innerHTML;
    document.body.appendChild(sheet);
    document.body.classList.add('fm-printing');

    if (useLightPaper && isDark) {
      document.documentElement.classList.add('print-light-paper');
      // 仅在 @media print 注入亮色代码高亮样式，避免主界面闪烁
      if (sheet.querySelector('pre > code')) {
        try {
          const lightHljs = await hljsCss('light');
          const st = document.createElement('style');
          st.id = 'fm-print-hljs';
          st.media = 'print';
          st.textContent = lightHljs;
          document.head.appendChild(st);
        } catch (error) { throw new Error('Print stylesheet unavailable', { cause: error }); }
      }
    }
  } finally {
    host.remove();
  }

  const onAfterPrint = () => {
    window.removeEventListener('afterprint', onAfterPrint);
    cleanupPrintSheet();
  };
  window.addEventListener('afterprint', onAfterPrint);

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  window.print();
  toast(trOr('export.pdfPrintReady', '已打开系统打印窗口，可选择“存储为 PDF”导出矢量 PDF'));
  return true;
}

/* ================================================================ 4. 复制为富文本 */

function inlineRichTextStyles(root) {
  const apply = (selector, css) => {
    root.querySelectorAll(selector).forEach((el) => {
      const cur = el.getAttribute('style') || '';
      el.setAttribute('style', cur ? `${css};${cur}` : css);
    });
  };
  apply('h1,h2,h3,h4,h5,h6', 'font-weight:600;line-height:1.35;margin:1.2em 0 0.5em');
  apply('p', 'margin:0.75em 0;line-height:1.75');
  apply('blockquote', 'margin:1em 0;padding:0.4em 1em;border-left:3px solid #999;color:#555');
  apply('pre', 'padding:12px 14px;border-radius:6px;background:#f6f8fa;border:1px solid #e1e4e8;overflow-x:auto;font-family:monospace;font-size:13px');
  apply('code', 'font-family:monospace;font-size:0.9em');
  apply('table', 'border-collapse:collapse;margin:1em 0;width:100%');
  apply('th', 'border-bottom:2px solid #ccc;padding:6px 10px;font-weight:600');
  apply('td', 'border-bottom:1px solid #e5e5e5;padding:6px 10px');
  apply('mark', 'background:#fff3a8;padding:0 2px;border-radius:2px');
}

/** 从 DOM 提取干净的纯文本回退（跳过 SVG/style/script/KaTeX MathML，保留段落与列表换行）。 */
function extractCleanPlainText(article) {
  const clone = article.cloneNode(true);
  clone.querySelectorAll('svg, style, script, .katex-mathml').forEach((n) => n.remove());
  const blockTags = new Set([
    'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TR', 'BLOCKQUOTE', 'PRE', 'DT', 'DD', 'HR', 'DETAILS', 'SUMMARY',
  ]);
  const lines = [];
  let buf = '';
  const flush = () => {
    const t = buf.replace(/[ \t]+\n/g, '\n').trim();
    if (t) lines.push(t);
    buf = '';
  };
  const walk = (node) => {
    if (node.nodeType === 3) {
      buf += node.nodeValue || '';
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag === 'BR') { buf += '\n'; return; }
    if (tag === 'PRE') {
      flush();
      const raw = (node.textContent || '').replace(/\n+$/, '');
      if (raw) lines.push(raw);
      return;
    }
    if (blockTags.has(tag)) flush();
    for (const child of node.childNodes) walk(child);
    if (blockTags.has(tag)) flush();
  };
  walk(clone);
  flush();
  return lines.join('\n\n');
}

export async function copyRichHTML(previewEl, opts = {}) {
  const { host, article } = await prepareExportArticle({
    previewEl,
    markdown: opts.markdown,
    docPath: opts.docPath,
    softBreaks: opts.softBreaks,
    width: 860,
    inlineImg: true,
    decodeImg: false,
  });

  try {
    const plain = extractCleanPlainText(article);
    inlineRichTextStyles(article);
    const html = article.innerHTML;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' }),
        }),
      ]);
      toast(trOr('export.richCopied', '已复制为富文本'));
    } catch (_) {
      await navigator.clipboard.writeText(plain);
      toast(trOr('export.plainCopied', '已复制为纯文本'));
    }
  } finally {
    host.remove();
  }
}
