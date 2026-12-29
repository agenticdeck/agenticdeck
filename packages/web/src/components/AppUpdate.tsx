import React, { useCallback, useEffect, useState } from 'react';
import { Download, ExternalLink, RefreshCw, X } from 'lucide-react';
import type { AppUpdateState } from '../types';
import {
  APP_RELEASES_URL,
  appUpdatePercent,
  formatBytes,
  formatDownloadProgress,
  getDesktopAppUpdateBridge,
  openReleaseLink,
} from '../utils/app-update';

export interface AppUpdateController {
  supported: boolean;
  state: AppUpdateState | null;
  checkNow: () => Promise<void>;
  install: () => Promise<void>;
  cancel: () => Promise<void>;
  dismiss: () => Promise<void>;
  skip: (version: string) => Promise<void>;
}

/** Subscribes to the desktop shell's app self-updater over Electron IPC (no-op in browser/phone UI). */
export function useAppUpdate(): AppUpdateController {
  const bridge = getDesktopAppUpdateBridge();
  const [state, setState] = useState<AppUpdateState | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    bridge
      .getState()
      .then((s) => {
        if (mounted) setState(s);
      })
      .catch(() => {});
    const unsubscribe = bridge.onStateChange((next) => {
      if (mounted) setState(next);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [bridge]);

  const checkNow = useCallback(async () => {
    if (!bridge) return;
    const next = await bridge.check();
    setState(next);
  }, [bridge]);

  const install = useCallback(async () => {
    if (!bridge) return;
    const next = await bridge.install();
    setState(next);
  }, [bridge]);

  const cancel = useCallback(async () => {
    if (!bridge) return;
    const next = await bridge.cancel();
    setState(next);
  }, [bridge]);

  const dismiss = useCallback(async () => {
    if (!bridge) return;
    const next = await bridge.dismiss();
    setState(next);
  }, [bridge]);

  const skip = useCallback(
    async (version: string) => {
      if (!bridge) return;
      const next = await bridge.skip(version);
      setState(next);
    },
    [bridge]
  );

  return {
    supported: Boolean(bridge),
    state,
    checkNow,
    install,
    cancel,
    dismiss,
    skip,
  };
}

interface NoticeProps {
  state: AppUpdateState;
  onInstall: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  onSkip: (version: string) => void;
  onOpenDetails: () => void;
}

/** App update notice shown at the top of the sidebar notifications bell. */
export const AppUpdateNoticeCard: React.FC<NoticeProps> = ({
  state,
  onInstall,
  onCancel,
  onDismiss,
  onSkip,
  onOpenDetails,
}) => {
  const rel = state.available;
  const pct = appUpdatePercent(state.progress);
  const busy = state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing';
  const kind = state.phase === 'error' ? 'failed' : 'available';

  return (
    <ul className="sidebar-bell-list cli-update-list app-update-bell-list">
      <li className={`sidebar-bell-item cli-update ${kind}`}>
        <span className="cli-update-title">
          {rel ? `AgenticDeck v${rel.version} available` : 'AgenticDeck update'}
        </span>
        {state.phase === 'downloading' && (
          <>
            <span className="cli-update-detail">{formatDownloadProgress(state.progress)}</span>
            <div className="app-update-progress-track" role="progressbar" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
              <div
                className={`app-update-progress-bar${pct === null ? ' indeterminate' : ''}`}
                style={pct !== null ? { width: `${pct}%` } : undefined}
              />
            </div>
          </>
        )}
        {state.phase === 'verifying' && <span className="cli-update-detail">Verifying checksum…</span>}
        {state.phase === 'installing' && (
          <span className="cli-update-detail">Installing update and restarting…</span>
        )}
        {state.phase === 'available' && rel && (
          <span className="cli-update-detail">
            You have v{state.currentVersion}
            {rel.assetSize ? ` · ${formatBytes(rel.assetSize)}` : ''}
          </span>
        )}
        {state.phase === 'error' && state.error && (
          <span className="cli-update-error">{state.error}</span>
        )}
        {state.phase === 'available' && !state.canSelfUpdate && state.selfUpdateReason && (
          <span className="cli-update-hint">{state.selfUpdateReason}</span>
        )}
        <span className="cli-update-actions">
          {state.phase === 'downloading' && (
            <button type="button" className="btn btn-secondary" onClick={onCancel}>
              Cancel
            </button>
          )}
          {!busy && rel && (
            <>
              {state.canSelfUpdate ? (
                <button type="button" className="btn btn-primary" onClick={onInstall}>
                  {state.phase === 'error' ? 'Retry update' : 'Update & restart'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => openReleaseLink(rel.releaseUrl)}
                >
                  Open release
                </button>
              )}
              <button type="button" className="btn btn-secondary" onClick={onOpenDetails}>
                Details
              </button>
              <button type="button" className="btn btn-secondary" onClick={onDismiss}>
                Later
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => onSkip(rel.version)}>
                Skip
              </button>
            </>
          )}
        </span>
      </li>
    </ul>
  );
};

