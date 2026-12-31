import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PHASE_REVIEW_TESTER_OUTPUT_LIMIT,
  ProcessManager,
  runGit,
  type ProjectPlanPhase,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  cleanupOrphanedPlanTesters,
  runPhaseTester,
  type PlanTesterHost,
} from '../src/runtime/project-plan-tester.js';

const dbs: LocalCodeDatabase[] = [];
const dirs: string[] = [];
const processManagers: ProcessManager[] = [];
const prevLocalCodeHome = process.env.LOCAL_CODE_HOME;

beforeEach(() => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-tester-home-'));
  dirs.push(tempHome);
  process.env.LOCAL_CODE_HOME = tempHome;
});

afterEach(async () => {
  for (const pm of processManagers.splice(0)) {
    pm.stopAll();
  }
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed
    }
  }
  if (prevLocalCodeHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevLocalCodeHome;

  await Promise.all(dirs.splice(0).map((d) => fsPromises.rm(d, { recursive: true, force: true })));
});

async function createTempGitRepo(): Promise<string> {
  const repoDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lc-tester-repo-'));
  dirs.push(repoDir);
  await runGit(['init', '-b', 'main'], { cwd: repoDir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await runGit(['config', 'user.name', 'Test User'], { cwd: repoDir });
  await fsPromises.writeFile(path.join(repoDir, 'app.txt'), 'hello world\n', 'utf8');
  await runGit(['add', '.'], { cwd: repoDir });
  await runGit(['commit', '-m', 'Initial commit'], { cwd: repoDir });
  return repoDir;
}

function createDbWithWorkspace(workspacePath: string, trusted = true) {
  const db = new LocalCodeDatabase(':memory:');
  dbs.push(db);
  const ws = db.createOrOpenWorkspace(workspacePath);
  db.updateWorkspaceSecurity(ws.id, { trusted });
  return { db, workspaceId: ws.id };
}

function createProcessStopper(pm: ProcessManager) {
  return (targetPath: string) => {
    const root = path.resolve(targetPath);
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    for (const proc of pm.list()) {
      const cwd = path.resolve(proc.cwd);
      const ws = path.resolve(proc.workspacePath);
      if (cwd === root || cwd.startsWith(prefix) || ws === root || ws.startsWith(prefix)) {
        pm.stop(proc.id);
      }
    }
  };
}

function samplePhase(): Pick<ProjectPlanPhase, 'id' | 'title' | 'goal' | 'scope' | 'checks'> {
  return {
    id: 'P1',
    title: 'Sample feature',
    goal: 'Verify app runs cleanly.',
    scope: 'Smoke test the CLI.',
    checks: [
      {
        id: 'P1-C1',
        kind: 'auto',
        blocking: false,
        text: '`pnpm test`',
        command: 'pnpm test',
        line: 1,
      },
    ],
  };
}

async function listBranches(repoDir: string): Promise<string[]> {
  const { stdout } = await runGit(['branch', '--format=%(refname:short)'], { cwd: repoDir });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

describe('project-plan-tester (Phase 17c)', () => {
  it('returns null when disabled by default or when workspace is not a git repo', async () => {
    const repoDir = await createTempGitRepo();
    const { db, workspaceId } = createDbWithWorkspace(repoDir);
    const createSession = vi.fn();
    const host: PlanTesterHost = {
      createSession,
      startTurn: vi.fn(),
      abortTurn: vi.fn(),
      waitForTurn: vi.fn(),
      stopProcessesInPath: vi.fn(),
    };

    // Default setting is testerEnabled: false.
    const disabledRes = await runPhaseTester({
      db,
      host,
      workspaceId,
      slug: 'demo',
      reviewId: 'rev_1',
      planTitle: 'Demo Plan',
      phase: samplePhase(),
    });
    expect(disabledRes).toBeNull();
    expect(createSession).not.toHaveBeenCalled();

    // Non-git folder skips cleanly even when testerEnabled is true.
    const plainDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lc-tester-plain-'));
    dirs.push(plainDir);
    const plain = createDbWithWorkspace(plainDir);
    const nonGitRes = await runPhaseTester({
      db: plain.db,
      host,
      workspaceId: plain.workspaceId,
      slug: 'demo',
      reviewId: 'rev_2',
      planTitle: 'Demo Plan',
      phase: samplePhase(),
      testerEnabled: true,
    });
    expect(nonGitRes).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
  });

  it('runs in an isolated detached worktree with temp LOCAL_CODE_HOME and cleans up on success', async () => {
    const repoDir = await createTempGitRepo();
    const { db, workspaceId } = createDbWithWorkspace(repoDir);
    const pm = new ProcessManager();
    processManagers.push(pm);

    let capturedWorktree = '';
    let capturedTempDataDir = '';
    let capturedModelNote = '';
    let startedProcId = '';
    let rowCountDuringRun = 0;
    const deletedSessions: string[] = [];

    const host: PlanTesterHost = {
      createSession: async (input) => {
        capturedWorktree = input.worktreePath;
        capturedModelNote = '';
        rowCountDuringRun = db.listPlanTesterRuns().length;
        expect(input.worktreeBranch).toBe('');
        expect(fs.existsSync(input.worktreePath)).toBe(true);
        expect(path.resolve(input.worktreePath)).not.toBe(path.resolve(repoDir));
        expect(input.worktreePath.startsWith(path.join(process.env.LOCAL_CODE_HOME!, 'worktrees'))).toBe(true);
        return { id: 'sess_tester_1' };
      },
      startTurn: async (_sessionId, _message, options) => {
        capturedModelNote = options?.modelNote ?? '';
        capturedTempDataDir = options?.env?.LOCAL_CODE_HOME ?? '';
        expect(options?.cwd).toBe(capturedWorktree);
        expect(capturedTempDataDir).toContain('agenticdeck-plan-tester-');
        expect(path.resolve(capturedTempDataDir)).not.toBe(path.resolve(process.env.LOCAL_CODE_HOME!));
        expect(fs.existsSync(capturedTempDataDir)).toBe(true);

        // Mutate inside the throwaway worktree and start a real process inside it.
        fs.writeFileSync(path.join(capturedWorktree, 'tester-temp.txt'), 'dirty', 'utf8');
        const proc = pm.start({
          workspacePath: capturedWorktree,
          cwd: capturedWorktree,
          command: 'node -e "setInterval(() => {}, 1000)"',
          name: 'tester-daemon',
        });
        startedProcId = proc.id;
      },
      abortTurn: vi.fn(),
      waitForTurn: async () => ({
        status: 'done',
        reply: `Smoke test passed.\n${'E'.repeat(PHASE_REVIEW_TESTER_OUTPUT_LIMIT + 1_000)}`,
      }),
      stopProcessesInPath: createProcessStopper(pm),
      deleteSession: (id) => {
        deletedSessions.push(id);
      },
    };

    const evidence = await runPhaseTester({
      db,
      host,
      workspaceId,
      slug: 'demo',
      reviewId: 'rev_ok',
      planTitle: 'Demo Plan',
      phase: samplePhase(),
      testerEnabled: true,
    });

    expect(rowCountDuringRun).toBe(1);
    expect(capturedModelNote).toContain(`LOCAL_CODE_HOME=${capturedTempDataDir}`);
    expect(capturedModelNote).toContain(capturedWorktree);
    expect(capturedModelNote).toContain(repoDir);

    expect(evidence).not.toBeNull();
    expect(evidence!.ok).toBe(true);
    expect(evidence!.timedOut).toBe(false);
    expect(evidence!.error).toBeNull();
    expect(evidence!.summary).toBe('Smoke test passed.');
    expect(evidence!.output.length).toBeLessThanOrEqual(PHASE_REVIEW_TESTER_OUTPUT_LIMIT);
    expect(evidence!.output).toContain('[output cut after');

    // Guaranteed cleanup.
    expect(fs.existsSync(capturedWorktree)).toBe(false);
    expect(fs.existsSync(capturedTempDataDir)).toBe(false);
    expect(db.listPlanTesterRuns()).toEqual([]);
    expect(deletedSessions).toEqual(['sess_tester_1']);
    expect(pm.get(startedProcId)?.status).toBe('stopped');

    // Main repo checkout and branches are completely untouched.
    const { stdout: statusOut } = await runGit(['status', '--porcelain'], { cwd: repoDir });
    expect(statusOut.trim()).toBe('');
    expect(await listBranches(repoDir)).toEqual(['main']);
  });

  it('cleans up worktree, temp data dir, processes, and DB row on failure', async () => {
    const repoDir = await createTempGitRepo();
    const { db, workspaceId } = createDbWithWorkspace(repoDir);
    const pm = new ProcessManager();
    processManagers.push(pm);

    let capturedWorktree = '';
    let capturedTempDataDir = '';
    let startedProcId = '';

    const host: PlanTesterHost = {
      createSession: async (input) => {
        capturedWorktree = input.worktreePath;
        return { id: 'sess_fail' };
      },
      startTurn: async (_sessionId, _message, options) => {
        capturedTempDataDir = options?.env?.LOCAL_CODE_HOME ?? '';
        startedProcId = pm.start({
          workspacePath: capturedWorktree,
          cwd: capturedWorktree,
          command: 'node -e "setInterval(() => {}, 1000)"',
        }).id;
        throw new Error('simulated agent crash');
      },
      abortTurn: vi.fn(),
      waitForTurn: vi.fn(),
      stopProcessesInPath: createProcessStopper(pm),
    };

    const evidence = await runPhaseTester({
      db,
      host,
      workspaceId,
      slug: 'demo',
      reviewId: 'rev_fail',
      planTitle: 'Demo Plan',
      phase: samplePhase(),
      testerEnabled: true,
    });

    expect(evidence!.ok).toBe(false);
    expect(evidence!.error).toContain('simulated agent crash');
    expect(fs.existsSync(capturedWorktree)).toBe(false);
    expect(fs.existsSync(capturedTempDataDir)).toBe(false);
    expect(db.listPlanTesterRuns()).toEqual([]);
    expect(pm.get(startedProcId)?.status).toBe('stopped');
  });

  it('aborts the running turn and cleans up on AbortSignal cancel', async () => {
    const repoDir = await createTempGitRepo();
    const { db, workspaceId } = createDbWithWorkspace(repoDir);
    const pm = new ProcessManager();
    processManagers.push(pm);
    const controller = new AbortController();

    let capturedWorktree = '';
    let capturedTempDataDir = '';
    let startedProcId = '';
    const abortTurn = vi.fn();

    const host: PlanTesterHost = {
      createSession: async (input) => {
        capturedWorktree = input.worktreePath;
        return { id: 'sess_cancel' };
      },
      startTurn: async (_sessionId, _message, options) => {
        capturedTempDataDir = options?.env?.LOCAL_CODE_HOME ?? '';
        startedProcId = pm.start({
          workspacePath: capturedWorktree,
          cwd: capturedWorktree,
          command: 'node -e "setInterval(() => {}, 1000)"',
        }).id;
      },
      abortTurn,
      waitForTurn: async () => {
        setTimeout(() => controller.abort(), 20);
        return new Promise(() => {});
      },
      stopProcessesInPath: createProcessStopper(pm),
    };

    const evidence = await runPhaseTester({
      db,
      host,
      workspaceId,
      slug: 'demo',
      reviewId: 'rev_cancel',
      planTitle: 'Demo Plan',
      phase: samplePhase(),
      testerEnabled: true,
      signal: controller.signal,
    });

    expect(evidence!.ok).toBe(false);
    expect(evidence!.timedOut).toBe(false);
    expect(evidence!.error).toBe('Cancelled');
    expect(abortTurn).toHaveBeenCalledWith('sess_cancel');
    expect(fs.existsSync(capturedWorktree)).toBe(false);
    expect(fs.existsSync(capturedTempDataDir)).toBe(false);
    expect(db.listPlanTesterRuns()).toEqual([]);
    expect(pm.get(startedProcId)?.status).toBe('stopped');
  });

  it('aborts and cleans up on timeout', async () => {
    const repoDir = await createTempGitRepo();
    const { db, workspaceId } = createDbWithWorkspace(repoDir);
    const abortTurn = vi.fn();
    let capturedWorktree = '';
    let capturedTempDataDir = '';

    const host: PlanTesterHost = {
      createSession: async (input) => {
        capturedWorktree = input.worktreePath;
        return { id: 'sess_timeout' };
      },
      startTurn: async (_sessionId, _message, options) => {
        capturedTempDataDir = options?.env?.LOCAL_CODE_HOME ?? '';
      },
      abortTurn,
      waitForTurn: async () => new Promise(() => {}),
      stopProcessesInPath: vi.fn(),
    };

    const evidence = await runPhaseTester({
      db,
      host,
      workspaceId,
      slug: 'demo',
      reviewId: 'rev_timeout',
      planTitle: 'Demo Plan',
      phase: samplePhase(),
      testerEnabled: true,
      timeoutMs: 1_000,
    });

    expect(evidence!.ok).toBe(false);
    expect(evidence!.timedOut).toBe(true);
    expect(abortTurn).toHaveBeenCalledWith('sess_timeout');
    expect(fs.existsSync(capturedWorktree)).toBe(false);
    expect(fs.existsSync(capturedTempDataDir)).toBe(false);
    expect(db.listPlanTesterRuns()).toEqual([]);
  });

  it('cleanupOrphanedPlanTesters recovers leftover worktrees, temp dirs, processes, and missing entries', async () => {
    const repoDir = await createTempGitRepo();
    const { db, workspaceId } = createDbWithWorkspace(repoDir);
    const pm = new ProcessManager();
    processManagers.push(pm);

    const orphanWorktree = path.join(process.env.LOCAL_CODE_HOME!, 'worktrees', 'plan-tester-orphan1');
    await fsPromises.mkdir(path.dirname(orphanWorktree), { recursive: true });
    await runGit(['worktree', 'add', '--detach', orphanWorktree, 'HEAD'], { cwd: repoDir });
    const orphanTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticdeck-plan-tester-orphan-'));
    const orphanProc = pm.start({
      workspacePath: orphanWorktree,
      cwd: orphanWorktree,
      command: 'node -e "setInterval(() => {}, 1000)"',
    });

    db.insertPlanTesterRun({
      id: 'orphan1',
      workspaceId,
      reviewId: 'rev_old',
      worktreePath: orphanWorktree,
      tempDataDir: orphanTempDir,
      branchName: '',
      createdAt: Date.now() - 10_000,
    });

    // Also insert a stale entry whose paths are already deleted.
    db.insertPlanTesterRun({
      id: 'orphan2',
      workspaceId,
      reviewId: 'rev_gone',
      worktreePath: path.join(process.env.LOCAL_CODE_HOME!, 'worktrees', 'plan-tester-gone'),
      tempDataDir: path.join(os.tmpdir(), 'agenticdeck-plan-tester-gone-xyz'),
      branchName: '',
      createdAt: Date.now() - 5_000,
    });

    const cleaned = await cleanupOrphanedPlanTesters(db, {
      stopProcessesInPath: createProcessStopper(pm),
    });

    expect(cleaned).toBe(2);
    expect(db.listPlanTesterRuns()).toEqual([]);
    expect(fs.existsSync(orphanWorktree)).toBe(false);
    expect(fs.existsSync(orphanTempDir)).toBe(false);
    expect(pm.get(orphanProc.id)?.status).toBe('stopped');

    const { stdout: statusOut } = await runGit(['status', '--porcelain'], { cwd: repoDir });
    expect(statusOut.trim()).toBe('');
    expect(await listBranches(repoDir)).toEqual(['main']);
    const { stdout: wtList } = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoDir });
    expect(wtList).not.toContain('plan-tester-orphan1');
  });
});
