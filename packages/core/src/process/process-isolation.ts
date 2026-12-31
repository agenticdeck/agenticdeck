import { execFile, spawn, type ChildProcess, type SpawnOptions, type StdioOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canUseSystemdScope } from '../native/systemd-scope.js';
import { withFlatpakShimEnv } from './flatpak-shim.js';

export interface IsolatedSpawnOptions {
  /** Human-readable description for Linux systemd transient scopes. */
  label?: string;
  /** Short alphanumeric prefix for Linux transient scope unit names (default: 'turn'). */
  scopePrefix?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  /** Execute `command` through the platform shell (like `spawn(cmd, { shell: true })`). */
  shell?: boolean;
  /** Override platform detection (for tests). */
  platform?: NodeJS.Platform;
  /** Override systemd-run availability (for tests). */
  useSystemdScope?: boolean;
  /** Disable the Linux `flatpak` PATH shim (default: true on Linux when flatpak is installed). */
  useFlatpakShim?: boolean;
  /** Optional cleanup hook invoked when the process tree is terminated (e.g. removing a sandbox container). */
  onTerminate?: () => Promise<void> | void;
}

export interface TerminateOptions {
  /** Grace period between SIGTERM and SIGKILL in milliseconds (default: 1500). */
  graceMs?: number;
  /** Skip SIGTERM and send SIGKILL immediately. */
  immediate?: boolean;
}

export interface IsolatedProcess {
  readonly child: ChildProcess;
  /** Transient systemd user scope unit name on Linux, or null when using fallback isolation. */
  readonly scopeUnit: string | null;
  /** Terminates the child and all descendants (SIGTERM -> SIGKILL). Never throws. */
  terminateTree(options?: TerminateOptions): Promise<void>;
  /** Cleans up any surviving descendants after the main child exits. Fast no-op when none remain. */
  cleanupSurvivors(options?: { graceMs?: number }): Promise<void>;
  /** Best-effort synchronous signal to the process group / scope (for abort handlers). */
  signalTreeSync(signal: 'SIGTERM' | 'SIGKILL'): void;
}

interface TrackedScope {
  cwd: string;
  handle: IsolatedProcess;
}

const activeScopes = new Set<TrackedScope>();

function normalizePath(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathSameOrInside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

/** Returns the number of currently tracked isolated process scopes (for diagnostics/tests). */
export function activeScopeCount(): number {
  return activeScopes.size;
}

/**
 * Terminates all tracked isolated process scopes whose working directory is `targetPath`
 * or inside it (used during worktree/session/workspace teardown).
 */
export async function cleanupScopesForPath(
  targetPath: string,
  options: TerminateOptions = { graceMs: 1000 }
): Promise<void> {
  const root = normalizePath(targetPath);
  const matching = Array.from(activeScopes).filter((entry) => isPathSameOrInside(entry.cwd, root));
  if (matching.length === 0) return;
  await Promise.allSettled(matching.map((entry) => entry.handle.terminateTree(options)));
}

/** Terminates all tracked isolated process scopes (used during daemon shutdown). */
export async function cleanupAllScopes(options: TerminateOptions = { graceMs: 1000 }): Promise<void> {
  const all = Array.from(activeScopes);
  if (all.length === 0) return;
  await Promise.allSettled(all.map((entry) => entry.handle.terminateTree(options)));
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether a non-shell executable can be resolved on POSIX before wrapping it in
 * `systemd-run`. If not found, callers fall back to direct `spawn` so Node emits the native ENOENT.
 */
function canResolvePosixBinary(command: string, env?: NodeJS.ProcessEnv): boolean {
  if (command.includes('/')) return isExecutableFile(command);
  const pathEnv = env?.PATH ?? process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(path.join(dir, command))) return true;
  }
  return false;
}

function execFileOk(cmd: string, args: string[], timeout = 2500): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err) => resolve(!err));
  });
}

function execFileStdout(cmd: string, args: string[], timeout = 2500): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout);
    });
  });
}

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists even if we cannot signal it
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function signalPid(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (pid <= 0) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited or inaccessible
  }
}

function signalProcessGroup(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (pgid <= 0) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    // Already exited or inaccessible
  }
}

