import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, LogIn, RefreshCw } from 'lucide-react';
import type { CliAuthProvider, SessionBackend } from '../types';
import {
  activeAgentRow,
  buildAgentMenuRows,
  type AgentMenuStatusInput,
  type AgentRefreshError,
} from '../utils/agent-menu';
import { moveIndex } from '../utils/sidebar-menu';

export interface AgentMenuProps {
  activeBackend: SessionBackend;
  status: AgentMenuStatusInput;
  switchingDisabled?: boolean;
  onSelectBackend: (backend: SessionBackend) => void | Promise<void>;
  onOpenAuth: (provider: CliAuthProvider) => void;
  onRefresh: () => Promise<AgentRefreshError[]>;
}

/**
 * Top-bar agent switcher + status menu.
 * Replaces the four-button backend switcher, CLI status pills and per-picker refresh icons.
 */
export const AgentMenu: React.FC<AgentMenuProps> = ({
  activeBackend,
  status,
  switchingDisabled = false,
  onSelectBackend,
  onOpenAuth,
  onRefresh,
}) => {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshErrors, setRefreshErrors] = useState<AgentRefreshError[]>([]);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const rows = useMemo(() => buildAgentMenuRows(status), [status]);
  const active = useMemo(() => activeAgentRow(rows, activeBackend), [rows, activeBackend]);

  const menuItems = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)'
      ) ?? []
    );

  useEffect(() => {
    if (!open) return;
    const entries = menuItems();
    const current = entries.find((el) => el.getAttribute('aria-checked') === 'true');
    (current ?? entries[0])?.focus();

    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!wrapRef.current?.contains(target)) setOpen(false);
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
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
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

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshErrors([]);
    try {
      const errors = await onRefresh();
      setRefreshErrors(errors);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="agent-menu" ref={wrapRef} onKeyDown={onKeyDown}>
      <button
        type="button"
        id="btn-agent-menu"
        ref={buttonRef}
        className={`agent-menu-trigger${open ? ' active' : ''}${
          active.problemLabel ? ` has-problem ${active.tone}` : ''
        }`}
        title={active.tooltip}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="agent-menu-popover"
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`status-dot ${active.tone}`} aria-hidden="true" />
        <span className="agent-menu-name">{active.name}</span>
        {active.problemLabel && (
          <span className={`agent-menu-problem ${active.tone}`}>{active.problemLabel}</span>
        )}
        <ChevronDown
          size={13}
          className={`agent-menu-chevron${open ? ' open' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          id="agent-menu-popover"
          className="agent-menu-popover"
          role="menu"
          aria-label="Agent"
          ref={menuRef}
        >
          <div className="agent-menu-list">
            {rows.map((row) => {
              const selected = row.backend === activeBackend;
              const selectTitle = switchingDisabled
                ? `${row.tooltip} (stop the current turn before switching agents)`
                : row.tooltip;
              return (
                <div key={row.backend} className={`agent-menu-row${selected ? ' selected' : ''}`}>
                  <button
                    type="button"
                    id={row.buttonId}
                    role="menuitemradio"
                    aria-checked={selected}
                    data-closes-menu
                    className="agent-menu-option"
                    disabled={switchingDisabled}
                    title={selectTitle}
                    onClick={() => {
                      close();
                      void onSelectBackend(row.backend);
                    }}
                  >
                    <span className={`status-dot ${row.tone}`} aria-hidden="true" />
                    <span className="agent-menu-row-text">
                      <span className="agent-menu-row-head">
                        <span className="agent-menu-row-name">{row.name}</span>
                        {row.shortVersion && (
                          <span className="agent-menu-row-version">{row.shortVersion}</span>
                        )}
                      </span>
                      <span className={`agent-menu-row-state ${row.tone}`}>{row.accountState}</span>
                    </span>
                    <span className="agent-menu-check" aria-hidden="true">
                      {selected && <Check size={13} />}
                    </span>
                  </button>

                  {row.authAction && (
                    <button
                      type="button"
                      id={row.authAction.id}
                      role="menuitem"
                      data-closes-menu
                      className={`cli-signin-btn agent-menu-auth-btn${
                        row.authAction.subtle ? ' subtle' : ''
                      }`}
                      onClick={() => {
                        setOpen(false);
                        onOpenAuth(row.authAction!.provider);
                      }}
                    >
                      <LogIn size={11} aria-hidden="true" />
                      {row.authAction.label}
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {refreshErrors.length > 0 && (
            <div className="agent-menu-errors" role="alert">
              {refreshErrors.map((err) => (
                <div key={err.id} className="agent-menu-error-item">
                  <strong>{err.label}:</strong> {err.message}
                </div>
              ))}
            </div>
          )}

          <div className="agent-menu-footer">
            <button
              type="button"
              id="btn-agent-refresh"
              role="menuitem"
              className="agent-menu-refresh"
              disabled={refreshing}
              title="Re-detect CLIs & logins, reload models, and check for CLI updates"
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={13} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
              <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
