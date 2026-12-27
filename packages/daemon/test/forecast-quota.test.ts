import os from 'node:os';
import { describe, expect, it } from 'vitest';
import type { ForecastDuration, SessionBackend, UsageWindow } from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import { buildForecast, type ForecastSource } from '../src/runtime/forecast.js';
import { planForecast, type PlanChain, type PlanInput, type PlanJob, type PlanRunning } from '../src/runtime/forecast-plan.js';
import { estimateQuotaCosts, windowKey, windowLengthMs, type PlanCosts } from '../src/runtime/forecast-quota.js';
import { fallbackCandidates, type ChainJob, type JobChain } from '../src/runtime/job-chains.js';
import type { RunSample } from '../src/runtime/run-samples.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 0, 5, 12, 0).getTime();
const median = (d: ForecastDuration) => d.medianMs;

const window = (label: string, usedPercent: number, resetsIn: number | null, group = 'Claude'): UsageWindow => ({
  group,
  label,
  usedPercent,
  resetsAt: resetsIn === null ? null : new Date(NOW + resetsIn).toISOString(),
});
const five = (used: number, resetsIn: number | null = 3 * HOUR) => window('5-hour limit', used, resetsIn);
const weekly = (used: number, resetsIn = 48 * HOUR) => window('Weekly limit', used, resetsIn);
const agy = (used: number, resetsIn: number | null = 4 * HOUR) => window('5-hour Limit', used, resetsIn, 'Gemini');

const GROUP: Record<SessionBackend, string> = { 'claude-code': 'Claude', antigravity: 'Gemini', codex: 'Codex', lmstudio: '' };

/** What one hour-long run costs on an agent. */
function costs(backend: SessionBackend, fiveHour: number, week = 0): PlanCosts {
  const label = backend === 'antigravity' ? '5-hour Limit' : '5-hour limit';
  const cost = (pct: number) => ({ median: pct, p80: pct, samples: 8 });
  return {
    [windowKey({ group: GROUP[backend], label })]: cost(fiveHour),
    [windowKey({ group: GROUP[backend], label: 'Weekly limit' })]: cost(week),
  };
}

function job(id: string, pct: number, over: Partial<PlanJob> = {}, week = 0): PlanJob {
  const on = (backend: SessionBackend) => ({
    backend,
    engine: false,
    duration: { medianMs: HOUR, p80Ms: HOUR },
    quota: costs(backend, pct, week),
  });
  return {
    id,
    jobId: id,
    kind: 'chain_job',
    status: 'pending',
    dependsOn: [],
    ...on('claude-code'),
    on: (agent) => on(agent.backend),
    ...over,
  };
}

const chain = (jobs: PlanJob[], over: Partial<PlanChain> = {}): PlanChain => ({
  id: 'c1',
  folder: '/repo',
  allowParallel: false,
  maxParallel: 3,
  worktrees: false,
  halt: null,
  autoResume: false,
  fallback: null,
  jobs,
  ...over,
});

const fallback = { agents: [{ backend: 'antigravity' as const, model: null }], exhausted: {} };

function plan(
  chains: PlanChain[],
  windows: Partial<Record<SessionBackend, UsageWindow[]>>,
  over: Partial<PlanInput> = {},
  available: SessionBackend[] = ['antigravity']
) {
  return planForecast({ now: NOW, running: [], queued: [], chains, quota: { windows, available: new Set(available) }, ...over }, median);
}

const at = (ms: number) => Math.round((ms - NOW) / MIN);
const slotsOf = (r: ReturnType<typeof plan>) => r.slots.map((s) => [s.id, s.backend, at(s.start), at(s.end)]);
const limitsOf = (r: ReturnType<typeof plan>) => r.limits.map((l) => [l.id, l.label, l.action, at(l.at)]);

