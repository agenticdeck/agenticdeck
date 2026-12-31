/** View logic of the Plans tab; no React and no requests. */
import type { ProjectPlanCheck, ProjectPlanContinueMode, ProjectPlanStatus } from '../../../core/src/plans/types';
import type {
  NeedsYouItem,
  NeedsYouKind,
  NeedsYouStatus,
  NextPhaseGate,
  PhaseCheckVerdictValue,
  PhaseReportCheck,
  PhaseReportQuotaWindow,
  PhaseReviewAgentInfo,
  PhaseReviewStatus,
  PhaseReviewStopReason,
  PlanChainRef,
  PlanGitResult,
  PlanPhaseAction,
  PlanUpdateProposalStatus,
  ProjectPlanChangedEvent,
  ProjectPlanDetail,
  ProjectPlanPhaseState,
  ProjectPlanPhaseView,
  ProjectPlanRunStage,
  ProjectPlanRunStopReason,
  ProjectPlanSummary,
  ProjectPlanUpdateProposal,
} from '../../../core/src/plans/views';
import type { JobChain } from '../types';
import { AGENT_LABELS } from './job-chains';

export type PlanTone = 'idle' | 'busy' | 'attention' | 'done';

export const PHASE_STATES: Record<ProjectPlanPhaseState, { label: string; tone: PlanTone }> = {
  open: { label: 'Open', tone: 'idle' },
  'drafting-jobs': { label: 'Writing job list', tone: 'busy' },
  'jobs-ready': { label: 'Job list ready', tone: 'attention' },
  running: { label: 'Running', tone: 'busy' },
  reviewing: { label: 'Reviewing', tone: 'busy' },
  paused: { label: 'Paused', tone: 'attention' },
  'to-check': { label: 'To check', tone: 'attention' },
  done: { label: 'Done', tone: 'done' },
  skipped: { label: 'Skipped', tone: 'idle' },
};

export function checkKindLabel(check: Pick<ProjectPlanCheck, 'kind' | 'blocking'>): string {
  if (check.kind === 'auto') return 'Auto';
  if (check.kind === 'review') return 'Review';
  return check.blocking ? 'You, blocking' : 'You';
}

/** "2027-01-04 · 1a2b3c4" for a finished phase. */
export function statusDetail(status: ProjectPlanStatus): string {
  if (status.state === 'open') return '';
  const commit = status.state === 'done' ? status.commit : undefined;
  return [status.date, commit].filter(Boolean).join(' · ');
}

export const ACTION_LABELS: Record<PlanPhaseAction, string> = { done: 'Mark as done', skip: 'Skip', reopen: 'Reopen' };

export interface PhaseAction {
  action: PlanPhaseAction;
  /** Why it can't be used now. */
  disabled?: string;
}

export function phaseActions(state: ProjectPlanPhaseState): PhaseAction[] {
  if (state === 'done' || state === 'skipped') return [{ action: 'reopen' }];
  const disabled =
    state === 'running'
      ? 'A job chain of this phase is still running.'
      : state === 'reviewing'
        ? 'Automatic review of this phase is still running.'
        : undefined;
  return (['done', 'skip'] as const).map((action) => ({ action, ...(disabled ? { disabled } : {}) }));
}

export interface PhaseStart {
  /** Opens a new job-list chat. */
  start?: { label: string; disabled?: string };
  /** Opens Run as chain with the phase's newest job list. */
  review?: { disabled?: string };
}

