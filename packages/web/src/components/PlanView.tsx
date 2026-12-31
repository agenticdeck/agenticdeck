import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, FileText, GitPullRequest } from 'lucide-react';
import { PlanRefreshButton } from './PlanRefreshButton';
import type {
  PlanPhaseAction,
  ProjectPlanDetail,
  ProjectPlanRunAgent,
  ProjectPlanRunChainOptions,
  ProjectPlanSettings,
} from '../../../core/src/plans/views';
import { api } from '../api';
import { confirmDialog } from '../utils/app-dialog';
import { jobDefaultsFrom } from '../utils/job-chains';
import { onPlanChanged, selectPlan, type PlanTarget } from '../utils/plan-nav';
import { projectPlanApi, type NeedsYouAction } from '../utils/project-plan-api';
import {
  canUndoPhase,
  formatNeedsYouGateReason,
  gitNotice,
  isUncommitted,
  phaseStart,
  planChainSignature,
  proposalSuggestTarget,
  visibleProposals,
} from '../utils/project-plans';
import { PlanHandsOffBar } from './PlanHandsOffBar';
import { PlanChatLinks, PlanPhaseCard } from './PlanPhaseCard';
import { PlanPhaseReportModal } from './PlanPhaseReportModal';
import type { PlansPanelProps } from './PlansPanel';
import { StartPhaseForm } from './PlanStartForms';
import { PlanUpdateProposalCard } from './PlanUpdateProposalCard';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** One plan: its phases, parse errors, file and the Mark as done / Skip / Reopen actions. */
export const PlanView: React.FC<PlansPanelProps & { target: PlanTarget }> = ({
  target,
  workspaces,
  jobChains,
  sessionIds,
  refreshKey,
  onOpenChat,
  onOpenChain,
  source,
  localModels,
  onChatStarted,
  onReviewJobs,
}) => {
  /** The phase whose Start form is open. */
  const [starting, setStarting] = useState<string | null>(null);
  const { workspaceId, slug, phaseId } = target;
  const [plan, setPlan] = useState<ProjectPlanDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<ReturnType<typeof gitNotice> | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncommitted, setUncommitted] = useState(false);
  const [reload, setReload] = useState(0);
  const [showFile, setShowFile] = useState(false);
  const [fileLine, setFileLine] = useState<{ line: number } | null>(null);
  const [reportPhase, setReportPhase] = useState<{ id: string; title: string } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const request = useRef(0);
  const movedTo = useRef<PlanTarget | null>(null);
  const chains = planChainSignature(jobChains, workspaceId, slug);

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const res = await projectPlanApi.get(workspaceId, slug);
      if (id !== request.current) return;
      setPlan(res.plan);
      setLoadError(null);
      return res.plan;
    } catch (err) {
      if (id !== request.current) return;
      setLoadError(errorText(err));
    }
  }, [workspaceId, slug]);

  useEffect(() => {
    void load();
  }, [load, chains, refreshKey, reload]);

  useEffect(
    () =>
      onPlanChanged((event) => {
        if (event.workspaceId !== workspaceId || event.slug !== slug) return;
        if (!event.plan) {
          request.current++;
          setPlan(null);
          setLoadError('This plan file is gone.');
          return;
        }
        setReload((n) => n + 1);
      }),
    [workspaceId, slug]
  );

  // Asked again whenever the plan is reread: a finished turn may have committed the file
  useEffect(() => {
    if (!plan) return;
    let cancelled = false;
    api
      .getGitStatus(workspaceId)
      .then(({ status }) => {
        if (!cancelled) setUncommitted(status.isRepo && isUncommitted(status.files, plan.path));
      })
      .catch(() => {
        // Unknown: claim nothing
        if (!cancelled) setUncommitted(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, plan]);

  // Move to the badge's phase, or the heading, once per request to open
  const ready = plan !== null || loadError !== null;
  useEffect(() => {
    if (!ready || movedTo.current === target) return;
    movedTo.current = target;
    const phase = phaseId ? rootRef.current?.querySelector<HTMLElement>(`[data-phase="${CSS.escape(phaseId)}"]`) : null;
    const to = phase ?? rootRef.current?.querySelector<HTMLElement>('[data-plan-heading]');
    to?.focus({ preventScroll: true });
    to?.scrollIntoView({ block: 'nearest' });
  }, [ready, target, phaseId]);

  useEffect(() => {
    if (!fileLine || !showFile) return;
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-line="${fileLine.line}"]`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'center' });
  }, [fileLine, showFile]);

  const act = async (id: string, action: PlanPhaseAction) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.setPhase(workspaceId, slug, id, action, plan.revision);
      request.current++;
      setPlan(res.plan);
      setNotice(gitNotice(res.git));
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const runPlanMutation = async (fn: () => Promise<{ plan: ProjectPlanDetail }>, successText?: string) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await fn();
      request.current++;
      setPlan(res.plan);
      if (successText) setNotice({ tone: 'success', text: successText });
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const updateSettings = (patch: Partial<ProjectPlanSettings>) =>
    runPlanMutation(() => projectPlanApi.updateSettings(workspaceId, slug, patch));

  const approveCommands = (id: string, commands: string[]) =>
    runPlanMutation(
      () => projectPlanApi.approveCommands(workspaceId, slug, id, commands),
      `Approved ${commands.length} auto command${commands.length === 1 ? '' : 's'} for ${id}.`
    );

  const startReview = (id: string) =>
    runPlanMutation(() => projectPlanApi.startReview(workspaceId, slug, id));

  const cancelReview = (id: string) =>
    runPlanMutation(() => projectPlanApi.cancelReview(workspaceId, slug, id));

  const answerNeedsYou = async (itemId: string, action: NeedsYouAction, note?: string) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.answerNeedsYou(workspaceId, slug, itemId, action, note);
      request.current++;
      setPlan(res.plan);
      if (res.chain) {
        setNotice({ tone: 'success', text: `Created fix chain "${res.chain.title}".` });
      }
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const startHandsOff = async (body: {
    agent: ProjectPlanRunAgent;
    chainOptions?: ProjectPlanRunChainOptions;
  }) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.startHandsOff(workspaceId, slug, body);
      request.current++;
      setPlan(res.plan);
      setNotice({ tone: 'success', text: 'Hands-off plan run started.' });
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const stopHandsOff = async () => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.stopHandsOff(workspaceId, slug, 'Stopped from Plans tab.');
      request.current++;
      setPlan(res.plan);
      setNotice({ tone: 'warn', text: 'Hands-off plan run stopped.' });
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const suggestUpdates = async (afterPhaseId: string) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const defaults = jobDefaultsFrom(source);
      const model = {
        lmstudio: defaults.modelId,
        'claude-code': defaults.claudeModel,
        antigravity: defaults.antigravityModel,
        codex: defaults.codexModel,
      }[defaults.backend];
      const res = await projectPlanApi.requestProposal(workspaceId, slug, {
        afterPhaseId,
        agent: {
          backend: defaults.backend,
          model,
          effort: defaults.thinkingMode === 'default' ? null : defaults.thinkingMode,
        },
      });
      request.current++;
      setPlan(res.plan);
      if (res.proposal?.status === 'invalid') {
        setActionError(res.rejectionReason || res.proposal.error || 'Proposed plan update was rejected as invalid.');
      } else if (res.hasChanges && res.proposal) {
        setNotice({ tone: 'warn', text: 'Plan update proposed below. Review the diff before accepting.' });
      } else {
        setNotice({ tone: 'success', text: 'No updates suggested for the remaining unstarted phases.' });
      }
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const acceptProposal = async (proposalId: string) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.acceptProposal(workspaceId, slug, proposalId, plan.revision);
      request.current++;
      setPlan(res.plan);
      setNotice(gitNotice(res.git));
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const rejectProposal = async (proposalId: string) => {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.rejectProposal(workspaceId, slug, proposalId);
      request.current++;
      setPlan(res.plan);
      setNotice({ tone: 'success', text: 'Plan update proposal dismissed.' });
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const undoPhase = async (id: string, title: string) => {
    if (!plan || busy) return;
    const confirmed = await confirmDialog(
      `Undo ${id}: ${title}?\n\nThis creates new revert commits without rewriting git history and reopens ${id}. If a conflict occurs, Undo aborts cleanly and leaves the repository unchanged.`,
      { confirmLabel: 'Undo phase', danger: true }
    );
    if (!confirmed) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await projectPlanApi.undoPhase(workspaceId, slug, id, plan.revision);
      request.current++;
      setPlan(res.plan);
      if (res.result.ok) {
        const shas = res.result.revertCommitShas.map((s) => s.slice(0, 7)).join(', ');
        setNotice({
          tone: 'success',
          text: `${res.result.message}${shas ? ` (revert commits: ${shas})` : ''}`,
        });
      } else {
        const conflicts =
          res.result.conflicts.length > 0
            ? ` Conflicts: ${res.result.conflicts.map((c) => `${c.path} (${c.reason})`).join('; ')}`
            : '';
        setActionError(
          `${res.result.message}${conflicts}${res.result.unchanged ? ' Nothing in git was changed.' : ''}`
        );
      }
    } catch (err) {
      setActionError(errorText(err));
      await load();
    } finally {
      setBusy(false);
    }
  };

  const review = async (jobList: { sessionId: string; messageId: string }) => {
    setActionError(null);
    try {
      await onReviewJobs(jobList);
    } catch (err) {
      setActionError(errorText(err));
    }
  };

  const refresh = async () => {
    const before = JSON.stringify(plan);
    const next = await load();
    return next ? JSON.stringify(next) !== before : null;
  };

  const folder = workspaces.find((w) => w.id === workspaceId)?.name;
  const openLine = (line: number) => {
    setShowFile(true);
    setFileLine({ line });
  };

  return (
    <div className="plans-panel" ref={rootRef}>
      <div className="plans-toolbar">
        <button type="button" className="btn-secondary dash-btn" onClick={() => selectPlan(null)}>
          <ArrowLeft size={12} /> All plans
        </button>
        <PlanRefreshButton onRefresh={refresh} />
      </div>

      <h3 className="plan-title" data-plan-heading tabIndex={-1}>
        {plan?.title ?? slug}
      </h3>
      <div className="plans-hint">
        {folder ? `${folder} · ` : ''}
        {plan?.path ?? `docs/plans/${slug}.md`}
      </div>

      {loadError && (
        <div className="toast-banner error" role="alert">
          {loadError}
        </div>
      )}
      {!plan && !loadError && <div className="activity-empty">Loading plan…</div>}

      {plan && (
        <>
          {uncommitted && (
            <div className="toast-banner warn" role="status">
              {plan.path} has uncommitted changes. Chain jobs in separate worktrees don't see them.
            </div>
          )}
          {notice && (
            <div className={`toast-banner ${notice.tone}`} role="status">
              {notice.text}
            </div>
          )}
          {actionError && (
            <div className="toast-banner error" role="alert">
              {actionError}
            </div>
          )}

          {plan.errors.length > 0 && (
            <section className="plan-errors" aria-label="Errors in the plan file">
              <strong>This plan has errors, so no phase can start until they are fixed.</strong>
              <ul>
                {plan.errors.map((error) => (
                  <li key={`${error.code}-${error.line}-${error.message}`}>
                    <button type="button" className="plan-line-link" onClick={() => openLine(error.line)}>
                      Line {error.line}
                    </button>
                    {error.message}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {plan.intro && <p className="plan-text">{plan.intro}</p>}

          {plan.nextPhaseGate?.blocked && (
            <div className="toast-banner warn" role="status">
              Next phase is held back: {formatNeedsYouGateReason(plan.nextPhaseGate)}
            </div>
          )}

          <PlanHandsOffBar
            plan={plan}
            source={source}
            localModels={localModels}
            busy={busy}
            onStart={startHandsOff}
            onStop={stopHandsOff}
          />

          {plan.settings && (
            <div className="plan-settings-bar" role="region" aria-label="Plan review and hands-off settings">
              <label className="plan-setting-check">
                <input
                  type="checkbox"
                  checked={plan.settings.testerEnabled}
                  disabled={busy}
                  onChange={(e) => void updateSettings({ testerEnabled: e.target.checked })}
                />
                <span>
                  Run optional tester in throwaway worktree
                  <span className="plans-hint"> (changes are discarded after the check)</span>
                </span>
              </label>
              <label className="plan-setting-check">
                <input
                  type="checkbox"
                  checked={plan.settings.proposePlanUpdates ?? true}
                  disabled={busy}
                  onChange={(e) => void updateSettings({ proposePlanUpdates: e.target.checked })}
                />
                <span>Check for plan updates between phases</span>
              </label>
              <label className="plan-setting-number">
                <span>Hold next phase when waiting items exceed</span>
                <input
                  type="number"
                  className="input plan-threshold-input"
                  min={1}
                  step={1}
                  disabled={busy}
                  value={plan.settings.needsYouThreshold}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      void updateSettings({ needsYouThreshold: parsed });
                    }
                  }}
                />
              </label>
              <label className="plan-setting-number">
                <span>Max jobs per plan</span>
                <input
                  type="number"
                  className="input plan-threshold-input"
                  min={1}
                  step={1}
                  disabled={busy}
                  value={plan.settings.maxJobs ?? 40}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      void updateSettings({ maxJobs: parsed });
                    }
                  }}
                />
              </label>
              <label className="plan-setting-number">
                <span>Max running time (min)</span>
                <input
                  type="number"
                  className="input plan-threshold-input"
                  min={1}
                  step={1}
                  disabled={busy}
                  value={plan.settings.maxRunningMinutes ?? 240}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      void updateSettings({ maxRunningMinutes: parsed });
                    }
                  }}
                />
              </label>
            </div>
          )}

          {visibleProposals(plan.proposals).map((proposal) => (
            <PlanUpdateProposalCard
              key={proposal.id}
              proposal={proposal}
              busy={busy}
              onAccept={(proposalId) => void acceptProposal(proposalId)}
              onReject={(proposalId) => void rejectProposal(proposalId)}
            />
          ))}

          <div className="plan-links">
            <button type="button" className="btn-secondary dash-btn" aria-expanded={showFile} onClick={() => setShowFile((v) => !v)}>
              <FileText size={12} /> {showFile ? 'Hide file' : 'Show file'}
            </button>
            {(() => {
              const suggestAfter = proposalSuggestTarget(plan);
              if (!suggestAfter) return null;
              return (
                <button
                  type="button"
                  className="btn-secondary dash-btn"
                  disabled={busy || plan.run?.status === 'running'}
                  onClick={() => void suggestUpdates(suggestAfter)}
                >
                  <GitPullRequest size={12} /> Suggest plan updates
                </button>
              );
            })()}
            <PlanChatLinks label="Drafting chats:" chats={plan.draftChats} sessionIds={sessionIds} onOpenChat={onOpenChat} />
          </div>

          {showFile && (
            <div className="plan-file" role="region" aria-label={plan.path} tabIndex={0}>
              {plan.content.split(/\r?\n/).map((text, i) => (
                <div key={i} data-line={i + 1} tabIndex={-1} className={fileLine?.line === i + 1 ? 'marked' : undefined}>
                  <span className="plan-file-number">{i + 1}</span>
                  <span>{text}</span>
                </div>
              ))}
            </div>
          )}

          <ol className="plan-phases">
            {plan.phases.map((phase, i) => (
              <PlanPhaseCard
                // A file with errors may repeat an id
                key={`${phase.id}-${i}`}
                phase={phase}
                jobChains={jobChains}
                sessionIds={sessionIds}
                busy={busy}
                canUndo={canUndoPhase(plan, phase)}
                onAction={(action) => void act(phase.id, action)}
                onOpenReport={() => setReportPhase({ id: phase.id, title: phase.title })}
                onUndo={() => void undoPhase(phase.id, phase.title)}
                onApproveCommands={(commands) => void approveCommands(phase.id, commands)}
                onStartReview={() => void startReview(phase.id)}
                onCancelReview={() => void cancelReview(phase.id)}
                onAnswerNeedsYou={(itemId, action, note) => void answerNeedsYou(itemId, action, note)}
                onOpenChat={onOpenChat}
                onOpenChain={onOpenChain}
                start={phaseStart(plan, i)}
                onStart={() => setStarting((id) => (id === phase.id ? null : phase.id))}
                onReview={() => phase.jobList && void review(phase.jobList)}
                startForm={
                  starting === phase.id && phaseStart(plan, i).start && !phaseStart(plan, i).start!.disabled ? (
                    <StartPhaseForm
                      workspaceId={workspaceId}
                      slug={slug}
                      phaseId={phase.id}
                      source={source}
                      localModels={localModels}
                      onStarted={onChatStarted}
                      onCancel={() => setStarting(null)}
                    />
                  ) : null
                }
              />
            ))}
          </ol>

          {reportPhase && (
            <PlanPhaseReportModal
              workspaceId={workspaceId}
              slug={slug}
              phaseId={reportPhase.id}
              phaseTitle={reportPhase.title}
              onClose={() => setReportPhase(null)}
            />
          )}
        </>
      )}
    </div>
  );
};
