const { unified } = require('unified');
const remarkParse = require('remark-parse').default || require('remark-parse');
const remarkGfm = require('remark-gfm').default || require('remark-gfm');
const remarkRehype = require('remark-rehype').default || require('remark-rehype');
const rehypeRaw = require('rehype-raw').default || require('rehype-raw');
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
const rehypeStringify = require('rehype-stringify').default || require('rehype-stringify');
const { visit } = require('unist-util-visit');
const { convertMd2Tables } = require('./md2/scan.js');
const { renderTable: renderMd2Table } = require('./md2/html.js');

// ---- md2 表格支持 ----
// 单元格内容重入守卫：md2 禁止表格嵌套（§1.4），因此单元格内容渲染期间
// 不再执行 md2 表格转换。这同时杜绝无限递归——嵌套深度恒为 1，
// 无需设计规格中的「深度上限」。
// ⚠️ 前提：本守卫依赖 renderMarkdown 是**同步**的。若日后改为 async，
// 该模块级标志会在 await 期间被并发渲染串扰，守卫不再可靠。
let _renderingMd2Cell = false;

/**
 * md2 单元格内容渲染器：把单元格内的 Markdown 回灌同一条 unified 管线，
 * 从而获得完整 CommonMark（含行内标记、列表、代码块等）。
 * 产物作为原始 HTML 拼进表格标记，随后由 rehype-raw 重新解析并 sanitize。
 */
function renderMd2CellContent(text) {
  const src = String(text == null ? '' : text);
  if (src.trim() === '') return '';
  if (_renderingMd2Cell) return escapeHTML(src); // 防御：结构上不可达
  _renderingMd2Cell = true;
  try {
    // 剥掉片段相对行号：remarkSourceLine 注入的 data-source-line 是**相对单元格**
    // 的行号，而 preview-sync 会拿它跳转源码位置——留着会跳到错误行。
    // 剥掉后行为统一为「不跳」，优于「跳错」。（表格外层的原始 HTML 本就没有该属性。）
    return renderMarkdown(src, { softBreaks: false }).replace(/\sdata-source-line="[^"]*"/g, '');
  } catch (err) {
    // 管线内异常已被 renderMarkdown 自己兜底；能走到这里说明是管线外前置步骤抛错，
    // 静默吞掉会让这类问题无从诊断。
    console.error('[md2] 单元格内容渲染失败，回退为转义文本:', err);
    return escapeHTML(src);
  } finally {
    _renderingMd2Cell = false;
  }
}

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

// ---- rehype plugin: GitHub 兼容的行内反引号数学 `` `$...$` `` ----
// GitHub 允许用反引号包裹 `$...$`（或 `$$...$$`）写行内数学，用于表达式含与 Markdown
// 冲突的字符（如 `_` `*`）。unified 会把 `` `$...$` `` 解析成 <code>$...$</code>，
// 而 KaTeX（processMath）默认跳过 <code>，于是显示成代码而非公式。
// 此处把「行内 code（父非 pre）且内容恰好是 $...$ / $$...$$」的元素解包为纯文本 $...$，
// 交给现有 KaTeX 管线渲染，与 GitHub 行为一致。
// 排除项：块级代码（pre > code，如 ``` 围栏）即使内容是 $...$ 也保持为代码（GitHub 同理）。
function rehypeInlineBacktickMath() {
  return (tree) => {
    visit(tree, 'element', (node, _index, parent) => {
      if (node.tagName !== 'code') return;
      if (parent && parent.tagName === 'pre') return; // 块级代码保留
      if (!node.children || node.children.length !== 1 || node.children[0].type !== 'text') return;
      const text = node.children[0].value;
      // 单行、以 $ 开头且以 $ 结尾（至少一个 $）；避免误伤普通代码（如 `$ npm install $`）
      if (!/^\$+[^\n]+\$+$/.test(text)) return;
      // 反引号包裹的数学语义上是"行内"，但 $$...$$ 会被 KaTeX 视为 display math（导致换行）。
      // 因此把反引号内的 $$...$$ 归一化为 $...$，保持行内渲染；GitHub 官方写法 $`...`$ 同理。
      const normalized = text.replace(/^\$\$(.*?)\$\$$/, (_, inner) => `$${inner}$`);
      node.type = 'text';
      node.value = normalized;
      delete node.tagName;
      delete node.children;
      delete node.properties;
    });
  };
}

// GitHub 官方行内反引号数学：`$`...`$`（美元在外、反引号在内）。
// Markdown 解析为 text("$") + code(...) + text("$")，需把三者合并为 $...$ 文本交给 KaTeX。
function rehypeInlineDollarBacktickMath() {
  // GitHub 官方行内反引号数学：$`...`$ （美元在外、反引号在内）。
  // Markdown 解析为 text("$") + code(...) + text("$")，需把三者合并为 $...$ 文本交给 KaTeX。
  // 前导 $ 有两种形态：① 文本以 $ 结尾（如 "uses $`x`$" → 文本 "uses $"）；
  //                     ② `` `$` `` 代码跨度（如 "a `$`x`$ b" → code "$"）。
  const transform = (nodes) => {
    const out = [];
    let i = 0;
    while (i < nodes.length) {
      const n = nodes[i];
      if (n.type === 'element' && n.tagName !== 'code') {
        n.children = transform(n.children || []);
      }
      const prev = out.length ? out[out.length - 1] : null;
      const next = nodes[i + 1];
      if (
        n.type === 'element' && n.tagName === 'code' &&
        n.children && n.children.length === 1 && n.children[0].type === 'text' &&
        next && next.type === 'text' && next.value.startsWith('$')
      ) {
        const codeText = n.children[0].value;
        // 代码内容不得含换行；`\$`（转义）允许，KaTeX 按字面量渲染
        if (!/[\n\r]/.test(codeText)) {
          let removedOpener = false;
          if (prev && prev.type === 'text' && prev.value.endsWith('$')) {
            prev.value = prev.value.slice(0, -1);
            removedOpener = true;
          } else if (
            prev && prev.type === 'element' && prev.tagName === 'code' &&
            prev.children && prev.children.length === 1 && prev.children[0].type === 'text' &&
            prev.children[0].value === '$'
          ) {
            out.pop();
            removedOpener = true;
          }
          if (removedOpener) {
            out.push({ type: 'text', value: '$' + codeText + '$' });
            const rest = next.value.slice(1);
            if (rest.length) out.push({ type: 'text', value: rest });
            i += 2;
            continue;
          }
        }
      }
      out.push(n);
      i++;
    }
    return out;
  };
  return (tree) => { transform(tree.children); };
}


// ---- pre-processing ----

let _phSeq = 0;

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

/**
 * 轻量 YAML Frontmatter 解析与提取：
 * 仅当文档第 1 行为 `---`、存在成对闭合 `---`/`...`、且内部符合 YAML 键值对结构
 * （至少含一个顶层 `key:`，不含裸正文段落）时触发。
 * 替换后的行数与原 frontmatter 完全一致，保证后续所有 `data-source-line` 不偏移。
 */
function unquoteYamlScalar(v) {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
      (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1);
  }
  return s;
}

function parseYamlFrontmatter(yamlLines) {
  const entries = [];
  const keyRe = /^([A-Za-z0-9_\u4e00-\u9fff.\-]+(?:[ \t]+[A-Za-z0-9_\u4e00-\u9fff.\-]+)*)\s*:(?:\s+(.*)|\s*)$/;
  let i = 0;
  while (i < yamlLines.length) {
    const raw = yamlLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) { i++; continue; }
    // 顶层行不能有前导缩进，且必须匹配 key:
    if (/^[ \t]/.test(raw)) return null;
    const km = keyRe.exec(raw);
    if (!km) return null;
    const key = km[1].trim();
    let val = (km[2] !== undefined ? km[2] : '').trim();

    // 块级标量（| / > / |- / >-）或块级数组/嵌套对象（后续缩进行或 `- ` 行）
    if (val === '' || /^[|>][+-]?$/.test(val)) {
      const isFolded = val.startsWith('>');
      const isLiteral = val.startsWith('|');
      const items = [];
      let j = i + 1;
      while (j < yamlLines.length) {
        const next = yamlLines[j];
        const nt = next.trim();
        if (!nt) {
          if (isFolded || isLiteral) items.push('');
          j++;
          continue;
        }
        if (nt.startsWith('#') && !isLiteral && !isFolded) { j++; continue; }
        // 顶层下一个 key 结束当前值
        if (!/^[ \t]/.test(next) && !/^-\s/.test(next) && keyRe.test(next)) break;
        if (!/^[ \t]/.test(next) && !/^-\s/.test(next)) {
          if (!isFolded && !isLiteral) return null;
          break;
        }
        const listM = /^[ \t]*-\s+(.*)$/.exec(next);
        if (listM && !isFolded && !isLiteral) {
          items.push(unquoteYamlScalar(listM[1]));
        } else {
          items.push(nt);
        }
        j++;
      }
      // 去除尾部空行
      while (items.length && items[items.length - 1] === '') items.pop();
      if (isFolded) val = items.join(' ');
      else if (isLiteral) val = items.join('\n');
      else val = items.join(', ');
      entries.push({ key, value: val });
      i = j;
      continue;
    }

    // 行内流式数组 [a, b, "c"]
    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      val = inner
        ? inner.split(',').map((s) => unquoteYamlScalar(s)).filter(Boolean).join(', ')
        : '';
    } else {
      val = unquoteYamlScalar(val);
    }
    entries.push({ key, value: val });
    i++;
  }
  return entries.length > 0 ? entries : null;
}

function extractFrontmatter(content, phToken) {
  if (!content) return { content, entries: null, endLine: 0 };
  const lines = content.split('\n');
  if (lines.length < 3 || !/^---[ \t]*$/.test(lines[0])) {
    return { content, entries: null, endLine: 0 };
  }
  let closeIdx = -1;
  const maxScan = Math.min(lines.length, 200);
  for (let i = 1; i < maxScan; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx <= 1) return { content, entries: null, endLine: 0 };
  const yamlLines = lines.slice(1, closeIdx);
  const entries = parseYamlFrontmatter(yamlLines);
  if (!entries) return { content, entries: null, endLine: 0 };

  const out = ['<div data-fm-placeholder="' + phToken + '" data-source-line="1"></div>'];
  for (let k = 1; k <= closeIdx; k++) out.push('');
  for (let k = closeIdx + 1; k < lines.length; k++) out.push(lines[k]);
  return { content: out.join('\n'), entries, endLine: closeIdx + 1 };
}

