import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { PhaseReport } from '../../../core/src/plans/views';
import { projectPlanApi } from '../utils/project-plan-api';
import {
  formatQuotaSummary,
  formatReportDuration,
  reportCheckCounts,
} from '../utils/project-plans';

export interface PlanPhaseReportModalProps {
  workspaceId: string;
  slug: string;
  phaseId: string;
  phaseTitle: string;
  onClose: () => void;
}

const CHECK_STATUS_LABELS: Record<PhaseReport['checks'][number]['status'], string> = {
  pass: 'Pass',
  fail: 'Fail',
  unverified: 'Unverified',
  waiting: 'Waiting',
  later: 'Later',
};

const CHECK_STATUS_TONE: Record<PhaseReport['checks'][number]['status'], string> = {
  pass: 'done',
  fail: 'fail',
  unverified: 'attention',
  waiting: 'attention',
  later: 'idle',
};

export const PlanPhaseReportModal: React.FC<PlanPhaseReportModalProps> = ({
  workspaceId,
  slug,
  phaseId,
  phaseTitle,
  onClose,
}) => {
  const [report, setReport] = useState<PhaseReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReport(null);
    setError(null);
    projectPlanApi
      .getPhaseReport(workspaceId, slug, phaseId)
      .then((res) => {
        if (!cancelled) setReport(res.report);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, slug, phaseId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const counts = report ? reportCheckCounts(report.checks) : null;
  const quota = report ? formatQuotaSummary(report.quotaWindows) : null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card plan-report-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Phase report: ${phaseId}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h3>
              Phase report · {phaseId}: {phaseTitle}
            </h3>
            {report && (
              <div className="plans-hint">
                {report.baseSha ? report.baseSha.slice(0, 7) : 'unknown base'} →{' '}
                {report.headSha ? report.headSha.slice(0, 7) : 'unknown head'}
              </div>
            )}
          </div>
          <button type="button" className="icon-btn" aria-label="Close phase report" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body plan-report-body">
          {error && (
            <div className="toast-banner error" role="alert">
              {error}
            </div>
          )}
          {!report && !error && <div className="activity-empty">Loading phase report…</div>}

          {report && counts && quota && (
            <>
              <div className="plan-report-summary-grid">
                <div className="plan-report-stat">
                  <span className="plans-hint">Commits</span>
                  <strong>{report.commits.length}</strong>
                </div>
                <div className="plan-report-stat">
                  <span className="plans-hint">Files changed</span>
                  <strong>{report.files.length}</strong>
                </div>
                <div className="plan-report-stat">
                  <span className="plans-hint">Checks</span>
                  <strong>
                    {counts.pass} pass · {counts.fail} fail · {counts.unverified} unverified
                  </strong>
                </div>
                <div className="plan-report-stat">
                  <span className="plans-hint">Time</span>
                  <strong>
                    {formatReportDuration(report.time.activeMs)} active / {formatReportDuration(report.time.wallMs)} wall
                  </strong>
                </div>
              </div>

              <section className="plan-report-section">
                <h4>What changed</h4>
                {report.diffStat && <pre className="plan-output-pre">{report.diffStat}</pre>}
                {report.commits.length === 0 ? (
                  <p className="plans-hint">No commits recorded for this phase.</p>
                ) : (
                  <ul className="plan-verdict-list">
                    {report.commits.map((commit) => (
                      <li key={commit.sha} className="plan-verdict-item">
                        <code className="plan-check-id">{commit.shortSha}</code>
                        <span className="plan-verdict-evidence">{commit.subject}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {report.files.length > 0 && (
                  <details className="plan-output-details">
                    <summary>File stats ({report.files.length})</summary>
                    <ul className="plan-verdict-list">
                      {report.files.map((file) => (
                        <li key={`${file.status}-${file.path}`} className="plan-verdict-item">
                          <span className="plan-badge-pill idle">{file.status}</span>
                          <code className="plan-finding-loc">{file.path}</code>
                          <span className="plans-hint">
                            +{file.additions ?? '?'} / -{file.deletions ?? '?'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>

              <section className="plan-report-section">
                <h4>Checks &amp; evidence ({report.checks.length})</h4>
                {report.checks.length === 0 ? (
                  <p className="plans-hint">No checks in this phase.</p>
                ) : (
                  <ul className="plan-verdict-list">
                    {report.checks.map((check) => (
                      <li key={check.id} className="plan-verdict-item">
                        <span className="plan-check-id">{check.id}</span>
                        <span className={`plan-badge-pill ${CHECK_STATUS_TONE[check.status]}`}>
                          {CHECK_STATUS_LABELS[check.status]}
                        </span>
                        <span className="plan-verdict-evidence">
                          {check.text}
                          {check.evidence && (
                            <div className="plans-hint">{check.evidence}</div>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {report.unverifiedChecks.length > 0 && (
                <section className="plan-report-section">
                  <h4>Unverified items ({report.unverifiedChecks.length})</h4>
                  <ul className="plan-verdict-list">
                    {report.unverifiedChecks.map((check) => (
                      <li key={check.id} className="plan-verdict-item">
                        <span className="plan-check-id">{check.id}</span>
                        <span className="plan-verdict-evidence">
                          {check.text}
                          {check.evidence && <div className="plans-hint">{check.evidence}</div>}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {report.openFindings.length > 0 && (
                <section className="plan-report-section">
                  <h4>Open findings ({report.openFindings.length})</h4>
                  <ul className="plan-findings-list">
                    {report.openFindings.map((finding, idx) => (
                      <li key={`${finding.file}-${finding.line ?? idx}-${idx}`} className="plan-finding-item">
                        <span
                          className={`plan-badge-pill ${
                            finding.severity === 'critical' || finding.severity === 'major' ? 'fail' : 'attention'
                          }`}
                        >
                          {finding.severity}
                        </span>
                        <code className="plan-finding-loc">
                          {finding.file}
                          {finding.line != null ? `:${finding.line}` : ''}
                        </code>
                        <span className="plan-finding-summary">{finding.summary}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="plan-report-section">
                <h4>Quota &amp; usage</h4>
                <p className="plans-hint">{quota.label}</p>
                {quota.windows.length > 0 && (
                  <ul className="plan-verdict-list">
                    {quota.windows.map((w) => (
                      <li key={`${w.group}-${w.label}`} className="plan-verdict-item">
                        <span className="plan-check-id">{w.label}</span>
                        <span className={`plan-badge-pill ${w.partial ? 'attention' : 'done'}`}>
                          {w.partial ? 'Partial' : 'Captured'}
                        </span>
                        <span className="plan-verdict-evidence">{w.text}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="plans-hint">
                  Tokens: {report.usage.inputTokens.toLocaleString()} in ·{' '}
                  {report.usage.outputTokens.toLocaleString()} out ·{' '}
                  {report.usage.cachedInputTokens.toLocaleString()} cached
                  {report.usage.costUsd != null && ` · $${report.usage.costUsd.toFixed(4)}`}
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
