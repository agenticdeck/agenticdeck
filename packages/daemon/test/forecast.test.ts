import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Forecast, ForecastDuration, SessionBackend } from '@local-code/core';
import { parseClaudeRateLimitEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  DEFAULT_DURATIONS,
  MIN_REMAINING_MS,
  estimateDuration,
  remainingDuration,
  sampleDuration,
} from '../src/runtime/forecast-estimate.js';
import { planForecast, type PlanChain, type PlanInput, type PlanJob, type PlanRunning } from '../src/runtime/forecast-plan.js';
import { buildForecast, scheduleTimes, type ForecastSource } from '../src/runtime/forecast.js';
import { MAX_RUN_SAMPLES, QUOTA_STALE_MS, quotaDeltas, type RunSample } from '../src/runtime/run-samples.js';
import type { ChainJob, JobChain } from '../src/runtime/job-chains.js';
import type { Schedule } from '../src/runtime/schedules.js';

type TurnOpts = {
  sessionId: string;
  turnId: string;
  onEvent(e: object): void;
  onUsage?(windows: object[]): void;
  onMessagePersist(m: object): void;
};

/** Stand-in for the Claude Code CLI: finishes each turn when the test says so. */
const turns: Array<{ finish(): void }> = [];
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: (o: TurnOpts) =>
    new Promise((resolve) => {
      turns.push({
        finish() {
          o.onUsage?.([
            { group: 'Claude', label: '5-hour limit', usedPercent: 12, usedPercentExact: 12.4, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
          ]);
          const message = { id: `msg_${o.turnId}`, sessionId: o.sessionId, turnId: o.turnId, role: 'assistant', content: 'done', createdAt: Date.now() };
          o.onMessagePersist(message);
          o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
          o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
          resolve({ status: 'completed' });
        },
      });
    }),
}));

const MIN = 60_000;
const HOUR = 60 * MIN;

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;
let home = '';
const tmpDirs: string[] = [];

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-forecast-'));
  tmpDirs.push(home);
  process.env.LOCAL_CODE_HOME = home;
  turns.length = 0;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const sample = (minutes: number, over: Partial<RunSample> = {}): RunSample => ({
  sourceKey: `t${Math.random()}`,
  backend: 'claude-code',
  model: 'opus',
  thinkingMode: 'high',
  startedAt: 1_000_000,
  endedAt: 1_000_000 + minutes * MIN,
  waitedMs: 0,
  outcome: 'completed',
  quota: [],
  ...over,
});

const doneJob = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: id,
  prompt: 'p',
  status: 'done',
  backend: 'claude-code',
  claudeModel: 'opus',
  thinkingMode: 'high',
  turnId: `turn_${id}`,
  startedAt: 1_000_000,
  finishedAt: 1_000_000 + 4 * MIN,
  dependsOn: [],
  ...over,
});

describe('run sample table', () => {
  it('is added to an existing database once, backfilled from finished chain jobs only, and capped', async () => {
    const dbPath = path.join(home, 'state.db');
    let db = new LocalCodeDatabase(dbPath);
    const workspace = db.createOrOpenWorkspace(home, 'ws');
    const chain = {
      id: 'chain_a',
      workspaceId: workspace.id,
      status: 'paused',
      createdAt: 1,
      updatedAt: 1,
      jobs: [
        doneJob('one'),
        doneJob('two', { turnId: null }),
        doneJob('failed', { status: 'paused' }),
        doneJob('nostart', { startedAt: null }),
      ],
    };
    db.saveJobChain(chain);
    db.close();
    // A database from before this feature
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE run_samples; DELETE FROM settings WHERE key = 'meta:runSamplesBackfilled'");
    raw.close();

    db = new LocalCodeDatabase(dbPath);
    const rows = db.listRunSamples();
    expect(rows.map((r) => r.sourceKey).sort()).toEqual(['job:chain_a:two', 'turn_one']);
    expect(rows[0]).toMatchObject({ backend: 'claude-code', model: 'opus', thinkingMode: 'high', outcome: 'completed' });
    db.close();

    db = new LocalCodeDatabase(dbPath);
    expect(db.listRunSamples()).toHaveLength(2);
    for (let i = 0; i < MAX_RUN_SAMPLES; i++) db.addRunSample(sample(1, { sourceKey: `n${i}`, endedAt: 2_000_000 + i }));
    const capped = db.listRunSamples();
    expect(capped).toHaveLength(MAX_RUN_SAMPLES);
    // The oldest (the backfilled ones) went first
    expect(capped.some((r) => r.sourceKey === 'turn_one')).toBe(false);
    db.close();
  });
});

