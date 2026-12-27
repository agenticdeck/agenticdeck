import React from 'react';
import { Check, ClipboardList } from 'lucide-react';
import type { SessionBackend } from '../types';
import { PLAN_FIRST_SUMMARY, planFirstGuarantee } from '../utils/plan-first';

/** The per-chat "Plan first" switch in the composer footer. */
export const PlanFirstToggle: React.FC<{
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void | Promise<void>;
}> = ({ on, disabled = false, onChange }) => (
  <button
    type="button"
    id="btn-plan-first"
    role="switch"
    aria-checked={on}
    aria-label="Plan first"
    className={`plan-first-toggle${on ? ' on' : ''}`}
    disabled={disabled}
    title={
      disabled
        ? 'Plan first can be changed when the reply ends'
        : on
          ? 'Plan first is on: turns are read-only. Click to turn off'
          : 'Plan first: get questions and a plan before any code is written'
    }
    onClick={() => void onChange(!on)}
  >
    <ClipboardList size={13} aria-hidden="true" />
    <span className="plan-first-label">Plan first</span>
  </button>
);

/** Shown above the composer while the switch is on: what is guaranteed, and "Approve plan". */
export const PlanFirstBar: React.FC<{
  backend: SessionBackend;
  canApprove: boolean;
  onApprove: () => void | Promise<void>;
}> = ({ backend, canApprove, onApprove }) => {
  const guarantee = planFirstGuarantee(backend);
  return (
    <div className="plan-first-bar" role="status">
      <div className="plan-first-bar-text">
        <div>
          <strong>Plan first.</strong> {PLAN_FIRST_SUMMARY}
        </div>
        <div className={guarantee.weaker ? 'plan-first-weaker' : 'plan-first-detail'}>{guarantee.text}</div>
      </div>
      {canApprove && (
        <button
          type="button"
          id="btn-approve-plan"
          className="btn btn-primary"
          title="Turn Plan first off and implement the plan"
          onClick={() => void onApprove()}
        >
          <Check size={13} />
          Approve plan
        </button>
      )}
    </div>
  );
};
