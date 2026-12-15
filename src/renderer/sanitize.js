const { visit } = require('unist-util-visit');

// rehype-sanitize v6 导出 default (插件函数) 与命名导出 defaultSchema。
// 必须显式读取 rs.defaultSchema，否则 AST 级净化会静默跳过。
let rehypeSanitize = null;
let rehypeSanitizeDefaultSchema = null;
try {
  const rs = require('rehype-sanitize');
  rehypeSanitize = rs.default || rs;
  rehypeSanitizeDefaultSchema = rs.defaultSchema || (rehypeSanitize && rehypeSanitize.defaultSchema) || null;
} catch (_) {
  rehypeSanitize = null;
  rehypeSanitizeDefaultSchema = null;
}

// ---- shared low-level helpers ----

let _phSeq = 0;

function nextPlaceholderToken() {
  return 'fm' + (++_phSeq);
}

/**
 * CommonMark 围栏行识别：支持 ``` 与 ~~~，返回 { char, len, info, isCloseCandidate } 或 null。
 */
function parseFenceLine(line) {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const ch = m[1][0];
  const len = m[1].length;
  const info = m[2];
  // CommonMark: backtick fence info string cannot contain backticks
  if (ch === '`' && info.includes('`')) return null;
  return { char: ch, len, info, isCloseCandidate: info.trim() === '' };
}

function escapeHTML(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function decodeHtmlEntities(s) {
  // 把数学块 / 脚注引用里经 rehype-stringify 编码的命名与数字实体（&lt; / &#x26; / &#x3C; 等）
  // 还原成真实字符，避免 &lt; 被二次转义或 [^a&b] 查表失败。
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, '\u00A0');
}

/** 引号感知的 HTML 标签结束扫描器，避免 <div title="a>b" onclick="..."> 被提前截断。 */
function findTagEnd(html, start) {
  let quote = '';
  const len = html.length;
  for (let i = start + 1; i < len; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

// ---- HTML / URL / CSS sanitization ----

function decodeHtmlEntitiesForSecurity(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&colon;/gi, ':')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'");
}

function isDangerousUrl(rawVal, tagName, attrName) {
  if (rawVal == null) return false;
  const decoded = decodeHtmlEntitiesForSecurity(rawVal);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (/^(?:javascript|vbscript|livescript|mocha):/.test(compact)) return true;
  if (compact.startsWith('data:')) {
    // 仅允许 <img> 的 src 携带安全位图 base64 data URL，严格拦截 data:text/html 与 data:image/svg+xml
    if (tagName === 'img' && attrName === 'src') {
      return !/^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,[a-z0-9+/=\s]+$/i.test(decoded.trim());
    }
    return true;
  }
  return false;
}

const BODY_STRIP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'textarea', 'xmp', 'title',
]);
const DANGEROUS_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'textarea', 'select', 'button',
  'link', 'meta', 'base', 'noscript', 'template', 'applet', 'frame', 'frameset', 'xmp',
]);
const URL_ATTRS = new Set([
  'href', 'src', 'xlink:href', 'action', 'formaction', 'cite', 'longdesc', 'poster', 'data',
]);

function sanitizeHTML(html) {
  let result = '';
  let i = 0;
  const len = html.length;

  while (i < len) {
    if (html[i] === '<' && i + 1 < len) {
      if (html[i + 1] === '/') {
        const end = findTagEnd(html, i);
        if (end === -1) { result += '&lt;'; i++; continue; }
        const inner = html.substring(i + 2, end).trim();
        const tagName = (inner.split(/[\s/]/)[0] || '').toLowerCase();
        if (DANGEROUS_TAGS.has(tagName)) {
          i = end + 1;
          continue;
        }
        result += html.substring(i, end + 1);
        i = end + 1;
      } else if (html[i + 1] === '!') {
        if (html.substring(i, i + 4) === '<!--') {
          const cEnd = html.indexOf('-->', i + 4);
          if (cEnd !== -1) {
            // 丢弃注释内容，避免注释走私
            i = cEnd + 3;
            continue;
          }
          break;
        }
        const end = findTagEnd(html, i);
        if (end === -1) { result += '&lt;'; i++; continue; }
        i = end + 1;
      } else if (/[a-zA-Z]/.test(html[i + 1])) {
        const end = findTagEnd(html, i);
        if (end === -1) { result += '&lt;'; i++; continue; }
        const inner = html.substring(i + 1, end);
        const tagMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(inner);
        if (!tagMatch) { result += '&lt;'; i++; continue; }
        const tagName = tagMatch[1].toLowerCase();
        const isSelfClosing = /\/\s*$/.test(inner);
        if (BODY_STRIP_TAGS.has(tagName)) {
          if (isSelfClosing) {
            i = end + 1;
            continue;
          }
          // 剥离整个标签及其内容体（如 <script>...</script>、<style>...</style>）
          const closeRe = new RegExp('<\\/\\s*' + tagName + '\\s*>', 'ig');
          closeRe.lastIndex = end + 1;
          const cm = closeRe.exec(html);
          i = cm ? closeRe.lastIndex : len;
          continue;
        }
        if (DANGEROUS_TAGS.has(tagName)) {
          i = end + 1;
          continue;
        }
        const sanitizedTag = sanitizeTagAttributes(tagName, inner);
        result += '<' + sanitizedTag + '>';
        i = end + 1;
      } else {
        result += html[i];
        i++;
      }
    } else {
      result += html[i];
      i++;
    }
  }
  return result;
}

