// 预览层：unified 渲染 + KaTeX / 懒加载 Mermaid / 精简 highlight.js 后处理 + 大纲提取 + 滚动位置换算。
import hljs from 'highlight.js/lib/core';
import langJavascript from 'highlight.js/lib/languages/javascript';
import langTypescript from 'highlight.js/lib/languages/typescript';
import langPython from 'highlight.js/lib/languages/python';
import langRust from 'highlight.js/lib/languages/rust';
import langGo from 'highlight.js/lib/languages/go';
import langJava from 'highlight.js/lib/languages/java';
import langC from 'highlight.js/lib/languages/c';
import langCpp from 'highlight.js/lib/languages/cpp';
import langCsharp from 'highlight.js/lib/languages/csharp';
import langSql from 'highlight.js/lib/languages/sql';
import langBash from 'highlight.js/lib/languages/bash';
import langShell from 'highlight.js/lib/languages/shell';
import langJson from 'highlight.js/lib/languages/json';
import langYaml from 'highlight.js/lib/languages/yaml';
import langIni from 'highlight.js/lib/languages/ini';
import langXml from 'highlight.js/lib/languages/xml';
import langCss from 'highlight.js/lib/languages/css';
import langScss from 'highlight.js/lib/languages/scss';
import langMarkdown from 'highlight.js/lib/languages/markdown';
import langDiff from 'highlight.js/lib/languages/diff';
import langDockerfile from 'highlight.js/lib/languages/dockerfile';
import langSwift from 'highlight.js/lib/languages/swift';
import langKotlin from 'highlight.js/lib/languages/kotlin';
import langRuby from 'highlight.js/lib/languages/ruby';
import langPhp from 'highlight.js/lib/languages/php';
import langLua from 'highlight.js/lib/languages/lua';
import langGraphql from 'highlight.js/lib/languages/graphql';
import langLatex from 'highlight.js/lib/languages/latex';
import langPlaintext from 'highlight.js/lib/languages/plaintext';
import langMakefile from 'highlight.js/lib/languages/makefile';
import langPowershell from 'highlight.js/lib/languages/powershell';
import langR from 'highlight.js/lib/languages/r';
import langScala from 'highlight.js/lib/languages/scala';
import langDart from 'highlight.js/lib/languages/dart';
import langObjectivec from 'highlight.js/lib/languages/objectivec';
import * as ipc from './ipc.js';
import { t as tr } from './i18n.js';
import { openLightbox } from './ui.js';

const { convertFileSrc } = ipc;

// 按需注册约 35 种常用语言（取代全量 193 语言包，消除首屏冗余与 highlightAuto 卡顿）
const REGISTERED_LANGS = [
  ['javascript', langJavascript],
  ['typescript', langTypescript],
  ['python', langPython],
  ['rust', langRust],
  ['go', langGo],
  ['java', langJava],
  ['c', langC],
  ['cpp', langCpp],
  ['csharp', langCsharp],
  ['sql', langSql],
  ['bash', langBash],
  ['shell', langShell],
  ['json', langJson],
  ['yaml', langYaml],
  ['ini', langIni],
  ['xml', langXml],
  ['css', langCss],
  ['scss', langScss],
  ['markdown', langMarkdown],
  ['diff', langDiff],
  ['dockerfile', langDockerfile],
  ['swift', langSwift],
  ['kotlin', langKotlin],
  ['ruby', langRuby],
  ['php', langPhp],
  ['lua', langLua],
  ['graphql', langGraphql],
  ['latex', langLatex],
  ['plaintext', langPlaintext],
  ['makefile', langMakefile],
  ['powershell', langPowershell],
  ['r', langR],
  ['scala', langScala],
  ['dart', langDart],
  ['objectivec', langObjectivec],
];
for (const [name, mod] of REGISTERED_LANGS) {
  hljs.registerLanguage(name, mod);
}
hljs.registerAliases(['toml'], { languageName: 'ini' });
hljs.registerAliases(['zsh'], { languageName: 'bash' });
hljs.registerAliases(['jsonc'], { languageName: 'json' });
hljs.registerAliases(['jsx'], { languageName: 'javascript' });
hljs.registerAliases(['tsx'], { languageName: 'typescript' });
hljs.registerAliases(['tex'], { languageName: 'latex' });
hljs.registerAliases(['txt', 'text', 'plain'], { languageName: 'plaintext' });

export { hljs };

function trOr(key, fallback) {
  try {
    const val = tr(key);
    if (val && val !== key) return val;
  } catch (_) {}
  return fallback;
}

function escapeHTML(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(s);
  } catch (_) {
    return s;
  }
}

/* ================================================================ 颜色与 Mermaid 懒加载 */

/** 解析 CSS 颜色为安全 hex（兼容 rgba / rgb / color(srgb ...)），避免 Mermaid khroma 报错。 */
function parseRgbColor(str) {
  if (!str) return null;
  const s = String(str).trim();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (rgb) {
    return {
      r: Math.round(Number(rgb[1])),
      g: Math.round(Number(rgb[2])),
      b: Math.round(Number(rgb[3])),
      a: rgb[4] !== undefined ? Math.max(0, Math.min(1, Number(rgb[4]))) : 1,
    };
  }
  const srgb = s.match(/^color\(\s*srgb\s+([\d.e+-]+)\s+([\d.e+-]+)\s+([\d.e+-]+)(?:\s*\/\s*([\d.e+-]+))?\s*\)$/i);
  if (srgb) {
    return {
      r: Math.round(Number(srgb[1]) * 255),
      g: Math.round(Number(srgb[2]) * 255),
      b: Math.round(Number(srgb[3]) * 255),
      a: srgb[4] !== undefined ? Math.max(0, Math.min(1, Number(srgb[4]))) : 1,
    };
  }
  return null;
}

