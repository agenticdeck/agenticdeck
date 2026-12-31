import React, { useState } from 'react';
import { AlertTriangle, Play, RotateCcw, Square } from 'lucide-react';
import type {
  ProjectPlanDetail,
  ProjectPlanRunAgent,
  ProjectPlanRunChainOptions,
} from '../../../core/src/plans/views';
import type { ChainJobSettings, ModelInfo, Session } from '../types';
import { jobDefaultsFrom } from '../utils/job-chains';
import { formatHandsOffStage, formatHandsOffStopReason } from '../utils/project-plans';
import { JobSettingsEditor } from './JobChainUi';

function toRunAgent(s: ChainJobSettings): ProjectPlanRunAgent {
  return {
    backend: s.backend,
    modelId: s.backend === 'lmstudio' ? s.modelId : null,
    claudeModel: s.backend === 'claude-code' ? s.claudeModel : null,
    antigravityModel: s.backend === 'antigravity' ? s.antigravityModel : null,
    codexModel: s.backend === 'codex' ? s.codexModel : null,
    thinkingMode: s.thinkingMode,
  };
}

export interface PlanHandsOffBarProps {
  plan: ProjectPlanDetail;
  source: Session | null;
  localModels: ModelInfo[];
  busy: boolean;
  onStart: (body: { agent: ProjectPlanRunAgent; chainOptions?: ProjectPlanRunChainOptions }) => Promise<void>;
  onStop: () => Promise<void>;
}

/** Hands-off run status bar, stop-reason banner, and inline start/resume form. */
export const PlanHandsOffBar: React.FC<PlanHandsOffBarProps> = ({
  plan,
  source,
  localModels,
  busy,
  onStart,
  onStop,
}) => {
  const run = plan.run ?? null;
  const isRunning = run?.status === 'running';
  const isStopped = run?.status === 'stopped';
  const isCompleted = run?.status === 'completed';

  const [pickerOpen, setPickerOpen] = useState(false);
  const [settings, setSettings] = useState<ChainJobSettings>(() => {
    const base = jobDefaultsFrom(source);
    if (run?.agent) {
      return {
        ...base,
        backend: run.agent.backend,
        modelId: run.agent.modelId ?? base.modelId,
        claudeModel: run.agent.claudeModel ?? base.claudeModel,
        antigravityModel: run.agent.antigravityModel ?? base.antigravityModel,
        codexModel: run.agent.codexModel ?? base.codexModel,
        thinkingMode: run.agent.thinkingMode ?? base.thinkingMode,
      };
    }
    return base;
  });
  const [allowParallel, setAllowParallel] = useState(run?.chainOptions?.allowParallel ?? true);
  const [autoResume, setAutoResume] = useState(run?.chainOptions?.autoResume ?? true);
  const [allowAgentFallback, setAllowAgentFallback] = useState(run?.chainOptions?.allowAgentFallback ?? true);

  const hasOpenPhase = plan.phases.some((p) => p.state !== 'done' && p.state !== 'skipped');
  const blockedByErrors = plan.errors.length > 0;
  const canStart = hasOpenPhase && !blockedByErrors;

  const jobsUsed = run?.jobsUsed ?? 0;
  const maxJobs = run?.maxJobs ?? plan.settings?.maxJobs ?? 40;
  const activeMinutes = Math.round((run?.runningMs ?? 0) / 60_000);
  const maxRunningMinutes = run?.maxRunningMinutes ?? plan.settings?.maxRunningMinutes ?? 240;

  const submitStart = async () => {
    await onStart({
      agent: toRunAgent(settings),
      chainOptions: {
        allowParallel,
        autoResume,
        allowAgentFallback,
      },
    });
    setPickerOpen(false);
  };

  return (
    <section className={`plan-handsoff-bar${isRunning ? ' running' : ''}${isStopped ? ' stopped' : ''}`} aria-label="Hands-off plan controls">
      <div className="plan-handsoff-row">
        <div className="plan-handsoff-status">
          {isRunning && (
            <>
              <span className="plan-state busy">{formatHandsOffStage(run.stage, run.currentPhaseId)}</span>
              <span className="plan-handsoff-metric">
                Jobs: <strong>{jobsUsed} / {maxJobs}</strong>
              </span>
              <span className="plan-handsoff-metric">
                Active time: <strong>{activeMinutes} min / {maxRunningMinutes} min</strong>
              </span>
            </>
          )}
          {!isRunning && (
            <>
              <span className={`plan-state ${isCompleted ? 'done' : isStopped ? 'attention' : 'idle'}`}>
                {isCompleted ? 'Hands-off finished' : isStopped ? 'Hands-off stopped' : 'Hands-off idle'}
              </span>
              {run && (
                <>
                  <span className="plan-handsoff-metric">
                    Jobs: {jobsUsed} / {maxJobs}
                  </span>
                  <span className="plan-handsoff-metric">
                    Active time: {activeMinutes} min / {maxRunningMinutes} min
                  </span>
                </>
              )}
            </>
          )}
        </div>

        <div className="plan-handsoff-actions">
          {isRunning ? (
            <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={() => void onStop()}>
              <Square size={12} /> Stop hands-off
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary dash-btn"
              disabled={busy || !canStart}
              title={
                blockedByErrors
                  ? 'Fix the errors in the plan file first.'
                  : !hasOpenPhase
                    ? 'All phases are finished or skipped.'
                    : undefined
              }
              onClick={() => setPickerOpen((open) => !open)}
            >
              {isStopped ? <RotateCcw size={12} /> : <Play size={12} />}
              {isStopped ? 'Resume hands-off' : 'Run hands-off'}
            </button>
          )}
        </div>
      </div>

      {isStopped && (
        <div className="plan-stop-banner" role="status">
          <AlertTriangle size={14} />
          <span>{formatHandsOffStopReason(run.stopReason, run.stopMessage)}</span>
        </div>
      )}

      {!isRunning && pickerOpen && (
        <div className="plan-form plan-handsoff-form" role="group" aria-label="Hands-off agent and chain options">
          <p className="plans-hint">
            Runs from phase to phase according to each phase&apos;s <code>Continue</code> mode, stopping for human input, limits, errors, or proposed plan edits.
          </p>
          <JobSettingsEditor
            draft={settings}
            localModels={localModels}
            hideApproval
            onChange={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
          />
          <div className="plan-handsoff-checks">
            <label className="plan-setting-check">
              <input
                type="checkbox"
                checked={allowParallel}
                disabled={busy}
                onChange={(e) => setAllowParallel(e.target.checked)}
              />
              <span>Allow parallel jobs in worktrees</span>
            </label>
            <label className="plan-setting-check">
              <input
                type="checkbox"
                checked={autoResume}
                disabled={busy}
                onChange={(e) => setAutoResume(e.target.checked)}
              />
              <span>Auto-resume chains on restart or quota reset</span>
            </label>
            <label className="plan-setting-check">
              <input
                type="checkbox"
                checked={allowAgentFallback}
                disabled={busy}
                onChange={(e) => setAllowAgentFallback(e.target.checked)}
              />
              <span>Allow alternate agent fallback on usage limits</span>
            </label>
          </div>
          <div className="plan-actions">
            <button
              type="button"
              className="btn btn-primary dash-btn"
              disabled={busy || !canStart}
              onClick={() => void submitStart()}
            >
              {isStopped ? 'Resume hands-off' : 'Start hands-off'}
            </button>
            <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={() => setPickerOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