/** Which of Start phase and Review jobs a phase offers, and why not now. The daemon checks the same again. */
export function phaseStart(
  plan: {
    errors: unknown[];
    phases: Array<{ id: string; state: ProjectPlanPhaseState; jobList: unknown }>;
    nextPhaseGate?: NextPhaseGate;
  },
  index: number
): PhaseStart {
  const phase = plan.phases[index]!;
  const label = { open: 'Start phase', 'to-check': 'Start another chain', 'jobs-ready': 'Write a new job list' } as const;
  if (!(phase.state in label)) return {};
  const earlier = plan.phases.slice(0, index).find((p) => p.state !== 'done' && p.state !== 'skipped');
  const gateReason = plan.nextPhaseGate?.blocked ? formatNeedsYouGateReason(plan.nextPhaseGate) : undefined;
  const why = plan.errors.length
    ? 'Fix the errors in the plan file first.'
    : earlier
      ? `Phases run in order: finish or skip ${earlier.id} first.`
      : gateReason;
  const disabled = why ? { disabled: why } : {};
  return {
    start: { label: label[phase.state as keyof typeof label], ...disabled },
    ...(phase.state === 'jobs-ready' && phase.jobList ? { review: disabled } : {}),
  };
}

/** A phase's chains with the status the app knows now (the plan is only refetched when something tells it to). */
export function liveChains(chains: PlanChainRef[], jobChains: JobChain[]): PlanChainRef[] {
  return chains.map((chain) => {
    const live = jobChains.find((c) => c.id === chain.id);
    return live ? { ...chain, title: live.title, status: live.status } : chain;
  });
}

/** The chain that decides the phase's state: one still going, else the newest that wasn't cancelled. `chains` is newest first. */
export function currentChain(chains: PlanChainRef[]): PlanChainRef | null {
  const live = chains.filter((c) => c.status !== 'cancelled');
  return live.find((c) => c.status === 'running' || c.status === 'queued' || c.status === 'waiting') ?? live[0] ?? null;
}

/** Changes whenever a chain of this plan appears, goes or changes status. */
export function planChainSignature(jobChains: JobChain[], workspaceId: string, slug: string): string {
  return jobChains
    .filter((c) => c.workspaceId === workspaceId && c.planLink?.slug === slug)
    .map((c) => `${c.id}:${c.status}`)
    .sort()
    .join(',');
}

/** One folder's plan list after a `project_plan_changed` event of that folder. */
export function applyPlanEvent(plans: ProjectPlanSummary[], event: ProjectPlanChangedEvent): ProjectPlanSummary[] {
  const rest = plans.filter((p) => p.slug !== event.slug);
  if (!event.plan) return rest;
  return [...rest, event.plan].sort((a, b) => a.slug.localeCompare(b.slug));
}

/** "1 of 3 phases finished · P2: To check" */
export function planProgress(plan: Pick<ProjectPlanSummary, 'phases'>): string {
  const total = plan.phases.length;
  if (total === 0) return 'No phases';
  const open = plan.phases.filter((p) => p.state !== 'done' && p.state !== 'skipped');
  const next = open.find((p) => p.state !== 'open') ?? open[0];
  const count = `${total - open.length} of ${total} ${total === 1 ? 'phase' : 'phases'} finished`;
  return next ? `${count} · ${next.id}: ${PHASE_STATES[next.state].label}` : count;
}

/** Whether `git status` lists the file. Its paths start at the repository root, which may be above the folder. */
export function isUncommitted(files: Array<{ path: string }>, planPath: string): boolean {
  return files.some(({ path }) => {
    // Renames read "old -> new"; names with spaces are quoted
    const name = path.split(' -> ').pop()!.replace(/^"|"$/g, '');
    // A new folder is listed once, with a trailing slash
    if (name.endsWith('/')) return planPath.startsWith(name);
    return name === planPath || name.endsWith(`/${planPath}`);
  });
}

/** What to say after Mark as done, Skip or Reopen wrote the file. */
export function gitNotice(git: PlanGitResult): { tone: 'success' | 'warn'; text: string } {
  return { tone: git.committed && git.pushed ? 'success' : 'warn', text: git.message };
}

// ---- Phase 17 automatic review & "Needs you" helpers ----

export const REVIEW_STATUS_META: Record<PhaseReviewStatus, { label: string; tone: PlanTone }> = {
  awaiting_approval: { label: 'Awaiting approval', tone: 'attention' },
  auto_checks: { label: 'Auto checks', tone: 'busy' },
  tester: { label: 'Tester', tone: 'busy' },
  reviewing: { label: 'Reviewing', tone: 'busy' },
  fixing: { label: 'Fixing', tone: 'busy' },
  clean: { label: 'Clean', tone: 'done' },
  stopped: { label: 'Stopped', tone: 'attention' },
};

