import { t } from '../i18n.js';
import { safeHref, scanInlineTokens, stripMathDelimiters } from './preview-inline.js';
import {
  computeImageEdit, computeLinkEdit, computeUnlinkEdit, findLinkTokenAt, formatInlineMath,
} from './preview-rich-edits.js';

const controllers = new WeakMap();

export function actionButton(key, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = t(key);
  button.addEventListener('mousedown', event => event.preventDefault());
  button.addEventListener('click', event => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

export function renderFormula(node, latex, displayMode) {
  window.katex.render(stripMathDelimiters(latex), node, { displayMode, throwOnError: false, strict: 'ignore', trust: false });
}

function input(key, value) {
  const el = document.createElement('input');
  el.type = 'text';
  el.placeholder = t(key);
  el.setAttribute('aria-label', t(key));
  el.value = value;
  el.spellcheck = false;
  return el;
}

// Resolve positions on demand: the same widget can be reused after editing
// another line. Never store an absolute source offset in the DOM.
export function openWidgetPopover(view, anchor, kind) {
  const pos = view.posAtDOM(anchor);
  const line = view.state.doc.lineAt(pos);
  const token = scanInlineTokens(line.text).find(tok => tok.type === kind && tok.start === pos - line.from);
  if (!token) throw new Error('Preview widget no longer matches its Markdown token');
  controllers.get(view).show(anchor, line, token);
}

function position(panel, anchor) {
  const rect = anchor.getBoundingClientRect();
  const bounds = panel.getBoundingClientRect();
  const gap = 8;
  const above = rect.top - bounds.height - gap;
  const below = rect.bottom + gap;
  const top = below + bounds.height > innerHeight - gap && above > gap ? above : below;
  panel.style.left = Math.max(gap, Math.min(rect.left, innerWidth - bounds.width - gap)) + 'px';
  panel.style.top = Math.max(gap, Math.min(top, innerHeight - bounds.height - gap)) + 'px';
}

export function previewPopoverExtension(View, hooks, redecorateEffect) {
  return View.ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      controllers.set(view, this);
      this.events = new AbortController();
      const options = { signal: this.events.signal };
      this.schedule = () => {
        cancelAnimationFrame(this.frame);
        this.frame = requestAnimationFrame(() => this.sync());
      };
      view.scrollDOM.addEventListener('scroll', this.schedule, options);
      window.addEventListener('resize', this.schedule, options);
      view.dom.addEventListener('focusin', this.schedule, options);
      view.dom.addEventListener('focusout', this.schedule, options);
      view.contentDOM.addEventListener('pointerup', () => {
        this.dismissed = null;
        this.schedule();
      }, options);
      view.contentDOM.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing && this.kind === 'link') {
          this.dismissed = view.state.selection.main.head;
          this.close();
        }
      }, options);
      view.contentDOM.addEventListener('compositionstart', () => {
        this.composing = true;
        if (this.kind === 'link') this.close();
      }, options);
      view.contentDOM.addEventListener('compositionend', () => {
        this.composing = false;
        this.schedule();
      }, options);
      view.dom.ownerDocument.addEventListener('languagechange', () => {
        view.dispatch({ effects: redecorateEffect.of(null) });
      }, options);
      this.schedule();
    }

    update(update) {
      if (update.docChanged || update.selectionSet) {
        this.dismissed = null;
        this.close();
      }
      if (update.docChanged || update.selectionSet || update.focusChanged || update.geometryChanged || update.viewportChanged) {
        this.schedule();
      }
    }

    destroy() {
      this.events.abort();
      cancelAnimationFrame(this.frame);
      this.close();
      controllers.delete(this.view);
    }

    close() {
      const panel = this.panel;
      this.panel = this.anchor = this.kind = null;
      panel?.remove();
    }

    sync() {
      const { view, panel, anchor } = this;
      if (panel && (!anchor.isConnected || !view.dom.contains(anchor))) return this.close();
      if (panel && panel.contains(document.activeElement)) {
        position(panel, anchor);
        return;
      }
      const { main, ranges } = view.state.selection;
      if (!view.hasFocus || view.composing || this.composing || !main.empty ||
          ranges.length !== 1 || this.dismissed === main.head) return this.close();
      const line = view.state.doc.lineAt(main.head);
      const token = findLinkTokenAt(line.text, main.head - line.from);
      if (!token) return this.close();
      // A label may begin with hidden emphasis or code delimiters.
      const link = Array.from(view.contentDOM.querySelectorAll('.cm-pv-link')).find(el => {
        const col = view.posAtDOM(el) - line.from;
        return token.textStart <= col && col < token.textEnd;
      });
      if (!link) return this.close();
      const rect = link.getBoundingClientRect(), viewport = view.scrollDOM.getBoundingClientRect();
      if (rect.bottom < viewport.top || rect.top > viewport.bottom) return this.close();
      if (link === anchor && this.kind === 'link') position(panel, link);
      else this.show(link, line, token);
    }

    show(anchor, line, token) {
      this.close();
      const { view } = this;
      const panel = document.createElement('div');
      this.panel = panel;
      this.anchor = anchor;
      this.kind = token.type;
      panel.className = 'cm-pv-popover cm-pv-' + token.type + '-popover';
      panel.setAttribute('role', 'group');
      const finish = (edit, focus = true) => {
        if (this.panel !== panel) return;
        this.close();
        if (edit && !view.state.readOnly) {
          const from = line.from + edit.from, to = line.from + edit.to;
          const head = token.type === 'link' && edit.insert.startsWith('[')
            ? view.state.selection.main.head : from + edit.insert.length;
          view.dispatch({
            changes: { from, to, insert: edit.insert },
            selection: focus ? { anchor: head } : undefined,
            userEvent: 'input.preview',
          });
        }
        this.dismissed = view.state.selection.main.head;
        if (focus) view.focus();
      };
      let commit;
      if (token.type === 'link') {
        const url = input('preview.linkUrl', token.href);
        const open = actionButton('preview.openLink', 'cm-pv-link-open', () => {
          if (safeHref(url.value.trim())) hooks.onOpenLink(url.value.trim());
        });
        const validate = () => { open.disabled = !safeHref(url.value.trim()); };
        url.addEventListener('input', validate);
        validate();
        panel.append(url, open, actionButton('preview.unlink', 'cm-pv-link-unlink',
          () => finish(computeUnlinkEdit(line.text, token))));
        commit = () => finish(url.value === token.href ? null : computeLinkEdit(line.text, token, url.value));
      } else if (token.type === 'math') {
        const preview = document.createElement('div');
        preview.className = 'cm-pv-formula-preview';
        const latex = input('preview.editFormula', token.latex);
        const render = () => {
          renderFormula(preview, latex.value, false);
          position(panel, anchor);
        };
        panel.append(preview, latex);
        render();
        latex.addEventListener('input', render);
        commit = (focus = true) => {
          if (latex.value === token.latex) return finish(null, focus);
          const insert = stripMathDelimiters(latex.value) ? formatInlineMath(latex.value) : '';
          finish({ from: token.start, to: token.end, insert }, focus);
        };
        latex.addEventListener('blur', () => commit(false));
      } else {
        const alt = input('preview.imageAlt', token.alt);
        const src = input('preview.imageSrc', token.rawSrc);
        commit = () => finish(computeImageEdit(line.text, token, alt.value, src.value));
        panel.append(alt, src, actionButton('preview.apply', 'cm-pv-image-apply', commit));
      }
      panel.addEventListener('keydown', event => {
        event.stopPropagation();
        if (event.isComposing) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        if (event.key === 'Enter' && event.target.tagName === 'BUTTON') return;
        event.preventDefault();
        if (event.key === 'Escape') finish(null);
        else commit();
      });
      view.dom.append(panel);
      position(panel, anchor);
      if (token.type !== 'link') panel.querySelector('input').focus({ preventScroll: true });
    }
  });
}
