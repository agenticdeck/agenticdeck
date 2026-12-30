import React, { useCallback, useEffect, useState } from 'react';
import { GitFork, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../api';
import type { WorktreeSetupTrustStatus } from '../types';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const TRUST_HELP =
  'Setup commands never run until explicitly trusted. They run on your computer whenever a new isolated worktree is created for this workspace, without approval cards. Read every command before trusting — you will be asked again if the file changes.';

/**
 * Trust panel for `.localcode/worktree.json` in Chat settings.
 * Displays configured setup commands, timeout, trusted/untrusted badge,
 * and Review & Trust / Revoke Trust controls.
 */
export const WorktreeSetupPanel: React.FC<{ workspaceId: string }> = ({ workspaceId }) => {
  const [status, setStatus] = useState<WorktreeSetupTrustStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .getWorktreeSetup(workspaceId)
      .then(setStatus)
      .catch((err) => {
        setStatus(null);
        setError(errorText(err));
      });
  }, [workspaceId]);

  useEffect(() => {
    setStatus(null);
    setError(null);
    reload();
  }, [reload]);

  const setTrust = async (hash: string | null) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await api.setWorktreeSetupTrust(workspaceId, hash));
    } catch (err) {
      setError(errorText(err));
      reload();
    } finally {
      setBusy(false);
    }
  };

  const hasCommands = Boolean(status?.exists && status.commands.length > 0);

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span className="row-inline">
          <GitFork size={13} /> Worktree setup (<code>.localcode/worktree.json</code>)
        </span>
        {hasCommands && status && (
          <span className={`badge ${status.trusted ? 'emerald' : 'amber'}`}>
            {status.trusted ? (
              <>
                <ShieldCheck size={11} /> Trusted
              </>
            ) : (
              <>
                <ShieldAlert size={11} /> Untrusted
              </>
            )}
          </span>
        )}
      </div>

      {error && <div className="toast-banner error">{error}</div>}
      {status?.error && <div className="toast-banner error">.localcode/worktree.json: {status.error}</div>}

      {!status ? (
        <p className="field-help">Loading worktree setup status…</p>
      ) : !status.exists || status.commands.length === 0 ? (
        <p className="field-help">
          No worktree setup commands configured in this folder. Add a <code>.localcode/worktree.json</code> file to
          run commands when isolated worktrees are created. Setup commands never run until explicitly trusted.
        </p>
      ) : (
        <>
          <ul className="permission-rules-list">
            {status.commands.map((cmd, i) => (
              <li key={i} className="permission-rule">
                <code className="permission-rule-pattern">{cmd}</code>
              </li>
            ))}
          </ul>
          <p className="field-help">
            Timeout: <strong>{status.timeoutSeconds}s</strong> per setup run.
          </p>
          <p className="field-help">{TRUST_HELP}</p>
          <div className="row-gap-8">
            {status.trusted ? (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                onClick={() => void setTrust(null)}
              >
                {busy ? 'Revoking…' : 'Revoke Trust'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || !status.hash}
                onClick={() => void setTrust(status.hash)}
              >
                {busy ? 'Trusting…' : 'Review & Trust'}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
};
