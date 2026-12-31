import type { ProjectPlanPhaseState, ProjectPlanStatus } from '@local-code/core';
import type { JobChain } from './job-chains.js';

export type { ProjectPlanPhaseState };

export interface PhaseFacts {
  status: ProjectPlanStatus;
  /** Chains started from this phase, in any order. */
  chains: Array<Pick<JobChain, 'status' | 'createdAt'>>;
  /** A job-list turn is running. */
  drafting: boolean;
  /** When the newest readable job list was written. */
  jobListAt: number | null;
  /** True when the phase has an active non-terminal automatic review. */
  reviewing?: boolean;
}

export function derivePhaseState({ status, chains, drafting, jobListAt, reviewing }: PhaseFacts): ProjectPlanPhaseState {
  if (status.state !== 'open') return status.state;
  if (reviewing) return 'reviewing';
  // A cancelled chain counts as never started
  const live = chains.filter((c) => c.status !== 'cancelled').sort((a, b) => b.createdAt - a.createdAt);
  if (live.some((c) => c.status === 'running' || c.status === 'queued' || c.status === 'waiting')) return 'running';
  const latest = live[0];
  if (latest?.status === 'paused') return 'paused';
  if (drafting) return 'drafting-jobs';
  // A list older than the latest chain is the one that chain was made from
  if (jobListAt !== null && (!latest || jobListAt > latest.createdAt)) return 'jobs-ready';
  return latest ? 'to-check' : 'open';
}
