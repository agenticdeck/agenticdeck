import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, FileText, RefreshCw } from 'lucide-react';
import type { PlanPhaseAction, ProjectPlanDetail } from '../../../core/src/plans/views';
import { api } from '../api';
import { onPlanChanged, selectPlan, type PlanTarget } from '../utils/plan-nav';
import { projectPlanApi } from '../utils/project-plan-api';
import { gitNotice, isUncommitted, phaseStart, planChainSignature } from '../utils/project-plans';
import { PlanChatLinks, PlanPhaseCard } from './PlanPhaseCard';
import type { PlansPanelProps } from './PlansPanel';
import { StartPhaseForm } from './PlanStartForms';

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

  const review = async (jobList: { sessionId: string; messageId: string }) => {
    setActionError(null);
    try {
      await onReviewJobs(jobList);
    } catch (err) {
      setActionError(errorText(err));
    }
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
        <button type="button" className="btn-secondary dash-btn" onClick={() => setReload((n) => n + 1)}>
          <RefreshCw size={12} /> Refresh
        </button>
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

          <div className="plan-links">
            <button type="button" className="btn-secondary dash-btn" aria-expanded={showFile} onClick={() => setShowFile((v) => !v)}>
              <FileText size={12} /> {showFile ? 'Hide file' : 'Show file'}
            </button>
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
                onAction={(action) => void act(phase.id, action)}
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
        </>
      )}
    </div>
  );
};