export interface AppUpdatePanelProps {
  automatic: boolean;
  onAutomaticChange: (value: boolean) => void;
  /** Optional shared controller from App; falls back to an internal `useAppUpdate()` hook. */
  controller?: AppUpdateController;
}

/** Settings → About: check for AgenticDeck desktop updates, read release notes, and self-update. */
export const AppUpdatePanel: React.FC<AppUpdatePanelProps> = ({
  automatic,
  onAutomaticChange,
  controller,
}) => {
  const internal = useAppUpdate();
  const updater = controller ?? internal;
  const { supported, state } = updater;

  const checking = state?.phase === 'checking';
  const downloading = state?.phase === 'downloading';
  const verifying = state?.phase === 'verifying';
  const installing = state?.phase === 'installing';
  const busy = Boolean(checking || downloading || verifying || installing);
  const pct = appUpdatePercent(state?.progress ?? null);

  return (
    <div className="panel-block" id="settings-app-updates">
      <div className="panel-block-title">
        <span>Updates</span>
        {supported && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => void updater.checkNow()}
          >
            <RefreshCw size={13} className={checking ? 'spin' : ''} />{' '}
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
        )}
      </div>

      <p className="field-help">
        Checks GitHub releases for newer versions of AgenticDeck. Downloads are verified with SHA-256 and never
        installed until you click Update.
      </p>

      <label className="cli-update-toggle">
        <input
          type="checkbox"
          checked={automatic}
          onChange={(e) => onAutomaticChange(e.target.checked)}
        />
        Check automatically (at start, then every 6 hours)
      </label>

      {!supported ? (
        <p className="field-help app-update-status">
          In-app updates run in the desktop app.{' '}
          <a href={APP_RELEASES_URL} target="_blank" rel="noreferrer">
            View releases on GitHub
          </a>
        </p>
      ) : !state || state.phase === 'idle' ? (
        <p className="field-help app-update-status">
          Click <strong>Check for updates</strong> to check now.
        </p>
      ) : state.phase === 'checking' ? (
        <p className="field-help app-update-status">Checking GitHub releases…</p>
      ) : state.phase === 'up-to-date' ? (
        <p className="field-help app-update-status">
          You&apos;re up to date (v{state.currentVersion}).
          {state.checkedAt ? ` Last checked ${new Date(state.checkedAt).toLocaleString()}.` : ''}
        </p>
      ) : null}

      {supported && state && (downloading || verifying || installing) && (
        <div className="app-update-card">
          <div className="app-update-card-head">
            <strong>
              {downloading && state.available
                ? `Downloading v${state.available.version}…`
                : verifying
                  ? 'Verifying SHA-256 checksum…'
                  : 'Installing update and restarting…'}
            </strong>
            {downloading && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void updater.cancel()}
              >
                <X size={13} /> Cancel
              </button>
            )}
          </div>
          {downloading && (
            <>
              <div
                className="app-update-progress-track"
                role="progressbar"
                aria-valuenow={pct ?? undefined}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`app-update-progress-bar${pct === null ? ' indeterminate' : ''}`}
                  style={pct !== null ? { width: `${pct}%` } : undefined}
                />
              </div>
              <p className="field-help">{formatDownloadProgress(state.progress)}</p>
            </>
          )}
        </div>
      )}

      {supported && state && state.available && !downloading && !verifying && !installing && (
        <div className="app-update-card">
          <div className="app-update-card-head">
            <span>
              <strong>Version v{state.available.version} is available</strong>
              {state.available.assetSize && (
                <span className="field-hint"> ({formatBytes(state.available.assetSize)})</span>
              )}
            </span>
            <div className="app-update-card-actions">
              {state.canSelfUpdate ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={checking}
                  onClick={() => void updater.install()}
                >
                  <Download size={13} /> Update &amp; restart
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => openReleaseLink(state.available!.releaseUrl)}
                >
                  <ExternalLink size={13} /> Open release page
                </button>
              )}
              {state.canSelfUpdate && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => openReleaseLink(state.available!.releaseUrl)}
                >
                  <ExternalLink size={13} /> Release page
                </button>
              )}
            </div>
          </div>

          {!state.canSelfUpdate && state.selfUpdateReason && (
            <p className="cli-update-hint">{state.selfUpdateReason}</p>
          )}

          {state.available.notes && (
            <pre className="app-update-notes" tabIndex={0}>
              {state.available.notes}
            </pre>
          )}
        </div>
      )}

      {supported && state?.phase === 'error' && state.error && (
        <p className="cli-update-error">
          {state.error}{' '}
          <a href={state.available?.releaseUrl ?? APP_RELEASES_URL} target="_blank" rel="noreferrer">
            Open releases page
          </a>
        </p>
      )}
    </div>
  );
};
