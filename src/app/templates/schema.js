// Core schema, variable extraction, rendering, and validation for LAME Document Templates.

export const TEMPLATE_CATEGORIES = ['all', 'work', 'tech', 'study', 'personal', 'custom'];

export const BUILTIN_TEMPLATE_VARS = ['title', 'date', 'datetime', 'weekday', 'workspace', 'filename'];

const ALLOWED_TEMPLATE_CATEGORIES = new Set(['work', 'tech', 'study', 'personal', 'custom']);
const BUILTIN_VAR_SET = new Set(BUILTIN_TEMPLATE_VARS);
const VAR_PATTERN = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*(?::([^{}\r\n]*?))?\s*\}\}/g;
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Splits Markdown text into fenced-code and normal segments while preserving exact line endings.
 */
function splitFencedSegments(text) {
  const parts = text.split(/(\r?\n)/);
  const segments = [];
  let fence = null;
  let buf = '';
  let bufFenced = false;

  const flush = () => {
    if (buf.length > 0) {
      segments.push({ text: buf, fenced: bufFenced });
      buf = '';
    }
  };

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const nl = parts[i + 1] ?? '';
    const chunk = line + nl;

    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      const isValidFence = open && !(open[1][0] === '`' && open[2].includes('`'));
      if (isValidFence) {
        flush();
        fence = { char: open[1][0], len: open[1].length };
        bufFenced = true;
        buf += chunk;
        continue;
      }
      if (bufFenced) {
        flush();
        bufFenced = false;
      }
      buf += chunk;
    } else {
      buf += chunk;
      const closeRe = fence.char === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const close = closeRe.exec(line);
      if (close && close[1].length >= fence.len) {
        flush();
        fence = null;
        bufFenced = false;
      }
    }
  }
  flush();
  return segments;
}

/**
 * Sanitizes a raw filename into a safe single-segment `.md` filename.
 */
export function sanitizeTemplateFilename(raw) {
  if (typeof raw !== 'string') return 'untitled.md';

  let cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\/\\:*?"<>|]/g, '');

  while (cleaned.includes('..')) {
    cleaned = cleaned.replace(/\.\./g, '');
  }

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  const hasMdExt = /\.md$/i.test(cleaned);
  let stem = hasMdExt ? cleaned.slice(0, -3) : cleaned;
  stem = stem.replace(/^[.\s]+|[.\s]+$/g, '');

  if (!stem || RESERVED_WIN_NAMES.test(stem)) {
    return 'untitled.md';
  }

  if (stem.length > 117) {
    stem = stem.slice(0, 117).trimEnd();
  }

  return `${stem}.md`;
}

/**
 * Extracts deduplicated template variables outside fenced code blocks.
 * Supports `{{varName}}` and `{{varName:default value}}`.
 */
export function extractTemplateVariables(content) {
  if (typeof content !== 'string' || !content) return [];

  const found = new Map();
  for (const seg of splitFencedSegments(content)) {
    if (seg.fenced) continue;
    VAR_PATTERN.lastIndex = 0;
    let match;
    while ((match = VAR_PATTERN.exec(seg.text)) !== null) {
      const name = match[1];
      const defaultValue = match[2] !== undefined ? match[2].trim() : '';
      if (!found.has(name)) {
        found.set(name, {
          name,
          defaultValue,
          builtin: BUILTIN_VAR_SET.has(name),
        });
      } else if (defaultValue && !found.get(name).defaultValue) {
        found.get(name).defaultValue = defaultValue;
      }
    }
  }
  return Array.from(found.values());
}

function buildBuiltinContext(values, ctx) {
  const safeValues = isPlainObject(values) ? values : {};
  const safeCtx = isPlainObject(ctx) ? ctx : {};

  const now = safeCtx.now instanceof Date && !Number.isNaN(safeCtx.now.getTime())
    ? safeCtx.now
    : new Date();
  const lang = String(safeCtx.lang || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';

  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());

  const defaults = {
    date: `${y}-${m}-${d}`,
    datetime: `${y}-${m}-${d} ${hh}:${mm}`,
    weekday: (lang === 'en' ? WEEKDAYS_EN : WEEKDAYS_ZH)[now.getDay()],
    workspace: typeof safeCtx.workspaceName === 'string' ? safeCtx.workspaceName.trim() : '',
    title: typeof safeCtx.title === 'string' ? safeCtx.title.trim() : '',
  };

  const resolved = {};
  for (const key of Object.keys(defaults)) {
    if (hasOwn(safeValues, key) && safeValues[key] !== undefined && safeValues[key] !== null) {
      const override = String(safeValues[key]);
      resolved[key] = override !== '' ? override : defaults[key];
    } else {
      resolved[key] = defaults[key];
    }
  }

  return { safeValues, safeCtx, resolved };
}

