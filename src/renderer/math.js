const { visit } = require('unist-util-visit');
const {
  nextPlaceholderToken,
  parseFenceLine,
  escapeHTML,
  decodeHtmlEntities,
} = require('./sanitize.js');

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

function guardMathBlocks(content, phToken, sharedPlaceholders) {
  const token = phToken || nextPlaceholderToken();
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

module.exports = {
  rehypeInlineBacktickMath,
  rehypeInlineDollarBacktickMath,
  countBacktickPrefix,
  isAtBlockStart,
  looksLikeMath,
  looksLikeLatexMath,
  looksLikeInlineLatexMath,
  stripQuotePrefixes,
  guardMathBlocks,
  convertMathFences,
  restoreMathBlocks,
  matchInlineDollarMath,
};
