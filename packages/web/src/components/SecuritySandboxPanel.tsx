import React, { useEffect, useState } from 'react';
import { Loader2, ShieldCheck, X } from 'lucide-react';
import { api } from '../api';
import type { SandboxAvailability, SandboxMode, Workspace, WorkspaceSecuritySettings } from '../types';
import { addExtraReadOnlyPath, removeExtraReadOnlyPath, sandboxOptionLabel } from '../utils/workspace-trust';

/**
 * Chat Settings → Security & Sandbox: Workspace Trust, baseline safety rules, the autonomous
 * Auto-All opt-in for chains / schedules, and the OS sandbox for tools and CLI runners.
 * Every change is saved at once (folder-wide, like permission rules).
 */
export const SecuritySandboxPanel: React.FC<{
  workspaceId: string;
  /** Called with the updated folder after each saved change (banner, chain defaults). */
  onWorkspaceChanged?: (workspace: Workspace) => void;
}> = ({ workspaceId, onWorkspaceChanged }) => {
  const [security, setSecurity] = useState<WorkspaceSecuritySettings | null>(null);
  const [availability, setAvailability] = useState<SandboxAvailability | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [newRoPath, setNewRoPath] = useState('');

  useEffect(() => {
    let cancelled = false;
    api
      .getWorkspaceSecurity(workspaceId)
      .then((r) => !cancelled && setSecurity(r.security))
      .catch((e: Error) => !cancelled && setError(e.message));
    api
      .sandboxAvailability()
      .then((r) => !cancelled && setAvailability(r))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  const save = async (patch: Partial<WorkspaceSecuritySettings>): Promise<boolean> => {
    setSaving(true);
    setError('');
    try {
      const r = await api.updateWorkspaceSecurity(workspaceId, patch);
      setSecurity(r.security);
      onWorkspaceChanged?.(r.workspace);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAddRoPath = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!security) return;
    const next = addExtraReadOnlyPath(security.sandboxExtraReadOnlyPaths ?? [], newRoPath);
    if (!next) return;
    const ok = await save({ sandboxExtraReadOnlyPaths: next });
    if (ok) setNewRoPath('');
  };

  const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 };

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ShieldCheck size={13} /> Security &amp; Sandbox (shared by every chat in this folder)
          {saving && <Loader2 size={12} className="streaming-pulse" />}
        </span>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
      {!security ? (
        <div style={row}>
          <Loader2 size={14} className="streaming-pulse" /> Loading…
        </div>
      ) : (
        <>
          <label style={row}>
            <input
              id="security-trusted"
              type="checkbox"
              checked={security.trusted}
              disabled={saving}
              onChange={(e) => void save({ trusted: e.target.checked })}
            />
            Trust this workspace
          </label>
          <p className="field-help">
            Untrusted folders can&apos;t run Auto-All turns, job chains or schedules, and their repository hooks
            (<code>.localcode/hooks.json</code>) and repository MCP servers (<code>.mcp.json</code>) are not loaded.
          </p>

          <label style={row}>
            <input
              id="security-autonomous-auto-all"
              type="checkbox"
              checked={security.allowAutonomousAutoAll}
              disabled={saving || !security.trusted}
              onChange={(e) => void save({ allowAutonomousAutoAll: e.target.checked })}
            />
            Allow autonomous Auto-All (job chains and schedules)
          </label>
          <p className="field-help">
            Off: new chains and schedules default to Auto-Edit, and Auto-All jobs are refused. Needs a trusted folder.
          </p>

          <label style={row}>
            <input
              id="security-baseline-safety"
              type="checkbox"
              checked={security.baselineSafetyEnabled}
              disabled={saving}
              onChange={(e) => void save({ baselineSafetyEnabled: e.target.checked })}
            />
            Built-in baseline safety rules
          </label>
          <p className="field-help">
            Denies destructive commands (such as <code>rm -rf /</code>, force-pushing to main, piping downloads
            into a shell) and access to credential folders (<code>~/.ssh</code>, <code>~/.aws</code>…), even in
            Auto-All. Turn off only if you know why.
          </p>

          <div className="field-group">
            <label htmlFor="security-sandbox-mode">OS sandbox for tools and agent CLIs</label>
            <select
              id="security-sandbox-mode"
              className="select-control"
              value={security.sandboxMode}
              disabled={saving}
              onChange={(e) => void save({ sandboxMode: e.target.value as SandboxMode })}
            >
              {(['off', 'bwrap', 'container'] as SandboxMode[]).map((mode) => (
                <option key={mode} value={mode}>
                  {sandboxOptionLabel(mode, availability)}
                </option>
              ))}
            </select>
            {security.sandboxMode === 'container' && (
              <input
                className="input-control"
                aria-label="Container image"
                placeholder="Container image (optional)"
                defaultValue={security.sandboxContainerImage ?? ''}
                onBlur={(e) => {
                  const next = e.target.value.trim() || null;
                  if (next !== security.sandboxContainerImage) void save({ sandboxContainerImage: next });
                }}
              />
            )}
            {security.sandboxMode !== 'off' && (
              <>
                <label style={row}>
                  <input
                    id="security-sandbox-network"
                    type="checkbox"
                    checked={security.sandboxAllowNetwork}
                    disabled={saving}
                    onChange={(e) => void save({ sandboxAllowNetwork: e.target.checked })}
                  />
                  Allow network access inside the sandbox
                </label>

                <div className="field-group" style={{ marginTop: 8 }}>
                  <label htmlFor="security-sandbox-ro-folder">Read-only tool folders</label>
                  <p className="field-help">
                    {security.sandboxMode === 'container'
                      ? "Tools in the home folder are otherwise hidden; listed folders are mounted read-only. Container images keep their own PATH, so call mounted tools by full path or add them to the image's PATH."
                      : 'Bubblewrap hides the home folder, so tools installed there (like Node, pnpm or cargo) are otherwise hidden; listed folders are mounted read-only and added to PATH if needed.'}
                  </p>
                  {(security.sandboxExtraReadOnlyPaths ?? []).length > 0 && (
                    <ul
                      aria-label="Read-only tool folders"
                      style={{ listStyle: 'none', margin: '4px 0', padding: 0, display: 'flex', flexDirection: 'column', gap: 4 }}
                    >
                      {(security.sandboxExtraReadOnlyPaths ?? []).map((folder) => (
                        <li
                          key={folder}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '4px 8px',
                            borderRadius: 6,
                            border: '1px solid var(--border)',
                            fontSize: 12,
                          }}
                        >
                          <code style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {folder}
                          </code>
                          <button
                            type="button"
                            className="btn-icon"
                            aria-label={`Remove ${folder}`}
                            title={`Remove ${folder}`}
                            disabled={saving}
                            onClick={() => {
                              const next = removeExtraReadOnlyPath(security.sandboxExtraReadOnlyPaths ?? [], folder);
                              void save({ sandboxExtraReadOnlyPaths: next });
                            }}
                          >
                            <X size={13} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <form onSubmit={(e) => void handleAddRoPath(e)} style={{ display: 'flex', gap: 6 }}>
                    <input
                      id="security-sandbox-ro-folder"
                      className="input-control"
                      style={{ flex: 1 }}
                      placeholder="/path/to/tool-folder"
                      value={newRoPath}
                      disabled={saving}
                      onChange={(e) => setNewRoPath(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn-secondary"
                      disabled={saving || !newRoPath.trim()}
                    >
                      Add
                    </button>
                  </form>
                </div>
              </>
            )}
            <p className="field-help">
              Turns refuse to start (fail closed) while the chosen sandbox isn&apos;t available on this computer.
            </p>
          </div>
        </>
      )}
    </div>
  );
};
