import React, { useCallback, useEffect, useState } from 'react';
import { BookMarked, Loader2, Trash2 } from 'lucide-react';
import { api } from '../api';
import { confirmDialog } from '../utils/app-dialog';
import type { ProjectMemoryStatus } from '../types';

const DEFAULT_MAX_CHARS = 8000;
const DEFAULT_MAX_LINES = 200;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface ProjectMemoryPanelProps {
  workspaceId: string;
  sessionId?: string;
  initialAutoCapture?: boolean;
}

/**
 * Editor for `.localcode/memory.md` in Chat settings.
 * Shows live char/line counts against the cap, Save / Clear buttons,
 * and the pre-compaction auto-capture toggle.
 */
export const ProjectMemoryPanel: React.FC<ProjectMemoryPanelProps> = ({
  workspaceId,
  sessionId,
  initialAutoCapture = false,
}) => {
  const [status, setStatus] = useState<ProjectMemoryStatus | null>(null);
  const [draft, setDraft] = useState('');
  const [autoCapture, setAutoCapture] = useState(initialAutoCapture);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .getProjectMemory(workspaceId, sessionId)
      .then((res) => {
        setStatus(res);
        setDraft(res.content);
      })
      .catch((err) => setError(errorText(err)));
  }, [workspaceId, sessionId]);

  useEffect(() => {
    setStatus(null);
    setDraft('');
    setSavedNotice(null);
    load();
  }, [load]);

  useEffect(() => {
    setAutoCapture(initialAutoCapture);
  }, [initialAutoCapture]);

  const maxChars = status?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxLines = status?.maxLines ?? DEFAULT_MAX_LINES;
  const chars = draft.length;
  const lines = draft.length === 0 ? 0 : draft.split(/\r?\n/).length;
  const overCap = chars > maxChars || lines > maxLines;
  const dirty = status !== null && draft !== status.content;

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const updated = await api.saveProjectMemory(workspaceId, draft, sessionId);
      setStatus(updated);
      setDraft(updated.content);
      setSavedNotice(updated.truncated ? 'Saved (trimmed to cap).' : 'Saved.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    const ok = await confirmDialog('Clear project memory? This deletes .localcode/memory.md for this workspace.', {
      confirmLabel: 'Clear',
      danger: true,
    });
    if (!ok) return;
    setClearing(true);
    setError(null);
    setSavedNotice(null);
    try {
      await api.clearProjectMemory(workspaceId, sessionId);
      setStatus((prev) => ({
        content: '',
        chars: 0,
        lines: 0,
        truncated: false,
        exists: false,
        maxChars: prev?.maxChars ?? DEFAULT_MAX_CHARS,
        maxLines: prev?.maxLines ?? DEFAULT_MAX_LINES,
      }));
      setDraft('');
      setSavedNotice('Cleared.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setClearing(false);
    }
  };

  const handleToggleAutoCapture = async (next: boolean) => {
    setAutoCapture(next);
    setToggling(true);
    setError(null);
    try {
      await api.updateSettings({ memoryAutoCapture: next });
    } catch (err) {
      setAutoCapture(!next);
      setError(errorText(err));
    } finally {
      setToggling(false);
    }
  };

  return (
    <div className="panel-block">
      <div className="panel-block-title">
        <span className="row-inline">
          <BookMarked size={13} /> Project memory (<code>.localcode/memory.md</code>)
        </span>
        {status && (
          <span className={`badge ${overCap ? 'amber' : ''}`}>
            {chars.toLocaleString('en-US')} / {maxChars.toLocaleString('en-US')} chars · {lines} / {maxLines} lines
          </span>
        )}
      </div>

      {error && <div className="toast-banner error">{error}</div>}

      {status === null ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
          <Loader2 size={14} className="streaming-pulse" /> Loading…
        </div>
      ) : (
        <>
          <textarea
            id="project-memory-editor"
            className="textarea-control prompt-textarea"
            rows={8}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setSavedNotice(null);
            }}
            placeholder="Durable project notes, conventions, commands, and gotchas…"
          />

          {(overCap || status.truncated) && (
            <p className="field-help" style={{ color: 'var(--amber)' }}>
              {overCap
                ? `Content exceeds the ${maxChars.toLocaleString('en-US')}-char / ${maxLines}-line cap and will be trimmed when saved.`
                : 'Stored memory was truncated to fit the cap.'}
            </p>
          )}

          <div className="row-gap-8" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              id="btn-save-project-memory"
              className="btn btn-secondary"
              disabled={saving || clearing || !dirty}
              onClick={() => void handleSave()}
            >
              {saving ? 'Saving…' : 'Save memory'}
            </button>
            <button
              type="button"
              id="btn-clear-project-memory"
              className="btn btn-secondary"
              disabled={saving || clearing || (!status.exists && draft.length === 0)}
              onClick={() => void handleClear()}
            >
              <Trash2 size={13} /> {clearing ? 'Clearing…' : 'Clear'}
            </button>
            {savedNotice && <span className="field-help" style={{ margin: 0 }}>{savedNotice}</span>}
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, marginTop: 4 }}>
            <input
              id="memory-auto-capture"
              type="checkbox"
              checked={autoCapture}
              disabled={toggling}
              onChange={(e) => void handleToggleAutoCapture(e.target.checked)}
            />
            Auto-capture durable notes before local-model compaction
          </label>
          <p className="field-help">
            Shared by chats in this folder and capped at {maxChars.toLocaleString('en-US')} characters / {maxLines} lines.
          </p>
        </>
      )}
    </div>
  );
};