describe('quota deltas', () => {
  const resetsAt = new Date(100 * HOUR).toISOString();
  const run = { startedAt: 10 * HOUR, endedAt: 10 * HOUR + 5 * MIN, overlapped: false };
  const snapshot = (usedPercent: number, updatedAt: number, over: object = {}) => ({
    updatedAt,
    windows: [{ group: 'Claude', label: '5-hour limit', usedPercent, resetsAt, ...over }],
  });
  const one = (...args: Parameters<typeof quotaDeltas>) => quotaDeltas(...args)[0]!;

  it('keeps unrounded values and marks what cannot be trusted', () => {
    const before = snapshot(10, run.startedAt - MIN, { usedPercentExact: 10.4 });
    const after = snapshot(12, run.endedAt);
    expect(one(before, after, run)).toMatchObject({ before: 10.4, after: 12, unusable: null });
    expect(one(before, after, { ...run, overlapped: true }).unusable).toBe('overlap');
    expect(one(snapshot(10, run.startedAt - QUOTA_STALE_MS - 1), after, run).unusable).toBe('stale');
    // Nothing new arrived while it ran
    expect(one(before, before, run).unusable).toBe('stale');
    expect(one(before, snapshot(1, run.endedAt), run).unusable).toBe('reset');
    expect(one(before, snapshot(12, run.endedAt, { resetsAt: new Date(105 * HOUR).toISOString() }), run).unusable).toBe('reset');
    const passed = { resetsAt: new Date(run.startedAt + MIN).toISOString() };
    expect(one(snapshot(10, run.startedAt, passed), snapshot(12, run.endedAt, passed), run).unusable).toBe('reset');
    expect(one(null, after, run)).toMatchObject({ before: null, unusable: 'missing' });
    expect(one(before, null, run).unusable).toBe('missing');
    expect(quotaDeltas(null, null, run)).toEqual([]);
  });

  it('gets the unrounded percentage from the source without changing the shown one', () => {
    const windows = parseClaudeRateLimitEvent({
      rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.1234 }, seven_day: { utilization: 0.58 } } },
    })!;
    expect(windows[0]).toMatchObject({ usedPercent: 12, usedPercentExact: 12.34 });
    expect(windows[1]).toMatchObject({ usedPercent: 58 });
    expect(windows[1]).not.toHaveProperty('usedPercentExact');
  });
});

describe('estimator', () => {
  const target = { backend: 'claude-code' as SessionBackend, model: 'opus', thinkingMode: 'high' as const };

  it('uses only completed runs, without the approval wait', () => {
    expect(sampleDuration(sample(5, { waitedMs: 3 * MIN }))).toBe(2 * MIN);
    for (const outcome of ['aborted', 'error', 'max_steps'] as const) expect(sampleDuration(sample(5, { outcome }))).toBeNull();
    expect(sampleDuration(sample(0))).toBeNull();
    expect(sampleDuration(sample(48 * 60))).toBeNull();
    const bad = [sample(90, { outcome: 'error' }), sample(90, { backend: 'codex' })];
    expect(estimateDuration([...bad, sample(2), sample(4), sample(6)], target)).toMatchObject({
      medianMs: 4 * MIN,
      p80Ms: 5.2 * MIN,
      sampleCount: 3,
    });
  });

  it('falls back from effort to model to backend to the default', () => {
    const exact = [sample(1), sample(1), sample(1)];
    const model = [3, 3, 3].map((m) => sample(m, { thinkingMode: 'low' }));
    const backend = [9, 9, 9].map((m) => sample(m, { model: 'sonnet' }));
    expect(estimateDuration([...exact, ...model, ...backend], target)).toMatchObject({ level: 'exact', medianMs: MIN, confidence: 'low' });
    expect(estimateDuration([...exact.slice(0, 2), ...model, ...backend], target)).toMatchObject({ level: 'model', sampleCount: 5, confidence: 'medium' });
    expect(estimateDuration(backend, target)).toMatchObject({ level: 'backend', medianMs: 9 * MIN });
    expect(estimateDuration([sample(1)], target)).toMatchObject({
      level: 'default',
      confidence: 'none',
      sampleCount: 0,
      ...DEFAULT_DURATIONS['claude-code'],
    });
  });

  it('never leaves a running turn with no time left', () => {
    const estimate = { medianMs: 10 * MIN, p80Ms: 20 * MIN };
    expect(remainingDuration(estimate, 4 * MIN)).toEqual({ medianMs: 6 * MIN, p80Ms: 16 * MIN });
    for (const elapsed of [10, 15, 20, 200]) {
      const left = remainingDuration(estimate, elapsed * MIN);
      expect(left.medianMs).toBeGreaterThanOrEqual(MIN_REMAINING_MS);
      expect(left.p80Ms).toBeGreaterThanOrEqual(left.medianMs);
    }
  });
});