/** Reads `/proc` on Linux to collect all descendant PIDs of `rootPid` (bottom-up). */
function listLinuxDescendants(rootPid: number): number[] {
  const childrenByParent = new Map<number, number[]>();
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      // Format: "<pid> (<comm>) <state> <ppid> ..." — comm can contain spaces/parens, so find last ')'
      const rparen = stat.lastIndexOf(')');
      if (rparen === -1) continue;
      const fields = stat.slice(rparen + 2).split(' ');
      const ppid = Number(fields[1]);
      if (Number.isFinite(ppid) && ppid > 0) {
        const list = childrenByParent.get(ppid);
        if (list) list.push(pid);
        else childrenByParent.set(ppid, [pid]);
      }
    } catch {
      // Process exited while scanning
    }
  }
  return collectDescendants(rootPid, childrenByParent);
}

/** Uses `ps -Ao pid=,ppid=` on macOS/BSD to collect all descendant PIDs of `rootPid`. */
async function listPsDescendants(rootPid: number): Promise<number[]> {
  const out = await execFileStdout('ps', ['-Ao', 'pid=,ppid=']);
  if (!out) return [];
  const childrenByParent = new Map<number, number[]>();
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (Number.isFinite(pid) && Number.isFinite(ppid) && pid > 0 && ppid > 0) {
      const list = childrenByParent.get(ppid);
      if (list) list.push(pid);
      else childrenByParent.set(ppid, [pid]);
    }
  }
  return collectDescendants(rootPid, childrenByParent);
}

function collectDescendants(rootPid: number, childrenByParent: Map<number, number[]>): number[] {
  const result: number[] = [];
  const visited = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const kids = childrenByParent.get(current);
    if (!kids) continue;
    for (const kid of kids) {
      if (visited.has(kid)) continue;
      visited.add(kid);
      result.push(kid);
      queue.push(kid);
    }
  }
  // Return deepest descendants first so children are signalled before parents
  return result.reverse();
}

async function listDescendants(rootPid: number, platform: NodeJS.Platform): Promise<number[]> {
  if (rootPid <= 0) return [];
  if (platform === 'linux') return listLinuxDescendants(rootPid);
  if (platform === 'darwin') return listPsDescendants(rootPid);
  return [];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

async function waitUntilGone(checkAlive: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (!(await checkAlive())) return true;
    await delay(Math.min(75, Math.max(10, deadline - Date.now())));
  }
  return !(await checkAlive());
}

/**
 * Spawns a process inside an isolated process tree / cgroup so that when a turn finishes,
 * is aborted, or its worktree is torn down, all descendants (including `flatpak`/`bwrap`
 * or double-forked grandchildren on Linux) are reliably terminated.
 */
