import { t } from '../i18n.js';
import { scanFencedCodeBlocks } from './preview-blocks.js';
import { stripMathDelimiters } from './preview-inline.js';
import { formatBlockMath } from './preview-rich-edits.js';
import { actionButton, renderFormula } from './preview-popovers.js';

function replaceBlock(view, root, source, insert) {
  if (insert !== source && !view.state.readOnly) {
    const from = view.posAtDOM(root), to = from + source.length;
    if (view.state.doc.sliceString(from, to) !== source) throw new Error('Preview block changed while editing');
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.preview' });
  }
  view.requestMeasure();
  view.focus();
}

function drawer(root, view, kind, initial, onInput, onFinish) {
  const tray = document.createElement('div');
  tray.className = 'cm-pv-' + kind + '-editor';
  const input = document.createElement('textarea');
  input.value = initial;
  input.rows = Math.min(12, Math.max(3, initial.split('\n').length));
  input.spellcheck = false;
  input.setAttribute('aria-label', t(kind === 'math' ? 'preview.editFormula' : 'preview.editDiagram'));
  const finish = (commit = true) => {
    tray.remove();
    onFinish(commit ? input.value : initial);
  };
  input.addEventListener('input', () => onInput(input.value));
  tray.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.isComposing) return;
    const escape = event.key === 'Escape';
    if (!escape && !(event.key === 'Enter' && (event.metaKey || event.ctrlKey))) return;
    event.preventDefault();
    finish(!escape || kind === 'mermaid');
  });
  tray.append(input, actionButton('preview.done', 'cm-pv-done', finish));
  root.append(tray);
  view.requestMeasure();
  input.focus({ preventScroll: true });
  input.scrollIntoView({ block: 'nearest' });
  return finish;
}

export function createMathBlockWidget(WidgetType) {
  return class MathBlockWidget extends WidgetType {
    constructor(source) {
      super();
      this.source = source;
      this.latex = stripMathDelimiters(source);
    }
    eq(other) { return this.source === other.source; }
    toDOM(view) {
      const root = document.createElement('div');
      root.className = 'markdown-body cm-pv-block cm-pv-math-block';
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = 'cm-pv-formula-preview';
      preview.setAttribute('aria-label', t('preview.editFormula'));
      root.append(preview);
      const render = latex => {
        renderFormula(preview, latex, true);
        view.requestMeasure();
      };
      let finish;
      preview.addEventListener('click', () => {
        if (view.state.readOnly) return;
        if (finish) return root.querySelector('textarea').focus();
        finish = drawer(root, view, 'math', this.latex, render, value => {
          finish = null;
          const insert = value === this.latex ? this.source : formatBlockMath(value);
          if (insert === this.source) render(this.latex);
          replaceBlock(view, root, this.source, insert);
        });
      });
      renderFormula(preview, this.latex, true);
      return root;
    }
    ignoreEvent() { return true; }
  };
}

export function mountMermaid(root, view, source, hooks) {
  const lines = source.split('\n');
  const [block] = scanFencedCodeBlocks(lines);
  const body = lines.slice(1, block.closed ? -1 : undefined).join('\n');
  const diagram = document.createElement('div');
  diagram.className = 'cm-pv-diagram';
  root.append(diagram);
  let finish, timer, revision = 0;
  function toggle() {
    if (view.state.readOnly) return;
    if (finish) return finish();
    finish = drawer(root, view, 'mermaid', body, value => {
      clearTimeout(timer);
      const next = ++revision;
      timer = setTimeout(() => render(value, next), 250);
    }, value => {
      finish = null;
      clearTimeout(timer);
      revision++;
      const insert = lines[0] + '\n' + value + (block.closed ? '\n' + lines.at(-1) : '');
      if (value === body) render(body, revision);
      replaceBlock(view, root, source, value === body ? source : insert);
    });
  }

  // Mermaid measures connected DOM. Keep the last diagram visible until
  // its replacement is ready, and discard results superseded by newer input.
  async function render(value, id) {
    const cancelled = () => !root.isConnected || id !== revision;
    if (cancelled()) return;
    const stage = document.createElement('div');
    stage.className = 'cm-pv-diagram-pending';
    const pre = document.createElement('pre'), code = document.createElement('code');
    code.className = 'language-mermaid';
    code.textContent = value;
    pre.append(code);
    stage.append(pre);
    root.append(stage);
    try {
      await hooks.postProcess(stage, { shouldCancel: cancelled });
      if (cancelled()) return;
      const container = stage.querySelector('.mermaid-container');
      if (!container) throw new Error('Mermaid post-processing did not produce a diagram container');
      let toolbar = container.querySelector('.mermaid-toolbar');
      if (!toolbar) {
        // Invalid diagrams have an error message but still need an Edit button.
        toolbar = document.createElement('div');
        toolbar.className = 'mermaid-toolbar';
        container.prepend(toolbar);
      }
      toolbar.prepend(actionButton('preview.editDiagram', 'mermaid-action-btn cm-pv-mermaid-edit', toggle));
      diagram.replaceChildren(container);
      view.requestMeasure();
    } finally {
      stage.remove();
    }
  }
  queueMicrotask(() => render(body, revision));
  return root;
}
