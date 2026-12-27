import path from 'node:path';
import type {
  Forecast,
  ForecastAgentLoad,
  ForecastBlockedItem,
  ForecastConfidence,
  ForecastItem,
  ForecastLane,
  ForecastLimit,
  ForecastQuota,
  ForecastQuotaWindow,
  ForecastRange,
  Session,
  SessionBackend,
  ThinkingMode,
  UsageWindow,
  Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { MIN_REMAINING_MS, estimateDuration, remainingDuration, type DurationEstimate } from './forecast-estimate.js';
import {
  planForecast,
  type PlanAgentWork,
  type PlanChain,
  type PlanJob,
  type PlanQueued,
  type PlanResult,
  type PlanRunning,
  type PlanWork,
} from './forecast-plan.js';
import { MIN_QUOTA_SAMPLES, USAGE_STALE_MS, estimateQuotaCosts, riskOf, windowKey, type PlanWindowResult } from './forecast-quota.js';
import type { ChainFallbackAgent, ChainJob, JobChain } from './job-chains.js';
import type { RunSample, UsageSnapshot } from './run-samples.js';
import { MISSED_AFTER_MS, nextRunAfter, type Schedule } from './schedules.js';
import { queuedBatch, type QueuedTurn } from './turn-queue.js';
import { repoWorkspaceIds } from './repo-group.js';
import { expireUsageWindows } from './usage-windows.js';

/** Gathers the daemon's planned work and turns it into `GET /api/forecast`. No model calls. */

const DAY_MS = 24 * 60 * 60_000;
/** Most runs of one schedule shown for the next 24 hours. */
const MAX_SCHEDULE_RUNS = 24;

export interface ForecastRun {
  sessionId: string;
  turnId: string;
  startedAt: number;
  waitedMs: number;
  /** Model the turn was started with, when known. */
  model: string | null;
  readOnly: boolean;
  /** Read-only because of the chat's Plan first switch, not a code review. */
  planTurn?: boolean;
  waitingApproval: boolean;
}

export interface ForecastSource {
  db: LocalCodeDatabase;
  runs: ForecastRun[];
  chains: JobChain[];
  queue: QueuedTurn[];
  schedules: Schedule[];
  /** Why the chat can't take a turn without the user, when it can't (open in a terminal). */
  blockedReason(session: Session): string | null;
  /** Current plan windows per agent; without them no quota is predicted. */
  usage?: Partial<Record<SessionBackend, UsageSnapshot | null>>;
  /** Fallback agents that can run a job right now. */
  available?: SessionBackend[];
  /** Agents a chain already found over their limit, with when they reset. */
  exhaustedBackends?(chainId: string): Partial<Record<SessionBackend, number>>;
}

type Meta = Omit<ForecastBlockedItem, 'reason' | 'message'> & {
  model: string | null;
  effort: ThinkingMode;
  estimate: DurationEstimate;
  duration: { medianMs: number; p80Ms: number };
  startedAt: number | null;
  /** Models of the fallback agents the work may move to. */
  moves: Map<SessionBackend, string | null>;
};

export function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

const sessionModel = (s: Session) =>
  ({ lmstudio: s.modelId, 'claude-code': s.claudeModel, antigravity: s.antigravityModel, codex: s.codexModel })[s.backend] ??
  null;

const jobModel = (j: ChainJob | Schedule['settings']) =>
  ({ lmstudio: j.modelId, 'claude-code': j.claudeModel, antigravity: j.antigravityModel, codex: j.codexModel })[j.backend] ??
  null;

function haltOf(chain: JobChain): PlanChain['halt'] {
  if (chain.status !== 'paused' && !chain.pauseRequested) return null;
  const paused = chain.jobs.find((j) => j.status === 'paused');
  const reason = chain.pauseReason ?? paused?.reason ?? 'user';
  const message = chain.pauseMessage ?? paused?.message;
  return {
    resumeAt: chain.autoResume && chain.resumeAt ? chain.resumeAt : null,
    message: reason === 'user' ? 'Paused by you.' : message || `Paused (${reason.replace(/_/g, ' ')}).`,
  };
}

/** When the schedule runs in the next 24 hours (a due run counts as now). */
export function scheduleTimes(s: Schedule, now: number): number[] {
  const times: number[] = [];
  const next = s.enabled ? s.nextRunAt : null;
  const due = next !== null && next <= now && (s.pendingSince !== null || s.catchUp || now - next <= MISSED_AFTER_MS);
  if (s.runRequested || (s.enabled && s.pendingSince !== null) || due) times.push(now);
  if (!s.enabled || next === null) return times;
  let t: number | null = next > now ? next : nextRunAfter(s.rule, now, next);
  while (t !== null && t <= now + DAY_MS && times.length < MAX_SCHEDULE_RUNS) {
    times.push(t);
    t = nextRunAfter(s.rule, t, t);
  }
  return times;
}

export function buildForecast(source: ForecastSource, now = Date.now()): Forecast {
  const { db } = source;
  const samples: RunSample[] = db.listRunSamples();
  const native = db.getSettings().localProvider === 'native';
  const workspaces = new Map<string, Workspace | null>();
  const workspaceOf = (id: string) => {
    if (!workspaces.has(id)) workspaces.set(id, db.getWorkspace(id));
    return workspaces.get(id) ?? null;
  };
  /** One key per repo group, as the daemon's queue and queued chains see it. */
  const repoOf = (workspaceId: string) => [...repoWorkspaceIds(db, workspaceId)].sort()[0]!;
  const nameOf = (w: Workspace) => w.displayName || w.name;

  // Plan windows as of now, per agent
  const windows: Partial<Record<SessionBackend, UsageWindow[]>> = {};
  for (const [backend, usage] of Object.entries(source.usage ?? {}) as Array<[SessionBackend, UsageSnapshot | null]>) {
    if (usage) windows[backend] = expireUsageWindows(usage.windows, now);
  }
  const costsOf = (backend: SessionBackend, model: string | null) =>
    estimateQuotaCosts(samples, backend, model, windows[backend] ?? []);
  const engineOf = (backend: SessionBackend) => native && backend === 'lmstudio';

  const meta = new Map<string, Meta>();
  const laneInfo = new Map<string, Omit<ForecastLane, 'itemIds'>>();
  const addLane = (id: string, workspace: Workspace, suffix: string | null) => {
    laneInfo.set(id, {
      id,
      label: suffix ? `${nameOf(workspace)} · ${suffix}` : nameOf(workspace),
      workspaceId: workspace.id,
      worktree: suffix !== null,
    });
  };
  const sharedFolder = (workspace: Workspace) => {
    const key = folderKey(workspace.path);
    addLane(key, workspace, null);
    return key;
  };
  const sessionFolder = (session: Session, workspace: Workspace) => {
    if (!session.worktreePath) return sharedFolder(workspace);
    const key = folderKey(session.worktreePath);
    addLane(key, workspace, session.worktreeBranch ?? 'worktree');
    return key;
  };

  /** Registers one piece of work and returns what the scheduler needs of it. */
  const work = (
    fields: Omit<Meta, 'estimate' | 'duration' | 'startedAt' | 'moves'>,
    running?: { elapsedMs: number; startedAt: number }
  ): PlanWork => {
    const estimate = estimateDuration(samples, { backend: fields.backend, model: fields.model, thinkingMode: fields.effort });
    const duration = running
      ? remainingDuration(estimate, running.elapsedMs)
      : { medianMs: estimate.medianMs, p80Ms: estimate.p80Ms };
    meta.set(fields.id, { ...fields, estimate, duration, startedAt: running?.startedAt ?? null, moves: new Map() });
    return {
      id: fields.id,
      kind: fields.kind,
      backend: fields.backend,
      engine: engineOf(fields.backend),
      duration,
      quota: costsOf(fields.backend, fields.model),
      ...(running ? { elapsedMs: running.elapsedMs } : {}),
    };
  };

  /** The same chain job on a fallback agent (the chain keeps the job's own model when none is picked). */
  const onAgent = (id: string, job: ChainJob) => (agent: ChainFallbackAgent): PlanAgentWork => {
    const model = agent.model ?? jobModel({ ...job, backend: agent.backend });
    meta.get(id)!.moves.set(agent.backend, model);
    const estimate = estimateDuration(samples, { backend: agent.backend, model, thinkingMode: job.thinkingMode });
    return {
      backend: agent.backend,
      engine: engineOf(agent.backend),
      duration: { medianMs: estimate.medianMs, p80Ms: estimate.p80Ms },
      quota: costsOf(agent.backend, model),
    };
  };

  const running: PlanRunning[] = [];
  const chains: PlanChain[] = [];
  const runBySession = new Map(source.runs.map((r) => [r.sessionId, r]));
  const taken = new Set<string>();
  const scheduleOfChain = new Map<string, string>();
  for (const s of source.schedules) {
    if (s.lastRun?.status === 'running' && s.lastRun.chainId) scheduleOfChain.set(s.lastRun.chainId, s.id);
  }

  const addRunning = (
    session: Session,
    workspace: Workspace,
    run: ForecastRun | null,
    fields: Pick<Meta, 'id' | 'kind' | 'title' | 'backend' | 'model' | 'effort' | 'chainId' | 'jobId' | 'scheduleId'>
  ) => {
    const startedAt = run?.startedAt ?? now;
    const planned = work(
      { ...fields, workspaceId: workspace.id, sessionId: session.id },
      { elapsedMs: Math.max(0, now - startedAt - (run?.waitedMs ?? 0)), startedAt }
    );
    // Only the commit and push are left
    if (!run) {
      planned.duration = meta.get(fields.id)!.duration = { medianMs: MIN_REMAINING_MS, p80Ms: MIN_REMAINING_MS };
      planned.quota = undefined;
    }
    let folder: string | null = null;
    const readOnlyKind = run?.planTurn ? 'plan' : 'review';
    if (run?.readOnly) addLane(`${readOnlyKind}:${run.turnId}`, workspace, readOnlyKind);
    else folder = sessionFolder(session, workspace);
    running.push({
      ...planned,
      folder,
      sessionId: session.id,
      repo: repoOf(workspace.id),
      waitingApproval: run?.waitingApproval ?? false,
      startedAt,
    });
  };

  // Job chains, oldest first (the order they get a free folder)
  for (const chain of [...source.chains].sort((a, b) => a.createdAt - b.createdAt)) {
    if (chain.status === 'done' || chain.status === 'cancelled') continue;
    const workspace = workspaceOf(chain.workspaceId);
    if (!workspace) continue;
    const scheduleId = scheduleOfChain.get(chain.id) ?? null;
    const jobs: PlanJob[] = chain.jobs.map((job) => {
      const id = `job:${chain.id}:${job.id}`;
      const fields = {
        id,
        kind: 'chain_job' as const,
        title: job.title,
        backend: job.backend,
        model: jobModel(job),
        effort: job.thinkingMode,
        chainId: chain.id,
        jobId: job.id,
        scheduleId,
      };
      const session = job.status === 'running' && job.sessionId ? db.getSession(job.sessionId) : null;
      let planned: PlanWork;
      if (session) {
        const run = runBySession.get(session.id) ?? null;
        if (run) taken.add(run.turnId);
        addRunning(session, workspace, run, fields);
        planned = running[running.length - 1]!;
      } else {
        const open = job.status === 'pending' || job.status === 'paused';
        planned = open
          ? work({ ...fields, workspaceId: workspace.id, sessionId: job.sessionId })
          : { id, kind: 'chain_job', backend: job.backend, engine: false, duration: { medianMs: 0, p80Ms: 0 } };
      }
      // A job marked running whose chat is gone is over
      const status = job.status === 'running' && !session ? 'done' : job.status;
      // The running turn and the job are one object to the scheduler: a fallback needs both
      planned.on = onAgent(id, job);
      return { ...planned, jobId: job.id, status, dependsOn: job.dependsOn };
    });
    chains.push({
      id: chain.id,
      folder: sharedFolder(workspace),
      repo: repoOf(workspace.id),
      ...(chain.status === 'queued' ? { startAfter: chain.startAfter ?? [] } : {}),
      jobSessions: chain.jobs.flatMap((j) => (j.sessionId ? [j.sessionId] : [])),
      allowParallel: chain.allowParallel,
      maxParallel: chain.maxParallel,
      worktrees: workspace.autoPush === true,
      halt: haltOf(chain),
      jobs,
      autoResume: chain.autoResume,
      fallback: chain.allowAgentFallback
        ? { agents: chain.fallbackAgents, exhausted: source.exhaustedBackends?.(chain.id) ?? {} }
        : null,
      ...(scheduleId ? { scheduleId } : {}),
    });
  }

  // Every other running turn
  for (const run of source.runs) {
    if (taken.has(run.turnId)) continue;
    const session = db.getSession(run.sessionId);
    const workspace = session ? workspaceOf(session.workspaceId) : null;
    if (!session || !workspace) continue;
    const schedule = source.schedules.find((s) => s.lastRun?.status === 'running' && s.lastRun.sessionId === session.id);
    addRunning(session, workspace, run, {
      id: `turn:${run.turnId}`,
      kind: 'turn',
      title: session.title,
      backend: session.backend,
      model: run.model ?? sessionModel(session),
      effort: session.thinkingMode ?? 'default',
      chainId: null,
      jobId: null,
      scheduleId: schedule?.id ?? null,
    });
    // So the schedule's next run is skipped while this one is unfinished
    if (schedule) {
      chains.push({
        id: `run:${schedule.id}`,
        folder: sharedFolder(workspace),
        repo: repoOf(workspace.id),
        allowParallel: false,
        maxParallel: 1,
        worktrees: false,
        halt: null,
        jobs: [{ ...running[running.length - 1]!, jobId: run.turnId, status: 'running', dependsOn: [] }],
        scheduleId: schedule.id,
      });
    }
  }

  // Queued messages, grouped the way they are sent
  const queued: PlanQueued[] = [];
  let waiting = [...source.queue];
  while (waiting.length > 0) {
    const batch = queuedBatch(waiting, waiting[0]!);
    const item = batch[0]!;
    waiting = waiting.filter((q) => !batch.includes(q));
    const session = db.getSession(item.sessionId);
    const workspace = session ? workspaceOf(session.workspaceId) : null;
    if (!session || !workspace) continue;
    const planned = work({
      id: `queued:${item.id}`,
      kind: 'queued',
      title: session.title,
      backend: session.backend,
      model: session.backend === 'lmstudio' ? (item.modelId ?? session.modelId ?? null) : sessionModel(session),
      effort: session.thinkingMode ?? 'default',
      workspaceId: workspace.id,
      sessionId: session.id,
      chainId: null,
      jobId: null,
      scheduleId: null,
    });
    const blockedBy = source.blockedReason(session);
    queued.push({
      ...planned,
      folder: sessionFolder(session, workspace),
      sessionId: session.id,
      repo: repoOf(workspace.id),
      ...(item.waitForRepo ? { waitForRepo: true, afterChains: item.afterChains ?? [] } : {}),
      ...(blockedBy ? { blocked: { reason: 'terminal' as const, message: blockedBy } } : {}),
    });
  }

  // Schedule runs of the next 24 hours, by time
  const scheduled: PlanChain[] = [];
  for (const s of source.schedules) {
    const workspace = workspaceOf(s.workspaceId);
    if (!workspace) continue;
    const parts = s.target.kind === 'chain' ? s.target.jobs.map((j) => j.title) : [null];
    scheduleTimes(s, now).forEach((at, i) => {
      const jobs: PlanJob[] = parts.map((part, j) => ({
        ...work({
          id: `schedule:${s.id}:${i}:${j}`,
          kind: 'schedule',
          title: part ? `${s.name}: ${part}` : s.name,
          backend: s.settings.backend,
          model: jobModel(s.settings),
          effort: s.settings.thinkingMode,
          workspaceId: workspace.id,
          sessionId: null,
          chainId: null,
          jobId: null,
          scheduleId: s.id,
        }),
        jobId: `${i}:${j}`,
        status: 'pending',
        dependsOn: [],
      }));
      scheduled.push({
        id: `schedule:${s.id}:${i}`,
        folder: sharedFolder(workspace),
        repo: repoOf(workspace.id),
        allowParallel: false,
        maxParallel: 1,
        worktrees: false,
        halt: null,
        jobs,
        notBefore: at,
        scheduleId: s.id,
        // The runner's own rules: its chains resume by themselves, and a scheduled run is skipped
        // when the agent's usage is nearly full ("Run now" isn't)
        autoResume: s.target.kind === 'chain',
        skipWhenNearlyFull: !(s.runRequested && i === 0),
      });
    });
  }
  chains.push(...scheduled.sort((a, b) => a.notBefore! - b.notBefore!));

  const input = { now, running, queued, chains, quota: { windows, available: new Set(source.available ?? []) } };
  const median = planForecast(input, (d) => d.medianMs, (c) => c.median);
  const slow = planForecast(input, (d) => d.p80Ms, (c) => c.p80);
  const slowSlots = new Map(slow.slots.map((s) => [s.id, s]));

  const range = (earliest: number, latest: number): ForecastRange => ({ earliest, latest: Math.max(earliest, latest) });
  const lanes = new Map<string, ForecastLane>();
  const items: ForecastItem[] = [...median.slots]
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((slot) => {
      const { estimate, duration, startedAt, moves, ...fields } = meta.get(slot.id)!;
      const late = slowSlots.get(slot.id) ?? slot;
      let laneId = slot.folder;
      if (!laneId) laneId = `review:${slot.id.slice('turn:'.length)}`;
      else if (slot.worktree) addLane(laneId, workspaceOf(fields.workspaceId)!, 'worktree');
      const lane = lanes.get(laneId) ?? { ...laneInfo.get(laneId)!, itemIds: [] };
      lane.itemIds.push(slot.id);
      lanes.set(laneId, lane);
      const moved =
        slot.backend === fields.backend
          ? {}
          : { backend: slot.backend, model: moves.get(slot.backend) ?? null, movedFrom: fields.backend };
      return {
        ...fields,
        ...moved,
        laneId,
        state: startedAt === null ? 'planned' : 'running',
        startAt: startedAt === null ? range(slot.start, late.start) : range(startedAt, startedAt),
        endAt: range(slot.end, late.end),
        remaining: duration,
        sampleCount: estimate.sampleCount,
        confidence: estimate.confidence,
      };
    });

  const blocked: ForecastBlockedItem[] = median.blocked.map(({ id, reason, message }) => {
    const { estimate: _e, duration: _d, startedAt: _s, moves: _v, model: _m, effort: _f, ...fields } = meta.get(id)!;
    return { ...fields, reason, message };
  });

  return {
    generatedAt: now,
    finish: finishOf(items),
    confidence: overallConfidence(items),
    items,
    lanes: [...lanes.values()],
    blocked,
    agents: agentLoads(items, blocked),
    quota: quotaOf(median, slow, source, meta, now),
  };
}

/** A confidence one step lower for old usage numbers. */
function quotaConfidence(samples: number, stale: boolean): ForecastConfidence {
  if (samples < MIN_QUOTA_SAMPLES) return 'none';
  const level = CONFIDENCE.indexOf(samples >= 2 * MIN_QUOTA_SAMPLES ? 'high' : 'medium');
  return CONFIDENCE[stale ? level - 1 : level]!;
}

function quotaOf(median: PlanResult, slow: PlanResult, source: ForecastSource, meta: Map<string, Meta>, now: number): ForecastQuota {
  const stale = (backend: SessionBackend) => now - (source.usage?.[backend]?.updatedAt ?? 0) > USAGE_STALE_MS;
  const keyOf = (w: PlanWindowResult) => `${w.backend}\u0000${w.key}`;
  const byKey = new Map<string, { m?: PlanWindowResult; p?: PlanWindowResult }>();
  for (const w of median.windows) byKey.set(keyOf(w), { m: w });
  for (const w of slow.windows) byKey.set(keyOf(w), { ...byKey.get(keyOf(w)), p: w });

  /** Whole percent for display: never rounds up to the 100 that means "full". */
  const shown = (v: number) => Math.min(100, Math.floor(v + 1e-6));
  const windows: ForecastQuotaWindow[] = [...byKey.values()].map(({ m, p }) => {
    const any = (m ?? p)!;
    const { backend, window } = any;
    const used = window.usedPercentExact ?? window.usedPercent;
    const samples = Math.min(m?.samples ?? Infinity, p?.samples ?? Infinity);
    const learning = samples < MIN_QUOTA_SAMPLES;
    const current = m?.current ?? used;
    const peak = m?.peak ?? used;
    const slowPeak = Math.max(p?.peak ?? used, peak);
    const full = peak >= 100 - 1e-6;
    return {
      backend,
      group: window.group,
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.reset ? null : window.resetsAt,
      projected: learning ? null : { median: shown(current), p80: shown(Math.max(p?.current ?? used, current)) },
      risk: full ? 'likely' : learning ? 'unknown' : riskOf(peak, slowPeak),
      samples,
      neededSamples: MIN_QUOTA_SAMPLES,
      confidence: quotaConfidence(samples, stale(backend)),
      stale: stale(backend),
      assumedReset: Boolean(m?.assumedReset || p?.assumedReset),
    };
  });

  const limits = new Map<string, ForecastLimit>();
  for (const [result, likely] of [[median, true], [slow, false]] as const) {
    const seen = new Set<string>();
    for (const l of result.limits) {
      const key = [l.id, l.backend, l.group, l.label, l.action].join('\u0000');
      if (seen.has(key)) continue;
      seen.add(key);
      const known = limits.get(key);
      if (known) {
        known.at = { earliest: Math.min(known.at.earliest, l.at), latest: Math.max(known.at.latest, l.at) };
        continue;
      }
      const work = meta.get(l.id)!;
      const chain = work.chainId ? source.chains.find((c) => c.id === work.chainId) : undefined;
      const window = windows.find((w) => w.backend === l.backend && windowKey(w) === windowKey(l));
      limits.set(key, {
        backend: l.backend,
        group: l.group,
        label: l.label,
        workId: l.id,
        kind: work.kind,
        title: work.title,
        chainId: work.chainId,
        chainTitle: chain?.title ?? null,
        jobNumber: chain ? chain.jobs.findIndex((j) => j.id === work.jobId) + 1 || null : null,
        sessionId: work.sessionId,
        at: { earliest: l.at, latest: l.at },
        likely,
        action: l.action,
        toBackend: l.toBackend,
        resumeAt: l.resumeAt,
        assumedReset: window?.assumedReset ?? false,
        confidence: window?.confidence ?? 'none',
      });
    }
  }
  return { windows, limits: [...limits.values()].sort((a, b) => a.at.earliest - b.at.earliest) };
}

function finishOf(items: ForecastItem[]): ForecastRange | null {
  if (items.length === 0) return null;
  return {
    earliest: Math.max(...items.map((i) => i.endAt.earliest)),
    latest: Math.max(...items.map((i) => i.endAt.latest)),
  };
}

const CONFIDENCE: ForecastConfidence[] = ['none', 'low', 'medium', 'high'];

/** Confidence of the items, weighted by how long each takes, rounded down. */
function overallConfidence(items: ForecastItem[]): ForecastConfidence {
  const total = items.reduce((sum, i) => sum + i.remaining.medianMs, 0);
  if (total <= 0) return 'none';
  const score = items.reduce((sum, i) => sum + CONFIDENCE.indexOf(i.confidence) * i.remaining.medianMs, 0) / total;
  return CONFIDENCE[Math.floor(score + 1e-9)]!;
}

function agentLoads(items: ForecastItem[], blocked: ForecastBlockedItem[]): ForecastAgentLoad[] {
  const backends = new Set<SessionBackend>([...items, ...blocked].map((i) => i.backend));
  return [...backends].map((backend) => {
    const own = items.filter((i) => i.backend === backend);
    return {
      backend,
      running: own.filter((i) => i.state === 'running').length,
      planned: own.filter((i) => i.state === 'planned').length,
      blocked: blocked.filter((i) => i.backend === backend).length,
      remaining: {
        medianMs: own.reduce((sum, i) => sum + i.remaining.medianMs, 0),
        p80Ms: own.reduce((sum, i) => sum + i.remaining.p80Ms, 0),
      },
      finishAt: finishOf(own),
    };
  });
}
