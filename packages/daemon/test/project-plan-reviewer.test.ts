import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentEvent,
  AutoCheckResult,
  MessageAttachment,
  ProjectPlanPhase,
  SessionBackend,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { TurnSettled } from '../src/runtime/job-chains.js';
import {
  collectPhaseDiff,
  runPhaseReviewer,
  selectPhaseReviewer,
  type PhaseReviewerHost,
} from '../src/runtime/project-plan-reviewer.js';

const execFileAsync = promisify(execFile);

const dbs: LocalCodeDatabase[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed
    }
  }
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createTempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-phase-rev-'));
  dirs.push(dir);
  await git(dir, 'init', '-b', 'main');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test User');
  await fs.writeFile(path.join(dir, 'README.md'), '# Test repo\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src.ts'), 'export const value = 1;\n', 'utf8');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-m', 'Initial commit');
  return dir;
}

function openTestDb(workspacePath: string): { db: LocalCodeDatabase; workspaceId: string } {
  const db = new LocalCodeDatabase(':memory:');
  dbs.push(db);
  const ws = db.createOrOpenWorkspace(workspacePath);
  return { db, workspaceId: ws.id };
}

function makePhase(overrides: Partial<ProjectPlanPhase> = {}): ProjectPlanPhase {
  return {
    id: overrides.id ?? 'P1',
    title: overrides.title ?? 'Offline cache',
    line: overrides.line ?? 1,
    status: overrides.status ?? { state: 'open' },
    continueMode: overrides.continueMode ?? 'wait',
    goal: overrides.goal ?? 'Cache responses offline.',
    scope: overrides.scope ?? 'src.ts only',
    checks: overrides.checks ?? [
      { id: 'P1-C1', kind: 'auto', blocking: false, text: 'Tests pass (`pnpm test`)', command: 'pnpm test', line: 5 },
      { id: 'P1-C2', kind: 'review', blocking: false, text: 'Cache handles stale entries safely.', line: 6 },
      { id: 'P1-C3', kind: 'review', blocking: false, text: 'No duplicate helper was introduced.', line: 7 },
    ],
    text: overrides.text ?? '## Phase P1: Offline cache',
  };
}

function passingAuto(): AutoCheckResult[] {
  return [
    {
      checkId: 'P1-C1',
      command: 'pnpm test',
      commandHash: 'hash1',
      ok: true,
      exitCode: 0,
      output: 'All tests passed',
      timedOut: false,
      deniedByRule: false,
      durationMs: 50,
      finishedAt: 1000,
    },
  ];
}

interface MockHostOptions {
  available: SessionBackend[];
  reply?: string;
  endEvent?: { type: 'turn_complete'; status: 'completed' | 'aborted' | 'max_steps' } | { type: 'turn_error'; error: string };
  push?: TurnSettled['push'];
  startError?: Error;
  runningSessions?: Set<string>;
}

function createMockHost(db: LocalCodeDatabase, opts: MockHostOptions) {
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const settleListeners = new Set<(s: TurnSettled) => void>();
  const calls: Array<{
    sessionId: string;
    prompt: string;
    attachments: MessageAttachment[];
    options: { modelNote?: string; readOnly?: boolean; cwd?: string } | undefined;
  }> = [];

  const host: PhaseReviewerHost = {
    async isBackendAvailable(backend) {
      return opts.available.includes(backend);
    },
    subscribe(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onTurnSettled(listener) {
      settleListeners.add(listener);
      return () => settleListeners.delete(listener);
    },
    isRunning(sessionId) {
      return opts.runningSessions?.has(sessionId) ?? false;
    },
    async startTurn(sessionId, prompt, _overrideModelId, attachments = [], options) {
      calls.push({ sessionId, prompt, attachments, options });
      if (opts.startError) throw opts.startError;
      const turnId = `turn_${crypto.randomUUID().slice(0, 8)}`;
      db.insertMessage({
        id: `msg_u_${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        turnId,
        role: 'user',
        content: prompt,
        createdAt: Date.now(),
      });
      if (opts.reply !== undefined) {
        db.insertMessage({
          id: `msg_a_${crypto.randomUUID().slice(0, 8)}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: opts.reply,
          createdAt: Date.now() + 1,
        });
      }
      queueMicrotask(() => {
        const end = opts.endEvent ?? { type: 'turn_complete' as const, status: 'completed' as const };
        if (end.type === 'turn_error') {
          for (const listener of eventListeners) {
            listener({ type: 'turn_error', sessionId, turnId, error: end.error } as AgentEvent);
          }
        } else {
          for (const listener of eventListeners) {
            listener({ type: 'turn_complete', sessionId, turnId, status: end.status } as AgentEvent);
          }
        }
        for (const listener of settleListeners) {
          listener({ sessionId, turnId, push: opts.push ?? null });
        }
      });
      return { turnId };
    },
  };

  return { host, calls };
}

