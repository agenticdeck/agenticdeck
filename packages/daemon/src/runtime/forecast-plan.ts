import type {
  ForecastBlockReason,
  ForecastDuration,
  ForecastKind,
  ForecastLimitAction,
  SessionBackend,
  UsageWindow,
} from '@local-code/core';
import { QuotaClock, type FullWindow, type PlanCost, type PlanCosts, type PlanWindowResult } from './forecast-quota.js';
import { USAGE_RETRY_MS, earliestReset, fallbackCandidates, usageResetAt, type ChainFallbackAgent } from './job-chains.js';
import { usageNearlyFull } from './schedules.js';

/**
 * Pure scheduler of the forecast: plays the daemon's own start rules forward in time.
 *
 * - One turn at a time per folder (queued messages, chain jobs in the checkout, scheduled prompts).
 * - The built-in engine generates for one turn at a time, across all folders.
 * - Chains: jobs in list order one by one, or (`allowParallel`) ready `dependsOn` jobs up to
 *   `maxParallel`, in worktrees when "Always push" is on.
 * - When a folder frees up, queued messages go first, then chains (oldest first), then schedules.
 * - A turn waiting for approval keeps its folder and has no end; a paused chain has none either,
 *   unless it resumes by itself (`resumeAt`).
 *
 * With `quota`, each run also adds its cost to its agent's plan windows while it works, and a full
 * window does what the daemon does: a chain with agent fallback moves the job (`fallbackCandidates`),
 * else it pauses until the reset (auto-resume) or stays blocked; a lone turn is blocked.
 */

/** What a piece of work is like on one agent. */
export interface PlanAgentWork {
  backend: SessionBackend;
  /** Runs on the built-in engine, which takes one turn at a time. */
  engine: boolean;
  /** Full working time (queued, pending) or what is left of it (running). */
  duration: ForecastDuration;
  /** What a whole run adds to the agent's plan windows. */
  quota?: PlanCosts;
}

export interface PlanWork extends PlanAgentWork {
  id: string;
  kind: ForecastKind;
  /** Running turns: time already worked, so only the rest of the run's cost is still to come. */
  elapsedMs?: number;
  /** Chain jobs: the same job on a fallback agent. */
  on?(agent: ChainFallbackAgent): PlanAgentWork;
}

export interface PlanRunning extends PlanWork {
  /** Null for a read-only review: it doesn't hold its folder. */
  folder: string | null;
  sessionId: string | null;
  /** Repo group key (`repoWorkspaceIds`). */
  repo?: string;
  waitingApproval: boolean;
  startedAt: number;
}

export interface PlanQueued extends PlanWork {
  folder: string;
  sessionId: string;
  repo?: string;
  /** Waits for every turn and chain of the repo; `afterChains` hold it even once paused. */
  waitForRepo?: boolean;
  afterChains?: string[];
  /** Set when it can't start without the user (chat open in a terminal). */
  blocked?: { reason: ForecastBlockReason; message: string };
}

export interface PlanJob extends PlanWork {
  /** The chain's own job id, as used in `dependsOn`. */
  jobId: string;
  status: 'pending' | 'running' | 'paused' | 'done' | 'skipped' | 'cancelled';
  dependsOn: string[];
}

export interface PlanChain {
  id: string;
  /** The workspace's shared checkout. */
  folder: string;
  repo?: string;
  /** A queued chain: the chains it starts after. */
  startAfter?: string[];
  /** Chats of its jobs: a message to one of them doesn't wait for this chain. */
  jobSessions?: string[];
  allowParallel: boolean;
  maxParallel: number;
  /** Parallel jobs get their own worktree ("Always push" is on). */
  worktrees: boolean;
  /**
   * Null while the chain runs. Set when it is paused or will pause: with `resumeAt` it resumes by
   * itself then, without it the user has to.
   */
  halt: { resumeAt: number | null; message: string } | null;
  jobs: PlanJob[];
  /** A schedule's future run: nothing starts before this. */
  notBefore?: number;
  /** A run of this schedule is skipped while an earlier one of it is unfinished. */
  scheduleId?: string;
  /** Agent fallback is on: the chain's own list and the agents it already found exhausted. */
  fallback?: { agents: ChainFallbackAgent[]; exhausted: Partial<Record<SessionBackend, number>> } | null;
  autoResume?: boolean;
  /** A scheduled run is skipped when every usage group of its agent is nearly full. */
  skipWhenNearlyFull?: boolean;
}

