import type { SessionBackend, ThinkingMode, UsageWindow } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';

/**
 * Run samples (Forecast): one row per finished turn (a chain job is a turn) with its duration and
 * how much of each plan window it used. Read from data the app already has: no model calls.
 */

export const MAX_RUN_SAMPLES = 2000;
/** A "before" reading older than this may miss use from elsewhere, so the delta is not trusted. */
export const QUOTA_STALE_MS = 15 * 60_000;
/** Reset times that differ by more than this belong to different windows. */
const RESET_JITTER_MS = 5 * 60_000;

export type RunOutcome = 'completed' | 'aborted' | 'max_steps' | 'error';

/** Why a quota delta can't be used. The sample's duration stays usable. */
export type QuotaUnusable = 'missing' | 'stale' | 'reset' | 'overlap';

export interface QuotaSample {
  group: string;
  label: string;
  /** Used %, unrounded where the source gives it. */
  before: number | null;
  after: number | null;
  resetsAtBefore: string | null;
  resetsAtAfter: string | null;
  unusable: QuotaUnusable | null;
}

export interface RunSample {
  /** Turn id, or `job:<chain>:<job>` for a backfilled job without one. */
  sourceKey: string;
  backend: SessionBackend;
  /** '' = the agent's default model. */
  model: string;
  thinkingMode: ThinkingMode;
  startedAt: number;
  endedAt: number;
  /** Time spent waiting for the user's approval; not part of the working time. */
  waitedMs: number;
  outcome: RunOutcome;
  quota: QuotaSample[];
}

export interface UsageSnapshot {
  windows: UsageWindow[];
  /** When the source got these numbers. */
  updatedAt: number;
}

export type UsageReader = (backend: SessionBackend) => Promise<UsageSnapshot | null>;

const percentOf = (w: UsageWindow) => w.usedPercentExact ?? w.usedPercent;

export function quotaDeltas(
  before: UsageSnapshot | null,
  after: UsageSnapshot | null,
  run: { startedAt: number; endedAt: number; overlapped: boolean }
): QuotaSample[] {
  const key = (w: UsageWindow) => `${w.group}\u0000${w.label}`;
  const b = new Map((before?.windows ?? []).map((w) => [key(w), w]));
  const a = new Map((after?.windows ?? []).map((w) => [key(w), w]));
  // Old numbers before the run, or none received while it ran
  const stale = Boolean(
    before && after && (before.updatedAt < run.startedAt - QUOTA_STALE_MS || after.updatedAt < run.startedAt)
  );

  return [...new Set([...b.keys(), ...a.keys()])].map((k) => {
    const x = b.get(k);
    const y = a.get(k);
    const resetX = x?.resetsAt ? Date.parse(x.resetsAt) : NaN;
    const resetY = y?.resetsAt ? Date.parse(y.resetsAt) : NaN;
    let unusable: QuotaUnusable | null = null;
    if (!x || !y) unusable = 'missing';
    else if (stale) unusable = 'stale';
    else if (resetX <= run.endedAt || Math.abs(resetY - resetX) > RESET_JITTER_MS || percentOf(y) < percentOf(x)) {
      unusable = 'reset';
    } else if (run.overlapped) unusable = 'overlap';
    const w = (x ?? y)!;
    return {
      group: w.group,
      label: w.label,
      before: x ? percentOf(x) : null,
      after: y ? percentOf(y) : null,
      resetsAtBefore: x?.resetsAt ?? null,
      resetsAtAfter: y?.resetsAt ?? null,
      unusable,
    };
  });
}

/** Durations of finished jobs in stored job chains (the only history there is from before this table). */
export function runSamplesFromChains(rows: unknown[]): RunSample[] {
  const out: RunSample[] = [];
  for (const row of rows) {
    const chain = row as { id?: unknown; jobs?: unknown } | null;
    if (!chain || typeof chain.id !== 'string' || !Array.isArray(chain.jobs)) continue;
    for (const job of chain.jobs as Array<Record<string, unknown> | null>) {
      if (!job || job.status !== 'done') continue;
      const { startedAt, finishedAt } = job;
      if (typeof startedAt !== 'number' || typeof finishedAt !== 'number' || finishedAt <= startedAt) continue;
      const backend = job.backend as SessionBackend;
      const model = {
        lmstudio: job.modelId,
        'claude-code': job.claudeModel,
        antigravity: job.antigravityModel,
        codex: job.codexModel,
      }[backend];
      if (model === undefined && !['lmstudio', 'claude-code', 'antigravity', 'codex'].includes(backend)) continue;
      out.push({
        sourceKey: typeof job.turnId === 'string' ? job.turnId : `job:${chain.id}:${String(job.id)}`,
        backend,
        model: typeof model === 'string' ? model : '',
        thinkingMode: (typeof job.thinkingMode === 'string' ? job.thinkingMode : 'default') as ThinkingMode,
        startedAt,
        endedAt: finishedAt,
        waitedMs: 0,
        outcome: 'completed',
        quota: [],
      });
    }
  }
  return out;
}