describe('collectPhaseDiff', () => {
  it('captures committed, uncommitted tracked, and untracked changes from baseSha with SHA-256 hash', async () => {
    const repo = await createTempRepo();
    const baseSha = await git(repo, 'rev-parse', 'HEAD');

    // Committed change
    await fs.writeFile(path.join(repo, 'src.ts'), 'export const value = 2;\n', 'utf8');
    await git(repo, 'add', 'src.ts');
    await git(repo, 'commit', '-m', 'Update value');

    // Uncommitted tracked change
    await fs.writeFile(path.join(repo, 'README.md'), '# Updated readme\n', 'utf8');

    // Untracked file
    await fs.writeFile(path.join(repo, 'cache.ts'), 'export const cache = new Map();\n', 'utf8');

    const result = await collectPhaseDiff(repo, baseSha);
    expect(result.diff).toContain('export const value = 2;');
    expect(result.diff).toContain('# Updated readme');
    expect(result.diff).toContain('export const cache = new Map();');
    expect(result.diffHash).toBe(crypto.createHash('sha256').update(result.diff, 'utf8').digest('hex'));

    // Unchanged tree produces the same hash; modifying a file changes the hash
    const same = await collectPhaseDiff(repo, baseSha);
    expect(same.diffHash).toBe(result.diffHash);
    await fs.writeFile(path.join(repo, 'cache.ts'), 'export const cache = new WeakMap();\n', 'utf8');
    const changed = await collectPhaseDiff(repo, baseSha);
    expect(changed.diffHash).not.toBe(result.diffHash);
  });

  it('falls back cleanly to branchDiff when baseSha is missing or unreachable', async () => {
    const repo = await createTempRepo();
    await git(repo, 'checkout', '-b', 'feat');
    await fs.writeFile(path.join(repo, 'src.ts'), 'export const value = 42;\n', 'utf8');
    await git(repo, 'add', 'src.ts');
    await git(repo, 'commit', '-m', 'Feature change');

    const fromMissing = await collectPhaseDiff(repo, null);
    expect(fromMissing.diff).toContain('export const value = 42;');

    const fromInvalid = await collectPhaseDiff(repo, '0000000000000000000000000000000000000000');
    expect(fromInvalid.diff).toContain('export const value = 42;');
    expect(fromInvalid.diffHash).toBe(fromMissing.diffHash);
  });
});

describe('selectPhaseReviewer', () => {
  it('picks an available agent distinct from authorBackends and respects preference', async () => {
    const host = {
      isBackendAvailable: vi.fn(async (backend: SessionBackend) =>
        backend === 'claude-code' || backend === 'codex' || backend === 'lmstudio'
      ),
    };

    const cross = await selectPhaseReviewer(host, ['claude-code']);
    expect(cross).toEqual({
      backend: 'codex',
      model: null,
      effort: null,
      sameAgentFallback: false,
      fallbackReason: null,
    });

    const preferred = await selectPhaseReviewer(host, ['claude-code'], { backend: 'lmstudio', model: 'qwen' });
    expect(preferred).toEqual({
      backend: 'lmstudio',
      model: 'qwen',
      effort: null,
      sameAgentFallback: false,
      fallbackReason: null,
    });
  });

  it('falls back to a fresh chat on the author agent when no other agent is available', async () => {
    const host = {
      isBackendAvailable: vi.fn(async (backend: SessionBackend) => backend === 'claude-code'),
    };
    const selected = await selectPhaseReviewer(host, ['claude-code']);
    expect(selected?.backend).toBe('claude-code');
    expect(selected?.sameAgentFallback).toBe(true);
    expect(selected?.fallbackReason).toMatch(/fresh claude-code chat/i);
  });

  it('returns null when no agent is available', async () => {
    const host = { isBackendAvailable: vi.fn(async () => false) };
    expect(await selectPhaseReviewer(host, ['claude-code'])).toBeNull();
  });
});