export function isReviewActive(status: PhaseReviewStatus): boolean {
  return status === 'auto_checks' || status === 'tester' || status === 'reviewing' || status === 'fixing';
}

export const REVIEW_VERDICT_LABELS: Record<PhaseCheckVerdictValue, string> = {
  pass: 'Pass',
  fail: 'Fail',
  unverified: 'Unverified',
};

export const REVIEW_STOP_LABELS: Record<PhaseReviewStopReason, string> = {
  max_rounds: 'Stopped after reaching the maximum number of review rounds.',
  repeated: 'Stopped because the same failures or findings repeated.',
  no_changes: 'Stopped because the fix round made no code changes.',
  fix_chain_paused: 'Stopped because the linked fix chain paused.',
  merge_failed: 'Stopped because merging the fix round failed.',
  unverified_only: 'Only unverified checks remain; please check them manually.',
  error: 'Stopped due to a review error.',
  cancelled: 'Review was cancelled.',
};

export function formatReviewStopReason(reason: PhaseReviewStopReason | null, message?: string | null): string {
  const base = reason ? REVIEW_STOP_LABELS[reason] : '';
  const detail = message?.trim();
  if (base && detail && detail !== base) return `${base} ${detail}`;
  return detail || base || 'Review stopped.';
}

export interface ReviewerBadgeInfo {
  label: string;
  fallback: boolean;
  reason: string | null;
}

export function formatReviewerBadge(reviewer: PhaseReviewAgentInfo): ReviewerBadgeInfo {
  const agent = AGENT_LABELS[reviewer.backend] ?? reviewer.backend;
  return {
    label: `Reviewed by ${agent}`,
    fallback: reviewer.sameAgentFallback,
    reason: reviewer.sameAgentFallback ? reviewer.fallbackReason?.trim() || 'No alternate agent was available.' : null,
  };
}

export const NEEDS_YOU_KIND_LABELS: Record<NeedsYouKind, string> = {
  you: 'Manual check',
  unverified: 'Unverified',
  stopped_review: 'Stopped review',
};

export const NEEDS_YOU_STATUS_LABELS: Record<NeedsYouStatus, string> = {
  waiting: 'Waiting',
  passed: 'Passed',
  failed: 'Failed',
  later: 'Later',
};

export interface NeedsYouCounts {
  waiting: number;
  blocking: number;
  passed: number;
  failed: number;
  later: number;
  total: number;
}

export function needsYouCounts(items?: NeedsYouItem[]): NeedsYouCounts {
  const counts: NeedsYouCounts = { waiting: 0, blocking: 0, passed: 0, failed: 0, later: 0, total: 0 };
  if (!items) return counts;
  for (const item of items) {
    counts.total++;
    if (item.status === 'waiting') {
      counts.waiting++;
      if (item.blocking) counts.blocking++;
    } else if (item.status === 'passed') {
      counts.passed++;
    } else if (item.status === 'failed') {
      counts.failed++;
    } else if (item.status === 'later') {
      counts.later++;
    }
  }
  return counts;
}

export function formatNeedsYouGateReason(gate: NextPhaseGate): string {
  if (gate.reasons.length > 0) return gate.reasons.join(' ');
  const parts: string[] = [];
  if (gate.blockingCount > 0) {
    parts.push(`${gate.blockingCount} blocking item${gate.blockingCount === 1 ? '' : 's'} still waiting.`);
  }
  if (gate.waitingCount > gate.threshold) {
    parts.push(`${gate.waitingCount} waiting items exceed the limit of ${gate.threshold}.`);
  }
  return parts.join(' ') || 'Resolve "Needs you" items before starting the next phase.';
}

// ---- Phase 18 hands-off runs, Continue mode, proposals, reports & Undo ----

