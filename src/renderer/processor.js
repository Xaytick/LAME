const { unified } = require('unified');
const remarkParse = require('remark-parse').default || require('remark-parse');
const remarkGfm = require('remark-gfm').default || require('remark-gfm');
const remarkRehype = require('remark-rehype').default || require('remark-rehype');
const rehypeRaw = require('rehype-raw').default || require('rehype-raw');
const rehypeStringify = require('rehype-stringify').default || require('rehype-stringify');
const { visit } = require('unist-util-visit');
const {
  rehypeSanitize,
  rehypeSanitizeDefaultSchema,
  parseFenceLine,
  escapeHTML,
  sanitizeHTML,
  buildSanitizeSchema,
  rehypeEnforceSafeUrls,
  rehypeCleanOfficeNamespaces,
} = require('./sanitize.js');
const {
  rehypeInlineBacktickMath,
  rehypeInlineDollarBacktickMath,
} = require('./math.js');

// ---- remark plugin: add data-source-line from AST position ----
function remarkSourceLine() {
  return (tree) => {
    visit(tree, (node) => {
      if (node.position && node.position.start && node.data === undefined) {
        node.data = {};
      }
      if (node.position && node.position.start) {
        node.data.hProperties = node.data.hProperties || {};
        node.data.hProperties['data-source-line'] = String(node.position.start.line);
      }
    });
  };
}

// ---- rehype plugin: assign stable slug ids to headings (for in-doc anchor links) ----
function getTextContent(node) {
  if (node.type === 'text') return node.value;
  if (node.children) return node.children.map(getTextContent).join('');
  return '';
}

// 必须与 app.js 的 headingToId() 保持完全一致：同一套 slug 规则，
// 否则渲染出的 heading id 与大纲/锚点点击定位用的 id 对不上（已有测试守卫）。
// 规则：字母/数字保留并转小写；空格/_/- 统一转连字符；其余字符（标点、中文标点等）跳过；
// 最后合并连续连字符、去掉首尾连字符。
function slugifyHeading(text) {
  let id = '';
  for (const ch of text) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      id += ch.toLowerCase();
    } else if (ch === ' ' || ch === '-' || ch === '_') {
      id += '-';
    }
  }
  return id.replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function rehypeHeadingIds() {
  return (tree) => {
    const used = new Set();
    const counts = new Map();
    visit(tree, 'element', (node) => {
      if (!/^h[1-6]$/.test(node.tagName)) return;
      const text = getTextContent(node);
      if (!text) return;
      const base = slugifyHeading(text) || 'section';
      let slug = base;
      if (used.has(slug)) {
        let n = (counts.get(base) || 1) + 1;
        while (used.has(base + '-' + n)) n++;
        counts.set(base, n);
        slug = base + '-' + n;
      } else {
        counts.set(base, 1);
      }
      used.add(slug);
      node.properties = node.properties || {};
      node.properties.id = slug;
    });
  };
}

// ---- remark plugin: convert soft breaks & hard breaks to <br> ----
// When softBreaks is enabled, both single newlines (softbreak) and
// "two spaces + newline" (break) render as <br>, matching the user's
// writing habit (回车即换行).
// Note: remark keeps single newlines INSIDE text nodes rather than as
// separate softbreak nodes, so we split text nodes on "\n" and insert
// <br> between the fragments. Inline code / fenced code are untouched
// because their content lives in `.value`, not in `.children`.
// remarkBreaks: convert \n inside paragraphs/headings to <br>
// Always active — handles single-line breaks within block-level text.
function remarkBreaks() {
  return (tree) => {
    visit(tree, 'text', (node, index, parent) => {
      if (parent && (parent.type === 'paragraph' || parent.type === 'heading')) {
        const parts = node.value.split('\n');
        if (parts.length > 1) {
          const children = [];
          for (let i = 0; i < parts.length; i++) {
            if (i > 0) children.push({ type: 'break' });
            if (parts[i] !== '') children.push({ type: 'text', value: parts[i] });
          }
          parent.children.splice(index, 1, ...children);
          return index + children.length;
        }
      }
    });
  };
}