function rgbToHex({ r, g, b }) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function blendOverBg(colorStr, bgHex, fallbackHex) {
  const c = parseRgbColor(colorStr);
  if (!c) return fallbackHex;
  if (c.a >= 0.995) return rgbToHex(c);
  const bg = parseRgbColor(bgHex) || { r: 25, g: 28, b: 34, a: 1 };
  const a = c.a;
  return rgbToHex({
    r: c.r * a + bg.r * (1 - a),
    g: c.g * a + bg.g * (1 - a),
    b: c.b * a + bg.b * (1 - a),
  });
}

function readMermaidThemeVars(isDark, { forceLightPalette = false } = {}) {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  const bodyCs = document.body ? getComputedStyle(document.body) : cs;
  const raw = (name) => (cs.getPropertyValue(name) || '').trim();
  const fontFamily = raw('--font-ui') || bodyCs.fontFamily || 'sans-serif';

  const fbBg = isDark ? '#191c22' : '#faf8f4';
  const fbPanel = isDark ? '#14161b' : '#f5f3ee';
  const fbElevated = isDark ? '#21252e' : '#ffffff';
  const fbText = isDark ? '#e8e6e1' : '#1f1e1c';
  const fbTextDim = isDark ? '#9ca0aa' : '#5c5851';
  const fbAccent = isDark ? '#739df5' : '#2b59c3';
  const fbBorder = isDark ? '#3a4150' : '#c8c3ba';

  const useCssVars = !forceLightPalette;
  const bg = useCssVars ? blendOverBg(raw('--bg'), fbBg, fbBg) : '#ffffff';
  const bgPanel = useCssVars ? blendOverBg(raw('--bg-panel'), bg, fbPanel) : '#f6f7f9';
  const bgElevated = useCssVars ? blendOverBg(raw('--bg-elevated'), bg, fbElevated) : '#ffffff';
  const text = useCssVars ? blendOverBg(raw('--text'), bg, fbText) : '#1b1f23';
  const textDim = useCssVars ? blendOverBg(raw('--text-dim'), bg, fbTextDim) : '#57606a';
  const accent = useCssVars ? blendOverBg(raw('--accent'), bg, fbAccent) : '#2b59c3';
  const borderStrong = useCssVars ? blendOverBg(raw('--border-strong'), bg, fbBorder) : '#c8cdd4';

  return {
    signature: [isDark ? 'd' : 'l', forceLightPalette ? 'lp' : 'css', bg, bgPanel, bgElevated, text, textDim, accent, borderStrong, fontFamily].join('|'),
    fontFamily,
    themeVariables: {
      darkMode: isDark,
      background: 'transparent',
      fontFamily,
      primaryColor: bgElevated,
      primaryTextColor: text,
      primaryBorderColor: borderStrong,
      secondaryColor: bgPanel,
      secondaryTextColor: text,
      secondaryBorderColor: borderStrong,
      tertiaryColor: bgPanel,
      tertiaryTextColor: textDim,
      tertiaryBorderColor: borderStrong,
      mainBkg: bgElevated,
      nodeBorder: borderStrong,
      clusterBkg: bgPanel,
      clusterBorder: borderStrong,
      lineColor: textDim,
      textColor: text,
      titleColor: text,
      edgeLabelBackground: bg,
      actorBkg: bgElevated,
      actorBorder: borderStrong,
      actorTextColor: text,
      actorLineColor: textDim,
      signalColor: text,
      signalTextColor: text,
      labelBoxBkgColor: bgPanel,
      labelBoxBorderColor: borderStrong,
      labelTextColor: text,
      noteBkgColor: bgPanel,
      noteBorderColor: accent,
      noteTextColor: text,
      activationBkgColor: bgPanel,
      activationBorderColor: accent,
    },
  };
}

let mermaidLoadPromise = null;
let globalMermaidQueue = Promise.resolve();
let globalMermaidSeq = 0;
let initializedMermaidSig = null;

/** 按需动态加载 lib/mermaid-bundle.js：无 Mermaid 图表的文档零首屏开销。 */
export function loadMermaid() {
  if (typeof window !== 'undefined' && (window.__LAME_MERMAID__ || window.mermaid)) {
    return Promise.resolve(window.__LAME_MERMAID__ || window.mermaid);
  }
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'lib/mermaid-bundle.js';
    script.async = true;
    script.onload = () => {
      const m = window.__LAME_MERMAID__ || window.mermaid;
      if (m) resolve(m);
      else {
        mermaidLoadPromise = null;
        reject(new Error('Mermaid bundle loaded without global export'));
      }
    };
    script.onerror = () => {
      mermaidLoadPromise = null;
      reject(new Error('Failed to load lib/mermaid-bundle.js'));
    };
    document.head.appendChild(script);
  });
  return mermaidLoadPromise;
}

export function resetMermaidThemeCache() {
  initializedMermaidSig = null;
}