export const CONTINUE_MODE_LABELS: Record<ProjectPlanContinueMode, { label: string; description: string }> = {
  always: {
    label: 'Continue: always',
    description: 'Advances to the next phase automatically after finishing, unless a blocking check or error stops it.',
  },
  'when-clean': {
    label: 'Continue: when-clean',
    description: 'Advances automatically only when the phase review finishes clean with no blocking items.',
  },
  wait: {
    label: 'Continue: wait',
    description: 'Stops hands-off mode after this phase so you can review before starting the next one.',
  },
};

export const HANDS_OFF_STAGE_LABELS: Record<ProjectPlanRunStage, string> = {
  drafting_jobs: 'Drafting jobs',
  starting_chain: 'Starting chain',
  running_chain: 'Running chain',
  reviewing: 'Reviewing',
  proposing_updates: 'Checking plan updates',
  advancing: 'Advancing to next phase',
};

export const HANDS_OFF_STOP_LABELS: Record<ProjectPlanRunStopReason, string> = {
  user: 'Stopped by user.',
  phase_wait: 'Paused because this phase is set to Continue: wait.',
  review_not_clean: 'Stopped because the automatic review did not finish clean.',
  blocking_needs_you: 'Stopped because a blocking "Needs you" item is waiting.',
  needs_you_threshold: 'Stopped because waiting "Needs you" items exceeded the plan limit.',
  chain_paused: 'Stopped because the job chain paused.',
  merge_failed: 'Stopped because merging a chain job failed.',
  unapproved_commands: 'Stopped because auto check commands need your approval.',
  invalid_job_list: 'Stopped because the drafted job list was unreadable or invalid.',
  limit_jobs: 'Stopped after reaching the maximum jobs limit for this plan.',
  limit_time: 'Stopped after reaching the maximum active running time for this plan.',
  plan_errors: 'Stopped because the plan file has validation errors.',
  plan_update_proposed: 'Paused because an agent proposed updates to unstarted phases.',
  error: 'Stopped due to an error.',
};

export function formatHandsOffStopReason(
  reason: ProjectPlanRunStopReason | null,
  message?: string | null
): string {
  const base = reason ? HANDS_OFF_STOP_LABELS[reason] : '';
  const detail = message?.trim();
  if (base && detail && detail !== base) return `${base} ${detail}`;
  return detail || base || 'Hands-off run stopped.';
}

export function formatHandsOffStage(stage: ProjectPlanRunStage | null, phaseId?: string | null): string {
  const label = stage ? HANDS_OFF_STAGE_LABELS[stage] : 'Running';
  if (phaseId && stage !== 'proposing_updates') return `${label} · ${phaseId}`;
  return label;
}

export function formatReportDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export interface FormattedQuotaSummary {
  status: 'missing' | 'partial' | 'complete';
  label: string;
  windows: Array<{
    group: string;
    label: string;
    text: string;
    partial: boolean;
  }>;
}

export function formatQuotaSummary(windows: PhaseReportQuotaWindow[]): FormattedQuotaSummary {
  if (!windows || windows.length === 0) {
    return {
      status: 'missing',
      label: 'Quota samples not captured for this phase.',
      windows: [],
    };
  }
  const formatted = windows.map((w) => {
    const hasStart = typeof w.startPercent === 'number' && Number.isFinite(w.startPercent);
    const hasEnd = typeof w.endPercent === 'number' && Number.isFinite(w.endPercent);
    const hasDelta = typeof w.deltaPercent === 'number' && Number.isFinite(w.deltaPercent);
    if (hasDelta && hasStart && hasEnd) {
      const sign = w.deltaPercent! > 0 ? '+' : '';
      return {
        group: w.group,
        label: w.label,
        text: `${w.startPercent}% → ${w.endPercent}% (${sign}${w.deltaPercent}%)`,
        partial: false,
      };
    }
    if (hasDelta) {
      const sign = w.deltaPercent! > 0 ? '+' : '';
      return {
        group: w.group,
        label: w.label,
        text: `${sign}${w.deltaPercent}% (partial sample)`,
        partial: true,
      };
    }
    if (hasStart || hasEnd) {
      const range = `${hasStart ? `${w.startPercent}%` : 'missing'} → ${hasEnd ? `${w.endPercent}%` : 'missing'}`;
      return {
        group: w.group,
        label: w.label,
        text: `${range} (partial sample)`,
        partial: true,
      };
    }
    return {
      group: w.group,
      label: w.label,
      text: 'Sample missing',
      partial: true,
    };
  });
  const anyPartial = formatted.some((w) => w.partial);
  return {
    status: anyPartial ? 'partial' : 'complete',
    label: anyPartial
      ? 'Partial quota data: some start or end samples were unavailable.'
      : 'Quota usage from captured start/end samples.',
    windows: formatted,
  };
}

