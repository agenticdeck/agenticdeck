import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ListOrdered,
  MessageSquare,
  Play,
  ShieldAlert,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react';
import type { PhaseReviewRun, ProjectPlanPhaseView } from '../../../core/src/plans/views';
import type { JobChain } from '../types';
import {
  REVIEW_STATUS_META,
  REVIEW_VERDICT_LABELS,
  formatReviewStopReason,
  formatReviewerBadge,
  isReviewActive,
} from '../utils/project-plans';

export interface PlanReviewSectionProps {
  phase: ProjectPlanPhaseView;
  jobChains: JobChain[];
  sessionIds: Set<string>;
  busy: boolean;
  onApproveCommands: (commands: string[]) => void;
  onStartReview: () => void;
  onCancelReview: () => void;
  onOpenChat: (sessionId: string) => void;
  onOpenChain: (chainId: string) => void;
}

const formatDuration = (ms: number): string => {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
};

const fixChainsFor = (review: PhaseReviewRun, jobChains: JobChain[]) => {
  const byId = new Map(jobChains.map((c) => [c.id, c]));
  return review.fixChainIds.map((id) => {
    const live = byId.get(id);
    return {
      id,
      label: live ? `${live.title} (${live.status})` : `Fix chain ${id.slice(0, 8)}`,
      available: Boolean(live),
    };
  });
};