function renderFrontmatterHtml(entries) {
  if (!entries || !entries.length) return '';
  const previewParts = [];
  for (let i = 0; i < Math.min(3, entries.length); i++) {
    const e = entries[i];
    const compactVal = String(e.value || '').replace(/\s+/g, ' ').trim();
    const snippet = compactVal.length > 36 ? compactVal.slice(0, 35) + '…' : compactVal;
    previewParts.push(e.key + (snippet ? ': ' + snippet : ''));
  }
  const previewText = previewParts.join(' · ');
  let rows = '';
  for (const e of entries) {
    rows += '<tr><th class="fm-frontmatter-key">' + escapeHTML(e.key) + '</th>' +
      '<td class="fm-frontmatter-val">' + escapeHTML(e.value || '') + '</td></tr>';
  }
  return '<details class="fm-frontmatter" data-source-line="1">' +
    '<summary class="fm-frontmatter-summary">' +
    '<span class="fm-frontmatter-badge">YAML</span>' +
    '<span class="fm-frontmatter-preview">' + escapeHTML(previewText) + '</span>' +
    '<span class="fm-frontmatter-count">' + entries.length + '</span>' +
    '</summary>' +
    '<table class="fm-frontmatter-table"><tbody>' + rows + '</tbody></table>' +
    '</details>';
}

function restoreFrontmatter(html, entries, phToken) {
  if (!entries || !entries.length) return html;
  const re = new RegExp('<div\\b[^>]*\\bdata-fm-placeholder="' + phToken + '"[^>]*><\\/div>', 'g');
  return html.replace(re, () => renderFrontmatterHtml(entries));
}

function countBacktickPrefix(s) {
  let count = 0;
  for (const c of s) {
    if (c === '`') count++;
    else break;
  }
  return count;
}

// 判断 content[i] 是否位于「块级起点」：行首，或 markdown 引用前缀（> / > > ...）之后。
// 用于块级 $$...$$ 触发判定——引用块内的 $$ 前是 "> "，字符流上非行首，但语义上是块级起点。
function isAtBlockStart(content, i) {
  if (i === 0) return true;
  if (content[i - 1] === '\n' || content[i - 1] === '\r') return true;
  const lineStart = content.lastIndexOf('\n', i - 1) + 1;
  let j = lineStart;
  while (j < i) {
    if (content[j] === ' ' || content[j] === '\t') { j++; continue; }
    if (content[j] === '>') {
      j++;
      if (j < i && (content[j] === ' ' || content[j] === '\t')) j++;
      continue;
    }
    return false; // 行首到 i 之间出现其他字符（如文字、列表标记），不算块级起点
  }
  return true;
}

// Guard math blocks: $$...$$ → <!--MATHBLOCK_N--> and $...$ → <!--MATHBLOCK_N-->