export interface ReportCheckCounts {
  pass: number;
  fail: number;
  unverified: number;
  waiting: number;
  later: number;
  total: number;
}

export function reportCheckCounts(checks: Pick<PhaseReportCheck, 'status'>[]): ReportCheckCounts {
  const counts: ReportCheckCounts = { pass: 0, fail: 0, unverified: 0, waiting: 0, later: 0, total: 0 };
  for (const check of checks) {
    counts.total++;
    counts[check.status]++;
  }
  return counts;
}

/** Matches the daemon rule: only the latest finished (`done`) phase can be undone, and not while hands-off is running. */
export function canUndoPhase(
  plan: Pick<ProjectPlanDetail, 'phases' | 'latestDonePhaseId' | 'run'>,
  phase: Pick<ProjectPlanPhaseView, 'id' | 'state' | 'canUndo'>
): boolean {
  if (plan.run?.status === 'running') return false;
  if (phase.state !== 'done') return false;
  if (typeof phase.canUndo === 'boolean') return phase.canUndo;
  if (plan.latestDonePhaseId !== undefined) return plan.latestDonePhaseId === phase.id;
  for (let i = plan.phases.length - 1; i >= 0; i--) {
    if (plan.phases[i]!.state === 'done') {
      return plan.phases[i]!.id === phase.id;
    }
  }
  return false;
}

export const PROPOSAL_STATUS_META: Record<PlanUpdateProposalStatus, { label: string; tone: PlanTone }> = {
  pending: { label: 'Pending approval', tone: 'attention' },
  accepted: { label: 'Accepted', tone: 'done' },
  rejected: { label: 'Rejected', tone: 'idle' },
  invalid: { label: 'Rejected (invalid)', tone: 'attention' },
};

/** Proposals shown in PlanView: all pending proposals, plus invalid attempts so users can see why edits were blocked. */
export function visibleProposals(proposals?: ProjectPlanUpdateProposal[]): ProjectPlanUpdateProposal[] {
  if (!proposals) return [];
  return proposals.filter((p) => p.status === 'pending' || p.status === 'invalid');
}

/** Returns the latest finished (`done`) phase ID if at least one unstarted phase remains after it. */
export function proposalSuggestTarget(
  plan: Pick<ProjectPlanDetail, 'phases'>
): string | null {
  let latestDoneIndex = -1;
  for (let i = 0; i < plan.phases.length; i++) {
    if (plan.phases[i]!.state === 'done') latestDoneIndex = i;
  }
  if (latestDoneIndex === -1) return null;
  const hasUnstarted = plan.phases.slice(latestDoneIndex + 1).some((p) => p.state === 'open');
  return hasUnstarted ? plan.phases[latestDoneIndex]!.id : null;
}

export function canShowPhaseReport(phase: Pick<ProjectPlanPhaseView, 'state' | 'chains' | 'review'>): boolean {
  return phase.state === 'done' || phase.chains.length > 0 || Boolean(phase.review);
}

/** What the Plans tab says after a manual Refresh. */
export function refreshMessage(changed: boolean, at: Date): string {
  return `${changed ? 'Updated' : 'Already up to date'} · ${at.toLocaleTimeString()}`;
}
