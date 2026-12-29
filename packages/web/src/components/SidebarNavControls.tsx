import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellRing, CheckCircle2, ChevronLeft, ChevronRight, ShieldAlert, X } from 'lucide-react';
import type { AppUpdateState, Session, UpdatableCli, Workspace } from '../types';
import type { CliUpdateAction, CliUpdateNotice } from '../utils/cli-updates';
import { shouldShowAppUpdateBell } from '../utils/app-update';
import { AppUpdateNoticeCard } from './AppUpdate';
import { CliUpdateNoticeList } from './CliUpdates';
import { bellTooltip, formatAlertAge, type ChatAlert } from '../utils/chat-nav';

interface SidebarNavControlsProps {
  canBack: boolean;
  canForward: boolean;
  backTitle: string | null;
  forwardTitle: string | null;
  onBack: () => void;
  onForward: () => void;
  alerts: ChatAlert[];
  sessions: Session[];
  workspaces: Workspace[];
  activeSessionId: string | null;
  onSelectAlert: (alert: ChatAlert) => void;
  onDismissAlert: (sessionId: string) => void;
  onClearAlerts: () => void;
  /** Agent CLI update notices, listed under the chats. */
  updates: CliUpdateNotice[];
  updateErrors: Partial<Record<UpdatableCli, string>>;
  onUpdateAction: (provider: UpdatableCli, action: CliUpdateAction) => void;
  /** Desktop app update notice (optional, desktop only). */
  appUpdateState?: AppUpdateState | null;
  onAppUpdateInstall?: () => void;
  onAppUpdateCancel?: () => void;
  onAppUpdateDismiss?: () => void;
  onAppUpdateSkip?: (version: string) => void;
  onOpenAppUpdateDetails?: () => void;
}

/**
 * Top-right controls in the left sidebar header:
 * Back / Forward chat history buttons and a Notifications bell showing chats
 * that require manual action or have ended.
 */