describe('scheduler', () => {
  const d = (minutes: number): ForecastDuration => ({ medianMs: minutes * MIN, p80Ms: minutes * 2 * MIN });
  const job = (jobId: string, over: Partial<PlanJob> = {}): PlanJob => ({
    id: jobId,
    jobId,
    kind: 'chain_job',
    backend: 'claude-code',
    engine: false,
    duration: d(10),
    status: 'pending',
    dependsOn: [],
    ...over,
  });
  const chain = (jobs: PlanJob[], over: Partial<PlanChain> = {}): PlanChain => ({
    id: 'c',
    folder: 'main',
    allowParallel: false,
    maxParallel: 3,
    worktrees: true,
    halt: null,
    jobs,
    ...over,
  });
  const turn = (over: Partial<PlanRunning> = {}): PlanRunning => ({
    id: 'run',
    kind: 'turn',
    backend: 'claude-code',
    engine: false,
    duration: d(5),
    folder: 'main',
    sessionId: 's1',
    waitingApproval: false,
    startedAt: 0,
    ...over,
  });
  const plan = (over: Partial<PlanInput>) => {
    const result = planForecast({ now: 0, running: [], queued: [], chains: [], ...over }, (x) => x.medianMs);
    const at = Object.fromEntries(result.slots.map((s) => [s.id, [s.start / MIN, s.end / MIN]]));
    const blocked = Object.fromEntries(result.blocked.map((b) => [b.id, b.reason]));
    return { ...result, at, blocked };
  };

  it('runs a serial chain one job at a time, in list order', () => {
    const jobs = [job('a'), job('b'), job('c', { duration: d(5) })];
    expect(plan({ chains: [chain(jobs)] }).at).toEqual({ a: [0, 10], b: [10, 20], c: [20, 25] });
  });

  it('runs ready jobs side by side up to maxParallel, after what they depend on', () => {
    const jobs = [job('a'), job('b'), job('c'), job('d', { dependsOn: ['a', 'b', 'c'] })];
    const parallel = chain(jobs, { allowParallel: true, maxParallel: 2 });
    expect(plan({ chains: [parallel] }).at).toEqual({ a: [0, 10], b: [0, 10], c: [10, 20], d: [20, 30] });
    // Without "Always push" there are no worktrees: one at a time in the checkout
    expect(plan({ chains: [{ ...parallel, worktrees: false }] }).at.d).toEqual([30, 40]);
  });

  it('allows one turn per folder: queued messages before chain jobs', () => {
    const result = plan({
      running: [turn()],
      queued: [{ id: 'q', kind: 'queued', backend: 'claude-code', engine: false, duration: d(2), folder: 'main', sessionId: 's2' }],
      chains: [chain([job('a')])],
    });
    expect(result.at).toEqual({ run: [0, 5], q: [5, 7], a: [7, 17] });
  });

  it('gives the built-in engine one turn at a time across folders', () => {
    const local = { backend: 'lmstudio' as const, engine: true };
    const result = plan({
      running: [turn({ ...local, id: 'r1' }), turn({ ...local, id: 'r2', folder: 'other', sessionId: 's2', startedAt: 1 })],
      chains: [chain([job('a', local)], { folder: 'third' }), chain([job('cloud')], { id: 'c2', folder: 'fourth' })],
    });
    expect(result.at).toEqual({ r1: [0, 5], r2: [0, 10], a: [10, 20], cloud: [0, 10] });
  });

  it('reports work behind an approval or a manual pause as blocked, without a finish time', () => {
    const result = plan({
      running: [turn({ waitingApproval: true })],
      chains: [
        chain([job('a')]),
        chain([job('p', { status: 'paused' }), job('q')], { id: 'c2', folder: 'x', halt: { resumeAt: null, message: 'Paused by you.' } }),
      ],
    });
    expect(result.slots).toEqual([]);
    expect(result.blocked).toEqual({ run: 'approval', a: 'waiting', p: 'paused', q: 'paused' });
  });

  it('starts a chain that resumes by itself at its reset time', () => {
    const paused = chain([job('p', { status: 'paused' }), job('q')], { halt: { resumeAt: 30 * MIN, message: 'limit' } });
    expect(plan({ chains: [paused] }).at).toEqual({ p: [30, 40], q: [40, 50] });
  });

  it('starts schedule runs at their time and skips one while the previous run is unfinished', () => {
    const run = (i: number, minutes: number) =>
      chain([job(`s${i}`, { duration: d(minutes) })], { id: `s${i}`, scheduleId: 's', notBefore: i * 60 * MIN });
    const result = plan({ now: 0, chains: [run(1, 90), run(2, 90), run(3, 5)] });
    expect(result.at).toEqual({ s1: [60, 150], s3: [180, 185] });
    expect(result.blocked).toEqual({});
  });
});