function ensureMermaidInit(mermaid, isDark, { force = false, forceLightPalette = false } = {}) {
  const resolved = readMermaidThemeVars(!!isDark, { forceLightPalette });
  if (!force && initializedMermaidSig === resolved.signature) return false;
  initializedMermaidSig = resolved.signature;
  mermaid.initialize({
    startOnLoad: false,
    theme: 'base',
    securityLevel: 'strict',
    fontFamily: resolved.fontFamily,
    flowchart: { htmlLabels: true, useMaxWidth: true },
    themeVariables: resolved.themeVariables,
  });
  return true;
}

/** 序列化 SVG 为独立可用的 data URL（补全 xmlns 与固有宽高，确保 Lightbox 缩放清晰）。 */
function serializeMermaidSvg(svgEl) {
  const clone = svgEl.cloneNode(true);
  if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  if (!clone.getAttribute('xmlns:xlink')) clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
  const vb = (clone.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  let w = vb.length === 4 && vb[2] > 0 ? vb[2] : 0;
  let h = vb.length === 4 && vb[3] > 0 ? vb[3] : 0;
  if (!w || !h) {
    const rect = svgEl.getBoundingClientRect();
    w = Math.ceil(rect.width) || 800;
    h = Math.ceil(rect.height) || 450;
  }
  clone.setAttribute('width', String(Math.ceil(w)));
  clone.setAttribute('height', String(Math.ceil(h)));
  clone.style.removeProperty('max-width');
  const svgText = new XMLSerializer().serializeToString(clone);
  const dataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
  return { svgText, dataUrl, width: w, height: h };
}

/** 规整 Mermaid SVG 尺寸：小图按自然尺寸居中显示（不再拉伸至 100% 变形），宽图按 max-width: 100% 等比收缩。 */
function normalizeMermaidSvg(container) {
  const svg = container.querySelector('svg');
  if (!svg) return null;
  const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
    svg.setAttribute('width', String(Math.ceil(vb[2])));
    svg.removeAttribute('height');
  }
  svg.style.maxWidth = '100%';
  svg.style.height = 'auto';
  container.classList.add('mermaid-zoomable');
  return svg;
}

function attachMermaidToolbar(container, source, onMermaidClick) {
  const svg = container.querySelector('svg');
  if (!svg) return;
  container.querySelectorAll('.mermaid-toolbar').forEach((n) => n.remove());

  const openZoom = () => {
    const { svgText, dataUrl } = serializeMermaidSvg(svg);
    if (typeof onMermaidClick === 'function') {
      onMermaidClick(dataUrl, { isSvg: true, svg: svgText, source });
    } else if (typeof openLightbox === 'function') {
      openLightbox(dataUrl, { isSvg: true });
    }
  };

  svg.addEventListener('click', (e) => {
    if (e.target.closest('a, .mermaid-toolbar')) return;
    e.preventDefault();
    e.stopPropagation();
    openZoom();
  });

  const bar = document.createElement('div');
  bar.className = 'mermaid-toolbar';

  const makeCopyBtn = (labelKey, fallbackLabel, getText) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mermaid-action-btn';
    const baseLabel = trOr(labelKey, fallbackLabel);
    btn.textContent = baseLabel;
    btn.title = baseLabel;
    let timer = null;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const txt = getText();
      if (!txt || !navigator.clipboard || !navigator.clipboard.writeText) return;
      navigator.clipboard.writeText(txt).then(() => {
        btn.classList.add('copied');
        btn.textContent = trOr('preview.copied', 'Copied');
        clearTimeout(timer);
        timer = setTimeout(() => {
          btn.classList.remove('copied');
          btn.textContent = trOr(labelKey, fallbackLabel);
        }, 1500);
      }).catch(() => {});
    });
    return btn;
  };

  bar.appendChild(makeCopyBtn('preview.copySvg', 'Copy SVG', () => serializeMermaidSvg(svg).svgText));
  bar.appendChild(makeCopyBtn('preview.copySource', 'Copy Source', () => source));

  const zoomBtn = document.createElement('button');
  zoomBtn.type = 'button';
  zoomBtn.className = 'mermaid-action-btn';
  const zoomLabel = trOr('preview.zoomDiagram', 'Zoom');
  zoomBtn.textContent = zoomLabel;
  zoomBtn.title = zoomLabel;
  zoomBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openZoom();
  });
  bar.appendChild(zoomBtn);

  container.appendChild(bar);
}

function renderMermaidError(container, err, source) {
  container.classList.remove('mermaid-zoomable');
  container.textContent = '';
  const box = document.createElement('div');
  box.className = 'mermaid-error';
  const prefix = trOr('preview.mermaidError', '图表渲染失败：');
  box.textContent = prefix + (err && err.message ? err.message : String(err || '')) + '\n\n' + source;
  container.appendChild(box);
}

function cleanupStrayMermaidDom(id) {
  const stray1 = document.getElementById('d' + id);
  if (stray1 && stray1.parentElement === document.body) stray1.remove();
  const stray2 = document.getElementById(id);
  if (stray2 && stray2.parentElement === document.body) stray2.remove();
}

