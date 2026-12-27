import React, { useState } from 'react';
import { AlertTriangle, FolderInput, FolderOpen, Loader2, X } from 'lucide-react';
import { api } from '../api';
import type { RelocateMode, RelocatePlan, Workspace } from '../types';

/**
 * Git panel → "Change folder": move the group's folder to a new place, or point the group at a
 * folder that already exists. Shows the daemon's plan (`?preview=1`) for confirmation first.
 */
export const ChangeFolderPanel: React.FC<{
  workspace: Workspace;
  onRelocated: (workspace: Workspace, warnings: string[]) => void;
}> = ({ workspace, onRelocated }) => {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<RelocateMode>('move');
  const [target, setTarget] = useState('');
  const [plan, setPlan] = useState<RelocatePlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const desktopBridge = (
    window as unknown as { localCodeDesktop?: { pickFolder?: () => Promise<string | null> } }
  ).localCodeDesktop;

  const reset = () => {
    setOpen(false);
    setPlan(null);
    setError(null);
    setTarget('');
  };

  const browse = async () => {
    const picked = await desktopBridge?.pickFolder?.();
    if (picked) {
      setTarget(picked);
      setPlan(null);
    }
  };

  const preview = async () => {
    if (!target.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { plan } = await api.relocateWorkspace(workspace.id, { path: target.trim(), mode }, true);
      setPlan(plan);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.relocateWorkspace(workspace.id, { path: target.trim(), mode });
      if (res.workspace) onRelocated(res.workspace, res.warnings ?? []);
      reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-block change-folder">
      <div className="panel-block-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <FolderOpen size={13} /> Folder
        </span>
        {!open && (
          <button type="button" className="btn btn-secondary btn-xs" id="btn-change-folder" onClick={() => setOpen(true)}>
            <FolderInput size={13} /> Change folder
          </button>
        )}
      </div>
      <code className="change-folder-path" title={workspace.path}>
        {workspace.path}
      </code>

      {open && (
        <div className="change-folder-form">
          <div className="change-folder-modes" role="radiogroup">
            <label>
              <input
                type="radio"
                name="relocate-mode"
                checked={mode === 'move'}
                onChange={() => {
                  setMode('move');
                  setPlan(null);
                }}
              />
              <span>
                <strong>Move files</strong> to a new folder (empty or not created yet), including <code>.git</code>.
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="relocate-mode"
                checked={mode === 'link'}
                onChange={() => {
                  setMode('link');
                  setPlan(null);
                }}
              />
              <span>
                <strong>Use existing folder</strong>, e.g. one you already moved by hand. Nothing is moved.
              </span>
            </label>
          </div>
          <div className="change-folder-target">
            <input
              type="text"
              className="input-control"
              placeholder={mode === 'move' ? 'New folder path' : 'Existing folder path'}
              value={target}
              onChange={(e) => {
                setTarget(e.target.value);
                setPlan(null);
              }}
            />
            {desktopBridge?.pickFolder && (
              <button type="button" className="btn btn-secondary" onClick={() => void browse()} disabled={busy}>
                Browse...
              </button>
            )}
          </div>
          <p className="field-help">
            Chats, the group's name, its place in the sidebar, rules and GitHub link are kept. Not possible while a chat in
            this group is running or has queued messages.
          </p>

          {error && <div className="toast-banner error">{error}</div>}

          {plan && (
            <div className={`change-folder-plan${plan.remoteDiffers ? ' warn' : ''}`}>
              <strong>This will:</strong>
              <ol>
                {plan.steps.map((step) => (
                  <li key={step} className={step.startsWith('Warning') ? 'warn' : undefined}>
                    {step.startsWith('Warning') && <AlertTriangle size={12} />} {step}
                  </li>
                ))}
              </ol>
            </div>
          )}

          <div className="change-folder-actions">
            <button type="button" className="btn btn-secondary" onClick={reset} disabled={busy}>
              <X size={13} /> Cancel
            </button>
            {plan ? (
              <button type="button" className="btn btn-primary" id="btn-confirm-relocate" onClick={() => void confirm()} disabled={busy}>
                {busy && <Loader2 size={13} className="streaming-pulse" />}
                {mode === 'move' ? 'Move folder' : 'Use this folder'}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={() => void preview()} disabled={busy || !target.trim()}>
                {busy && <Loader2 size={13} className="streaming-pulse" />}
                Review
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