export const PlanReviewSection: React.FC<PlanReviewSectionProps> = ({
  phase,
  jobChains,
  sessionIds,
  busy,
  onApproveCommands,
  onStartReview,
  onCancelReview,
  onOpenChat,
  onOpenChain,
}) => {
  const unapproved = phase.unapprovedCommands ?? [];
  const review = phase.review ?? null;
  const canStartReview =
    !review || review.status === 'stopped' || review.status === 'awaiting_approval' || phase.state === 'to-check';
  const showStartButton = canStartReview && (review || phase.state === 'to-check');

  if (unapproved.length === 0 && !review && !showStartButton) return null;

  const latestRound = review && review.rounds.length > 0 ? review.rounds[review.rounds.length - 1] : null;
  const statusMeta = review ? REVIEW_STATUS_META[review.status] : null;
  const active = review ? isReviewActive(review.status) : false;
  const reviewerBadge = latestRound?.reviewer ? formatReviewerBadge(latestRound.reviewer) : null;
  const fixChains = review ? fixChainsFor(review, jobChains) : [];

  return (
    <section className="plan-review-section" aria-label={`Automatic review (${phase.id})`}>
      {unapproved.length > 0 && (
        <div className="plan-approval-box" role="region" aria-label={`Command approval required (${phase.id})`}>
          <div className="plan-review-head">
            <span className="plan-review-title">
              <Terminal size={13} /> Approval required for {unapproved.length} auto command{unapproved.length === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              className="btn btn-primary dash-btn"
              disabled={busy}
              onClick={() => onApproveCommands(unapproved.map((c) => c.command))}
            >
              Approve commands
            </button>
          </div>
          <p className="plans-hint">
            New or edited <code>auto</code> commands must be approved before the daemon runs them.
          </p>
          <ul className="plan-approval-list">
            {unapproved.map((cmd) => (
              <li key={`${cmd.checkId}-${cmd.commandHash}`} className="plan-approval-item">
                <span className="plan-check-id">{cmd.checkId}</span>
                <span className="plan-badge-pill attention">New / changed</span>
                <code className="plan-approval-cmd">{cmd.command}</code>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(review || showStartButton) && (
        <div className="plan-review-card">
          <div className="plan-review-head">
            <div className="plan-review-meta">
              <span className="plan-review-title">Automatic review</span>
              {review && (
                <>
                  <span className={`plan-state ${statusMeta!.tone}`}>{statusMeta!.label}</span>
                  <span className="plan-round-pill">
                    Round {review.round}/{review.maxRounds}
                  </span>
                </>
              )}
              {reviewerBadge && (
                <span className="plan-reviewer-badge">
                  {reviewerBadge.label}
                </span>
              )}
              {reviewerBadge?.fallback && (
                <span className="plan-fallback-badge" title={reviewerBadge.reason ?? undefined}>
                  <AlertTriangle size={12} /> Fresh chat · same agent
                </span>
              )}
            </div>

            <div className="plan-review-actions">
              {active && (
                <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={onCancelReview}>
                  <Square size={11} /> Cancel review
                </button>
              )}
              {!active && showStartButton && unapproved.length === 0 && (
                <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={onStartReview}>
                  <Play size={11} /> Run review
                </button>
              )}
            </div>
          </div>

          {reviewerBadge?.fallback && reviewerBadge.reason && (
            <div className="plan-fallback-note" role="note">
              <AlertTriangle size={12} /> {reviewerBadge.reason}
            </div>
          )}

          {review?.stopReason && (
            <div className="plan-stop-banner" role="status">
              <ShieldAlert size={13} />
              <span>{formatReviewStopReason(review.stopReason, review.stopMessage)}</span>
            </div>
          )}

          {latestRound && latestRound.autoResults.length > 0 && (
            <div className="plan-review-block">
              <strong className="plan-review-sub">Auto checks</strong>
              <ul className="plan-auto-list">
                {latestRound.autoResults.map((res) => (
                  <li key={`${res.checkId}-${res.commandHash}`} className="plan-auto-item">
                    <div className="plan-auto-head">
                      <span className={`plan-badge-pill ${res.ok ? 'done' : 'fail'}`}>
                        {res.ok ? <CheckCircle2 size={11} /> : <XCircle size={11} />} {res.ok ? 'Pass' : 'Fail'}
                      </span>
                      <span className="plan-check-id">{res.checkId}</span>
                      <span className="plans-hint">
                        exit {res.exitCode ?? '—'} · {formatDuration(res.durationMs)}
                      </span>
                      {res.timedOut && <span className="plan-badge-pill attention">Timed out</span>}
                      {res.deniedByRule && <span className="plan-badge-pill attention">Denied by rule</span>}
                    </div>
                    <code className="plan-approval-cmd">{res.command}</code>
                    {res.output.trim() && (
                      <details className="plan-output-details">
                        <summary>Output</summary>
                        <pre className="plan-output-pre">{res.output}</pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {latestRound?.tester && (
            <div className="plan-review-block">
              <div className="plan-auto-head">
                <strong className="plan-review-sub">Optional tester</strong>
                <span className={`plan-badge-pill ${latestRound.tester.ok ? 'done' : 'fail'}`}>
                  {latestRound.tester.ok ? 'Pass' : 'Fail'}
                </span>
                <span className="plans-hint">{formatDuration(latestRound.tester.durationMs)}</span>
                {latestRound.tester.timedOut && <span className="plan-badge-pill attention">Timed out</span>}
              </div>
              {latestRound.tester.summary && <p className="plan-text">{latestRound.tester.summary}</p>}
              {latestRound.tester.error && <p className="plan-error-text">{latestRound.tester.error}</p>}
              {latestRound.tester.output.trim() && (
                <details className="plan-output-details">
                  <summary>Tester output</summary>
                  <pre className="plan-output-pre">{latestRound.tester.output}</pre>
                </details>
              )}
            </div>
          )}

          {latestRound && latestRound.checks.length > 0 && (
            <div className="plan-review-block">
              <strong className="plan-review-sub">Verdicts</strong>
              <ul className="plan-verdict-list">
                {latestRound.checks.map((v) => (
                  <li key={v.id} className="plan-verdict-item">
                    <span className={`plan-badge-pill ${v.verdict === 'pass' ? 'done' : v.verdict === 'fail' ? 'fail' : 'attention'}`}>
                      {REVIEW_VERDICT_LABELS[v.verdict]}
                    </span>
                    <span className="plan-check-id">{v.id}</span>
                    {v.evidence && <span className="plan-verdict-evidence">{v.evidence}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {latestRound && latestRound.findings.length > 0 && (
            <div className="plan-review-block">
              <strong className="plan-review-sub">
                Findings ({latestRound.findings.length})
              </strong>
              <ul className="plan-findings-list">
                {latestRound.findings.map((f, idx) => (
                  <li key={`${f.file}-${f.line}-${idx}`} className="plan-finding-item">
                    <span className={`plan-badge-pill ${f.severity === 'critical' || f.severity === 'major' ? 'fail' : 'idle'}`}>
                      {f.severity}
                    </span>
                    <code className="plan-finding-loc">
                      {f.file}
                      {f.line ? `:${f.line}` : ''}
                    </code>
                    <span className="plan-finding-summary">{f.summary}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {latestRound?.parseError && (
            <div className="plan-stop-banner" role="alert">
              <AlertTriangle size={13} />
              <span>Could not parse review output: {latestRound.parseError}</span>
            </div>
          )}

          {(latestRound?.reviewSessionId || fixChains.length > 0) && (
            <div className="plan-links">
              {latestRound?.reviewSessionId && (
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={!sessionIds.has(latestRound.reviewSessionId)}
                  onClick={() => onOpenChat(latestRound.reviewSessionId!)}
                >
                  <MessageSquare size={12} /> Reviewer chat
                </button>
              )}
              {fixChains.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={!c.available}
                  onClick={() => onOpenChain(c.id)}
                >
                  <ListOrdered size={12} /> {c.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
