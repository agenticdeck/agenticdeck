import React, { useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { api } from '../api';

export interface GodotCheckDialogProps {
  sessionId: string;
  modelId?: string;
  onClose: () => void;
}

/** "Check game visually": optional scene and success criteria, then the daemon records the game. */
export const GodotCheckDialog: React.FC<GodotCheckDialogProps> = ({ sessionId, modelId, onClose }) => {
  const [scene, setScene] = useState('');
  const [criteria, setCriteria] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);

  const run = async (event: React.FormEvent) => {
    event.preventDefault();
    cancelled.current = false;
    setBusy(true);
    setError(null);
    try {
      await api.runGodotCheck(sessionId, { scene, criteria, modelId });
      onClose();
    } catch (err) {
      if (cancelled.current) onClose();
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    if (!busy) return onClose();
    cancelled.current = true;
    void api.cancelGodotCheck(sessionId).catch(() => undefined);
  };

  // While the game is recording, only Cancel closes (it also stops Godot)
  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void run(e)}>
        <div className="modal-header">
          <h3>Check game visually</h3>
          <button type="button" className="btn-icon" title="Close" aria-label="Close" onClick={cancel}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-content scroll">
          {error && (
            <div className="toast-banner error" role="alert" style={{ whiteSpace: 'pre-wrap' }}>
              {error}
            </div>
          )}
          <p className="field-help">
            Runs the game for about a second (a Godot window may flash), then asks the agent to look at a few frames
            and the log. No input is sent and no code is changed.
          </p>
          <div className="field-group">
            <label htmlFor="godot-check-scene">Scene (optional)</label>
            <input
              id="godot-check-scene"
              className="input-control"
              placeholder="Main scene, or e.g. res://levels/one.tscn"
              value={scene}
              disabled={busy}
              onChange={(e) => setScene(e.target.value)}
            />
          </div>
          <div className="field-group">
            <label htmlFor="godot-check-criteria">Success criteria (optional)</label>
            <textarea
              id="godot-check-criteria"
              className="textarea-control"
              rows={3}
              placeholder="e.g. The title is readable and the ship casts a shadow"
              value={criteria}
              disabled={busy}
              onChange={(e) => setCriteria(e.target.value)}
            />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={cancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? (
              <>
                <Loader2 size={14} className="streaming-pulse" /> Running Godot…
              </>
            ) : (
              'Run check'
            )}
          </button>
        </div>
      </form>
    </div>
  );
};
