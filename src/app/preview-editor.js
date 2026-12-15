// 预览模式编辑器（Obsidian 式 Cursor-Aware Live Preview）。
//
// 核心：所有文字始终是 CM6 文档内容，用 Decoration.mark 隐藏非活动行的 Markdown 标记并套样式。
// 活动光标/选区所在行或复杂块（代码围栏 / 表格 / 独立公式 / 提示块 / 引用块 / YAML Frontmatter）
// 自动展开为原生源码供编辑，光标离开后立即无缝重新渲染，零闪烁、零丢光标、完整保留 CM6 撤销栈。

const BLOCK_TRIGGER_RE = /```|~~~|\$\$|\||^\s*>|^\s*([-*_])\s*\1\s*\1|^\s*===|^\s*:{1,3}|^\s*\[[^\]]+\]:|^\s*(?: {4}|\t)|</;

/** Pitfall #3 防御：调用 katex.render() 前剥离任何外层定界符，避免生成红色 .katex-error。 */
export function stripMathDelimiters(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\$\$|\$\$$/g, '')
    .replace(/^\\\[|\\\]$/g, '')
    .replace(/^\\\(|\\\)$/g, '')
    .replace(/^\$|\$$/g, '')
    .trim();
}

/**
 * 纯函数：按正确优先级扫描单行 Markdown 行内元素，供 Live Preview 装饰与单测共用。
 * 优先级：行内代码 → 图片 → 链接（保护 URL 不被 _ / $ 破坏）→ 行内公式 → 粗体 → 斜体 → 删除线。
 */
export function scanInlineTokens(seg) {
  const tokens = [];
  if (!seg) return tokens;

  const protectedRanges = [];
  const mathBlockedRanges = [];
  const overlaps = (ranges, s, e) => ranges.some(([a, b]) => s < b && e > a);
  const overlapsProtected = (s, e) => overlaps(protectedRanges, s, e);

  // 1) 行内代码 `code`（支持多反引号，最先保护，防止内部 ![ ] / $ / _ / * 被误判）
  const codeRe = /(`+)([^`\n]+?)\1/g;
  let m;
  while ((m = codeRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'code', start: s, end: e, delimLen: m[1].length });
    protectedRanges.push([s, e]);
    mathBlockedRanges.push([s, e]);
  }

  // 2) 行内图片 ![alt](src)（支持 <带空格路径> 与平衡一层括号 URL）
  const imgRe = /!\[([^\]\n]*)\]\((?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*")?\)/g;
  while ((m = imgRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({
      type: 'image',
      start: s,
      end: e,
      alt: m[1] || '',
      rawSrc: m[2] || m[3] || '',
    });
    protectedRanges.push([s, e]);
    mathBlockedRanges.push([s, e]);
  }

  // 3) 行内链接 [文字](url)（在 math / em / strong 之前扫描，保护 [](url) 避免 URL 中 _ / $ 被破坏）
  const linkRe = /(?<!!)\[([^\]\n]+)\]\((?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+"[^"]*")?\)/g;
  while ((m = linkRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    const textStart = s + 1;
    const textEnd = textStart + m[1].length;
    const href = m[2] || m[3] || '';
    tokens.push({
      type: 'link',
      start: s,
      end: e,
      textStart,
      textEnd,
      href,
    });
    // 保护开括号 '[' 与末尾 '](url)'，允许链接文案内部仍可渲染粗体/斜体，同时阻止公式跨链接边界
    protectedRanges.push([s, textStart]);
    protectedRanges.push([textEnd, e]);
    mathBlockedRanges.push([s, e]);
  }

  // 4) 行内公式 $...$（排除转义 \$、$$ 与货币金额如 $5 to $10）
  const mathRe = /(?<![\\$])\$(?!\s)((?:\\\$|[^$\n])*?[^\s$\\]|[^\s$\\])\$(?![$\d])/g;
  while ((m = mathRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e) || overlaps(mathBlockedRanges, s, e)) continue;
    tokens.push({ type: 'math', start: s, end: e, latex: m[1] });
    protectedRanges.push([s, e]);
  }

  // 5) 粗斜体 ***x*** + 粗体 **x** / __x__（下划线版本避开单词内 foo__bar__baz）
  const strongEmRe = /(?<![*`])\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*(?!\*)/g;
  while ((m = strongEmRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'strong-em', start: s, end: e, delimLen: 3 });
    protectedRanges.push([s, e]);
  }
  const strongStarRe = /\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g;
  while ((m = strongStarRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'strong', start: s, end: e, delimLen: 2 });
  }
  const strongUnderRe = /(?<!\w)__([^\s_](?:[^_\n]*?[^\s_])?)__(?!\w)/g;
  while ((m = strongUnderRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'strong', start: s, end: e, delimLen: 2 });
  }

  // 6) 斜体 *x* / _x_（下划线版本严格避开单词内 foo_bar_baz / a_1+b_2）
  const emStarRe = /(?<![*`])\*([^\s*`](?:[^*`\n]*?[^\s*`])?)\*(?![*])/g;
  while ((m = emStarRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'em', start: s, end: e, delimLen: 1 });
  }
  const emUnderRe = /(?<![\w_`])_([^\s_`](?:[^_`\n]*?[^\s_`])?)_(?![\w_])/g;
  while ((m = emUnderRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'em', start: s, end: e, delimLen: 1 });
  }

  // 7) 删除线 ~~x~~
  const delRe = /~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g;
  while ((m = delRe.exec(seg))) {
    const s = m.index;
    const e = s + m[0].length;
    if (overlapsProtected(s, e)) continue;
    tokens.push({ type: 'del', start: s, end: e, delimLen: 2 });
  }

  return tokens;
}