interface Tracked {
  backend: SessionBackend;
  model: string;
  thinkingMode: ThinkingMode;
  startedAt: number;
  before: Promise<UsageSnapshot | null>;
  after: Promise<UsageSnapshot | null> | null;
  outcome: RunOutcome;
  /** Set once the after-reading arrived: until then a new run on the agent can still spoil it. */
  measured: boolean;
  overlapped: boolean;
  waitingSince: number | null;
  waitedMs: number;
}

/** Follows each turn from start to settle and writes its sample. Never delays or fails a turn. */
export class RunSampleRecorder {
  private readonly runs = new Map<string, Tracked>();
  private readonly writing = new Set<Promise<void>>();

  constructor(
    private readonly db: LocalCodeDatabase,
    /** Replaceable in tests. */
    public readUsage: UsageReader
  ) {}

  private read(backend: SessionBackend): Promise<UsageSnapshot | null> {
    return Promise.resolve()
      .then(() => this.readUsage(backend))
      .catch(() => null);
  }

  begin(turnId: string, run: { backend: SessionBackend; model: string | null; thinkingMode?: ThinkingMode }): void {
    const overlapped = this.disturb(run.backend);
    this.runs.set(turnId, {
      backend: run.backend,
      model: run.model ?? '',
      thinkingMode: run.thinkingMode ?? 'default',
      startedAt: Date.now(),
      before: this.read(run.backend),
      after: null,
      outcome: 'error',
      measured: false,
      overlapped,
      waitingSince: null,
      waitedMs: 0,
    });
  }

  /**
   * Something else is using the agent's quota (another turn, a `/btw` question): the tracked runs
   * on it can't tell their own share apart. Returns true when there were any.
   */
  disturb(backend: SessionBackend): boolean {
    let found = false;
    for (const run of this.runs.values()) {
      if (run.backend !== backend || run.measured) continue;
      run.overlapped = true;
      found = true;
    }
    return found;
  }

  waiting(turnId: string, waiting: boolean): void {
    const run = this.runs.get(turnId);
    if (!run) return;
    if (waiting) run.waitingSince ??= Date.now();
    else if (run.waitingSince !== null) {
      run.waitedMs += Date.now() - run.waitingSince;
      run.waitingSince = null;
    }
  }

  /** Approval wait of a tracked turn so far, the open one included. */
  waitedMs(turnId: string): number {
    const run = this.runs.get(turnId);
    if (!run) return 0;
    return run.waitedMs + (run.waitingSince === null ? 0 : Date.now() - run.waitingSince);
  }

  /** The agent stopped: read the quota now, before anything else uses it. */
  end(turnId: string, outcome: RunOutcome): void {
    const run = this.runs.get(turnId);
    if (!run || run.after) return;
    this.waiting(turnId, false);
    run.outcome = outcome;
    run.after = this.read(run.backend).then((snapshot) => {
      run.measured = true;
      return snapshot;
    });
  }

  /** The turn settled (commit and push included): store its sample. */
  finish(turnId: string): void {
    const run = this.runs.get(turnId);
    if (!run?.after) return;
    const endedAt = Date.now();
    const writing: Promise<void> = Promise.all([run.before, run.after])
      .then(([before, after]) => {
        this.db.addRunSample({
          sourceKey: turnId,
          backend: run.backend,
          model: run.model,
          thinkingMode: run.thinkingMode,
          startedAt: run.startedAt,
          endedAt,
          waitedMs: run.waitedMs,
          outcome: run.outcome,
          quota: quotaDeltas(before, after, { startedAt: run.startedAt, endedAt, overlapped: run.overlapped }),
        });
      })
      .catch(() => {
        // Informational only (and the database may be closing)
      })
      .finally(() => {
        this.runs.delete(turnId);
        this.writing.delete(writing);
      });
    this.writing.add(writing);
  }

  /** Waits for samples being written (tests). */
  async idle(): Promise<void> {
    await Promise.all([...this.writing]);
  }
}
