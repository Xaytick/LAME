export function row(label, desc, control) {
  const wrap = document.createElement('div');
  wrap.className = 'set-row';
  const left = document.createElement('div');
  left.innerHTML = `<div class="set-label">${label}</div>${desc ? `<div class="set-desc">${desc}</div>` : ''}`;
  const right = document.createElement('div');
  right.className = 'set-control';
  if (control.classList.contains('seg')) control.setAttribute('role', 'group');
  if (control.matches('button, select, input, .seg')) control.setAttribute('aria-label', label);
  control.querySelector('input, select')?.setAttribute('aria-label', label);
  right.appendChild(control);
  wrap.appendChild(left);
  wrap.appendChild(right);
  return wrap;
}

export function group(title, section) {
  const g = document.createElement('div');
  g.className = 'set-group';
  if (section) g.dataset.section = section;
  const t = document.createElement('div');
  t.className = 'set-group-title';
  t.textContent = title;
  g.appendChild(t);
  return g;
}

export function svgIcon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico');
  svg.innerHTML = `<use href="#${id}" />`;
  return svg;
}

export function segmented(options, value, onPick, { small = false } = {}) {
  const el = document.createElement('div');
  el.className = 'seg';
  if (small) el.classList.add('small');
  options.forEach((opt) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.value = opt.value;
    b.setAttribute('aria-pressed', String(opt.value === value));
    b.textContent = opt.label;
    if (opt.value === value) b.classList.add('on');
    b.addEventListener('click', () => {
      el.querySelectorAll('button').forEach(x => {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      });
      onPick(opt.value);
    });
    el.appendChild(b);
  });
  return el;
}

export function setToggle(el, value) {
  el.classList.toggle('on', Boolean(value));
  el.setAttribute('aria-checked', String(Boolean(value)));
}

export function toggle(value, onChange) {
  const el = document.createElement('button');
  el.type = 'button';
  el.setAttribute('role', 'switch');
  el.className = 'switch';
  setToggle(el, value);
  el.addEventListener('click', () => {
    const next = !el.classList.contains('on');
    setToggle(el, next);
    onChange?.(next);
  });
  return el;
}

export function numberInput(value, { min = 10, max = 32, step = 0.5 } = {}, onChange) {
  const el = document.createElement('input');
  el.type = 'number';
  el.min = String(min);
  el.max = String(max);
  el.step = String(step);
  el.value = String(value);
  el.addEventListener('change', () => {
    const n = Math.min(max, Math.max(min, Number(el.value) || value));
    el.value = String(n);
    onChange(n);
  });
  return el;
}

export function slider(value, { min, max, step = 0.01, format } = {}, onChange) {
  const el = document.createElement('input');
  el.type = 'range';
  el.min = String(min);
  el.max = String(max);
  el.step = String(step);
  el.value = String(value);
  el.className = 'ts-slider';
  const out = document.createElement('span');
  out.className = 'ts-slider-val';
  const sync = (v) => { out.textContent = format ? format(v) : String(v); };
  sync(value);
  el.addEventListener('input', () => {
    const n = Number(el.value);
    sync(n);
    onChange(n);
  });
  const box = document.createElement('div');
  box.className = 'ts-slider-box';
  box.appendChild(el);
  box.appendChild(out);
  return box;
}

export function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function button(label, className, onClick) {
  const el = element('button', className, label);
  el.type = 'button';
  el.addEventListener('click', onClick);
  return el;
}
