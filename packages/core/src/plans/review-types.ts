/**
 * Browser-safe shared types for Phase 17 automatic phase reviews, approved `auto`
 * commands, per-plan settings, and "Needs you" items.
 * Types only — no Node runtime imports, so `packages/web` can import directly.
 */
import type { ReviewFinding } from '../review/types.js';
import type { SessionBackend } from '../types/index.js';
import type { ProjectPlanRunStopReason } from './hands-off-types.js';

export interface ApprovedPlanCommand {
  workspaceId: string;
  slug: string;
  commandHash: string;
  commandText: string;
  approvedAt: number;
}

export interface UnapprovedPlanCommand {
  checkId: string;
  command: string;
  commandHash: string;
  phaseId?: string;
}

export interface ProjectPlanSettings {
  /** Run an optional throwaway-worktree tester before the reviewer. Default: false. */
  testerEnabled: boolean;
  /** Maximum unresolved "Needs you" items before the next phase is held back. Default: 5. */
  needsYouThreshold: number;
  /** Maximum total jobs a hands-off plan run may launch before stopping. Default: 40. */
  maxJobs: number;
  /** Maximum active running time (minutes) for a hands-off plan run before stopping. Default: 240. */
  maxRunningMinutes: number;
  /** Allow an agent to propose edits to unstarted phases between phases. Default: true. */
  proposePlanUpdates: boolean;
}

export type PhaseReviewStatus =
  | 'awaiting_approval'
  | 'auto_checks'
  | 'tester'
  | 'reviewing'
  | 'fixing'
  | 'clean'
  | 'stopped';

export type PhaseReviewStopReason =
  | 'max_rounds'
  | 'repeated'
  | 'no_changes'
  | 'fix_chain_paused'
  | 'merge_failed'
  | 'unverified_only'
  | 'error'
  | 'cancelled';

export interface AutoCheckResult {
  checkId: string;
  command: string;
  commandHash: string;
  ok: boolean;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  deniedByRule: boolean;
  durationMs: number;
  finishedAt: number;
}

export interface TesterEvidence {
  ok: boolean;
  summary: string;
  output: string;
  timedOut: boolean;
  durationMs: number;
  error: string | null;
  sessionId?: string | null;
}

export type PhaseCheckVerdictValue = 'pass' | 'fail' | 'unverified';

export interface PhaseCheckVerdict {
  id: string;
  verdict: PhaseCheckVerdictValue;
  evidence: string;
}

export interface PhaseReviewAgentInfo {
  backend: SessionBackend;
  model?: string | null;
  effort?: string | null;
  sameAgentFallback: boolean;
  fallbackReason?: string | null;
}

export interface PhaseReviewRound {
  round: number;
  autoResults: AutoCheckResult[];
  tester: TesterEvidence | null;
  reviewer: PhaseReviewAgentInfo | null;
  reviewSessionId: string | null;
  reviewTurnId?: string | null;
  checks: PhaseCheckVerdict[];
  findings: ReviewFinding[];
  parseError: string | null;
  invalidFindings: number;
  clean: boolean;
  diffHash: string | null;
  fixChainId: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface PhaseReviewRun {
  id: string;
  workspaceId: string;
  slug: string;
  phaseId: string;
  triggerChainId: string;
  baseSha: string | null;
  round: number;
  maxRounds: number;
  status: PhaseReviewStatus;
  stopReason: PhaseReviewStopReason | null;
  stopMessage: string | null;
  clean: boolean;
  rounds: PhaseReviewRound[];
  fixChainIds: string[];
  /** Failed check IDs seen in completed rounds, for repeat detection. */
  seenFindingKeys: string[];
  /** Blocking findings seen in completed rounds, for `isSameFinding` repeat detection. */
  seenBlockers: ReviewFinding[];
  lastDiffHash: string | null;
  createdAt: number;
  updatedAt: number;
  /** Set when Undo phase reverted the reviewed work; a resume then ignores this review. */
  undoneAt?: number;
}

export type NeedsYouKind = 'you' | 'unverified' | 'stopped_review';

export type NeedsYouStatus = 'waiting' | 'passed' | 'failed' | 'later';

export interface NeedsYouItem {
  id: string;
  workspaceId: string;
  slug: string;
  phaseId: string;
  kind: NeedsYouKind;
  checkId: string | null;
  reviewId: string | null;
  title: string;
  steps: string;
  blocking: boolean;
  status: NeedsYouStatus;
  note: string | null;
  fixChainId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NextPhaseGate {
  blocked: boolean;
  reasons: string[];
  blockingCount: number;
  waitingCount: number;
  threshold: number;
}

export interface PlanAttentionSummary {
  workspaceId: string;
  slug: string;
  planTitle: string;
  phaseId: string | null;
  phaseTitle: string | null;
  blockingCount: number;
  waitingCount: number;
  unapprovedCommandCount: number;
  reviewStatus: PhaseReviewStatus | null;
  pendingProposalCount?: number;
  handsOffStoppedReason?: ProjectPlanRunStopReason | null;
  reason: string;
  updatedAt: number;
}