describe('scheduler with quota', () => {
  it('starts an empty window for a job after the reset, and assumes when the new one ends', () => {
    const result = plan([chain([job('a', 20)], { notBefore: NOW + HOUR })], { 'claude-code': [five(90, 30 * MIN)] });
    expect(result.limits).toEqual([]);
    // The bar shows the window as it is now; the new one only gets the job's cost
    expect(result.windows).toMatchObject([{ current: 90, peak: 90, assumedReset: true }]);
  });

  it('reaches the limit when the reset is after the job, and survives a reset during it', () => {
    const late = plan([chain([job('a', 20)])], { 'claude-code': [five(90)] });
    expect(limitsOf(late)).toEqual([['a', '5-hour limit', 'blocked', 30]]);
    expect(late.blocked).toMatchObject([{ id: 'a', reason: 'limit' }]);
    expect(late.slots).toEqual([]);
    expect(late.windows).toMatchObject([{ current: 100, peak: 100 }]);

    // At 10 minutes the window is at 95% and empties
    const early = plan([chain([job('a', 30)])], { 'claude-code': [five(90, 10 * MIN)] });
    expect(early.limits).toEqual([]);
    expect(slotsOf(early)).toEqual([['a', 'claude-code', 0, 60]]);
  });

  it('waits for the reset of the window that is full: the weekly one, not the 5-hour one', () => {
    const result = plan([chain([job('a', 20, {}, 10)], { autoResume: true })], {
      'claude-code': [five(10, HOUR), weekly(95)],
    });
    expect(limitsOf(result)).toEqual([['a', 'Weekly limit', 'waits', 30]]);
    // Half the work is left when the week resets
    expect(slotsOf(result)).toEqual([['a', 'claude-code', 0, 48 * 60 + 30]]);
  });

  it('waits for the reset with auto-resume and blocks what follows without it', () => {
    const windows = { 'claude-code': [five(90)] };
    const waits = plan([chain([job('a', 20), job('b', 20)], { autoResume: true })], windows);
    expect(limitsOf(waits)).toEqual([['a', '5-hour limit', 'waits', 30]]);
    expect(slotsOf(waits)).toEqual([
      ['a', 'claude-code', 0, 210],
      ['b', 'claude-code', 210, 270],
    ]);
    const blocked = plan([chain([job('a', 20), job('b', 20)])], windows);
    expect(blocked.blocked.map((b) => [b.id, b.reason])).toEqual([
      ['a', 'limit'],
      ['b', 'limit'],
    ]);
  });

  it('moves the job and the later ones to a fallback agent when fallback is on', () => {
    const result = plan([chain([job('a', 20), job('b', 20)], { fallback })], {
      'claude-code': [five(90)],
      antigravity: [agy(0)],
    });
    expect(limitsOf(result)).toEqual([['a', '5-hour limit', 'moves', 30]]);
    expect(result.limits[0]!.toBackend).toBe('antigravity');
    expect(slotsOf(result)).toEqual([
      ['a', 'antigravity', 0, 60],
      ['b', 'antigravity', 60, 120],
    ]);
    expect(result.blocked).toEqual([]);
  });

  it('waits for the first reset when every fallback agent is exhausted or unavailable', () => {
    const windows = { 'claude-code': [five(90)], antigravity: [agy(100, 2 * HOUR)] };
    const jobs = () => [job('a', 20)];
    const waits = plan([chain(jobs(), { fallback, autoResume: true })], windows);
    // Antigravity resets first: the chain resumes then and moves there
    expect(limitsOf(waits)).toEqual([['a', '5-hour limit', 'waits', 30]]);
    expect(at(waits.limits[0]!.resumeAt!)).toBe(120);
    expect(slotsOf(waits)).toEqual([['a', 'antigravity', 0, 150]]);

    const blocked = plan([chain(jobs(), { fallback })], windows);
    expect(limitsOf(blocked)).toEqual([['a', '5-hour limit', 'blocked', 30]]);
    expect(blocked.blocked).toMatchObject([{ id: 'a', reason: 'limit' }]);

    const missing = plan([chain(jobs(), { fallback, autoResume: true })], windows, {}, []);
    expect(at(missing.limits[0]!.resumeAt!)).toBe(180);
  });

  it('adds up parallel jobs that share an agent', () => {
    const windows = { 'claude-code': [five(60)] };
    expect(plan([chain([job('a', 30)])], windows).limits).toEqual([]);
    const both = plan([chain([job('a', 30), job('b', 30)], { allowParallel: true, worktrees: true })], windows);
    // Twice the rate: the 40% left is gone after 40 minutes
    expect(limitsOf(both).sort()).toEqual([
      ['a', '5-hour limit', 'blocked', 40],
      ['b', '5-hour limit', 'blocked', 40],
    ]);
  });

  it('charges a running turn only what is left of it, and blocks a lone turn at the limit', () => {
    const running: PlanRunning = {
      id: 'turn:1',
      kind: 'turn',
      backend: 'claude-code',
      engine: false,
      duration: { medianMs: 30 * MIN, p80Ms: 30 * MIN },
      quota: costs('claude-code', 20),
      elapsedMs: 30 * MIN,
      folder: '/repo',
      sessionId: 's1',
      waitingApproval: false,
      startedAt: NOW - 30 * MIN,
    };
    const fits = plan([], { 'claude-code': [five(70)] }, { running: [running] });
    expect(fits.windows[0]!.current).toBeCloseTo(80);
    const full = plan([], { 'claude-code': [five(95)] }, { running: [running] });
    expect(full.blocked).toMatchObject([{ id: 'turn:1', reason: 'limit' }]);
    expect(limitsOf(full)).toEqual([['turn:1', '5-hour limit', 'blocked', 15]]);
  });

  it('resumes an interrupted running job with the share it has left', () => {
    const running: PlanRunning = {
      id: 'a',
      kind: 'chain_job',
      backend: 'claude-code',
      engine: false,
      duration: { medianMs: 30 * MIN, p80Ms: 30 * MIN },
      quota: costs('claude-code', 20),
      elapsedMs: 30 * MIN,
      folder: '/repo',
      sessionId: 's1',
      waitingApproval: false,
      startedAt: NOW - 30 * MIN,
    };
    const result = plan(
      [chain([job('a', 20, { status: 'running' })], { autoResume: true })],
      { 'claude-code': [five(95)] },
      { running: [running] }
    );
    // Stopped after 15 of its 30 minutes: 15 more once the window resets
    expect(limitsOf(result)).toEqual([['a', '5-hour limit', 'waits', 15]]);
    expect(slotsOf(result)).toEqual([['a', 'claude-code', 0, 195]]);
  });

  it('skips a scheduled run when the usage is nearly full, like the runner', () => {
    const result = plan([chain([job('a', 1)], { skipWhenNearlyFull: true })], { 'claude-code': [five(96)] });
    expect(limitsOf(result)).toEqual([['a', '5-hour limit', 'skipped', 0]]);
    expect(result.slots).toEqual([]);
    expect(result.blocked).toEqual([]);
  });

  it('shares the chain runner fallback selection', () => {
    expect(fallbackCandidates([], 'claude-code', { codex: NOW + 1 }, NOW).map((a) => a.backend)).toEqual(['antigravity', 'lmstudio']);
  });
});