function remarkSoftBreaks() {
  return (tree) => {
    const toBr = () => ({ type: 'html', value: '<br>' });

    const walk = (node) => {
      if (!node.children) return;
      const out = [];
      for (const child of node.children) {
        if (child.type === 'break' || child.type === 'softbreak') {
          out.push(toBr());
          continue;
        }
        if (child.type === 'text' && child.value.indexOf('\n') !== -1) {
          const parts = child.value.split('\n');
          for (let i = 0; i < parts.length; i++) {
            if (parts[i] !== '') out.push({ type: 'text', value: parts[i] });
            if (i < parts.length - 1) out.push(toBr());
          }
          continue;
        }
        walk(child);
        out.push(child);
      }
      node.children = out;
    };

    walk(tree);
  };
}

// 软换行关闭时：仅硬换行（两空格 / 反斜杠）转为 <br>，
// 单换行（softbreak）保持默认（标准 markdown 行为：不生成 <br>）。
function remarkHardBreaksOnly() {
  return (tree) => {
    const toBr = () => ({ type: 'html', value: '<br>' });
    const walk = (node) => {
      if (!node.children) return;
      const out = [];
      for (const child of node.children) {
        if (child.type === 'break') {
          out.push(toBr());
          continue;
        }
        // softbreak（单换行）原样保留，由默认处理器渲染（非 <br>）
        walk(child);
        out.push(child);
      }
      node.children = out;
    };
    walk(tree);
  };
}

// 最小安全渲染管线：把脚注定义等片段渲染为 HTML 并完成 sanitize。
// 与 renderMarkdown 主管线区分：不做 extractFootnotes/convertAlerts 等预处理
// （防嵌套递归），不注入 data-source-line，按默认软换行规则渲染。
function unifiedToHtml(md) {
  let html;
  try {
    const processor = unified()
      .use(remarkParse)
      .use(remarkGfm, { singleTilde: false })
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypeRaw);
    if (rehypeSanitize && rehypeSanitizeDefaultSchema) {
      processor.use(rehypeSanitize, buildSanitizeSchema());
      processor.use(rehypeEnforceSafeUrls);
    }
    processor.use(rehypeStringify, { allowDangerousHtml: true });
    html = processor.processSync(md).toString();
  } catch (e) {
    console.error('Unified fragment rendering error:', e);
    return '<pre>' + escapeHTML(md) + '</pre>';
  }
  return sanitizeHTML(html);
}

// ---- list & task normalization ----

function normalizeEmptyTaskItems(content) {
  const lines = String(content == null ? '' : content).split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = parseFenceLine(line);
    if (fence) {
      if (!fenceChar) {
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    lines[i] = line.replace(/^(\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\])(\s*)$/, '$1 &nbsp;');
  }
  return lines.join('\n');
}

