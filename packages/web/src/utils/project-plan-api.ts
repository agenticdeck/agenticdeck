/** The daemon's plan routes. */
import { request } from '../api';
import type {
  ApprovedPlanCommand,
  NeedsYouItem,
  PhaseReport,
  PhaseReviewRun,
  PhaseUndoResult,
  PlanAttentionSummary,
  PlanChatRef,
  PlanGitResult,
  PlanPhaseAction,
  ProjectPlanChatView,
  ProjectPlanDetail,
  ProjectPlanRun,
  ProjectPlanRunAgent,
  ProjectPlanRunChainOptions,
  ProjectPlanSettings,
  ProjectPlanSummary,
  ProjectPlanUpdateProposal,
} from '../../../core/src/plans/views';
import type { JobChain, Session, SessionBackend, ThinkingMode } from '../types';

export type NeedsYouAction = 'pass' | 'fail' | 'later';

/** Which agent, model and effort a plan chat uses. */
export interface PlanChatAgent {
  backend: SessionBackend;
  model: string | null;
  effort: ThinkingMode | null;
}

const base = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/project-plans`;
const one = (workspaceId: string, slug: string) => `${base(workspaceId)}/${encodeURIComponent(slug)}`;

export const projectPlanApi = {
  /** Cross-workspace "Needs attention" summaries for plans. */
  attention: () => request<{ attention: PlanAttentionSummary[] }>('/api/project-plans/attention'),
  /** `drafts`: drafting chats whose plan isn't saved yet. */
  list: (workspaceId: string) => request<{ plans: ProjectPlanSummary[]; drafts: PlanChatRef[] }>(base(workspaceId)),
  get: (workspaceId: string, slug: string) => request<{ plan: ProjectPlanDetail }>(one(workspaceId, slug)),
  /** Updates per-plan review settings (tester toggle, Needs You threshold). */
  updateSettings: (workspaceId: string, slug: string, patch: Partial<ProjectPlanSettings>) =>
    request<{ settings: ProjectPlanSettings; plan: ProjectPlanDetail }>(`${one(workspaceId, slug)}/settings`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  /** Opens the drafting chat of a new plan. */
  draft: (workspaceId: string, body: { goal?: string; document?: string } & PlanChatAgent) =>
    request<{ session: Session; turnId: string }>(`${base(workspaceId)}/draft`, { method: 'POST', body: JSON.stringify(body) }),
  /** Opens the read-only chat that writes a phase's job list. */
  startJobs: (workspaceId: string, slug: string, phaseId: string, agent: PlanChatAgent) =>
    request<{ session: Session; turnId: string }>(`${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/jobs`, {
      method: 'POST',
      body: JSON.stringify(agent),
    }),
  /** Null for a chat that has nothing to do with plans. */
  chat: (sessionId: string) => request<{ chat: ProjectPlanChatView | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/project-plan`),
  /** Saves the plan of a drafting chat. `revision` is required once the file exists. */
  save: (workspaceId: string, body: { sessionId: string; content: string; revision?: string }) =>
    request<{ plan: ProjectPlanDetail; git: PlanGitResult }>(base(workspaceId), { method: 'POST', body: JSON.stringify(body) }),
  setPhase: (workspaceId: string, slug: string, phaseId: string, action: PlanPhaseAction, revision: string) =>
    request<{ plan: ProjectPlanDetail; git: PlanGitResult }>(`${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/status`, {
      method: 'POST',
      body: JSON.stringify({ action, revision }),
    }),
  /** Approves exact `auto` check command text(s) for a phase. */
  approveCommands: (workspaceId: string, slug: string, phaseId: string, commands: string[]) =>
    request<{ approved: ApprovedPlanCommand[]; plan: ProjectPlanDetail }>(
      `${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/review/approve-commands`,
      { method: 'POST', body: JSON.stringify({ commands }) }
    ),
  /** Starts or retries automatic review for a phase. */
  startReview: (workspaceId: string, slug: string, phaseId: string) =>
    request<{ review: PhaseReviewRun; plan: ProjectPlanDetail }>(
      `${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/review/start`,
      { method: 'POST' }
    ),
  /** Cancels an active automatic review for a phase. */
  cancelReview: (workspaceId: string, slug: string, phaseId: string) =>
    request<{ review: PhaseReviewRun; plan: ProjectPlanDetail }>(
      `${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/review/cancel`,
      { method: 'POST' }
    ),
  /** Answers a "Needs you" item (`fail` may include a note and creates a linked fix job). */
  answerNeedsYou: (workspaceId: string, slug: string, itemId: string, action: NeedsYouAction, note?: string) =>
    request<{ item: NeedsYouItem; chain: JobChain | null; plan: ProjectPlanDetail }>(
      `${one(workspaceId, slug)}/needs-you/${encodeURIComponent(itemId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ action, ...(note !== undefined && note.trim() ? { note: note.trim() } : {}) }),
      }
    ),
  /** Starts a restart-safe hands-off run for the next open phase of a plan. */
  startHandsOff: (
    workspaceId: string,
    slug: string,
    body: { agent: ProjectPlanRunAgent; chainOptions?: ProjectPlanRunChainOptions }
  ) =>
    request<{ run: ProjectPlanRun; plan: ProjectPlanDetail }>(`${one(workspaceId, slug)}/hands-off/start`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** Stops the active hands-off run for a plan. */
  stopHandsOff: (workspaceId: string, slug: string, reason?: string) =>
    request<{ run: ProjectPlanRun; plan: ProjectPlanDetail }>(`${one(workspaceId, slug)}/hands-off/stop`, {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  /** Requests a between-phases plan update proposal for unstarted phases. */
  requestProposal: (workspaceId: string, slug: string, body: { afterPhaseId: string; agent: PlanChatAgent }) =>
    request<{
      proposal: ProjectPlanUpdateProposal | null;
      hasChanges: boolean;
      rejectionReason?: string;
      plan: ProjectPlanDetail;
    }>(`${one(workspaceId, slug)}/proposals`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** Accepts and applies a pending plan update proposal at the given plan revision. */
  acceptProposal: (workspaceId: string, slug: string, proposalId: string, revision: string) =>
    request<{ proposal: ProjectPlanUpdateProposal; plan: ProjectPlanDetail; git: PlanGitResult }>(
      `${one(workspaceId, slug)}/proposals/${encodeURIComponent(proposalId)}/accept`,
      {
        method: 'POST',
        body: JSON.stringify({ revision }),
      }
    ),
  /** Rejects a pending plan update proposal without modifying the plan file. */
  rejectProposal: (workspaceId: string, slug: string, proposalId: string) =>
    request<{ proposal: ProjectPlanUpdateProposal; plan: ProjectPlanDetail }>(
      `${one(workspaceId, slug)}/proposals/${encodeURIComponent(proposalId)}/reject`,
      { method: 'POST' }
    ),
  /** Loads the data-driven phase report for one phase. */
  getPhaseReport: (workspaceId: string, slug: string, phaseId: string) =>
    request<{ report: PhaseReport }>(`${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/report`),
  /** Undoes the latest finished (`done`) phase by creating revert commits. */
  undoPhase: (workspaceId: string, slug: string, phaseId: string, revision: string) =>
    request<{ result: PhaseUndoResult; plan: ProjectPlanDetail }>(
      `${one(workspaceId, slug)}/phases/${encodeURIComponent(phaseId)}/undo`,
      {
        method: 'POST',
        body: JSON.stringify({ revision }),
      }
    ),
};