describe('runPhaseReviewer', () => {
  it('starts a read-only turn in a fresh chat and returns a clean parsed verdict', async () => {
    const repo = await createTempRepo();
    const { db, workspaceId } = openTestDb(repo);
    const validReply = [
      'Everything looks good.',
      '```json',
      JSON.stringify({
        checks: [
          { id: 'P1-C2', verdict: 'pass', evidence: 'src.ts:1 checks TTL before returning cached value.' },
          { id: 'P1-C3', verdict: 'pass', evidence: 'No duplicate helpers added in diff.' },
        ],
        findings: [],
      }),
      '```',
    ].join('\n');

    const { host, calls } = createMockHost(db, {
      available: ['claude-code', 'codex'],
      reply: validReply,
    });

    const startedRef: Array<{ sessionId: string; turnId: string; backend: SessionBackend }> = [];
    const outcome = await runPhaseReviewer({
      db,
      host,
      workspaceId,
      cwd: repo,
      planTitle: 'Offline Mode',
      phase: makePhase(),
      diff: 'diff --git a/src.ts b/src.ts\n+export const value = 2;\n',
      autoResults: passingAuto(),
      authorBackends: ['claude-code'],
      onStarted: ({ sessionId, turnId, reviewer }) => {
        startedRef.push({ sessionId, turnId, backend: reviewer.backend });
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.options?.readOnly).toBe(true);
    expect(calls[0]!.options?.cwd).toBe(repo);
    expect(calls[0]!.options?.modelNote).toContain('P1-C2');
    expect(calls[0]!.options?.modelNote).toContain('export const value = 2;');
    expect(calls[0]!.attachments).toEqual([]);

    expect(outcome.clean).toBe(true);
    expect(outcome.parseError).toBeNull();
    expect(outcome.invalidFindings).toBe(0);
    expect(outcome.reviewer?.backend).toBe('codex');
    expect(outcome.reviewer?.sameAgentFallback).toBe(false);
    expect(outcome.checks).toHaveLength(2);
    expect(outcome.checks.every((c) => c.verdict === 'pass')).toBe(true);
    expect(startedRef).toEqual([
      { sessionId: outcome.reviewSessionId!, turnId: outcome.reviewTurnId!, backend: 'codex' },
    ]);
    expect(db.getSession(outcome.reviewSessionId!)?.approvalMode).toBe('ask');
  });

  it('attaches review.diff for antigravity instead of inlining the diff', async () => {
    const repo = await createTempRepo();
    const { db, workspaceId } = openTestDb(repo);
    const diffText = 'diff --git a/a.ts b/a.ts\n+export const x = 123;\n';
    const reply = '```json\n{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"a.ts:1"}],"findings":[]}\n```';

    const { host, calls } = createMockHost(db, {
      available: ['antigravity'],
      reply,
    });

    const outcome = await runPhaseReviewer({
      db,
      host,
      workspaceId,
      cwd: repo,
      planTitle: 'Offline Mode',
      phase: makePhase({
        checks: [
          { id: 'P1-C1', kind: 'auto', blocking: false, text: 'Tests (`pnpm test`)', command: 'pnpm test', line: 1 },
          { id: 'P1-C2', kind: 'review', blocking: false, text: 'Works', line: 2 },
        ],
      }),
      diff: diffText,
      autoResults: passingAuto(),
      authorBackends: ['antigravity'],
    });

    expect(outcome.reviewer?.backend).toBe('antigravity');
    expect(outcome.reviewer?.sameAgentFallback).toBe(true);
    expect(calls[0]!.attachments).toHaveLength(1);
    expect(calls[0]!.attachments[0]!.name).toBe('review.diff');
    expect(Buffer.from(calls[0]!.attachments[0]!.data!, 'base64').toString('utf8')).toBe(diffText);
    expect(calls[0]!.options?.modelNote).toContain('The diff is in the attached file review.diff.');
    expect(calls[0]!.options?.modelNote).not.toContain('export const x = 123;');
  });

  it('marks every review check unverified on broken JSON, empty reply, step limit, or turn error', async () => {
    const repo = await createTempRepo();
    const { db, workspaceId } = openTestDb(repo);
    const phase = makePhase();

    const cases: Array<{ label: string; opts: MockHostOptions; expectPattern: RegExp }> = [
      {
        label: 'broken json',
        opts: { available: ['codex'], reply: '```json\n{"checks": [{"id": "P1-C2"\n```' },
        expectPattern: /not valid JSON/i,
      },
      {
        label: 'empty reply',
        opts: { available: ['codex'], reply: '   ' },
        expectPattern: /empty reply/i,
      },
      {
        label: 'max_steps',
        opts: { available: ['codex'], reply: '', endEvent: { type: 'turn_complete', status: 'max_steps' } },
        expectPattern: /step limit/i,
      },
      {
        label: 'turn_error',
        opts: { available: ['codex'], endEvent: { type: 'turn_error', error: 'CLI crashed' } },
        expectPattern: /CLI crashed/,
      },
      {
        label: 'aborted',
        opts: { available: ['codex'], endEvent: { type: 'turn_complete', status: 'aborted' } },
        expectPattern: /stopped before finishing/i,
      },
    ];

    for (const testCase of cases) {
      const { host } = createMockHost(db, testCase.opts);
      const outcome = await runPhaseReviewer({
        db,
        host,
        workspaceId,
        cwd: repo,
        planTitle: 'Offline Mode',
        phase,
        diff: 'diff --git a/src.ts b/src.ts\n+x\n',
        autoResults: passingAuto(),
        authorBackends: ['claude-code'],
      });
      expect(outcome.clean, testCase.label).toBe(false);
      expect(outcome.parseError, testCase.label).toMatch(testCase.expectPattern);
      expect(outcome.checks.map((c) => c.id), testCase.label).toEqual(['P1-C2', 'P1-C3']);
      expect(outcome.checks.every((c) => c.verdict === 'unverified'), testCase.label).toBe(true);
    }
  });

  it('cleans up the created chat when startTurn throws', async () => {
    const repo = await createTempRepo();
    const { db, workspaceId } = openTestDb(repo);
    const { host } = createMockHost(db, {
      available: ['codex'],
      startError: new Error('spawn failed'),
    });

    const outcome = await runPhaseReviewer({
      db,
      host,
      workspaceId,
      cwd: repo,
      planTitle: 'Offline Mode',
      phase: makePhase(),
      diff: 'diff',
      autoResults: passingAuto(),
      authorBackends: ['claude-code'],
    });

    expect(outcome.clean).toBe(false);
    expect(outcome.reviewSessionId).toBeNull();
    expect(outcome.parseError).toMatch(/spawn failed/);
    expect(outcome.checks.every((c) => c.verdict === 'unverified')).toBe(true);
    expect(db.listSessions(workspaceId)).toEqual([]);
  });

  it('resumes an already-finished review turn from stored messages without starting a new turn', async () => {
    const repo = await createTempRepo();
    const { db, workspaceId } = openTestDb(repo);
    const session = db.createSession({
      id: 'sess_resume_1',
      workspaceId,
      title: 'Phase review: Offline Mode · P1',
      backend: 'codex',
      approvalMode: 'ask',
    });
    db.insertMessage({
      id: 'msg_resume_a',
      sessionId: session.id,
      turnId: 'turn_resume_1',
      role: 'assistant',
      content:
        '```json\n{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"src.ts:1"},{"id":"P1-C3","verdict":"pass","evidence":"No dupes"}],"findings":[]}\n```',
      createdAt: Date.now(),
    });

    const { host, calls } = createMockHost(db, {
      available: ['codex'],
      runningSessions: new Set(),
    });

    const outcome = await runPhaseReviewer({
      db,
      host,
      workspaceId,
      cwd: repo,
      planTitle: 'Offline Mode',
      phase: makePhase(),
      diff: 'diff --git a/src.ts b/src.ts\n+ok\n',
      autoResults: passingAuto(),
      authorBackends: ['claude-code'],
      resume: {
        sessionId: session.id,
        turnId: 'turn_resume_1',
        reviewer: {
          backend: 'codex',
          model: null,
          effort: null,
          sameAgentFallback: false,
          fallbackReason: null,
        },
      },
    });

    expect(calls).toHaveLength(0);
    expect(outcome.clean).toBe(true);
    expect(outcome.interrupted).toBe(false);
    expect(outcome.reviewSessionId).toBe(session.id);
    expect(outcome.reviewTurnId).toBe('turn_resume_1');
  });

  it('returns unverified and interrupted when resuming a turn with no stored reply', async () => {
    const repo = await createTempRepo();
    const { db, workspaceId } = openTestDb(repo);
    const session = db.createSession({
      id: 'sess_resume_empty',
      workspaceId,
      title: 'Phase review: Offline Mode · P1',
      backend: 'codex',
      approvalMode: 'ask',
    });
    const { host, calls } = createMockHost(db, { available: ['codex'] });

    const outcome = await runPhaseReviewer({
      db,
      host,
      workspaceId,
      cwd: repo,
      planTitle: 'Offline Mode',
      phase: makePhase(),
      diff: 'diff',
      autoResults: passingAuto(),
      authorBackends: ['claude-code'],
      resume: {
        sessionId: session.id,
        turnId: 'turn_missing',
        reviewer: {
          backend: 'codex',
          model: null,
          effort: null,
          sameAgentFallback: false,
          fallbackReason: null,
        },
      },
    });

    expect(calls).toHaveLength(0);
    expect(outcome.clean).toBe(false);
    expect(outcome.interrupted).toBe(true);
    expect(outcome.checks.every((c) => c.verdict === 'unverified')).toBe(true);
  });
});
