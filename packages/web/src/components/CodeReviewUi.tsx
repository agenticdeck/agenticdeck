import React, { useCallback, useEffect, useState } from 'react';
import { FileSearch, RefreshCw, Send, Square, Wrench, X } from 'lucide-react';
import { api } from '../api';
import type {
  ApprovalMode,
  AutoReviewSettings,
  ModelInfo,
  ReviewAgent,
  ReviewLoop,
  ReviewResult,
  ReviewTarget,
  SessionBackend,
} from '../types';
import { getApprovalModeOptions } from '../utils/approval-mode';
import type { CodexTransport } from '../utils/codex-transport';
import { findingDiff, reviewLoopText } from '../utils/review';
import { CliModelPicker } from './CliModelPicker';

export interface ReviewRequest {
  workspaceId: string;
  target: ReviewTarget;
  /** What is reviewed, for the dialog's title line. */
  label: string;
  sourceSessionId?: string | null;
}

const AGENTS: Array<[SessionBackend, string]> = [
  ['claude-code', 'Claude Code'],
  ['antigravity', 'Antigravity'],
  ['codex', 'Codex'],
  ['lmstudio', 'Local model'],
];

/** Agent and model for a review, plus the workspace's auto-review switches. */
export const ReviewStartModal: React.FC<{
  request: ReviewRequest;
  codexTransport: CodexTransport;
  onStarted: (sessionId: string) => void;
  onClose: () => void;
}> = ({ request, codexTransport, onStarted, onClose }) => {
  const [agent, setAgent] = useState<ReviewAgent>({ backend: 'claude-code', model: null });
  const [auto, setAuto] = useState<AutoReviewSettings | null>(null);
  const [localModels, setLocalModels] = useState<ModelInfo[]>([]);
  const [requirements, setRequirements] = useState('');
  const [fixLoop, setFixLoop] = useState(false);
  const [fixApprovalMode, setFixApprovalMode] = useState<ApprovalMode>('auto-edit');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api
      .getAutoReview(request.workspaceId)
      .then(({ settings }) => {
        setAuto(settings);
        setAgent({ backend: settings.backend, model: settings.model ?? null });
      })
      .catch(() => {});
  }, [request.workspaceId]);

  useEffect(() => {
    if (agent.backend !== 'lmstudio') return;
    void api
      .listModels()
      .then((res) => setLocalModels(res.models))
      .catch(() => setLocalModels([]));
  }, [agent.backend]);

  const saveAuto = async (patch: Partial<AutoReviewSettings>) => {
    try {
      const { settings } = await api.setAutoReview(request.workspaceId, { ...agent, ...patch });
      setAuto(settings);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const pick = (next: ReviewAgent) => {
    setAgent(next);
    // Auto-review uses the agent picked here
    if (auto?.onPr || auto?.onChain) void api.setAutoReview(request.workspaceId, next).catch(() => {});
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const { session } = await api.startReview(request.workspaceId, {
        ...agent,
        target: request.target,
        sourceSessionId: request.sourceSessionId,
        requirements: request.target.kind === 'turn' ? null : requirements,
        fixLoop,
        fixApprovalMode,
      });
      onStarted(session.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const fixesInSource = request.target.kind === 'turn' || Boolean(request.sourceSessionId);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileSearch size={16} />
            <h3>Code review</h3>
          </div>
          <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>
        <div className="modal-content">
          <p className="field-help">
            Reviews {request.label} in a new chat. The turn is read-only: nothing is changed or committed.
            {request.target.kind === 'turn' && ' The changes are also checked against your message of that turn.'}
          </p>
          {error && <div className="toast-banner error">{error}</div>}
          <div className="review-agent-row">
            <select
              className="select-control"
              aria-label="Review agent"
              value={agent.backend}
              onChange={(e) => pick({ backend: e.target.value as SessionBackend, model: null })}
            >
              {AGENTS.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
            {agent.backend === 'lmstudio' ? (
              <select
                className="select-control model-select"
                aria-label="Review model"
                value={agent.model ?? ''}
                onChange={(e) => pick({ ...agent, model: e.target.value || null })}
              >
                <option value="">Default model</option>
                {localModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            ) : (
              <CliModelPicker
                key={agent.backend}
                provider={agent.backend}
                value={agent.model ?? null}
                onChange={(model) => pick({ ...agent, model })}
              />
            )}
          </div>
          {request.target.kind !== 'turn' && (
            <label className="review-requirements">
              <span className="field-help">What was asked for (optional): the review also looks for missing or wrong parts.</span>
              <textarea
                className="textarea-control"
                rows={4}
                value={requirements}
                placeholder="Paste the original request or the issue's text"
                onChange={(e) => setRequirements(e.target.value)}
              />
            </label>
          )}
          <div className="review-auto">
            <label>
              <input type="checkbox" checked={fixLoop} onChange={(e) => setFixLoop(e.target.checked)} />
              Fix and re-review (uses more quota)
            </label>
            {fixLoop && (
              <>
                <span className="field-help">
                  Critical and major findings are fixed, then a new read-only chat reviews again: at most 3 reviews and 2
                  fixes. {fixesInSource ? 'The fixes run in the reviewed chat.' : 'The fixes run in a new chat with the agent above.'}
                </span>
                {!fixesInSource && (
                  <select
                    className="select-control"
                    aria-label="Approval mode for the fixes"
                    value={fixApprovalMode}
                    onChange={(e) => setFixApprovalMode(e.target.value as ApprovalMode)}
                  >
                    {getApprovalModeOptions(agent.backend, codexTransport).map((o) => (
                      <option key={o.mode} value={o.mode}>
                        {o.label}: {o.description}
                      </option>
                    ))}
                  </select>
                )}
              </>
            )}
          </div>
          {auto && (
            <div className="review-auto">
              <span className="field-help">Auto-review in this workspace, with the agent above:</span>
              <label>
                <input type="checkbox" checked={auto.onPr} onChange={(e) => void saveAuto({ onPr: e.target.checked })} />
                when AgenticDeck creates a pull request
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={auto.onChain}
                  onChange={(e) => void saveAuto({ onChain: e.target.checked })}
                />
                when a job chain finishes
              </label>
            </div>
          )}
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void start()}>
            {busy ? 'Starting…' : 'Start review'}
          </button>
        </div>
      </div>
    </div>
  );
};

/** Round, Stop and result of the "Fix and re-review" loop this chat belongs to. Nothing in other chats. */
export const ReviewLoopPanel: React.FC<{
  sessionId: string;
  running: boolean;
  /** Changes when a loop moved on. */
  refreshKey: number;
  onOpenChat: (sessionId: string) => void;
}> = ({ sessionId, running, refreshKey, onOpenChat }) => {
  const [loop, setLoop] = useState<ReviewLoop | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void api
      .getReviewLoop(sessionId)
      .then((res) => current && setLoop(res.loop))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [sessionId, running, refreshKey]);

  if (!loop) return null;
  const active = loop.status !== 'done';
  const lastReview = loop.reviewSessionIds[loop.reviewSessionIds.length - 1];
  const next = active ? (loop.status === 'fixing' ? loop.fixSessionId : lastReview) : loop.findingsSessionId;
  // The chat the findings are from lists them itself, right below
  const unresolved = active || loop.findingsSessionId === sessionId ? [] : loop.unresolved;

  const stop = async () => {
    setError(null);
    try {
      setLoop((await api.stopReviewLoop(loop.id)).loop);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="review-panel" role="status">
      <div className="review-panel-head">
        <span className="review-loop-title">
          <RefreshCw size={13} />
          {reviewLoopText(loop)}
        </span>
        <div className="checkpoint-strip-actions">
          {next && next !== sessionId && (
            <button type="button" className="btn btn-secondary" onClick={() => onOpenChat(next)}>
              {active ? 'Open current chat' : 'Open last review'}
            </button>
          )}
          {active && (
            <button type="button" className="btn btn-secondary" title="Stop the loop and its running turn" onClick={() => void stop()}>
              <Square size={12} />
              Stop
            </button>
          )}
        </div>
      </div>
      {error && <div className="toast-banner error">{error}</div>}
      {!active && loop.message && <p className="field-help">{loop.message}</p>}
      {unresolved.length > 0 && (
        <>
          <p className="field-help">Unresolved findings:</p>
          <ul className="review-findings">
            {unresolved.map((f, i) => (
              <li key={i}>
                <span className={`review-severity ${f.severity}`}>{f.severity}</span>{' '}
                <code>
                  {f.file}
                  {f.line ? `:${f.line}` : ''}
                </code>{' '}
                {f.summary}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
};

/** The findings of a review chat: jump to the diff, post to the PR, fix. Nothing in other chats. */
export const ReviewFindingsPanel: React.FC<{
  sessionId: string;
  /** The chat's turn state: findings are read again when it ends. */
  running: boolean;
  onFixStarted: (sessionId: string) => void;
}> = ({ sessionId, running, onFixStarted }) => {
  const [review, setReview] = useState<ReviewResult | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const load = useCallback(async () => {
    try {
      setReview(await api.getReview(sessionId));
    } catch {
      // Not a review chat
      setReview(null);
    }
  }, [sessionId]);

  useEffect(() => {
    setOpen(null);
    setNotice(null);
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load, running]);

  if (!review || review.sessionId !== sessionId) return null;

  const act = async (run: () => Promise<string | null>) => {
    setBusy(true);
    setNotice(null);
    try {
      const text = await run();
      if (text) setNotice({ error: false, text });
      await load();
    } catch (err) {
      setNotice({ error: true, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const finding = open === null ? null : review.findings[open];
  const count = review.findings.length;

  return (
    <div className="review-panel">
      <div className="review-panel-head">
        <button type="button" className="review-panel-title" onClick={() => setCollapsed((c) => !c)}>
          <FileSearch size={13} />
          {running ? 'Reviewing…' : `Review findings (${count})`}
        </button>
        {!running && count > 0 && (
          <div className="checkpoint-strip-actions">
            {review.target.kind !== 'turn' && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                title="Send the findings to the pull request as review comments (gh)"
                onClick={() =>
                  void act(async () => {
                    const res = await api.postReview(sessionId);
                    return `Posted to PR #${res.number} (${res.comments} inline comments).`;
                  })
                }
              >
                <Send size={12} />
                {review.postedAt ? 'Post again' : 'Post to PR'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              title="Start a normal turn with these findings"
              onClick={() =>
                void act(async () => {
                  onFixStarted((await api.fixReview(sessionId)).sessionId);
                  return null;
                })
              }
            >
              <Wrench size={12} />
              Fix these
            </button>
          </div>
        )}
      </div>
      {notice && <div className={`toast-banner${notice.error ? ' error' : ''}`}>{notice.text}</div>}
      {!running && !collapsed && (
        <>
          {review.error && <div className="toast-banner error">{review.error}</div>}
          {!review.error && count === 0 && <p className="field-help">Nothing to report.</p>}
          <ul className="review-findings">
            {review.findings.map((f, i) => (
              <li key={i}>
                <button type="button" title="Show in the diff" onClick={() => setOpen(i)}>
                  <span className={`review-severity ${f.severity}`}>{f.severity}</span>
                  <code>
                    {f.file}
                    {f.line ? `:${f.line}` : ''}
                  </code>
                  <span>{f.summary}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {finding && <FindingDiffModal diff={review.diff} finding={finding} onClose={() => setOpen(null)} />}
    </div>
  );
};

const FindingDiffModal: React.FC<{
  diff: string;
  finding: ReviewResult['findings'][number];
  onClose: () => void;
}> = ({ diff, finding, onClose }) => {
  const lines = findingDiff(diff, finding.file, finding.line);
  const target = useCallback((el: HTMLDivElement | null) => el?.scrollIntoView({ block: 'center' }), []);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide change-review" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>
            {finding.file}
            {finding.line ? `:${finding.line}` : ''}
          </h3>
          <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>
        <div className="modal-content">
          <p className="field-help">{finding.summary}</p>
          {lines.length === 0 ? (
            <p className="field-help">This file is not in the reviewed diff.</p>
          ) : (
            <div className="diff-viewer">
              {lines.map((l, i) => (
                <div key={i} ref={l.target ? target : undefined} className={`diff-line ${l.kind}${l.target ? ' target' : ''}`}>
                  {l.text || ' '}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