export const SidebarNavControls: React.FC<SidebarNavControlsProps> = ({
  canBack,
  canForward,
  backTitle,
  forwardTitle,
  onBack,
  onForward,
  alerts,
  sessions,
  workspaces,
  activeSessionId,
  onSelectAlert,
  onDismissAlert,
  onClearAlerts,
  updates,
  updateErrors,
  onUpdateAction,
  appUpdateState,
  onAppUpdateInstall,
  onAppUpdateCancel,
  onAppUpdateDismiss,
  onAppUpdateSkip,
  onOpenAppUpdateDetails,
}) => {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 15_000);
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      clearInterval(tick);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const workspaceById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);

  const showAppUpdate = shouldShowAppUpdateBell(appUpdateState ?? null);
  const actionCount = alerts.filter((a) => a.category === 'action').length;
  const hasActionRequired = actionCount > 0;
  const hasDismissible = alerts.some((a) => !a.persistent);
  const total = alerts.length + updates.length + (showAppUpdate ? 1 : 0);
  const badgeText = total > 99 ? '99+' : String(total);

  return (
    <div className="sidebar-brand-controls" ref={wrapRef}>
      <button
        type="button"
        id="btn-chat-nav-back"
        className="sidebar-nav-btn"
        disabled={!canBack}
        aria-label="Previous chat"
        title={
          canBack
            ? backTitle
              ? `Back to "${backTitle}" (Alt+←)`
              : 'Back to previous chat (Alt+←)'
            : 'Back (no previous chat)'
        }
        onClick={onBack}
      >
        <ChevronLeft size={14} />
      </button>
      <button
        type="button"
        id="btn-chat-nav-forward"
        className="sidebar-nav-btn"
        disabled={!canForward}
        aria-label="Next chat"
        title={
          canForward
            ? forwardTitle
              ? `Forward to "${forwardTitle}" (Alt+→)`
              : 'Forward to next chat (Alt+→)'
            : 'Forward (no next chat)'
        }
        onClick={onForward}
      >
        <ChevronRight size={14} />
      </button>
      <button
        type="button"
        id="btn-chat-notifications"
        className={`sidebar-nav-btn sidebar-bell-btn${
          hasActionRequired ? ' action-required' : total > 0 ? ' has-ended' : ''
        }${open ? ' active' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Chat notifications"
        title={
          alerts.length === 0 && (showAppUpdate || updates.length > 0)
            ? [
                showAppUpdate && appUpdateState?.available
                  ? `AgenticDeck v${appUpdateState.available.version} available`
                  : showAppUpdate
                    ? 'AgenticDeck update'
                    : null,
                ...updates.map((u) => u.title),
              ]
                .filter(Boolean)
                .join(', ')
            : bellTooltip(alerts, (id) => sessionById.get(id)?.title)
        }
        onClick={() => setOpen((v) => !v)}
      >
        {hasActionRequired ? <BellRing size={14} /> : <Bell size={14} />}
        {total > 0 && <span className="sidebar-bell-badge">{badgeText}</span>}
      </button>

      {open && (
        <div className="sidebar-bell-popover" role="dialog" aria-label="Chat notifications">
          <div className="sidebar-bell-head">
            <span className="sidebar-bell-title">
              Notifications
              {total > 0 && <span className="sidebar-bell-count">{total}</span>}
            </span>
            {hasDismissible && (
              <button
                type="button"
                className="sidebar-bell-clear"
                onClick={onClearAlerts}
                title="Clear ended and error notifications"
              >
                Clear
              </button>
            )}
          </div>

          {showAppUpdate && appUpdateState && (
            <AppUpdateNoticeCard
              state={appUpdateState}
              onInstall={() => onAppUpdateInstall?.()}
              onCancel={() => onAppUpdateCancel?.()}
              onDismiss={() => onAppUpdateDismiss?.()}
              onSkip={(version) => onAppUpdateSkip?.(version)}
              onOpenDetails={() => {
                setOpen(false);
                onOpenAppUpdateDetails?.();
              }}
            />
          )}

          {updates.length > 0 && (
            <CliUpdateNoticeList notices={updates} errors={updateErrors} onAction={onUpdateAction} />
          )}

          {total === 0 ? (
            <div className="sidebar-bell-empty">No chats require action or have ended.</div>
          ) : (
            <ul className="sidebar-bell-list">
              {alerts.map((alert) => {
                const sess = sessionById.get(alert.sessionId);
                const ws = sess ? workspaceById.get(sess.workspaceId) : undefined;
                const wsLabel = ws?.displayName?.trim() || ws?.name || '';
                const isAction = alert.category === 'action';
                const isCurrent = alert.sessionId === activeSessionId;
                return (
                  <li
                    key={alert.sessionId}
                    className={`sidebar-bell-item${isAction ? ' action-required' : ' ended'}${isCurrent ? ' current' : ''}`}
                  >
                    <button
                      type="button"
                      className="sidebar-bell-row"
                      title="Open this chat"
                      onClick={() => {
                        setOpen(false);
                        onSelectAlert(alert);
                      }}
                    >
                      <span className={`sidebar-bell-icon ${isAction ? 'action' : 'ended'}`}>
                        {isAction ? <ShieldAlert size={14} /> : <CheckCircle2 size={14} />}
                      </span>
                      <span className="sidebar-bell-body">
                        <span className="sidebar-bell-row-top">
                          <span className="sidebar-bell-chat">{sess?.title || 'Chat'}</span>
                          <span className={`sidebar-bell-pill ${isAction ? 'action' : 'ended'}`}>
                            {isAction ? 'Action' : 'Ended'}
                          </span>
                        </span>
                        <span className="sidebar-bell-meta">
                          {wsLabel ? `${wsLabel} · ` : ''}
                          {alert.detail} · {formatAlertAge(alert.timestamp, now)}
                        </span>
                      </span>
                    </button>
                    {!alert.persistent && (
                      <button
                        type="button"
                        className="sidebar-bell-dismiss"
                        aria-label={`Dismiss notification for ${sess?.title || 'chat'}`}
                        title="Dismiss"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDismissAlert(alert.sessionId);
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
