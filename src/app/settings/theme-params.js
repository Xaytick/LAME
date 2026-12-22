import { t, locale } from '../i18n.js';
import { compressImage } from '../image-tools.js';
import { CANVASES, getCanvasDisplay, isThemeParamsCustomized, resolveParams } from '../theme-presets.js';
import { button, element, group, row, segmented, slider, toggle } from './controls.js';

const percent = v => Math.round(v * 100) + '%';
const pixels = v => v + 'px';
const opacity = { min: 0, max: 1, step: 0.05, format: percent };

function imageControls(params, change) {
  const box = element('div', 'ts-img-box');
  const thumb = element('div', 'ts-img-thumb');
  const image = element('img');
  image.alt = '';
  const empty = element('span', '', t('set.noImage'));
  thumb.append(image, empty);
  const title = element('div', 'set-label', t('set.bgImage'));
  const pick = element('input');
  pick.type = 'file';
  pick.hidden = true;
  pick.accept = 'image/jpeg,image/png,image/webp,image/gif';
  const choose = button(t('set.pickImage'), 'btn ghost ts-img-pick', () => pick.click());
  const message = element('div', 'cs-save-msg');
  message.setAttribute('role', 'status');
  const clear = button(t('clear'), 'mini-btn ts-img-clear', () => {
    change('backgroundImage', null);
    message.textContent = '';
    sync();
  });
  box.append(thumb, title, pick, choose, clear);
  const controls = element('div', 'ts-img-controls');
  controls.append(
    row(t('set.opacity'), '', slider(params.imageOpacity, opacity, v => change('imageOpacity', v))),
    row(t('set.blur'), '', slider(params.imageBlur, { min: 0, max: 20, step: 1, format: pixels }, v => change('imageBlur', v))),
    row(t('set.fit'), '', segmented([
      { value: 'cover', label: t('set.fitCover') }, { value: 'contain', label: t('set.fitContain') },
      { value: 'repeat', label: t('set.fitRepeat') },
    ], params.imageSize, v => change('imageSize', v))),
  );
  function sync() {
    const hasImage = Boolean(params.backgroundImage);
    image.hidden = controls.hidden = clear.disabled = !hasImage;
    empty.hidden = hasImage;
    if (hasImage) image.src = params.backgroundImage;
    else image.removeAttribute('src');
  }
  pick.addEventListener('change', async () => {
    const [file] = pick.files;
    if (!file) return;
    pick.value = '';
    const url = URL.createObjectURL(file);
    choose.disabled = true;
    message.className = 'cs-save-msg';
    message.textContent = t('set.processingImage');
    try {
      const result = await compressImage(url, file.type.split('/')[1]);
      if (!box.isConnected) return;
      change('backgroundImage', result.dataUrl);
      sync();
      message.textContent = t('set.imageSet', { w: result.width, h: result.height, k: Math.round(result.bytes / 1024) });
    } catch (error) {
      message.classList.add('err');
      message.textContent = t('set.imageFail') + error.message;
    } finally {
      URL.revokeObjectURL(url);
      choose.disabled = false;
    }
  });
  sync();
  const card = element('div', 'ts-image');
  card.append(box, message, controls);
  return card;
}

export function themeParams(theme, active, update, refresh) {
  const { id, name, scheme } = active;
  const params = resolveParams(theme, id, scheme?.params);
  const section = group(t('set.canvasTitle', { name }), 'appearance');
  section.classList.add('ts-params');
  const head = element('div', 'ts-section-head');
  const reset = button(t('set.resetThemeParams'), 'mini-btn ts-reset', () => {
    delete theme.params[id];
    update();
    refresh();
  });
  head.append(section.firstChild, reset);
  section.append(head);
  const customized = () => isThemeParamsCustomized(params, scheme?.params);
  reset.disabled = !customized();

  function change(key, value, typography = false) {
    const overrides = theme.params[id] ??= {};
    if (typography) {
      params.typography[key] = value;
      (overrides.typography ??= {})[key] = value;
    } else {
      params[key] = value;
      overrides[key] = value;
    }
    reset.disabled = !customized();
    if (reset.disabled) delete theme.params[id];
    update();
  }

  const strength = row(t('set.strength'), '', slider(params.canvasStrength, opacity, v => change('canvasStrength', v)));
  strength.classList.add('ts-strength');
  strength.hidden = params.canvas === 'solid';
  const canvas = segmented(CANVASES.map(c => ({ value: c.id, label: getCanvasDisplay(c, locale()).name })),
    params.canvas, next => {
      change('canvas', next);
      strength.hidden = next === 'solid';
    }, { small: true });
  canvas.classList.add('ts-canvas');
  const canvasRow = row(t('set.canvas'), '', canvas);
  canvasRow.dataset.search = t('set.strength');
  section.append(canvasRow, strength, imageControls(params, change));

  section.append(element('div', 'ts-subtitle', t('set.typography')));
  const typo = params.typography;
  function typeSlider(key, label, min, max, step, format) {
    const control = slider(typo[key], { min, max, step, format }, v => change(key, v, true));
    control.dataset.param = key;
    section.append(row(label, '', control));
  }
  typeSlider('lineHeight', t('set.lineHeight'), 1.3, 2.1, 0.02, v => v.toFixed(2));
  typeSlider('letterSpacing', t('set.letterSpacing'), -1, 3, 0.1, v => v.toFixed(1) + 'px');
  typeSlider('maxWidth', t('set.bodyWidth'), 0, 1200, 20, v => v ? pixels(v) : t('set.unlimited'));
  typeSlider('cursorWidth', t('set.cursorWidth'), 1, 4, 1, pixels);
  section.append(row(t('set.activeLine'), t('set.activeLineDesc'), toggle(typo.activeLine, v => change('activeLine', v, true))));
  return section;
}
