import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { countFitting } from '../utils/topbar-more';

export { countFitting };

/** Room always left for the chat title and branch button beside the toolbar. */
const TITLE_MIN_WIDTH = 200;

export interface OverflowToolbarProps {
  children: React.ReactNode;
  /** Permanent items always available inside the single "more" menu (below any overflowed controls). */
  menuContent?: React.ReactNode;
  /** Shows a warning dot on the closed (and open) "more" button, e.g. when the repo ruleset needs sync. */
  showWarningDot?: boolean;
  /** Tooltip and accessible label for the "more" button. */
  moreLabel?: string;
  /** Called whenever the "more" menu closes. */
  onMenuClose?: () => void;
}

/**
 * A row of controls that moves the ones that don't fit (right-most first) into
 * a single "more" drop-down menu on the right. When `menuContent` is supplied,
 * the "more" button is always shown and any overflowed controls share the same menu.
 * Each child lives in its own DOM node moved between the row and the menu, so
 * controls keep their state when the window resizes.
 * Buttons marked `data-closes-menu` close the menu when clicked.
 */
export const OverflowToolbar: React.FC<OverflowToolbarProps> = ({
  children,
  menuContent,
  showWarningDot = false,
  moreLabel = 'More options',
  onMenuClose,
}) => {
  const items = React.Children.toArray(children) as React.ReactElement[];
  const keys = items.map((item) => String(item.key));
  const keySignature = keys.join('|');
  const alwaysShowMore = Boolean(menuContent);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const [overflowing, setOverflowing] = useState(false);
  const [open, setOpen] = useState(false);

  const closeMenu = useCallback(() => {
    setOpen((prev) => {
      if (prev) onMenuClose?.();
      return false;
    });
  }, [onMenuClose]);

  const hostFor = (key: string) => {
    let host = hostsRef.current.get(key);
    if (!host) {
      host = document.createElement('div');
      host.className = 'toolbar-item';
      hostsRef.current.set(key, host);
    }
    return host;
  };

  const layout = useCallback(() => {
    const bar = rootRef.current?.parentElement;
    const row = rowRef.current;
    const menu = menuRef.current;
    if (!bar || !row || !menu) return;
    const hosts = keySignature ? keySignature.split('|').map((k) => hostsRef.current.get(k)!) : [];

    const style = getComputedStyle(bar);
    const inner = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    // On phones the toolbar wraps onto its own full-width line
    const available =
      style.flexWrap === 'wrap'
        ? inner
        : inner - TITLE_MIN_WIDTH - parseFloat(style.columnGap || '0');
    const fit = countFitting(
      hosts.map((h) => h.offsetWidth),
      available,
      alwaysShowMore
    );

    const focused = document.activeElement as HTMLElement | null;
    const place = (parent: HTMLElement, wanted: HTMLDivElement[]) =>
      wanted.forEach((host, i) => {
        if (parent.children[i] !== host) parent.insertBefore(host, parent.children[i] ?? null);
      });
    place(row, hosts.slice(0, fit));
    place(menu, hosts.slice(fit));
    // Moving a node drops its focus
    if (focused && focused !== document.activeElement && rootRef.current?.contains(focused)) {
      focused.focus();
    }

    const hasOverflow = fit < hosts.length;
    setOverflowing(hasOverflow);
    if (!hasOverflow && !alwaysShowMore) {
      closeMenu();
    }
  }, [keySignature, alwaysShowMore, closeMenu]);

  useLayoutEffect(() => {
    const live = new Set(keySignature ? keySignature.split('|') : []);
    for (const [key, host] of hostsRef.current) {
      if (live.has(key)) {
        if (!host.parentElement) rowRef.current?.appendChild(host);
      } else {
        host.remove();
        hostsRef.current.delete(key);
      }
    }
    layout();
    const observer = new ResizeObserver(layout);
    if (rootRef.current?.parentElement) observer.observe(rootRef.current.parentElement);
    for (const host of hostsRef.current.values()) observer.observe(host);
    return () => observer.disconnect();
  }, [keySignature, layout]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) closeMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      closeMenu();
      moreRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, closeMenu]);

  const hasMoreButton = alwaysShowMore || overflowing;

  return (
    <div
      className="topbar-controls"
      ref={rootRef}
      onClick={(e) => {
        if ((e.target as Element).closest('[data-closes-menu]')) closeMenu();
      }}
    >
      <div className="toolbar-row" ref={rowRef} />
      <button
        type="button"
        id="btn-topbar-more"
        ref={moreRef}
        className={`btn-icon toolbar-more${open ? ' active' : ''}`}
        style={hasMoreButton ? undefined : { display: 'none' }}
        title={moreLabel}
        aria-label={moreLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="topbar-overflow-menu"
        onClick={() => {
          if (open) {
            closeMenu();
          } else {
            setOpen(true);
          }
        }}
      >
        <MoreHorizontal size={17} aria-hidden="true" />
        {showWarningDot && (
          <span className="ruleset-dot toolbar-more-dot" aria-hidden="true" />
        )}
      </button>
      <div
        id="topbar-overflow-menu"
        className={`toolbar-menu${open && hasMoreButton ? ' open' : ''}`}
        role="menu"
        aria-label="More options"
        aria-hidden={!(open && hasMoreButton)}
      >
        <div className="toolbar-overflow-items" ref={menuRef} />
        {overflowing && menuContent && <div className="toolbar-menu-divider" role="separator" />}
        {menuContent && <div className="toolbar-menu-fixed">{menuContent}</div>}
      </div>
      {items.map((item, i) => createPortal(item, hostFor(keys[i]), keys[i]))}
    </div>
  );
};
