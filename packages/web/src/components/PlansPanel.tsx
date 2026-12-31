import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessageSquare, Plus } from 'lucide-react';
import { PlanRefreshButton } from './PlanRefreshButton';
import type { PlanChatRef, ProjectPlanSummary } from '../../../core/src/plans/views';
import type { JobChain, Session, Workspace } from '../types';
import { getSelectedPlan, onPlanChanged, onPlanSelected, selectPlan } from '../utils/plan-nav';
import { projectPlanApi } from '../utils/project-plan-api';
import { applyPlanEvent, planProgress } from '../utils/project-plans';
import { NewPlanForm, type PlanAgentProps } from './PlanStartForms';
import { PlanView } from './PlanView';
import '../styles/plans.css';

export interface PlansPanelProps extends PlanAgentProps {
  workspaces: Workspace[];
  jobChains: JobChain[];
  /** Chats that can be opened. */
  sessionIds: Set<string>;
  /** Bumped by the app on every `session_status` event, so an open plan refetches. */
  refreshKey: number;
  onOpenChat: (sessionId: string) => void;
  onOpenChain: (chainId: string) => void;
  /** A plan chat was just created and its turn started: show it. */
  onChatStarted: (session: Session) => void;
  /** Open Run as chain with the job list in this message. */
  onReviewJobs: (jobList: { sessionId: string; messageId: string }) => Promise<void>;
}

interface FolderPlans {
  plans: ProjectPlanSummary[];
  drafts: PlanChatRef[];
  error?: string;
}

/** Plans tab: the plan list of every folder, or one plan. */
export const PlansPanel: React.FC<PlansPanelProps> = (props) => {
  const target = useSyncExternalStore(onPlanSelected, getSelectedPlan);
  // Focus returns to this row when the user goes back
  const lastOpened = useRef<string | null>(null);

  if (target) {
    lastOpened.current = `${target.workspaceId}/${target.slug}`;
    return <PlanView key={lastOpened.current} {...props} target={target} />;
  }
  return <PlanList {...props} focusKey={lastOpened.current} />;
};

const PlanList: React.FC<PlansPanelProps & { focusKey: string | null }> = ({
  workspaces,
  sessionIds,
  refreshKey,
  onOpenChat,
  focusKey,
  source,
  localModels,
  onChatStarted,
}) => {
  const [creating, setCreating] = useState(false);
  const [folders, setFolders] = useState<Record<string, FolderPlans> | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const focused = useRef(false);
  const ids = workspaces.map((w) => w.id).join(',');

  const request = useRef(0);

  const load = useCallback(async () => {
    const run = ++request.current;
    const entries = await Promise.all(
      (ids ? ids.split(',') : []).map(async (id): Promise<[string, FolderPlans]> => {
        try {
          return [id, await projectPlanApi.list(id)];
        } catch (err) {
          return [id, { plans: [], drafts: [], error: err instanceof Error ? err.message : String(err) }];
        }
      })
    );
    if (run !== request.current) return null;
    const next = Object.fromEntries(entries);
    setFolders(next);
    return next;
  }, [ids]);

  // Also picks up files changed by hand or a pull. `refreshKey`: a turn may have added a drafting chat or a plan
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(
    () =>
      onPlanChanged((event) =>
        setFolders((prev) => {
          const folder = prev?.[event.workspaceId];
          return folder ? { ...prev, [event.workspaceId]: { ...folder, plans: applyPlanEvent(folder.plans, event) } } : prev;
        })
      ),
    []
  );

  useEffect(() => {
    if (!folders || focused.current || !focusKey) return;
    focused.current = true;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-plan="${CSS.escape(focusKey)}"]`)?.focus();
  }, [folders, focusKey]);

  if (!folders) return <div className="activity-empty">Loading plans…</div>;

  const refresh = async () => {
    const before = JSON.stringify(folders);
    const next = await load();
    if (!next || Object.values(next).some((f) => f.error)) return null;
    return JSON.stringify(next) !== before;
  };

  const shown = workspaces.filter((w) => {
    const f = folders[w.id];
    return f && (f.plans.length > 0 || f.drafts.length > 0 || f.error);
  });

  return (
    <div className="plans-panel" ref={listRef}>
      <div className="plans-toolbar">
        <span className="plans-hint">
          A plan is a Markdown file in a folder's <code>docs/plans/</code>.
        </span>
        <button
          type="button"
          className="btn-secondary dash-btn"
          aria-expanded={creating}
          disabled={workspaces.length === 0}
          onClick={() => setCreating((v) => !v)}
        >
          <Plus size={12} /> New plan
        </button>
        <PlanRefreshButton onRefresh={refresh} />
      </div>
      {creating && (
        <NewPlanForm
          workspaces={workspaces}
          source={source}
          localModels={localModels}
          onStarted={onChatStarted}
          onCancel={() => setCreating(false)}
        />
      )}
      {shown.length === 0 && <div className="activity-empty">No plans yet.</div>}
      {shown.map((w) => {
        const { plans, drafts, error } = folders[w.id]!;
        return (
          <section key={w.id} aria-label={`Plans in ${w.name}`}>
            <h4 className="plans-folder">{w.name}</h4>
            {error && <div className="toast-banner error">{error}</div>}
            <ul className="plans-list">
              {plans.map((plan) => (
                <li key={plan.slug}>
                  <button
                    type="button"
                    className="plans-row"
                    data-plan={`${w.id}/${plan.slug}`}
                    onClick={() => selectPlan({ workspaceId: w.id, slug: plan.slug })}
                  >
                    <span className="plans-row-title">{plan.title}</span>
                    <span className="plans-row-detail">{plan.problem ?? planProgress(plan)}</span>
                    <span className="plans-row-path">{plan.path}</span>
                    {plan.errors.length > 0 && (
                      <span className="plan-state attention">
                        {plan.errors.length} {plan.errors.length === 1 ? 'error' : 'errors'}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            {drafts.length > 0 && (
              <div className="plan-links">
                <span className="plans-hint">Not saved yet:</span>
                {drafts.map((chat) => (
                  <button
                    key={chat.sessionId}
                    type="button"
                    className="btn-secondary dash-btn"
                    disabled={!sessionIds.has(chat.sessionId)}
                    onClick={() => onOpenChat(chat.sessionId)}
                  >
                    <MessageSquare size={12} /> {chat.title}
                  </button>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
};