// 行内 $...$ 允许前后带空格，但前后都带空格时容易误把 "$ 100 $" "$ or $" 这类货币/短词当成数学。
// 用简单启发式判断 inner 是否像数学：含反斜杠、下标/上标、花括号、运算符/关系符等。
function looksLikeMath(inner) {
  const t = inner.trim();
  if (!t) return false;
  // 包含明显数学标记：反斜杠、下标/上标、花括号、对齐符、
  // 常用数学运算符/关系符（> < = + - * / |）以及 ° ± × ÷ ≤ ≥ ≠ ≈ ∞ 等符号；
  // ASCII 单引号 ' 视为求导/素数标记（如 R'、f'）。
  if (/[\\{}_^&#@=+\-*/|<>°±×÷≤≥≠≈∞∈∪∩⊂⊃∑∏∫√′″']/.test(t)) return true;
  // 单字母变量（含希腊字母 Unicode 范围）也视为数学符号；
  // 仅放行单字符，避免 "$ 100 $" "$ or $" 等货币/短词被误判。
  if (/^[A-Za-z\u0370-\u03FF\u1F00-\u1FFF]$/.test(t)) return true;
  return false;
}

// LaTeX 定界符判定。行内与块级刻意采用**不同**策略，因为两者的冲突面不同：
//
//  - 块级 \[...\]：保守。只认「反斜杠命令（\frac/\alpha/\pi...）」与上标（^）。
//    旧版无条件拦截曾把文献引用 \[J/OL\]、\[1\] 误判为块级公式（v1.2.2 因此收紧）；
//    下划线/方括号都不能作特征——文件名 my_paper_v2 之类会误判。
//  - 行内 \(...\)：宽松。\(...\) 是 KaTeX 生态的标准行内定界符，作者写出即显式声明为公式。
//    漏判代价（公式退化成字面括号，如 (S_{k,t} = 1.0)）远高于误判，且实测真实文档中
//    30% 的行内公式因「无命令无上标」被漏判。故默认按公式处理，只在两种明确不是数学时
//    回退：inner 含中文（夹注，如 \(见附录\)）、含连续英文单词（散文，如 \(hello world\)）。
function looksLikeLatexMath(inner) {
  const t = String(inner || '').trim();
  if (!t) return false;
  if (/\\[a-zA-Z]+|\^/.test(t)) return true;
  // 接受含等号/关系符/算术运算符的块级公式（如 \[ x_1 + x_2 = 0 \]），
  // 同时仍排除纯文献引用 \[1\]、\[J/OL\] 与普通文件名 \[my_paper_v2\]。
  if (/[=<>±×÷≤≥≠≈∞∈∪∩⊂⊃∑∏∫√]/.test(t)) return true;
  if (/[A-Za-z0-9)\]}]\s*[+\-*]\s*[A-Za-z0-9(\\[{]/.test(t)) return true;
  return false;
}

// 行内 \(...\) 专用判定：默认是公式，仅排除「明显不是数学」的情形。
// 判定顺序有意如此——先认反斜杠命令：\text{max value}、\mathrm{drift} 这类命令里的
// 自然语言是公式内容的一部分，不能被后面的散文规则误杀。
// 注意不要复用块级的 looksLikeLatexMath——那会让 (k)、(T_S)、(F=5) 这类合法公式退化。
function looksLikeInlineLatexMath(inner) {
  const t = inner.trim();
  if (!t) return false;                                                   // \(\)
  if (/\\[a-zA-Z]+/.test(t)) return true;                                 // 显式 LaTeX 命令 → 公式
  if (/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(t)) return false;  // 中文/全角标点 → 夹注
  if (/[A-Za-z]{2,}[ \t]+[A-Za-z]{2,}/.test(t)) return false;             // 连续英文单词 → 散文
  return true;
}

function guardMathBlocks(content, phToken, sharedPlaceholders) {
  const token = phToken || ('fm' + (++_phSeq));
  const placeholders = Array.isArray(sharedPlaceholders) ? sharedPlaceholders : [];
  let result = '';
  let i = 0;
  const len = content.length;
  let inBacktick = false;
  let inDoubleBacktick = false;
  let inCodeBlock = false;
  let codeFenceChar = '';
  let codeFenceCount = 0;
  let atLineStart = true;

  while (i < len) {
    // 行内代码跨度不能跨行（CommonMark）
    if (content[i] === '\n' || content[i] === '\r') {
      inBacktick = false;
      inDoubleBacktick = false;
      atLineStart = true;
      result += content[i];
      i++;
      continue;
    }

    // Track fenced code blocks ONLY at line start (0-3 spaces + 3+ ` or ~)
    if (atLineStart) {
      const lineEnd = content.indexOf('\n', i);
      const lineSlice = lineEnd === -1 ? content.substring(i) : content.substring(i, lineEnd);
      const fence = parseFenceLine(lineSlice);
      if (fence) {
        if (!inCodeBlock) {
          inCodeBlock = true;
          codeFenceChar = fence.char;
          codeFenceCount = fence.len;
          result += lineSlice;
          i += lineSlice.length;
          atLineStart = false;
          continue;
        } else if (fence.char === codeFenceChar && fence.len >= codeFenceCount && fence.isCloseCandidate) {
          inCodeBlock = false;
          codeFenceChar = '';
          codeFenceCount = 0;
          result += lineSlice;
          i += lineSlice.length;
          atLineStart = false;
          continue;
        }
      }
      atLineStart = false;
    }

    // Inside fenced code block: skip all processing
    if (inCodeBlock) {
      result += content[i];
      i++;
      continue;
    }

    // Double backtick code span: ``...`` — toggle as a unit, not per-backtick
    if (content[i] === '`' && content[i + 1] === '`' && (i + 2 >= len || content[i + 2] !== '`')) {
      inDoubleBacktick = !inDoubleBacktick;
      result += '``';
      i += 2;
      continue;
    }

    // Track <code>...</code> tags safely:
    // 1) Only consume when a matching </code> exists (avoids runaway escaping on unclosed <code>).
    // 2) Only escape raw < and > inside (NOT &), avoiding double-escaping existing entities like &lt;.
    const inAnyCode = inBacktick || inDoubleBacktick;
    if (!inAnyCode && content.substring(i, i + 6) === '<code>') {
      const closeIdx = content.indexOf('</code>', i + 6);
      if (closeIdx !== -1) {
        const innerCode = content.substring(i + 6, closeIdx)
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        result += '<code>' + innerCode + '</code>';
        i = closeIdx + 7;
        continue;
      }
    }

    // Inside double-backtick span: single backticks are content, not toggles
    if (inDoubleBacktick) {
      result += content[i];
      i++;
      continue;
    }

    // 反斜杠转义：`\`` 与 `\$`
    if (content[i] === '\\' && i + 1 < len && (content[i + 1] === '`' || content[i + 1] === '$')) {
      result += content[i] + content[i + 1];
      i += 2;
      continue;
    }

    // Track inline backticks (single `)
    if (content[i] === '`') {
      inBacktick = !inBacktick;
      result += content[i];
      i++;
      continue;
    }

    // LaTeX 定界符 \(...\) / \[...\]
    else if (!inBacktick && content[i] === '\\' && content[i + 1] === '(') {
      const start = i;
      let j = i + 2;
      let inner = null;
      while (j < len) {
        if (content[j] === '\n' || content[j] === '\r') break;
        if (content[j] === '\\' && content[j + 1] === ')') {
          inner = content.substring(start + 2, j);
          j += 2;
          break;
        }
        if (content[j] === '\\' && j + 1 < len && content[j + 1] !== '\n' && content[j + 1] !== '\r') {
          j += 2;
          continue;
        }
        j++;
      }
      if (inner !== null && looksLikeInlineLatexMath(inner)) {
        const idx = placeholders.length;
        placeholders.push({ text: '$' + inner + '$', display: false });
        result += '<span data-math-inline="' + token + '-' + idx + '"></span>';
        i = j;
      } else {
        result += '\\(';
        i = start + 2;
      }
    } else if (!inBacktick && content[i] === '\\' && content[i + 1] === '[') {
      const start = i;
      const lineNum = content.substring(0, start).split('\n').length;
      const lineStart = content.lastIndexOf('\n', start - 1) + 1;
      const linePrefix = content.substring(lineStart, start);
      const qDepth = (linePrefix.match(/>/g) || []).length;
      let j = i + 2;
      let inner = null;
      while (j + 1 < len) {
        if (content[j] === '\n' && (content[j + 1] === '\n' || content[j + 1] === '\r')) break;
        if (content[j] === '\\' && content[j + 1] === ']') {
          inner = content.substring(start + 2, j);
          j += 2;
          break;
        }
        if (content[j] === '\\' && j + 1 < len && content[j + 1] !== '\n' && content[j + 1] !== '\r') {
          j += 2;
          continue;
        }
        j++;
      }
      if (inner !== null && looksLikeLatexMath(inner)) {
        let cleanedInner = inner;
        if (qDepth > 0) {
          cleanedInner = stripQuotePrefixes(cleanedInner, qDepth);
        }
        const idx = placeholders.length;
        placeholders.push({ text: '$$' + cleanedInner + '$$', display: true, line: lineNum });
        const newlineCount = (inner.match(/\n/g) || []).length;
        result += '<div class="math-placeholder" data-math-idx="' + token + '-' + idx + '" data-source-line="' + lineNum + '"></div>';
        const padPrefix = qDepth > 0 ? '> '.repeat(qDepth) : '';
        for (let n = 0; n < newlineCount; n++) { result += '\n' + padPrefix; }
        i = j;
      } else {
        result += '\\[';
        i = start + 2;
      }
    } else if (!inBacktick && content[i] === '$' && i + 1 < len && content[i + 1] === '$') {
      const atBlockStart = isAtBlockStart(content, i);
      if (!atBlockStart) {
        result += '$$';
        i += 2;
        continue;
      }
      const start = i;
      const lineNum = content.substring(0, start).split('\n').length;
      const lineStart = content.lastIndexOf('\n', start - 1) + 1;
      const linePrefix = content.substring(lineStart, start);
      const qDepth = (linePrefix.match(/>/g) || []).length;
      i += 2;
      let foundEnd = false;
      while (i + 1 < len) {
        if (content[i] === '\n' && (content[i + 1] === '\n' || content[i + 1] === '\r')) {
          break;
        }
        if (content[i] === '\\' && i + 1 < len && content[i + 1] !== '\n' && content[i + 1] !== '\r') {
          i += 2;
          continue;
        }
        if (content[i] === '$' && content[i + 1] === '$') {
          i += 2;
          const rawMath = content.substring(start, i);
          const cleanMath = qDepth > 0 ? stripQuotePrefixes(rawMath, qDepth) : rawMath;
          const idx = placeholders.length;
          placeholders.push({ text: cleanMath, line: lineNum, display: true });
          const newlineCount = (rawMath.match(/\n/g) || []).length;
          result += '<div class="math-placeholder" data-math-idx="' + token + '-' + idx + '" data-source-line="' + lineNum + '"></div>';
          const padPrefix = qDepth > 0 ? '> '.repeat(qDepth) : '';
          for (let n = 0; n < newlineCount; n++) { result += '\n' + padPrefix; }
          foundEnd = true;
          break;
        }
        i++;
      }
      if (!foundEnd) {
        result += '$$';
        i = start + 2;
      }
    } else if (!inBacktick && content[i] === '$' && i + 1 < len && content[i + 1] !== '\n' && content[i + 1] !== '\r' && content[i + 1] !== '$' && content[i + 1] !== '`' && content[i + 1] !== '<') {
      const start = i;
      i += 1;
      let foundEnd = false;
      while (i < len) {
        if (content[i] === '\n' || content[i] === '\r') break;
        // 允许行内公式中转义 \$（如 $\$5 + \$3$）与 \\
        if (content[i] === '\\' && i + 1 < len && content[i + 1] !== '\n' && content[i + 1] !== '\r') {
          i += 2;
          continue;
        }
        if (content[i] === '<' && i + 1 < len && (content[i + 1] === '/' || /[a-zA-Z]/.test(content[i + 1]))) {
          break;
        }
        if (content[i] === '$') {
          const inner = content.substring(start + 1, i);
          const prev = content[i - 1];
          const closePrevIsSpace = prev === ' ' || prev === '\n' || prev === '\r' || prev === '\t';
          if (closePrevIsSpace && !looksLikeMath(inner)) {
            break;
          }
          let reject = /[\n\r]/.test(inner);
          if (!reject && inner.includes('|') && /(?:^|\s)\|(?:\s|$)/.test(inner)) {
            reject = true;
          }
          if (!reject) {
            i += 1;
            const mathBlock = content.substring(start, i);
            const idx = placeholders.length;
            placeholders.push({ text: mathBlock, display: false });
            result += '<span data-math-inline="' + token + '-' + idx + '"></span>';
            foundEnd = true;
            break;
          }
        }
        i++;
      }
      if (!foundEnd) {
        result += '$';
        i = start + 1;
      }
    } else {
      result += content[i];
      i++;
    }
  }
  return { content: result, placeholders, token };
}

function stripQuotePrefixes(text, qDepth) {
  if (!qDepth || qDepth <= 0) return text;
  return text.split('\n').map((ln, idx) => {
    if (idx === 0) return ln;
    let s = ln;
    for (let d = 0; d < qDepth; d++) {
      const m = /^[ \t]*>[ \t]?/.exec(s);
      if (!m) break;
      s = s.slice(m[0].length);
    }
    return s;
  }).join('\n');
}

// Obsidian 风格图片嵌入：![[图片路径]] 以及 ![[图片路径|600]]（等比例宽度）、
// ![[图片路径|600x400]]（宽×高）。仅当路径以图片扩展名结尾时识别为图片；
// 非图片的 ![[note.md]]（笔记嵌入）、无 ! 的 [[link]] 一律原样保留（最小可用范围：只显示图片）。
// 路径按笔记目录相对解析（与 ![](路径) 完全一致），真图显示交由 image-processor 的 processImages。
// 与 math/alert 同构：预处理替换为占位注释，后处理还原为 <img>；源码中的 ![[ ]] 原样不动（不影响保存）。
const WIKILINK_IMAGE_EXT_RE = /\.(png|jpe?g|gif|bmp|svg|webp|avif|ico)$/i;

function guardWikilinkImages(content, phToken) {
  const token = phToken || ('fm' + (++_phSeq));
  const embeds = [];
  let result = '';
  let i = 0;
  const len = content.length;
  let inBacktick = false;
  let inDoubleBacktick = false;
  let inCodeBlock = false;
  let codeFenceChar = '';
  let codeFenceCount = 0;
  let atLineStart = true;

  while (i < len) {
    if (content[i] === '\n' || content[i] === '\r') {
      inBacktick = false;
      inDoubleBacktick = false;
      atLineStart = true;
      result += content[i];
      i++;
      continue;
    }

    // 围栏代码块（行首 0-3 空格 + 3+ 反引号或波浪号）
    if (atLineStart) {
      const lineEnd = content.indexOf('\n', i);
      const lineSlice = lineEnd === -1 ? content.substring(i) : content.substring(i, lineEnd);
      const fence = parseFenceLine(lineSlice);
      if (fence) {
        if (!inCodeBlock) {
          inCodeBlock = true;
          codeFenceChar = fence.char;
          codeFenceCount = fence.len;
          result += lineSlice;
          i += lineSlice.length;
          atLineStart = false;
          continue;
        } else if (fence.char === codeFenceChar && fence.len >= codeFenceCount && fence.isCloseCandidate) {
          inCodeBlock = false;
          codeFenceChar = '';
          codeFenceCount = 0;
          result += lineSlice;
          i += lineSlice.length;
          atLineStart = false;
          continue;
        }
      }
      atLineStart = false;
    }

    if (inCodeBlock) {
      result += content[i];
      i++;
      continue;
    }

    // 双反引号行内代码 ``...``
    if (content[i] === '`' && content[i + 1] === '`' && (i + 2 >= len || content[i + 2] !== '`')) {
      inDoubleBacktick = !inDoubleBacktick;
      result += '``';
      i += 2;
      continue;
    }

    // 追踪闭合的 <code>...</code>
    const inAnyCode = inBacktick || inDoubleBacktick;
    if (!inAnyCode && content.substring(i, i + 6) === '<code>') {
      const closeIdx = content.indexOf('</code>', i + 6);
      if (closeIdx !== -1) {
        result += content.substring(i, closeIdx + 7);
        i = closeIdx + 7;
        continue;
      }
    }

    if (inDoubleBacktick) {
      result += content[i];
      i++;
      continue;
    }

    // 反斜杠转义 `\``
    if (content[i] === '\\' && i + 1 < len && content[i + 1] === '`') {
      result += '\\`';
      i += 2;
      continue;
    }

    if (content[i] === '`') {
      inBacktick = !inBacktick;
      result += content[i];
      i++;
      continue;
    }

    if (inBacktick) {
      result += content[i];
      i++;
      continue;
    }

    // 检测 ![[ 图片嵌入
    if (content[i] === '!' && content[i + 1] === '[' && content[i + 2] === '[') {
      let j = i + 3;
      let found = -1;
      while (j + 1 < len) {
        if (content[j] === ']' && content[j + 1] === ']') { found = j; break; }
        if (content[j] === '\n') break;
        j++;
      }
      if (found !== -1) {
        const inner = content.substring(i + 3, found);
        const bar = inner.lastIndexOf('|');
        let path = inner, spec = '';
        if (bar !== -1) { path = inner.substring(0, bar); spec = inner.substring(bar + 1); }
        path = path.trim();
        if (WIKILINK_IMAGE_EXT_RE.test(path)) {
          const lineNum = content.substring(0, i).split('\n').length;
          let width = null, height = null, alt = null;
          if (spec) {
            const sizeM = spec.trim().match(/^(\d+)(?:x(\d+))?$/i);
            if (sizeM) { width = sizeM[1]; height = sizeM[2] || null; }
            else { alt = spec.trim(); }
          }
          if (!alt) {
            const base = path.split(/[/\\]/).pop();
            alt = base ? base.replace(/\.[^.]+$/, '') : '';
          }
          const idx = embeds.length;
          embeds.push({ path, width, height, alt, line: lineNum });
          result += '<span data-wikiimg="' + token + '-' + idx + '"></span>';
          i = found + 2;
          continue;
        }
      }
    }

    result += content[i];
    i++;
  }
  return { content: result, embeds, token };
}

function restoreWikilinkImages(html, embeds, phToken) {
  if (!embeds || embeds.length === 0) return html;
  const re = new RegExp('<span\\b[^>]*\\bdata-wikiimg="' + phToken + '-(\\d+)"[^>]*><\\/span>', 'g');
  return html.replace(re, (m, idxStr) => {
    const e = embeds[parseInt(idxStr, 10)];
    if (!e) return '';
    let attrs = 'src="' + escapeHTML(e.path) + '" alt="' + escapeHTML(e.alt || '') + '"';
    if (e.width) attrs += ' width="' + e.width + '"';
    if (e.height) attrs += ' height="' + e.height + '"';
    return '<img ' + attrs + '>';
  });
}

function convertMathFences(content) {
  const lines = content.split('\n');
  const out = [];
  let i = 0;
  let inOuterFence = false;
  let outerChar = '';
  let outerLen = 0;
  let inMathFence = false;
  let mathChar = '';
  let mathLen = 0;
  const body = [];
  while (i < lines.length) {
    const line = lines[i];
    const fence = parseFenceLine(line);
    if (inOuterFence) {
      if (fence && fence.char === outerChar && fence.len >= outerLen && fence.isCloseCandidate) {
        inOuterFence = false;
      }
      out.push(line);
      i++;
      continue;
    }
    if (!inMathFence) {
      if (fence) {
        if (/^\s*(math|latex|tex)\s*$/i.test(fence.info)) {
          inMathFence = true;
          mathChar = fence.char;
          mathLen = fence.len;
          body.length = 0;
          i++;
          continue;
        }
        inOuterFence = true;
        outerChar = fence.char;
        outerLen = fence.len;
      }
      out.push(line);
      i++;
      continue;
    }
    if (fence && fence.char === mathChar && fence.len >= mathLen && fence.isCloseCandidate) {
      out.push('$$');
      for (const b of body) out.push(b);
      out.push('$$');
      inMathFence = false;
      i++;
      continue;
    }
    body.push(line);
    i++;
  }
  if (inMathFence) {
    out.push('$$');
    for (const b of body) out.push(b);
    out.push('$$');
  }
  return out.join('\n');
}

// Convert > [!TYPE] / >[!TYPE] alerts to block-level placeholders, and render alert
// body cleanly via the full pipeline so closing code fences inside alerts never corrupt
// the rest of the document and block HTML is never misnested inside <p>.
function parseAlertHeader(line) {
  const m = /^\s{0,3}>\s*\[!(info|note|tip|important|warning|caution)\](?:[ \t]+(.*))?\s*$/i.exec(line);
  if (!m) return null;
  let type = m[1].toLowerCase();
  if (type === 'info') type = 'note';
  const customTitle = m[2] && m[2].trim() ? m[2].trim() : null;
  return { type, customTitle };
}

function getAlertType(line) {
  const parsed = parseAlertHeader(line);
  return parsed ? parsed.type : null;
}

function getAlertTitleHTML(type, customTitle) {
  const icons = {
    note: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 9a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2z"/><path d="M15 3v5a1 1 0 0 0 1 1h5"/></svg>',
    tip: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>',
    important: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>',
    warning: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    caution: '<svg class="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16h.01"/><path d="M12 8v4"/><path d="M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z"/></svg>'
  };
  const titles = { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' };
  let label = titles[type] || type;
  if (customTitle) {
    label = escapeHTML(customTitle);
  }
  return '<div class="alert-title">' + (icons[type] || '') + label + '</div>';
}

function convertAlerts(content, phToken, listLineMap) {
  const token = phToken || ('fm' + (++_phSeq));
  const lines = content.split('\n');
  const result = [];
  const alertBlocks = [];
  let i = 0;
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = parseFenceLine(line);
    if (fence) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      result.push(line);
      i++;
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      i++;
      continue;
    }

    const header = parseAlertHeader(line);
    if (header) {
      const startIdx = i;
      const contentLines = [];
      const bodyLineMap = [];
      i++;
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        const stripped = lines[i].replace(/^\s{0,3}>[ \t]?/, '');
        contentLines.push(stripped);
        bodyLineMap.push(listLineMap && listLineMap[i] ? listLineMap[i] : i + 1);
        i++;
      }
      const idx = alertBlocks.length;
      const startOrigLine = listLineMap && listLineMap[startIdx] ? listLineMap[startIdx] : startIdx + 1;
      alertBlocks.push({
        type: header.type,
        title: header.customTitle,
        content: contentLines.join('\n'),
        line: startOrigLine,
        bodyLineMap,
      });
      // 用 1 行块级 div 占位 + 补足空行，保持行号零偏移，且绝不破坏内部代码围栏
      result.push('<div data-alert-start="' + token + '-' + idx + '" data-source-line="' + (startIdx + 1) + '"></div>');
      for (let k = startIdx + 1; k < i; k++) result.push('');
      continue;
    }

    result.push(line);
    i++;
  }
  return { content: result.join('\n'), alertBlocks, token };
}

