/**
 * Browser-safe shared types for Phase 18 hands-off plan runs, between-phases plan
 * update proposals, phase reports, and revert-based phase Undo.
 * Types only — no Node runtime imports, so `packages/web` can import directly.
 */
import type { ReviewFinding } from '../review/types.js';
import type { ApprovalMode, SessionBackend, ThinkingMode } from '../types/index.js';
import type { NeedsYouItem, PhaseReviewStatus } from './review-types.js';
import type { ProjectPlanCheckKind } from './types.js';

export type ProjectPlanRunStatus = 'running' | 'stopped' | 'completed';

export type ProjectPlanRunStage =
  | 'drafting_jobs'
  | 'starting_chain'
  | 'running_chain'
  | 'reviewing'
  | 'proposing_updates'
  | 'advancing';

export type ProjectPlanRunStopReason =
  | 'user'
  | 'phase_wait'
  | 'review_not_clean'
  | 'blocking_needs_you'
  | 'needs_you_threshold'
  | 'chain_paused'
  | 'merge_failed'
  | 'unapproved_commands'
  | 'invalid_job_list'
  | 'limit_jobs'
  | 'limit_time'
  | 'plan_errors'
  | 'plan_update_proposed'
  | 'error';

export interface ProjectPlanRunAgent {
  backend: SessionBackend;
  modelId?: string | null;
  claudeModel?: string | null;
  antigravityModel?: string | null;
  codexModel?: string | null;
  thinkingMode?: ThinkingMode;
}

export interface ProjectPlanRunChainOptions {
  approvalMode?: ApprovalMode;
  autoResume?: boolean;
  allowAgentFallback?: boolean;
  fallbackAgents?: Array<{ backend: SessionBackend; model: string | null }>;
  allowParallel?: boolean;
  maxParallel?: number;
  verifyCommand?: string | null;
  maxVerifyRetries?: number;
  allowSensitiveEdits?: boolean;
  enabledMcpServers?: string[];
}

export interface ProjectPlanRun {
  id: string;
  workspaceId: string;
  slug: string;
  status: ProjectPlanRunStatus;
  stage: ProjectPlanRunStage | null;
  currentPhaseId: string | null;
  currentSessionId: string | null;
  currentChainId: string | null;
  currentReviewId: string | null;
  agent: ProjectPlanRunAgent;
  chainOptions?: ProjectPlanRunChainOptions;
  /** Total chain jobs launched during this run (checked against `maxJobs`). */
  jobsUsed: number;
  /** Cumulative active running time in ms (checked against `maxRunningMinutes`). */
  runningMs: number;
  maxJobs: number;
  maxRunningMinutes: number;
  stopReason: ProjectPlanRunStopReason | null;
  stopMessage: string | null;
  /** Timestamp (ms) when the current active stage started, for restart-safe time accounting. */
  activeSince: number | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export type PlanUpdateProposalStatus = 'pending' | 'accepted' | 'rejected' | 'invalid';

export interface ProjectPlanUpdateProposal {
  id: string;
  workspaceId: string;
  slug: string;
  /** Phase that finished just before this update was proposed. */
  afterPhaseId: string;
  runId: string | null;
  sessionId: string | null;
  status: PlanUpdateProposalStatus;
  summary: string;
  /** SHA-256 revision of the plan file this proposal was validated against. */
  baseRevision: string;
  proposedContent: string;
  diff: string;
  changedPhaseIds: string[];
  /** Error explanation when status is `'invalid'`. */
  error: string | null;
  createdAt: number;
  updatedAt: number;
  decidedAt: number | null;
}

export interface PhaseReportCommit {
  sha: string;
  shortSha: string;
  subject: string;
  authoredAt?: string | null;
}

export interface PhaseReportFileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'unknown';
  additions: number | null;
  deletions: number | null;
}

export interface PhaseReportCheck {
  id: string;
  kind: ProjectPlanCheckKind;
  blocking: boolean;
  text: string;
  command?: string;
  status: 'pass' | 'fail' | 'unverified' | 'waiting' | 'later';
  evidence: string;
}

export interface PhaseReportTime {
  startedAt: number | null;
  finishedAt: number | null;
  wallMs: number;
  activeMs: number;
}

export interface PhaseReportQuotaWindow {
  group: string;
  label: string;
  startPercent: number | null;
  endPercent: number | null;
  deltaPercent: number | null;
  resetsAt: string | null;
}

export interface PhaseReport {
  workspaceId: string;
  slug: string;
  phaseId: string;
  phaseTitle: string;
  phaseState: string;
  generatedAt: number;
  baseSha: string | null;
  headSha: string | null;
  commits: PhaseReportCommit[];
  files: PhaseReportFileChange[];
  diffStat: string;
  checks: PhaseReportCheck[];
  unverifiedChecks: PhaseReportCheck[];
  openFindings: ReviewFinding[];
  needsYou: NeedsYouItem[];
  time: PhaseReportTime;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    costUsd: number | null;
  };
  quotaWindows: PhaseReportQuotaWindow[];
  reviewStatus: PhaseReviewStatus | null;
  reviewClean: boolean;
  chainIds: string[];
}

export interface PhaseUndoConflict {
  path: string;
  reason: string;
}

export interface PhaseUndoResult {
  ok: boolean;
  phaseId: string;
  revertedCommits: string[];
  revertCommitShas: string[];
  conflicts: PhaseUndoConflict[];
  message: string;
  /** True when git working tree and branch HEAD were left untouched on failure. */
  unchanged: boolean;
}
