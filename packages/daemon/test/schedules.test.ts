import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, UsageWindow } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { CreateChainInput, JobChain, JobChainUpdatedEvent, TurnSettled } from '../src/runtime/job-chains.js';
import {
  ScheduleRunner,
  nextRunAfter,
  usageNearlyFull,
  type ScheduleHost,
  type ScheduleInput,
} from '../src/runtime/schedules.js';

const tmpDirs: string[] = [];
let prevHome: string | undefined;
let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
let db: LocalCodeDatabase | null = null;
const runners: ScheduleRunner[] = [];

async function tmp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-sched-'));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await tmp();
});

afterEach(async () => {
  for (const r of runners.splice(0)) r.dispose();
  await daemon?.close();
  daemon = null;
  db?.close();
  db = null;
  if (mockLlm) {
    mockLlm.closeAllConnections?.();
    await new Promise<void>((r) => mockLlm!.close(() => r()));
  }
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const HOUR = 3_600_000;
const at = (day: number, h: number, m = 0) => new Date(2026, 0, day, h, m).getTime();

describe('schedule rules', () => {
  it('computes the next run in local time', () => {
    // 2 Jan 2026 is a Friday
    expect(nextRunAfter({ kind: 'daily', time: '09:00' }, at(2, 8))).toBe(at(2, 9));
    expect(nextRunAfter({ kind: 'daily', time: '09:00' }, at(2, 9))).toBe(at(3, 9));
    expect(nextRunAfter({ kind: 'weekdays', time: '09:00' }, at(2, 10))).toBe(at(5, 9));
    expect(nextRunAfter({ kind: 'once', at: at(2, 9) }, at(2, 8))).toBe(at(2, 9));
    expect(nextRunAfter({ kind: 'once', at: at(2, 9) }, at(2, 9))).toBeNull();
    expect(nextRunAfter({ kind: 'hours', every: 2 }, at(2, 8))).toBe(at(2, 10));
    // Keeps the rhythm after missed runs
    expect(nextRunAfter({ kind: 'hours', every: 2 }, at(2, 13, 30), at(2, 8))).toBe(at(2, 14));
  });

  it('treats usage as full only when every group is', () => {
    const w = (group: string, usedPercent: number, resetsAt: string | null = null): UsageWindow => ({
      group,
      label: '5h',
      usedPercent,
      resetsAt,
    });
    expect(usageNearlyFull(null)).toBe(false);
    expect(usageNearlyFull([w('a', 96)])).toBe(true);
    expect(usageNearlyFull([w('a', 96), w('b', 10)])).toBe(false);
    expect(usageNearlyFull([w('a', 96, new Date(Date.now() - 1000).toISOString())])).toBe(false);
  });
});

async function setup() {
  db = new LocalCodeDatabase(path.join(await tmp(), 'state.db'));
  const workspace = db.createOrOpenWorkspace(await tmp(), 'ws');
  db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });
  const events: Array<(e: AgentEvent) => void> = [];
  const settled: Array<(s: TurnSettled) => void> = [];
  const chainListeners: Array<(e: JobChainUpdatedEvent) => void> = [];
  const turns: Array<{ sessionId: string; prompt: string }> = [];
  const chains: CreateChainInput[] = [];
  const state = { clock: at(2, 8), busy: false, windows: null as UsageWindow[] | null };
  const host: ScheduleHost = {
    subscribe: (l) => (events.push(l), () => {}),
    onTurnSettled: (l) => (settled.push(l), () => {}),
    startTurn: async (sessionId, prompt) => {
      turns.push({ sessionId, prompt });
      return { turnId: `turn_${turns.length}` };
    },
    isStopping: false,
    turnFiles: { inFolder: () => (state.busy ? [1] : []) },
    chains: {
      create: (input) => {
        chains.push(input);
        return { id: `chain_${chains.length}` } as JobChain;
      },
      get: () => null,
      subscribe: (l) => (chainListeners.push(l), () => {}),
      usageWindows: async () => state.windows,
    },
  };
  const make = () => {
    const runner = new ScheduleRunner(db!, host);
    runner.now = () => state.clock;
    runners.push(runner);
    return runner;
  };
  const finishTurn = (i = turns.length - 1) => {
    const { sessionId } = turns[i]!;
    for (const l of events) l({ type: 'turn_complete', sessionId, turnId: 't', status: 'completed' });
    for (const l of settled) l({ sessionId, turnId: 't', push: null });
  };
  const input = (over: ScheduleInput = {}): ScheduleInput => ({
    workspaceId: workspace.id,
    rule: { kind: 'daily', time: '09:00' },
    target: { kind: 'prompt', prompt: 'check the tests' },
    settings: { backend: 'claude-code', approvalMode: 'auto-edit', claudeModel: 'opus' },
    ...over,
  });
  return { workspace, state, turns, chains, chainListeners, make, finishTurn, input, runner: make() };
}

