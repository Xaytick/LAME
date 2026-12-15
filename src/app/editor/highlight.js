// CSS 变量驱动的编辑区语法高亮（Editorial Hierarchy）

export function buildMarkdownHighlightExtension(CM6) {
  const Language = CM6.Language || {};
  const HighlightStyle = CM6.HighlightStyle || Language.HighlightStyle;
  const syntaxHighlighting = CM6.syntaxHighlighting || Language.syntaxHighlighting;
  const tags = CM6.tags || (CM6.LezerHighlight && CM6.LezerHighlight.tags);
  if (!HighlightStyle || !syntaxHighlighting || !tags) return [];
  const rules = [
    {
      tag: tags.heading1,
      color: 'var(--ed-h1, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.46em',
      fontWeight: '700',
      letterSpacing: '-0.02em',
      lineHeight: '1.35',
    },
    {
      tag: tags.heading2,
      color: 'var(--ed-h2, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.26em',
      fontWeight: '700',
      letterSpacing: '-0.015em',
    },
    {
      tag: tags.heading3,
      color: 'var(--ed-h3, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.12em',
      fontWeight: '650',
    },
    {
      tag: tags.heading4,
      color: 'var(--ed-h4, var(--md-heading, var(--ed-h, var(--text))))',
      fontSize: '1.04em',
      fontWeight: '650',
    },
    {
      tag: [tags.heading5, tags.heading6],
      color: 'var(--ed-h5, var(--md-heading, var(--ed-fg-muted, var(--text-dim))))',
      fontWeight: '600',
    },
    {
      tag: tags.heading,
      color: 'var(--md-heading, var(--ed-h, var(--text)))',
      fontWeight: '650',
    },
    {
      tag: tags.strong,
      color: 'var(--md-strong, var(--ed-strong, var(--text)))',
      fontWeight: '700',
    },
    {
      tag: tags.emphasis,
      color: 'var(--md-em, var(--ed-em, var(--text)))',
      fontStyle: 'italic',
    },
    {
      tag: tags.strikethrough,
      textDecoration: 'line-through',
      opacity: '0.68',
    },
    {
      tag: tags.monospace,
      fontFamily: 'var(--code-font, var(--font-mono))',
      color: 'var(--md-code, var(--ed-code-fg, var(--ed-string, var(--text))))',
      backgroundColor: 'var(--ed-code-bg, var(--code-bg))',
      borderRadius: '3px',
    },
    {
      tag: tags.link,
      color: 'var(--md-link, var(--ed-link, var(--accent)))',
      textDecoration: 'underline',
      textUnderlineOffset: '2px',
    },
    {
      tag: tags.url,
      color: 'var(--md-link, var(--ed-link, var(--accent)))',
      opacity: '0.78',
      textDecoration: 'none',
    },
    {
      tag: tags.quote,
      color: 'var(--md-quote, var(--ed-quote, var(--text-dim)))',
      fontStyle: 'italic',
    },
    {
      tag: tags.contentSeparator,
      color: 'var(--md-syntax, var(--ed-border, var(--border-strong)))',
      fontWeight: '600',
    },
    {
      tag: tags.labelName,
      color: 'var(--md-syntax, var(--ed-fg-muted, var(--text-faint)))',
      fontFamily: 'var(--code-font, var(--font-mono))',
      fontSize: '0.9em',
    },
    {
      tag: tags.processingInstruction,
      color: 'var(--md-syntax, var(--ed-fg-faint, var(--text-faint)))',
      fontWeight: '400',
      fontStyle: 'normal',
      textDecoration: 'none',
      opacity: '0.62',
    },
    {
      tag: [tags.meta, tags.punctuation],
      color: 'var(--md-syntax, var(--ed-fg-faint, var(--text-faint)))',
    },
    {
      tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.modifier],
      color: 'var(--ed-keyword, #6b46c1)',
    },
    {
      tag: [tags.string, tags.docString, tags.character, tags.regexp],
      color: 'var(--ed-string, #9f5316)',
    },
    {
      tag: [tags.number, tags.integer, tags.float, tags.bool, tags.atom, tags.null],
      color: 'var(--ed-number, #1c7c54)',
    },
    {
      tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
      color: 'var(--ed-fg-faint, var(--text-faint))',
      fontStyle: 'italic',
    },
    {
      tag: [tags.typeName, tags.className],
      color: 'var(--ed-type, var(--ed-keyword, #6b46c1))',
    },
    {
      tag: tags.tagName,
      color: 'var(--ed-tag, var(--ed-number, #1c7c54))',
    },
    {
      tag: [tags.attributeName, tags.propertyName],
      color: 'var(--ed-attribute, var(--ed-string, #9f5316))',
    },
    {
      tag: [tags.operator, tags.operatorKeyword],
      color: 'var(--ed-operator, var(--md-syntax, var(--text-dim)))',
    },
    {
      tag: tags.invalid,
      color: 'var(--danger, #c93b3f)',
    },
  ];
  if (typeof tags.function === 'function' && tags.variableName) {
    rules.push({
      tag: tags.function(tags.variableName),
      color: 'var(--ed-accent, var(--accent))',
    });
  }
  const style = HighlightStyle.define(rules);
  return syntaxHighlighting(style);
}

// 共享后处理：优先复用 preview.js 的 postProcessMarkdown / window.__LAME_POST_PROCESS__
export function createPreviewPostProcess({ customPostProcess = null, onImageClick } = {}) {
  return function previewPostProcess(node, opts = {}) {
    const shared =
      (typeof customPostProcess === 'function' && customPostProcess) ||
      (typeof window !== 'undefined' && typeof window.__LAME_POST_PROCESS__ === 'function' && window.__LAME_POST_PROCESS__);
    if (shared) {
      try {
        return shared(node, {
          isDark: document.documentElement.dataset.mode === 'dark',
          onImageClick,
          onMermaidClick: onImageClick,
          addLangBadge: true,
          addCopyButton: true,
          addMermaidToolbar: true,
          ...opts,
        });
      } catch (_) {}
    }
    // 兜底：若 preview.js 尚未注册全局后处理器，至少完成 KaTeX + hljs
    const katex = typeof window !== 'undefined' ? window.katex : null;
    if (katex) {
      node.querySelectorAll('span.math-display').forEach((span) => {
        const raw = (span.textContent || '').trim();
        const latex = raw.replace(/^\$\$|\$\$$/g, '').replace(/^\\\[|\\\]$/g, '').trim();
        if (!latex) return;
        try { katex.render(latex, span, { displayMode: true, throwOnError: false, strict: 'ignore' }); }
        catch (_) { span.textContent = latex; }
      });
    }
    if (typeof window !== 'undefined' && window.renderMathInElement) {
      try {
        window.renderMathInElement(node, {
          delimiters: [
            { left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false },
            { left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false },
          ],
          throwOnError: false,
          strict: 'ignore',
          ignoredClasses: ['katex-ignore', 'mermaid-container', 'code-lang', 'code-copy'],
        });
      } catch (_) {}
    }
    if (typeof window !== 'undefined' && window.hljs) {
      node.querySelectorAll('pre > code').forEach((code) => {
        if (code.classList.contains('language-mermaid')) return;
        try { window.hljs.highlightElement(code); } catch (_) {}
      });
    }
    return undefined;
  };
}