function resolveFilenamePattern(pattern, resolved, safeValues) {
  const rendered = pattern.replace(VAR_PATTERN, (_, name, rawDefault) => {
    const defVal = rawDefault !== undefined ? rawDefault.trim() : '';
    if (BUILTIN_VAR_SET.has(name)) {
      if (name === 'filename') return '';
      return resolved[name] || defVal || '';
    }
    if (hasOwn(safeValues, name) && safeValues[name] !== undefined && safeValues[name] !== null) {
      return String(safeValues[name]);
    }
    return defVal;
  });

  // Clean trailing/leading separators left behind by empty placeholders before sanitizing
  const compact = rendered
    .replace(/\.md$/i, '')
    .replace(/[-_\s]{2,}/g, '-')
    .replace(/^[-_\s]+|[-_\s]+$/g, '');

  return sanitizeTemplateFilename(compact);
}

/**
 * Renders a Markdown template with built-in and custom variables while preserving fenced code blocks verbatim.
 */
export function renderTemplate(content, values = {}, ctx = {}) {
  const source = typeof content === 'string' ? content : '';
  const { safeValues, safeCtx, resolved } = buildBuiltinContext(values, ctx);

  let suggestedFilename;
  if (hasOwn(safeValues, 'filename') && safeValues.filename !== undefined && safeValues.filename !== null && String(safeValues.filename).trim() !== '') {
    suggestedFilename = sanitizeTemplateFilename(String(safeValues.filename));
  } else if (typeof safeCtx.filename === 'string' && safeCtx.filename.trim() !== '') {
    suggestedFilename = resolveFilenamePattern(safeCtx.filename, resolved, safeValues);
  } else if (typeof safeCtx.defaultFileName === 'string' && safeCtx.defaultFileName.trim() !== '') {
    suggestedFilename = resolveFilenamePattern(safeCtx.defaultFileName, resolved, safeValues);
  } else if (resolved.title) {
    suggestedFilename = sanitizeTemplateFilename(resolved.title);
  } else {
    suggestedFilename = 'untitled.md';
  }

  const builtins = { ...resolved, filename: suggestedFilename };
  const missingSet = new Set();

  const renderedContent = splitFencedSegments(source)
    .map((seg) => {
      if (seg.fenced) return seg.text;
      return seg.text.replace(VAR_PATTERN, (_, name, rawDefault) => {
        const defVal = rawDefault !== undefined ? rawDefault.trim() : '';
        let out;
        if (BUILTIN_VAR_SET.has(name)) {
          out = builtins[name] || defVal || '';
        } else if (hasOwn(safeValues, name) && safeValues[name] !== undefined && safeValues[name] !== null) {
          out = String(safeValues[name]);
        } else {
          out = defVal;
        }
        if (out === '') {
          missingSet.add(name);
        }
        return out;
      });
    })
    .join('');

  return {
    content: renderedContent,
    suggestedFilename,
    missingVars: Array.from(missingSet),
  };
}

/**
 * Validates a template definition and returns `{ ok, value?, error? }`.
 */
export function validateTemplate(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Template must be an object' };
  }

  if (typeof raw.name !== 'string') {
    return { ok: false, error: 'Template name must be a string' };
  }
  const name = raw.name.trim();
  if (name.length < 1 || name.length > 40) {
    return { ok: false, error: 'Template name must be 1 to 40 characters' };
  }

  if (typeof raw.category !== 'string' || !ALLOWED_TEMPLATE_CATEGORIES.has(raw.category)) {
    return { ok: false, error: 'Template category must be one of work, tech, study, personal, custom' };
  }

  let description = '';
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') {
      return { ok: false, error: 'Template description must be a string' };
    }
    description = raw.description.trim();
    if (description.length > 160) {
      return { ok: false, error: 'Template description must be at most 160 characters' };
    }
  }

  let defaultFileName = '';
  if (raw.defaultFileName !== undefined && raw.defaultFileName !== null) {
    if (typeof raw.defaultFileName !== 'string') {
      return { ok: false, error: 'Template defaultFileName must be a string' };
    }
    if (/[\x00-\x1f\x7f]/.test(raw.defaultFileName)) {
      return { ok: false, error: 'Template defaultFileName contains control characters' };
    }
    defaultFileName = raw.defaultFileName.trim();
    if (defaultFileName.length > 80) {
      return { ok: false, error: 'Template defaultFileName must be at most 80 characters' };
    }
  }

  if (typeof raw.content !== 'string') {
    return { ok: false, error: 'Template content must be a string' };
  }
  if (raw.content.trim().length < 1 || raw.content.length > 50000) {
    return { ok: false, error: 'Template content must be 1 to 50000 characters' };
  }

  const tags = [];
  if (raw.tags !== undefined && raw.tags !== null) {
    if (!Array.isArray(raw.tags)) {
      return { ok: false, error: 'Template tags must be an array' };
    }
    if (raw.tags.length > 12) {
      return { ok: false, error: 'Template tags must have at most 12 items' };
    }
    const seen = new Set();
    for (const item of raw.tags) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'Each template tag must be a string' };
      }
      const tag = item.trim();
      if (tag.length < 1 || tag.length > 24) {
        return { ok: false, error: 'Each template tag must be 1 to 24 characters' };
      }
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tags.push(tag);
      }
    }
  }

  return {
    ok: true,
    value: {
      name,
      category: raw.category,
      description,
      defaultFileName,
      content: raw.content,
      tags,
    },
  };
}