export async function spawnIsolatedProcess(
  command: string,
  args: string[],
  options: IsolatedSpawnOptions
): Promise<IsolatedProcess> {
  const platform = options.platform ?? process.platform;
  const label = options.label ?? 'AgenticDeck agent process';
  const safePrefix = (options.scopePrefix ?? 'turn').replace(/[^a-zA-Z0-9_-]/g, '') || 'turn';

  const spawnEnv =
    options.useFlatpakShim === false ? options.env : withFlatpakShimEnv(options.env, { platform });

  const canScope =
    options.useSystemdScope !== undefined ? options.useSystemdScope : await canUseSystemdScope(platform);
  const shouldWrapScope =
    platform === 'linux' && canScope && (options.shell ? true : canResolvePosixBinary(command, spawnEnv));

  let scopeUnit: string | null = null;
  let spawnCmd: string;
  let spawnArgs: string[];
  let spawnShell = false;

  if (shouldWrapScope) {
    scopeUnit = `agenticdeck-${safePrefix}-${crypto.randomUUID().slice(0, 12)}.scope`;
    const innerCmd = options.shell ? '/bin/sh' : command;
    const innerArgs = options.shell ? ['-c', command] : args;
    spawnCmd = 'systemd-run';
    spawnArgs = [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${scopeUnit}`,
      `--description=${label}`,
      '--',
      innerCmd,
      ...innerArgs,
    ];
  } else if (options.shell) {
    spawnCmd = command;
    spawnArgs = [];
    spawnShell = true;
  } else {
    spawnCmd = command;
    spawnArgs = args;
  }

  const spawnOpts: SpawnOptions = {
    cwd: options.cwd,
    env: spawnEnv,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: spawnShell,
    // Own process group/session on POSIX so kill(-pid) stops the whole tree even without systemd
    detached: platform !== 'win32',
  };

  const child = spawnShell ? spawn(spawnCmd, spawnOpts) : spawn(spawnCmd, spawnArgs, spawnOpts);

  let tracked: TrackedScope | null = null;
  const unregister = () => {
    if (tracked) {
      activeScopes.delete(tracked);
      tracked = null;
    }
  };

  const runTerminateHook = (): Promise<void> => {
    if (!options.onTerminate) return Promise.resolve();
    try {
      return Promise.resolve(options.onTerminate()).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  };

  const signalTreeSync = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    void runTerminateHook();
    const pid = child.pid;
    if (platform === 'win32') {
      // shortcut: Windows uses taskkill /T /F because core has no native Win32 addon for Job Objects;
      // upgrade to a Win32 Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE if a native helper is added.
      if (pid) {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited
      }
      return;
    }

    if (scopeUnit) {
      execFile(
        'systemctl',
        ['--user', 'kill', '--kill-who=all', `--signal=${signal}`, scopeUnit],
        { timeout: 3000 },
        () => {}
      );
    }
    if (pid) {
      signalProcessGroup(pid, signal);
      signalPid(pid, signal);
    }
  };

  const terminateTree = async (opts: TerminateOptions = {}): Promise<void> => {
    const graceMs = opts.graceMs ?? 1500;
    const immediate = opts.immediate ?? false;
    const pid = child.pid;
    const hookPromise = runTerminateHook();

    try {
      if (platform === 'win32') {
        if (pid) {
          await execFileOk('taskkill', ['/pid', String(pid), '/T', '/F'], 3000);
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited
        }
        return;
      }

      if (scopeUnit) {
        const unit = scopeUnit;
        if (!immediate) {
          const signalled = await execFileOk(
            'systemctl',
            ['--user', 'kill', '--kill-who=all', '--signal=SIGTERM', unit],
            3000
          );
          if (pid) signalProcessGroup(pid, 'SIGTERM');
          if (!signalled && !(await execFileOk('systemctl', ['--user', 'is-active', '--quiet', unit], 2000))) {
            // Scope is already gone and collected
            return;
          }
          const gone = await waitUntilGone(
            () => execFileOk('systemctl', ['--user', 'is-active', '--quiet', unit], 2000),
            graceMs
          );
          if (gone) return;
        }
        await execFileOk('systemctl', ['--user', 'kill', '--kill-who=all', '--signal=SIGKILL', unit], 3000);
        if (pid) {
          signalProcessGroup(pid, 'SIGKILL');
          signalPid(pid, 'SIGKILL');
        }
        return;
      }

      // POSIX fallback (Linux without systemd user bus, or macOS): walk descendants + process group
      if (!pid) return;
      const initialDescendants = await listDescendants(pid, platform);
      const isAnyAlive = async () => {
        if (isProcessGroupAlive(pid) || isPidAlive(pid)) return true;
        return initialDescendants.some((d) => isPidAlive(d));
      };

      if (!immediate) {
        signalProcessGroup(pid, 'SIGTERM');
        for (const d of initialDescendants) signalPid(d, 'SIGTERM');
        signalPid(pid, 'SIGTERM');
        if (await waitUntilGone(isAnyAlive, graceMs)) return;
      }

      const remaining = new Set<number>([...initialDescendants, ...(await listDescendants(pid, platform))]);
      signalProcessGroup(pid, 'SIGKILL');
      for (const d of remaining) signalPid(d, 'SIGKILL');
      signalPid(pid, 'SIGKILL');
    } finally {
      await hookPromise;
      unregister();
    }
  };

  const cleanupSurvivors = async (opts: { graceMs?: number } = {}): Promise<void> => {
    const graceMs = opts.graceMs ?? 1000;
    const pid = child.pid;

    try {
      if (platform === 'win32') {
        if (pid && isPidAlive(pid)) {
          await terminateTree({ immediate: true });
        }
        return;
      }

      if (scopeUnit) {
        const active = await execFileOk('systemctl', ['--user', 'is-active', '--quiet', scopeUnit], 2000);
        if (!active) return;
        await terminateTree({ graceMs });
        return;
      }

      if (!pid) return;
      const descendants = await listDescendants(pid, platform);
      const hasSurvivors = isProcessGroupAlive(pid) || isPidAlive(pid) || descendants.length > 0;
      if (!hasSurvivors) return;
      await terminateTree({ graceMs });
    } finally {
      unregister();
    }
  };

  const handle: IsolatedProcess = {
    child,
    scopeUnit,
    terminateTree,
    cleanupSurvivors,
    signalTreeSync,
  };

  if (child.pid !== undefined) {
    tracked = { cwd: normalizePath(options.cwd, platform), handle };
    activeScopes.add(tracked);
  } else {
    child.once('spawn', () => {
      if (!tracked && child.pid !== undefined) {
        tracked = { cwd: normalizePath(options.cwd, platform), handle };
        activeScopes.add(tracked);
      }
    });
    child.once('error', () => unregister());
  }

  return handle;
}
