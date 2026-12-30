import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Shield } from 'lucide-react';
import type { ApprovalMode, SessionBackend } from '../types';
import type { CodexTransport } from '../utils/codex-transport';
import { activeApprovalModeOption, getApprovalModeOptions } from '../utils/approval-mode';
import { moveIndex } from '../utils/sidebar-menu';

export interface ApprovalModePickerProps {
  value: ApprovalMode;
  backend: SessionBackend;
  codexTransport: CodexTransport;
  disabled?: boolean;
  onChange: (mode: ApprovalMode) => void | Promise<void>;
}

/**
 * Compact approval-mode dropdown in the composer footer.
 * Opens upward so it stays inside the viewport on desktop and phones.
 */
export const ApprovalModePicker: React.FC<ApprovalModePickerProps> = ({
  value,
  backend,
  codexTransport,
  disabled = false,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const options = useMemo(() => getApprovalModeOptions(backend, codexTransport), [backend, codexTransport]);
  const current = useMemo(() => activeApprovalModeOption(backend, value, codexTransport), [backend, value, codexTransport]);

  const menuItems = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ??
        []
    );

  useEffect(() => {
    if (!open) return;
    const entries = menuItems();
    const selected = entries.find((el) => el.getAttribute('aria-checked') === 'true');
    (selected ?? entries[0])?.focus();

    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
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
      if (!disabled && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    const entries = menuItems();
    const next = moveIndex(
      e.key,
      entries.indexOf(document.activeElement as HTMLButtonElement),
      entries.length,
      'vertical'
    );
    if (next !== null) {
      e.preventDefault();
      entries[next]?.focus();
    }
  };

  return (
    <div className="approval-picker" ref={wrapRef} onKeyDown={onKeyDown}>
      <button
        type="button"
        id="btn-approval-mode"
        ref={buttonRef}
        className={`approval-picker-trigger mode-${value}${open ? ' active' : ''}`}
        disabled={disabled}
        title={`Approval mode: ${current.label} — ${current.description}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="approval-mode-popover"
        aria-label={`Approval mode: ${current.label}`}
        onClick={() => setOpen((v) => !v)}
      >
        <Shield size={13} className="approval-picker-icon" aria-hidden="true" />
        <span className="approval-picker-label">{current.label}</span>
        <ChevronDown
          size={12}
          className={`approval-picker-chevron${open ? ' open' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          id="approval-mode-popover"
          className="approval-picker-popover"
          role="menu"
          aria-label="Approval mode"
          ref={menuRef}
        >
          {options.map((opt) => {
            const selected = opt.mode === value;
            return (
              <button
                key={opt.mode}
                type="button"
                id={`btn-approval-${opt.mode}`}
                role="menuitemradio"
                aria-checked={selected}
                className={`approval-picker-option${selected ? ' selected' : ''}`}
                onClick={() => {
                  close();
                  if (opt.mode !== value) {
                    void onChange(opt.mode);
                  }
                }}
              >
                <span className="approval-picker-check" aria-hidden="true">
                  {selected && <Check size={13} />}
                </span>
                <span className="approval-picker-option-text">
                  <span className="approval-picker-option-label">{opt.label}</span>
                  <span className="approval-picker-option-desc">{opt.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