describe('quota costs', () => {
  const sample = (deltas: Array<[string, string, number]>, over: Partial<RunSample> = {}): RunSample => ({
    sourceKey: `t${Math.random()}`,
    backend: 'claude-code',
    model: 'opus',
    thinkingMode: 'default',
    startedAt: NOW - HOUR,
    endedAt: NOW - HOUR + 10 * MIN,
    waitedMs: 0,
    outcome: 'completed',
    quota: deltas.map(([group, label, delta]) => ({
      group,
      label,
      before: 10,
      after: 10 + delta,
      resetsAtBefore: null,
      resetsAtAfter: null,
      unusable: null,
    })),
    ...over,
  });

  it('needs 5 usable samples of the agent and model, and leaves out other quota groups', () => {
    const windows = [window('5-hour Limit', 0, HOUR, 'Gemini'), window('5-hour Limit', 0, HOUR, 'Claude and GPT')];
    const run = (delta: number) => sample([['Gemini', '5-hour Limit', delta], ['Claude and GPT', '5-hour Limit', 0]], { backend: 'antigravity' });
    const four = [1, 2, 3, 4].map(run);
    const unusable = run(50);
    unusable.quota[0]!.unusable = 'overlap';
    expect(estimateQuotaCosts([...four, unusable], 'antigravity', 'opus', windows)).toEqual({
      [windowKey(windows[0]!)]: { median: 0, p80: 0, samples: 4 },
    });
    expect(estimateQuotaCosts([...four, run(5)], 'antigravity', 'opus', windows)[windowKey(windows[0]!)]).toEqual({
      median: 3,
      p80: 4.2,
      samples: 5,
    });
    expect(estimateQuotaCosts([...four, run(5)], 'antigravity', 'other', windows)[windowKey(windows[0]!)]!.samples).toBe(0);
  });

  it('reads window lengths from their labels', () => {
    expect(['5-hour limit', '5-hour Limit', 'Weekly Limit', '2-day limit', 'primary limit'].map(windowLengthMs)).toEqual([
      5 * HOUR,
      5 * HOUR,
      168 * HOUR,
      48 * HOUR,
      null,
    ]);
  });

  /** One pending chain job with `count` past runs adding `deltas` to the 5-hour window. */
  function forecastWith(deltas: number[], used: number, updatedAt = NOW) {
    const db = new LocalCodeDatabase(':memory:');
    const ws = db.createOrOpenWorkspace(os.tmpdir(), 'ws');
    for (const delta of deltas) db.addRunSample(sample([['Claude', '5-hour limit', delta]], { model: '' }));
    const settings = {
      backend: 'claude-code' as const,
      modelId: null,
      claudeModel: null,
      antigravityModel: null,
      codexModel: null,
      thinkingMode: 'default' as const,
      approvalMode: 'auto-edit' as const,
      enabledMcpServers: [],
    };
    const chainJob: ChainJob = {
      ...settings,
      id: 'j1',
      title: 'Build',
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
    };
    const jobChain: JobChain = {
      id: 'chain_1',
      workspaceId: ws.id,
      sourceSessionId: null,
      title: 'Feature',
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
      defaults: settings,
      jobs: [chainJob],
      createdAt: 1,
      updatedAt: 1,
    };
    const source: ForecastSource = {
      db,
      runs: [],
      chains: [jobChain],
      queue: [],
      schedules: [],
      blockedReason: () => null,
      usage: { 'claude-code': { windows: [five(used)], updatedAt } },
    };
    const forecast = buildForecast(source, NOW);
    db.close();
    return forecast;
  }

  it('gives only the current use while learning', () => {
    const { quota, items } = forecastWith([30, 30, 30, 30], 90);
    expect(quota.windows).toMatchObject([
      { usedPercent: 90, projected: null, risk: 'unknown', samples: 4, neededSamples: 5, confidence: 'none' },
    ]);
    expect(quota.limits).toEqual([]);
    expect(items).toHaveLength(1);
  });

  it('gives a range and a risk level from median and P80 costs', () => {
    expect(forecastWith([10, 10, 10, 10, 10], 40).quota.windows).toMatchObject([
      { projected: { median: 50, p80: 50 }, risk: 'safe', confidence: 'medium', stale: false },
    ]);
    expect(forecastWith([10, 10, 10, 40, 60], 40).quota.windows).toMatchObject([
      { projected: { median: 50, p80: 84 }, risk: 'tight' },
    ]);
    // Only the slower run reaches the limit: still tight, and the limit is marked as possible
    const slow = forecastWith([10, 10, 10, 90, 90], 40).quota;
    expect(slow.windows).toMatchObject([{ risk: 'tight', projected: { median: 50, p80: 100 } }]);
    expect(slow.limits).toMatchObject([{ likely: false, jobNumber: 1, chainTitle: 'Feature', action: 'blocked' }]);
    const likely = forecastWith([30, 30, 30, 30, 30], 90);
    expect(likely.quota.windows).toMatchObject([{ risk: 'likely' }]);
    expect(likely.quota.limits).toMatchObject([{ likely: true }]);
    expect(likely.blocked).toMatchObject([{ reason: 'limit', jobId: 'j1' }]);
  });

  it('trusts old usage numbers less', () => {
    expect(forecastWith([10, 10, 10, 10, 10], 40, NOW - HOUR).quota.windows).toMatchObject([
      { stale: true, confidence: 'low' },
    ]);
  });
});
