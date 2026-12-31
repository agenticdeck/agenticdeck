import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { ChatImage } from './ChatImage';
import { ChatLink } from './ChatLink';
import { ChainPrStatus, DEFAULT_DELIVERY, DeliveryFields, LinkedText, deliveryInput } from './ChainDelivery';
import { ChainPreflightForecast } from './ChainPreflightForecast';
import { chatMarkdownUrlTransform } from '../utils/chat-link';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Globe,
  ListOrdered,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { copyAuditSummary, downloadAuditBundle } from '../utils/audit-export';
import { confirmDialog } from '../utils/app-dialog';
import type {
  ApprovalMode,
  ChainFallbackAgent,
  CliModelOption,
  JobChain,
  McpServerConfig,
  ModelInfo,
  ChainJobSettings,
  Session,
  SessionBackend,
  StoredMessage,
  ThinkingMode,
  Workspace,
  ChainPlanLink,
} from '../types';
import type { ParsedJob } from '../utils/job-blocks';
import {
  AGENT_LABELS,
  APPROVAL_LABELS,
  EFFORT_OPTIONS,
  applyProposalToDraft,
  autoAllWebBrowsingMcpNames,
  autonomyWarnings,
  canResumeFrom,
  chainMovedOnSinceNote,
  chainsAhead,
  chainProgress,
  chainTitleFor,
  defaultFallbackAgents,
  draftSummaryLabel,
  hasAskJobs,
  hasParallelOpportunity,
  jobDraftsFrom,
  jobInputsFrom,
  heldBackJob,
  jobStatusLabel,
  moveDraft,
  orderWarnings,
  reasonLabel,
  releasedChainsWarning,
  type AvailableChainModels,
  type JobDraft,
} from '../utils/job-chains';
import { PlanBadge } from './PlanBadge';
import { projectPlanApi } from '../utils/project-plan-api';
import { fallbackPatch } from '../utils/dashboard';
import { classifyModel, resolveAntigravityEffortVariant, resolveModelForBackend } from '../utils/model-matching';
import { ChainJobEditBar, isUnstartedJob, useChainJobEdit } from './JobChainEdit';
import { CliModelPicker } from './CliModelPicker';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function formatTime(ms: number): string {
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

/** Small "2/5", "paused", "done" pill; opens the chain panel. */
export const ChainPill: React.FC<{ chain: JobChain; onClick: () => void }> = ({ chain, onClick }) => {
  const p = chainProgress(chain);
  return (
    <button
      type="button"
      className={`chain-pill ${p.tone}`}
      title={`${p.title} (open the chain panel)`}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {p.tone === 'running' && <Loader2 size={10} className="spin" />}
      {p.label}
    </button>
  );
};

// ── Run as chain dialog ───────────────────────────────────────────────

const CLI_MODEL_KEYS = {
  'claude-code': 'claudeModel',
  antigravity: 'antigravityModel',
  codex: 'codexModel',
} as const;

function cliModelPatch(backend: SessionBackend, model: string | null): Partial<ChainJobSettings> {
  return backend === 'lmstudio' ? { modelId: model } : { [CLI_MODEL_KEYS[backend]]: model };
}

export const JobSettingsEditor: React.FC<{
  draft: ChainJobSettings;
  localModels: ModelInfo[];
  onChange: (patch: Partial<ChainJobSettings>) => void;
  /** For chats that only read, where approvals don't apply. */
  hideApproval?: boolean;
}> = ({ draft, localModels, onChange, hideApproval }) => (
  <div className="chain-job-settings">
    <select
      className="select-control"
      value={draft.backend}
      aria-label="Agent"
      onChange={(e) => onChange({ backend: e.target.value as SessionBackend })}
    >
      {(Object.keys(AGENT_LABELS) as SessionBackend[]).map((b) => (
        <option key={b} value={b}>
          {AGENT_LABELS[b]}
        </option>
      ))}
    </select>
    {draft.backend === 'lmstudio' ? (
      <select
        className="select-control"
        value={draft.modelId ?? ''}
        aria-label="Local model"
        onChange={(e) => onChange({ modelId: e.target.value || null })}
      >
        <option value="">Chat default model</option>
        {draft.modelId && !localModels.some((m) => m.id === draft.modelId) && (
          <option value={draft.modelId}>{draft.modelId}</option>
        )}
        {localModels.map((m) => (
          <option key={m.id} value={m.id}>
            {m.id}
          </option>
        ))}
      </select>
    ) : (
      <CliModelPicker
        key={draft.backend}
        provider={draft.backend}
        value={draft[CLI_MODEL_KEYS[draft.backend]]}
        onChange={(model) => onChange(cliModelPatch(draft.backend, model))}
      />
    )}
    <select
      className="select-control"
      value={draft.thinkingMode}
      aria-label="Effort"
      onChange={(e) => onChange({ thinkingMode: e.target.value as ThinkingMode })}
    >
      {EFFORT_OPTIONS.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
    {!hideApproval && (
      <div className="segmented" role="group" aria-label="Approval mode">
        {(['ask', 'auto-edit', 'auto-all'] as ApprovalMode[]).map((mode) => (
          <button
            key={mode}
            type="button"
            className={draft.approvalMode === mode ? 'active' : ''}
            onClick={() => onChange({ approvalMode: mode })}
          >
            {APPROVAL_LABELS[mode]}
          </button>
        ))}
      </div>
    )}
  </div>
);

const FALLBACK_SLOTS = ['1st', '2nd', '3rd'];

/** Up to three agents, in priority order, that may take over a job after a usage limit. */
const FallbackAgentsPicker: React.FC<{
  value: ChainFallbackAgent[];
  localModels: ModelInfo[];
  disabled?: boolean;
  onChange: (agents: ChainFallbackAgent[]) => void;
}> = ({ value, localModels, disabled, onChange }) => {
  const setSlot = (index: number, agent: ChainFallbackAgent | null) => {
    const slots: (ChainFallbackAgent | null)[] = FALLBACK_SLOTS.map((_, i) => value[i] ?? null);
    slots[index] = agent;
    onChange(slots.filter((a): a is ChainFallbackAgent => a !== null));
  };
  return (
    <fieldset className="chain-fallback" disabled={disabled}>
      {FALLBACK_SLOTS.map((label, i) => {
        const agent = value[i];
        return (
          <div key={label} className="chain-job-settings">
            <span className="chain-fallback-label">{label}</span>
            <select
              className="select-control"
              value={agent?.backend ?? ''}
              aria-label={`${label} fallback agent`}
              onChange={(e) =>
                setSlot(i, e.target.value ? { backend: e.target.value as SessionBackend, model: null } : null)
              }
            >
              <option value="">None</option>
              {(Object.keys(AGENT_LABELS) as SessionBackend[]).map((b) => (
                <option key={b} value={b} disabled={value.some((a, j) => j !== i && a.backend === b)}>
                  {AGENT_LABELS[b]}
                </option>
              ))}
            </select>
            {agent?.backend === 'lmstudio' && (
              <select
                className="select-control"
                value={agent.model ?? ''}
                aria-label={`${label} fallback model`}
                onChange={(e) => setSlot(i, { ...agent, model: e.target.value || null })}
              >
                <option value="">Chat default model</option>
                {agent.model && !localModels.some((m) => m.id === agent.model) && (
                  <option value={agent.model}>{agent.model}</option>
                )}
                {localModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </select>
            )}
            {agent && agent.backend !== 'lmstudio' && (
              <CliModelPicker
                key={agent.backend}
                provider={agent.backend}
                value={agent.model}
                onChange={(model) => setSlot(i, { ...agent, model })}
              />
            )}
          </div>
        );
      })}
      <p className="field-help">
        {value.length
          ? 'Tried in this order. An agent that is unavailable or out of quota is skipped.'
          : 'No agent picked: any available agent can take over, local model last.'}
      </p>
    </fieldset>
  );
};

const SENSITIVE_EDITS_LABEL = "Don't pause when a job edits sensitive files";
const SENSITIVE_EDITS_HINT =
  'Off: the chain pauses for review, before merging, when a job edits CI workflows, hooks or package.json scripts.';

const ONE_AT_A_TIME_HINT =
  '"Always push" is off for this folder, so jobs run one at a time, in dependency order. Turn it on to run independent jobs in parallel.';

export const RunAsChainDialog: React.FC<{
  jobs: ParsedJob[];
  source: Session;
  localModels: ModelInfo[];
  /** "Always push" is on for the chat's folder: parallel jobs need it. */
  alwaysPush: boolean;
  /** The chat's folder: decides the default approval mode and what is blocked. */
  workspace: Workspace | null;
  codexTransport?: string | null;
  /** Unfinished chains of the repo, for "Start after other chains finish". */
  ahead: Array<{ chain: JobChain; ticked: boolean }>;
  onClose: () => void;
  onCreated: (chain: JobChain) => void;
}> = ({ jobs, source, localModels, alwaysPush, workspace, codexTransport, ahead, onClose, onCreated }) => {
  const [waitForChains, setWaitForChains] = useState(false);
  const [pickedAhead, setPickedAhead] = useState<Record<string, boolean>>({});
  const startAfter = waitForChains
    ? ahead.filter((a) => pickedAhead[a.chain.id] ?? a.ticked).map((a) => a.chain.id)
    : [];
  // From a phase's job-list chat: the daemon links the chain, this only says so
  const [planLink, setPlanLink] = useState<ChainPlanLink | null>(null);
  useEffect(() => {
    let cancelled = false;
    projectPlanApi
      .chat(source.id)
      .then((res) => {
        if (!cancelled) setPlanLink(res.chat?.planLink ?? null);
      })
      .catch(() => {
        // Only the notice is lost
      });
    return () => {
      cancelled = true;
    };
  }, [source.id]);
  const [claudeModels, setClaudeModels] = useState<CliModelOption[]>([]);
  const [antigravityModels, setAntigravityModels] = useState<CliModelOption[]>([]);
  const [codexModels, setCodexModels] = useState<CliModelOption[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const availableModels = useMemo<AvailableChainModels>(
    () => ({ claudeModels, antigravityModels, codexModels, localModels }),
    [claudeModels, antigravityModels, codexModels, localModels]
  );
  const [drafts, setDrafts] = useState<JobDraft[]>(() => jobDraftsFrom(jobs, source, { localModels }, workspace));
  const [title, setTitle] = useState(() => chainTitleFor(jobDraftsFrom(jobs, source, { localModels }), source.title));
  const [autoResume, setAutoResume] = useState(false);
  const [allowAgentFallback, setAllowAgentFallback] = useState(false);
  const [pickedFallbacks, setPickedFallbacks] = useState<ChainFallbackAgent[] | null>(null);
  const [allowParallel, setAllowParallel] = useState(() => hasParallelOpportunity(drafts));
  const [maxParallel, setMaxParallel] = useState(3);
  const [allowSensitiveEdits, setAllowSensitiveEdits] = useState(false);
  const [verifyEnabled, setVerifyEnabled] = useState(false);
  const [verifyCommand, setVerifyCommand] = useState('');
  const [maxVerifyRetries, setMaxVerifyRetries] = useState(2);
  const [delivery, setDelivery] = useState(DEFAULT_DELIVERY);
  const verifyEditedRef = useRef(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manualModelKeys = useRef<Set<string>>(new Set());

  // Fetch CLI model lists once so proposed models can be matched to the running agent (e.g. Claude -> Google).
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.listCliModels('claude-code').catch(() => ({ models: [] as CliModelOption[] })),
      api.listCliModels('antigravity').catch(() => ({ models: [] as CliModelOption[] })),
      api.listCliModels('codex').catch(() => ({ models: [] as CliModelOption[] })),
    ]).then(([claudeRes, agyRes, codexRes]) => {
      if (cancelled) return;
      setClaudeModels(claudeRes.models);
      setAntigravityModels(agyRes.models);
      setCodexModels(codexRes.models);
      const loaded: AvailableChainModels = {
        claudeModels: claudeRes.models,
        antigravityModels: agyRes.models,
        codexModels: codexRes.models,
        localModels,
      };
      setDrafts((prev) =>
        prev.map((d) =>
          manualModelKeys.current.has(d.key) || (!d.proposedModel && !(d.backend === 'antigravity' && d.proposedEffort && d.antigravityModel))
            ? d
            : applyProposalToDraft(d, loaded)
        )
      );
    });
    void api
      .getCheckCommand(source.workspaceId)
      .then((res) => {
        if (!cancelled && res.command && !verifyEditedRef.current) {
          setVerifyCommand(res.command);
        }
      })
      .catch(() => {});
    void api
      .listMcpServers()
      .then((res) => {
        if (!cancelled) setMcpServers(res.servers.map((s) => s.config));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ticked = drafts.filter((d) => d.selected && d.prompt.trim()).length;
  const warnings = useMemo(() => orderWarnings(drafts, allowParallel), [drafts, allowParallel]);
  const askWarning = hasAskJobs(drafts);
  const safetyWarnings = autonomyWarnings(drafts.filter((d) => d.selected), workspace, codexTransport);
  const webBrowsingMcps = useMemo(
    () => autoAllWebBrowsingMcpNames(drafts, mcpServers),
    [drafts, mcpServers]
  );
  const fallbackAgents = pickedFallbacks ?? defaultFallbackAgents(drafts[0]?.backend ?? source.backend);

  const patch = (key: string, change: Partial<JobDraft>) =>
    setDrafts((prev) =>
      prev.map((d) => {
        if (d.key !== key) return d;
        const next: JobDraft = { ...d, ...change };
        const touchedModel =
          'modelId' in change || 'claudeModel' in change || 'antigravityModel' in change || 'codexModel' in change;
        if (touchedModel) {
          manualModelKeys.current.add(key);
          if ('antigravityModel' in change && next.antigravityModel) {
            const embedded = classifyModel(next.antigravityModel).embeddedEffort;
            if (embedded) return { ...next, thinkingMode: embedded };
          }
          return next;
        }
        // When switching agent (or effort on Antigravity), re-map the plan's proposed model for that backend.
        if ('backend' in change && next.proposedModel) {
          manualModelKeys.current.delete(key);
          const resolved = resolveModelForBackend({
            backend: next.backend,
            proposedModel: next.proposedModel,
            effort: next.thinkingMode,
            ...availableModels,
          });
          if (resolved) {
            return { ...next, ...cliModelPatch(next.backend, resolved) };
          }
        } else if ('thinkingMode' in change && next.backend === 'antigravity') {
          const resolved =
            next.proposedModel && !manualModelKeys.current.has(key)
              ? resolveModelForBackend({
                  backend: 'antigravity',
                  proposedModel: next.proposedModel,
                  effort: next.thinkingMode,
                  ...availableModels,
                })
              : resolveAntigravityEffortVariant(
                  next.antigravityModel,
                  next.thinkingMode,
                  availableModels.antigravityModels ?? []
                );
          if (resolved) return { ...next, antigravityModel: resolved };
        }
        return next;
      })
    );

  const start = async () => {
    setSaving(true);
    setError(null);
    try {
      const { chain } = await api.createJobChain({
        sourceSessionId: source.id,
        title: title.trim() || undefined,
        autoResume,
        allowAgentFallback,
        fallbackAgents: allowAgentFallback ? fallbackAgents : undefined,
        allowParallel,
        allowSensitiveEdits,
        maxParallel: allowParallel ? maxParallel : undefined,
        verifyCommand: verifyEnabled && verifyCommand.trim() ? verifyCommand.trim() : undefined,
        maxVerifyRetries: verifyEnabled && verifyCommand.trim() ? maxVerifyRetries : undefined,
        startAfter: startAfter.length > 0 ? startAfter : undefined,
        ...deliveryInput(delivery),
        jobs: jobInputsFrom(drafts),
      });
      onCreated(chain);
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide chain-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>
            <ListOrdered size={15} /> Run as chain
          </h3>
          <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>
        <div className="modal-content scroll">
          {error && <div className="toast-banner error">{error}</div>}
          {planLink && (
            <p className="chain-plan-note">
              This chain is linked to <PlanBadge link={planLink} />
            </p>
          )}
          <p className="field-help">
            {allowParallel
              ? 'Each ticked job runs in its own new chat. Independent jobs run concurrently in isolated git worktrees and merge back automatically when they end with '
              : 'Each ticked job runs in its own new chat in this folder, one after another. The next job starts only when the previous one ends with '}
            <code>JOB DONE</code>
            {allowParallel ? '; otherwise the chain pauses.' : ' and its push worked; otherwise the chain pauses.'} Settings
            start from this chat (approval mode defaults to Auto-All).
          </p>
          <label className="chain-field">
            <span>Chain name</span>
            <input
              className="input-control"
              value={title}
              maxLength={120}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <div className="chain-job-list">
            {drafts.map((d, i) => {
              const open = openKey === d.key;
              return (
                <div key={d.key} className={`chain-job-row${d.selected ? '' : ' unticked'}`}>
                  <div className="chain-job-head">
                    <input
                      type="checkbox"
                      checked={d.selected}
                      aria-label={`Run job ${d.number}`}
                      onChange={(e) => patch(d.key, { selected: e.target.checked })}
                    />
                    <span className="chain-job-num">{d.number}</span>
                    <input
                      className="input-control chain-job-title"
                      value={d.title}
                      maxLength={120}
                      aria-label={`Job ${d.number} title`}
                      onChange={(e) => patch(d.key, { title: e.target.value })}
                    />
                    <button
                      type="button"
                      className="btn-icon btn-icon-sm"
                      title="Move up"
                      aria-label={`Move job ${d.number} up`}
                      disabled={i === 0}
                      onClick={() => setDrafts((prev) => moveDraft(prev, i, -1))}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn-icon btn-icon-sm"
                      title="Move down"
                      aria-label={`Move job ${d.number} down`}
                      disabled={i === drafts.length - 1}
                      onClick={() => setDrafts((prev) => moveDraft(prev, i, 1))}
                    >
                      <ArrowDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn-icon btn-icon-sm"
                      title={open ? 'Hide prompt and settings' : 'Edit prompt and settings'}
                      aria-label={open ? `Hide job ${d.number} prompt and settings` : `Edit job ${d.number} prompt and settings`}
                      onClick={() => setOpenKey(open ? null : d.key)}
                    >
                      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </button>
                  </div>
                  <div className="chain-job-meta">
                    {allowParallel ? (
                      <span className="chain-job-after" title="Jobs this job waits for before starting">
                        {d.after.length > 0 ? `after Job ${d.after.join(', ')}` : 'no dependencies (can start right away)'}
                      </span>
                    ) : (
                      d.afterNote && (
                        <span className="chain-job-after" title="Dependency note from the reply">
                          {d.afterNote}
                        </span>
                      )
                    )}
                    <span className="chain-job-summary">
                      {draftSummaryLabel(d, availableModels)}
                    </span>
                  </div>
                  {open && (
                    <div className="chain-job-body">
                      {allowParallel && drafts.length > 1 && (
                        <div className="chain-job-deps" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12 }}>
                          <span className="field-help" style={{ margin: 0 }}>Waits for:</span>
                          {drafts
                            .filter((other) => other.key !== d.key && other.selected)
                            .map((other) => {
                              const checked = d.after.includes(other.number);
                              return (
                                <label key={other.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      const nextAfter = e.target.checked
                                        ? [...d.after, other.number]
                                        : d.after.filter((n) => n !== other.number);
                                      patch(d.key, { after: nextAfter });
                                    }}
                                  />
                                  Job {other.number}
                                </label>
                              );
                            })}
                        </div>
                      )}
                      {(d.proposedModel || d.proposedEffort) && (
                        <div className="field-help">
                          Plan proposal:{' '}
                          {[
                            d.proposedModel ? `Model ${d.proposedModel}` : null,
                            d.proposedEffort ? `Effort ${d.proposedEffort === 'none' ? 'lowest' : d.proposedEffort}` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      )}
                      <JobSettingsEditor draft={d} localModels={localModels} onChange={(c) => patch(d.key, c)} />
                      <textarea
                        className="input-control chain-job-prompt"
                        value={d.prompt}
                        rows={Math.min(16, Math.max(4, d.prompt.split('\n').length + 1))}
                        aria-label={`Job ${d.number} prompt`}
                        onChange={(e) => patch(d.key, { prompt: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {askWarning && (
            <div className="chain-warning">
              <AlertTriangle size={13} /> A ticked job uses the <strong>Ask</strong> approval mode: the chain waits at
              every approval until you answer it in that job's chat. Antigravity, and Codex with its approval cards
              turned off, can&apos;t ask: their jobs are read-only instead.
            </div>
          )}
          {webBrowsingMcps.length > 0 && (
            <p className="field-help" role="note" style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '6px 0' }}>
              <Globe size={12} style={{ flexShrink: 0 }} />
              <span>
                Note: unattended <strong>auto-all</strong> jobs can browse external pages via {webBrowsingMcps.join(', ')}.
              </span>
            </p>
          )}
          {[...safetyWarnings, ...warnings].map((w) => (
            <div key={w} className="chain-warning">
              <AlertTriangle size={13} /> {w}
            </div>
          ))}
          {ahead.length > 0 && (
            <>
              <label className="chain-check">
                <input type="checkbox" checked={waitForChains} onChange={(e) => setWaitForChains(e.target.checked)} />
                Start after other chains finish
              </label>
              {waitForChains &&
                ahead.map(({ chain, ticked }) => (
                  <label key={chain.id} className="chain-check" style={{ marginLeft: 24 }}>
                    <input
                      type="checkbox"
                      checked={pickedAhead[chain.id] ?? ticked}
                      onChange={(e) => setPickedAhead((prev) => ({ ...prev, [chain.id]: e.target.checked }))}
                    />
                    {chain.title} ({chain.status}) <PlanBadge link={chain.planLink} />
                  </label>
                ))}
            </>
          )}
          {allowParallel && !alwaysPush && <p className="field-help">{ONE_AT_A_TIME_HINT}</p>}
          <label className="chain-check">
            <input type="checkbox" checked={allowParallel} onChange={(e) => setAllowParallel(e.target.checked)} />
            Run independent jobs in parallel (isolated git worktrees)
            {allowParallel && (
              <select
                className="input-control"
                style={{ width: 'auto', marginLeft: 8, padding: '2px 6px', fontSize: 12 }}
                aria-label="Maximum parallel jobs"
                value={maxParallel}
                onChange={(e) => setMaxParallel(Number(e.target.value))}
              >
                {[2, 3, 4, 6].map((n) => (
                  <option key={n} value={n}>
                    up to {n} at once
                  </option>
                ))}
              </select>
            )}
          </label>
          <label className="chain-check">
            <input type="checkbox" checked={autoResume} onChange={(e) => setAutoResume(e.target.checked)} />
            Resume by itself when a usage limit resets
          </label>
          <label className="chain-check" title={SENSITIVE_EDITS_HINT}>
            <input type="checkbox" checked={allowSensitiveEdits} onChange={(e) => setAllowSensitiveEdits(e.target.checked)} />
            {SENSITIVE_EDITS_LABEL}
          </label>
          <label className="chain-check">
            <input
              type="checkbox"
              checked={verifyEnabled}
              onChange={(e) => setVerifyEnabled(e.target.checked)}
            />
            Run verification command before advancing
          </label>
          {verifyEnabled && (
            <div className="chain-verify-fields" style={{ marginLeft: 24, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                className="input-control"
                style={{ flex: '1 1 220px', fontSize: 12 }}
                aria-label="Verification command"
                placeholder="e.g. pnpm typecheck && pnpm test"
                value={verifyCommand}
                onChange={(e) => {
                  verifyEditedRef.current = true;
                  setVerifyCommand(e.target.value);
                }}
              />
              <select
                className="select-control"
                style={{ width: 'auto', fontSize: 12 }}
                aria-label="Maximum verification retries"
                value={maxVerifyRetries}
                onChange={(e) => setMaxVerifyRetries(Number(e.target.value))}
              >
                {[0, 1, 2].map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? 'no retries' : `up to ${n} retr${n === 1 ? 'y' : 'ies'}`}
                  </option>
                ))}
              </select>
            </div>
          )}
          <DeliveryFields value={delivery} onChange={setDelivery} />
          <label className="chain-check">
            <input
              type="checkbox"
              checked={allowAgentFallback}
              onChange={(e) => setAllowAgentFallback(e.target.checked)}
            />
            Allow other agents to pick up jobs if the current agent runs out of quota
          </label>
          {allowAgentFallback && (
            <FallbackAgentsPicker value={fallbackAgents} localModels={localModels} onChange={setPickedFallbacks} />
          )}
          <ChainPreflightForecast
            sourceSessionId={source.id}
            drafts={drafts}
            allowParallel={allowParallel}
            maxParallel={maxParallel}
            autoResume={autoResume}
            allowAgentFallback={allowAgentFallback}
            fallbackAgents={fallbackAgents}
            startAfter={startAfter}
          />
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || ticked === 0}
            onClick={() => void start()}
          >
            {saving ? 'Starting…' : `${startAfter.length > 0 ? 'Queue' : 'Start'} chain (${ticked} job${ticked === 1 ? '' : 's'})`}
          </button>
        </div>
      </div>
    </div>
  );
};

// ── Chain panel ───────────────────────────────────────────────────────

export const JobChainPanel: React.FC<{
  chain: JobChain;
  /** All chains, to name what a queued one waits for. */
  chains: JobChain[];
  sessions: Session[];
  localModels: ModelInfo[];
  alwaysPush: boolean;
  onClose: () => void;
  onOpenChat: (sessionId: string) => void;
  onChanged: (chain: JobChain) => void;
}> = ({ chain, chains, sessions, localModels, alwaysPush, onClose, onOpenChat, onChanged }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const titles = useMemo(() => new Map(sessions.map((s) => [s.id, s.title])), [sessions]);
  const progress = chainProgress(chain);
  const finished = chain.status === 'done' || chain.status === 'cancelled';

  const run = async (fn: () => Promise<{ chain: JobChain }>) => {
    setBusy(true);
    setError(null);
    try {
      onChanged((await fn()).chain);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const jobEdit = useChainJobEdit(chain, run);

  const audit = async (fn: () => Promise<void>) => {
    setError(null);
    setCopied(false);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide chain-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <ListOrdered size={15} /> {chain.title}
          </h3>
          <PlanBadge link={chain.planLink} workspaceId={chain.workspaceId} onClick={onClose} />
          <span className={`chain-pill ${progress.tone}`} title={progress.title}>
            {progress.label}
          </span>
          <button type="button" className="btn-icon" onClick={onClose} title="Close" aria-label="Close">
            <X size={15} />
          </button>
        </div>
        <div className="modal-content scroll">
          {error && <div className="toast-banner error">{error}</div>}
          <ChainPrStatus chain={chain} />
          {chain.status === 'paused' && (
            <div className="chain-warning">
              <AlertTriangle size={13} />
              <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                Paused: {chain.pauseReason ? reasonLabel(chain.pauseReason) : 'paused'}
                {chain.pauseMessage ? (
                  <>
                    {' — '}
                    <LinkedText text={chain.pauseMessage} />
                  </>
                ) : null}
              </span>
            </div>
          )}
          {chain.status === 'queued' && (
            <div className="chain-warning">
              <AlertTriangle size={13} />{' '}
              {chainsAhead(chains, chain).length > 0
                ? `Queued: starts after ${chainsAhead(chains, chain)
                    .map((c) => `"${c.title}" (${c.status})`)
                    .join(', ')}.`
                : 'Queued: starts when the chats in this repo are done.'}
            </div>
          )}
          {chain.status === 'waiting' && (
            <div className="chain-warning">
              <AlertTriangle size={13} /> Waiting for an approval in the running job's chat.
            </div>
          )}
          {chain.status === 'running' && chain.waitingForChat && !chain.jobs.some((j) => j.status === 'running') && (
            <div className="chain-warning">
              <AlertTriangle size={13} /> Waiting for independent job in another chat to finish.
            </div>
          )}
          {chain.pauseRequested && chain.status !== 'paused' && (
            <p className="field-help">
              {chain.jobs.some((j) => j.status === 'paused' && j.reason !== 'user')
                ? 'A job paused; the chain will pause when the remaining running job ends, or click Pause to stop it now.'
                : 'Stopping running jobs and pausing the chain…'}
            </p>
          )}
          {chain.resumeAt && (
            <p className="field-help">
              The usage limit resets at <strong>{formatTime(chain.resumeAt)}</strong>.
            </p>
          )}
          {chain.verifyCommand && (
            <p className="field-help">
              Verify gate: <code>{chain.verifyCommand}</code> (up to {chain.maxVerifyRetries ?? 2} retr{(chain.maxVerifyRetries ?? 2) === 1 ? 'y' : 'ies'}).
            </p>
          )}
          {!finished && (
            <>
              {chain.allowParallel && !alwaysPush && <p className="field-help">{ONE_AT_A_TIME_HINT}</p>}
              <label className="chain-check">
                <input
                  type="checkbox"
                  checked={Boolean(chain.allowParallel)}
                  disabled={busy}
                  onChange={(e) => void run(() => api.updateJobChain(chain.id, { allowParallel: e.target.checked }))}
                />
                Run independent jobs in parallel (isolated git worktrees)
                {chain.allowParallel && (
                  <select
                    className="input-control"
                    style={{ width: 'auto', marginLeft: 8, padding: '2px 6px', fontSize: 12 }}
                    aria-label="Maximum parallel jobs"
                    disabled={busy}
                    value={chain.maxParallel ?? 3}
                    onChange={(e) => void run(() => api.updateJobChain(chain.id, { maxParallel: Number(e.target.value) }))}
                  >
                    {[2, 3, 4, 6].map((n) => (
                      <option key={n} value={n}>
                        up to {n} at once
                      </option>
                    ))}
                  </select>
                )}
              </label>
              <label className="chain-check" title={SENSITIVE_EDITS_HINT}>
                <input
                  type="checkbox"
                  checked={Boolean(chain.allowSensitiveEdits)}
                  disabled={busy}
                  onChange={(e) => void run(() => api.updateJobChain(chain.id, { allowSensitiveEdits: e.target.checked }))}
                />
                {SENSITIVE_EDITS_LABEL}
              </label>
              <label className="chain-check">
                <input
                  type="checkbox"
                  checked={chain.autoResume}
                  disabled={busy}
                  onChange={(e) => void run(() => api.updateJobChain(chain.id, { autoResume: e.target.checked }))}
                />
                Resume by itself when a usage limit resets
              </label>
              <label className="chain-check">
                <input
                  type="checkbox"
                  checked={chain.allowAgentFallback}
                  disabled={busy}
                  onChange={(e) => void run(() => api.updateJobChain(chain.id, fallbackPatch(chain, e.target.checked)))}
                />
                Allow other agents to pick up jobs if the current agent runs out of quota
              </label>
              {chain.allowAgentFallback && (
                <FallbackAgentsPicker
                  value={chain.fallbackAgents}
                  localModels={localModels}
                  disabled={busy}
                  onChange={(fallbackAgents) => void run(() => api.updateJobChain(chain.id, { fallbackAgents }))}
                />
              )}
            </>
          )}

          <ChainJobEditBar chain={chain} edit={jobEdit} busy={busy} />

          <div className="chain-job-list">
            {chain.jobs.map((job, i) => {
              const jobWaiting = heldBackJob(chain)?.id === job.id;
              const jobMessage =
                jobWaiting && !job.mergeConflict && !(job.verifyAttempts ?? 0)
                  ? `Waiting for another chat in this folder to finish before ${job.continueInChat ? 'resuming' : 'starting'}.`
                  : job.message;
              return (
              <div key={job.id} className={`chain-job-row status-${job.status}`}>
                <div className="chain-job-head">
                  <span className="chain-job-num">{i + 1}</span>
                  <span className="chain-job-title-text" title={job.prompt.slice(0, 400)}>
                    {job.title}
                  </span>
                  {job.dependsOn && job.dependsOn.length > 0 && (
                    <span className="chain-job-after" title="Waits for these jobs before starting">
                      after{' '}
                      {job.dependsOn
                        .map((depId) => {
                          const depIdx = chain.jobs.findIndex((other) => other.id === depId);
                          return depIdx >= 0 ? `#${depIdx + 1}` : null;
                        })
                        .filter(Boolean)
                        .join(', ')}
                    </span>
                  )}
                  {job.worktreeBranch && (
                    <span className="chain-job-after" title={`Isolated worktree branch: ${job.worktreeBranch}`}>
                      worktree
                    </span>
                  )}
                  <span className="chain-job-summary">{AGENT_LABELS[job.backend]}</span>
                  <span className={`chain-status ${jobWaiting ? 'waiting' : job.status}`}>
                    {job.status === 'running' && <Loader2 size={10} className="spin" />}
                    {jobStatusLabel(job, jobWaiting)}
                  </span>
                  {job.commitSha && <code className="chain-commit">{job.commitSha.slice(0, 7)}</code>}
                  {job.sessionId && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      title={titles.get(job.sessionId) ? `Open “${titles.get(job.sessionId)}”` : 'The chat was deleted'}
                      disabled={!titles.has(job.sessionId)}
                      onClick={() => onOpenChat(job.sessionId!)}
                    >
                      <ExternalLink size={11} /> Chat
                    </button>
                  )}
                  {canResumeFrom(chain, job) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      disabled={busy}
                      title={
                        i === chain.jobs.findIndex((j) => j.status !== 'done' && j.status !== 'skipped')
                          ? 'Resume the chain from this job'
                          : 'Resume from this job (unfinished jobs above it are skipped)'
                      }
                      onClick={() => void run(() => api.resumeJobChain(chain.id, { fromJobId: job.id }))}
                    >
                      <Play size={11} /> Resume from here
                    </button>
                  )}
                  {chain.status === 'paused' && job.status === 'paused' && job.sessionId && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      disabled={busy}
                      title="Run this job again from the start in a new chat"
                      onClick={() => void run(() => api.resumeJobChain(chain.id, { fromJobId: job.id, fresh: true }))}
                    >
                      <RotateCcw size={11} /> New chat
                    </button>
                  )}
                </div>
                {jobMessage && <div className="chain-job-message">{jobMessage}</div>}
                {jobEdit.editing && isUnstartedJob(job) && (
                  <JobSettingsEditor
                    draft={jobEdit.draft(job)}
                    localModels={localModels}
                    onChange={(change) => jobEdit.patch(job.id, change)}
                    hideApproval
                  />
                )}
              </div>
              );
            })}
          </div>
        </div>
        <div className="modal-footer" style={{ flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-secondary"
            title="Download this chain's audit log as JSON with a SHA-256 manifest"
            onClick={() => void audit(() => downloadAuditBundle({ chainId: chain.id }))}
          >
            <Download size={12} /> Export audit bundle
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ marginRight: 'auto' }}
            title="Copy a Markdown audit summary for a pull request or CI"
            onClick={() =>
              void audit(async () => {
                await copyAuditSummary({ chainId: chain.id });
                setCopied(true);
              })
            }
          >
            <Copy size={12} /> {copied ? 'Summary copied' : 'Copy audit summary'}
          </button>
          {!finished && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={async () => {
                const text =
                  chain.status === 'queued'
                    ? 'Cancel this queued chain? Its jobs will not run.'
                    : 'Cancel this chain? A running job is stopped; pending jobs will not run.';
                const released = releasedChainsWarning(chains, chain);
                const ok = await confirmDialog(released ? `${text} ${released}` : text, {
                  confirmLabel: 'Cancel chain',
                  danger: true,
                });
                if (ok) void run(() => api.cancelJobChain(chain.id));
              }}
            >
              <Square size={12} /> Cancel chain
            </button>
          )}
          {(chain.status === 'running' || chain.status === 'waiting') && (() => {
            const waitingForSibling = chain.pauseRequested && chain.jobs.some((j) => j.status === 'paused' && j.reason !== 'user');
            const stoppingNow = chain.pauseRequested && !waitingForSibling;
            return (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || stoppingNow}
                title="Stop running jobs and pause the chain (can resume later)"
                onClick={() => void run(() => api.pauseJobChain(chain.id))}
              >
                <Pause size={12} /> {stoppingNow ? 'Pausing…' : 'Pause'}
              </button>
            );
          })()}
          {chain.status === 'queued' && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              title="Stop waiting for the other chains"
              onClick={() => void run(() => api.updateJobChain(chain.id, { startAfter: [] }))}
            >
              <Play size={12} /> Start now
            </button>
          )}
          {chain.status === 'paused' && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void run(() => api.resumeJobChain(chain.id))}
            >
              <Play size={12} /> Resume
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};

// ── Summary note in the source chat ───────────────────────────────────

export const ChainNoteCard: React.FC<{
  message: StoredMessage;
  chain: JobChain | undefined;
  onOpenChain: (chainId: string) => void;
  chainId: string;
}> = ({ message, chain, onOpenChain, chainId }) => {
  // The note is a static snapshot; only a hint (not the table) reflects the live chain.
  const movedOn = chain ? chainMovedOnSinceNote(chain, message.createdAt) : false;
  return (
    <div className="chain-note-card">
      <div className="chain-note-head">
        <ListOrdered size={14} />
        <span>Job chain summary</span>
        <PlanBadge link={chain?.planLink} workspaceId={chain?.workspaceId} />
        <span className="chain-note-time" title="This summary does not update; open the chain for its live status">
          snapshot at {formatTime(message.createdAt)}
        </span>
        {chain && (
          <button type="button" className="btn btn-secondary btn-xs" onClick={() => onOpenChain(chainId)}>
            Open chain
          </button>
        )}
      </div>
      <div className="markdown-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          urlTransform={chatMarkdownUrlTransform}
          components={{
            img: ({ src, alt }) => <ChatImage src={src} alt={alt} />,
            a: ({ href, title, children }) => (
              <ChatLink href={href} title={title}>
                {children}
              </ChatLink>
            ),
          }}
        >
          {message.content}
        </ReactMarkdown>
      </div>
      {chain && <ChainPrStatus chain={chain} />}
      {chain && movedOn && (
        <div className="chain-note-moved">
          The chain has changed since this snapshot. Now: {chainProgress(chain).title}.
        </div>
      )}
    </div>
  );
};

// ── Delete job chain confirmation modal ───────────────────────────────

export const DeleteJobChainDialog: React.FC<{
  chain: JobChain;
  childChatCount: number;
  /** Queued chains that start once this one is gone. */
  releaseWarning: string | null;
  onClose: () => void;
  onConfirm: (deleteChats: boolean) => Promise<void>;
}> = ({ chain, childChatCount, releaseWarning, onClose, onConfirm }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = chain.status === 'running' || chain.status === 'waiting';

  const run = async (deleteChats: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(deleteChats);
    } catch (err) {
      setError((err as Error).message || 'Could not delete the job chain.');
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div
        className="modal-card chain-dialog chain-delete-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Delete job chain"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>
            <AlertTriangle size={16} /> Delete job chain?
          </h3>
          <button
            type="button"
            className="btn-icon"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="chain-delete-summary">
            Are you sure you want to delete <strong>{chain.title}</strong>?
          </p>
          {active && (
            <div className="chain-warn">
              <AlertTriangle size={14} />
              <span>
                This chain is currently {chain.status}. Deleting it will stop any running jobs and remove temporary
                worktrees.
              </span>
            </div>
          )}
          {releaseWarning && (
            <div className="chain-warn">
              <AlertTriangle size={14} />
              <span>{releaseWarning}</span>
            </div>
          )}
          {childChatCount > 0 ? (
            <p className="chain-delete-hint">
              This chain has {childChatCount} child job {childChatCount === 1 ? 'chat' : 'chats'}. You can delete the
              chain together with its child job chats, or delete only the chain and keep those chats as independent
              chats in the sidebar.
            </p>
          ) : (
            <p className="chain-delete-hint">
              This chain has no child job chats remaining. Deleting it removes the chain title from the sidebar.
            </p>
          )}
          {error && <div className="chain-error">{error}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          {childChatCount > 0 ? (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                title="Remove the chain and keep its child job chats as independent chats"
                onClick={() => void run(false)}
              >
                Delete chain only
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                title="Delete the chain and all of its child job chats"
                onClick={() => void run(true)}
              >
                <Trash2 size={12} /> Delete chain &amp; {childChatCount === 1 ? 'chat' : 'chats'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => void run(false)}
            >
              <Trash2 size={12} /> Delete chain
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