/** 逐图隔离渲染 Mermaid：单张语法错绝不阻断其余合法图表，卸载/过期节点即时跳过。 */
async function executeMermaidJobs(jobs, { isDark, forceInit = false, forceLightPalette = false, onMermaidClick, addToolbar = true, shouldCancel } = {}) {
  if (!jobs || !jobs.length) return;
  let mermaid;
  try {
    mermaid = await loadMermaid();
  } catch (e) {
    if (shouldCancel && shouldCancel()) return;
    for (const { container, source } of jobs) {
      if (container.isConnected) renderMermaidError(container, e, source);
    }
    return;
  }

  const runStep = async () => {
    if (shouldCancel && shouldCancel()) return;
    // 先检查是否还有挂在文档树上的任务，避免对已被替换的 DOM 重复 init + render
    const activeJobs = jobs.filter((j) => j.container && j.container.isConnected);
    if (!activeJobs.length) return;
    ensureMermaidInit(mermaid, isDark, { force: forceInit, forceLightPalette });

    for (const { container, source } of activeJobs) {
      if (shouldCancel && shouldCancel()) return;
      if (!container.isConnected) continue;
      const id = `fm-m-${Date.now()}-${++globalMermaidSeq}`;
      try {
        const res = await mermaid.render(id, source);
        cleanupStrayMermaidDom(id);
        if (shouldCancel && shouldCancel()) return;
        if (!container.isConnected) continue;
        container.innerHTML = res.svg;
        if (typeof res.bindFunctions === 'function') {
          try { res.bindFunctions(container); } catch (_) {}
        }
        normalizeMermaidSvg(container);
        if (addToolbar) attachMermaidToolbar(container, source, onMermaidClick);
      } catch (err) {
        cleanupStrayMermaidDom(id);
        if (shouldCancel && shouldCancel()) return;
        if (!container.isConnected) continue;
        renderMermaidError(container, err, source);
      }
    }
  };

  const p = globalMermaidQueue.then(runStep, runStep);
  globalMermaidQueue = p.catch(() => {});
  await p;
}

/* ================================================================ 路径与资源解析 */