function restoreAlerts(html, alertBlocks, phToken, renderOpts) {
  if (!alertBlocks || alertBlocks.length === 0) return html;
  const re = new RegExp('<div\\b[^>]*\\bdata-alert-start="' + phToken + '-(\\d+)"[^>]*><\\/div>', 'g');
  return html.replace(re, (match, idxStr) => {
    const block = alertBlocks[parseInt(idxStr, 10)];
    if (!block) return '';
    const lineM = /\bdata-source-line="(\d+)"/.exec(match);
    const lineAttr = lineM ? ' data-source-line="' + lineM[1] + '"' : (block.line ? ' data-source-line="' + block.line + '"' : '');
    const titleHTML = getAlertTitleHTML(block.type, block.title);
    let innerHtml = '';
    if (block.content.trim() !== '') {
      innerHtml = renderMarkdown(block.content, {
        ...renderOpts,
        _inAlert: true,
        _alertDepth: (renderOpts._alertDepth || 0) + 1,
        _overrideLineMap: block.bodyLineMap,
      });
    }
    return '<div class="alert alert-' + block.type + '"' + lineAttr + '>' + titleHTML + '<div class="alert-content">' + innerHtml + '</div></div>';
  });
}

function renderInlineMarkdown(text) {
  if (!text) return '';
  let out = unifiedToHtml(text).trim();
  if (out.startsWith('<p>') && out.endsWith('</p>') && out.indexOf('</p>') === out.length - 4) {
    out = out.slice(3, -4);
  }
  return out;
}

// Convert definition lists (with code-fence guard & inline Markdown rendering in dt/dd)
function convertDefLists(content) {
  const lines = content.split('\n');
  const result = [];
  let i = 0;
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inMd2Error = false;

  while (i < lines.length) {
    const line = lines[i];
    const fence = parseFenceLine(line);
    if (fence) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      result.push(line);
      i++;
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      i++;
      continue;
    }
    if (line.includes('<div class="md2-error">')) {
      inMd2Error = !line.includes('</pre></div>');
      result.push(line);
      i++;
      continue;
    }
    if (inMd2Error) {
      if (line.includes('</pre></div>')) inMd2Error = false;
      result.push(line);
      i++;
      continue;
    }
    // 跳过 4 空格 / Tab 缩进代码块
    if (/^(?: {4}|\t)/.test(line)) {
      result.push(line);
      i++;
      continue;
    }

    const trimmed = line.trim();
    if (i + 1 < lines.length) {
      const next = lines[i + 1];
      if ((next.startsWith(': ') || next === ':') &&
          trimmed !== '' &&
          !trimmed.startsWith('#') &&
          !/^[-*+]\s/.test(trimmed) &&
          !trimmed.startsWith('>') &&
          !trimmed.startsWith('|') &&
          !trimmed.startsWith('`') &&
          !trimmed.startsWith('~') &&
          !trimmed.startsWith('[') &&
          !trimmed.startsWith('<') &&
          !trimmed.startsWith('!')) {
        const dlLine = i + 1;
        const firstIdx = result.length;
        while (i < lines.length &&
               !parseFenceLine(lines[i]) &&
               !/^(?: {4}|\t)/.test(lines[i]) &&
               !lines[i].trim().startsWith('#') && !lines[i].trim().startsWith('>') &&
               lines[i].trim() !== '' && !lines[i].trim().startsWith('|') &&
               !lines[i].trim().startsWith('`') && !lines[i].trim().startsWith('~')) {
          const termLine = i + 1;
          const term = lines[i];
          result.push('<dt data-source-line="' + termLine + '">' + renderInlineMarkdown(term) + '</dt>');
          i++;
          while (i < lines.length && (lines[i].startsWith(': ') || lines[i] === ':')) {
            const defLine = i + 1;
            let def = lines[i];
            if (def.startsWith(': ')) def = def.substring(2);
            else if (def === ':') def = '';
            result.push('<dd data-source-line="' + defLine + '">' + renderInlineMarkdown(def) + '</dd>');
            i++;
          }
        }
        if (result.length > firstIdx) {
          result[firstIdx] = '<dl data-source-line="' + dlLine + '">' + result[firstIdx];
          result[result.length - 1] += '</dl>';
        }
        continue;
      }
    }
    result.push(line);
    i++;
  }
  return result.join('\n');
}

