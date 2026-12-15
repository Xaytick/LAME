// Theme Studio：编辑区主题预设、背景画布与排版参数。
// 每套预设是一组 --ed-* token；应用时写到 documentElement 的 inline style，
// 覆盖 styles.css 里的默认值。未启用时编辑区完全沿用原有 --text/--bg 变量。

// 6 套预设的完整 token。value 均为合法 CSS 颜色。
// 分组：画布 / 正文 / 交互 / 结构 / 语法高亮
export const PRESETS = [
  {
    id: 'paper', name: '素笺', desc: '暖白宣纸 · 浅色', tone: 'light',
    tokens: {
      '--ed-bg': '#FAF8F4', '--ed-fg': '#1F1E1C', '--ed-fg-muted': '#5C5851', '--ed-fg-faint': '#76726A',
      '--ed-accent': '#2B59C3', '--ed-selection': 'rgba(43, 89, 195, 0.14)', '--ed-cursor': '#2B59C3',
      '--ed-activeline': 'rgba(30, 26, 20, 0.032)', '--ed-border': '#E6E2DA', '--ed-quote-bg': '#F2EFE8',
      '--ed-code-bg': '#F2EFE8', '--ed-code-border': '#E4DFD5',
      '--ed-h': '#181715', '--ed-strong': '#141311', '--ed-em': '#2E2C28', '--ed-link': '#2B59C3',
      '--ed-quote': '#5C5851', '--ed-string': '#9F5316', '--ed-keyword': '#6B46C1',
      '--ed-number': '#1C7C54', '--ed-tag': '#1C7C54', '--ed-attribute': '#9F5316', '--ed-type': '#6B46C1',
    },
  },
  {
    id: 'ink', name: '墨砚', desc: '哑光玄墨 · 深色', tone: 'dark',
    tokens: {
      '--ed-bg': '#191C22', '--ed-fg': '#E8E6E1', '--ed-fg-muted': '#9CA0AA', '--ed-fg-faint': '#7D8290',
      '--ed-accent': '#739DF5', '--ed-selection': 'rgba(115, 157, 245, 0.20)', '--ed-cursor': '#739DF5',
      '--ed-activeline': 'rgba(255, 255, 255, 0.035)', '--ed-border': '#292E38', '--ed-quote-bg': '#1E222A',
      '--ed-code-bg': '#1E222A', '--ed-code-border': '#2C323E',
      '--ed-h': '#F3F1EC', '--ed-strong': '#FAF8F4', '--ed-em': '#DDDAD3', '--ed-link': '#739DF5',
      '--ed-quote': '#9CA0AA', '--ed-string': '#E3AE68', '--ed-keyword': '#BBA0F5',
      '--ed-number': '#68CFA1', '--ed-tag': '#68CFA1', '--ed-attribute': '#E3AE68', '--ed-type': '#BBA0F5',
    },
  },
  {
    id: 'sepia', name: '古卷', desc: '书页暖褐 · 浅色', tone: 'light',
    tokens: {
      '--ed-bg': '#F4EEE1', '--ed-fg': '#352B20', '--ed-fg-muted': '#746450', '--ed-fg-faint': '#8F7E68',
      '--ed-accent': '#9C562B', '--ed-selection': 'rgba(156, 86, 43, 0.16)', '--ed-cursor': '#9C562B',
      '--ed-activeline': 'rgba(100, 72, 36, 0.04)', '--ed-border': '#E0D5C0', '--ed-quote-bg': '#ECE3D0',
      '--ed-code-bg': '#EAE0CC', '--ed-code-border': '#D8CBB1',
      '--ed-h': '#292017', '--ed-strong': '#221A12', '--ed-em': '#3D3124', '--ed-link': '#9C562B',
      '--ed-quote': '#746450', '--ed-string': '#9A4D2A', '--ed-keyword': '#7C4668',
      '--ed-number': '#55723E', '--ed-tag': '#55723E', '--ed-attribute': '#9A4D2A', '--ed-type': '#7C4668',
    },
  },
  {
    id: 'forest', name: '松烟', desc: '深林苔影 · 深色', tone: 'dark',
    tokens: {
      '--ed-bg': '#141C18', '--ed-fg': '#E0EAE3', '--ed-fg-muted': '#91A89B', '--ed-fg-faint': '#738A7D',
      '--ed-accent': '#4BB88E', '--ed-selection': 'rgba(75, 184, 142, 0.20)', '--ed-cursor': '#4BB88E',
      '--ed-activeline': 'rgba(255, 255, 255, 0.036)', '--ed-border': '#24332B', '--ed-quote-bg': '#19241E',
      '--ed-code-bg': '#19241E', '--ed-code-border': '#283A30',
      '--ed-h': '#EDF5EF', '--ed-strong': '#F5FAF7', '--ed-em': '#D5E3D9', '--ed-link': '#4BB88E',
      '--ed-quote': '#91A89B', '--ed-string': '#AECB7E', '--ed-keyword': '#C4A2DC',
      '--ed-number': '#E0B87A', '--ed-tag': '#7FC9A5', '--ed-attribute': '#AECB7E', '--ed-type': '#C4A2DC',
    },
  },
  {
    id: 'dusk', name: '暮岚', desc: '薄暮藤紫 · 深色', tone: 'dark',
    tokens: {
      '--ed-bg': '#1A1826', '--ed-fg': '#E8E4F2', '--ed-fg-muted': '#9B95B5', '--ed-fg-faint': '#7E7799',
      '--ed-accent': '#A68BF0', '--ed-selection': 'rgba(166, 139, 240, 0.20)', '--ed-cursor': '#A68BF0',
      '--ed-activeline': 'rgba(255, 255, 255, 0.038)', '--ed-border': '#2D2842', '--ed-quote-bg': '#201D30',
      '--ed-code-bg': '#211E33', '--ed-code-border': '#342E4E',
      '--ed-h': '#F2EFFA', '--ed-strong': '#FAF8FF', '--ed-em': '#DDD7EC', '--ed-link': '#A68BF0',
      '--ed-quote': '#9B95B5', '--ed-string': '#E3AE68', '--ed-keyword': '#CAA6F7',
      '--ed-number': '#75D2B2', '--ed-tag': '#75D2B2', '--ed-attribute': '#E3AE68', '--ed-type': '#CAA6F7',
    },
  },
  {
    id: 'terminal', name: '玄铁', desc: '石墨极简 · 深色', tone: 'dark',
    tokens: {
      '--ed-bg': '#101317', '--ed-fg': '#E6EBF0', '--ed-fg-muted': '#8E97A4', '--ed-fg-faint': '#727B88',
      '--ed-accent': '#58A6FF', '--ed-selection': 'rgba(88, 166, 255, 0.22)', '--ed-cursor': '#58A6FF',
      '--ed-activeline': 'rgba(255, 255, 255, 0.036)', '--ed-border': '#222730', '--ed-quote-bg': '#161A21',
      '--ed-code-bg': '#151920', '--ed-code-border': '#2A303B',
      '--ed-h': '#F2F6FA', '--ed-strong': '#FFFFFF', '--ed-em': '#DCE3EA', '--ed-link': '#58A6FF',
      '--ed-quote': '#8E97A4', '--ed-string': '#A5D6FF', '--ed-keyword': '#F28B82',
      '--ed-number': '#79C0FF', '--ed-tag': '#7EE787', '--ed-attribute': '#A5D6FF', '--ed-type': '#FFA657',
    },
  },
];

