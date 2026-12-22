// Theme Studio：编辑区主题预设、背景画布与排版参数。
// 每套预设是一组 --ed-* token；应用时写到 documentElement 的 inline style，
// 覆盖 styles.css 里的默认值。未启用时编辑区完全沿用原有 --text/--bg 变量。

// 6 套预设的完整 token。value 均为合法 CSS 颜色。
// 分组：画布 / 正文 / 交互 / 结构 / 语法高亮
export const PRESETS = [
  {
    id: 'paper', nameEn: 'Paper', descEn: 'Warm white paper', name: '素笺', desc: '暖白宣纸 · 浅色', tone: 'light',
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
    id: 'ink', nameEn: 'Ink', descEn: 'Matte black', name: '墨砚', desc: '哑光玄墨 · 深色', tone: 'dark',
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
    id: 'sepia', nameEn: 'Sepia', descEn: 'Aged parchment', name: '古卷', desc: '书页暖褐 · 浅色', tone: 'light',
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
    id: 'forest', nameEn: 'Forest', descEn: 'Deep moss green', name: '松烟', desc: '深林苔影 · 深色', tone: 'dark',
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
    id: 'dusk', nameEn: 'Dusk', descEn: 'Soft violet', name: '暮岚', desc: '薄暮藤紫 · 深色', tone: 'dark',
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
    id: 'terminal', nameEn: 'Graphite', descEn: 'Minimal charcoal', name: '玄铁', desc: '石墨极简 · 深色', tone: 'dark',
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
  { id: 'solid', nameEn: 'Solid', descEn: 'Plain background', name: '纯色', desc: '零干扰' },
  { id: 'dot', nameEn: 'Dots', descEn: 'Fine dots', name: '点阵', desc: '细圆点' },
  { id: 'grid', nameEn: 'Grid', descEn: 'Faint squares', name: '网格', desc: '淡线方格' },
  { id: 'rule', nameEn: 'Ruled', descEn: 'Horizontal lines', name: '稿纸', desc: '横向行线' },
  { id: 'grain', nameEn: 'Grain', descEn: 'Paper texture', name: '纸纹', desc: '颗粒质感' },
];
