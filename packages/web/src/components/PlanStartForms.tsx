import React, { useEffect, useState } from 'react';
import { api } from '../api';
import type { ChainJobSettings, ModelInfo, Session, Workspace } from '../types';
import { jobDefaultsFrom } from '../utils/job-chains';
import { projectPlanApi, type PlanChatAgent } from '../utils/project-plan-api';
import { JobSettingsEditor } from './JobChainUi';

export interface PlanAgentProps {
  /** The open chat: a new plan chat starts with its agent, model and effort. */
  source: Session | null;
  localModels: ModelInfo[];
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function chatAgent(s: ChainJobSettings): PlanChatAgent {
  const model = { lmstudio: s.modelId, 'claude-code': s.claudeModel, antigravity: s.antigravityModel, codex: s.codexModel }[s.backend];
  return { backend: s.backend, model, effort: s.thinkingMode === 'default' ? null : s.thinkingMode };
}

/** Agent choice plus the button that opens the chat; shows why it couldn't. */
const StartChat: React.FC<
  PlanAgentProps & {
    label: string;
    disabled?: boolean;
    start: (agent: PlanChatAgent) => Promise<{ session: Session }>;
    onStarted: (session: Session) => void;
    onCancel: () => void;
  }
> = ({ source, localModels, label, disabled, start, onStarted, onCancel }) => {
  const [settings, setSettings] = useState<ChainJobSettings>(() => jobDefaultsFrom(source));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      onStarted((await start(chatAgent(settings))).session);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <>
      <JobSettingsEditor
        draft={settings}
        localModels={localModels}
        hideApproval
        onChange={(patch) => setSettings((s) => ({ ...s, ...patch }))}
      />
      {error && (
        <div className="toast-banner error" role="alert">
          {error}
        </div>
      )}
      <div className="plan-actions">
        <button type="button" className="btn btn-primary dash-btn" disabled={busy || disabled} onClick={() => void run()}>
          {label}
        </button>
        <button type="button" className="btn-secondary dash-btn" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </>
  );
};

/** New plan: from a goal, an existing document of the project, or both. */
export const NewPlanForm: React.FC<
  PlanAgentProps & { workspaces: Workspace[]; onStarted: (session: Session) => void; onCancel: () => void }
> = ({ workspaces, source, localModels, onStarted, onCancel }) => {
  const [workspaceId, setWorkspaceId] = useState(
    () => workspaces.find((w) => w.id === source?.workspaceId)?.id ?? workspaces[0]?.id ?? ''
  );
  const [goal, setGoal] = useState('');
  const [document, setDocument] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    api
      .mentionSuggestions(workspaceId, document || '.md')
      .then(({ entries }) => {
        if (!cancelled) setSuggestions(entries.filter((e) => e.kind === 'file' && /\.md$/i.test(e.value)).map((e) => e.value));
      })
      .catch(() => {
        // Only suggestions: the path can still be typed
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, document]);

  return (
    <section className="plan-form" aria-label="New plan">
      <h4 className="plans-folder">New plan</h4>
      <label className="plan-field">
        <span>Folder</span>
        <select className="select-control" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
      </label>
      <label className="plan-field">
        <span>Goal</span>
        <textarea
          className="textarea-control"
          rows={3}
          autoFocus
          value={goal}
          placeholder="What should exist when the plan is finished?"
          onChange={(e) => setGoal(e.target.value)}
        />
      </label>
      <label className="plan-field">
        <span>Start from a document (optional)</span>
        <input
          className="input-control"
          value={document}
          list="plan-documents"
          placeholder="docs/ROADMAP.md"
          onChange={(e) => setDocument(e.target.value)}
        />
        <datalist id="plan-documents">
          {suggestions.map((value) => (
            <option key={value} value={value} />
          ))}
        </datalist>
      </label>
      <p className="plans-hint">
        Opens a read-only chat that asks questions and replies with the plan. Nothing is written until you press Save as plan.
      </p>
      <StartChat
        source={source}
        localModels={localModels}
        label="Start drafting"
        disabled={!workspaceId || (!goal.trim() && !document.trim())}
        start={(agent) =>
          projectPlanApi.draft(workspaceId, { goal: goal.trim() || undefined, document: document.trim() || undefined, ...agent })
        }
        onStarted={onStarted}
        onCancel={onCancel}
      />
    </section>
  );
};

/** Start phase: picks who writes the job list. */
export const StartPhaseForm: React.FC<
  PlanAgentProps & {
    workspaceId: string;
    slug: string;
    phaseId: string;
    onStarted: (session: Session) => void;
    onCancel: () => void;
  }
> = ({ workspaceId, slug, phaseId, source, localModels, onStarted, onCancel }) => (
  <div className="plan-form" role="group" aria-label={`Start ${phaseId}`}>
    <p className="plans-hint">Opens a read-only chat that writes the job list of {phaseId}. Nothing runs until you review it.</p>
    <StartChat
      source={source}
      localModels={localModels}
      label="Write job list"
      start={(agent) => projectPlanApi.startJobs(workspaceId, slug, phaseId, agent)}
      onStarted={onStarted}
      onCancel={onCancel}
    />
  </div>
);