// 全部 --ed-* 变量键：关闭 Theme Studio 时逐个移除，恢复 styles.css 默认值
export const ED_VAR_KEYS = [
  ...Object.keys(PRESETS[0].tokens),
  '--ed-canvas-image', '--ed-canvas-size', '--ed-canvas-position',
  '--ed-line-height', '--ed-letter-spacing', '--ed-max-width',
  '--ed-cursor-width', '--ed-active-line',
  '--ed-bg-image', '--ed-bg-opacity', '--ed-bg-blur', '--ed-bg-size', '--ed-bg-repeat',
  // 扩展槽位：仅自定义主题会写入，内置预设通过 CSS fallback 继承 --ed-h / --ed-keyword 等
  '--ed-h1', '--ed-h2', '--ed-h3', '--ed-h4', '--ed-h5', '--ed-h6',
  '--ed-code-fg', '--ed-builtin', '--ed-variable', '--ed-operator', '--ed-meta', '--ed-property',
];

// 全组件换色时覆盖的 UI 变量键（完整覆盖 5 层表面、边框、强调色、阴影、语义态与 Markdown 语法色）
export const UI_VAR_KEYS = [
  'color-scheme',
  '--bg', '--bg-app', '--bg-panel', '--bg-subtle', '--bg-elevated',
  '--bg-hover', '--bg-active',
  '--border', '--border-strong',
  '--text', '--text-dim', '--text-faint', '--text-muted',
  '--code-bg', '--code-border',
  '--accent', '--accent-solid', '--accent-hover', '--accent-soft', '--accent-strong',
  '--success', '--warning', '--danger', '--info',
  '--backdrop',
  '--shadow-xs', '--shadow-sm', '--shadow-card', '--shadow-pop', '--shadow-modal',
  '--shadow-btn-accent', '--shadow-btn-accent-hover', '--shadow-btn-ghost',
  '--mark', '--scroll-thumb',
  '--md-syntax', '--md-heading', '--md-strong', '--md-em', '--md-code', '--md-link', '--md-quote',
];

