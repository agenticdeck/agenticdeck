import React from 'react';
import { FileBarChart2, ListOrdered, MessageSquare, Undo2 } from 'lucide-react';
import type { PlanChatRef, PlanPhaseAction, ProjectPlanPhaseView } from '../../../core/src/plans/views';
import type { JobChain } from '../types';
import type { NeedsYouAction } from '../utils/project-plan-api';
import {
  ACTION_LABELS,
  canShowPhaseReport,
  checkKindLabel,
  CONTINUE_MODE_LABELS,
  currentChain,
  liveChains,
  phaseActions,
  PHASE_STATES,
  statusDetail,
  type PhaseStart,
} from '../utils/project-plans';
import { PlanNeedsYouList } from './PlanNeedsYouList';
import { PlanReviewSection } from './PlanReviewSection';

/** Text with `backticks` shown as code. */
const withCode = (text: string) => text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));

export const PlanChatLinks: React.FC<{
  label: string;
  chats: PlanChatRef[];
  sessionIds: Set<string>;
  onOpenChat: (sessionId: string) => void;
}> = ({ label, chats, sessionIds, onOpenChat }) => {
  if (chats.length === 0) return null;
  return (
    <div className="plan-links">
      <span className="plans-hint">{label}</span>
      {chats.map((chat) => (
        <button
          key={chat.sessionId}
          type="button"
          className="btn-secondary dash-btn"
          disabled={!sessionIds.has(chat.sessionId)}
          onClick={() => onOpenChat(chat.sessionId)}
        >
          <MessageSquare size={12} /> {chat.title}
          {chat.running ? ' (running)' : ''}
        </button>
      ))}
    </div>
  );
};

export const PlanPhaseCard: React.FC<{
  phase: ProjectPlanPhaseView;
  jobChains: JobChain[];
  sessionIds: Set<string>;
  busy: boolean;
  canUndo: boolean;
  onAction: (action: PlanPhaseAction) => void;
  onOpenReport: () => void;
  onUndo: () => void;
  onApproveCommands: (commands: string[]) => void;
  onStartReview: () => void;
  onCancelReview: () => void;
  onAnswerNeedsYou: (itemId: string, action: NeedsYouAction, note?: string) => void;
  onOpenChat: (sessionId: string) => void;
  onOpenChain: (chainId: string) => void;
  start: PhaseStart;
  onStart: () => void;
  onReview: () => void;
  startForm: React.ReactNode;
}> = ({
  phase,
  jobChains,
  sessionIds,
  busy,
  canUndo,
  onAction,
  onOpenReport,
  onUndo,
  onApproveCommands,
  onStartReview,
  onCancelReview,
  onAnswerNeedsYou,
  onOpenChat,
  onOpenChain,
  start,
  onStart,
  onReview,
  startForm,
}) => {
  const state = PHASE_STATES[phase.state];
  const chains = liveChains(phase.chains, jobChains);
  const current = currentChain(chains);
  const earlier = chains.filter((c) => c !== current);
  const known = new Set(jobChains.map((c) => c.id));
  const detail = statusDetail(phase.status);
  const actions = phaseActions(phase.state);
  const blocked = start.start?.disabled ?? actions.find((a) => a.disabled)?.disabled;

  const chainButton = (chain: (typeof chains)[number]) => (
    <button
      key={chain.id}
      type="button"
      className="btn-secondary dash-btn"
      disabled={!known.has(chain.id)}
      onClick={() => onOpenChain(chain.id)}
    >
      <ListOrdered size={12} /> {chain.title} ({chain.status})
    </button>
  );

  return (
    <li className="plan-phase" data-phase={phase.id} tabIndex={-1} aria-label={`${phase.id}: ${phase.title}, ${state.label}`}>
      <div className="plan-phase-head">
        <h4>
          {phase.id}: {phase.title}
        </h4>
        <span className={`plan-state ${state.tone}`}>{state.label}</span>
        <span
          className="plan-continue-badge"
          title={CONTINUE_MODE_LABELS[phase.continueMode].description}
        >
          {CONTINUE_MODE_LABELS[phase.continueMode].label}
        </span>
        {detail && <span className="plans-hint">{detail}</span>}
      </div>

      {phase.goal && (
        <p className="plan-text">
          <strong>Goal:</strong> {withCode(phase.goal)}
        </p>
      )}
      {phase.scope && (
        <p className="plan-text">
          <strong>Scope:</strong> {withCode(phase.scope)}
        </p>
      )}

      {phase.checks.length > 0 ? (
        <ul className="plan-checks" aria-label={`Done when (${phase.id})`}>
          {phase.checks.map((check, i) => (
            <li key={`${check.id}-${i}`}>
              <span className="plan-check-id">{check.id}</span>
              <span className="plan-check-kind">{checkKindLabel(check)}</span>
              <span className="plan-check-text">{withCode(check.text)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="plans-hint">No checks.</p>
      )}

      {current && (
        <div className="plan-links">
          <span className="plans-hint">Current chain:</span>
          {chainButton(current)}
        </div>
      )}
      {earlier.length > 0 && (
        <div className="plan-links">
          <span className="plans-hint">Other chains:</span>
          {earlier.map(chainButton)}
        </div>
      )}
      <PlanChatLinks label="Job-list chats:" chats={phase.chats} sessionIds={sessionIds} onOpenChat={onOpenChat} />

      <div className="plan-actions">
        {start.review && (
          <button
            type="button"
            className="btn btn-primary dash-btn"
            disabled={!!start.review.disabled}
            aria-label={`Review jobs: ${phase.id}`}
            onClick={onReview}
          >
            Review jobs
          </button>
        )}
        {start.start && (
          <button
            type="button"
            className="btn-secondary dash-btn"
            disabled={!!start.start.disabled}
            aria-label={`${start.start.label}: ${phase.id}`}
            onClick={onStart}
          >
            {start.start.label}
          </button>
        )}
        {actions.map(({ action, disabled }) => (
          <button
            key={action}
            type="button"
            className="btn-secondary dash-btn"
            disabled={busy || !!disabled}
            aria-label={`${ACTION_LABELS[action]}: ${phase.id}`}
            onClick={() => onAction(action)}
          >
            {ACTION_LABELS[action]}
          </button>
        ))}
        {canShowPhaseReport(phase) && (
          <button
            type="button"
            className="btn-secondary dash-btn"
            aria-label={`Report: ${phase.id}`}
            onClick={onOpenReport}
          >
            <FileBarChart2 size={12} /> Report
          </button>
        )}
        {canUndo && (
          <button
            type="button"
            className="btn-secondary dash-btn"
            disabled={busy}
            aria-label={`Undo phase: ${phase.id}`}
            onClick={onUndo}
          >
            <Undo2 size={12} /> Undo phase
          </button>
        )}
        {blocked && <span className="plans-hint">{blocked}</span>}
      </div>
      <PlanReviewSection
        phase={phase}
        jobChains={jobChains}
        sessionIds={sessionIds}
        busy={busy}
        onApproveCommands={onApproveCommands}
        onStartReview={onStartReview}
        onCancelReview={onCancelReview}
        onOpenChat={onOpenChat}
        onOpenChain={onOpenChain}
      />
      <PlanNeedsYouList
        items={phase.needsYou ?? []}
        jobChains={jobChains}
        busy={busy}
        onAnswer={onAnswerNeedsYou}
        onOpenChain={onOpenChain}
      />
      {startForm}
    </li>
  );
};
