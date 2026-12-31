/** View logic of the Plans tab; no React and no requests. */
import type { ProjectPlanCheck, ProjectPlanStatus } from '../../../core/src/plans/types';
import type {
  PlanChainRef,
  PlanGitResult,
  PlanPhaseAction,
  ProjectPlanChangedEvent,
  ProjectPlanPhaseState,
  ProjectPlanSummary,
} from '../../../core/src/plans/views';
import type { JobChain } from '../types';

export type PlanTone = 'idle' | 'busy' | 'attention' | 'done';

export const PHASE_STATES: Record<ProjectPlanPhaseState, { label: string; tone: PlanTone }> = {
  open: { label: 'Open', tone: 'idle' },
  'drafting-jobs': { label: 'Writing job list', tone: 'busy' },
  'jobs-ready': { label: 'Job list ready', tone: 'attention' },
  running: { label: 'Running', tone: 'busy' },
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
  const disabled = state === 'running' ? 'A job chain of this phase is still running.' : undefined;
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
  plan: { errors: unknown[]; phases: Array<{ id: string; state: ProjectPlanPhaseState; jobList: unknown }> },
  index: number
): PhaseStart {
  const phase = plan.phases[index]!;
  const label = { open: 'Start phase', 'to-check': 'Start another chain', 'jobs-ready': 'Write a new job list' } as const;
  if (!(phase.state in label)) return {};
  const earlier = plan.phases.slice(0, index).find((p) => p.state !== 'done' && p.state !== 'skipped');
  const why = plan.errors.length
    ? 'Fix the errors in the plan file first.'
    : earlier
      ? `Phases run in order: finish or skip ${earlier.id} first.`
      : undefined;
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