// Re-align lineMap after an external line transform (e.g. convertMd2Tables) that
// replaces multi-line blocks with <table>...</table> or <div class="md2-error">...</div>
// while keeping all non-table lines verbatim (or single-line neutralized).
function remapLineMap(prevLines, nextLines, prevMap) {
  const nextMap = new Array(nextLines.length);
  let p = 0;
  let q = 0;
  const pLen = prevLines.length;
  const qLen = nextLines.length;
  const getOrig = (idx) => (prevMap && prevMap[idx] ? prevMap[idx] : idx + 1);

  while (q < qLen) {
    if (p < pLen && prevLines[p] === nextLines[q]) {
      nextMap[q] = getOrig(p);
      p++;
      q++;
      continue;
    }
    // Check if nextLines[q] begins an HTML block emitted by md2 (<table> or <div class="md2-error">)
    if (/^\s*(?:<table\b|<div class="md2-error")/.test(nextLines[q])) {
      const startOrig = getOrig(Math.min(p, Math.max(0, pLen - 1)));
      const isErr = nextLines[q].includes('md2-error');
      let qEnd = q;
      if (isErr) {
        while (qEnd < qLen && !nextLines[qEnd].includes('</pre></div>')) qEnd++;
        if (qEnd < qLen) qEnd++;
      } else {
        while (qEnd < qLen && !nextLines[qEnd].includes('</table>')) qEnd++;
        if (qEnd < qLen) qEnd++;
      }
      for (let k = q; k < qEnd; k++) nextMap[k] = startOrig;
      // Advance p to the matching line after the emitted block
      if (qEnd < qLen) {
        const anchor = nextLines[qEnd];
        let foundP = -1;
        for (let scan = p + 1; scan < pLen; scan++) {
          if (prevLines[scan] === anchor) {
            // Confirm next line also matches if available to avoid matching a blank/duplicate line too early
            if (qEnd + 1 >= qLen || scan + 1 >= pLen || prevLines[scan + 1] === nextLines[qEnd + 1]) {
              foundP = scan;
              break;
            }
            if (foundP === -1) foundP = scan;
          }
        }
        p = foundP !== -1 ? foundP : pLen;
      } else {
        p = pLen;
      }
      q = qEnd;
      continue;
    }
    // Single-line transform (e.g. neutralizeDelimiterRow)
    nextMap[q] = getOrig(Math.min(p, Math.max(0, pLen - 1)));
    p++;
    q++;
  }
  return nextMap;
}

// Convert container-embedded GFM tables (lazy continuation)
// Skips fenced code blocks, <div class="md2-error"> blocks, and <pre> blocks;
// emits single-line HTML & updates lineMap so subsequent data-source-line never shifts.
function convertContainerTables(content, prevLineMap) {
  const lines = content.split('\n');
  const result = [];
  const nextLineMap = [];
  const origOf = (idx) => (prevLineMap && prevLineMap[idx] ? prevLineMap[idx] : idx + 1);
  let i = 0;
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inMd2Error = false;
  let inPreBlock = false;
  let inContainer = false;
  let curContainerPrefix = '';

  while (i < lines.length) {
    const line = lines[i];

    const fence = parseFenceLine(line);
    if (fence && !inMd2Error && !inPreBlock) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      inContainer = false;
      curContainerPrefix = '';
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }

    // 跳过 md2 解析错误块（避免把 <div class="md2-error"><pre>|...|</pre></div> 误转成表格）
    if (inMd2Error) {
      if (line.includes('</pre></div>')) inMd2Error = false;
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }
    if (line.includes('<div class="md2-error">')) {
      inMd2Error = !line.includes('</pre></div>');
      inContainer = false;
      curContainerPrefix = '';
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }

    // 跳过原始 <pre> 块
    if (inPreBlock) {
      if (/<\/pre\s*>/i.test(line)) inPreBlock = false;
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }
    if (/<pre(?:\s|>)/i.test(line) && !/<\/pre\s*>/i.test(line)) {
      inPreBlock = true;
      inContainer = false;
      curContainerPrefix = '';
      result.push(line);
      nextLineMap.push(origOf(i));
      i++;
      continue;
    }

    const sp = stripContainerPrefix(line);
    if (line.trim() === '') {
      inContainer = false;
      curContainerPrefix = '';
    } else if (sp.prefix.trim() !== '') {
      inContainer = true;
      curContainerPrefix = sp.prefix;
    }

    if (i + 1 < lines.length) {
      const spNext = stripContainerPrefix(lines[i + 1]);
      if (isTableRow(sp.body) && isTableSep(spNext.body)) {
        const prevIdx = prevNonBlankLine(lines, i - 1);
        const inContainerCtx = inContainer || sp.prefix.trim() !== '';
        const adjacentNoBlank = prevIdx !== -1 && prevIdx === i - 1;
        if (inContainerCtx || adjacentNoBlank) {
          const tableStartOrig = origOf(i);
          const tableLines = [sp.body, spNext.body];
          let j = i + 2;
          while (j < lines.length) {
            const s = stripContainerPrefix(lines[j]);
            if (isTableRow(s.body)) {
              tableLines.push(s.body);
              j++;
            } else {
              break;
            }
          }
          const tableHtml = gfmTableToHtml(tableLines, tableStartOrig);
          const prefix = sp.prefix.trim() !== '' ? sp.prefix : (inContainer ? curContainerPrefix : '');
          const htmlLines = (prefix
            ? tableHtml.split('\n').map((l) => (l === '' ? l : prefix + l))
            : tableHtml.split('\n'));
          for (const hl of htmlLines) {
            result.push(hl);
            nextLineMap.push(tableStartOrig);
          }
          i = j;
          continue;
        }
      }
    }

    result.push(line);
    nextLineMap.push(origOf(i));
    i++;
  }

  return { text: result.join('\n'), lineMap: nextLineMap };
}

function isContainerLine(line) {
  const t = line.trimStart();
  return /^>/.test(t) || /^[-*+]\s/.test(t) || /^\d+[.)]\s/.test(t);
}

function isTableRow(line) {
  return /^\|.+\|$/.test(line.trim());
}

function isTableSep(line) {
  const t = line.trim();
  return /^\|(?:\s*:?-+:?\s*\|)+$/.test(t);
}
function stripContainerPrefix(line) {
  const m = line.match(/^(\s*(?:>\s*)*)([\s\S]*)$/);
  return { prefix: m[1], body: m[2] };
}

function prevNonBlankLine(lines, startIdx) {
  for (let i = startIdx; i >= 0; i--) {
    if (lines[i].trim() !== '') return i;
  }
  return -1;
}

/**
 * 切分 GFM 表格行，正确保留行内代码（`x | y` / ``a | b``）中的竖线与转义竖线 `\|`。
 */
function splitGfmTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  // 仅当末尾竖线未被转义时剥离
  if (s.endsWith('|')) {
    let bs = 0;
    for (let k = s.length - 2; k >= 0 && s[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  let i = 0;
  let codeDelimLen = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '`') {
      let run = 1;
      while (i + run < s.length && s[i + run] === '`') run++;
      if (codeDelimLen === 0) codeDelimLen = run;
      else if (run === codeDelimLen) codeDelimLen = 0;
      cur += s.slice(i, i + run);
      i += run;
      continue;
    }
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      // GFM 表格中 `\|` 始终作为字面竖线（包括行内代码内）
      cur += '|';
      i += 2;
      continue;
    }
    if (ch === '|' && codeDelimLen === 0) {
      cells.push(cur);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  cells.push(cur);
  return cells;
}

function gfmTableToHtml(tableLines, startLine) {
  const allLines = tableLines.map((l) => l.trim());
  const headerCells = splitGfmTableRow(allLines[0]);
  const colCount = headerCells.length;
  const sepCells = splitGfmTableRow(allLines[1]);
  const aligns = sepCells.map((cell) => {
    const t = cell.trim();
    if (t.startsWith(':') && t.endsWith(':')) return 'center';
    if (t.endsWith(':')) return 'right';
    if (t.startsWith(':')) return 'left';
    return null;
  });
  const dataLines = allLines.slice(2).filter((l) => l !== '');

  const lineAttr = startLine ? ' data-source-line="' + startLine + '"' : '';
  let html = '<table' + lineAttr + '><thead><tr>';
  for (let ci = 0; ci < colCount; ci++) {
    const align = aligns[ci] || null;
    const alignAttr = align ? ' align="' + align + '"' : '';
    html += '<th' + alignAttr + '>' + renderCellContent(headerCells[ci].trim()) + '</th>';
  }
  html += '</tr></thead>';

  if (dataLines.length > 0) {
    html += '<tbody>';
    for (const row of dataLines) {
      const cells = splitGfmTableRow(row);
      html += '<tr>';
      for (let ci = 0; ci < colCount; ci++) {
        const align = aligns[ci] || null;
        const alignAttr = align ? ' align="' + align + '"' : '';
        const cell = ci < cells.length ? cells[ci].trim() : '';
        html += '<td' + alignAttr + '>' + renderCellContent(cell) + '</td>';
      }
      html += '</tr>';
    }
    html += '</tbody>';
  }

  html += '</table>';
  return html;
}

function renderCellContent(text) {
  // 保护行内数学占位符 <span data-math-inline="..."></span>，避免被 escapeHTML 转义
  const mathPhs = [];
  let guarded = String(text).replace(/<span\b[^>]*\bdata-math-inline="[^"]+"[^>]*><\/span>/g, (m) => {
    const idx = mathPhs.length;
    mathPhs.push(m);
    return '%%MATHPH' + idx + '%%';
  });

  let result = escapeHTML(guarded);

  const codeSpans = [];
  result = result.replace(/`(.+?)`/g, (m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(code);
    return '%%CODE' + idx + '%%';
  });

  // 还原换行标签（escapeHTML 后为 &lt;br&gt;）
  result = result.replace(/&lt;(br\s*\/?)&gt;/gi, '<$1>');

  result = result
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2">$1</a>');

  result = result.replace(/%%CODE(\d+)%%/g, (m, idx) => {
    return '<code>' + codeSpans[parseInt(idx, 10)] + '</code>';
  });
  result = result.replace(/%%MATHPH(\d+)%%/g, (m, idx) => mathPhs[parseInt(idx, 10)] || '');

  return result;
}