export const CANVASES = [
  { id: 'solid', name: '纯色', desc: '零干扰' },
  { id: 'dot', name: '点阵', desc: '细圆点' },
  { id: 'grid', name: '网格', desc: '淡线方格' },
  { id: 'rule', name: '稿纸', desc: '横向行线' },
  { id: 'grain', name: '纸纹', desc: '颗粒质感' },
];

// 单套主题的「外观参数」默认值：画布/背景图/排版。每个主题各存一份（按 theme id 索引）。
export const DEFAULT_THEME_PARAMS = {
  canvas: 'solid',         // 背景画布 id
  canvasStrength: 0.5,     // 纹理强度 0..1
  backgroundImage: null,   // 背景图 data URL（已压缩）
  imageOpacity: 0.35,      // 图片不透明度 0..1
  imageBlur: 0,            // 图片模糊度 0..20 px
  imageSize: 'cover',      // cover | contain | repeat
  typography: {
    lineHeight: 1.72,      // 编辑区行高
    letterSpacing: 0,      // 编辑区字距（px）
    maxWidth: 760,         // 正文最大宽度（px），0 表示不限
    activeLine: true,      // 当前行高亮
    cursorWidth: 2,        // 光标宽度（px）
  },
};

// 新版 theme：常驻生效，active 指向当前主题 id（内置预设或自定义 p 开头），
// params[themeId] 存该主题的外观参数（缺省时用 DEFAULT_THEME_PARAMS）。
export const DEFAULT_THEME = {
  active: 'ink',
  params: {},              // { [themeId]: Partial<DEFAULT_THEME_PARAMS> }
};

export function defaultParams() {
  return JSON.parse(JSON.stringify(DEFAULT_THEME_PARAMS));
}

/** 合并出某主题的完整参数：默认值 + 该主题的覆盖。 */
export function resolveParams(theme, id) {
  const base = defaultParams();
  const saved = (theme && theme.params && theme.params[id]) || {};
  return {
    ...base,
    ...saved,
    typography: { ...base.typography, ...(saved.typography || {}) },
  };
}

/** 相对亮度（0 黑 ~ 255 白），用于从颜色推断明暗基调。 */
export function luminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** WCAG 2.1 相对亮度（0..1）与对比度（1..21）。 */
function relLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const chan = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

