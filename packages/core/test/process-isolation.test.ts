import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  activeScopeCount,
  canUseSystemdScope,
  cleanupAllScopes,
  cleanupScopesForPath,
  runCommandTool,
  spawnIsolatedProcess,
} from '../src/index.js';
import { runCliProcess } from '../src/providers/cli-process.js';

function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitForDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

/** Node script that spawns a detached grandchild (new session, unref'd), prints its PID as JSON, then exits or waits. */
function detachedGrandchildScript(mode: 'exit' | 'hang', ignoreSigterm = false): string {
  const gcCode = ignoreSigterm
    ? `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`
    : `setInterval(() => {}, 1000);`;
  const afterSpawn = mode === 'exit' ? `process.exit(0);` : `setInterval(() => {}, 1000);`;
  return `
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcCode)}], {
      detached: true,
      stdio: 'ignore',
    });
    gc.unref();
    process.stdout.write(JSON.stringify({ grandchildPid: gc.pid, childPid: process.pid }) + '\\n');
    ${afterSpawn}
  `;
}

describe('process-isolation (orphan descendant cleanup)', () => {
  const extraPidsToClean: number[] = [];

  afterEach(async () => {
    await cleanupAllScopes({ immediate: true });
    for (const pid of extraPidsToClean.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
    }
  });

  it('preserves native ENOENT rejection for a missing binary even when systemd scope is available', async () => {
    const missing = path.join(os.tmpdir(), `agenticdeck-missing-bin-${Date.now()}`);
    await expect(
      runCliProcess({
        binary: missing,
        args: [],
        cwd: os.tmpdir(),
        env: process.env,
        onJson: () => {},
      })
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('kills a detached grandchild when runCliProcess finishes normally without touching unrelated processes', async () => {
    const hasScope = await canUseSystemdScope();
    if (!hasScope) return; // Cgroup isolation for double-forked / setsid orphans requires Linux systemd user scope

    // Start an unrelated process outside the turn scope to confirm it is never touched
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    expect(unrelated.pid).toBeGreaterThan(0);
    extraPidsToClean.push(unrelated.pid!);

    let grandchildPid = 0;
    const result = await runCliProcess({
      binary: process.execPath,
      args: ['-e', detachedGrandchildScript('exit')],
      cwd: os.tmpdir(),
      env: process.env,
      onJson: (event) => {
        if (typeof event.grandchildPid === 'number') grandchildPid = event.grandchildPid;
      },
    });

    expect(result.exitCode).toBe(0);
    expect(grandchildPid).toBeGreaterThan(0);
    extraPidsToClean.push(grandchildPid);
    expect(await waitForDead(grandchildPid)).toBe(true);
    expect(isAlive(unrelated.pid!)).toBe(true);
  });

  it('kills both the agent process and a SIGTERM-ignoring detached grandchild when aborted', async () => {
    const hasScope = await canUseSystemdScope();
    if (!hasScope) return;

    const controller = new AbortController();
    let childPid = 0;
    let grandchildPid = 0;

    const result = await runCliProcess({
      binary: process.execPath,
      args: ['-e', detachedGrandchildScript('hang', true)],
      cwd: os.tmpdir(),
      env: process.env,
      signal: controller.signal,
      onJson: (event) => {
        if (typeof event.childPid === 'number') childPid = event.childPid;
        if (typeof event.grandchildPid === 'number') {
          grandchildPid = event.grandchildPid;
          extraPidsToClean.push(grandchildPid);
          controller.abort();
        }
      },
    });

    expect(result.aborted).toBe(true);
    expect(childPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);
    expect(await waitForDead(childPid)).toBe(true);
    expect(await waitForDead(grandchildPid)).toBe(true);
  });

  it('kills child and grandchild in POSIX process-group fallback mode (without systemd scope)', async () => {
    if (process.platform === 'win32') return;

    const script = `
      const { spawn } = require('node:child_process');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(JSON.stringify({ grandchildPid: gc.pid, childPid: process.pid }) + '\\n');
      setInterval(() => {}, 1000);
    `;
    const isolated = await spawnIsolatedProcess(process.execPath, ['-e', script], {
      cwd: os.tmpdir(),
      env: process.env,
      useSystemdScope: false,
      label: 'AgenticDeck fallback test',
      scopePrefix: 'fallback',
    });

    expect(isolated.scopeUnit).toBeNull();

    const { childPid, grandchildPid } = await new Promise<{ childPid: number; grandchildPid: number }>(
      (resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Timed out waiting for child output')), 5000);
        isolated.child.stdout?.on('data', (chunk) => {
          buf += String(chunk);
          const line = buf.split('\n')[0]?.trim();
          if (line && line.startsWith('{') && line.endsWith('}')) {
            clearTimeout(timer);
            resolve(JSON.parse(line) as { childPid: number; grandchildPid: number });
          }
        });
      }
    );

    extraPidsToClean.push(childPid, grandchildPid);
    expect(isAlive(childPid)).toBe(true);
    expect(isAlive(grandchildPid)).toBe(true);

    await isolated.terminateTree({ graceMs: 500 });

    expect(await waitForDead(childPid)).toBe(true);
    expect(await waitForDead(grandchildPid)).toBe(true);
  });

  it('cleans up only scopes inside the target worktree path on cleanupScopesForPath', async () => {
    const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-scope-a-'));
    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-scope-b-'));
    try {
      const isoA = await spawnIsolatedProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: dirA,
        env: process.env,
        scopePrefix: 'wta',
      });
      const isoB = await spawnIsolatedProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: dirB,
        env: process.env,
        scopePrefix: 'wtb',
      });

      const pidA = isoA.child.pid!;
      const pidB = isoB.child.pid!;
      extraPidsToClean.push(pidA, pidB);

      expect(activeScopeCount()).toBeGreaterThanOrEqual(2);
      expect(isAlive(pidA)).toBe(true);
      expect(isAlive(pidB)).toBe(true);

      await cleanupScopesForPath(dirA, { graceMs: 300 });

      expect(await waitForDead(pidA)).toBe(true);
      expect(isAlive(pidB)).toBe(true);

      await cleanupScopesForPath(dirB, { graceMs: 300 });
      expect(await waitForDead(pidB)).toBe(true);
    } finally {
      await fs.rm(dirA, { recursive: true, force: true });
      await fs.rm(dirB, { recursive: true, force: true });
    }
  });

  it('reaps detached grandchildren spawned by run_command shell tool when the command exits', async () => {
    const hasScope = await canUseSystemdScope();
    if (!hasScope) return;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-shell-scope-'));
    const pidFile = path.join(tmpDir, 'gc.pid');
    const scriptFile = path.join(tmpDir, 'spawn-gc.cjs');
    try {
      await fs.writeFile(
        scriptFile,
        `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
gc.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
`,
        'utf8'
      );
      const res = await runCommandTool.execute(
        { command: `"${process.execPath}" "${scriptFile}"`, timeout_ms: 10_000 },
        { workspacePath: tmpDir },
        'tc-1'
      );
      expect(res.isError).toBe(false);
      const gcPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      expect(gcPid).toBeGreaterThan(0);
      extraPidsToClean.push(gcPid);
      expect(await waitForDead(gcPid)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