describe('forecast from daemon state', () => {
  const settings = (backend: SessionBackend = 'claude-code') => ({
    backend,
    modelId: null,
    claudeModel: null,
    antigravityModel: null,
    codexModel: null,
    thinkingMode: 'default' as const,
    approvalMode: 'auto-edit' as const,
    enabledMcpServers: [],
  });
  const now = new Date(2026, 0, 5, 12, 0).getTime();
  const schedule = (over: Partial<Schedule> = {}): Schedule => ({
    id: 'sch_1',
    workspaceId: '',
    name: 'Nightly',
    enabled: true,
    rule: { kind: 'hours', every: 10 },
    target: { kind: 'prompt', prompt: 'go' },
    settings: settings(),
    catchUp: false,
    nextRunAt: now + HOUR,
    pendingSince: null,
    runRequested: false,
    lastRun: null,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  });

  it('lists the runs a schedule has in the next 24 hours', () => {
    expect(scheduleTimes(schedule(), now)).toEqual([1, 11, 21].map((h) => now + h * HOUR));
    expect(scheduleTimes(schedule({ enabled: false }), now)).toEqual([]);
    expect(scheduleTimes(schedule({ rule: { kind: 'once', at: now + 48 * HOUR }, nextRunAt: now + 48 * HOUR }), now)).toEqual([]);
    // Missed while closed: skipped unless "catch up"
    const missed = schedule({ rule: { kind: 'once', at: now - HOUR }, nextRunAt: now - HOUR });
    expect(scheduleTimes(missed, now)).toEqual([]);
    expect(scheduleTimes({ ...missed, catchUp: true }, now)).toEqual([now]);
  });

  it('builds lanes, agent load and blocked items from chains, queue and schedules', () => {
    const db = new LocalCodeDatabase(':memory:');
    const ws = db.createOrOpenWorkspace(home, 'ws');
    const session = db.createSession({ workspaceId: ws.id, title: 'Chat', backend: 'claude-code' });
    for (let i = 0; i < 3; i++) db.addRunSample(sample(10, { sourceKey: `s${i}`, model: '', thinkingMode: 'default' }));
    const chainJob = (id: string, over: Partial<ChainJob> = {}): ChainJob => ({
      ...settings(),
      id,
      title: id,
      prompt: 'p',
      status: 'pending',
      sessionId: null,
      turnId: null,
      commitSha: null,
      reason: null,
      message: null,
      startedAt: null,
      finishedAt: null,
      attempts: 0,
      dependsOn: [],
      ...over,
    });
    const chain = (id: string, over: Partial<JobChain> = {}): JobChain => ({
      id,
      workspaceId: ws.id,
      sourceSessionId: null,
      title: id,
      status: 'running',
      pauseReason: null,
      pauseMessage: null,
      resumeAt: null,
      autoResume: false,
      allowAgentFallback: false,
      fallbackAgents: [],
      allowParallel: false,
      maxParallel: 3,
      pauseRequested: false,
      defaults: settings(),
      jobs: [chainJob(`${id}-1`), chainJob(`${id}-2`)],
      createdAt: 1,
      updatedAt: 1,
      ...over,
    });
    const source: ForecastSource = {
      db,
      runs: [],
      chains: [chain('a'), chain('b', { status: 'paused', pauseReason: 'user', createdAt: 2 })],
      queue: [
        { id: 'q1', sessionId: session.id, prompt: 'one', createdAt: 1 },
        { id: 'q2', sessionId: session.id, prompt: 'two', createdAt: 2 },
      ],
      schedules: [schedule({ workspaceId: ws.id, rule: { kind: 'once', at: now + 2 * HOUR }, nextRunAt: now + 2 * HOUR })],
      blockedReason: () => null,
    };
    const forecast = buildForecast(source, now);
    // Both queued messages go as one turn, then the chain's two jobs, then the schedule at its time
    expect(forecast.items.map((i) => [i.kind, (i.startAt.earliest - now) / MIN])).toEqual([
      ['queued', 0],
      ['chain_job', 10],
      ['chain_job', 20],
      ['schedule', 120],
    ]);
    expect(forecast.finish).toEqual({ earliest: now + 130 * MIN, latest: now + 130 * MIN });
    expect(forecast.confidence).toBe('low');
    expect(forecast.lanes).toHaveLength(1);
    expect(forecast.lanes[0]).toMatchObject({ label: 'ws', worktree: false });
    expect(forecast.blocked.map((b) => [b.jobId, b.reason])).toEqual([
      ['b-1', 'paused'],
      ['b-2', 'paused'],
    ]);
    expect(forecast.agents).toEqual([
      expect.objectContaining({ backend: 'claude-code', planned: 4, running: 0, blocked: 2, remaining: { medianMs: 40 * MIN, p80Ms: 40 * MIN } }),
    ]);
    db.close();
  });

  it('records a sample when a turn ends and serves GET /api/forecast', async () => {
    daemon = await startDaemon({ host: '127.0.0.1', port: 0, dbPath: ':memory:' });
    const { db, sessions, url } = daemon;
    const resetsAt = new Date(Date.now() + HOUR).toISOString();
    db.setMeta('claudeUsage', { windows: [{ group: 'Claude', label: '5-hour limit', usedPercent: 10, resetsAt }], updatedAt: Date.now() });
    const ws = db.createOrOpenWorkspace(home, 'ws');
    const chat = () => db.createSession({ workspaceId: ws.id, title: 'Chat', backend: 'claude-code' });
    const get = async () => (await (await fetch(`${url}/api/forecast`)).json()) as Forecast;
    expect(await get()).toMatchObject({ finish: null, items: [], blocked: [], confidence: 'none' });

    const session = chat();
    await sessions.startTurn(session.id, 'hello');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    const running = await get();
    expect(running.items).toMatchObject([{ kind: 'turn', state: 'running', sessionId: session.id, sampleCount: 0 }]);
    expect(running.finish!.earliest).toBeGreaterThan(running.generatedAt);

    await new Promise((r) => setTimeout(r, 1100));
    turns[0]!.finish();
    await vi.waitFor(() => expect(db.listRunSamples()).toHaveLength(1), { timeout: 5000 });
    expect(db.listRunSamples()[0]).toMatchObject({
      backend: 'claude-code',
      outcome: 'completed',
      quota: [{ before: 10, after: 12.4, unusable: null }],
    });

    // Two runs at once on one agent: durations kept, quota deltas not
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-forecast-ws-'));
    tmpDirs.push(other);
    const elsewhere = db.createSession({ workspaceId: db.createOrOpenWorkspace(other, 'ws2').id, backend: 'claude-code' });
    await sessions.startTurn(chat().id, 'a');
    await sessions.startTurn(elsewhere.id, 'b');
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    turns[1]!.finish();
    turns[2]!.finish();
    await vi.waitFor(() => expect(db.listRunSamples()).toHaveLength(3), { timeout: 5000 });
    expect(db.listRunSamples().slice(0, 2).map((s) => s.quota[0]!.unusable)).toEqual(['overlap', 'overlap']);
  });
});