function normalizeListIndentation(content, tabSize) {
  const ts = tabSize && tabSize > 0 ? tabSize : 4;
  const lines = content.split('\n');
  const out = [];
  const lineMap = [];
  const emit = (text, origLine) => { out.push(text); lineMap.push(origLine); };
  // 栈：每个打开的列表项 { indent, contentColumn, visualContentCol, delta }
  const stack = [];
  const itemRe = /^(\s*)(?:([-*+])|(\d+[.)]))(\s+)/;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let prevEmittedDepth = 0;
  let prevQuoteLvl = 0;
  let afterBlank = false;

  const expand = (s) => s.replace(/\t/g, ' '.repeat(ts));

  let origLine = 1;
  for (const line of lines) {
    const fence = parseFenceLine(line);
    if (fence) {
      prevQuoteLvl = 0;
      if (!inFence) {
        inFence = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
        const fIndent = expand(line.match(/^\s*/)[0]).length;
        while (stack.length && fIndent < stack[stack.length - 1].visualContentCol) stack.pop();
        if (!stack.length) prevEmittedDepth = 0;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      afterBlank = false;
      emit(line, origLine++);
      continue;
    }
    if (inFence) {
      prevQuoteLvl = 0;
      emit(line, origLine++);
      continue;
    }

    const qm = line.match(/^\s{0,3}(?:>[ \t]?)+/);
    if (qm) {
      const qLvl = (qm[0].match(/>/g) || []).length;
      if (qLvl < prevQuoteLvl) emit('>'.repeat(qLvl), origLine);
      prevQuoteLvl = qLvl;
    } else {
      prevQuoteLvl = 0;
    }

    if (line.trim() === '') {
      afterBlank = true;
      emit(line, origLine++);
      continue;
    }

    const m = line.match(itemRe);
    if (!m) {
      const leadRaw = line.match(/^\s*/)[0];
      const visIndent = expand(leadRaw).length;
      const trimmed = line.trim();
      // 非列表块级起始（标题、分隔线、引用、或空行后缩进不足以继续列表项）：清空/弹出不再活跃的列表栈，
      // 防止嵌套有序列表的负 delta 污染后续 4 空格缩进代码块。
      const breaksList =
        /^#{1,6}(?:\s|$)/.test(trimmed) ||
        /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed) ||
        /^>/.test(trimmed);
      if (breaksList) {
        while (stack.length && visIndent < stack[stack.length - 1].visualContentCol) stack.pop();
      } else if (afterBlank) {
        while (stack.length && visIndent < stack[stack.length - 1].visualContentCol) stack.pop();
      }
      if (!stack.length) prevEmittedDepth = 0;
      afterBlank = false;

      if (stack.length) {
        const delta = stack[stack.length - 1].delta;
        if (delta !== 0) {
          const lead = line.match(/^ */)[0];
          const rest = line.slice(lead.length);
          if (lead === expand(lead) && lead.length > 0) {
            emit(' '.repeat(Math.max(0, lead.length + delta)) + rest, origLine++);
            continue;
          }
        }
      }
      emit(line, origLine++);
      continue;
    }

    afterBlank = false;
    const leading = m[1];
    const indent = expand(leading).length;
    const isOrdered = m[3] !== undefined;
    const markerText = isOrdered ? m[3] : m[2];
    const startNum = isOrdered ? parseInt(markerText, 10) : 1;
    const markerWidth = markerText.length + 1;
    while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
    const contentColumn = stack.length ? stack[stack.length - 1].contentColumn : 0;
    const myDepth = stack.length + 1;
    if (isOrdered && startNum !== 1 && myDepth > prevEmittedDepth && out.length && out[out.length - 1].trim() !== '') {
      emit('', origLine);
    }
    const delta = contentColumn - indent;
    emit(' '.repeat(contentColumn) + line.slice(leading.length), origLine++);
    stack.push({
      indent,
      contentColumn: contentColumn + markerWidth,
      visualContentCol: indent + markerWidth,
      delta,
    });
    prevEmittedDepth = myDepth;
  }
  return { text: out.join('\n'), lineMap };
}

let _unifiedProcCache = null;
let _unifiedProcKey = '';
function getUnifiedProcessor(softBreaks) {
  const key = softBreaks ? 'soft' : 'hard';
  if (_unifiedProcCache && _unifiedProcKey === key) return _unifiedProcCache;
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm, { singleTilde: false })
    .use(remarkSourceLine);
  if (softBreaks) {
    processor.use(remarkBreaks);
    processor.use(remarkSoftBreaks);
  } else {
    processor.use(remarkHardBreaksOnly);
  }
  processor
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeCleanOfficeNamespaces);
  if (rehypeSanitize && rehypeSanitizeDefaultSchema) {
    processor.use(rehypeSanitize, buildSanitizeSchema());
    processor.use(rehypeEnforceSafeUrls);
  }
  processor.use(rehypeHeadingIds);
  processor.use(rehypeInlineBacktickMath);
  processor.use(rehypeInlineDollarBacktickMath);
  processor.use(rehypeStringify, { allowDangerousHtml: true });
  _unifiedProcCache = processor;
  _unifiedProcKey = key;
  return processor;
}

module.exports = {
  remarkSourceLine,
  getTextContent,
  slugifyHeading,
  rehypeHeadingIds,
  remarkBreaks,
  remarkSoftBreaks,
  remarkHardBreaksOnly,
  unifiedToHtml,
  normalizeEmptyTaskItems,
  normalizeListIndentation,
  getUnifiedProcessor,
};