// Extract abbreviations and hide from output (with fenced code-block guard)
function extractAbbreviations(content) {
  const abbrs = [];
  const lines = content.split('\n');
  const result = [];
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const fence = parseFenceLine(line);
    if (fence) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      result.push(line);
      continue;
    }
    if (inCodeBlock) {
      result.push(line);
      continue;
    }
    if (line.startsWith('*[')) {
      const bracketEnd = line.indexOf(']: ');
      if (bracketEnd !== -1) {
        const term = line.substring(2, bracketEnd);
        const def = line.substring(bracketEnd + 3);
        if (term.trim() !== '') {
          abbrs.push([term, def]);
        }
        result.push('');
        continue;
      }
    }
    result.push(line);
  }
  return { content: result.join('\n'), abbreviations: abbrs };
}

// ---- post-processing ----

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

function restoreMathBlocks(html, placeholders, phToken) {
  if (!placeholders || placeholders.length === 0) return html;
  let result = html;
  const displayRe = new RegExp('<div\\b[^>]*\\bdata-math-idx="' + phToken + '-(\\d+)"[^>]*><\\/div>', 'g');
  result = result.replace(displayRe, (match, idxStr) => {
    const ph = placeholders[parseInt(idxStr, 10)];
    if (!ph) return '';
    const text = typeof ph === 'string' ? ph : ph.text;
    const escaped = escapeHTML(decodeHtmlEntities(text));
    const lineM = /\bdata-source-line="(\d+)"/.exec(match);
    const lineVal = lineM ? lineM[1] : (ph.line ? String(ph.line) : '');
    const lineAttr = lineVal ? ' data-source-line="' + lineVal + '"' : '';
    return '<span class="math-display"' + lineAttr + '>' + escaped + '</span>';
  });
  const inlineRe = new RegExp('<span\\b[^>]*\\bdata-math-inline="' + phToken + '-(\\d+)"[^>]*><\\/span>', 'g');
  result = result.replace(inlineRe, (match, idxStr) => {
    const ph = placeholders[parseInt(idxStr, 10)];
    if (!ph) return '';
    const text = typeof ph === 'string' ? ph : ph.text;
    return escapeHTML(decodeHtmlEntities(text));
  });
  return result;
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

function embedAbbrData(html, abbreviations) {
  if (abbreviations.length === 0) return html;
  const json = JSON.stringify(abbreviations).replace(/'/g, '&#x27;');
  return html + '<div id="abbr-data" style="display:none" data-abbrs=\'' + json + '\'></div>';
}

/** 跳过单个行内 $...$ 数学片段（保护 rehypeInlineBacktickMath 产物不被高亮/脚注破坏）。 */
function matchInlineDollarMath(html, i) {
  const len = html.length;
  if (html[i] !== '$' || i + 1 >= len) return -1;
  if (i > 0 && html[i - 1] === '\\') return -1;
  if (html[i + 1] === '$' || html[i + 1] === '\n' || html[i + 1] === '\r' || html[i + 1] === '<') return -1;
  let j = i + 1;
  while (j < len) {
    const ch = html[j];
    if (ch === '\n' || ch === '\r' || ch === '<') return -1;
    if (ch === '\\' && j + 1 < len) { j += 2; continue; }
    if (ch === '$') return j + 1;
    j++;
  }
  return -1;
}

function convertHighlights(html) {
  let result = '';
  let i = 0;
  const len = html.length;
  const skipTags = new Set(['code', 'pre', 'katex', 'mermaid', 'script', 'style', 'textarea', 'svg']);
  const skipStack = [];

  while (i < len) {
    if (html[i] === '<') {
      const end = findTagEnd(html, i);
      if (end === -1) { result += html[i]; i++; continue; }
      const inner = html.substring(i + 1, end);
      const isSelfClosing = /\/\s*$/.test(inner);
      const trimmedInner = inner.trim();

      if (trimmedInner.startsWith('/')) {
        const closingTag = (trimmedInner.slice(1).trim().split(/[\s/>]/)[0] || '').toLowerCase();
        const idx = skipStack.lastIndexOf(closingTag);
        if (idx !== -1) skipStack.splice(idx, 1);
      } else if (!isSelfClosing) {
        const tagName = (trimmedInner.split(/[\s/>]/)[0] || '').toLowerCase();
        if (skipTags.has(tagName) ||
            (tagName === 'span' && /\bclass="[^"]*\bmath-display\b/.test(inner)) ||
            (tagName === 'details' && /\bclass="[^"]*\bfm-frontmatter\b/.test(inner))) {
          skipStack.push(tagName);
        }
      }

      result += html.substring(i, end + 1);
      i = end + 1;
    } else if (skipStack.length === 0 && html[i] === '$') {
      const mathEnd = matchInlineDollarMath(html, i);
      if (mathEnd !== -1) {
        result += html.substring(i, mathEnd);
        i = mathEnd;
      } else {
        result += html[i];
        i++;
      }
    } else if (skipStack.length === 0 && html[i] === '=' && html[i + 1] === '=' && (i === 0 || html[i - 1] !== '=')) {
      const end = html.indexOf('==', i + 2);
      if (end !== -1 && html[end + 2] !== '=') {
        const text = html.substring(i + 2, end);
        if (text.length > 0 && !/[\n\r]/.test(text)) {
          result += '<mark>' + text + '</mark>';
          i = end + 2;
          continue;
        }
      }
      result += '==';
      i += 2;
    } else {
      result += html[i];
      i++;
    }
  }
  return result;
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

// ---- main pipeline ----

// --- Footnote extraction (pre-processing) ---
// Extracts [^id]: definition lines, supports multi-paragraph definitions
// (continuation lines indented by at least 2 spaces or a tab).
function extractFootnotes(content) {
  const lines = content.split('\n');
  const cleaned = [];
  const definitions = [];
  let inCodeBlock = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = parseFenceLine(line);

    if (fence) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        fenceChar = fence.char;
        fenceLen = fence.len;
      } else if (fence.char === fenceChar && fence.len >= fenceLen && fence.isCloseCandidate) {
        inCodeBlock = false;
        fenceChar = '';
        fenceLen = 0;
      }
      cleaned.push(line);
      continue;
    }

    if (inCodeBlock) {
      cleaned.push(line);
      continue;
    }

    // Check for footnote definition: [^id]: text
    const defMatch = line.match(/^\[\^([^\]]+)\]\s*:\s*(.*)/);
    if (defMatch) {
      const id = defMatch[1];
      let defBody = defMatch[2];

      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (next === '' || next.startsWith('  ') || next.startsWith('\t')) {
          if (next === '') {
            defBody += '\n';
          } else {
            defBody += '\n' + next.replace(/^\s{2}|\t/, '');
          }
          j++;
        } else {
          break;
        }
      }

      definitions.push({ id, definition: defBody.trim(), line: i + 1 });
      for (let k = i; k < j; k++) cleaned.push('');
      i = j - 1;
      continue;
    }

    cleaned.push(line);
  }

  return { content: cleaned.join('\n'), definitions };
}

