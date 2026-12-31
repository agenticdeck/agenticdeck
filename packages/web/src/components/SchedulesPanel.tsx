import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { api } from '../api';
import { confirmDialog } from '../utils/app-dialog';
import type { ChainJobSettings, JobChain, ModelInfo, SavedPrompt, Schedule, Session, Workspace } from '../types';
import { AGENT_LABELS, autonomyWarnings, defaultAutonomousApproval, jobDefaultsFrom } from '../utils/job-chains';
import { planBadgeText } from '../utils/plan-badge';
import { SCHEDULES_CHANGED, ruleDraftFrom, ruleFromDraft, ruleLabel, type RuleDraft } from '../utils/schedules';
import { JobSettingsEditor } from './JobChainUi';

export interface SchedulesPanelProps {
  workspaces: Workspace[];
  /** Chat whose agent settings a new schedule starts with. */
  source: Session | null;
  localModels: ModelInfo[];
  defaultWorkspaceId?: string;
  codexTransport?: string | null;
}

interface Draft {
  id: string | null;
  workspaceId: string;
  name: string;
  kind: 'prompt' | 'chain';
  prompt: string;
  jobs: Array<{ title: string; prompt: string }>;
  rule: RuleDraft;
  /** The rule as loaded: an unchanged one is not sent back, so the next run stays put. */
  savedRule: string;
  settings: ChainJobSettings;
  catchUp: boolean;
}

const workspaceName = (w: Workspace | undefined) => w?.displayName || w?.name || 'Workspace';

