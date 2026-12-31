/**
 * What the daemon tells the app about plan files. Types only, without runtime imports,
 * so the web app can import them straight from this file.
 */
import type { ProjectPlanIssue, ProjectPlanPhase } from './types.js';
import type { ProjectPlanRun, ProjectPlanUpdateProposal } from './hands-off-types.js';
import type {
  NeedsYouItem,
  NextPhaseGate,
  PhaseReviewRun,
  ProjectPlanSettings,
  UnapprovedPlanCommand,
} from './review-types.js';

export * from './hands-off-types.js';
export * from './review-types.js';

/** Derived every time from the plan file, the phase's chats, chains and active review; never stored. */
export type ProjectPlanPhaseState =
  | 'open'
  | 'drafting-jobs'
  | 'jobs-ready'
  | 'running'
  | 'reviewing'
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
  /** Latest automatic review run for this phase, if any. */
  review?: PhaseReviewRun | null;
  /** `auto` commands in this phase that still need user approval by exact hash. */
  unapprovedCommands?: UnapprovedPlanCommand[];
  /** "Needs you" items belonging to this phase. */
  needsYou?: NeedsYouItem[];
  /** True when this phase is the latest finished phase and can be reverted via Undo. */
  canUndo?: boolean;
}

export interface ProjectPlanDetail extends Omit<ProjectPlanSummary, 'phases'> {
  content: string;
  intro: string;
  notes: string;
  phases: ProjectPlanPhaseView[];
  draftChats: PlanChatRef[];
  /** Per-plan review settings. */
  settings?: ProjectPlanSettings;
  /** All "Needs you" items across this plan. */
  needsYou?: NeedsYouItem[];
  /** Whether the next phase is currently held back by "Needs you" items. */
  nextPhaseGate?: NextPhaseGate;
  /** Current or most recent hands-off run for this plan. */
  run?: ProjectPlanRun | null;
  /** Between-phases plan update proposals for this plan. */
  proposals?: ProjectPlanUpdateProposal[];
  /** Phase ID of the latest finished (`done`) phase eligible for Undo, or null. */
  latestDonePhaseId?: string | null;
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
