import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findBinaryOnPath,
  GitService,
  loadWorktreeSetup,
  manageProcessTool,
  ProcessManager,
  SandboxUnavailableError,
  type AgentEvent,
  type SandboxAvailability,
  type SandboxConfig,
  type StoredMessage,
  type ToolContext,
} from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  JobChainRunner,
  runVerifyCommand,
  type ChainHost,
  type JobChain,
  type TurnSettled,
} from '../src/runtime/job-chains.js';

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;
let prevSecret: string | undefined;
const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function canRunRealBwrap(): boolean {
  if (process.platform !== 'linux') return false;
  const bin = findBinaryOnPath('bwrap');
  if (!bin) return false;
  try {
    execFileSync(
      bin,
      [
        '--ro-bind', '/usr', '/usr',
        '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib',
        '--ro-bind-try', '/lib64', '/lib64',
        '--proc', '/proc',
        '--dev', '/dev',
        '--unshare-pid',
        '--die-with-parent',
        '--',
        '/bin/sh', '-c', 'true',
      ],
      { stdio: 'ignore', timeout: 3000 }
    );
    return true;
  } catch {
    return false;
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();

async function makeGitRepo(): Promise<string> {
  const dir = await makeTempDir('lc-sbx-repo-');
  git(dir, 'init', '-b', 'work');
  git(dir, 'config', 'user.email', 't@local');
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

const UNAVAILABLE_SANDBOXES: SandboxAvailability = {
  bwrap: { available: false, reason: 'bwrap is unavailable in this test environment.' },
  container: { available: false, reason: 'No container runtime is available in this test environment.' },
};

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.LOCAL_CODE_HOME = await makeTempDir('lc-sbx-home-');
  process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-host-key';
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
  else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
  for (const d of tmpDirs.splice(0)) {
    await fs.rm(d, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
});

async function startTestDaemon() {
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${daemon!.url}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { daemon, call };
}

function createChainHarness(opts: {
  workspacePath: string;
  sandboxMode?: 'off' | 'bwrap' | 'container';
  sandboxAllowNetwork?: boolean;
  getReadyWorkspaceSandbox?: ChainHost['getReadyWorkspaceSandbox'];
  createJobWorktree?: ChainHost['createJobWorktree'];
  mergeJobWorktree?: ChainHost['mergeJobWorktree'];
}) {
  const db = new LocalCodeDatabase(':memory:');
  const workspace = db.createOrOpenWorkspace(opts.workspacePath);
  db.updateWorkspaceSecurity(workspace.id, {
    trusted: true,
    allowAutonomousAutoAll: true,
    sandboxMode: opts.sandboxMode ?? 'off',
    sandboxAllowNetwork: opts.sandboxAllowNetwork ?? false,
  });
  const source = db.createSession({
    workspaceId: workspace.id,
    title: 'source',
    backend: 'lmstudio',
  });

  const eventListeners = new Set<(e: AgentEvent) => void>();
  const settledListeners = new Set<(s: TurnSettled) => void>();
  const turns: Array<{ sessionId: string; prompt: string }> = [];
  const running = new Set<string>();
  let turnSeq = 0;

  const host: ChainHost = {
    subscribe: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onTurnSettled: (fn) => {
      settledListeners.add(fn);
      return () => settledListeners.delete(fn);
    },
    startTurn: async (sessionId, prompt) => {
      const turnId = `t_${++turnSeq}`;
      turns.push({ sessionId, prompt });
      running.add(sessionId);
      const userMsg: StoredMessage = {
        id: `u_${turnId}`,
        sessionId,
        turnId,
        role: 'user',
        content: prompt,
        createdAt: Date.now(),
      };
      db.insertMessage(userMsg);
      for (const fn of eventListeners) fn({ type: 'turn_start', sessionId, turnId, userMessage: userMsg });
      setTimeout(() => {
        const asstMsg: StoredMessage = {
          id: `a_${turnId}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: 'Finished.\n\nJOB DONE',
          createdAt: Date.now(),
        };
        db.insertMessage(asstMsg);
        running.delete(sessionId);
        for (const fn of eventListeners) fn({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
        for (const fn of settledListeners) fn({ sessionId, turnId, push: null });
      }, 10);
      return { turnId };
    },
    abortTurn: (sessionId) => running.delete(sessionId),
    isRunning: (sessionId) => running.has(sessionId),
    isStopping: false,
    turnFiles: { inFolder: () => [] },
    ...(opts.getReadyWorkspaceSandbox ? { getReadyWorkspaceSandbox: opts.getReadyWorkspaceSandbox } : {}),
    ...(opts.createJobWorktree ? { createJobWorktree: opts.createJobWorktree } : {}),
    ...(opts.mergeJobWorktree ? { mergeJobWorktree: opts.mergeJobWorktree } : {}),
  };

  const runner = new JobChainRunner(db, host);
  runner.start();

  const waitForChain = (chainId: string, predicate: (c: JobChain) => boolean, timeoutMs = 5000) =>
    new Promise<JobChain>((resolve, reject) => {
      const existing = runner.get(chainId);
      if (existing && predicate(existing)) return resolve(existing);
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for chain ${chainId}; last=${JSON.stringify(runner.get(chainId))}`));
      }, timeoutMs);
      const off = runner.subscribe((evt) => {
        if (evt.type === 'job_chain_updated' && evt.chain.id === chainId && predicate(evt.chain)) {
          clearTimeout(timer);
          off();
          resolve(evt.chain);
        }
      });
    });

  return { db, workspace, source, runner, turns, waitForChain };
}

describe('Phase 19a: verification commands sandbox', () => {
  it('runs unsandboxed as before when workspace sandbox is off', async () => {
    const dir = await makeTempDir('lc-verify-off-');
    const res = await runVerifyCommand(
      'node -e "if (process.env.AWS_SECRET_ACCESS_KEY !== \'super-secret-host-key\') process.exit(2)"',
      dir,
      { sandbox: { mode: 'off' } }
    );
    expect(res.ok).toBe(true);
  });

  it('fails closed in runVerifyCommand when sandbox runtime is missing', async () => {
    const dir = await makeTempDir('lc-verify-unavail-');
    await expect(
      runVerifyCommand('echo should-not-run', dir, {
        sandbox: { mode: 'bwrap' },
        sandboxOptions: { resolveBinary: () => null },
      })
    ).rejects.toThrow(SandboxUnavailableError);
  });

  it.skipIf(!canRunRealBwrap())('wraps verification command in bwrap and strips host secrets', async () => {
    const dir = await makeTempDir('lc-verify-bwrap-');
    const res = await runVerifyCommand(
      'test -z "$AWS_SECRET_ACCESS_KEY" && test "$CI" = "1" && test "$PAGER" = "cat" && echo ok > verified.txt',
      dir,
      { sandbox: { mode: 'bwrap', allowNetwork: false } }
    );
    expect(res.ok).toBe(true);
    expect((await fs.readFile(path.join(dir, 'verified.txt'), 'utf8')).trim()).toBe('ok');
  });

  it.skipIf(process.platform === 'win32')('removes the container when runVerifyCommand times out', async () => {
    const dir = await makeTempDir('lc-verify-container-timeout-');
    const logFile = path.join(dir, 'docker.log');
    const fakeDocker = path.join(dir, 'docker');
    await fs.writeFile(
      fakeDocker,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> "${logFile}"`,
        'if [ "$1" = "run" ]; then',
        '  sleep 30',
        'fi',
        'exit 0',
      ].join('\n'),
      'utf8'
    );
    await fs.chmod(fakeDocker, 0o755);

    const res = await runVerifyCommand('sleep 30', dir, {
      timeoutMs: 1000,
      sandbox: { mode: 'container', containerRuntime: 'docker' },
      sandboxOptions: {
        resolveBinary: (bin) => (bin === 'docker' ? fakeDocker : null),
        containerName: 'agenticdeck-sbx-verifyto',
      },
    });
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);

    const log = await fs.readFile(logFile, 'utf8');
    expect(log).toContain('run --rm -i --name agenticdeck-sbx-verifyto');
    expect(log).toContain('-e CI=1');
    expect(log).toContain('-e PAGER=cat');
    expect(log).not.toContain('super-secret-host-key');
    expect(log).toContain('rm -f agenticdeck-sbx-verifyto');
  });

  it('pauses the chain with sandbox unavailable reason without counting as verify_failed or retrying', async () => {
    const dir = await makeTempDir('lc-verify-chain-unavail-');
    let runnerCalled = false;
    const h = createChainHarness({
      workspacePath: dir,
      sandboxMode: 'bwrap',
      getReadyWorkspaceSandbox: async () => {
        throw new SandboxUnavailableError('bwrap', 'bwrap is unavailable in this test.');
      },
    });
    h.runner.verifyRunner = async () => {
      runnerCalled = true;
      return { ok: true, exitCode: 0, output: '', timedOut: false };
    };

    const chain = h.runner.create({
      workspaceId: h.workspace.id,
      sourceSessionId: h.source.id,
      title: 'Verify sandbox unavailable',
      verifyCommand: 'echo ok',
      maxVerifyRetries: 2,
      jobs: [{ title: 'Job 1', prompt: 'Do work' }],
    });

    const paused = await h.waitForChain(chain.id, (c) => c.status === 'paused');
    expect(runnerCalled).toBe(false);
    expect(paused.pauseReason).toBe('error');
    expect(paused.pauseMessage).toContain('bwrap is unavailable in this test.');
    expect(paused.jobs[0]!.reason).toBe('error');
    expect(paused.jobs[0]!.verifyAttempts ?? 0).toBe(0);
    expect(paused.jobs[0]!.verifyFailure ?? null).toBeNull();
    expect(h.turns).toHaveLength(1);
    h.runner.dispose();
    h.db.close();
  });

  it('passes workspace sandbox config to verifyRunner even when the job runs in a worktree', async () => {
    const repo = await makeGitRepo();
    const wtDir = await makeTempDir('lc-verify-wt-');
    const seen: Array<{ cwd: string; sandbox?: SandboxConfig }> = [];

    const h = createChainHarness({
      workspacePath: repo,
      sandboxMode: 'bwrap',
      sandboxAllowNetwork: true,
      getReadyWorkspaceSandbox: async () => ({ mode: 'bwrap', allowNetwork: true }),
      createJobWorktree: async () => ({ path: wtDir, branch: 'agenticdeck-chain/test-wt' }),
      mergeJobWorktree: async () => ({ ok: true, commitSha: 'abc1234' }),
    });
    h.db.updateWorkspaceGitSync(h.workspace.id, { autoPush: true });
    h.runner.verifyRunner = async (_cmd, cwd, options) => {
      seen.push({ cwd, sandbox: options?.sandbox });
      return { ok: true, exitCode: 0, output: '', timedOut: false };
    };

    const chain = h.runner.create({
      workspaceId: h.workspace.id,
      sourceSessionId: h.source.id,
      title: 'Verify worktree sandbox config',
      allowParallel: true,
      verifyCommand: 'echo ok',
      jobs: [
        { title: 'Job 1', prompt: 'A' },
        { title: 'Job 2', prompt: 'B' },
      ],
    });

    const done = await h.waitForChain(chain.id, (c) => c.status === 'done');
    expect(done.status).toBe('done');
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.some((s) => s.cwd === wtDir && s.sandbox?.mode === 'bwrap' && s.sandbox?.allowNetwork === true)).toBe(
      true
    );
    h.runner.dispose();
    h.db.close();
  });
});

describe('Phase 19a: worktree setup commands sandbox', () => {
  async function writeTrustedSetup(repo: string, workspaceId: string, commands: string[]) {
    await fs.mkdir(path.join(repo, '.localcode'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.localcode', 'worktree.json'),
      JSON.stringify({ setup: commands, timeoutSeconds: 30 }),
      'utf8'
    );
    const status = await loadWorktreeSetup(repo);
    expect(status.hash).toBeTruthy();
    daemon!.db.setWorktreeSetupTrustHash(workspaceId, status.hash!);
  }

  it('runs worktree setup unsandboxed when sandbox is off', async () => {
    const { call } = await startTestDaemon();
    const repo = await makeGitRepo();
    const { workspace } = (await call('POST', '/api/workspaces', { path: repo })).body;
    await writeTrustedSetup(repo, workspace.id, ['echo setup-off > setup-marker.txt']);

    const res = await call('POST', '/api/sessions', {
      workspaceId: workspace.id,
      isolatedWorktree: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.worktreeSetup.ran).toBe(true);
    expect(res.body.worktreeSetup.ok).toBe(true);
    const marker = await fs.readFile(path.join(res.body.session.worktreePath, 'setup-marker.txt'), 'utf8');
    expect(marker.trim()).toBe('setup-off');
  });

  it('does not start worktree setup when workspace sandbox is unavailable', async () => {
    const { call } = await startTestDaemon();
    daemon!.sessions.detectSandboxes = async () => UNAVAILABLE_SANDBOXES;
    const repo = await makeGitRepo();
    const { workspace } = (await call('POST', '/api/workspaces', { path: repo })).body;
    await call('PUT', `/api/workspaces/${workspace.id}/security`, { sandboxMode: 'bwrap' });
    await writeTrustedSetup(repo, workspace.id, ['echo should-not-exist > setup-marker.txt']);

    const res = await call('POST', '/api/sessions', {
      workspaceId: workspace.id,
      isolatedWorktree: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.worktreeSetup.ran).toBe(false);
    expect(res.body.worktreeSetup.ok).toBe(false);
    expect(res.body.worktreeSetup.skippedReason).toBe('sandbox_unavailable');
    expect(res.body.worktreeSetup.error).toMatch(/bwrap is unavailable/i);
    await expect(fs.access(path.join(res.body.session.worktreePath, 'setup-marker.txt'))).rejects.toThrow();
  });

  it.skipIf(!canRunRealBwrap())('runs worktree setup inside workspace bwrap sandbox and strips host secrets', async () => {
    const { call } = await startTestDaemon();
    const repo = await makeGitRepo();
    const { workspace } = (await call('POST', '/api/workspaces', { path: repo })).body;
    await call('PUT', `/api/workspaces/${workspace.id}/security`, { sandboxMode: 'bwrap' });
    await writeTrustedSetup(repo, workspace.id, [
      'test -z "$AWS_SECRET_ACCESS_KEY" && test "$CI" = "1" && echo sandboxed-ok > setup-marker.txt',
    ]);

    const res = await call('POST', '/api/sessions', {
      workspaceId: workspace.id,
      isolatedWorktree: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.worktreeSetup.ran).toBe(true);
    expect(res.body.worktreeSetup.ok).toBe(true);
    const marker = await fs.readFile(path.join(res.body.session.worktreePath, 'setup-marker.txt'), 'utf8');
    expect(marker.trim()).toBe('sandboxed-ok');
  });
});

describe('Phase 19a: background processes sandbox', () => {
  it('starts processes unsandboxed with no sandboxNote when sandbox is off', async () => {
    const { call } = await startTestDaemon();
    const dir = await makeTempDir('lc-proc-off-');
    const { workspace } = (await call('POST', '/api/workspaces', { path: dir })).body;

    const started = await call('POST', `/api/workspaces/${workspace.id}/processes`, {
      command: 'node -e "console.log(process.env.AWS_SECRET_ACCESS_KEY)"',
      name: 'env-check',
    });
    expect(started.status).toBe(201);
    expect(started.body.process.sandboxNote).toBeUndefined();

    await new Promise((r) => setTimeout(r, 300));
    const logs = await call('GET', `/api/workspaces/${workspace.id}/processes/${started.body.process.id}/logs`);
    expect(logs.body.logs.join('\n')).toContain('super-secret-host-key');
  });

  it('refuses to start a background process via API or manage_process tool when sandbox is unavailable', async () => {
    const { call } = await startTestDaemon();
    daemon!.sessions.detectSandboxes = async () => UNAVAILABLE_SANDBOXES;
    const dir = await makeTempDir('lc-proc-unavail-');
    const { workspace } = (await call('POST', '/api/workspaces', { path: dir })).body;
    await call('PUT', `/api/workspaces/${workspace.id}/security`, { sandboxMode: 'bwrap' });

    const res = await call('POST', `/api/workspaces/${workspace.id}/processes`, {
      command: 'echo should-not-start',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('sandbox_unavailable');
    expect(res.body.error).toMatch(/bwrap is unavailable/i);
    expect(daemon!.sessions.processes.list()).toHaveLength(0);

    // manage_process tool also fails closed when sandbox binary cannot be resolved
    const pm = new ProcessManager();
    const ctx: ToolContext = {
      workspacePath: dir,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      overflowDir: dir,
      git: new GitService(),
      processes: pm,
      sandbox: { mode: 'container', containerRuntime: 'docker' },
    };
    const prevPath = process.env.PATH;
    process.env.PATH = '';
    try {
      const toolRes = await manageProcessTool.execute({ action: 'start', command: 'echo hi' }, ctx, 'tc_1');
      expect(toolRes.isError).toBe(true);
      expect(toolRes.content).toMatch(/docker/i);
      expect(pm.list()).toHaveLength(0);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it.skipIf(!canRunRealBwrap())('sandboxes background processes from both workspace and worktree sessions, strips secrets, and sets sandboxNote', async () => {
    const { call } = await startTestDaemon();
    const repo = await makeGitRepo();
    const { workspace } = (await call('POST', '/api/workspaces', { path: repo })).body;
    await call('PUT', `/api/workspaces/${workspace.id}/security`, {
      sandboxMode: 'bwrap',
      sandboxAllowNetwork: false,
    });

    // Create a worktree session so we also verify worktree commands use the workspace's sandbox config
    const wtSession = (
      await call('POST', '/api/sessions', { workspaceId: workspace.id, isolatedWorktree: true })
    ).body.session;
    expect(wtSession.worktreePath).toBeTruthy();

    const started = await call('POST', `/api/workspaces/${workspace.id}/processes`, {
      command: 'echo "secret=${AWS_SECRET_ACCESS_KEY:-empty}"; pwd; sleep 10',
      name: 'wt-dev',
      sessionId: wtSession.id,
    });
    expect(started.status).toBe(201);
    expect(started.body.process.sandboxNote).toMatch(/network is off/i);

    await new Promise((r) => setTimeout(r, 400));
    const logs = await call('GET', `/api/workspaces/${workspace.id}/processes/${started.body.process.id}/logs`);
    const text = logs.body.logs.join('\n');
    expect(text).toContain('secret=empty');
    expect(text).toContain(wtSession.worktreePath);

    await call('DELETE', `/api/workspaces/${workspace.id}/processes/${started.body.process.id}`);

    // With allowNetwork: true in bwrap, sandboxNote is omitted
    await call('PUT', `/api/workspaces/${workspace.id}/security`, {
      sandboxMode: 'bwrap',
      sandboxAllowNetwork: true,
    });
    const netOn = await call('POST', `/api/workspaces/${workspace.id}/processes`, {
      command: 'echo net-on',
      name: 'net-on-dev',
    });
    expect(netOn.status).toBe(201);
    expect(netOn.body.process.sandboxNote).toBeUndefined();
  });
});
