import React from 'react';
import { AlertTriangle, Check, GitPullRequest, X } from 'lucide-react';
import type { ProjectPlanUpdateProposal } from '../../../core/src/plans/views';
import { PROPOSAL_STATUS_META } from '../utils/project-plans';
import { DiffViewer } from './DiffViewer';

export interface PlanUpdateProposalCardProps {
  proposal: ProjectPlanUpdateProposal;
  busy: boolean;
  onAccept: (proposalId: string) => void;
  onReject: (proposalId: string) => void;
}

/** Shows a proposed between-phases edit to unstarted phases (or an invalid rejected attempt). */
export const PlanUpdateProposalCard: React.FC<PlanUpdateProposalCardProps> = ({
  proposal,
  busy,
  onAccept,
  onReject,
}) => {
  const statusMeta = PROPOSAL_STATUS_META[proposal.status];
  const isInvalid = proposal.status === 'invalid';
  const isPending = proposal.status === 'pending';

  return (
    <section
      className={`plan-proposal-card${isInvalid ? ' invalid' : ''}`}
      aria-label={`Plan update proposal after ${proposal.afterPhaseId}`}
    >
      <div className="plan-review-head">
        <span className="plan-review-title">
          {isInvalid ? <AlertTriangle size={14} /> : <GitPullRequest size={14} />}
          Plan update after {proposal.afterPhaseId}
        </span>
        <span className={`plan-state ${statusMeta.tone}`}>{statusMeta.label}</span>
      </div>

      {proposal.summary && <p className="plan-text">{proposal.summary}</p>}

      <p className="plans-hint">
        Finished phases are locked and cannot be modified by proposals.
        {proposal.changedPhaseIds.length > 0 && (
          <>
            {' '}
            Affected unstarted phases:{' '}
            <strong>{proposal.changedPhaseIds.join(', ')}</strong>.
          </>
        )}
      </p>

      {isInvalid && proposal.error && (
        <div className="plan-stop-banner" role="alert">
          <AlertTriangle size={14} />
          <span>{proposal.error}</span>
        </div>
      )}

      {proposal.diff && (
        <div className="plan-proposal-diff">
          <DiffViewer diff={proposal.diff} />
        </div>
      )}

      <div className="plan-actions">
        {isPending && (
          <button
            type="button"
            className="btn btn-primary dash-btn"
            disabled={busy}
            onClick={() => onAccept(proposal.id)}
          >
            <Check size={12} /> Accept &amp; apply
          </button>
        )}
        <button
          type="button"
          className="btn-secondary dash-btn"
          disabled={busy}
          onClick={() => onReject(proposal.id)}
        >
          <X size={12} /> {isInvalid ? 'Dismiss' : 'Reject'}
        </button>
      </div>
    </section>
  );
};