// 安全过滤内联 style 值：保留合法声明，剥离可执行 / 可隐藏正文的危险 CSS。
function decodeCssEscapes(s) {
  return String(s || '')
    .replace(/\\([0-9a-f]{1,6})[ \t\r\n\f]?/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/\\([^\n])/g, '$1');
}

function sanitizeStyleValue(css) {
  if (!css || typeof css !== 'string') return '';
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const decl of cleaned.split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const prop = decodeCssEscapes(decl.slice(0, colon)).replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!prop || !val) continue;
    const valDecoded = decodeCssEscapes(decodeHtmlEntitiesForSecurity(val));
    const valCompact = valDecoded.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
    if (/javascript:|vbscript:|expression\(|@import|data:text\/html|data:image\/svg\+xml/.test(valCompact)) continue;
    if (/^(behavior|-moz-binding)$/.test(prop)) continue;
    if (prop === 'display' && /^\s*none\s*$/i.test(valDecoded)) continue;
    if (prop === 'visibility' && /^\s*hidden\s*$/i.test(valDecoded)) continue;
    out.push(prop + ': ' + val);
  }
  return out.join('; ');
}

function sanitizeTagAttributes(tagName, inner) {
  let attrs = inner.substring(tagName.length);
  let selfClose = false;
  if (/\/\s*$/.test(attrs)) {
    selfClose = true;
    attrs = attrs.replace(/\/\s*$/, '');
  }
  let cleaned = '';
  let j = 0;
  const len = attrs.length;
  while (j < len) {
    while (j < len && /[\s/]/.test(attrs[j])) j++;
    if (j >= len) break;

    const nameStart = j;
    while (j < len && attrs[j] !== '=' && !/[\s/>]/.test(attrs[j])) j++;
    const rawName = attrs.substring(nameStart, j);
    const attrName = rawName.toLowerCase();
    if (!attrName) { j++; continue; }

    while (j < len && /\s/.test(attrs[j])) j++;

    let hasVal = false;
    let val = '';
    if (j < len && attrs[j] === '=') {
      hasVal = true;
      j++;
      while (j < len && /\s/.test(attrs[j])) j++;
      if (j < len && (attrs[j] === '"' || attrs[j] === "'")) {
        const q = attrs[j++];
        const vStart = j;
        while (j < len && attrs[j] !== q) j++;
        val = attrs.substring(vStart, j);
        if (j < len) j++;
      } else {
        const vStart = j;
        while (j < len && !/[\s>]/.test(attrs[j])) j++;
        val = attrs.substring(vStart, j);
      }
    }

    // 剥离所有事件处理器与危险属性
    if (attrName.startsWith('on') || attrName === 'srcdoc' || attrName === 'formaction') {
      continue;
    }
    if (URL_ATTRS.has(attrName)) {
      if (hasVal && isDangerousUrl(val, tagName, attrName)) continue;
    }
    if (attrName === 'srcset' && hasVal) {
      const parts = val.split(',').map((s) => s.trim()).filter(Boolean);
      const safeParts = parts.filter((part) => {
        const url = part.split(/\s+/)[0] || '';
        return !isDangerousUrl(url, tagName, 'src');
      });
      if (!safeParts.length) continue;
      val = safeParts.join(', ');
    }
    if (attrName === 'style') {
      if (!hasVal) continue;
      const safeStyle = sanitizeStyleValue(val);
      if (safeStyle) cleaned += ' style="' + safeStyle.replace(/"/g, '&quot;') + '"';
      continue;
    }

    if (hasVal) {
      cleaned += ' ' + rawName + '="' + val.replace(/"/g, '&quot;') + '"';
    } else {
      cleaned += ' ' + rawName;
    }
  }
  return tagName + cleaned + (selfClose ? ' /' : '');
}

// 统一的 rehype-sanitize v6 扩展 schema（HAST 属性名采用 camelCase：className / dataSourceLine 等）
function buildSanitizeSchema() {
  const base = rehypeSanitizeDefaultSchema;
  return {
    ...base,
    strip: [
      ...new Set([
        ...(base.strip || []),
        'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'textarea', 'title', 'xmp',
      ]),
    ],
    tagNames: [
      ...new Set([
        ...(base.tagNames || []),
        'u', 'center', 'progress', 'mark', 'figure', 'figcaption',
        'details', 'summary', 'dl', 'dt', 'dd',
      ]),
    ],
    attributes: {
      ...base.attributes,
      '*': [
        ...(base.attributes['*'] || []),
        'className', 'style', 'align',
        'dataSourceLine', 'dataMathIdx', 'dataMathInline',
        'dataWikiimg', 'dataAlertStart', 'dataFmPlaceholder',
      ],
      img: [
        ...(base.attributes.img || ['src', 'alt', 'title']),
        'width', 'height', 'srcSet', 'loading', 'referrerPolicy',
      ],
      progress: ['value', 'max'],
    },
    protocols: {
      ...(base.protocols || {}),
      href: ['http', 'https', 'mailto', 'tel', 'file'],
      src: ['http', 'https', 'file', 'data'],
      cite: ['http', 'https'],
      longDesc: ['http', 'https'],
    },
  };
}

// AST 级二次安全门：清理 data:text/html / data:image/svg+xml / java\tscript: / 危险内联样式 / on* 事件
function rehypeEnforceSafeUrls() {
  const hastUrlProps = {
    href: 'href',
    src: 'src',
    action: 'action',
    formAction: 'formaction',
    cite: 'cite',
    longDesc: 'longdesc',
    xlinkHref: 'xlink:href',
  };
  return (tree) => {
    visit(tree, 'element', (node) => {
      const props = node.properties;
      if (!props) return;
      const tag = (node.tagName || '').toLowerCase();
      for (const key of Object.keys(props)) {
        const low = key.toLowerCase();
        if (low.startsWith('on') || low === 'srcdoc' || low === 'formaction') {
          delete props[key];
          continue;
        }
        if (hastUrlProps[key]) {
          const val = Array.isArray(props[key]) ? props[key].join(' ') : String(props[key] ?? '');
          if (isDangerousUrl(val, tag, hastUrlProps[key])) {
            delete props[key];
          }
          continue;
        }
        if (key === 'srcSet' || low === 'srcset') {
          const raw = Array.isArray(props[key]) ? props[key].join(', ') : String(props[key] ?? '');
          const safe = raw.split(',').map((s) => s.trim()).filter((part) => {
            const u = part.split(/\s+/)[0] || '';
            return u && !isDangerousUrl(u, tag, 'src');
          });
          if (safe.length) props[key] = safe.join(', ');
          else delete props[key];
          continue;
        }
        if (key === 'style') {
          const raw = Array.isArray(props[key]) ? props[key].join(' ') : String(props[key] ?? '');
          const safeStyle = sanitizeStyleValue(raw);
          if (safeStyle) props[key] = safeStyle;
          else delete props[key];
        }
      }
    });
  };
}

// ============================================================
// 清洗 Word / Excel 导出的 HTML 命名空间标签与 mso-* 内联样式
// ------------------------------------------------------------
// 用户常把 Word / Excel 导出的表格直接粘进编辑器，这类 HTML 带有大量
// Office 专属标签（<o:p>、<w:tbl>、<v:rect> 等，标签名含冒号）与 mso-* 样式
// （mso-padding / mso-element / mso-spacerun …）。它们既不是标准 HTML，也
// 不被预览 CSS 识别，只会残留成「垃圾标签」。
// 此 rehype 插件在 rehypeRaw 解析出真实 HTML 树之后运行：
//   - 含冒号的命名空间元素（<o:p> <w:*> <v:*> …）直接展开为子节点（保留内部文本/结构）；
//   - 其余元素 style 里的 mso-* / epub-* 等 Office 声明被剥离，合法声明（text-align
//     等）交给下游 sanitizeStyleValue 兜底过滤。
// math 占位符是注释节点，不会被触碰；实体解码在 restoreMathBlocks 阶段完成。
// ============================================================
function stripOfficeStyle(css) {
  if (!css || typeof css !== 'string') return '';
  const out = [];
  for (const decl of css.split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    if (!prop) continue;
    // 剥离 Office 专属声明（mso-* / epub-*），其余保留由下游 sanitizeStyleValue 处理
    if (/^(mso-|epub-)/.test(prop)) continue;
    out.push(decl.trim());
  }
  return out.join('; ');
}

function rehypeCleanOfficeNamespaces() {
  return (tree) => {
    visit(tree, 'element', (node, index, parent) => {
      const tag = node.tagName || '';
      // 命名空间标签（标签名含冒号）：<o:p> / <w:tbl> / <v:rect> / <wx:*> 等
      if (tag.includes(':')) {
        if (parent && typeof index === 'number') {
          parent.children.splice(index, 1, ...(node.children || []));
          return index; // 重新访问被提升的子节点
        }
        return;
      }
      if (node.properties && node.properties.style) {
        const raw = Array.isArray(node.properties.style)
          ? node.properties.style.join(' ')
          : node.properties.style;
        const cleaned = stripOfficeStyle(raw);
        if (cleaned) node.properties.style = cleaned;
        else delete node.properties.style;
      }
    });
  };
}

module.exports = {
  rehypeSanitize,
  rehypeSanitizeDefaultSchema,
  nextPlaceholderToken,
  parseFenceLine,
  escapeHTML,
  decodeHtmlEntities,
  findTagEnd,
  decodeHtmlEntitiesForSecurity,
  isDangerousUrl,
  sanitizeHTML,
  decodeCssEscapes,
  sanitizeStyleValue,
  sanitizeTagAttributes,
  buildSanitizeSchema,
  rehypeEnforceSafeUrls,
  stripOfficeStyle,
  rehypeCleanOfficeNamespaces,
};