export function createPreviewEditor({ State, View }) {
  const { StateField, StateEffect } = State;
  const { Decoration, WidgetType, EditorView } = View;
  const MARK = Decoration.mark;

  // 触发强制重算 decorations（如切换标签、切换主题、更新 resolveImage 回调）
  const redecorateEffect = StateEffect.define();

  // 标记符号（隐藏）的 class
  const CLS_MARK = 'cm-pv-mark';

  function toRoman(n) {
    const map = [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let out = '';
    for (const [v, s] of map) while (n >= v) { out += s; n -= v; }
    return out;
  }

  // ---- 列表标记 widget：把 "- " / "1. " / "- [x] " 换成可见的 bullet / 序号 / checkbox ----
  class ListMarkerWidget extends WidgetType {
    constructor(kind, text, checked, level, toggle, lineNum = 0) {
      super();
      this.kind = kind;       // 'task' | 'ul' | 'ol'
      this.text = text;       // 原始标记（用于序号）
      this.checked = checked; // 任务勾选态
      this.level = level;     // 缩进层级（0/1/2...）
      this.toggle = toggle;   // 点击任务框的回调（checked）
      this.lineNum = lineNum; // 1-based 行号（必须纳入 eq() 避免增删上方行后复用旧闭包）
    }
    eq(other) {
      return other.kind === this.kind &&
        other.text === this.text &&
        other.checked === this.checked &&
        other.level === this.level &&
        other.lineNum === this.lineNum;
    }
    toDOM() {
      const span = document.createElement('span');
      span.className = 'cm-pv-listmark';
      if (this.kind === 'task') {
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = !!this.checked;
        box.className = 'cm-pv-task';
        box.setAttribute('aria-label', 'Task checkbox');
        if (this.toggle) {
          box.addEventListener('mousedown', (e) => {
            // 阻止 CM6 抢焦点/展开源码；直接定点切换源码里的 [ ]/[x]
            e.preventDefault();
            e.stopPropagation();
            this.toggle(!this.checked);
          });
        }
        span.appendChild(box);
      } else if (this.kind === 'ol') {
        const num = parseInt(this.text, 10) || 1;
        const labels = ['ol-decimal', 'ol-alpha', 'ol-roman'];
        span.className = 'cm-pv-listmark ' + (labels[Math.min(this.level, 2)] || 'ol-decimal');
        span.textContent = this.level === 1 ? String.fromCharCode(97 + ((num - 1) % 26)) + '.'
          : this.level === 2 ? toRoman(num) + '.'
          : num + '.';
      } else {
        const bullets = ['•', '◦', '▪'];
        span.className = 'cm-pv-listmark ul-lv' + Math.min(this.level, 2);
        span.textContent = bullets[Math.min(this.level, 2)];
      }
      return span;
    }
    ignoreEvent(e) {
      return Boolean(e && e.target && e.target.closest && e.target.closest('input.cm-pv-task'));
    }
  }

  // ---- 行内公式 widget：$...$ → KaTeX ----
  class MathWidget extends WidgetType {
    constructor(latex, display) {
      super();
      this.latex = stripMathDelimiters(latex);
      this.display = !!display;
    }
    eq(other) { return other.latex === this.latex && other.display === this.display; }
    toDOM() {
      const span = document.createElement('span');
      span.className = 'cm-pv-math' + (this.display ? ' cm-pv-math-display' : '');
      const katex = window.katex;
      if (katex && this.latex) {
        try {
          katex.render(this.latex, span, { displayMode: this.display, throwOnError: false, strict: 'ignore' });
        } catch (_) {
          span.textContent = this.latex;
        }
      } else {
        span.textContent = this.latex;
      }
      return span;
    }
    ignoreEvent() { return false; }
  }

  // ---- 行内图片 widget：![alt](src) → 内嵌图片 + 点击灯箱 ----
  class ImageWidget extends WidgetType {
    constructor(alt, rawSrc, resolvedSrc, onImageClick) {
      super();
      this.alt = alt || '';
      this.rawSrc = rawSrc || '';
      this.resolvedSrc = resolvedSrc || '';
      this.onImageClick = onImageClick || null;
    }
    eq(other) {
      return other.alt === this.alt &&
        other.rawSrc === this.rawSrc &&
        other.resolvedSrc === this.resolvedSrc;
    }
    toDOM() {
      const wrap = document.createElement('span');
      wrap.className = 'cm-pv-img-wrap';
      const showFallback = () => {
        wrap.innerHTML = '';
        const fb = document.createElement('span');
        fb.className = 'cm-pv-img-fallback';
        fb.textContent = this.alt || this.rawSrc || 'Image';
        fb.title = this.rawSrc;
        wrap.appendChild(fb);
      };
      if (!this.resolvedSrc) {
        showFallback();
        return wrap;
      }
      const img = document.createElement('img');
      img.className = 'cm-pv-img';
      img.src = this.resolvedSrc;
      img.alt = this.alt;
      img.title = this.alt || this.rawSrc;
      img.loading = 'lazy';
      img.addEventListener('error', showFallback, { once: true });
      if (this.onImageClick) {
        img.addEventListener('click', (e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return; // 允许修饰键点击展开编辑源码
          e.preventDefault();
          e.stopPropagation();
          this.onImageClick(img.src);
        });
      }
      wrap.appendChild(img);
      return wrap;
    }
    ignoreEvent(e) {
      if (!e || !e.target || !e.target.closest) return false;
      if (e.metaKey || e.ctrlKey || e.altKey) return false;
      return Boolean(e.target.closest('img.cm-pv-img'));
    }
  }

  // ---- 复杂块 widget（光标移开时真渲染，点击/移入光标立即展开源码编辑） ----
  class RenderedBlockWidget extends WidgetType {
    constructor(html, startLine, endLine, themeKey, hooks) {
      super();
      this.html = html;
      this.startLine = startLine; // 0-based
      this.endLine = endLine;     // 1-based inclusive
      this.themeKey = themeKey || '';
      this.hooks = hooks;
    }
    eq(other) {
      return other.html === this.html &&
        other.startLine === this.startLine &&
        other.endLine === this.endLine &&
        other.themeKey === this.themeKey;
    }
    toDOM(view) {
      const node = document.createElement('div');
      node.className = 'markdown-body cm-pv-block';
      node.innerHTML = this.html;

      // 解析块内相对图片路径 & 绑定灯箱
      node.querySelectorAll('img').forEach((img) => {
        const rawSrc = img.getAttribute('src') || '';
        if (rawSrc && this.hooks && typeof this.hooks.resolveImage === 'function') {
          try {
            const resolved = this.hooks.resolveImage(rawSrc);
            if (resolved) img.setAttribute('src', resolved);
          } catch (_) {}
        }
        img.loading = 'lazy';
        if (this.hooks && typeof this.hooks.onImageClick === 'function') {
          img.addEventListener('click', (e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            this.hooks.onImageClick(img.src);
          });
        }
      });

      // 块内任务复选框（引用/Callout 内的任务列表）：解锁禁用态并支持直接切换源码
      const checkboxes = Array.from(node.querySelectorAll('input[type="checkbox"]'));
      if (checkboxes.length && this.hooks && typeof this.hooks.onTaskToggle === 'function') {
        const taskLines = [];
        if (view) {
          const doc = view.state.doc;
          const sLn = Math.max(1, this.startLine + 1);
          const eLn = Math.min(doc.lines, Math.max(sLn, this.endLine || sLn));
          for (let ln = sLn; ln <= eLn; ln++) {
            if (/^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[[ xX]\]/.test(doc.line(ln).text)) {
              taskLines.push(ln);
            }
          }
        }
        checkboxes.forEach((box, idx) => {
          box.disabled = false;
          const li = box.closest('[data-source-line], [data-src-line]');
          const attrLine = li ? parseInt(li.getAttribute('data-source-line') || li.getAttribute('data-src-line') || '0', 10) : 0;
          const targetLine = attrLine > 0 ? attrLine : (taskLines[idx] || 0);
          if (!targetLine) return;
          box.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const next = !box.checked;
            box.checked = next;
            this.hooks.onTaskToggle(targetLine, next);
          });
          box.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
        });
      }

      // 块内链接：Mod+Click 打开，普通点击允许冒泡触发展开源码
      node.querySelectorAll('a[href]').forEach((a) => {
        a.addEventListener('click', (e) => {
          const href = a.getAttribute('href') || '';
          if (!href) return;
          e.preventDefault();
          if ((e.metaKey || e.ctrlKey) && this.hooks && typeof this.hooks.onOpenLink === 'function') {
            e.stopPropagation();
            this.hooks.onOpenLink(href);
          }
        });
      });

      if (this.hooks && this.hooks.postProcess) {
        try { this.hooks.postProcess(node); } catch (_) {}
      }

      // 点击块空白/正文区：优先定位到被点元素的 data-source-line，展开源码供编辑
      node.addEventListener('click', (e) => {
        const t = e.target;
        if (t && t.closest) {
          if (t.closest('.code-copy, .mermaid-toolbar, .mermaid-action-btn, input[type="checkbox"], img, summary')) return;
          if ((e.metaKey || e.ctrlKey) && t.closest('a')) return;
          if (!e.metaKey && !e.ctrlKey && t.closest('.mermaid-container.mermaid-zoomable')) return;
        }
        if (!view) return;
        const srcEl = t && t.closest ? t.closest('[data-source-line], [data-src-line]') : null;
        const srcAttr = srcEl ? parseInt(srcEl.getAttribute('data-source-line') || srcEl.getAttribute('data-src-line') || '0', 10) : 0;
        const targetLn = srcAttr > 0 ? srcAttr : this.startLine + 1;
        const ln = Math.max(1, Math.min(view.state.doc.lines, targetLn));
        const pos = view.state.doc.line(ln).from;
        view.dispatch({ selection: { anchor: pos } });
        view.focus();
      });

      return node;
    }
    ignoreEvent(e) {
      if (!e || !e.target || !e.target.closest) return false;
      const t = e.target;
      if (t.closest('.code-copy, .mermaid-toolbar, .mermaid-action-btn, input[type="checkbox"], img, summary')) return true;
      if ((e.metaKey || e.ctrlKey) && t.closest('a')) return true;
      if (!e.metaKey && !e.ctrlKey && t.closest('.mermaid-container.mermaid-zoomable')) return true;
      return false;
    }
  }

  /** 判断当前选择集合是否与 1-based 行区间 [startLine, endLine] 相交。 */
  function rangesIntersectLines(activeRanges, startLine, endLine) {
    for (const r of activeRanges) {
      if (r.fromLine <= endLine && r.toLine >= startLine) return true;
    }
    return false;
  }

  /** 扫描文档生成 decorations。按 doc + softBreaks 缓存复杂块，并对纯正文单行输入走快速复用路径。 */
  function createBuilder(renderer, hooks) {
    let cachedDoc = null;
    let cachedSoftBreaks = false;
    let cachedBlocks = [];
    let cachedComplexLines = new Set();

    function canReuseBlocksOnInlineEdit(prevDoc, nextDoc, tr) {
      if (!prevDoc || !cachedBlocks.length) return false;
      if (prevDoc.lines !== nextDoc.lines) return false;
      let canReuse = true;
      tr.changes.iterChanges((fromA, toA, fromB, toB) => {
        if (!canReuse) return;
        const startA = prevDoc.lineAt(fromA).number;
        const endA = prevDoc.lineAt(toA).number;
        const startB = nextDoc.lineAt(fromB).number;
        const endB = nextDoc.lineAt(toB).number;
        if (startA !== endA || startB !== endB || startA !== startB) {
          canReuse = false;
          return;
        }
        // 编辑行若在任一复杂块内部或紧邻上下 1 行，或位于文档首行（可能触发 frontmatter），必须重解析
        if (
          startB <= 2 ||
          cachedComplexLines.has(startB) ||
          cachedComplexLines.has(startB - 1) ||
          cachedComplexLines.has(startB + 1)
        ) {
          canReuse = false;
          return;
        }
        const oldText = prevDoc.line(startA).text;
        const newText = nextDoc.line(startB).text;
        if (BLOCK_TRIGGER_RE.test(oldText) || BLOCK_TRIGGER_RE.test(newText)) {
          canReuse = false;
        }
      });
      return canReuse;
    }

    function getParsedBlocks(doc, tr = null) {
      const softBreaks = Boolean(hooks && typeof hooks.getSoftBreaks === 'function' ? hooks.getSoftBreaks() : false);
      if (doc === cachedDoc && softBreaks === cachedSoftBreaks) return cachedBlocks;

      if (tr && tr.docChanged && softBreaks === cachedSoftBreaks && canReuseBlocksOnInlineEdit(cachedDoc, doc, tr)) {
        cachedDoc = doc;
        return cachedBlocks;
      }

      cachedDoc = doc;
      cachedSoftBreaks = softBreaks;
      cachedBlocks = [];
      cachedComplexLines = new Set();
      if (renderer && renderer.renderMarkdownBlocks) {
        try {
          cachedBlocks = renderer.renderMarkdownBlocks(doc.toString(), { softBreaks }) || [];
        } catch (_) {
          cachedBlocks = [];
        }
      }
      return cachedBlocks;
    }

    return function buildDecorations(state, tr = null) {
      const ranges = [];
      const addMark = (from, to, cls, attributes) => {
        if (to <= from) return;
        const spec = attributes ? { class: cls, attributes } : { class: cls };
        ranges.push(MARK(spec).range(from, to));
      };
      const addWidget = (from, to, widget, block = false) => {
        if (to <= from) return;
        ranges.push(Decoration.replace({ widget, block: !!block }).range(from, to));
      };

      const doc = state.doc;
      const themeKey = hooks && typeof hooks.getThemeKey === 'function' ? hooks.getThemeKey() : '';
      const activeRanges = state.selection.ranges.map((r) => ({
        from: r.from,
        to: r.to,
        fromLine: doc.lineAt(r.from).number,
        toLine: doc.lineAt(r.to).number,
      }));
      const isLineActive = (lineNum) => rangesIntersectLines(activeRanges, lineNum, lineNum);

      // 1. 复杂块（围栏代码 / 表格 / 独立公式 / Callout / 块级引用 / YAML Frontmatter）：
      //    P0 修复：无论光标是否落在块内，都先将整个块的行范围加入 complexLines，
      //    杜绝进入块后其余非光标行落入行内 Markdown 正则循环（破坏 # 注释 / foo_bar / $VAR / - flag）。
      const complexLines = new Set();
      const blocks = getParsedBlocks(doc, tr);
      for (const b of blocks) {
        const html = b.html || '';
        const first = html.match(/^<([\w-]+)/i);
        const tag = first ? first[1].toLowerCase() : '';
        const isComplex =
          tag === 'pre' ||
          tag === 'table' ||
          tag === 'span' ||
          tag === 'div' ||
          tag === 'blockquote' ||
          tag === 'details';
        if (!isComplex) continue;

        const startLine = Math.max(1, b.start + 1);
        const endLine = Math.min(doc.lines, b.end);
        if (endLine < startLine) continue;

        for (let l = startLine; l <= endLine; l++) complexLines.add(l);

        // 光标位于该复杂块内部：保持源码态展开，不盖 widget！
        if (rangesIntersectLines(activeRanges, startLine, endLine)) continue;

        const from = doc.line(startLine).from;
        const to = doc.line(endLine).to;
        if (to > from) {
          addWidget(from, to, new RenderedBlockWidget(html, b.start, endLine, themeKey, hooks), true);
        }
      }
      cachedComplexLines = complexLines;

      // 2. 逐行 Live Preview：非活动行隐藏 Markdown 标记并渲染行内组件；活动行展开原始语法标记
      for (let ln = 0; ln < doc.lines; ln++) {
        const lineNum = ln + 1;
        if (complexLines.has(lineNum)) continue;
        const line = doc.line(lineNum);
        const text = line.text;
        const base = line.from;
        const fullFrom = base;
        const fullTo = base + text.length;
        const active = isLineActive(lineNum);

        // 标题：非活动行隐藏 # 标记；活动行展开 # 供编辑，同时保留标题分级排版防止高度跳变
        const hm = text.match(/^(#{1,6})(\s+)(.*)$/);
        if (hm) {
          const skip = hm[1].length + hm[2].length;
          if (!active) {
            addMark(base, base + skip, CLS_MARK);
          }
          addMark(base + skip, fullTo, 'cm-pv-h' + hm[1].length);
          applyInlineDecorations(text.slice(skip), base + skip, active, addMark, addWidget, hooks);
          continue;
        }

        // 引用（未命中复杂块或处于活动行时的单行兜底）
        const qm = text.match(/^(\s*(?:>\s?)+)(.*)$/);
        if (qm) {
          if (!active) {
            addMark(base, base + qm[1].length, CLS_MARK);
            addMark(base + qm[1].length, fullTo, 'cm-pv-quote');
          }
          applyInlineDecorations(qm[2], base + qm[1].length, active, addMark, addWidget, hooks);
          continue;
        }

        // 分割线：非活动行渲染水平细线，活动行展开原始 ---
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text)) {
          if (!active) addMark(fullFrom, fullTo, 'cm-pv-hr');
          continue;
        }

        // 列表标记：非活动行替换为可见的 checkbox / bullet / 序号；活动行展开原始标记
        const lm = text.match(/^(\s*)([-*+]\s+\[([ xX])\]\s+|([-*+])\s+|(\d+)[.)]\s+)(.*)$/);
        let off = 0;
        if (lm) {
          off = lm[1].length + lm[2].length;
          if (!active) {
            const from = base + lm[1].length;
            const to = from + lm[2].length;
            const level = Math.floor(lm[1].replace(/\t/g, '  ').length / 2);
            let marker;
            if (lm[3] !== undefined) {
              const toggle = (checked) => {
                if (hooks && hooks.onTaskToggle) hooks.onTaskToggle(lineNum, checked);
              };
              marker = new ListMarkerWidget('task', lm[2], lm[3].toLowerCase() === 'x', level, toggle, lineNum);
            } else if (lm[5] !== undefined) {
              marker = new ListMarkerWidget('ol', lm[5], false, level, null, lineNum);
            } else {
              marker = new ListMarkerWidget('ul', lm[4], false, level, null, lineNum);
            }
            addWidget(from, to, marker, false);
          }
        }

        applyInlineDecorations(text.slice(off), base + off, active, addMark, addWidget, hooks);
      }

      return Decoration.set(ranges, true);
    };
  }

  /** 将 scanInlineTokens 的扫描结果转为 CM6 marks 与 widgets。 */
  function applyInlineDecorations(seg, segBase, active, addMark, addWidget, hooks) {
    if (!seg) return;
    const tokens = scanInlineTokens(seg);

    const addInlineStyle = (s, e, markCls, delimLen) => {
      const a = segBase + s;
      const b = segBase + e;
      if (!active) {
        addMark(a, a + delimLen, CLS_MARK);
        addMark(a + delimLen, b - delimLen, markCls);
        addMark(b - delimLen, b, CLS_MARK);
      } else {
        addMark(a + delimLen, b - delimLen, markCls);
      }
    };

    for (const tok of tokens) {
      if (tok.type === 'code') {
        addInlineStyle(tok.start, tok.end, 'cm-pv-code', tok.delimLen);
      } else if (tok.type === 'image') {
        if (!active) {
          let resolved = tok.rawSrc;
          if (hooks && typeof hooks.resolveImage === 'function') {
            try { resolved = hooks.resolveImage(tok.rawSrc) || ''; }
            catch (_) { resolved = ''; }
          }
          addWidget(
            segBase + tok.start,
            segBase + tok.end,
            new ImageWidget(tok.alt, tok.rawSrc, resolved, hooks && hooks.onImageClick),
            false
          );
        }
      } else if (tok.type === 'link') {
        const a = segBase + tok.start;
        const textStart = segBase + tok.textStart;
        const textEnd = segBase + tok.textEnd;
        const attrs = { 'data-href': tok.href, title: tok.href };
        if (!active) {
          addMark(a, textStart, CLS_MARK);
          addMark(textStart, textEnd, 'cm-pv-link', attrs);
          addMark(textEnd, segBase + tok.end, CLS_MARK);
        } else {
          addMark(textStart, textEnd, 'cm-pv-link', attrs);
        }
      } else if (tok.type === 'math') {
        if (!active) {
          addWidget(segBase + tok.start, segBase + tok.end, new MathWidget(tok.latex, false), false);
        }
      } else if (tok.type === 'strong-em') {
        addInlineStyle(tok.start, tok.end, 'cm-pv-strong cm-pv-em', tok.delimLen);
      } else if (tok.type === 'strong') {
        addInlineStyle(tok.start, tok.end, 'cm-pv-strong', tok.delimLen);
      } else if (tok.type === 'em') {
        addInlineStyle(tok.start, tok.end, 'cm-pv-em', tok.delimLen);
      } else if (tok.type === 'del') {
        addInlineStyle(tok.start, tok.end, 'cm-pv-del', tok.delimLen);
      }
    }
  }

  /** 创建 CM6 扩展：StateField 在文档变化、光标/选区移动或手动 redecorate 时平滑更新。 */
  function createExtension({ renderer, hooks }) {
    const build = createBuilder(renderer, hooks);
    const field = StateField.define({
      create(state) { return build(state, null); },
      update(decos, tr) {
        const forceRedecorate = tr.effects.some((ef) => ef.is(redecorateEffect));
        if (tr.docChanged || tr.selection || forceRedecorate) {
          return build(tr.state, tr);
        }
        return decos.map(tr.changes);
      },
      provide: (f) => EditorView.decorations.from(f),
    });

    // Mod+Click 点击 Live Preview 链接（支持活动行与非活动行）
    const linkHandler = EditorView.domEventHandlers({
      mousedown(event) {
        if (!(event.metaKey || event.ctrlKey)) return false;
        const linkEl = event.target && event.target.closest ? event.target.closest('.cm-pv-link[data-href]') : null;
        if (!linkEl) return false;
        const href = linkEl.getAttribute('href') || linkEl.getAttribute('data-href') || '';
        if (!href) return false;
        event.preventDefault();
        event.stopPropagation();
        if (hooks && typeof hooks.onOpenLink === 'function') {
          hooks.onOpenLink(href);
        }
        return true;
      },
    });

    return [field, linkHandler];
  }

  return {
    createExtension,
    RenderedBlockWidget,
    ImageWidget,
    MathWidget,
    ListMarkerWidget,
    redecorateEffect,
    CLS_MARK,
  };
}
