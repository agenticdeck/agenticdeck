import React, { useEffect, useState } from 'react';
import { Check, ClipboardList, SlidersHorizontal } from 'lucide-react';
import type { ModelInfo, SessionBackend, ThinkingMode } from '../types';
import { PLAN_FIRST_SUMMARY, planFirstGuarantee } from '../utils/plan-first';
import { AGENT_LABELS, EFFORT_OPTIONS } from '../utils/job-chains';
import { CliModelPicker } from './CliModelPicker';

export interface PlanApproveOverride {
  backend?: SessionBackend;
  modelId?: string | null;
  effort?: ThinkingMode;
}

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
  currentModelId?: string | null;
  currentEffort?: ThinkingMode;
  localModels?: ModelInfo[];
  canApprove: boolean;
  onApprove: (override?: PlanApproveOverride) => void | Promise<void>;
}> = ({
  backend,
  currentModelId = null,
  currentEffort = 'default',
  localModels = [],
  canApprove,
  onApprove,
}) => {
  const guarantee = planFirstGuarantee(backend);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [targetBackend, setTargetBackend] = useState<SessionBackend>(backend);
  const [targetModelId, setTargetModelId] = useState<string | null>(currentModelId);
  const [targetEffort, setTargetEffort] = useState<ThinkingMode>(currentEffort);

  useEffect(() => {
    setTargetBackend(backend);
    setTargetModelId(currentModelId);
    setTargetEffort(currentEffort);
    setChooserOpen(false);
  }, [backend, currentModelId, currentEffort, canApprove]);

  const hasOverride =
    targetBackend !== backend ||
    targetModelId !== currentModelId ||
    targetEffort !== currentEffort;

  const handleBackendSelect = (next: SessionBackend) => {
    setTargetBackend(next);
    setTargetModelId(next === backend ? currentModelId : null);
  };

  const resetTarget = () => {
    setTargetBackend(backend);
    setTargetModelId(currentModelId);
    setTargetEffort(currentEffort);
  };

  const handleApproveClick = () => {
    if (!hasOverride) {
      void onApprove();
      return;
    }
    const override: PlanApproveOverride = {};
    if (targetBackend !== backend) override.backend = targetBackend;
    if (targetBackend !== backend || targetModelId !== currentModelId) override.modelId = targetModelId;
    if (targetEffort !== currentEffort) override.effort = targetEffort;
    void onApprove(override);
  };

  return (
    <div className="plan-first-bar" role="status">
      <div className="plan-first-bar-text">
        <div>
          <strong>Plan first.</strong> {PLAN_FIRST_SUMMARY}
        </div>
        <div className={guarantee.weaker ? 'plan-first-weaker' : 'plan-first-detail'}>{guarantee.text}</div>
      </div>
      {canApprove && (
        <div className="plan-first-actions">
          <button
            type="button"
            id="btn-approve-plan-target"
            className={`btn btn-secondary btn-xs plan-first-target-btn${hasOverride ? ' active' : ''}`}
            aria-expanded={chooserOpen}
            title="Optionally hand off implementation to a different agent, model, or effort"
            onClick={() => setChooserOpen((open) => !open)}
          >
            <SlidersHorizontal size={12} aria-hidden="true" />
            {hasOverride
              ? `Run with: ${AGENT_LABELS[targetBackend]}${targetModelId ? ` (${targetModelId})` : ''}`
              : 'Run with…'}
          </button>
          <button
            type="button"
            id="btn-approve-plan"
            className="btn btn-primary"
            title={
              hasOverride
                ? `Turn Plan first off and implement the plan with ${AGENT_LABELS[targetBackend]}`
                : 'Turn Plan first off and implement the plan'
            }
            onClick={handleApproveClick}
          >
            <Check size={13} />
            Approve plan
          </button>
        </div>
      )}
      {canApprove && chooserOpen && (
        <div className="plan-first-target-chooser" role="group" aria-label="Implementation agent and model">
          <select
            id="select-approve-plan-backend"
            className="select-control"
            aria-label="Implementation agent"
            value={targetBackend}
            onChange={(e) => handleBackendSelect(e.target.value as SessionBackend)}
          >
            {(Object.keys(AGENT_LABELS) as SessionBackend[]).map((b) => (
              <option key={b} value={b}>
                {AGENT_LABELS[b]}
              </option>
            ))}
          </select>
          {targetBackend === 'lmstudio' ? (
            <select
              className="select-control"
              aria-label="Implementation local model"
              value={targetModelId ?? ''}
              onChange={(e) => setTargetModelId(e.target.value || null)}
            >
              <option value="">Chat default model</option>
              {targetModelId && !localModels.some((m) => m.id === targetModelId) && (
                <option value={targetModelId}>{targetModelId}</option>
              )}
              {localModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
          ) : (
            <CliModelPicker
              key={targetBackend}
              provider={targetBackend}
              value={targetModelId}
              onChange={(model) => setTargetModelId(model)}
            />
          )}
          <select
            className="select-control"
            aria-label="Implementation effort"
            value={targetEffort}
            onChange={(e) => setTargetEffort(e.target.value as ThinkingMode)}
          >
            {EFFORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {hasOverride && (
            <button type="button" className="btn btn-secondary btn-xs" onClick={resetTarget}>
              Reset
            </button>
          )}
        </div>
      )}
    </div>
  );
};