export function contrastRatio(hexA, hexB) {
  const l1 = relLuminance(hexA);
  const l2 = relLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function normalizeHexColor(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m6 = s.match(/^#?([0-9a-f]{6})$/i);
  if (m6) return '#' + m6[1].toUpperCase();
  const m3 = s.match(/^#?([0-9a-f]{3})$/i);
  if (m3) return '#' + m3[1].split('').map((c) => c + c).join('').toUpperCase();
  return null;
}

/**
 * 从用户自然语言提示词中识别显式的浅色/深色主题意图。
 * 优先识别明确修饰“背景/底色/画布”的短语（避免“浅色背景，深蓝点缀”被“深蓝”误判）。
 * 返回 'light' | 'dark' | null。
 */
export function detectPromptTone(prompt) {
  const s = String(prompt || '').trim();
  if (!s) return null;

  // 1) 优先匹配明确指代背景/底色/画布的明暗描述
  const lightBgZh = /(?:浅色|亮色|白色|纯白|暖白|米白|米黄|奶白|象牙白|淡色|淡灰|浅灰|淡绿|淡蓝|淡粉|纸质|纸张|宣纸|羊皮纸|白|浅|亮|淡)[\s\u4e00-\u9fa5]{0,4}(?:背景|底色|画布|底)|(?:背景|底色|画布)(?:颜色)?[\s为是偏用成设改要]{0,4}(?:偏)?(?:浅|亮|白|淡|米|暖白|纸)/;
  const darkBgZh = /(?:深色|暗色|黑色|纯黑|炭黑|墨黑|深灰|暗黑|玄黑|午夜|黑|深|暗)[\s\u4e00-\u9fa5]{0,4}(?:背景|底色|画布|底)|(?:背景|底色|画布)(?:颜色)?[\s为是偏用成设改要]{0,4}(?:偏)?(?:深|暗|黑|夜)/;
  const lightBgEn = /\b(?:light|white|bright|ivory|cream|paper|pale|off-white|snow)\b[\w\s-]{0,16}\b(?:bg|background|canvas|surface|base|backdrop)\b|\b(?:bg|background|canvas|surface)\b[\w\s-]{0,12}\b(?:light|white|bright|ivory|cream|paper|pale)\b/i;
  const darkBgEn = /\b(?:dark|black|night|charcoal|obsidian|midnight|ebony)\b[\w\s-]{0,16}\b(?:bg|background|canvas|surface|base|backdrop)\b|\b(?:bg|background|canvas|surface)\b[\w\s-]{0,12}\b(?:dark|black|charcoal|obsidian|midnight)\b/i;

  const isLightBg = lightBgZh.test(s) || lightBgEn.test(s);
  const isDarkBg = darkBgZh.test(s) || darkBgEn.test(s);
  if (isLightBg && !isDarkBg) return 'light';
  if (isDarkBg && !isLightBg) return 'dark';

  // 2) 次优匹配整体主题基调词
  const lightTheme = /(?:浅色|亮色|日间|白天|护眼浅|纸感|宣纸|素雅白|极简白)|\b(?:light\s*(?:theme|mode|ui|palette)|day\s*mode)\b/i;
  const darkTheme = /(?:深色|暗色|夜间|暗黑|黑夜|赛博朋克|暗夜)|\b(?:dark\s*(?:theme|mode|ui|palette)|night\s*mode|cyberpunk)\b/i;
  const isLight = lightTheme.test(s);
  const isDark = darkTheme.test(s);
  if (isLight && !isDark) return 'light';
  if (isDark && !isLight) return 'dark';
  return null;
}

/** 校正背景色使其严格符合目标明暗基调，同时尽量保留用户要求的色相与氛围。 */
function ensureSurfaceForTone(rawBg, accentHex, dark) {
  const bg = normalizeHexColor(rawBg);
  if (!dark) {
    if (!bg) return mixHex('#FFFFFF', accentHex, 0.055);
    const lum = luminance(bg);
    if (lum >= 195) return bg;
    if (lum >= 140) return mixHex('#FFFFFF', bg, 0.28);
    // AI 忽略浅色要求返回了深背景：保留其极淡色相，强制转为浅色背景
    return mixHex('#FFFFFF', bg, 0.07);
  }
  if (!bg) return mixHex('#0A0C10', accentHex, 0.12);
  const lum = luminance(bg);
  if (lum <= 66) return bg;
  if (lum <= 120) return mixHex('#0B0D12', bg, 0.36);
  // AI 忽略深色要求返回了亮背景：强制转为深色背景
  return mixHex('#0B0D12', bg, 0.10);
}

/** 校正正文文字色使其在目标背景上满足 WCAG >= 5.5 对比度。 */
function ensureInkContrast(rawFg, bgHex, dark, accentHex) {
  const fg = normalizeHexColor(rawFg);
  if (fg && contrastRatio(bgHex, fg) >= 5.5) return fg;
  const fallback = dark ? mixHex('#E8ECF2', accentHex, 0.05) : mixHex('#1E2430', accentHex, 0.05);
  if (fg) {
    const nudged = mixHex(fg, dark ? '#F2F5FA' : '#141820', 0.65);
    if (contrastRatio(bgHex, nudged) >= 5.5) return nudged;
  }
  return fallback;
}

/**
 * 解析 AI 生成主题的回复（优先结构化 JSON，兼容旧版纯 hex 列表），
 * 并用 detectPromptTone 强约束用户明确指定的浅色/深色背景需求。
 */
export function parseAiThemeResponse(content, prompt = '') {
  const text = String(content || '').trim();
  const promptTone = detectPromptTone(prompt);

  let parsedObj = null;
  // 尝试剥离 markdown 代码块或前后杂文，提取 JSON 对象
  const stripped = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const candidate = JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsedObj = candidate;
      }
    } catch (_) {}
  }

  let tone = promptTone;
  let bg = null;
  let fg = null;
  let accent = null;
  const palette = [];

  if (parsedObj) {
    const rawTone = String(parsedObj.tone || parsedObj.mode || '').toLowerCase().trim();
    if (!tone && (rawTone === 'light' || rawTone === 'dark')) {
      tone = rawTone;
    }
    bg = normalizeHexColor(parsedObj.bg || parsedObj.background);
    fg = normalizeHexColor(parsedObj.fg || parsedObj.foreground || parsedObj.text);
    accent = normalizeHexColor(parsedObj.accent || parsedObj.primary);
    const arr = Array.isArray(parsedObj.palette)
      ? parsedObj.palette
      : (Array.isArray(parsedObj.colors) ? parsedObj.colors : []);
    for (const item of arr) {
      const h = normalizeHexColor(typeof item === 'string' ? item : item && item.hex);
      if (h) palette.push(h);
    }
  } else {
    // 兼容旧格式：逐行提取 hex
    const hexes = text.match(/#[\da-fA-F]{6}\b|#[\da-fA-F]{3}\b/g) || [];
    for (const raw of hexes) {
      const h = normalizeHexColor(raw);
      if (h) palette.push(h);
    }
  }

  // 去重构建颜色清单：确保主强调色 accent 在 colors[0]
  const unique = [];
  const pushUnique = (h) => {
    if (h && !unique.includes(h)) unique.push(h);
  };
  if (accent) pushUnique(accent);
  for (const h of palette) pushUnique(h);

  // 若旧格式把极亮/极暗背景放进了第 0 项，尝试识别分离
  if (!parsedObj && unique.length >= 2) {
    const firstLum = luminance(unique[0]);
    if (promptTone === 'light' && firstLum >= 205) {
      bg = unique.shift();
    } else if (promptTone === 'dark' && firstLum <= 55) {
      bg = unique.shift();
    }
  }

  if (!unique.length && bg) unique.push(bg);
  if (!unique.length) return null;

  accent = accent || unique[0];
  if (!tone) {
    if (bg) tone = luminance(bg) < 128 ? 'dark' : 'light';
    else tone = luminance(accent) < 128 ? 'dark' : 'light';
  }

  const dark = tone === 'dark';
  const safeBg = ensureSurfaceForTone(bg, accent, dark);
  const safeFg = ensureInkContrast(fg, safeBg, dark, accent);
  const safeAccent = readable(accent, dark);

  // 合并成供色板编辑框展示的 5-8 个强调/语法色（不含纯底色，以免旧色板逻辑混淆）
  const colors = [safeAccent];
  for (const h of unique) {
    if (h !== safeBg && h !== safeFg && !colors.includes(h)) colors.push(h);
  }
  if (colors.length < 2 && unique.length) {
    for (const h of unique) {
      if (!colors.includes(h)) colors.push(h);
    }
  }

  return {
    tone,
    roles: { bg: safeBg, fg: safeFg, accent: safeAccent },
    colors: colors.slice(0, 8),
  };
}

/**
 * 把颜色校正到当前主题的可读范围：深色主题下提亮过暗色，浅色主题下压暗过亮色，
 * 避免生成的颜色用作正文/标题/语法色时糊在同色背景里。
 */
function readable(hex, dark) {
  const lum = luminance(hex);
  if (dark && lum < 96) return mixHex(hex, '#FFFFFF', 0.42);
  if (!dark && lum > 172) return mixHex(hex, '#000000', 0.34);
  return hex;
}

export function tokensFromColors(colors, tone, roles = null) {
  const list = (colors || []).map((c) => (typeof c === 'string' ? c : c && c.hex)).filter(Boolean);
  if (!list.length) return null;
  const hex = (i, fb) => (list[i] || fb).toUpperCase();
  const rawAccent = normalizeHexColor(roles && roles.accent) || hex(0, '#5C92F7');
  const dark = tone
    ? tone === 'dark'
    : (roles && roles.bg ? luminance(roles.bg) < 128 : luminance(rawAccent) < 128);
  const accent = readable(rawAccent, dark);

  // 若提供显式 roles.bg / roles.fg（来自 AI 结构化解析），严格按用户请求的明暗基调与色相生成，
  // 并兜底校验对比度；否则沿用主色轻染画布的派生方案。
  const bg = roles && roles.bg
    ? ensureSurfaceForTone(roles.bg, accent, dark)
    : mixHex(dark ? '#080A0C' : '#FFFFFF', accent, dark ? 0.13 : 0.055);
  const fg = roles && roles.fg
    ? ensureInkContrast(roles.fg, bg, dark, accent)
    : mixHex(dark ? '#E8ECF2' : '#202634', accent, dark ? 0.05 : 0.04);
  const border = mixHex(bg, dark ? '#FFFFFF' : '#000000', dark ? 0.14 : 0.11);
  const quoteBg = mixHex(bg, accent, dark ? 0.10 : 0.055);
  const codeBg = mixHex(bg, dark ? '#FFFFFF' : '#000000', dark ? 0.06 : 0.04);
  const codeBorder = mixHex(border, accent, 0.14);

  const muted = mixHex(fg, bg, dark ? 0.32 : 0.34);
  const faint = mixHex(fg, bg, dark ? 0.54 : 0.56);

  // 取色：按序使用生成颜色，做可读性校正；不足时回落到主色派生。
  // 颜色数量多于槽位时按序取用，少于槽位时循环复用（mod），让每个生成色都尽量出现。
  const n = list.length;
  const pick = (i, fbDark, fbLight) => {
    const v = i < n ? list[i] : (n > 1 ? list[1 + (i % (n - 1))] : (dark ? fbDark : fbLight));
    return readable((v || (dark ? fbDark : fbLight)).toUpperCase(), dark);
  };
  // 标题分级：h1 用主色，h2~h6 依次用后续生成色（不足时回落到主色→前景渐变）
  const heading = (i) => {
    if (i === 1) return accent;
    if (i - 1 < n) return readable(hex(i - 1, accent), dark);
    return mixHex(fg, accent, 0.5 - (i - n) * 0.08);
  };

  return {
    '--ed-bg': bg,
    '--ed-fg': fg,
    '--ed-fg-muted': muted,
    '--ed-fg-faint': faint,
    '--ed-accent': accent,
    '--ed-selection': rgba(accent, dark ? 0.24 : 0.16),
    '--ed-cursor': accent,
    '--ed-activeline': rgba(accent, dark ? 0.048 : 0.036),
    '--ed-border': border,
    '--ed-quote-bg': quoteBg,
    '--ed-code-bg': codeBg,
    '--ed-code-border': codeBorder,
    // 标题分级（h1~h6 各自取色，颜色够时各不相同）
    '--ed-h': heading(1),
    '--ed-h1': heading(1),
    '--ed-h2': heading(2),
    '--ed-h3': heading(3),
    '--ed-h4': heading(4),
    '--ed-h5': heading(5),
    '--ed-h6': heading(6),
    '--ed-strong': pick(n > 1 ? 1 : 0, '#FFFFFF', '#111827'),
    '--ed-em': pick(n > 2 ? 2 : 0, '#E4E8EF', '#374151'),
    '--ed-link': accent,
    '--ed-quote': muted,
    // 行内代码文字色：用生成色中较显眼的一个
    '--ed-code-fg': pick(n > 3 ? 3 : 1, '#E0A75F', '#B45309'),
    // 语法高亮槽位（比原来多出 builtin/variable/operator/meta/property）
    '--ed-string': pick(1, '#E0A75F', '#B45309'),
    '--ed-keyword': pick(2, '#B79BF5', '#7C3AED'),
    '--ed-number': pick(3, '#6CD3A5', '#0F8A5F'),
    '--ed-tag': pick(4, '#6CD3A5', '#0F8A5F'),
    '--ed-attribute': pick(5, '#E0A75F', '#B45309'),
    '--ed-type': pick(6, '#B79BF5', '#7C3AED'),
    '--ed-builtin': pick(7, '#6CD3A5', '#0F8A5F'),
    '--ed-variable': pick(n > 4 ? 4 : 2, '#E4E8EF', '#374151'),
    '--ed-operator': pick(n > 5 ? 5 : 3, '#9AA5B5', '#4B5563'),
    '--ed-meta': pick(n > 6 ? 6 : 4, '#9AA5B5', '#6B7280'),
    '--ed-property': pick(n > 2 ? 2 : 1, '#B79BF5', '#7C3AED'),
  };
}

export function getPreset(id) {
  return PRESETS.find((p) => p.id === id) || null;
}

/** 把 hex（#RRGGBB）转成 rgb 三元组字符串，用于构造带透明度的纹理。 */
function hexToRgb(hex) {
  const m = String(hex || '').match(/^#?([0-9a-f]{6})$/i);
  if (!m) return { r: 255, g: 255, b: 255, str: '255, 255, 255' };
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return { r, g, b, str: `${r}, ${g}, ${b}` };
}

/** 两色按 t 混合（t=0 取 a，t=1 取 b），返回 hex。 */
function mixHex(a, b, t) {
  const ca = hexToRgb(a), cb = hexToRgb(b);
  const c = (x, y) => Math.round(x + (y - x) * t).toString(16).padStart(2, '0');
  return '#' + c(ca.r, cb.r) + c(ca.g, cb.g) + c(ca.b, cb.b);
}

/** rgb 三元组转 rgba 字符串。 */
function rgba(hex, alpha) {
  return `rgba(${hexToRgb(hex).str}, ${alpha})`;
}

/**
 * 从预设派生整站 UI 配色变量，让标题栏/侧栏/状态栏/Agent 面板/弹窗全部跟随预设。
 * 深色预设让整个应用变深色——data-mode 由 main.js 据 preset.tone 强制切换，
 * 这里再叠加预设自身的色相，实现「整个界面换色」。
 */
function deriveUiVars(T, dark) {
  const bg = T['--ed-bg'];
  const fg = T['--ed-fg'];
  const dim = T['--ed-fg-muted'];
  const faint = T['--ed-fg-faint'];
  const accent = T['--ed-accent'];
  const accentSolid = dark ? mixHex(accent, '#000000', 0.24) : accent;

  return {
    'color-scheme': dark ? 'dark' : 'light',
    '--bg': bg,
    '--bg-app': mixHex(bg, dark ? '#000000' : '#A69F93', dark ? 0.38 : 0.09),
    '--bg-panel': mixHex(bg, dark ? '#000000' : '#B0A89B', dark ? 0.20 : 0.045),
    '--bg-subtle': mixHex(bg, dark ? '#000000' : '#A8A092', dark ? 0.28 : 0.10),
    '--bg-elevated': dark ? mixHex(bg, '#FFFFFF', 0.048) : mixHex(bg, '#FFFFFF', 0.82),
    '--bg-hover': rgba(fg, dark ? 0.055 : 0.048),
    '--bg-active': rgba(fg, dark ? 0.095 : 0.082),
    '--border': rgba(fg, dark ? 0.082 : 0.085),
    '--border-strong': rgba(fg, dark ? 0.15 : 0.15),
    '--text': fg,
    '--text-dim': dim,
    '--text-faint': faint,
    '--text-muted': dim,
    '--code-bg': T['--ed-code-bg'],
    '--code-border': rgba(fg, dark ? 0.085 : 0.09),
    '--accent': accent,
    '--accent-solid': accentSolid,
    '--accent-hover': mixHex(accentSolid, dark ? '#FFFFFF' : '#000000', dark ? 0.14 : 0.14),
    '--accent-soft': rgba(accent, dark ? 0.14 : 0.10),
    '--accent-strong': rgba(accent, dark ? 0.24 : 0.18),
    '--success': dark ? '#52C794' : '#1C7C54',
    '--warning': dark ? '#E6A34C' : '#B36210',
    '--danger': dark ? '#F06A6E' : '#C93B3F',
    '--info': accent,
    '--backdrop': dark ? 'rgba(4, 6, 10, 0.56)' : 'rgba(20, 18, 14, 0.28)',
    '--shadow-xs': dark
      ? '0 1px 2px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.04)'
      : '0 1px 2px rgba(24, 20, 14, 0.045)',
    '--shadow-sm': dark
      ? '0 3px 10px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.05)'
      : '0 2px 6px rgba(24, 20, 14, 0.06), 0 1px 2px rgba(24, 20, 14, 0.04)',
    '--shadow-card': dark
      ? '0 6px 18px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.05)'
      : '0 4px 12px rgba(24, 20, 14, 0.065), 0 1px 2px rgba(24, 20, 14, 0.04)',
    '--shadow-pop': dark
      ? '0 20px 52px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 0 0 1px rgba(255, 255, 255, 0.08)'
      : '0 18px 44px rgba(24, 20, 14, 0.13), 0 4px 12px rgba(24, 20, 14, 0.06), 0 0 0 1px rgba(30, 26, 20, 0.07)',
    '--shadow-modal': dark
      ? '0 24px 64px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 0 0 1px rgba(255, 255, 255, 0.09)'
      : '0 22px 56px rgba(24, 20, 14, 0.16), 0 6px 16px rgba(24, 20, 14, 0.07), 0 0 0 1px rgba(30, 26, 20, 0.08)',
    '--shadow-btn-accent': dark
      ? '0 1px 2px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.16)'
      : '0 1px 2px rgba(24, 20, 14, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.20)',
    '--shadow-btn-accent-hover': dark
      ? `0 4px 14px ${rgba(accentSolid, 0.42)}, inset 0 1px 0 rgba(255, 255, 255, 0.22)`
      : `0 4px 12px ${rgba(accentSolid, 0.30)}, inset 0 1px 0 rgba(255, 255, 255, 0.24)`,
    '--shadow-btn-ghost': dark
      ? '0 1px 2px rgba(0, 0, 0, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.045)'
      : '0 1px 2px rgba(24, 20, 14, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.85)',
    '--mark': dark ? 'rgba(217, 155, 48, 0.32)' : 'rgba(235, 179, 52, 0.34)',
    '--scroll-thumb': rgba(fg, dark ? 0.16 : 0.15),
    '--md-syntax': rgba(fg, dark ? 0.36 : 0.38),
    '--md-heading': T['--ed-h'] || fg,
    '--md-strong': T['--ed-strong'] || fg,
    '--md-em': T['--ed-em'] || dim,
    '--md-code': T['--ed-code-fg'] || T['--ed-string'] || accent,
    '--md-link': T['--ed-link'] || accent,
    '--md-quote': T['--ed-quote'] || dim,
  };
}

/** 生成画布纹理的 CSS background-image 值；solid 返回 'none'。 */
export function canvasImage(canvasId, hex, strength) {
  const rgb = hexToRgb(hex).str;
  const s = Math.max(0, Math.min(1, Number(strength) || 0));
  const alpha = (a) => (a * s).toFixed(3);
  switch (canvasId) {
    case 'dot':
      return `radial-gradient(rgba(${rgb}, ${alpha(0.28)}) 1px, transparent 1px)`;
    case 'grid':
      return `linear-gradient(rgba(${rgb}, ${alpha(0.16)}) 1px, transparent 1px), linear-gradient(90deg, rgba(${rgb}, ${alpha(0.16)}) 1px, transparent 1px)`;
    case 'rule':
      return `repeating-linear-gradient(transparent, transparent 27px, rgba(${rgb}, ${alpha(0.2)}) 27px, rgba(${rgb}, ${alpha(0.2)}) 28px)`;
    case 'grain':
      return `radial-gradient(rgba(${rgb}, ${alpha(0.12)}) 0.5px, transparent 0.5px), radial-gradient(rgba(${rgb}, ${alpha(0.09)}) 0.5px, transparent 0.5px)`;
    default:
      return 'none';
  }
}

/** 生成画布纹理的 background-size（与 canvasImage 配套）。 */
export function canvasSize(canvasId) {
  switch (canvasId) {
    case 'dot': return '20px 20px';
    case 'grid': return '22px 22px';
    case 'rule': return 'auto';
    case 'grain': return '7px 7px, 11px 11px';
    default: return 'auto';
  }
}

/** 把主题配置 + 当前明暗模式，转换成要写入 documentElement 的 CSS 变量映射。 */
/**
 * 由主题的 token + 外观参数生成要写入 documentElement 的 CSS 变量。
 * tokens 可来自内置预设，或由 tokensFromColors 从自定义配色派生。
 */
export function themeVars(tokens, tone, params) {
  if (!tokens) return {};
  const p = params || defaultParams();
  const dark = tone === 'dark';
  const vars = {};
  Object.entries(tokens).forEach(([k, v]) => { vars[k] = v; });
  // 全组件换色：把 UI 变量也覆盖成主题色板
  Object.assign(vars, deriveUiVars(tokens, dark));

  const fg = tokens['--ed-fg'];
  const isGrain = p.canvas === 'grain';
  vars['--ed-canvas-image'] = canvasImage(p.canvas, fg, p.canvasStrength);
  vars['--ed-canvas-size'] = canvasSize(p.canvas);
  vars['--ed-canvas-position'] = isGrain ? '0 0, 3px 4px' : '0 0';

  const t = p.typography || defaultParams().typography;
  vars['--ed-line-height'] = String(t.lineHeight);
  vars['--ed-letter-spacing'] = `${t.letterSpacing}px`;
  vars['--ed-max-width'] = t.maxWidth ? `${t.maxWidth}px` : 'none';
  vars['--ed-cursor-width'] = `${t.cursorWidth}px`;
  vars['--ed-active-line'] = t.activeLine ? tokens['--ed-activeline'] : 'transparent';

  // 背景图片层：仅在配置了图片时输出有效值，否则 opacity=0 隐藏
  const dataUrl = p.backgroundImage;
  vars['--ed-bg-image'] = dataUrl ? `url("${dataUrl}")` : 'none';
  vars['--ed-bg-opacity'] = dataUrl ? String(Math.max(0, Math.min(1, Number(p.imageOpacity) || 0))) : '0';
  vars['--ed-bg-blur'] = `${Math.max(0, Math.min(20, Number(p.imageBlur) || 0))}px`;
  const size = p.imageSize || 'cover';
  vars['--ed-bg-size'] = size === 'repeat' ? 'auto' : size;
  vars['--ed-bg-repeat'] = size === 'repeat' ? 'repeat' : 'no-repeat';
  return vars;
}