export interface PlanInput {
  now: number;
  running: PlanRunning[];
  /** Oldest first; messages the daemon would send as one turn are one entry. */
  queued: PlanQueued[];
  /** In the order they get a free folder: chains oldest first, then schedule runs by time. */
  chains: PlanChain[];
  quota?: {
    /** Current plan windows per agent; already past their reset means `reset: true`. */
    windows: Partial<Record<SessionBackend, UsageWindow[]>>;
    /** Fallback agents that can run a job. */
    available: ReadonlySet<SessionBackend>;
  };
}

export interface PlanLimit {
  /** The work's id. */
  id: string;
  backend: SessionBackend;
  group: string;
  label: string;
  at: number;
  action: ForecastLimitAction;
  toBackend: SessionBackend | null;
  resumeAt: number | null;
}

export interface PlannedSlot {
  id: string;
  folder: string | null;
  /** The work isn't on the shared checkout: its own temporary worktree. */
  worktree: boolean;
  start: number;
  end: number;
  /** The agent it ends on (not the one it started on after a fallback). */
  backend: SessionBackend;
}

export interface PlanResult {
  slots: PlannedSlot[];
  blocked: Array<{ id: string; reason: ForecastBlockReason; message: string }>;
  limits: PlanLimit[];
  /** Plan windows the work used. */
  windows: PlanWindowResult[];
}

const APPROVAL_MESSAGE = 'Waiting for your approval.';
/** A job moved mid-run still has at least this share of its work to do. */
const MIN_REDO_SHARE = 0.1;
/** Limits one piece of work may hit before it counts as blocked (a cost far above a window). */
const MAX_LIMIT_HITS = 8;

const limitMessage = (w: FullWindow) => `Reaches the ${w.group} ${w.label.toLowerCase()} before it finishes.`;

interface ChainState {
  chain: PlanChain;
  status: Map<string, PlanJob['status']>;
  halted: boolean;
  dropped: boolean;
  /** False while a queued chain still waits. */
  released: boolean;
  resumeAt: number | null;
  message: string;
  /** Halted by a predicted usage limit. */
  limited: boolean;
  exhausted: Partial<Record<SessionBackend, number>>;
  /** Jobs a limit moved or interrupted: agent, share of the work left and folder. */
  redo: Map<string, { agent: PlanAgentWork; share: number; folder: string | null; worktree: boolean }>;
}

interface Active {
  work: PlanWork;
  agent: PlanAgentWork;
  end: number;
  /** Duration of the whole run: the cost is spread over it. */
  full: number;
  folder: string | null;
  worktree: boolean;
  engine: boolean;
  state: ChainState | null;
  jobId: string | null;
  repo?: string;
}

