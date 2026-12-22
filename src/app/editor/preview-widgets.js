import { t as tr } from '../i18n.js';
import { actionButton, openWidgetPopover, renderFormula } from './preview-popovers.js';
import { createMathBlockWidget, mountMermaid } from './preview-drawers.js';

export function createWidgets(WidgetType) {
  function toRoman(n) {
    if (n < 1 || n > 3999) return String(n);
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
          box.addEventListener('mousedown', e => e.preventDefault());
          box.addEventListener('click', e => {
            e.stopPropagation();
            this.toggle(box.checked);
          });
        }
        span.appendChild(box);
      } else if (this.kind === 'ol') {
        const num = parseInt(this.text, 10);
        const labels = ['ol-decimal', 'ol-alpha', 'ol-roman'];
        span.className = 'cm-pv-listmark ' + (labels[Math.min(this.level, 2)] || 'ol-decimal');
        span.textContent = this.level === 1 && num > 0 ? String.fromCharCode(97 + ((num - 1) % 26)) + '.'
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

  const MathBlockWidget = createMathBlockWidget(WidgetType);
  class MathWidget extends WidgetType {
    constructor(latex) {
      super();
      this.latex = latex;
    }
    eq(other) { return other.latex === this.latex; }
    toDOM(view) {
      const span = document.createElement('span');
      span.className = 'cm-pv-math';
      span.title = tr('preview.editFormula');
      renderFormula(span, this.latex, false);
      span.addEventListener('mousedown', event => event.preventDefault());
      span.addEventListener('click', event => {
        event.stopPropagation();
        if (!view.state.readOnly) openWidgetPopover(view, span, 'math');
      });
      return span;
    }
    ignoreEvent() { return true; }
  }

  class ImageWidget extends WidgetType {
    constructor(alt, rawSrc, resolvedSrc, onImageClick) {
      super();
      Object.assign(this, { alt, rawSrc, resolvedSrc, onImageClick });
    }
    eq(other) {
      return other.alt === this.alt && other.rawSrc === this.rawSrc && other.resolvedSrc === this.resolvedSrc;
    }
    toDOM(view) {
      const wrap = document.createElement('span');
      wrap.className = 'cm-pv-img-wrap';
      const img = document.createElement('img');
      img.className = 'cm-pv-img';
      img.alt = this.alt;
      img.title = this.alt || this.rawSrc;
      img.loading = 'lazy';
      const actions = document.createElement('span');
      actions.className = 'cm-pv-img-actions';
      const zoom = actionButton('preview.zoomImage', 'cm-pv-img-zoom', () => this.onImageClick(img.src));
      zoom.disabled = !this.onImageClick || !this.resolvedSrc;
      const edit = actionButton('preview.editImage', 'cm-pv-img-edit', () => openWidgetPopover(view, wrap, 'image'));
      edit.disabled = view.state.readOnly;
      actions.append(zoom, edit);
      wrap.append(img, actions);
      const unavailable = () => {
        zoom.disabled = true;
        const message = document.createElement('span');
        message.className = 'cm-pv-img-fallback';
        message.textContent = this.alt || this.rawSrc || tr('preview.editImage');
        message.title = this.rawSrc;
        img.replaceWith(message);
      };
      if (this.resolvedSrc) {
        img.addEventListener('error', unavailable, { once: true });
        img.addEventListener('click', () => zoom.click());
        img.src = this.resolvedSrc;
      } else unavailable();
      return wrap;
    }
    ignoreEvent() { return true; }
  }

  // ---- 复杂块 widget（光标移开时真渲染，点击/移入光标立即展开源码编辑） ----
  class RenderedBlockWidget extends WidgetType {
    constructor(html, startLine, endLine, themeKey, hooks, mermaidSource = null) {
      super();
      this.html = html;
      this.startLine = startLine; // 0-based
      this.endLine = endLine;     // 1-based inclusive
      this.themeKey = themeKey || '';
      this.hooks = hooks;
      this.mermaidSource = mermaidSource;
    }
    eq(other) {
      return other.html === this.html &&
        other.startLine === this.startLine &&
        other.endLine === this.endLine &&
        other.mermaidSource === this.mermaidSource && other.themeKey === this.themeKey;
    }
    toDOM(view) {
      const node = document.createElement('div');
      node.className = 'markdown-body cm-pv-block';
      if (this.mermaidSource !== null) return mountMermaid(node, view, this.mermaidSource, this.hooks);
      node.innerHTML = this.html;

      // 解析块内相对图片路径 & 绑定灯箱
      node.querySelectorAll('img').forEach((img) => {
        const rawSrc = img.getAttribute('src') || '';
        if (rawSrc && this.hooks && typeof this.hooks.resolveImage === 'function') {
          const resolved = this.hooks.resolveImage(rawSrc);
          if (resolved) img.setAttribute('src', resolved);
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
          const targetLine = attrLine > 0 ? this.startLine + attrLine : (taskLines[idx] || 0);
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
        this.hooks.postProcess(node);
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
        const targetLn = srcAttr > 0 ? this.startLine + srcAttr : this.startLine + 1;
        const ln = Math.max(1, Math.min(view.state.doc.lines, targetLn));
        const pos = view.state.doc.line(ln).from;
        view.dispatch({ selection: { anchor: pos } });
        view.focus();
      });

      return node;
    }
    ignoreEvent(e) {
      if (this.mermaidSource !== null) return true;
      if (!e || !e.target || !e.target.closest) return false;
      const t = e.target;
      if (t.closest('.code-copy, .mermaid-toolbar, .mermaid-action-btn, input[type="checkbox"], img, summary')) return true;
      if ((e.metaKey || e.ctrlKey) && t.closest('a')) return true;
      if (!e.metaKey && !e.ctrlKey && t.closest('.mermaid-container.mermaid-zoomable')) return true;
      return false;
    }
  }

  class HrWidget extends WidgetType {
    eq() { return true; }
    toDOM() {
      const rule = document.createElement('span');
      rule.className = 'cm-pv-hr-widget';
      rule.setAttribute('role', 'separator');
      return rule;
    }
    ignoreEvent() { return false; }
  }

  class CalloutTitleWidget extends WidgetType {
    constructor(type) {
      super();
      this.type = type;
    }
    eq(other) { return this.type === other.type; }
    toDOM() {
      const title = document.createElement('span');
      title.className = 'cm-pv-callout-title';
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = { note: '✎', info: 'ⓘ', tip: '✧', warning: '⚠', important: 'ⓘ', caution: '⊘' }[this.type];
      title.append(icon, this.type[0].toUpperCase() + this.type.slice(1));
      return title;
    }
    ignoreEvent() { return false; }
  }

  class CodeBlockHeaderWidget extends WidgetType {
    constructor(block) {
      super();
      this.block = block;
    }
    eq(other) {
      const a = this.block, b = other.block;
      return a.start === b.start && a.end === b.end && a.closed === b.closed &&
        a.language === b.language && a.languageFrom === b.languageFrom && a.fence === b.fence;
    }
    toDOM(view) {
      const { start, end, closed, language, languageFrom, fence } = this.block;
      const header = document.createElement('span');
      header.className = 'cm-pv-codeblock-header';
      const badge = document.createElement('input');
      badge.className = 'cm-pv-codeblock-language';
      badge.setAttribute('aria-label', 'Code language');
      badge.placeholder = 'text';
      badge.spellcheck = false;
      badge.value = language;
      badge.size = Math.max(5, language.length);
      badge.readOnly = view.state.readOnly;
      badge.addEventListener('focus', () => badge.select());
      badge.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (event.key === 'Escape') badge.value = language;
        if (event.key === 'Escape' || event.key === 'Enter') {
          event.preventDefault();
          badge.blur();
          view.focus();
        }
      });
      badge.addEventListener('change', () => {
        const insert = badge.value.trim();
        if (insert === language || view.state.readOnly) return;
        if (/\s/.test(insert) || (fence[0] === '`' && insert.includes('`')) || insert.startsWith(fence[0])) {
          badge.value = language;
          badge.setCustomValidity('Invalid code language');
          badge.reportValidity();
          badge.setCustomValidity('');
          return;
        }
        const from = view.state.doc.line(start + 1).from + languageFrom;
        view.dispatch({ changes: { from, to: from + language.length, insert }, userEvent: 'input' });
      });

      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'cm-pv-codeblock-copy';
      copy.textContent = tr('preview.copyCode');
      copy.addEventListener('click', async () => {
        const doc = view.state.doc;
        const last = closed ? end - 1 : end;
        const code = last > start + 1 ? doc.sliceString(doc.line(start + 2).from, doc.line(last).to) : '';
        try {
          await navigator.clipboard.writeText(code);
          copy.textContent = tr('preview.copied');
        } catch (error) {
          copy.textContent = tr('copyFailed');
          console.error('Could not copy code block', error);
        }
        setTimeout(() => { copy.textContent = tr('preview.copyCode'); }, 1500);
      });
      header.append(badge, copy);
      return header;
    }
  }

  return { RenderedBlockWidget, MathBlockWidget, ImageWidget, MathWidget, ListMarkerWidget, HrWidget, CalloutTitleWidget, CodeBlockHeaderWidget };
}
