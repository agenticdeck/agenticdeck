import '../styles/page-select.css';

/**
 * Draws the list of every `<select>` inside the page instead of in the system popup window.
 * Only for Steam Deck Gaming Mode: its window manager (gamescope) takes the focus away for a moment when
 * that window appears, and Chromium then closes the list right after the click.
 */

export interface SelectRow {
  /** Index in `select.options`, or -1 for a group title. */
  index: number;
  label: string;
  disabled: boolean;
}

/** The next row that can be chosen, or `from` when there is none in that direction. */
export function stepRow(rows: SelectRow[], from: number, step: 1 | -1): number {
  for (let i = from + step; i >= 0 && i < rows.length; i += step) {
    if (rows[i].index >= 0 && !rows[i].disabled) return i;
  }
  return from;
}

/** Below the select, or above it when there is more room there. */
export function placeList(
  box: { top: number; bottom: number; left: number; width: number },
  list: { width: number; height: number },
  view: { width: number; height: number }
): { top: number; left: number; maxHeight: number } {
  const gap = 4;
  const margin = 8;
  const below = view.height - box.bottom - gap - margin;
  const above = box.top - gap - margin;
  const up = list.height > below && above > below;
  const maxHeight = Math.max(0, up ? above : below);
  const height = Math.min(list.height, maxHeight);
  const width = Math.max(list.width, box.width);
  return {
    top: up ? box.top - gap - height : box.bottom + gap,
    left: Math.max(margin, Math.min(box.left, view.width - width - margin)),
    maxHeight,
  };
}

function readRows(select: HTMLSelectElement): SelectRow[] {
  const rows: SelectRow[] = [];
  let group: Element | null = null;
  Array.from(select.options).forEach((option, index) => {
    const parent = option.parentElement instanceof HTMLOptGroupElement ? option.parentElement : null;
    if (parent && parent !== group) rows.push({ index: -1, label: parent.label, disabled: true });
    group = parent;
    if (!option.hidden) rows.push({ index, label: option.label, disabled: option.disabled || Boolean(parent?.disabled) });
  });
  return rows;
}

/** Returns a function that gives the selects their system popup back. */
export function installPageSelects(): () => void {
  let close: (() => void) | null = null;
  let current: { select: HTMLSelectElement; onKey: (e: KeyboardEvent) => void; list: HTMLElement } | null = null;

  const open = (select: HTMLSelectElement) => {
    close?.();
    let rows = readRows(select);
    let active = rows.findIndex((r) => r.index >= 0 && r.index === select.selectedIndex);
    const list = document.createElement('div');
    list.className = 'page-select-list';
    list.setAttribute('role', 'listbox');

    const highlight = (next: number, scroll = true) => {
      list.children[active]?.classList.remove('active');
      active = next;
      const el = list.children[active];
      el?.classList.add('active');
      if (scroll) el?.scrollIntoView({ block: 'nearest' });
    };
    const choose = (row: SelectRow | undefined) => {
      if (row && (row.index < 0 || row.disabled)) return;
      close?.();
      if (!row || !select.isConnected || select.disabled || row.index === select.selectedIndex) return;
      select.selectedIndex = row.index;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const render = () => {
      list.replaceChildren(
        ...rows.map((row, i) => {
          const el = document.createElement('div');
          el.textContent = row.label;
          el.className = row.index < 0 ? 'page-select-group' : 'page-select-option';
          if (row.index >= 0) {
            el.setAttribute('role', 'option');
            el.setAttribute('aria-selected', String(row.index === select.selectedIndex));
            if (row.disabled) el.setAttribute('aria-disabled', 'true');
            else el.addEventListener('mousemove', () => i !== active && highlight(i, false));
            el.addEventListener('click', () => choose(rows[i]));
          }
          return el;
        })
      );
      list.style.maxHeight = '';
      const box = select.getBoundingClientRect();
      list.style.minWidth = `${box.width}px`;
      const at = placeList(
        box,
        { width: list.offsetWidth, height: list.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight }
      );
      list.style.top = `${at.top}px`;
      list.style.left = `${at.left}px`;
      list.style.maxHeight = `${at.maxHeight}px`;
      highlight(active);
    };

    // The select keeps the focus, and menus around it must not take this for a click outside them
    list.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    // The list can change while open (models being loaded), or its select can go away
    const watcher = new MutationObserver(() => {
      if (!select.isConnected || select.disabled) return close?.();
      const next = readRows(select);
      if (JSON.stringify(next) === JSON.stringify(rows)) return;
      const chosen = rows[active]?.index;
      rows = next;
      active = rows.findIndex((r) => r.index >= 0 && r.index === chosen);
      render();
    });
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && !list.contains(e.target) && e.target.contains(select)) close?.();
    };
    const onResize = () => close?.();

    close = () => {
      close = null;
      current = null;
      watcher.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      list.remove();
    };
    current = {
      select,
      list,
      onKey: (e) => {
        if (e.key === 'Tab') return close?.();
        if (e.key === 'ArrowDown') highlight(stepRow(rows, active, 1));
        else if (e.key === 'ArrowUp') highlight(stepRow(rows, active < 0 ? rows.length : active, -1));
        else if (e.key === 'Home') highlight(stepRow(rows, -1, 1));
        else if (e.key === 'End') highlight(stepRow(rows, rows.length, -1));
        else if (e.key === 'Enter' || e.key === ' ') choose(rows[active]);
        else if (e.key === 'Escape') close?.();
        else return;
        // Escape must not also close the dialog around the select
        e.preventDefault();
        e.stopImmediatePropagation();
      },
    };
    document.body.append(list);
    render();
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled'] });
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
  };

  const popupSelect = (target: EventTarget | null) => {
    const select = target instanceof Element ? target.closest('select') : null;
    return select && !select.disabled && !select.multiple && select.size <= 1 ? select : null;
  };
  const onMouseDown = (e: MouseEvent) => {
    if (e.target instanceof Node && current?.list.contains(e.target)) return;
    const wasOpen = current?.select;
    close?.();
    const select = e.button === 0 ? popupSelect(e.target) : null;
    if (!select) return;
    e.preventDefault();
    select.focus();
    if (select !== wasOpen) open(select);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (current) return current.onKey(e);
    const opens = e.key === ' ' || e.key === 'F4' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'));
    const select = opens ? popupSelect(e.target) : null;
    if (!select) return;
    e.preventDefault();
    open(select);
  };

  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('keydown', onKeyDown, true);
  return () => {
    close?.();
    window.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
