import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Forecast, SessionBackend } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import type { RunSample } from '../src/runtime/run-samples.js';

const cliAvailable: Record<string, boolean> = {
  'claude-code': true,
  antigravity: true,
  codex: false,
};

vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  detectClaudeCli: async () => ({ available: cliAvailable['claude-code'], authenticated: cliAvailable['claude-code'] }),
  detectAntigravityCli: async () => ({ available: cliAvailable.antigravity, authenticated: cliAvailable.antigravity }),
  detectCodexCli: async () => ({ available: cliAvailable.codex, authenticated: cliAvailable.codex }),
  runClaudeCodeTurn: vi.fn(() => {
    throw new Error('preview must never run a model turn');
  }),
  runAntigravityTurn: vi.fn(() => {
    throw new Error('preview must never run a model turn');
  }),
  runCodexTurn: vi.fn(() => {
    throw new Error('preview must never run a model turn');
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
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-preflight-'));
  tmpDirs.push(home);
  process.env.LOCAL_CODE_HOME = home;
  cliAvailable['claude-code'] = true;
  cliAvailable.antigravity = true;
  cliAvailable.codex = false;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

function addSamples(
  db: RunningDaemon['db'],
  backend: SessionBackend,
  model: string,
  count: number,
  durationMin: number,
  quotaDelta?: { group: string; label: string; delta: number }
) {
  const base = Date.now() - 2 * HOUR;
  for (let i = 0; i < count; i++) {
    const startedAt = base + i * durationMin * MIN;
    const sample: RunSample = {
      sourceKey: `s_${backend}_${model}_${i}_${Math.random()}`,
      backend,
      model,
      thinkingMode: 'default',
      startedAt,
      endedAt: startedAt + durationMin * MIN,
      waitedMs: 0,
      outcome: 'completed',
      quota: quotaDelta
        ? [
            {
              group: quotaDelta.group,
              label: quotaDelta.label,
              before: 10,
              after: 10 + quotaDelta.delta,
              resetsAt: new Date(Date.now() + 3 * HOUR).toISOString(),
              unusable: null,
            },
          ]
        : [],
    };
    db.addRunSample(sample);
  }
}

async function postPreview(url: string, body: Record<string, unknown>) {
  const res = await fetch(`${url}/api/job-chains/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as { chainId?: string; forecast?: Forecast; error?: string } };
}

describe('POST /api/job-chains/preview', () => {
  it('is read-only (nothing saved, no model calls) and shows stop, wait-for-reset, and fallback moves', async () => {
    daemon = await startDaemon({ host: '127.0.0.1', port: 0, dbPath: ':memory:' });
    const { db, sessions, url } = daemon;
    const ws = db.createOrOpenWorkspace(home, 'ws');
    db.updateWorkspaceSecurity(ws.id, { trusted: true });
    const source = db.createSession({ workspaceId: ws.id, title: 'Plan', backend: 'claude-code' });

    const resetsAt = new Date(Date.now() + 3 * HOUR).toISOString();
    db.setMeta('claudeUsage', {
      windows: [{ group: 'Claude', label: '5-hour limit', usedPercent: 90, usedPercentExact: 90, resetsAt }],
      updatedAt: Date.now(),
    });
    addSamples(db, 'claude-code', 'opus', 6, 10, { group: 'Claude', label: '5-hour limit', delta: 20 });
    addSamples(db, 'antigravity', '', 6, 10);

    const jobs = [
      { id: 'j1', title: 'Job one', prompt: 'do 1', backend: 'claude-code', claudeModel: 'opus' },
      { id: 'j2', title: 'Job two', prompt: 'do 2', backend: 'claude-code', claudeModel: 'opus' },
    ];

    // 1. Fallback off, auto-resume off -> stops at limit
    const stopRes = await postPreview(url, {
      sourceSessionId: source.id,
      autoResume: false,
      allowAgentFallback: false,
      jobs,
    });
    expect(stopRes.status).toBe(200);
    const stopLimits = stopRes.data.forecast!.quota!.limits.filter((l) => l.chainId === stopRes.data.chainId);
    expect(stopLimits).toMatchObject([{ backend: 'claude-code', label: '5-hour limit', jobNumber: 1, action: 'blocked' }]);
    expect(stopRes.data.forecast!.blocked.filter((b) => b.chainId === stopRes.data.chainId).map((b) => b.reason)).toEqual([
      'limit',
      'limit',
    ]);

    // 2. Auto-resume on, fallback off -> waits for reset
    const waitRes = await postPreview(url, {
      sourceSessionId: source.id,
      autoResume: true,
      allowAgentFallback: false,
      jobs,
    });
    expect(waitRes.status).toBe(200);
    const waitLimits = waitRes.data.forecast!.quota!.limits.filter((l) => l.chainId === waitRes.data.chainId);
    expect(waitLimits).toMatchObject([{ backend: 'claude-code', label: '5-hour limit', jobNumber: 1, action: 'waits' }]);
    expect(waitLimits[0]!.resumeAt).not.toBeNull();
    expect(waitRes.data.forecast!.blocked.filter((b) => b.chainId === waitRes.data.chainId)).toEqual([]);
    const waitItems = waitRes.data.forecast!.items.filter((i) => i.chainId === waitRes.data.chainId);
    const waitSpanMs = Math.max(...waitItems.map((i) => i.endAt.earliest)) - waitRes.data.forecast!.generatedAt;
    expect(waitSpanMs).toBeGreaterThan(2.5 * HOUR);

    // 3. Fallback on -> moves to Antigravity without waiting 3h
    const moveRes = await postPreview(url, {
      sourceSessionId: source.id,
      autoResume: false,
      allowAgentFallback: true,
      fallbackAgents: [{ backend: 'antigravity', model: null }],
      jobs,
    });
    expect(moveRes.status).toBe(200);
    const moveLimits = moveRes.data.forecast!.quota!.limits.filter((l) => l.chainId === moveRes.data.chainId);
    expect(moveLimits).toMatchObject([
      { backend: 'claude-code', label: '5-hour limit', jobNumber: 1, action: 'moves', toBackend: 'antigravity' },
    ]);
    const moveItems = moveRes.data.forecast!.items.filter((i) => i.chainId === moveRes.data.chainId);
    expect(moveItems.map((i) => i.backend)).toEqual(['antigravity', 'antigravity']);
    const moveSpanMs = Math.max(...moveItems.map((i) => i.endAt.earliest)) - moveRes.data.forecast!.generatedAt;
    expect(moveSpanMs).toBeLessThan(HOUR);

    // Nothing was saved or started
    expect(sessions.chains.list()).toEqual([]);
    expect(db.listJobChainRows()).toEqual([]);
    expect(db.listSessions(ws.id)).toHaveLength(1);
  });

  it('reflects parallel speedup only when allowParallel and workspace autoPush are both on', async () => {
    daemon = await startDaemon({ host: '127.0.0.1', port: 0, dbPath: ':memory:' });
    const { db, url } = daemon;
    const ws = db.createOrOpenWorkspace(home, 'ws');
    db.updateWorkspaceSecurity(ws.id, { trusted: true });
    const source = db.createSession({ workspaceId: ws.id, title: 'Plan', backend: 'claude-code' });
    addSamples(db, 'claude-code', 'sonnet', 5, 10);

    const jobs = [
      { id: 'j1', title: 'Part A', prompt: 'a', backend: 'claude-code', claudeModel: 'sonnet', dependsOn: [] },
      { id: 'j2', title: 'Part B', prompt: 'b', backend: 'claude-code', claudeModel: 'sonnet', dependsOn: [] },
      { id: 'j3', title: 'Join', prompt: 'c', backend: 'claude-code', claudeModel: 'sonnet', dependsOn: ['j1', 'j2'] },
    ];

    const durationMin = (res: Awaited<ReturnType<typeof postPreview>>) => {
      const items = res.data.forecast!.items.filter((i) => i.chainId === res.data.chainId);
      const end = Math.max(...items.map((i) => i.endAt.earliest));
      return Math.round((end - res.data.forecast!.generatedAt) / MIN);
    };

    // autoPush off -> sequential even when allowParallel is true (3 * 10m = 30m)
    const noPush = await postPreview(url, { sourceSessionId: source.id, allowParallel: true, maxParallel: 3, jobs });
    expect(noPush.status).toBe(200);
    expect(durationMin(noPush)).toBe(30);

    // Enable autoPush -> parallel worktrees run j1 & j2 together, then j3 (2 * 10m = 20m)
    db.updateWorkspaceGitSync(ws.id, { autoPush: true });
    const seq = await postPreview(url, { sourceSessionId: source.id, allowParallel: false, jobs });
    const par = await postPreview(url, { sourceSessionId: source.id, allowParallel: true, maxParallel: 3, jobs });
    expect(durationMin(seq)).toBe(30);
    expect(durationMin(par)).toBe(20);
  });

  it('reports unknown quota and zero samples instead of guessing when there is too little data', async () => {
    daemon = await startDaemon({ host: '127.0.0.1', port: 0, dbPath: ':memory:' });
    const { db, url } = daemon;
    const ws = db.createOrOpenWorkspace(home, 'ws');
    db.updateWorkspaceSecurity(ws.id, { trusted: true });
    const source = db.createSession({ workspaceId: ws.id, title: 'Plan', backend: 'claude-code' });
    db.setMeta('claudeUsage', {
      windows: [{ group: 'Claude', label: '5-hour limit', usedPercent: 30, resetsAt: new Date(Date.now() + 3 * HOUR).toISOString() }],
      updatedAt: Date.now(),
    });

    const res = await postPreview(url, {
      sourceSessionId: source.id,
      deliveryMode: 'pr',
      prBaseBranch: 'bad branch name!',
      jobs: [{ id: 'j1', title: 'Job one', prompt: '', backend: 'claude-code', claudeModel: 'opus' }],
    });
    expect(res.status).toBe(200);
    const items = res.data.forecast!.items.filter((i) => i.chainId === res.data.chainId);
    expect(items).toMatchObject([{ sampleCount: 0, confidence: 'none' }]);
    expect(res.data.forecast!.quota!.limits).toEqual([]);
    expect(res.data.forecast!.quota!.windows).toMatchObject([
      { backend: 'claude-code', label: '5-hour limit', projected: null, risk: 'unknown', samples: 0, neededSamples: 5 },
    ]);
  });

  it('rejects empty job lists and untrusted workspaces cleanly without mutating state', async () => {
    daemon = await startDaemon({ host: '127.0.0.1', port: 0, dbPath: ':memory:' });
    const { db, url } = daemon;
    const ws = db.createOrOpenWorkspace(home, 'ws');
    const source = db.createSession({ workspaceId: ws.id, title: 'Plan', backend: 'claude-code' });

    const untrusted = await postPreview(url, {
      sourceSessionId: source.id,
      jobs: [{ id: 'j1', title: 'Job one', prompt: 'p', backend: 'claude-code' }],
    });
    expect(untrusted.status).toBe(403);

    db.updateWorkspaceSecurity(ws.id, { trusted: true });
    const res = await postPreview(url, { sourceSessionId: source.id, jobs: [] });
    expect(res.status).toBe(400);
    expect(res.data.error).toContain('at least one job');
  });
});
