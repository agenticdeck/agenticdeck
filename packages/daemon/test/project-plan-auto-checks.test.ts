import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PHASE_REVIEW_AUTO_OUTPUT_LIMIT,
  SandboxUnavailableError,
  type AutoCheckResult,
  type ProjectPlanCheck,
  type SandboxConfig,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  approvePlanAutoCommands,
  findUnapprovedAutoChecks,
  hashPlanCommand,
  runPhaseAutoChecks,
  UnapprovedPlanCommandsError,
  UntrustedWorkspaceError,
  type AutoCheckCommandRunnerOptions,
} from '../src/runtime/project-plan-auto-checks.js';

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

async function setupWorkspace(options: {
  trusted?: boolean;
  baselineSafetyEnabled?: boolean;
  sandboxMode?: 'off' | 'bwrap' | 'container';
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-auto-checks-'));
  dirs.push(dir);
  const db = new LocalCodeDatabase(':memory:');
  dbs.push(db);
  const ws = db.createOrOpenWorkspace(dir);
  db.updateWorkspaceSecurity(ws.id, {
    trusted: options.trusted ?? true,
    baselineSafetyEnabled: options.baselineSafetyEnabled ?? true,
    ...(options.sandboxMode ? { sandboxMode: options.sandboxMode } : {}),
  });
  return { db, dir, workspaceId: ws.id };
}

function autoCheck(id: string, command: string, line = 1): ProjectPlanCheck {
  return {
    id,
    kind: 'auto',
    blocking: false,
    text: `\`${command}\``,
    command,
    line,
  };
}

function reviewCheck(id: string, line = 1): ProjectPlanCheck {
  return {
    id,
    kind: 'review',
    blocking: false,
    text: 'Check code.',
    line,
  };
}

describe('project-plan-auto-checks (Phase 17a)', () => {
  it('flags added and edited auto commands until their exact hash is approved', async () => {
    const { db, workspaceId } = await setupWorkspace();
    const checks = [
      autoCheck('P1-C1', 'pnpm typecheck'),
      autoCheck('P1-C2', 'pnpm test'),
      reviewCheck('P1-C3'),
    ];

    expect(findUnapprovedAutoChecks(db, workspaceId, 'demo', checks, 'P1')).toEqual([
      {
        checkId: 'P1-C1',
        command: 'pnpm typecheck',
        commandHash: hashPlanCommand('pnpm typecheck'),
        phaseId: 'P1',
      },
      {
        checkId: 'P1-C2',
        command: 'pnpm test',
        commandHash: hashPlanCommand('pnpm test'),
        phaseId: 'P1',
      },
    ]);

    approvePlanAutoCommands(db, workspaceId, 'demo', ['pnpm typecheck']);
    expect(findUnapprovedAutoChecks(db, workspaceId, 'demo', checks)).toEqual([
      {
        checkId: 'P1-C2',
        command: 'pnpm test',
        commandHash: hashPlanCommand('pnpm test'),
      },
    ]);

    // Exact match: trailing whitespace invalidates approval just like @local-code/core hashPlanCommand.
    const edited = [autoCheck('P1-C1', 'pnpm typecheck '), autoCheck('P1-C2', 'pnpm test --run')];
    expect(findUnapprovedAutoChecks(db, workspaceId, 'demo', edited).map((u) => u.checkId)).toEqual([
      'P1-C1',
      'P1-C2',
    ]);
  });

  it('refuses untrusted workspaces without probing sandbox or running commands', async () => {
    const { db, workspaceId } = await setupWorkspace({ trusted: false });
    approvePlanAutoCommands(db, workspaceId, 'demo', ['echo ok']);
    const getReadyWorkspaceSandbox = vi.fn(async () => undefined);
    const commandRunner = vi.fn();

    await expect(
      runPhaseAutoChecks({
        db,
        host: { getReadyWorkspaceSandbox },
        workspaceId,
        slug: 'demo',
        checks: [autoCheck('P1-C1', 'echo ok')],
        commandRunner,
      })
    ).rejects.toThrow(UntrustedWorkspaceError);

    expect(getReadyWorkspaceSandbox).not.toHaveBeenCalled();
    expect(commandRunner).not.toHaveBeenCalled();
  });

  it('blocks execution when any auto command is edited or unapproved', async () => {
    const { db, workspaceId } = await setupWorkspace();
    approvePlanAutoCommands(db, workspaceId, 'demo', ['echo one']);
    const getReadyWorkspaceSandbox = vi.fn(async () => undefined);
    const commandRunner = vi.fn();

    let caught: unknown;
    try {
      await runPhaseAutoChecks({
        db,
        host: { getReadyWorkspaceSandbox },
        workspaceId,
        slug: 'demo',
        phaseId: 'P1',
        checks: [autoCheck('P1-C1', 'echo one'), autoCheck('P1-C2', 'echo one && echo two')],
        commandRunner,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UnapprovedPlanCommandsError);
    expect((caught as UnapprovedPlanCommandsError).unapproved.map((u) => u.checkId)).toEqual([
      'P1-C2',
    ]);
    expect(getReadyWorkspaceSandbox).not.toHaveBeenCalled();
    expect(commandRunner).not.toHaveBeenCalled();
  });

  it('enforces custom deny permission rules and baseline safety without running the shell', async () => {
    const { db, workspaceId } = await setupWorkspace({ baselineSafetyEnabled: true });
    db.setPermissionRules(workspaceId, [
      {
        id: 'rule_deny_deploy',
        kind: 'command',
        action: 'deny',
        pattern: 'pnpm deploy*',
        createdAt: Date.now(),
      },
    ]);

    const checks = [
      autoCheck('P1-C1', 'pnpm deploy prod'),
      autoCheck('P1-C2', 'rm -rf /'),
      autoCheck('P1-C3', 'echo safe'),
    ];
    approvePlanAutoCommands(
      db,
      workspaceId,
      'demo',
      checks.map((c) => c.command!)
    );

    const commandRunner = vi.fn(async (_cmd: string, _cwd: string, opts?: AutoCheckCommandRunnerOptions) => {
      expect(opts?.envHygiene).toBe(true);
      return { ok: true, exitCode: 0, output: 'safe', timedOut: false };
    });

    const completed: AutoCheckResult[] = [];
    const results = await runPhaseAutoChecks({
      db,
      host: { getReadyWorkspaceSandbox: async () => undefined },
      workspaceId,
      slug: 'demo',
      checks,
      commandRunner,
      onCheckComplete: (res) => {
        completed.push(res);
      },
    });

    expect(commandRunner).toHaveBeenCalledTimes(1);
    expect(commandRunner).toHaveBeenCalledWith(
      'echo safe',
      expect.any(String),
      expect.objectContaining({ envHygiene: true })
    );

    expect(results).toHaveLength(3);
    expect(completed).toHaveLength(3);

    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.deniedByRule).toBe(true);
    expect(results[0]!.exitCode).toBeNull();
    expect(results[0]!.output).toContain('permission rule');

    expect(results[1]!.ok).toBe(false);
    expect(results[1]!.deniedByRule).toBe(true);
    expect(results[1]!.output).toContain('baseline safety');

    expect(results[2]!.ok).toBe(true);
    expect(results[2]!.deniedByRule).toBe(false);
  });

  it('respects workspace baselineSafetyEnabled: false', async () => {
    const { db, workspaceId } = await setupWorkspace({ baselineSafetyEnabled: false });
    approvePlanAutoCommands(db, workspaceId, 'demo', ['rm -rf /']);
    const commandRunner = vi.fn(async () => ({
      ok: true,
      exitCode: 0,
      output: 'mocked',
      timedOut: false,
    }));

    const results = await runPhaseAutoChecks({
      db,
      host: { getReadyWorkspaceSandbox: async () => undefined },
      workspaceId,
      slug: 'demo',
      checks: [autoCheck('P1-C1', 'rm -rf /')],
      commandRunner,
    });

    expect(commandRunner).toHaveBeenCalledTimes(1);
    expect(results[0]!.deniedByRule).toBe(false);
    expect(results[0]!.ok).toBe(true);
  });

  it('fails closed when the workspace sandbox is unavailable', async () => {
    const { db, workspaceId } = await setupWorkspace({ sandboxMode: 'bwrap' });
    approvePlanAutoCommands(db, workspaceId, 'demo', ['echo hi']);
    const commandRunner = vi.fn();

    await expect(
      runPhaseAutoChecks({
        db,
        host: {
          getReadyWorkspaceSandbox: async () => {
            throw new SandboxUnavailableError('bwrap', 'bwrap is missing');
          },
        },
        workspaceId,
        slug: 'demo',
        checks: [autoCheck('P1-C1', 'echo hi')],
        commandRunner,
      })
    ).rejects.toThrow(SandboxUnavailableError);

    expect(commandRunner).not.toHaveBeenCalled();
  });

  it('forwards resolved sandbox config and bounds output to PHASE_REVIEW_AUTO_OUTPUT_LIMIT', async () => {
    const { db, workspaceId } = await setupWorkspace({ sandboxMode: 'bwrap' });
    approvePlanAutoCommands(db, workspaceId, 'demo', ['echo big']);
    const sandbox: SandboxConfig = { mode: 'bwrap', allowNetwork: false };
    const huge = 'x'.repeat(PHASE_REVIEW_AUTO_OUTPUT_LIMIT + 2_500);

    const commandRunner = vi.fn(async (_cmd: string, _cwd: string, opts?: AutoCheckCommandRunnerOptions) => {
      expect(opts?.sandbox).toEqual(sandbox);
      return { ok: false, exitCode: 1, output: huge, timedOut: false };
    });

    const results = await runPhaseAutoChecks({
      db,
      host: { getReadyWorkspaceSandbox: async () => sandbox },
      workspaceId,
      slug: 'demo',
      checks: [autoCheck('P1-C1', 'echo big')],
      commandRunner,
    });

    expect(results[0]!.output.length).toBeLessThanOrEqual(PHASE_REVIEW_AUTO_OUTPUT_LIMIT);
    expect(results[0]!.output).toContain('[output cut after');
  });

  it('enforces timeout with the real runVerifyCommand runner', async () => {
    const { db, workspaceId } = await setupWorkspace();
    const slowCmd = 'node -e "setTimeout(() => {}, 10000)"';
    approvePlanAutoCommands(db, workspaceId, 'demo', [slowCmd]);

    const results = await runPhaseAutoChecks({
      db,
      host: { getReadyWorkspaceSandbox: async () => undefined },
      workspaceId,
      slug: 'demo',
      checks: [autoCheck('P1-C1', slowCmd)],
      timeoutMs: 1_000,
    });

    expect(results[0]!.ok).toBe(false);
    expect(results[0]!.timedOut).toBe(true);
  });

  it('stops cleanly on AbortSignal without persisting the aborted check or launching later checks', async () => {
    const { db, workspaceId } = await setupWorkspace();
    const checks = [autoCheck('P1-C1', 'echo first'), autoCheck('P1-C2', 'echo second')];
    approvePlanAutoCommands(
      db,
      workspaceId,
      'demo',
      checks.map((c) => c.command!)
    );

    const controller = new AbortController();
    const onCheckComplete = vi.fn();
    const commandRunner = vi.fn(async () => {
      controller.abort();
      return { ok: false, exitCode: null, output: 'aborted', timedOut: false };
    });

    await expect(
      runPhaseAutoChecks({
        db,
        host: { getReadyWorkspaceSandbox: async () => undefined },
        workspaceId,
        slug: 'demo',
        checks,
        signal: controller.signal,
        commandRunner,
        onCheckComplete,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(commandRunner).toHaveBeenCalledTimes(1);
    expect(onCheckComplete).not.toHaveBeenCalled();
  });

  it('skips already-completed checks across restart and still re-verifies hashes', async () => {
    const { db, workspaceId } = await setupWorkspace();
    const checks = [autoCheck('P1-C1', 'echo one'), autoCheck('P1-C2', 'echo two')];
    approvePlanAutoCommands(
      db,
      workspaceId,
      'demo',
      checks.map((c) => c.command!)
    );

    const priorResult: AutoCheckResult = {
      checkId: 'P1-C1',
      command: 'echo one',
      commandHash: hashPlanCommand('echo one'),
      ok: true,
      exitCode: 0,
      output: 'cached',
      timedOut: false,
      deniedByRule: false,
      durationMs: 12,
      finishedAt: 1000,
    };

    const persisted: AutoCheckResult[] = [];
    const commandRunner = vi.fn(async (cmd: string) => ({
      ok: true,
      exitCode: 0,
      output: `ran:${cmd}`,
      timedOut: false,
    }));

    const results = await runPhaseAutoChecks({
      db,
      host: { getReadyWorkspaceSandbox: async () => undefined },
      workspaceId,
      slug: 'demo',
      checks,
      existingResults: [priorResult],
      onCheckComplete: (r) => {
        persisted.push(r);
      },
      commandRunner,
    });

    expect(commandRunner).toHaveBeenCalledTimes(1);
    expect(commandRunner).toHaveBeenCalledWith('echo two', expect.any(String), expect.any(Object));
    expect(persisted.map((r) => r.checkId)).toEqual(['P1-C2']);
    expect(results.map((r) => [r.checkId, r.output])).toEqual([
      ['P1-C1', 'cached'],
      ['P1-C2', 'ran:echo two'],
    ]);

    // If all checks are already done, sandbox is not even probed.
    const probe = vi.fn(async () => undefined);
    const doneAgain = await runPhaseAutoChecks({
      db,
      host: { getReadyWorkspaceSandbox: probe },
      workspaceId,
      slug: 'demo',
      checks,
      existingResults: results,
      commandRunner,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(commandRunner).toHaveBeenCalledTimes(1);
    expect(doneAgain).toEqual(results);

    // Editing a previously-run command still blocks execution on restart.
    await expect(
      runPhaseAutoChecks({
        db,
        host: { getReadyWorkspaceSandbox: probe },
        workspaceId,
        slug: 'demo',
        checks: [autoCheck('P1-C1', 'echo tampered'), autoCheck('P1-C2', 'echo two')],
        existingResults: results,
        commandRunner,
      })
    ).rejects.toThrow(UnapprovedPlanCommandsError);
  });
});
