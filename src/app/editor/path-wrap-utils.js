// 路径规范化、选区定界符包裹、正则替换展开、文档相对链接与图片扩展名推导（纯逻辑，零浏览器/DOM 依赖）

/** 规范化文件系统路径：统一正斜杠、折叠重复斜杠、去尾部斜杠（保留根 / 或 C:/）。 */
export function normalizeFsPath(p, caseInsensitive = false) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/');
  const isUnc = s.startsWith('//');
  s = isUnc ? '//' + s.slice(2).replace(/\/+/g, '/') : s.replace(/\/+/g, '/');
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, '');
  }
  return caseInsensitive ? s.toLowerCase() : s;
}

/**
 * 精确判断 path 是否等于 base 或位于 base 目录内部（按路径分隔符边界匹配）。
 * 彻底杜绝 `/ws/docs/a.md`.startsWith(`/ws/doc`) 导致的目录前缀碰撞。
 */
export function isSameOrChildPath(path, base, caseInsensitive = false) {
  const a = normalizeFsPath(path, caseInsensitive);
  const b = normalizeFsPath(base, caseInsensitive);
  if (!a || !b) return false;
  if (a === b) return true;
  if (b === '/') return a.startsWith('/');
  if (b.endsWith('/')) return a.startsWith(b);
  return a.startsWith(b + '/');
}

/** 选区包裹定界符映射：选中文字后直接敲定界符自动首尾包裹并保留内部选区。 */
export const WRAP_DELIMITER_PAIRS = Object.freeze({
  '*': '*',
  '_': '_',
  '`': '`',
  '~': '~',
  '[': ']',
  '(': ')',
  '$': '$',
});

/** 计算单选区定界符包裹编辑（纯函数）。无选区或非支持字符返回 null。 */
export function computeWrapDelimiterEdit(docText, from, to, key) {
  if (typeof docText !== 'string') return null;
  if (typeof from !== 'number' || typeof to !== 'number' || to <= from) return null;
  if (from < 0 || to > docText.length) return null;
  if (!Object.prototype.hasOwnProperty.call(WRAP_DELIMITER_PAIRS, key)) return null;
  const open = key;
  const close = WRAP_DELIMITER_PAIRS[key];
  const selected = docText.slice(from, to);
  return {
    from,
    to,
    insert: open + selected + close,
    anchor: from + open.length,
    head: from + open.length + selected.length,
  };
}

/** 按 ECMAScript 规范展开正则替换模板中的 $$, $&, $`, $', $n, $<name>。 */
export function expandRegexReplacement(template, matchArr, fullText = '') {
  const rep = template == null ? '' : String(template);
  if (!rep.includes('$') || !matchArr) return rep;
  const matched = matchArr[0] || '';
  const idx = typeof matchArr.index === 'number' ? matchArr.index : 0;
  const groups = matchArr.groups || null;
  let out = '';
  for (let i = 0; i < rep.length; i++) {
    if (rep[i] !== '$' || i + 1 >= rep.length) {
      out += rep[i];
      continue;
    }
    const next = rep[i + 1];
    if (next === '$') {
      out += '$';
      i++;
    } else if (next === '&') {
      out += matched;
      i++;
    } else if (next === '`') {
      out += fullText.slice(0, idx);
      i++;
    } else if (next === "'") {
      out += fullText.slice(idx + matched.length);
      i++;
    } else if (next === '<' && groups) {
      const close = rep.indexOf('>', i + 2);
      if (close > i + 2) {
        const name = rep.slice(i + 2, close);
        out += groups[name] !== undefined ? groups[name] : '';
        i = close;
      } else {
        out += '$';
      }
    } else if (next >= '0' && next <= '9') {
      const two = i + 2 < rep.length && rep[i + 2] >= '0' && rep[i + 2] <= '9'
        ? parseInt(rep.slice(i + 1, i + 3), 10)
        : -1;
      const one = parseInt(next, 10);
      if (two > 0 && two < matchArr.length) {
        out += matchArr[two] !== undefined ? matchArr[two] : '';
        i += 2;
      } else if (one > 0 && one < matchArr.length) {
        out += matchArr[one] !== undefined ? matchArr[one] : '';
        i += 1;
      } else {
        out += '$';
      }
    } else {
      out += '$';
    }
  }
  return out;
}

export function docDirname(p) {
  if (!p) return '';
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (i === 0) return '/';
  return i < 0 ? '' : p.slice(0, i);
}

export function resolveDocLink(docPath, rel) {
  if (!rel) return rel;
  if (/^(https?:|data:|asset:|file:|blob:|mailto:|#)/i.test(rel)) return rel;
  const base = docDirname(docPath || '');
  const isWin = /^[a-zA-Z]:[\\/]/.test(base) || base.includes('\\');
  const sep = isWin ? '\\' : '/';
  const normalized = rel.replace(/\\/g, '/');
  if (isWin ? /^[a-zA-Z]:/.test(normalized) : normalized.startsWith('/')) return rel;
  const parts = base.split(/[\\/]/).filter(Boolean);
  for (const seg of normalized.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  if (isWin) {
    const root = parts.shift() || '';
    return root + sep + parts.join(sep);
  }
  return '/' + parts.join('/');
}

export function guessImageExt(file) {
  if (file && file.name && file.name.includes('.')) {
    const raw = file.name.split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (raw) return raw === 'jpeg' ? 'jpg' : raw;
  }
  const mime = (file && file.type) || '';
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
  };
  if (map[mime]) return map[mime];
  const m = mime.match(/^image\/([a-z0-9]+)/i);
  return m ? m[1].toLowerCase() : 'png';
}
