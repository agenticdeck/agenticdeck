import React, { useEffect, useState } from 'react';
import { Bug } from 'lucide-react';
import { api } from '../api';
import type { LanguageServerStatus } from '../types';

import { LearnMore } from './LearnMore';

/** Settings → Local models → Advanced: which language servers were found, with how to get the missing ones. */
export const LanguageServersPanel: React.FC<{ workspaceId?: string }> = ({ workspaceId }) => {
  const [servers, setServers] = useState<LanguageServerStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .languageServers(workspaceId)
      .then((r) => !cancelled && setServers(r.servers))
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  return (
    <div className="field-group">
      <label>Code diagnostics (language servers)</label>
      <p className="field-help">
        Adds file errors to local-model edits when a matching language server is installed.{' '}
        <LearnMore>Missing servers are skipped and nothing is installed automatically.</LearnMore>
      </p>
      {error && <div className="toast-banner error">{error}</div>}
      {servers === null
        ? !error && <p className="field-help">Looking for language servers…</p>
        : servers.map((s) => (
            <p key={s.id} className="field-help wrap-anywhere">
              <strong>{s.label}</strong>:{' '}
              {s.found ? (
                <>found ({s.location})</>
              ) : (
                <>
                  not found. <code>{s.installHint}</code>
                </>
              )}
            </p>
          ))}
    </div>
  );
};

/** ⚙ Chat settings: the folder's check command for the `diagnostics` tool. Saved when the field loses focus. */
export const CheckCommandPanel: React.FC<{ workspaceId: string }> = ({ workspaceId }) => {
  const [command, setCommand] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getCheckCommand(workspaceId)
      .then((r) => !cancelled && setCommand(r.command ?? ''))
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const save = async () => {
    if (command === null) return;
    setError(null);
    try {
      await api.setCheckCommand(workspaceId, command);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span className="row-inline">
          <Bug size={13} /> Check command (shared by every chat in this folder)
        </span>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
      <input
        className="input-control"
        aria-label="Check command"
        placeholder="e.g. pnpm typecheck"
        disabled={command === null}
        value={command ?? ''}
        onChange={(e) => setCommand(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          }
        }}
      />
      <p className="field-help">
        Optional, for local models: the diagnostics tool runs it when no language server fits, with the same approval
        and permission rules as any command.
      </p>
    </div>
  );
};
