// 自定义配色方案：RGB/hex 批量解析、校验、持久化。
// 单一数据源，设置页导入后保存、主题应用时读取，都走这里。

const STORAGE_KEY = 'lame.color-schemes.v1';
const HEX6 = /^#?([0-9a-f]{6})$/i;
const HEX3 = /^#?([0-9a-f]{3})$/i;
const RGB = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*[\d.]+\s*)?\)$/i;
const TRIPLE = /^(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})$/;
const TRIPLE_SHAPE = /^\d{1,3}\s*[, ]\s*\d{1,3}\s*[, ]\s*\d{1,3}$/;
const RGB_SHAPE = /^rgba?\([^)]*\)$/i;

/** 解析单行输入，成功返回 { hex, r, g, b }，失败返回 { error }。 */
export function parseColor(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { error: '空值' };

  let m = s.match(HEX6);
  if (m) return toResult(parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16));

  m = s.match(HEX3);
  if (m) {
    const [r, g, b] = m[1].split('').map((c) => parseInt(c + c, 16));
    return toResult(r, g, b);
  }

  m = s.match(RGB);
  if (m) return toResult(+m[1], +m[2], +m[3]);

  m = s.match(TRIPLE);
  if (m) return toResult(+m[1], +m[2], +m[3]);

  return { error: `无法识别：「${s}」` };
}

function toResult(r, g, b) {
  if (![r, g, b].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return { error: `RGB 分量须为 0–255 的整数（收到 ${r}, ${g}, ${b}）` };
  }
  const hex = '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase();
  return { hex, r, g, b };
}

/**
 * 批量解析：支持换行、逗号、分号、制表符或空格分隔的一组颜色。
 * 同一 token 内允许 `rgb(1, 2, 3)` 这类自带空格/逗号的写法。
 * 返回 { colors: [{raw, hex, r, g, b}], errors: [{raw, error}], total }。
 */
export function parseColors(text) {
  const str = String(text == null ? '' : text);
  // 用分号与换行作为硬分隔；逗号仅在「不在 rgb() 括号内」时作为分隔
  const tokens = [];
  str.split(/[\n;]+/).forEach((line) => {
    const seg = line.trim();
    if (!seg) return;
    // 单一颜色结构（rgb(...) 或 数字三元组）整体解析，避免越界值被拆散后误判成 hex
    if (RGB_SHAPE.test(seg) || TRIPLE_SHAPE.test(seg)) {
      tokens.push(seg);
    } else if (!parseColor(seg).error) {
      tokens.push(seg);
    } else {
      splitTopLevel(line).forEach((t) => { if (t.trim()) tokens.push(t); });
    }
  });

  const colors = [];
  const errors = [];
  tokens.forEach((raw) => {
    const r = parseColor(raw);
    if (r.error) errors.push({ raw: raw.trim(), error: r.error });
    else colors.push({ raw: raw.trim(), hex: r.hex, r: r.r, g: r.g, b: r.b });
  });
  return { colors, errors, total: tokens.length };
}

/** 在 rgb() 之外的地方按逗号/空格切分，保留括号内的分隔符。 */
function splitTopLevel(line) {
  const out = [];
  let depth = 0;
  let buf = '';
  for (const ch of line) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ',' || ch === '\t' || ch === ' ')) {
      if (buf.trim()) out.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) out.push(buf);
  return out;
}

/** 从主色派生 hover 与 soft（强调色套装），供主题应用使用。 */
export function deriveAccent(hex) {
  const r = parseColor(hex);
  if (r.error) return null;
  const mix = (c) => Math.round(c * 0.82);
  return {
    accent: r.hex,
    hover: rgbHex(mix(r.r), mix(r.g), mix(r.b)),
    soft: `rgba(${r.r}, ${r.g}, ${r.b}, 0.14)`,
  };
}

function rgbHex(r, g, b) {
  return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function readAll() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return [];
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new TypeError('Expected a list of saved color schemes');
  return list;
}

export function listSchemes() { return readAll(); }
export function getScheme(id) { return readAll().find(s => s.id === id) ?? null; }

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (code, error) => ({ ok: false, scheme: null, code, error });