export function planForecast(
  input: PlanInput,
  pick: (d: ForecastDuration) => number,
  costOf: (c: PlanCost) => number = (c) => c.median
): PlanResult {
  const slots: PlannedSlot[] = [];
  const blocked: PlanResult['blocked'] = [];
  const active: Active[] = [];
  /** Folder → turns holding it. */
  const folders = new Map<string, number>();
  let engineInUse = 0;
  let now = input.now;
  const quota = new QuotaClock(input.quota?.windows ?? {});
  const limits: PlanLimit[] = [];
  const hits = new Map<string, number>();
  /** Work a limit stopped, with why. */
  const limited = new Map<string, string>();

  const hold = (folder: string | null, by: number) => {
    if (folder) folders.set(folder, (folders.get(folder) ?? 0) + by);
  };
  const free = (folder: string) => !folders.get(folder);
  const slotOf = new Map<string, PlannedSlot>();
  const place = (id: string, folder: string | null, worktree: boolean, end: number, backend: SessionBackend) => {
    const slot = slotOf.get(id);
    if (slot) Object.assign(slot, { end, backend });
    else {
      const added = { id, folder, worktree, start: now, end, backend };
      slotOf.set(id, added);
      slots.push(added);
    }
  };
  const begin = (
    work: PlanWork,
    folder: string | null,
    state: ChainState | null,
    jobId: string | null,
    worktree = false,
    agent: PlanAgentWork = work,
    share = 1
  ) => {
    const full = pick(agent.duration);
    const end = now + full * share;
    hold(folder, 1);
    if (agent.engine) engineInUse++;
    quota.start(agent.backend, agent.quota, now);
    const repo = state ? state.chain.repo : (work as PlanQueued).repo;
    active.push({ work, agent, end, full, folder, worktree, engine: agent.engine, state, jobId, repo });
    place(work.id, folder, worktree, end, agent.backend);
  };

  const states: ChainState[] = input.chains.map((chain) => ({
    chain,
    status: new Map(chain.jobs.map((j) => [j.jobId, j.status])),
    halted: chain.halt !== null,
    dropped: false,
    released: chain.startAfter === undefined,
    resumeAt: chain.halt?.resumeAt ?? null,
    message: chain.halt?.message ?? '',
    limited: false,
    exhausted: { ...chain.fallback?.exhausted },
    redo: new Map(),
  }));

  /** The chain's next agent with quota left, marking the full ones like the runner does. */
  const fallbackFor = (state: ChainState, from: SessionBackend): ChainFallbackAgent | null => {
    for (const agent of fallbackCandidates(state.chain.fallback!.agents, from, state.exhausted, now)) {
      if (!input.quota?.available.has(agent.backend)) continue;
      const fullUntil = usageResetAt(quota.view(agent.backend), now);
      if (fullUntil) {
        state.exhausted[agent.backend] = fullUntil;
        continue;
      }
      return agent;
    }
    return null;
  };

  const halt = (state: ChainState, resumeAt: number | null, message: string) => {
    const at = state.chain.autoResume ? resumeAt : null;
    state.resumeAt = state.halted && state.resumeAt && at ? Math.max(state.resumeAt, at) : at;
    state.halted = true;
    state.limited = true;
    state.message = message;
  };

  /** `run` can't go on: its agent has a full window. */
  const hitLimit = (run: Active, full: FullWindow[]) => {
    const { work, agent, state, jobId } = run;
    const window = full.reduce((a, b) => ((b.resetsAt ?? Infinity) > (a.resetsAt ?? Infinity) ? b : a));
    const resetAt = window.resetsAt;
    const count = (hits.get(work.id) ?? 0) + 1;
    hits.set(work.id, count);
    const message = limitMessage(window);
    limited.set(work.id, message);
    const record = (action: ForecastLimitAction, toBackend: SessionBackend | null, resumeAt: number | null) =>
      limits.push({ id: work.id, backend: agent.backend, group: window.group, label: window.label, at: now, action, toBackend, resumeAt });
    const slot = slotOf.get(work.id)!;
    slot.end = now;
    if (!state || !jobId) return void record('blocked', null, null);

    const share = Math.max(MIN_REDO_SHARE, Math.min(1, (run.end - now) / run.full));
    const redo = { agent, share, folder: run.folder, worktree: run.worktree };
    state.redo.set(jobId, redo);
    let resumeAt = resetAt;
    if (state.chain.fallback && !state.halted && count <= MAX_LIMIT_HITS) {
      state.exhausted[agent.backend] = resetAt ?? now + USAGE_RETRY_MS;
      const next = work.on ? fallbackFor(state, agent.backend) : null;
      if (next) {
        redo.agent = work.on!(next);
        state.status.set(jobId, 'pending');
        return void record('moves', next.backend, null);
      }
      resumeAt = earliestReset(state.exhausted, now);
    }
    state.status.set(jobId, 'paused');
    halt(state, count > MAX_LIMIT_HITS ? null : resumeAt, message);
    record(state.resumeAt ? 'waits' : 'blocked', null, state.resumeAt);
  };

  /** Stops every run whose agent has no quota left. */
  const stopFull = (): boolean => {
    let stopped = false;
    for (let i = active.length - 1; i >= 0; i--) {
      const run = active[i]!;
      if (run.end <= now) continue;
      const full = quota.full(run.agent.backend, run.agent.quota);
      if (full.length === 0) continue;
      active.splice(i, 1);
      hold(run.folder, -1);
      if (run.engine) engineInUse--;
      hitLimit(run, full);
      stopped = true;
    }
    return stopped;
  };

  // Turns already running. Several local ones share the engine, one after another.
  const jobOfTurn = new Map<string, { state: ChainState; job: PlanJob }>();
  for (const state of states) {
    for (const job of state.chain.jobs) if (job.status === 'running') jobOfTurn.set(job.id, { state, job });
  }
  let engineQueue = input.now;
  /** Repos with a turn waiting for approval: it never ends. `true`: it isn't a chain job. */
  const stuck = new Map<string, boolean>();
  for (const run of [...input.running].sort((a, b) => a.startedAt - b.startedAt)) {
    hold(run.folder, 1);
    const own = jobOfTurn.get(run.id);
    const repo = own ? own.state.chain.repo : run.repo;
    if (run.waitingApproval) {
      if (repo) stuck.set(repo, !own || stuck.get(repo) === true);
      // Holds its folder for good; the engine is idle meanwhile
      blocked.push({ id: run.id, reason: 'approval', message: APPROVAL_MESSAGE });
      continue;
    }
    const left = pick(run.duration);
    let end = input.now + left;
    if (run.engine) {
      end = engineQueue + left;
      engineQueue = end;
      engineInUse++;
    }
    // The whole run, not only what is left: a limit and a resume count from this
    const elapsed = run.elapsedMs ?? 0;
    const agent: PlanAgentWork = {
      backend: run.backend,
      engine: run.engine,
      quota: run.quota,
      duration: { medianMs: elapsed + run.duration.medianMs, p80Ms: elapsed + run.duration.p80Ms },
    };
    quota.start(run.backend, run.quota, input.now);
    active.push({
      work: own ? own.job : run,
      agent,
      end,
      full: elapsed + left,
      folder: run.folder,
      worktree: false,
      engine: run.engine,
      state: own?.state ?? null,
      jobId: own?.job.jobId ?? null,
      repo,
    });
    place(run.id, run.folder, false, end, run.backend);
  }

  const queued = [...input.queued];
  const busySessions = () => new Set(input.running.filter((r) => r.sessionId && !done(r.id)).map((r) => r.sessionId));
  const done = (runId: string) => slots.some((s) => s.id === runId && s.end <= now);
  const engineFree = (work: PlanAgentWork) => !work.engine || engineInUse === 0;

  const isOpen = (s: ChainState) =>
    !s.dropped && [...s.status.values()].some((v) => v === 'pending' || v === 'running' || v === 'paused');
  /** A turn runs in the repo; `loneOnly` leaves out chain jobs (queued chains have their own list). */
  const repoTurn = (repo: string | undefined, loneOnly: boolean) =>
    repo !== undefined &&
    (loneOnly ? stuck.get(repo) === true : stuck.has(repo)) ||
    active.some((a) => repo !== undefined && a.repo === repo && !(loneOnly && a.state));
  const chainHolds = (item: PlanQueued) =>
    states.some(
      (s) =>
        s.released &&
        s.chain.repo === item.repo &&
        (s.chain.notBefore ?? 0) <= now &&
        isOpen(s) &&
        !s.chain.jobSessions?.includes(item.sessionId) &&
        (!s.halted || Boolean(s.resumeAt) || Boolean(item.afterChains?.includes(s.chain.id)))
    );

  const startQueued = () => {
    const tried = new Set<string>();
    const held = new Set<string>();
    const busy = busySessions();
    for (let i = 0; i < queued.length; i++) {
      const item = queued[i]!;
      // Only the oldest message of a folder can be next
      if (item.blocked || tried.has(item.folder) || held.has(item.sessionId)) continue;
      // Waiting for the repo doesn't hold up other messages of the folder
      if (item.waitForRepo && (chainHolds(item) || repoTurn(item.repo, false))) {
        held.add(item.sessionId);
        continue;
      }
      tried.add(item.folder);
      if (!free(item.folder) || busy.has(item.sessionId) || !engineFree(item)) continue;
      queued.splice(i--, 1);
      begin(item, item.folder, null, null);
    }
  };

  const startChain = (state: ChainState) => {
    const { chain, status } = state;
    if (state.dropped || (chain.notBefore ?? 0) > now) return;
    if (!state.released) {
      const waits =
        chain.startAfter!.some((id) => states.some((o) => o.chain.id === id && isOpen(o))) ||
        repoTurn(chain.repo, true) ||
        queued.some((q) => q.waitForRepo && !q.blocked && q.repo === chain.repo && !chainHolds(q));
      if (waits) return;
      state.released = true;
    }
    if (state.halted) {
      const running = [...status.values()].includes('running');
      if (!state.resumeAt || state.resumeAt > now || running) return;
      // Resume: paused jobs run again
      for (const [id, s] of status) if (s === 'paused') status.set(id, 'pending');
      state.halted = false;
    }
    // Skip a schedule's run while its previous one is unfinished
    if (chain.scheduleId && [...status.values()].every((s) => s === 'pending')) {
      const previous = states.some(
        (o) =>
          o !== state &&
          !o.dropped &&
          o.chain.scheduleId === chain.scheduleId &&
          (o.chain.notBefore ?? 0) < (chain.notBefore ?? 0) &&
          [...o.status.values()].some((s) => s === 'pending' || s === 'running')
      );
      if (previous) {
        state.dropped = true;
        return;
      }
    }
    const first = chain.jobs[0];
    if (
      chain.skipWhenNearlyFull &&
      first &&
      [...status.values()].every((s) => s === 'pending') &&
      !limited.has(first.id) &&
      usageNearlyFull(quota.view(first.backend), now)
    ) {
      const window = quota.view(first.backend).reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
      const { group, label } = window;
      limits.push({ id: first.id, backend: first.backend, group, label, at: now, action: 'skipped', toBackend: null, resumeAt: null });
      state.dropped = true;
      return;
    }

    const finished = (id: string) => {
      const s = status.get(id);
      return s === undefined || s === 'done' || s === 'skipped';
    };
    const agentOf = (job: PlanJob): PlanAgentWork => state.redo.get(job.jobId)?.agent ?? job;
    const start = (job: PlanJob, folder: string, worktree: boolean) => {
      // A halt set while starting a sibling stops the rest
      if (state.halted) return;
      const redo = state.redo.get(job.jobId);
      let agent = agentOf(job);
      // An agent already found exhausted isn't tried again (the runner's `startJob`)
      const exhaustedUntil = state.exhausted[agent.backend] ?? 0;
      if (chain.fallback && exhaustedUntil > now) {
        const next = job.on ? fallbackFor(state, agent.backend) : null;
        if (!next) {
          const message = 'All available agents have reached their usage limit.';
          status.set(job.jobId, 'paused');
          limited.set(job.id, message);
          halt(state, earliestReset(state.exhausted, now) ?? exhaustedUntil, message);
          return;
        }
        agent = job.on!(next);
      }
      status.set(job.jobId, 'running');
      // A continued chat stays in its folder (its worktree too)
      begin(job, redo?.folder ?? folder, state, job.jobId, redo?.worktree ?? worktree, agent, redo?.share ?? 1);
    };
    const running = () => [...status.values()].filter((s) => s === 'running').length;

    if (!chain.allowParallel) {
      if (running() > 0) return;
      const next = chain.jobs.find((j) => status.get(j.jobId) === 'pending');
      if (next && free(state.redo.get(next.jobId)?.folder ?? chain.folder) && engineFree(agentOf(next))) {
        start(next, chain.folder, false);
      }
      return;
    }

    const ready = chain.jobs.filter((j) => status.get(j.jobId) === 'pending' && j.dependsOn.every(finished));
    if (!chain.worktrees) {
      const next = ready[0];
      if (next && running() === 0 && free(chain.folder) && engineFree(agentOf(next))) start(next, chain.folder, false);
      return;
    }
    const slotsLeft = Math.max(0, chain.maxParallel - running());
    const toStart = ready.slice(0, slotsLeft);
    const useWorktree = running() > 0 || toStart.length > 1 || !free(chain.folder);
    for (const job of toStart) {
      if (!engineFree(agentOf(job))) continue;
      if (useWorktree) start(job, `worktree:${job.id}`, true);
      else start(job, chain.folder, false);
    }
  };

  const ratesNow = () => {
    const rates = new Map<string, number>();
    for (const run of active) {
      for (const [key, cost] of Object.entries(run.agent.quota ?? {})) {
        const id = `${run.agent.backend}\u0000${key}`;
        rates.set(id, (rates.get(id) ?? 0) + costOf(cost) / run.full);
      }
    }
    return rates;
  };

  // Every pass starts or stops at least one thing or moves time forward, so this ends
  for (;;) {
    startQueued();
    for (const state of states) startChain(state);
    // A run that starts on a full window fails at once, which may free its folder for other work
    if (stopFull()) continue;

    const waits = [
      ...states.filter((s) => !s.dropped && (s.chain.notBefore ?? 0) > now).map((s) => s.chain.notBefore!),
      ...states.filter((s) => !s.dropped && s.halted && (s.resumeAt ?? 0) > now).map((s) => s.resumeAt!),
    ];
    const future = [...active.map((a) => a.end), ...waits];
    if (future.length === 0) break;
    const filled = quota.nextFull(ratesNow(), now);
    const reset = quota.nextReset(now);
    const next = Math.min(...future, filled ?? Infinity, reset ?? Infinity);
    for (const run of active) quota.add(run.agent.backend, run.agent.quota, costOf, (Math.min(next, run.end) - now) / run.full);
    now = next;

    for (let i = active.length - 1; i >= 0; i--) {
      const a = active[i]!;
      if (a.end > now) continue;
      active.splice(i, 1);
      hold(a.folder, -1);
      if (a.engine) engineInUse--;
      if (a.state && a.jobId) a.state.status.set(a.jobId, 'done');
      limited.delete(a.work.id);
    }
    stopFull();
    quota.reset(now, (backend, key) =>
      active.some((a) => a.agent.backend === backend && (a.agent.quota?.[key] ? costOf(a.agent.quota[key]!) > 0 : false))
    );
  }

  // Whatever never started (or a limit stopped for good) has no finish time
  const unfinished = new Set<string>();
  const block = (id: string, reason: ForecastBlockReason, message: string) => {
    unfinished.add(id);
    blocked.push({ id, reason, message });
  };
  // A lone turn a limit stopped; chain jobs are handled with their chain
  const inChain = new Set(states.flatMap((s) => s.chain.jobs.map((j) => j.id)));
  for (const [id, message] of limited) if (!inChain.has(id)) block(id, 'limit', message);
  for (const item of queued) {
    const why = item.blocked ?? { reason: 'waiting' as const, message: 'Waits for work that is blocked.' };
    block(item.id, why.reason, why.message);
  }
  for (const state of states) {
    if (state.dropped) continue;
    for (const job of state.chain.jobs) {
      const s = state.status.get(job.jobId);
      if (s !== 'pending' && s !== 'paused') continue;
      const own = limited.get(job.id);
      if (own) block(job.id, 'limit', own);
      else if (state.halted && !state.resumeAt) block(job.id, state.limited ? 'limit' : 'paused', state.message);
      else block(job.id, 'waiting', 'Waits for work that is blocked.');
    }
  }
  return { slots: slots.filter((s) => !unfinished.has(s.id)), blocked, limits, windows: quota.results() };
}