function fileUrlToLocalPath(url) {
  // file:///Users/a/b%20c.png → /Users/a/b c.png；file:///C:/a/b → C:\a\b
  const clean = String(url).split(/[?#]/)[0];
  let rest = clean.replace(/^file:\/\//i, '');
  if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
  rest = safeDecodeURIComponent(rest);
  if (/^\/[a-zA-Z]:[\\/]/.test(rest)) {
    return rest.slice(1).replace(/\//g, '\\');
  }
  return rest;
}

/** 路径规整（处理 ./、../、%20 解码、?query/#hash 剥离与 file://）：同时兼容 POSIX 与 Windows。 */
export function resolvePath(baseDir, rel) {
  if (!rel) return rel;
  const raw = String(rel).trim();
  if (!raw) return raw;
  if (/^(https?:|data:|asset:|blob:|mailto:|tel:|#)/i.test(raw)) return raw;
  if (/^file:\/\//i.test(raw)) return fileUrlToLocalPath(raw);

  // 剥离 ?query 与 #hash 并解码 percent-encoding（避免 my%20pic.png 二次编码成 %2520）
  const stripped = safeDecodeURIComponent(raw.split(/[?#]/)[0]);
  if (!stripped) return stripped;

  const base = baseDir || '';
  const isWin = /^[a-zA-Z]:[\\/]/.test(base) || base.includes('\\') || /^[a-zA-Z]:[\\/]/.test(stripped);
  const sep = isWin ? '\\' : '/';
  const normalized = stripped.replace(/\\/g, '/');

  // 已是绝对路径直接规整返回
  if (isWin ? /^[a-zA-Z]:/.test(normalized) : normalized.startsWith('/')) {
    return isWin ? normalized.replace(/\//g, '\\') : normalized;
  }

  // 未保存的无标题文档（baseDir 为空）：绝不错误拼接成根目录 `/foo.png`
  if (!base) return stripped;

  const parts = base.split(/[\\/]/).filter(Boolean);
  for (const seg of normalized.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      // Windows 盘符根不弹出
      if (isWin && parts.length <= 1) continue;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  if (isWin) {
    const root = parts.shift() || '';
    return root + sep + parts.join(sep);
  }
  return '/' + parts.join('/');
}

export function dirname(p) {
  if (!p) return '';
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i <= 0 ? '' : p.slice(0, i);
}

function isAbsoluteLocalPath(p) {
  return /^\/|^[a-zA-Z]:[\\/]/.test(String(p || ''));
}

export function resolveResourcesIn(container, baseDir = '') {
  if (!container) return;
  container.querySelectorAll('img').forEach((img) => {
    const src = (img.getAttribute('src') || '').trim();
    if (!src) return;
    if (/^(https?:|data:|asset:|blob:)/i.test(src)) return;

    if (/^file:\/\//i.test(src)) {
      const abs = fileUrlToLocalPath(src);
      if (abs) {
        img.setAttribute('src', convertFileSrc(abs));
        img.dataset.localPath = abs;
        img.loading = 'lazy';
      }
      return;
    }

    const abs = resolvePath(baseDir, src);
    // 无标题文档中的相对路径无法定位本地文件，保持原样避免误指向 `/`
    if (!abs || (!baseDir && !isAbsoluteLocalPath(abs))) return;
    img.setAttribute('src', convertFileSrc(abs));
    img.dataset.localPath = abs;
    img.loading = 'lazy';
  });

  container.querySelectorAll('a').forEach((a) => {
    const href = (a.getAttribute('href') || '').trim();
    if (!href) return;
    if (/^(https?:|mailto:|tel:)/i.test(href)) {
      a.dataset.external = '1';
      return;
    }
    if (href.startsWith('#')) return;

    const hashIdx = href.indexOf('#');
    const beforeHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
    const anchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : '';
    const pathOnly = beforeHash.split('?')[0];

    if (/\.(md|markdown|mdown|mkd)$/i.test(pathOnly)) {
      const resolved = resolvePath(baseDir, pathOnly);
      if (resolved && (baseDir || isAbsoluteLocalPath(resolved) || /^file:\/\//i.test(pathOnly))) {
        a.dataset.mdlink = resolved;
        if (anchor) a.dataset.mdanchor = anchor;
      }
      return;
    }

    // 非 .md 的本地/相对文件链接（如 ./report.pdf）：记录解析路径，点击时阻止 WebView 导航劫持
    const resolved = resolvePath(baseDir, beforeHash);
    if (resolved && (baseDir || isAbsoluteLocalPath(resolved) || /^file:\/\//i.test(beforeHash))) {
      a.dataset.relfile = resolved;
    }
  });
}

/* ================================================================ 共享后处理管线 */

export function renderMathIn(container) {
  if (!container) return;
  const katex = typeof window !== 'undefined' ? window.katex : null;
  if (!katex) return;
  // Pitfall #3: 直接调用 katex.render() 前必须剥离首尾 $$ / \[ \] 定界符，避免生成红色 .katex-error
  container.querySelectorAll('span.math-display').forEach((span) => {
    if (span.dataset.katexDone === '1') return;
    const raw = (span.textContent || '').trim();
    const latex = raw.replace(/^\$\$|\$\$$/g, '').replace(/^\\\[|\\\]$/g, '').trim();
    if (!latex) return;
    try {
      katex.render(latex, span, { displayMode: true, throwOnError: false, strict: 'ignore' });
      span.dataset.katexDone = '1';
    } catch (_) {
      span.textContent = latex;
    }
  });
  if (typeof window !== 'undefined' && window.renderMathInElement) {
    try {
      window.renderMathInElement(container, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '$', right: '$', display: false },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false },
        ],
        throwOnError: false,
        strict: 'ignore',
        ignoredClasses: ['katex-ignore', 'mermaid-container', 'code-lang', 'code-copy', 'fm-frontmatter'],
      });
    } catch (e) {
      console.warn('[math] 公式渲染失败', e);
    }
  }
}

function attachCodeCopyButton(pre, code) {
  if (!pre || pre.querySelector('.code-copy')) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'code-copy';
  const copyLabel = trOr('preview.copyCode', 'Copy');
  btn.setAttribute('aria-label', copyLabel);
  btn.title = copyLabel;
  btn.innerHTML = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-copy" /></svg><span class="code-copy-label">${escapeHTML(copyLabel)}</span>`;
  let resetTimer = null;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const raw = code.textContent || '';
    if (!navigator.clipboard || !navigator.clipboard.writeText) return;
    navigator.clipboard.writeText(raw).then(() => {
      const copiedLabel = trOr('preview.copied', 'Copied');
      const labelSpan = btn.querySelector('.code-copy-label');
      const useEl = btn.querySelector('use');
      btn.classList.add('copied');
      btn.setAttribute('aria-label', copiedLabel);
      btn.title = copiedLabel;
      if (labelSpan) labelSpan.textContent = copiedLabel;
      if (useEl) useEl.setAttribute('href', '#i-check');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        const freshCopy = trOr('preview.copyCode', 'Copy');
        btn.classList.remove('copied');
        btn.setAttribute('aria-label', freshCopy);
        btn.title = freshCopy;
        if (labelSpan) labelSpan.textContent = freshCopy;
        if (useEl) useEl.setAttribute('href', '#i-copy');
      }, 1600);
    }).catch(() => {});
  });
  pre.appendChild(btn);
}

/**
 * 语法高亮：仅对显式声明且已注册语言的代码块执行 highlight()，
 * 对无语言标注的普通围栏（```）直接跳过 highlightAuto，消除 280ms 同步卡顿与 stylus 误判。
 */
export function highlightCodeIn(container, { addLangBadge = false, addCopyButton = false } = {}) {
  if (!container) return;
  container.querySelectorAll('pre > code').forEach((code) => {
    const cls = Array.from(code.classList).find((c) => c.startsWith('language-'));
    if (cls === 'language-mermaid') return;
    const lang = cls ? cls.slice('language-'.length).toLowerCase() : '';
    if (!code.dataset.highlighted) {
      if (lang && hljs.getLanguage(lang)) {
        try {
          const res = hljs.highlight(code.textContent || '', { language: lang, ignoreIllegals: true });
          code.innerHTML = res.value;
          code.classList.add('hljs');
        } catch (_) {
          code.classList.add('hljs');
        }
      } else {
        code.classList.add('hljs');
      }
      code.dataset.highlighted = '1';
    }
    const pre = code.parentElement;
    if (pre && addLangBadge && lang && !pre.querySelector('.code-lang')) {
      const tag = document.createElement('span');
      tag.className = 'code-lang';
      tag.textContent = lang;
      pre.appendChild(tag);
    }
    if (pre && addCopyButton) attachCodeCopyButton(pre, code);
  });
}

export async function renderMermaidIn(container, opts = {}) {
  if (!container) return;
  const codes = Array.from(container.querySelectorAll('pre > code.language-mermaid'));
  if (!codes.length) return;

  const isDark = opts.isDark !== undefined
    ? !!opts.isDark
    : opts.theme !== undefined
      ? opts.theme === 'dark'
      : document.documentElement.dataset.mode === 'dark';
  const onMermaidClick = opts.onMermaidClick || opts.onImageClick || null;
  const jobs = [];

  codes.forEach((code, i) => {
    const pre = code.parentElement;
    const source = code.textContent || '';
    const box = document.createElement('div');
    box.className = 'mermaid-container';
    box.id = `fm-mermaid-${Date.now()}-${++globalMermaidSeq}-${i}`;
    box.dataset.mermaidSrc = source;
    // remarkSourceLine 把 data-source-line 挂在 <code> 上，优先读 pre 回退读 code
    const srcLine = (pre && (pre.getAttribute('data-source-line') || pre.getAttribute('data-src-line')))
      || code.getAttribute('data-source-line')
      || code.getAttribute('data-src-line');
    if (srcLine) box.setAttribute('data-source-line', srcLine);
    box.textContent = source;
    pre.replaceWith(box);
    jobs.push({ container: box, source });
  });

  await executeMermaidJobs(jobs, {
    isDark,
    forceInit: !!opts.forceInit,
    forceLightPalette: !!opts.forceLightPalette,
    onMermaidClick,
    addToolbar: opts.addToolbar !== false,
    shouldCancel: opts.shouldCancel,
  });
}

export async function refreshMermaidIn(container, opts = {}) {
  if (!container) return;
  const nodes = Array.from(container.querySelectorAll('.mermaid-container[data-mermaid-src]'));
  if (!nodes.length) return;

  const isDark = opts.isDark !== undefined
    ? !!opts.isDark
    : opts.theme !== undefined
      ? opts.theme === 'dark'
      : document.documentElement.dataset.mode === 'dark';
  const onMermaidClick = opts.onMermaidClick || opts.onImageClick || null;
  const jobs = nodes.map((box, i) => {
    const source = box.dataset.mermaidSrc || '';
    box.removeAttribute('data-processed');
    box.id = `fm-mermaid-${Date.now()}-${++globalMermaidSeq}-${i}`;
    return { container: box, source };
  });

  await executeMermaidJobs(jobs, {
    isDark,
    forceInit: opts.forceInit !== false,
    forceLightPalette: !!opts.forceLightPalette,
    onMermaidClick,
    addToolbar: opts.addToolbar !== false,
    shouldCancel: opts.shouldCancel,
  });
}

/**
 * 统一 Markdown 后处理入口（供分屏预览、即时预览 editor6.js、Agent 对话 chat.js 与导出共用）。
 * 同步完成 KaTeX + 代码高亮；Mermaid 仅在存在图表时按需异步加载并逐图隔离渲染。
 */
export async function postProcessMarkdown(container, options = {}) {
  if (!container) return;
  renderMathIn(container);
  highlightCodeIn(container, {
    addLangBadge: !!options.addLangBadge,
    addCopyButton: !!options.addCopyButton,
  });
  await renderMermaidIn(container, {
    isDark: options.isDark,
    theme: options.theme,
    forceInit: options.forceInit,
    forceLightPalette: options.forceLightPalette,
    onMermaidClick: options.onMermaidClick || options.onImageClick,
    addToolbar: options.addMermaidToolbar !== false,
    shouldCancel: options.shouldCancel,
  });
  if (typeof options.onComplete === 'function') {
    try { options.onComplete(); } catch (_) {}
  }
}

/** 提取干净标题文本：排除 KaTeX 重复的 .katex-mathml 文本（优先还原 TeX 源码注释）。 */
export function extractCleanHeadingText(headingEl) {
  if (!headingEl) return '';
  if (!headingEl.querySelector('.katex')) {
    return (headingEl.textContent || '').trim();
  }
  const clone = headingEl.cloneNode(true);
  clone.querySelectorAll('.katex').forEach((k) => {
    const ann = k.querySelector('annotation[encoding="application/x-tex"]');
    if (ann && ann.textContent) {
      k.replaceWith(document.createTextNode(ann.textContent.trim()));
    } else {
      k.querySelectorAll('.katex-mathml').forEach((m) => m.remove());
    }
  });
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}

// 挂载到 window，让即时预览（editor6.js）与 Agent 对话（chat.js）开箱即用
if (typeof window !== 'undefined') {
  window.hljs = hljs;
  window.__LAME_POST_PROCESS__ = postProcessMarkdown;
  window.__LAME_LOAD_MERMAID__ = loadMermaid;
}

/* ================================================================ 分屏预览实例 */

const LEAF_BLOCK_TAGS = new Set([
  'LI', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'DT', 'DD', 'PRE', 'DIV', 'BLOCKQUOTE', 'DETAILS', 'HR',
]);

export function createPreview({ el, scrollEl, prefs, onOpenFile, onTaskToggle, onImageClick, onJumpToLine }) {
  let renderToken = 0;
  let blocks = [];
  let currentDir = '';
  let themeRefreshQueued = false;

  // 光标位置标记层：绝对定位在预览内容上，pointer-events:none 不遮挡点击/选中/任务列表。
  const cursorMark = document.createElement('div');
  cursorMark.className = 'fm-cursor-mark hidden';
  cursorMark.innerHTML = '<span class="fm-cursor-mark-bar"></span>';
  el.appendChild(cursorMark);
  let markedLine = 0;

  let reindexRaf = 0;
  function scheduleReindex() {
    if (reindexRaf) return;
    reindexRaf = requestAnimationFrame(() => {
      reindexRaf = 0;
      indexBlocks();
      if (markedLine) highlightCursorLine(markedLine);
    });
  }

  // 图片异步加载完成或窗口/分屏拖拽改变宽度时自动刷新块坐标
  el.addEventListener('load', (e) => {
    if (e.target && e.target.tagName === 'IMG') scheduleReindex();
  }, true);
  el.addEventListener('error', (e) => {
    if (e.target && e.target.tagName === 'IMG') scheduleReindex();
  }, true);

  let ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => scheduleReindex());
    ro.observe(el);
  }

  function wireTaskLists() {
    el.querySelectorAll('input[type="checkbox"]').forEach((box) => {
      box.disabled = false;
      // 使用 change 事件：不阻止默认行为、不手动二次翻转，确保点击与键盘空格均准确同步源码
      box.addEventListener('change', () => {
        const host = box.closest('[data-source-line], [data-src-line]');
        const line = host ? parseInt(host.getAttribute('data-source-line') || host.getAttribute('data-src-line'), 10) : 0;
        if (onTaskToggle && line) onTaskToggle(line, !!box.checked);
      });
    });
  }

  // 双击预览块 → 跳转至对应源码行
  el.addEventListener('dblclick', (e) => {
    if (!onJumpToLine) return;
    if (e.target.closest('button, input, a, .code-copy, .mermaid-toolbar, summary')) return;
    const host = e.target.closest('[data-source-line], [data-src-line]');
    if (!host) return;
    const line = parseInt(host.getAttribute('data-source-line') || host.getAttribute('data-src-line'), 10);
    if (line > 0) onJumpToLine(line);
  });

  function indexBlocks() {
    const nodes = el.querySelectorAll('[data-source-line], [data-src-line]');
    blocks = [];
    const hostRect = el.getBoundingClientRect();
    const hasLayout = hostRect.width > 0 || hostRect.height > 0;
    const seen = new Set();

    nodes.forEach((node) => {
      if (node.classList.contains('fm-cursor-mark')) return;
      const line = parseInt(node.getAttribute('data-source-line') || node.getAttribute('data-src-line'), 10);
      if (!line || seen.has(node)) return;
      seen.add(node);
      let top = 0;
      if (hasLayout) {
        top = node.getBoundingClientRect().top - hostRect.top;
      } else {
        let cur = node;
        while (cur && cur !== el) {
          top += cur.offsetTop;
          cur = cur.offsetParent;
          if (cur === el) break;
        }
      }
      blocks.push({ line, top, el: node });
    });

    blocks.sort((a, b) => a.line - b.line || a.top - b.top);
    // 同一行去重：若内层同是块级叶节点（如 ul > li 或 blockquote > p），优先保留更精确的内层块，
    // 避免第 1 行高亮覆盖整个列表/表格容器。
    const dedup = [];
    for (const b of blocks) {
      if (dedup.length && dedup[dedup.length - 1].line === b.line) {
        const prev = dedup[dedup.length - 1];
        if (prev.el.contains(b.el) && LEAF_BLOCK_TAGS.has(b.el.tagName)) {
          dedup[dedup.length - 1] = b;
        }
        continue;
      }
      dedup.push(b);
    }
    blocks = dedup;
  }

  function findAnchorTarget(rawAnchor) {
    if (!rawAnchor) return null;
    const id = String(rawAnchor).replace(/^#/, '');
    if (!id) return null;
    const candidates = [id];
    const decoded = safeDecodeURIComponent(id);
    if (decoded !== id) candidates.push(decoded);
    for (const cand of candidates) {
      let target = el.querySelector(`[id="${CSS.escape(cand)}"]`);
      if (target) return target;
      target = el.querySelector(`[id="${CSS.escape('user-content-' + cand)}"]`);
      if (target) return target;
    }
    return null;
  }

  /** 按 getBoundingClientRect 相对 scrollEl 精确滚动至锚点（修复嵌套元素/脚注 offsetParent 归零问题）。 */
  function scrollToAnchor(rawAnchor) {
    const target = findAnchorTarget(rawAnchor);
    if (!target) return false;
    const scrollRect = scrollEl.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const nextTop = scrollEl.scrollTop + (targetRect.top - scrollRect.top) - 12;
    scrollEl.scrollTop = Math.max(0, nextTop);
    return true;
  }

  function refreshTheme() {
    if (themeRefreshQueued) return Promise.resolve();
    themeRefreshQueued = true;
    const scheduledToken = renderToken;
    // 合并同一 tick 内的重复刷新；若 render() 紧随其后触发，scheduledToken 失效即跳过（消除切主题三连渲染）
    return Promise.resolve().then(async () => {
      themeRefreshQueued = false;
      if (scheduledToken !== renderToken) return;
      const nodes = el.querySelectorAll('.mermaid-container[data-mermaid-src]');
      if (!nodes.length) {
        resetMermaidThemeCache();
        return;
      }
      const isDark = document.documentElement.dataset.mode === 'dark';
      await refreshMermaidIn(el, {
        isDark,
        forceInit: true,
        onMermaidClick: onImageClick,
        addToolbar: true,
        shouldCancel: () => scheduledToken !== renderToken,
      });
      if (scheduledToken === renderToken) {
        indexBlocks();
        if (markedLine) highlightCursorLine(markedLine);
      }
    });
  }

  /* -------------------------------------------------------------- 主渲染 */
  async function render(markdown, { docPath } = {}) {
    currentDir = dirname(docPath || '');
    const token = ++renderToken;
    let html = '';
    try {
      html = window.UnifiedRenderer.renderMarkdown(markdown || '', {
        softBreaks: !!prefs.softBreaks,
      });
    } catch (e) {
      console.error('[render] 渲染失败', e);
      html = `<pre>${escapeHTML(markdown || '')}</pre>`;
    }
    if (token !== renderToken) return;
    el.innerHTML = html;
    el.appendChild(cursorMark);

    resolveResourcesIn(el, currentDir);
    renderMathIn(el);
    highlightCodeIn(el, { addLangBadge: true, addCopyButton: true });
    wireTaskLists();
    indexBlocks();

    // mermaid 异步按需渲染（不阻塞大纲与同步首帧可用性）
    await renderMermaidIn(el, {
      isDark: document.documentElement.dataset.mode === 'dark',
      onMermaidClick: onImageClick,
      addToolbar: true,
      shouldCancel: () => token !== renderToken,
    });
    if (token === renderToken) {
      indexBlocks();
      if (markedLine) highlightCursorLine(markedLine);
    }
    return outline();
  }

  function outline() {
    return Array.from(el.querySelectorAll('h1, h2, h3, h4, h5, h6'))
      .filter((h) => !h.closest('.fm-frontmatter'))
      .map((h) => {
        const lineHost = h.hasAttribute('data-source-line') || h.hasAttribute('data-src-line')
          ? h
          : h.closest('[data-source-line], [data-src-line]');
        return {
          level: parseInt(h.tagName.slice(1), 10),
          text: extractCleanHeadingText(h),
          id: h.id || '',
          line: lineHost ? parseInt(lineHost.getAttribute('data-source-line') || lineHost.getAttribute('data-src-line') || '0', 10) : 0,
        };
      });
  }

  /* -------------------------------------------------------------- 滚动换算 */
  function blockAtLine(line) {
    if (!blocks.length) return null;
    let lo = 0;
    let hi = blocks.length - 1;
    let best = blocks[0];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (blocks[mid].line <= line) {
        best = blocks[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function nextBlock(block) {
    const idx = blocks.indexOf(block);
    return idx >= 0 && idx + 1 < blocks.length ? blocks[idx + 1] : null;
  }

  function syncFromLine(line, fraction) {
    const b = blockAtLine(line);
    if (!b) return;
    const nb = nextBlock(b);
    const lineSpan = nb ? nb.line - b.line : 1;
    const into = Math.max(0, Math.min(1, (line - b.line + fraction) / Math.max(1, lineSpan)));
    const topSpan = nb ? nb.top - b.top : 0;
    const target = b.top + topSpan * into;
    scrollEl.scrollTop = Math.max(0, target - 8);
  }

  /** 预览滚动 → 返回顶部源码行、下一块行号与块内比例，供反向滚动精确插值。 */
  function topLineInfo() {
    if (!blocks.length) return { line: 1, nextLine: 2, fraction: 0 };
    const y = scrollEl.scrollTop + 8;
    let cur = blocks[0];
    for (const b of blocks) {
      if (b.top <= y) cur = b;
      else break;
    }
    const nb = nextBlock(cur);
    const span = nb ? Math.max(1, nb.top - cur.top) : 1;
    const fraction = nb ? Math.max(0, Math.min(1, (y - cur.top) / span)) : 0;
    return {
      line: cur.line,
      nextLine: nb ? Math.max(cur.line + 1, nb.line) : cur.line + 1,
      fraction,
    };
  }

  function scrollToLine(line) {
    const b = blockAtLine(line);
    if (!b) return;
    scrollEl.scrollTop = Math.max(0, b.top - 8);
  }

  function highlightCursorLine(line) {
    markedLine = line || 0;
    const b = markedLine ? blockAtLine(markedLine) : null;
    if (!b || !b.el || !b.el.isConnected) {
      cursorMark.classList.add('hidden');
      return;
    }
    const hostRect = el.getBoundingClientRect();
    const blockRect = b.el.getBoundingClientRect();
    const top = blockRect.top - hostRect.top;
    const height = blockRect.height;
    if (!(height > 0)) {
      cursorMark.classList.add('hidden');
      return;
    }
    cursorMark.style.top = `${top}px`;
    cursorMark.style.height = `${height}px`;
    cursorMark.classList.remove('hidden');
  }

  return {
    el,
    scrollEl,
    render,
    outline,
    syncFromLine,
    topLineInfo,
    scrollToLine,
    scrollToAnchor,
    highlightCursorLine,
    refreshTheme,
    refreshMermaidTheme() {
      return refreshTheme();
    },
    destroy() {
      if (ro) ro.disconnect();
      if (reindexRaf) cancelAnimationFrame(reindexRaf);
    },
    handleClick(e) {
      if (e.target.closest('.code-copy, .mermaid-toolbar')) return false;
      const img = e.target.closest('img');
      if (img && onImageClick) {
        onImageClick(img.src);
        e.preventDefault();
        return true;
      }
      const a = e.target.closest('a');
      if (a) {
        const href = (a.getAttribute('href') || '').trim();
        if (a.dataset.external === '1' || /^(https?:|mailto:|tel:)/i.test(href)) {
          e.preventDefault();
          ipc.openPath(href).catch(() => {});
          return true;
        }
        if (a.dataset.mdlink && onOpenFile) {
          e.preventDefault();
          onOpenFile(a.dataset.mdlink, { line: 0, anchor: a.dataset.mdanchor || '' });
          return true;
        }
        if (href.startsWith('#')) {
          e.preventDefault();
          scrollToAnchor(href);
          return true;
        }
        // 非 .md 相对/本地链接：一律阻止 WebView 导航劫持，改为交由系统安全打开
        e.preventDefault();
        if (a.dataset.relfile) {
          ipc.openPath(a.dataset.relfile).catch(() => {});
        }
        return true;
      }
      return false;
    },
  };
}
