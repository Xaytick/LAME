// 标签栏：渲染、切换、关闭、拖拽排序（含插入指示线）、溢出渐隐与快捷新建。
import { t as tr } from './i18n.js';

export function createTabs({ el, newBtn = null, onSelect, onClose, onNew, onMenu, onReorder }) {
  let dragId = null;
  let lastActiveId = null;
  const addBtn = newBtn || document.getElementById('tab-new');
  const nodeMap = new Map(); // id -> { node, nameEl, dotEl, closeBtn, tab }

  function updateOverflowState() {
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    el.classList.toggle('can-scroll-left', el.scrollLeft > 4);
    el.classList.toggle('can-scroll-right', maxScroll - el.scrollLeft > 4);
  }

  function clearDropIndicators() {
    el.querySelectorAll('.tab.drag-over-left, .tab.drag-over-right').forEach((n) => {
      n.classList.remove('drag-over-left', 'drag-over-right');
    });
  }

  function createTabNode(tab) {
    const node = document.createElement('div');
    node.className = 'tab';
    node.dataset.id = tab.id;
    node.draggable = true;

    const nameEl = document.createElement('span');
    nameEl.className = 'tab-name';
    node.appendChild(nameEl);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24"><use href="#i-close" /></svg>';

    const record = { node, nameEl, dotEl: null, closeBtn, tab };

    closeBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    closeBtn.addEventListener('mousedown', (e) => e.stopPropagation());
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClose(record.tab.id);
    });
    node.appendChild(closeBtn);

    node.addEventListener('mousedown', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tab-close')) return;
      if (e.button === 1) {
        e.preventDefault();
        onClose(record.tab.id);
        return;
      }
      if (e.button === 0) onSelect(record.tab.id);
    });
    node.addEventListener('dblclick', (e) => e.stopPropagation());
    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // 右键菜单不强制切换非激活标签，直接对目标标签弹出菜单
      onMenu(record.tab, e.clientX, e.clientY);
    });

    node.addEventListener('dragstart', (e) => {
      if (e.target && e.target.closest && e.target.closest('.tab-close')) {
        e.preventDefault();
        return;
      }
      dragId = record.tab.id;
      node.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try {
        e.dataTransfer.setData('text/plain', record.tab.id);
      } catch (_) {}
    });
    node.addEventListener('dragend', () => {
      dragId = null;
      node.classList.remove('dragging');
      clearDropIndicators();
    });
    node.addEventListener('dragover', (e) => {
      if (!dragId || dragId === record.tab.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = node.getBoundingClientRect();
      const after = e.clientX >= rect.left + rect.width / 2;
      clearDropIndicators();
      node.classList.add(after ? 'drag-over-right' : 'drag-over-left');
    });
    node.addEventListener('dragleave', () => {
      node.classList.remove('drag-over-left', 'drag-over-right');
    });
    node.addEventListener('drop', (e) => {
      if (!dragId || dragId === record.tab.id) return;
      e.preventDefault();
      const rect = node.getBoundingClientRect();
      const after = e.clientX >= rect.left + rect.width / 2;
      clearDropIndicators();
      onReorder(dragId, record.tab.id, after);
    });

    return record;
  }

  function updateTabNode(record, tab, isActive) {
    record.tab = tab;
    const { node, nameEl, closeBtn } = record;
    node.classList.toggle('active', isActive);
    node.classList.toggle('dirty', !!tab.dirty);
    const title = tab.path || tab.name || '';
    if (node.title !== title) node.title = title;
    const displayName = tab.name || '';
    if (nameEl.textContent !== displayName) nameEl.textContent = displayName;

    const closeLabel = tr('tb.close');
    if (closeBtn.title !== closeLabel) {
      closeBtn.title = closeLabel;
      closeBtn.setAttribute('aria-label', closeLabel);
    }

    if (tab.dirty) {
      if (!record.dotEl) {
        const dot = document.createElement('span');
        dot.className = 'tab-dot';
        node.insertBefore(dot, closeBtn);
        record.dotEl = dot;
      }
    } else if (record.dotEl) {
      record.dotEl.remove();
      record.dotEl = null;
    }
  }

  function render(tabs, activeId) {
    const keepInlineBtn = addBtn && addBtn.parentElement === el ? addBtn : null;
    const nextIds = new Set(tabs.map((t) => t.id));

    // 移除已关闭标签的 DOM，保留仍在列表中的 .tab 节点（原地协调，不打断 click / dragstart）
    for (const [id, record] of Array.from(nodeMap.entries())) {
      if (!nextIds.has(id)) {
        record.node.remove();
        nodeMap.delete(id);
      }
    }
    // 清理可能残留的非受管 .tab 节点
    el.querySelectorAll('.tab').forEach((n) => {
      if (!nextIds.has(n.dataset.id)) n.remove();
    });

    let activeNode = null;
    let cursor = el.firstElementChild;
    for (const tab of tabs) {
      let record = nodeMap.get(tab.id);
      if (!record) {
        record = createTabNode(tab);
        nodeMap.set(tab.id, record);
      }
      const isActive = tab.id === activeId;
      updateTabNode(record, tab, isActive);

      if (cursor === keepInlineBtn) cursor = null;
      if (record.node !== cursor) {
        el.insertBefore(record.node, cursor || keepInlineBtn || null);
      } else {
        cursor = cursor.nextElementSibling;
      }
      if (isActive) activeNode = record.node;
    }

    if (activeNode && activeId !== lastActiveId) {
      lastActiveId = activeId;
      requestAnimationFrame(() => {
        activeNode.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        updateOverflowState();
      });
    } else {
      lastActiveId = activeId;
      requestAnimationFrame(updateOverflowState);
    }
  }

  if (addBtn && onNew) {
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onNew();
    });
  }

  // 双击标签栏空白处（含 .tb-tabs-wrap 剩余拖拽空白区）快速新建文档
  const tabsWrap = el.closest ? el.closest('.tb-tabs-wrap') : el.parentElement;
  const onEmptyDblClick = (e) => {
    if (!onNew) return;
    if (e.target === el || (tabsWrap && e.target === tabsWrap)) {
      e.preventDefault();
      e.stopPropagation();
      onNew();
    }
  };
  el.addEventListener('dblclick', onEmptyDblClick);
  if (tabsWrap && tabsWrap !== el) {
    tabsWrap.addEventListener('mousedown', (e) => {
      // 单击拖拽仍交给 Tauri data-tauri-drag-region；双击空白区阻止触发窗口最大化以便新建标签
      if (e.target === tabsWrap && e.button === 0 && e.detail >= 2) {
        e.stopPropagation();
      }
    });
    tabsWrap.addEventListener('dblclick', onEmptyDblClick);
  }

  // 滚轮横向滚动标签栏
  el.addEventListener(
    'wheel',
    (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY;
        e.preventDefault();
        updateOverflowState();
      }
    },
    { passive: false }
  );
  el.addEventListener('scroll', updateOverflowState, { passive: true });
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(updateOverflowState);
    ro.observe(el);
  }

  return { render, updateOverflowState };
}
