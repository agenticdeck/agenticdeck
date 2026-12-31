import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api } from '../api';
import type { CliUpdatesState, UpdatableCli } from '../types';
import {
  CLI_UPDATES_CHANGED,
  cliCompatDisplay,
  cliUpdateBlocker,
  cliUpdateSummary,
  dismissCompatVersion,
  loadDismissedCompatVersions,
  type CliCompatDismissed,
  type CliUpdateAction,
  type CliUpdateNotice,
} from '../utils/cli-updates';

type ActionErrors = Partial<Record<UpdatableCli, string>>;

/** The daemon's CLI update state, kept fresh (polled while an update runs, for its output). */
export function useCliUpdates() {
  const [state, setState] = useState<CliUpdatesState | null>(null);
  const [errors, setErrors] = useState<ActionErrors>({});

  const refresh = useCallback(() => {
    api
      .getCliUpdates()
      .then(setState)
      .catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    window.addEventListener(CLI_UPDATES_CHANGED, refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener(CLI_UPDATES_CHANGED, refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);

  const running = state?.clis.some((c) => c.run?.state === 'running') ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(refresh, 1500);
    return () => clearInterval(timer);
  }, [running, refresh]);

  const act = useCallback(
    async (provider: UpdatableCli, action: CliUpdateAction) => {
      setErrors((prev) => ({ ...prev, [provider]: undefined }));
      try {
        setState(await api.cliUpdateAction(provider, action));
      } catch (err) {
        setErrors((prev) => ({ ...prev, [provider]: err instanceof Error ? err.message : String(err) }));
        refresh();
      }
    },
    [refresh]
  );

  const checkNow = useCallback(async () => {
    setState(await api.checkCliUpdates());
  }, []);

  return { state, errors, act, checkNow };
}

interface NoticesProps {
  notices: CliUpdateNotice[];
  errors: ActionErrors;
  onAction: (provider: UpdatableCli, action: CliUpdateAction) => void;
}

/** CLI update entries of the notifications bell. */
export const CliUpdateNoticeList: React.FC<NoticesProps> = ({ notices, errors, onAction }) => (
  <ul className="sidebar-bell-list cli-update-list">
    {notices.map((n) => (
      <li key={n.provider} className={`sidebar-bell-item cli-update ${n.kind}`}>
        <span className="cli-update-title">{n.title}</span>
        <span className="cli-update-detail">{n.detail}</span>
        {n.hint && <span className="cli-update-hint">{n.hint}</span>}
        {errors[n.provider] && <span className="cli-update-error">{errors[n.provider]}</span>}
        {n.actions.length > 0 && (
          <span className="cli-update-actions">
            {n.actions.map((a) => (
              <button
                key={a.label}
                type="button"
                className={`btn ${a.action === 'update' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => onAction(n.provider, a.action)}
              >
                {a.label}
              </button>
            ))}
          </span>
        )}
      </li>
    ))}
  </ul>
);

interface PanelProps {
  automatic: boolean;
  onAutomaticChange: (value: boolean) => void;
}

/** Settings → Agents: versions, "Check now" and the automatic-check switch. */
export const CliUpdatesPanel: React.FC<PanelProps> = ({ automatic, onAutomaticChange }) => {
  const { state, errors, act, checkNow } = useCliUpdates();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [dismissedCompat, setDismissedCompat] = useState<CliCompatDismissed>(() => loadDismissedCompatVersions());
  const canInstallHere = state?.canInstallHere !== false;

  const check = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      await checkNow();
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="panel-block" id="settings-cli-updates">
      <div className="panel-block-title">
        <span>Agent CLI updates</span>
        <button type="button" className="btn btn-secondary" onClick={() => void check()} disabled={checking}>
          <RefreshCw size={13} className={checking || state?.checking ? 'spin' : ''} /> Check now
        </button>
      </div>
      <p className="field-help">
        Looks for new versions of the installed agent CLIs. Nothing is installed until you click Update.
      </p>
      <label className="cli-update-toggle">
        <input type="checkbox" checked={automatic} onChange={(e) => onAutomaticChange(e.target.checked)} />
        Check automatically (at start, then once a day)
      </label>
      {checkError && <p className="cli-update-error">{checkError}</p>}
      {state && state.clis.length === 0 && state.checkedAt && (
        <p className="field-help">No agent CLI found on this computer.</p>
      )}
      {state?.clis.map((cli) => {
        const blocker = cli.updateAvailable ? cliUpdateBlocker(cli, canInstallHere) : null;
        const running = cli.run?.state === 'running';
        const compat = cliCompatDisplay(cli, dismissedCompat);
        return (
          <div key={cli.provider} className="cli-update-row">
            <div className="cli-update-row-top">
              <span>
                <strong>{cli.label}</strong>{' '}
                <span className="field-hint">
                  {cliUpdateSummary(cli)}
                  {cli.compat ? ` · ${compat.testedLabel}` : ''}
                </span>
              </span>
              {cli.updateAvailable && cli.canUpdate && canInstallHere && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={running || Boolean(cli.blocked)}
                  onClick={() => void act(cli.provider, 'update')}
                >
                  {running ? 'Updating…' : 'Update'}
                </button>
              )}
            </div>
            {compat.missingNotice && <p className="cli-update-error">{compat.missingNotice}</p>}
            {compat.newerNotice && (
              <p className="field-help cli-compat-newer">
                <span>{compat.newerNotice}</span>{' '}
                {compat.dismissibleVersion && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() =>
                      setDismissedCompat(dismissCompatVersion(cli.provider, compat.dismissibleVersion!))
                    }
                  >
                    Dismiss
                  </button>
                )}
              </p>
            )}
            {compat.hiddenNote && <p className="field-hint">{compat.hiddenNote}</p>}
            {cli.warning && <p className="cli-update-error">{cli.warning}</p>}
            {blocker && <p className="cli-update-hint">{blocker}</p>}
            {errors[cli.provider] && <p className="cli-update-error">{errors[cli.provider]}</p>}
            {cli.run && (
              <>
                {cli.run.state === 'done' && <p className="field-help">Updated to {cli.run.toVersion}.</p>}
                {cli.run.error && <p className="cli-update-error">{cli.run.error}</p>}
                <pre className="cli-update-output">{cli.run.output}</pre>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
};
