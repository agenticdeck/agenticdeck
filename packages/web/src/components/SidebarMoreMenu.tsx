import React, { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { moveIndex } from '../utils/sidebar-menu';

export interface SidebarMenuItem {
  id: string;
  label: string;
  title?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

/**
 * Three-dot menu of the sidebar's button row. The popover is positioned against
 * the row (not the button), so it fits any sidebar width.
 */
export const SidebarMoreMenu: React.FC<{ items: SidebarMenuItem[] }> = ({ items }) => {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const menuItems = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  useEffect(() => {
    if (!open) return;
    menuItems()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (!open) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    const entries = menuItems();
    const next = moveIndex(e.key, entries.indexOf(document.activeElement as HTMLButtonElement), entries.length, 'vertical');
    if (next !== null) {
      e.preventDefault();
      entries[next]?.focus();
    }
  };

  return (
    <div className="sidebar-more" onKeyDown={onKeyDown}>
      <button
        type="button"
        id="btn-sidebar-more"
        ref={buttonRef}
        className={`btn-icon${open ? ' active' : ''}`}
        title="More"
        aria-label="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={15} />
      </button>
      {open && (
        <div className="sidebar-more-menu" role="menu" aria-label="More" ref={menuRef}>
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              id={item.id}
              className="sidebar-more-item"
              title={item.title}
              onClick={() => {
                close();
                item.onSelect();
              }}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