// --- Footnote rendering (post-processing) ---
function renderFootnotes(html, definitions) {
  if (!definitions || definitions.length === 0) return html;

  const usedIds = new Map();
  const fnIds = [];

  for (const def of definitions) {
    let baseId = def.id.toLowerCase().replace(/[\s"'<>&#]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
    if (!baseId) baseId = 'fn';
    const count = usedIds.get(baseId) || 0;
    const elementId = count === 0 ? baseId : baseId + '-' + count;
    usedIds.set(baseId, count + 1);
    fnIds.push({ id: def.id, displayId: def.id, elementId, definition: def.definition });
  }

  // Unique ref ID tracking: 1st ref -> fnref-id, 2nd ref -> fnref-id-2, ...
  const refCounts = new Map();

  let result = '';
  let i = 0;
  const skipTags = new Set(['code', 'pre', 'a', 'katex', 'script', 'style', 'textarea', 'svg']);
  const skipStack = [];

  while (i < html.length) {
    if (html[i] === '<') {
      const end = findTagEnd(html, i);
      if (end === -1) { result += html[i]; i++; continue; }
      const inner = html.substring(i + 1, end);
      const isSelfClosing = /\/\s*$/.test(inner);
      const trimmedInner = inner.trim();

      if (trimmedInner.startsWith('/')) {
        const closing = (trimmedInner.slice(1).trim().split(/[\s/>]/)[0] || '').toLowerCase();
        const idx = skipStack.lastIndexOf(closing);
        if (idx !== -1) skipStack.splice(idx, 1);
      } else if (!isSelfClosing) {
        const tagName = (trimmedInner.split(/[\s/>]/)[0] || '').toLowerCase();
        if (skipTags.has(tagName) ||
            (tagName === 'span' && /\bclass="[^"]*\bmath-display\b/.test(inner)) ||
            (tagName === 'details' && /\bclass="[^"]*\bfm-frontmatter\b/.test(inner))) {
          skipStack.push(tagName);
        }
      }

      result += html.substring(i, end + 1);
      i = end + 1;
    } else if (skipStack.length === 0 && html[i] === '$') {
      const mathEnd = matchInlineDollarMath(html, i);
      if (mathEnd !== -1) {
        result += html.substring(i, mathEnd);
        i = mathEnd;
      } else {
        result += html[i];
        i++;
      }
    } else if (skipStack.length === 0 && html[i] === '[' && html[i + 1] === '^') {
      const closeBracket = html.indexOf(']', i + 2);
      if (closeBracket !== -1 && closeBracket > i + 2) {
        const rawRefId = html.substring(i + 2, closeBracket);
        // 避免跨标签匹配
        if (!rawRefId.includes('<') && !rawRefId.includes('\n')) {
          const decodedRefId = decodeHtmlEntities(rawRefId);
          const fn = fnIds.find((f) => f.id === decodedRefId || f.id === rawRefId);
          if (fn) {
            const seen = (refCounts.get(fn.elementId) || 0) + 1;
            refCounts.set(fn.elementId, seen);
            const refDomId = seen === 1 ? 'fnref-' + fn.elementId : 'fnref-' + fn.elementId + '-' + seen;
            result += '<sup class="footnote-ref" id="' + refDomId + '">';
            result += '<a href="#fn-' + fn.elementId + '">[' + escapeHTML(fn.displayId) + ']</a>';
            result += '</sup>';
          } else {
            result += html.substring(i, closeBracket + 1);
          }
          i = closeBracket + 1;
          continue;
        }
      }
      result += html[i];
      i++;
    } else {
      result += html[i];
      i++;
    }
  }

  let section = '\n<hr class="footnotes-sep">\n<section class="footnotes">\n<ol>\n';
  for (const fn of fnIds) {
    let defHtml = unifiedToHtml(fn.definition);
    const backref = ' <a href="#fnref-' + fn.elementId + '" class="footnote-backref" title="返回文中">↩</a>';
    if (defHtml.startsWith('<p') && defHtml.endsWith('</p>')) {
      defHtml = defHtml.slice(0, -4) + backref + '</p>';
    } else {
      defHtml += backref;
    }
    section += '<li id="fn-' + fn.elementId + '" class="footnote-definition">\n' + defHtml + '\n</li>\n';
  }
  section += '</ol>\n</section>';

  return result + section;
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

function renderMarkdown(content, options) {
  const opts = options || {};
  const softBreaks = opts.softBreaks === true;
  const extendedSyntax = opts.extendedSyntax !== false;
  const inAlert = opts._inAlert === true;
  const alertDepth = opts._alertDepth || 0;
  const phToken = opts._phToken || ('fm' + (++_phSeq));

  // 0. 统一换行符为 LF 并去除文档首部 BOM
  content = String(content == null ? '' : content).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // 0.1 顶层 YAML Frontmatter → 折叠属性条（行数零偏移）
  let fmEntries = null;
  if (!inAlert && !_renderingMd2Cell) {
    const fmResult = extractFrontmatter(content, phToken);
    content = fmResult.content;
    fmEntries = fmResult.entries;
  }

  // 0.2 GitHub 风格数学围栏（```math / ```latex / ```tex）→ $$...$$
  content = convertMathFences(content);

  // 0.25 空任务项补占位
  content = normalizeEmptyTaskItems(content);

  // 0.5 列表缩进归一化（返回规范行 → 原始行号映射）
  const norm = normalizeListIndentation(content, opts.tabSize);
  content = norm.text;
  let listLineMap = norm.lineMap;
  if (Array.isArray(opts._overrideLineMap) && opts._overrideLineMap.length) {
    listLineMap = listLineMap.map((n) => opts._overrideLineMap[n - 1] || n);
  }

  // 1. Extract abbreviations (with fence guard)
  const abbrResult = inAlert ? { content, abbreviations: [] } : extractAbbreviations(content);
  const abbreviations = abbrResult.abbreviations;

  // 2. Convert alerts (> [!NOTE] / >[!NOTE]) BEFORE math guard so code fences & math
  // inside alerts are rendered cleanly via isolated recursive pipeline without corrupting outer doc.
  let alertBlocks = [];
  let processed = abbrResult.content;
  if (alertDepth < 8) {
    const alertResult = convertAlerts(processed, phToken, listLineMap);
    processed = alertResult.content;
    alertBlocks = alertResult.alertBlocks;
  }

  // 3. Guard math blocks (shares placeholders array with outer doc when inside an alert)
  const mathResult = guardMathBlocks(processed, phToken, opts._sharedMathPlaceholders);
  const placeholders = mathResult.placeholders;
  processed = mathResult.content;

  // 4. Convert definition lists (with fence guard + inline Markdown)
  processed = convertDefLists(processed);

  // 4.2 md2 表格（仅顶层、非重入时）+ 同步更新 listLineMap 防止后续行号偏移
  if (!_renderingMd2Cell) {
    const beforeMd2 = processed;
    const afterMd2 = convertMd2Tables(beforeMd2, {
      renderTable: renderMd2Table,
      renderCellContent: renderMd2CellContent,
    });
    if (afterMd2 !== beforeMd2) {
      listLineMap = remapLineMap(beforeMd2.split('\n'), afterMd2.split('\n'), listLineMap);
      processed = afterMd2;
    }
  }

  // 4.5 Convert container-embedded tables (skips .md2-error & <pre>, updates listLineMap)
  const ctResult = convertContainerTables(processed, listLineMap);
  processed = ctResult.text;
  listLineMap = ctResult.lineMap;

  // 4.6 Extract footnotes (only at top-level)
  let footnoteDefs = [];
  if (!inAlert && !_renderingMd2Cell) {
    const footnoteResult = extractFootnotes(processed);
    processed = footnoteResult.content;
    footnoteDefs = footnoteResult.definitions;
  }

  // 4.7 守卫 Obsidian 图片嵌入 ![[图片路径]]
  const wikiImgResult = guardWikilinkImages(processed, phToken);
  processed = wikiImgResult.content;

  // 5. Unified pipeline
  let html;
  try {
    html = getUnifiedProcessor(softBreaks).processSync(processed).toString();
  } catch (e) {
    console.error('Unified rendering error:', e);
    return '<pre>' + escapeHTML(content) + '</pre>';
  }

  // 6. 还原当前层 data-source-line（必须在还原 alert 内容之前，避免把 alert 已还原的行号二次映射）
  if (listLineMap && listLineMap.length) {
    html = html.replace(/data-source-line="(\d+)"/g, (m, n) => {
      const orig = listLineMap[parseInt(n, 10) - 1];
      return orig ? `data-source-line="${orig}"` : m;
    });
  }

  // 7. Restore alert blocks (alert body shares outer math placeholders)
  if (alertBlocks.length > 0) {
    html = restoreAlerts(html, alertBlocks, phToken, {
      softBreaks,
      extendedSyntax,
      tabSize: opts.tabSize,
      _alertDepth: alertDepth,
      _phToken: phToken,
      _sharedMathPlaceholders: placeholders,
    });
  }

  // 8. Restore YAML frontmatter pill
  if (fmEntries && fmEntries.length > 0) {
    html = restoreFrontmatter(html, fmEntries, phToken);
  }

  // 8.5 Restore Obsidian wikilink images
  html = restoreWikilinkImages(html, wikiImgResult.embeds, phToken);

  // 9. Defense-in-depth HTML sanitization
  html = sanitizeHTML(html);

  // 9b. Inject referrerpolicy="no-referrer" on <img> (without duplicating)
  html = html.replace(/<img\b([^>]*)>/g, (m, attrs) =>
    /\breferrerpolicy\s*=/i.test(attrs) ? m : '<img' + attrs + ' referrerpolicy="no-referrer">'
  );

  // 10. Convert ==highlight== BEFORE restoring math placeholders (math-safe)
  if (extendedSyntax && !inAlert) {
    html = convertHighlights(html);
  }

  // 11. Render footnotes BEFORE restoring math placeholders (math-safe)
  if (!inAlert && footnoteDefs.length > 0) {
    html = renderFootnotes(html, footnoteDefs);
  }

  // 12. Restore math blocks (both top-level and inside alerts)
  if (!inAlert) {
    html = restoreMathBlocks(html, placeholders, phToken);
  }

  // 13. Embed abbreviation data (only if present)
  if (!inAlert && abbreviations.length > 0) {
    html = embedAbbrData(html, abbreviations);
  }

  return html;
}

// 按顶层块切分并逐块渲染（所见即所得遮罩专用，见 src/modules/wysiwyg.js）。
//
// ⚠️ 块边界必须来自 remark 解析器本身（与阅读模式同一套解析），
// 不允许再用手写行级切块器：它与 CommonMark 的边界存在系统性偏差——
// 实测 `1.` 单独成行 + 缩进内容会被拆成两块，渲染出「空列表项（只剩序号）+ 独立段落」，
// 与阅读模式完全对不上（2026-10-07 真机反馈「带有序号的空行」）。
// 用解析器的 node.position 切源码，再对每块走完整 renderMarkdown 管线，
// 保证逐块渲染结果与阅读模式对同一区域的渲染一致。
// 已知局限：链接引用定义 / 脚注定义跨块引用时，单块渲染拿不到别块的定义（整篇渲染才有）。
//
// options.maxBlocks：块数超过该值时跳过逐块渲染（html 置空 + skipped 标记），
// 供调用方（wysiwyg 大文档模式）按视口按需渲染——18k 行文档每次停顿都全量渲染会卡。
// options.skipHtml：只切块边界不渲染 html（同样置 skipped 标记）——wysiwyg 全量模式
// 输入后的增量刷新只需新块边界（既有遮罩按 marker.find() 自动跟随文本，仅重挂变化块）。
// options.maxBlocks: Infinity：一块不跳（全量预渲染，wysiwyg ≤10000 行进入时的后台步骤）。
// 链接引用定义行：`[label]: 目标 "可选标题"`（CommonMark；行首缩进 ≤3 空格）。
// 整篇渲染时定义被引用链接消费、不进正文；逐块渲染时定义单独成块、remark 输出为空——
// 若按空 html 处理，遮罩会被跳过、定义行以源码裸露（真机「所见即所得里 [ref-example]: URL
// 出现、阅读模式没有」，2026-10-11 用户反馈）。故整块都是定义行的块改输出零高度占位，
// 让遮罩把该行盖掉（与阅读模式可见性一致，同缩写定义单独成块的处理思路）。
const REF_DEF_LINE = /^\s{0,3}\[[^\[\]]+\]:\s*\S+(\s+("[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;
function isOnlyLinkRefDefs(slice) {
  const ls = String(slice || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let has = false;
  for (const ln of ls) {
    if (!ln.trim()) continue;
    if (!REF_DEF_LINE.test(ln)) return false;
    has = true;
  }
  return has;
}

// 裸闭合标签行（如孤立的 `</p>` / `</details>`）：remark 把这类行切成 type-7 HTML 块，
// 渲染为空（阅读模式不可见）；逐块渲染同样为空——若按空 html 处理，遮罩被跳过、
// 该行以源码裸露在 WYSIWYG 里（阅读模式没有 → 不一致，demo.md 尾部 `</p>` 行实测）。
// 与链接引用定义同法：整块都是孤闭合标签行 → 输出零高度占位，让遮罩把行盖掉。
const STRAY_CLOSE_TAG_LINE = /^\s{0,3}<\s*\/[a-zA-Z][a-zA-Z0-9]*\s*>\s*$/;
function isOnlyStrayClosingTags(slice) {
  const ls = String(slice || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let has = false;
  for (const ln of ls) {
    if (!ln.trim()) continue;
    if (!STRAY_CLOSE_TAG_LINE.test(ln)) return false;
    has = true;
  }
  return has;
}

// 未闭合裸 HTML 容器标签合并白名单——按真实管线（rehype-sanitize + parse5 全串重解析）
// 逐标签实测（2026-07-13，_work/audit-4）：这些标签的「开标签行 + 空行 + 后续内容 +
// 闭标签行」在**阅读模式**会被 parse5 并进同一个元素（如 demo.md 的 <details> 折叠块：
// 阅读是一个含列表的完整折叠框）。而 remark 按 CommonMark 遇空行即断 HTML 块，WYSIWYG
// 逐块遮罩各自渲染 → 显示「空壳容器 + 独立内容 + 裸露闭标签源码行」，与阅读不一致。
// 故块表里把这类节点向后并到闭标签行，让块切片与阅读看到同一完整元素。
// 不在名单（实测不合并）：p（浏览器遇下一个块级开标签即隐式闭合）、table/tr/th/td/
// tbody/thead/tfoot（parse5 表格解析特殊，片段化输出）、form/html（rehype-sanitize 剥除
// 开标签）——这些阅读与逐块同样片段化，天然一致，无需合并。pre/script/style/textarea
// 是 type-4 块（remark 本就连闭标签一起成块），也不涉及。
const OPEN_CONTAINER_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'dd', 'details', 'dialog',
  'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'menu', 'nav',
  'noframes', 'ol', 'section', 'summary', 'ul',
]);

function renderMarkdownBlocks(content, options) {
  const mdRaw = String(content == null ? '' : content);
  if (!mdRaw.trim()) return [];
  // 与 renderMarkdown 主流程一致：先统一换行，避免 \r 污染行首判定与行数
  // 空任务项补占位，让 - [ ]（无描述）也能被 remark-gfm 识别为 checkbox
  const md = normalizeEmptyTaskItems(mdRaw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  const lines = md.split('\n');
  const fmResult = extractFrontmatter(md, 'blkfm');
  const mathResult = guardMathBlocks(fmResult.content);
  let tree;
  try {
    tree = unified()
      .use(remarkParse)
      .use(remarkGfm, { singleTilde: false })
      .parse(mathResult.content);
  } catch (e) {
    console.error('renderMarkdownBlocks: 解析失败，交由调用方回退:', e);
    return null;
  }
  const children = (tree && tree.children) || [];
  const skipHtml = !!(options && (options.skipHtml ||
    (options.maxBlocks && children.length > options.maxBlocks)));
  const blocks = [];
  if (fmResult.endLine > 0) {
    blocks.push({ start: 0, end: fmResult.endLine, html: '', skipped: skipHtml });
  }
  for (const node of children) {
    if (!node || !node.position) continue;
    const start = node.position.start.line - 1; // 0-based
    const end = node.position.end.line;         // 开区间
    if (end <= start || start < 0 || end > lines.length) continue;
    // 紧凑列表按项切块（2026-10-21 用户反馈「光标在列表某项，兄弟项也显示源码」——
    // 应只显示光标所在列表项的源码，兄弟项保持渲染态）：块内**无空行**（紧凑列表）且
    // 项数 > 1 时拆成逐项块，每个顶层项一个块（含其嵌套子项行段）。松散列表（项间空行）
    // 不拆：空行是真实源行，拆项会把空行裸露成可见行、渲染间距改变，保持整块（= 用户
    // 口径「所在块显示源码」）。逐项块的片段高度（li + 项间距 4px，末项 +14px 列表底距，
    // 见 styles.css wysiwyg-mask-li-mid 规则与 S43 等高口径）与整列表遮罩对应区段逐像素
    // 一致 → 渲染态外观与整块时完全相同，仅「点哪项哪项变源码」的粒度变细。
    if (node.type === 'list') {
      const items = (node.children || []).filter((c) => c && c.position);
      const noBlank = !lines.slice(start, end).some((l) => (l || '').trim() === '');
      if (noBlank && items.length > 1) {
        items.forEach((li, k) => {
          blocks.push({
            start: li.position.start.line - 1,
            end: li.position.end.line,
            html: '',
            skipped: skipHtml,
            listItem: true,
            listItemPos: (k === 0 ? 'first' : k === items.length - 1 ? 'last' : 'middle'),
          });
        });
        continue;
      }
    }
    blocks.push({ start, end, html: '', skipped: skipHtml });
  }
  // 展示公式行段并回：占位 div 的 line 是 1-based 起始行，text 是含定界符的公式全文，
  // 行数 = text 换行数 + 1（与 guardMathBlocks 补的行数一致），整段必须作为一个块，
  // 逐块渲染（renderMarkdown(slice)）才会走到同一套公式守卫，输出与阅读模式一致。
  for (const ph of (mathResult.placeholders || [])) {
    if (!ph || ph.display !== true || !ph.line) continue;
    const s = ph.line - 1;
    const e = Math.min(lines.length, s + String(ph.text || '').split('\n').length);
    if (e <= s) continue;
    let target = null;
    for (const b of blocks) {
      if (b.start <= s && s < b.end) { target = b; break; }
    }
    if (target) {
      target.start = Math.min(target.start, s);
      target.end = Math.max(target.end, e);
    } else {
      blocks.push({ start: s, end: e, html: '', skipped: skipHtml });
    }
  }
  // 未闭合裸 HTML 容器合并（与上面公式区合并同位、同模式）：节点行段只到空行（CommonMark），
  // 阅读模式 parse5 却把内容并进容器元素直到 </T>（见 OPEN_CONTAINER_TAGS 注释的实测）。
  // 扫描闭标签行时跳过围栏代码块内部，避免代码里的 `</div>` 文本提前截断。
  for (const node of children) {
    if (!node || node.type !== 'html' || typeof node.value !== 'string' || !node.position) continue;
    const val = node.value;
    const first = val.split('\n').find((l) => l.trim());
    const om = first && first.match(/^\s{0,3}<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*?)>/);
    if (!om) continue;
    const tag = om[1].toLowerCase();
    if (!OPEN_CONTAINER_TAGS.has(tag)) continue;
    if (om[2].trim().endsWith('/')) continue; // 自闭合
    if (new RegExp('</' + tag + '[\\s>/]', 'i').test(val)) continue; // 块内已闭合
    const start0 = node.position.start.line - 1;
    const b = blocks.find((x) => x.start <= start0 && start0 < x.end);
    if (!b) continue;
    let fence = null;
    let found = -1;
    const cap = Math.min(lines.length, b.end + 600); // 上限防病态文档
    for (let li = b.end; li < cap; li++) {
      const ln = lines[li] || '';
      const fm = ln.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fm) {
        if (!fence) fence = fm[1][0];
        else if (fm[1][0] === fence) fence = null;
        continue;
      }
      if (fence) continue;
      if (new RegExp('^\\s{0,3}</' + tag + '\\b', 'i').test(ln)) { found = li + 1; break; }
    }
    if (found > b.end) b.end = found; // 后续重叠块由下面的相邻/重叠合并吃掉
  }
  blocks.sort((a, b) => a.start - b.start);
  // 相邻/重叠段合并（两个公式区与同一块相交、或紧挨的两个区被同一节点覆盖时兜底）
  for (let k = 1; k < blocks.length; k++) {
    if (blocks[k].start < blocks[k - 1].end) {
      blocks[k - 1].end = Math.max(blocks[k - 1].end, blocks[k].end);
      blocks.splice(k, 1);
      k--;
    }
  }
  // 范围稳定后统一渲染（跳过空块）。htmlCache（2026-11-01 性能）：块最终 HTML 缓存
  //（wysiwyg 侧跨进入复用，键 = 块源文本 slice），命中跳过整条 renderMarkdown 管线
  // 并给块打 finalHtml 标记（调用方据此跳过同步后处理）。
  const htmlCache = (options && options.htmlCache instanceof Map) ? options.htmlCache : null;
  const out = [];
  for (const b of blocks) {
    const slice = lines.slice(b.start, b.end).join('\n');
    if (!slice.trim()) continue;
    let html = '';
    let renderFailed = false;
    let fromCache = false;
    if (!b.skipped) {
      const cached = htmlCache ? htmlCache.get(slice) : undefined;
      if (typeof cached === 'string' && cached) {
        html = cached;
        fromCache = true;
      } else {
        try {
          html = renderMarkdown(slice, options) || '';
        } catch (e) {
          console.error('renderMarkdownBlocks: 块渲染失败，该块保持源码态:', e);
          html = '';
          renderFailed = true;
        }
        // 渲染为空的「按设计不可见」块：链接引用定义 / 孤闭合标签行 → 输出零高度占位
        // （遮罩盖行，与阅读模式可见性一致）。只在源文判定为纯此类行时替换，
        // 渲染失败（同样为空）仍保持源码态可见。
        if (html === '' && slice.trim() && !renderFailed &&
            (isOnlyLinkRefDefs(slice) || isOnlyStrayClosingTags(slice))) {
          html = '<div class="wysiwyg-block-hidden"></div>';
        }
      }
    }
    // listItem/listItemPos 是逐项列表块的标签（遮罩片段底距 / 活动块 edge-bottom 判定用），
    // 必须随块传出——此处重建对象时漏掉会让下游拿到 undefined（2026-10-21 单测实测）。
    // finalHtml：html 来自最终缓存（同步后处理已含），调用方挂遮罩时据此跳过后处理。
    out.push(b.listItem
      ? { start: b.start, end: b.end, html, skipped: b.skipped, listItem: true, listItemPos: b.listItemPos, finalHtml: fromCache }
      : { start: b.start, end: b.end, html, skipped: b.skipped, finalHtml: fromCache });
  }
  return out;
}

// Export for Node.js bundling; also expose as global for browser
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { renderMarkdown, renderMarkdownBlocks };
}
return { renderMarkdown, renderMarkdownBlocks };
