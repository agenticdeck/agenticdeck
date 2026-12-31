/** The daemon's plan routes. */
import { request } from '../api';
import type {
  PlanChatRef,
  PlanGitResult,
  PlanPhaseAction,
  ProjectPlanChatView,
  ProjectPlanDetail,
  ProjectPlanSummary,
} from '../../../core/src/plans/views';
import type { Session, SessionBackend, ThinkingMode } from '../types';

/** Which agent, model and effort a plan chat uses. */
export interface PlanChatAgent {
  backend: SessionBackend;
  model: string | null;
  effort: ThinkingMode | null;
}

const base = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/project-plans`;
const one = (workspaceId: string, slug: string) => `${base(workspaceId)}/${encodeURIComponent(slug)}`;

export const projectPlanApi = {
  /** `drafts`: drafting chats whose plan isn't saved yet. */
  list: (workspaceId: string) => request<{ plans: ProjectPlanSummary[]; drafts: PlanChatRef[] }>(base(workspaceId)),
  get: (workspaceId: string, slug: string) => request<{ plan: ProjectPlanDetail }>(one(workspaceId, slug)),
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
};