function cleanParams(raw) {
  if (raw == null) return null;
  if (!record(raw)) throw new TypeError('params');
  const out = {};
  function copy(source, target, key, valid) {
    if (!Object.hasOwn(source, key)) return;
    if (!valid(source[key])) throw new TypeError(key);
    target[key] = source[key];
  }
  const within = (min, max) => v => Number.isFinite(v) && v >= min && v <= max;
  copy(raw, out, 'canvas', v => ['solid', 'dot', 'grid', 'rule', 'grain'].includes(v));
  copy(raw, out, 'canvasStrength', within(0, 1));
  copy(raw, out, 'imageBlur', within(0, 20));
  copy(raw, out, 'imageOpacity', within(0, 1));
  copy(raw, out, 'imageSize', v => ['cover', 'contain', 'repeat'].includes(v));
  copy(raw, out, 'backgroundImage', v => v === null || (typeof v === 'string' &&
    /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(v)));
  if (Object.hasOwn(raw, 'typography')) {
    const t = raw.typography;
    if (!record(t)) throw new TypeError('typography');
    out.typography = {};
    copy(t, out.typography, 'lineHeight', within(1.3, 2.1));
    copy(t, out.typography, 'letterSpacing', within(-1, 3));
    copy(t, out.typography, 'maxWidth', within(0, 1200));
    copy(t, out.typography, 'cursorWidth', within(1, 4));
    copy(t, out.typography, 'activeLine', v => typeof v === 'boolean');
  }
  return out;
}

function persist(list, scheme) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch (error) {
    return failure('storage', error.message);
  }
  return { ok: true, scheme, error: null };
}

function save(list, previous, { name, colors, params, tone = null, roles = null }) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 40) {
    return failure('name', 'Theme names must contain 1–40 characters');
  }
  name = name.trim();
  if (list.some(s => s !== previous && s.name === name)) return failure('duplicate', 'Theme name already exists');
  if (!Array.isArray(colors) || !colors.length || colors.length > 24) {
    return failure('count', 'Expected 1–24 colors');
  }
  const clean = [];
  for (const item of colors) {
    const color = record(item) ? item.hex : item;
    if (typeof color !== 'string') return failure('color', 'Expected a color string');
    const parsed = parseColor(color);
    if (parsed.error) return failure('color', parsed.error);
    clean.push(parsed);
  }
  if (tone !== null && !['light', 'dark'].includes(tone)) return failure('tone', 'Invalid theme tone');
  if (roles !== null && !record(roles)) return failure('color', 'Invalid color roles');
  const normalized = roles ? {} : null;
  for (const key of ['bg', 'fg', 'accent']) {
    if (roles?.[key] == null) continue;
    const parsed = parseColor(roles[key]);
    if (typeof roles[key] !== 'string' || parsed.error) return failure('color', 'Invalid role ' + key);
    normalized[key] = parsed.hex;
  }
  let safeParams;
  try {
    safeParams = cleanParams(params);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return failure('params', error.message);
  }
  const scheme = {
    id: previous?.id ?? 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    createdAt: previous?.createdAt ?? Date.now(),
    name, colors: clean, tone, roles: normalized, params: safeParams,
  };
  if (previous) list[list.indexOf(previous)] = scheme;
  else list.push(scheme);
  return persist(list, scheme);
}

export function saveScheme(name, colors, params, opts = {}) {
  return save(readAll(), null, { name, colors, params, tone: opts?.tone, roles: opts?.roles });
}

export function updateScheme(id, changes) {
  const list = readAll();
  const previous = list.find(s => s.id === id);
  if (!previous) return failure('missing', 'Unknown theme');
  if (!record(changes)) return failure('format', 'Expected a theme object');
  return save(list, previous, { ...previous, ...changes });
}

export function renameScheme(id, name) { return updateScheme(id, { name }); }

export function deleteScheme(id) {
  const list = readAll();
  const index = list.findIndex(s => s.id === id);
  if (index < 0) return failure('missing', 'Unknown theme');
  const [removed] = list.splice(index, 1);
  return persist(list, removed);
}

export function importScheme(raw, defaultName = 'Imported theme') {
  let data = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch (error) {
      return failure('format', error.message);
    }
  }
  if (!record(data) || (data.type !== undefined && data.type !== 'color-scheme') ||
      (data.version !== undefined && data.version !== 1)) {
    return failure('format', 'Invalid theme file or unsupported version');
  }
  const list = readAll();
  const base = data.name === undefined ? defaultName : data.name;
  if (typeof base !== 'string' || !base.trim() || base.trim().length > 40) {
    return failure('name', 'Invalid imported theme name');
  }
  let name = base.trim();
  for (let n = 2; list.some(s => s.name === name); n++) {
    const suffix = ' (' + n + ')';
    name = base.trim().slice(0, 40 - suffix.length).trimEnd() + suffix;
  }
  return save(list, null, { ...data, name });
}

export function exportScheme(id, liveParams = null) {
  const scheme = getScheme(id);
  if (!scheme) return null;
  return {
    app: 'LAME', type: 'color-scheme', version: 1,
    name: scheme.name,
    tone: scheme.tone ?? null,
    roles: scheme.roles ?? null,
    colors: scheme.colors,
    params: cleanParams(liveParams ?? scheme.params),
    exportedAt: new Date().toISOString(),
  };
}
