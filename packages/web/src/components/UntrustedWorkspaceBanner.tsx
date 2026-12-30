import React, { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { api } from '../api';
import type { Workspace } from '../types';
import { isWorkspaceUntrusted } from '../utils/workspace-trust';

/**
 * "Untrusted workspace" banner above the chat: explains what is restricted and offers
 * **Trust this workspace**. Dismissing hides it for that folder until the app reloads.
 */
export const UntrustedWorkspaceBanner: React.FC<{
  workspace: Workspace | null | undefined;
  onTrusted: (workspace: Workspace) => void;
}> = ({ workspace, onTrusted }) => {
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!workspace || !isWorkspaceUntrusted(workspace) || dismissed.has(workspace.id)) return null;

  const trust = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api.updateWorkspaceSecurity(workspace.id, { trusted: true });
      onTrusted(r.workspace);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="toast-banner warn" role="alert" id="untrusted-workspace-banner">
      <span style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
        <ShieldAlert size={14} style={{ flexShrink: 0, marginTop: 2 }} />
        <span>
          <strong>Untrusted workspace.</strong> Auto-All turns, job chains and schedules are blocked, and this
          folder&apos;s hooks (<code>.localcode/hooks.json</code>) and repository MCP servers are not loaded. Trust it
          only if you know where its files come from.
          {error && <> {error}</>}
        </span>
      </span>
      <div className="row-gap-8 shrink-0">
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void trust()}>
          Trust this workspace
        </button>
        <button type="button" onClick={() => setDismissed((prev) => new Set(prev).add(workspace.id))}>
          Dismiss
        </button>
      </div>
    </div>
  );
};