export const SchedulesPanel: React.FC<SchedulesPanelProps> = ({ workspaces, source, localModels, defaultWorkspaceId, codexTransport }) => {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [prompts, setPrompts] = useState<SavedPrompt[]>([]);
  const [chains, setChains] = useState<JobChain[]>([]);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .listSchedules()
      .then((r) => setSchedules(r.schedules))
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    reload();
    window.addEventListener(SCHEDULES_CHANGED, reload);
    return () => window.removeEventListener(SCHEDULES_CHANGED, reload);
  }, [reload]);

  // Saved prompts and earlier chains of the chosen folder, to start from
  const draftWorkspace = draft?.workspaceId;
  useEffect(() => {
    setPrompts([]);
    setChains([]);
    if (!draftWorkspace) return;
    let cancelled = false;
    api
      .listSavedPrompts(draftWorkspace)
      .then((r) => !cancelled && setPrompts(r.prompts))
      .catch(() => {});
    api
      .listJobChains()
      .then((r) => !cancelled && setChains(r.chains.filter((c) => c.workspaceId === draftWorkspace)))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [draftWorkspace]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      reload();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };

  const edit = (s: Schedule | null) => {
    setError(null);
    const rule = ruleDraftFrom(s?.rule ?? null);
    const workspaceId = s?.workspaceId ?? defaultWorkspaceId ?? workspaces[0]?.id ?? '';
    setDraft({
      id: s?.id ?? null,
      workspaceId,
      name: s?.name ?? '',
      kind: s?.target.kind ?? 'prompt',
      prompt: s?.target.kind === 'prompt' ? s.target.prompt : '',
      jobs: s?.target.kind === 'chain' ? s.target.jobs : [{ title: 'Job 1', prompt: '' }],
      rule,
      savedRule: s ? JSON.stringify(ruleFromDraft(rule)) : '',
      settings: s?.settings ?? jobDefaultsFrom(source, workspaces.find((w) => w.id === workspaceId)),
      catchUp: s?.catchUp ?? false,
    });
  };

  const patch = (change: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...change } : d));
  const patchRule = (change: Partial<RuleDraft>) => setDraft((d) => (d ? { ...d, rule: { ...d.rule, ...change } } : d));
  const patchJob = (index: number, change: Partial<Draft['jobs'][number]>) =>
    setDraft((d) => (d ? { ...d, jobs: d.jobs.map((j, i) => (i === index ? { ...j, ...change } : j)) } : d));

  const save = async () => {
    if (!draft) return;
    const rule = ruleFromDraft(draft.rule);
    const ok = await act(() =>
      api.saveSchedule(draft.id, {
        ...(draft.id ? {} : { workspaceId: draft.workspaceId }),
        ...(JSON.stringify(rule) === draft.savedRule ? {} : { rule }),
        name: draft.name,
        target: draft.kind === 'prompt' ? { kind: 'prompt', prompt: draft.prompt } : { kind: 'chain', jobs: draft.jobs },
        settings: draft.settings,
        catchUp: draft.catchUp,
      })
    );
    if (ok) setDraft(null);
  };

  return (
    // Inside the Settings form: Enter in a field must not save and close Settings
    <div
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
      }}
    >
      <p className="field-help">
        Schedules run only while AgenticDeck is open: closing the window quits the app. In the Ask approval mode a run
        waits for you, except a Codex prompt: it runs without approval cards and is read-only.
      </p>
      {error && <div className="toast-banner error">{error}</div>}

      {!draft && (
        <>
          {schedules.length === 0 && <p className="field-help">No schedules yet.</p>}
          {schedules.map((s) => (
            <div key={s.id} className="field-group">
              <label>
                <input
                  type="checkbox"
                  checked={s.enabled}
                  onChange={(e) => void act(() => api.saveSchedule(s.id, { enabled: e.target.checked }))}
                />{' '}
                {s.name}
              </label>
              <div className="field-help">
                {workspaceName(workspaces.find((w) => w.id === s.workspaceId))} · {AGENT_LABELS[s.settings.backend]} ·{' '}
                {ruleLabel(s.rule)}
                <br />
                Next: {s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : 'off'} · Last:{' '}
                {s.lastRun
                  ? `${new Date(s.lastRun.at).toLocaleString()}, ${s.lastRun.status}${s.lastRun.note ? ` (${s.lastRun.note})` : ''}`
                  : 'never'}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={s.lastRun?.status === 'running'}
                  onClick={() => void act(() => api.runSchedule(s.id))}
                >
                  Run now
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => edit(s)}>
                  Edit
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={async () => {
                    const ok = await confirmDialog(`Delete the schedule "${s.name}"?`, { confirmLabel: 'Delete', danger: true });
                    if (ok) void act(() => api.deleteSchedule(s.id));
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
          <button type="button" className="btn btn-primary" disabled={workspaces.length === 0} onClick={() => edit(null)}>
            New schedule
          </button>
        </>
      )}

      {draft && (
        <>
          <div className="field-group">
            <label htmlFor="schedule-name">Name</label>
            <input
              id="schedule-name"
              className="input-control"
              value={draft.name}
              placeholder="Optional"
              onChange={(e) => patch({ name: e.target.value })}
            />
          </div>
          <div className="field-group">
            <label htmlFor="schedule-folder">Folder</label>
            <select
              id="schedule-folder"
              className="select-control"
              value={draft.workspaceId}
              disabled={Boolean(draft.id)}
              onChange={(e) => {
                // Each folder has its own default approval mode
                const next = workspaces.find((w) => w.id === e.target.value);
                patch({
                  workspaceId: e.target.value,
                  settings: { ...draft.settings, approvalMode: defaultAutonomousApproval(next) },
                });
              }}
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {workspaceName(w)}
                </option>
              ))}
            </select>
          </div>

          <div className="field-group">
            <label htmlFor="schedule-rule">When</label>
            <select
              id="schedule-rule"
              className="select-control"
              value={draft.rule.kind}
              onChange={(e) => patchRule({ kind: e.target.value as RuleDraft['kind'] })}
            >
              <option value="once">Once</option>
              <option value="daily">Daily</option>
              <option value="weekdays">Weekdays</option>
              <option value="hours">Every N hours</option>
            </select>
            {draft.rule.kind === 'once' && (
              <input
                type="datetime-local"
                className="input-control"
                aria-label="Date and time"
                value={draft.rule.at}
                onChange={(e) => patchRule({ at: e.target.value })}
              />
            )}
            {(draft.rule.kind === 'daily' || draft.rule.kind === 'weekdays') && (
              <input
                type="time"
                className="input-control"
                aria-label="Time"
                value={draft.rule.time}
                onChange={(e) => patchRule({ time: e.target.value })}
              />
            )}
            {draft.rule.kind === 'hours' && (
              <input
                type="number"
                min={1}
                max={720}
                className="input-control"
                aria-label="Hours between runs"
                value={draft.rule.every}
                onChange={(e) => patchRule({ every: Number(e.target.value) })}
              />
            )}
            <label>
              <input type="checkbox" checked={draft.catchUp} onChange={(e) => patch({ catchUp: e.target.checked })} /> Run
              once on start if a run was missed
            </label>
          </div>

          <div className="field-group">
            <label htmlFor="schedule-kind">What</label>
            <select
              id="schedule-kind"
              className="select-control"
              value={draft.kind}
              onChange={(e) => patch({ kind: e.target.value as Draft['kind'] })}
            >
              <option value="prompt">One prompt (new chat)</option>
              <option value="chain">Job chain</option>
            </select>

            {draft.kind === 'prompt' && (
              <>
                {prompts.length > 0 && (
                  <select
                    className="select-control"
                    aria-label="Use a saved prompt"
                    value=""
                    onChange={(e) => {
                      const found = prompts.find((p) => p.name === e.target.value);
                      if (found) patch({ prompt: found.body, name: draft.name || found.name });
                    }}
                  >
                    <option value="">Use a saved prompt…</option>
                    {prompts.map((p) => (
                      <option key={p.name} value={p.name}>
                        /{p.name}
                      </option>
                    ))}
                  </select>
                )}
                <textarea
                  className="input-control"
                  aria-label="Prompt"
                  rows={5}
                  value={draft.prompt}
                  onChange={(e) => patch({ prompt: e.target.value })}
                />
              </>
            )}

            {draft.kind === 'chain' && (
              <>
                {chains.length > 0 && (
                  <select
                    className="select-control"
                    aria-label="Copy the jobs of a chain"
                    value=""
                    onChange={(e) => {
                      const found = chains.find((c) => c.id === e.target.value);
                      if (found) {
                        patch({
                          jobs: found.jobs.map((j) => ({ title: j.title, prompt: j.prompt })),
                          name: draft.name || found.title,
                        });
                      }
                    }}
                  >
                    <option value="">Copy the jobs of a chain…</option>
                    {chains.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title}
                        {c.planLink ? ` [${planBadgeText(c.planLink)}]` : ''}
                      </option>
                    ))}
                  </select>
                )}
                {draft.jobs.map((job, i) => (
                  <React.Fragment key={i}>
                    <input
                      className="input-control"
                      aria-label={`Job ${i + 1} title`}
                      value={job.title}
                      onChange={(e) => patchJob(i, { title: e.target.value })}
                    />
                    <textarea
                      className="input-control"
                      aria-label={`Job ${i + 1} prompt`}
                      rows={4}
                      value={job.prompt}
                      onChange={(e) => patchJob(i, { prompt: e.target.value })}
                    />
                    {draft.jobs.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => patch({ jobs: draft.jobs.filter((_, x) => x !== i) })}
                      >
                        Remove job {i + 1}
                      </button>
                    )}
                  </React.Fragment>
                ))}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => patch({ jobs: [...draft.jobs, { title: `Job ${draft.jobs.length + 1}`, prompt: '' }] })}
                >
                  Add job
                </button>
              </>
            )}
          </div>

          <div className="field-group">
            <label>Agent</label>
            <JobSettingsEditor
              draft={draft.settings}
              localModels={localModels}
              onChange={(change) => patch({ settings: { ...draft.settings, ...change } })}
            />
            {autonomyWarnings([draft.settings], workspaces.find((w) => w.id === draft.workspaceId), codexTransport).map(
              (w) => (
                <div key={w} className="chain-warning">
                  <AlertTriangle size={13} /> {w}
                </div>
              )
            )}
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary" onClick={() => void save()}>
              {draft.id ? 'Save schedule' : 'Create schedule'}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setDraft(null)}>
              Back
            </button>
          </div>
        </>
      )}
    </div>
  );
};
