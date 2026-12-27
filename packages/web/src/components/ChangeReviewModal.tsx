import React, { useEffect, useMemo, useState } from 'react';
import { Check, FileDiff, Loader2, RefreshCw, Undo2, X } from 'lucide-react';
import { api } from '../api';
import type { ChangeReviewResult, CheckpointInfo, ReviewFile, ReviewHunk } from '../types';

interface ChangeReviewModalProps {
  sessionId: string;
  checkpoint: CheckpointInfo;
  /** Turn still running: rejecting is disabled. */
  running: boolean;
  onChanged: (message: string | null) => void;
  onClose: () => void;
}

const acceptedKey = (checkpointId: string) => `lc-review-accepted:${checkpointId}`;

function loadAccepted(checkpointId: string): Set<string> {
  try {
    const raw = localStorage.getItem(acceptedKey(checkpointId));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

/** Per-hunk Accept / Reject for the changes made since a turn's checkpoint. */
export const ChangeReviewModal: React.FC<ChangeReviewModalProps> = ({
  sessionId,
  checkpoint,
  running,
  onChanged,
  onClose,
}) => {
  const [review, setReview] = useState<ChangeReviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [accepted, setAccepted] = useState<Set<string>>(() => loadAccepted(checkpoint.id));
  const [showAccepted, setShowAccepted] = useState(false);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      setReview(await api.getChangeReview(sessionId, checkpoint.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, checkpoint.id]);

  const accept = (ids: string[]) => {
    setAccepted((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      try {
        localStorage.setItem(acceptedKey(checkpoint.id), JSON.stringify([...next]));
      } catch {
        // Storage full or disabled: keep it for this session only
      }
      return next;
    });
  };

  const reject = async (file: ReviewFile, hunk?: ReviewHunk) => {
    const key = hunk ? hunk.id : `file:${file.path}`;
    setBusy(key);
    setError('');
    setNotice('');
    try {
      const res = await api.rejectReviewChange(sessionId, checkpoint.id, { path: file.path, hunkId: hunk?.id });
      setReview(res);
      const msg = res.gitSync ? res.gitSync.message : null;
      if (msg) setNotice(msg);
      onChanged(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const visibleFiles = useMemo(() => {
    if (!review) return [];
    return review.files
      .map((f) => ({ file: f, hunks: showAccepted ? f.hunks : f.hunks.filter((h) => !accepted.has(h.id)) }))
      .filter(({ file, hunks }) => showAccepted || hunks.length > 0 || (file.hunks.length === 0 && !accepted.has(`file:${file.path}`)));
  }, [review, accepted, showAccepted]);

  const acceptedCount = review
    ? review.files.reduce(
        (n, f) => n + (f.hunks.length ? f.hunks.filter((h) => accepted.has(h.id)).length : accepted.has(`file:${f.path}`) ? 1 : 0),
        0
      )
    : 0;

  const wholeFileOnly = (f: ReviewFile) => f.binary || f.status !== 'modified';

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide change-review" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileDiff size={16} />
            <h3>Review changes</h3>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn-icon" title="Refresh" aria-label="Refresh" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={14} />
            </button>
            <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="modal-content">
          <p className="field-help">
            Changes since this turn started ({checkpoint.summary}), including any later edits. Accept keeps a change
            and hides it; Reject puts that part back as it was at the checkpoint.
          </p>
          {running && <div className="toast-banner">A turn is running. Wait for it to finish to reject changes.</div>}
          {error && <div className="toast-banner error">{error}</div>}
          {notice && <div className="toast-banner">{notice}</div>}
          {review?.truncated && <div className="toast-banner">Only the first 300 files are listed.</div>}

          <div className="change-review-toolbar">
            <span className="badge">{review?.files.length ?? 0} files changed</span>
            {acceptedCount > 0 && (
              <label className="field-help" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                <input type="checkbox" checked={showAccepted} onChange={(e) => setShowAccepted(e.target.checked)} />
                Show {acceptedCount} accepted
              </label>
            )}
          </div>

          {loading && !review && (
            <div className="field-help">
              <Loader2 size={13} className="spin" /> Loading changes…
            </div>
          )}
          {review && visibleFiles.length === 0 && (
            <div className="field-help">{review.files.length ? 'Everything here is accepted.' : 'No changes since this checkpoint.'}</div>
          )}

          {visibleFiles.map(({ file, hunks }) => {
            const fileKey = `file:${file.path}`;
            const pendingIds = file.hunks.length ? file.hunks.map((h) => h.id) : [fileKey];
            return (
              <div key={file.path} className="change-review-file">
                <div className="change-review-file-header">
                  <code title={file.path}>{file.path}</code>
                  <span className={`badge review-${file.status}`}>{file.status}</span>
                  <span className="field-help">
                    +{file.additions} −{file.deletions}
                  </span>
                  <span style={{ flex: 1 }} />
                  <button type="button" className="btn btn-secondary btn-xs" onClick={() => accept(pendingIds)}>
                    <Check size={12} /> Accept file
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={running || busy !== null}
                    onClick={() => void reject(file)}
                  >
                    {busy === fileKey ? <Loader2 size={12} className="spin" /> : <Undo2 size={12} />} Reject file
                  </button>
                </div>
                {file.binary && <div className="field-help">Binary file: it can only be accepted or rejected as a whole.</div>}
                {hunks.map((hunk) => (
                  <div key={hunk.id} className={`change-review-hunk${accepted.has(hunk.id) ? ' accepted' : ''}`}>
                    <div className="change-review-hunk-header">
                      <code>{hunk.header}</code>
                      <span style={{ flex: 1 }} />
                      {!wholeFileOnly(file) && (
                        <>
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => accept([hunk.id])}>
                            <Check size={12} /> Accept
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={running || busy !== null}
                            onClick={() => void reject(file, hunk)}
                          >
                            {busy === hunk.id ? <Loader2 size={12} className="spin" /> : <Undo2 size={12} />} Reject
                          </button>
                        </>
                      )}
                    </div>
                    <div className="diff-viewer">
                      {hunk.lines.map((line, i) => (
                        <div
                          key={i}
                          className={`diff-line${line[0] === '+' ? ' add' : line[0] === '-' ? ' del' : line[0] === '\\' ? ' meta' : ''}`}
                        >
                          {line || ' '}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