describe('ScheduleRunner', () => {
  it('runs a due prompt in a new chat with its settings and records the result', async () => {
    const t = await setup();
    const s = t.runner.create(t.input());
    expect(s).toMatchObject({ name: 'check the tests', nextRunAt: at(2, 9), enabled: true });

    await t.runner.tick();
    expect(t.turns).toHaveLength(0);
    t.state.clock = at(2, 9);
    await t.runner.tick();
    expect(t.turns).toEqual([{ sessionId: expect.any(String), prompt: 'check the tests' }]);
    expect(db!.getSession(t.turns[0]!.sessionId)).toMatchObject({
      backend: 'claude-code',
      claudeModel: 'opus',
      approvalMode: 'auto-edit',
    });
    expect(t.runner.list()[0]).toMatchObject({ nextRunAt: at(3, 9), lastRun: { status: 'running' } });

    t.finishTurn();
    expect(t.make().list()[0]!.lastRun).toMatchObject({ status: 'done' });
  });

  it('waits while the folder is busy', async () => {
    const t = await setup();
    t.runner.create(t.input());
    t.state.clock = at(2, 9);
    t.state.busy = true;
    await t.runner.tick();
    expect(t.turns).toHaveLength(0);
    t.state.clock = at(2, 11);
    t.state.busy = false;
    await t.runner.tick();
    expect(t.turns).toHaveLength(1);
  });

  it('skips a missed run unless catch-up is on, and runs it once when it is', async () => {
    const t = await setup();
    const skipped = t.runner.create(t.input());
    const caught = t.runner.create(t.input({ catchUp: true }));
    t.state.clock = at(5, 12);
    await t.make().start();
    const list = runners.at(-1)!.list();
    expect(list.find((s) => s.id === skipped.id)).toMatchObject({ lastRun: { status: 'skipped' }, nextRunAt: at(6, 9) });
    expect(list.find((s) => s.id === caught.id)).toMatchObject({ lastRun: { status: 'running' }, nextRunAt: at(6, 9) });
    expect(t.turns).toHaveLength(1);
  });

  it('skips when the usage window is nearly full, but Run now still runs', async () => {
    const t = await setup();
    const s = t.runner.create(t.input());
    t.state.windows = [{ group: 'claude', label: '5h', usedPercent: 99, resetsAt: null }];
    t.state.clock = at(2, 9);
    await t.runner.tick();
    expect(t.turns).toHaveLength(0);
    expect(t.runner.list()[0]!.lastRun).toMatchObject({ status: 'skipped' });

    await t.runner.runNow(s.id);
    expect(t.turns).toHaveLength(1);
    expect(t.runner.list()[0]!.nextRunAt).toBe(at(3, 9));
    await expect(t.runner.runNow(s.id)).rejects.toThrow(/already running/);
  });

  it('starts a job chain, follows its status and turns a one-time schedule off', async () => {
    const t = await setup();
    t.runner.create(
      t.input({
        rule: { kind: 'once', at: at(2, 9) },
        target: { kind: 'chain', jobs: [{ title: 'A', prompt: 'a' }, { title: 'B', prompt: 'b' }] },
      })
    );
    t.state.clock = at(2, 9);
    await t.runner.tick();
    expect(t.chains[0]!.jobs).toMatchObject([
      { title: 'A', prompt: 'a', backend: 'claude-code' },
      { title: 'B', prompt: 'b', approvalMode: 'auto-edit' },
    ]);
    expect(t.runner.list()[0]).toMatchObject({ enabled: false, nextRunAt: null });
    for (const l of t.chainListeners) l({ type: 'job_chain_updated', chain: { id: 'chain_1', status: 'done' } as JobChain });
    expect(t.runner.list()[0]!.lastRun).toMatchObject({ status: 'done', chainId: 'chain_1' });
  });

  it('validates input and deletes with the workspace', async () => {
    const t = await setup();
    expect(() => t.runner.create(t.input({ rule: { kind: 'daily', time: '25:00' } }))).toThrow(/time rule/);
    expect(() => t.runner.create(t.input({ rule: { kind: 'once', at: at(1, 1) } }))).toThrow(/passed/);
    expect(() => t.runner.create(t.input({ target: { kind: 'prompt', prompt: ' ' } }))).toThrow(/no prompt/);
    const s = t.runner.create(t.input());
    expect(t.runner.update(s.id, { enabled: false }).nextRunAt).toBeNull();
    db!.deleteWorkspace(t.workspace.id);
    expect(t.runner.list()).toHaveLength(0);
    expect(db!.listScheduleRows()).toHaveLength(0);
  });
});

describe('schedules API', () => {
  it('creates a schedule, runs it now through a real turn and deletes it', async () => {
    mockLlm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'All good.' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', r));
    daemon = await startDaemon({ host: '127.0.0.1', port: 0, dbPath: ':memory:' });
    const port = (mockLlm.address() as { port: number }).port;
    daemon.db.updateSettings({ localProvider: 'lmstudio', lmStudioUrl: `http://127.0.0.1:${port}` });
    const workspace = daemon.db.createOrOpenWorkspace(await tmp(), 'ws');
    daemon.db.updateWorkspaceSecurity(workspace.id, { trusted: true });
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(`${daemon!.url}${url}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    const bad = await call('POST', '/api/schedules', { workspaceId: workspace.id });
    expect(bad.status).toBe(400);
    const created = await call('POST', '/api/schedules', {
      workspaceId: workspace.id,
      name: 'Nightly',
      rule: { kind: 'hours', every: 6 },
      target: { kind: 'prompt', prompt: 'say hello' },
      settings: { backend: 'lmstudio', modelId: 'm', approvalMode: 'ask' },
    });
    expect(created.status).toBe(201);
    const id = created.body.schedule.id as string;
    expect((await call('POST', `/api/schedules/${id}/run`)).status).toBe(200);
    await expect
      .poll(async () => (await call('GET', '/api/schedules')).body.schedules[0].lastRun?.status, { timeout: 10_000 })
      .toBe('done');
    const { sessionId } = (await call('GET', '/api/schedules')).body.schedules[0].lastRun;
    expect(daemon.db.getSession(sessionId)?.title).toBe('Nightly');
    expect((await call('DELETE', `/api/schedules/${id}`)).status).toBe(200);
    expect((await call('GET', '/api/schedules')).body.schedules).toEqual([]);
  });
});
