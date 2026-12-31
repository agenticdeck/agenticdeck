/**
 * What the daemon tells the app about plan files. Types only, without runtime imports,
 * so the web app can import them straight from this file.
 */
import type { ProjectPlanIssue, ProjectPlanPhase } from './types.js';

/** Derived every time from the plan file, the phase's chats and its chains; never stored. */
export type ProjectPlanPhaseState =
  | 'open'
  | 'drafting-jobs'
  | 'jobs-ready'
  | 'running'
  | 'paused'
  | 'to-check'
  | 'done'
  | 'skipped';

export type PlanPhaseAction = 'done' | 'skip' | 'reopen';

export interface ProjectPlanSummary {
  slug: string;
  path: string;
  title: string;
  /** Pass it back when changing the file. Empty when the file can't be read. */
  revision: string;
  phases: Array<{ id: string; title: string; state: ProjectPlanPhaseState }>;
  /** A plan with errors can't start a phase. */
  errors: ProjectPlanIssue[];
  /** Why the file can't be read at all. */
  problem?: string;
}

export interface PlanChatRef {
  sessionId: string;
  title: string;
  running: boolean;
}

export interface PlanChainRef {
  id: string;
  title: string;
  /** A job chain status. */
  status: string;
  createdAt: number;
}

export interface ProjectPlanPhaseView extends ProjectPlanPhase {
  state: ProjectPlanPhaseState;
  /** Job-list chats, newest first. */
  chats: PlanChatRef[];
  /** Newest readable job list, also when a chain was already made from it. */
  jobList: { sessionId: string; messageId: string } | null;
  /** Chains started from this phase, newest first. */
  chains: PlanChainRef[];
}

export interface ProjectPlanDetail extends Omit<ProjectPlanSummary, 'phases'> {
  content: string;
  intro: string;
  notes: string;
  phases: ProjectPlanPhaseView[];
  draftChats: PlanChatRef[];
}

/** What a chat that the plan service opened is for: GET /api/sessions/:id/project-plan. */
export interface ProjectPlanChatView {
  sessionId: string;
  workspaceId: string;
  kind: 'draft' | 'jobs';
  /** Null for a drafting chat whose plan isn't saved yet. */
  slug: string | null;
  phaseId: string | null;
  /** Job-list chats: the phase a chain started from this chat is linked to. */
  planLink: { slug: string; phaseId: string; planTitle: string } | null;
  /** Drafting chats: the plan in the newest reply that has one, as saving would write it. */
  draft: { messageId: string; content: string; problem?: string } | null;
  /** The file saving would update. */
  current: { slug: string; content: string; revision: string } | null;
  /** Unified diff from `current` to `draft`; null when there is nothing to compare or nothing differs. */
  diff: string | null;
}

/** What happened to a plan file in git after it was written. */
export interface PlanGitResult {
  committed: boolean;
  pushed: boolean;
  commitSha?: string;
  message: string;
}

/** Sent to every window when a plan file or the state of one of its phases changes. */
export interface ProjectPlanChangedEvent {
  type: 'project_plan_changed';
  workspaceId: string;
  slug: string;
  /** Null when the plan file is gone. */
  plan: ProjectPlanSummary | null;
}
