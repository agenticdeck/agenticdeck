import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ContainerRuntime,
  EnvHygieneOptions,
  SandboxAvailability,
  SandboxConfig,
  SandboxMode,
} from '../types/index.js';
import { sanitizeChildEnv } from './env-hygiene.js';

export const DEFAULT_SANDBOX_CONTAINER_IMAGE = 'node:22-slim';

const BWRAP_SYSTEM_RO_MOUNTS = ['/usr', '/bin', '/lib', '/lib64', '/etc'] as const;

export class SandboxUnavailableError extends Error {
  readonly mode: SandboxMode;

  constructor(mode: SandboxMode, message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
    this.mode = mode;
  }
}

export interface WrappedSandboxCommand {
  command: string;
  args: string[];
  /** Host working directory passed to `spawn`. */
  cwd: string;
  /** Optional environment overrides for the spawned sandbox process. */
  envOverrides?: Record<string, string>;
  mode: SandboxMode;
  containerRuntime?: ContainerRuntime;
  /** Generated container name for `mode: 'container'` so stop/timeout can remove it. */
  containerName?: string;
}

export interface DetectSandboxOptions {
  /** Override platform detection (for tests). */
  platform?: NodeJS.Platform;
  /** Override PATH lookup (for tests). */
  env?: NodeJS.ProcessEnv;
  /** Override binary resolution (for tests). */
  resolveBinary?: (binary: string) => string | null;
  /** Override version/probe execution (for tests). */
  execProbe?: (binary: string, args: string[]) => Promise<boolean>;
}

export interface WrapSandboxOptions {
  /** Override platform detection (for tests). */
  platform?: NodeJS.Platform;
  /** Override user home directory (for tests). */
  homeDir?: string;
  /** Override PATH lookup environment (for tests). */
  env?: NodeJS.ProcessEnv;
  /** Override binary resolution (for tests). Return absolute binary path or null if missing. */
  resolveBinary?: (binary: string) => string | null;
  /** Override filesystem existence check for bwrap system mounts (for tests). */
  pathExists?: (p: string) => boolean;
  /** Override POSIX uid for container non-root mapping (for tests). */
  uid?: number | null;
  /** Override POSIX gid for container non-root mapping (for tests). */
  gid?: number | null;
  /** Optional env vars to forward into a container via `-e KEY=VALUE`. */
  forwardEnv?: Record<string, string | undefined>;
  /** Override generated container name for `mode: 'container'` (for tests). */
  containerName?: string;
}

export interface WrapShellCommandOptions extends Omit<WrapSandboxOptions, 'forwardEnv'> {
  /** Base host environment (defaults to `process.env`). */
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * Extra safe environment variables needed by the command (e.g. `{ CI: '1', PAGER: 'cat' }`).
   * Applied to the child env and forwarded into containers via `-e` (host secrets are never forwarded).
   */
  extraEnv?: Record<string, string | undefined>;
  /**
   * Env-hygiene config. Always applied when sandboxed (default `{ profile: 'shell' }`).
   * When sandbox is off, applied only if explicitly enabled so unsandboxed behaviour stays unchanged.
   */
  envHygiene?: EnvHygieneOptions | boolean;
}

export interface PreparedShellCommand {
  command: string;
  args: string[];
  cwd: string;
  shell: boolean;
  env: NodeJS.ProcessEnv;
  mode: SandboxMode;
  containerRuntime?: ContainerRuntime;
  containerName?: string;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** Resolves a binary name against `PATH` on Linux/macOS/Windows. */
export function findBinaryOnPath(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!binary) return null;
  if (binary.includes('/') || (platform === 'win32' && binary.includes('\\'))) {
    return isExecutableFile(binary, platform) ? binary : null;
  }

  const pathEnv = env.PATH ?? env.Path ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  for (const dir of pathEnv.split(delimiter)) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    for (const ext of extensions) {
      const candidate = path.join(trimmedDir, `${binary}${ext}`);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function defaultExecProbe(binary: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: 2500, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

function resolveForPlatform(p: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32' && p.startsWith('/')) {
    return path.posix.resolve(p);
  }
  return path.resolve(p);
}

function joinForPlatform(base: string, seg: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32' && base.startsWith('/')) {
    return path.posix.join(base, seg);
  }
  return path.join(base, seg);
}

function isInsideDir(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string) => {
    const resolved = resolveForPlatform(p, platform).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const c = norm(candidate);
  const r = norm(root);
  if (c === r) return true;
  return c.startsWith(r === '/' ? '/' : `${r}/`);
}

/**
 * If `cwd` is a git worktree (or a subdirectory inside one), returns the external
 * git common/gitdir paths outside `cwd` that must be mounted read-write so `git` works.
 */
export function resolveWorktreeGitDirs(
  cwd: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const resolvedCwd = resolveForPlatform(cwd, platform);
  const pmod = platform !== 'win32' && resolvedCwd.startsWith('/') ? path.posix : path;
  let current = resolvedCwd;

  // Walk up to locate `.git` (file for a worktree, directory for a regular repo)
  for (;;) {
    const dotGit = pmod.join(current, '.git');
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        // Normal repository: `.git` is already inside `current`; if cwd is a subdirectory, mount `.git` if outside cwd
        return isInsideDir(dotGit, resolvedCwd, platform) ? [] : [dotGit];
      }
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (!match?.[1]) return [];
        const gitDir = pmod.resolve(current, match[1].trim());
        const dirs: string[] = [];

        let commonDir: string | null = null;
        try {
          const commonRel = fs.readFileSync(pmod.join(gitDir, 'commondir'), 'utf8').trim();
          if (commonRel) {
            commonDir = pmod.resolve(gitDir, commonRel);
          }
        } catch {
          // Not all worktrees/submodules have commondir
        }

        if (commonDir && !isInsideDir(commonDir, resolvedCwd, platform)) {
          dirs.push(commonDir);
        }
        // Only add gitDir separately if it isn't already covered by cwd or commonDir
        if (
          !isInsideDir(gitDir, resolvedCwd, platform) &&
          (!commonDir || !isInsideDir(gitDir, commonDir, platform))
        ) {
          dirs.push(gitDir);
        }
        return dirs;
      }
    } catch {
      // No `.git` at this level; continue walking up
    }

    const parent = pmod.dirname(current);
    if (parent === current) return [];
    current = parent;
  }
}

/**
 * Probes available OS-level sandboxes on the current machine (`bwrap` on Linux,
 * `docker`/`podman` on Linux/Windows/macOS). Always uses `windowsHide: true`.
 */
export async function detectAvailableSandboxes(
  options: DetectSandboxOptions = {}
): Promise<SandboxAvailability> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const resolveBin = options.resolveBinary ?? ((bin: string) => findBinaryOnPath(bin, env, platform));
  const probe = options.execProbe ?? defaultExecProbe;

  let bwrap: SandboxAvailability['bwrap'];
  if (platform !== 'linux') {
    bwrap = {
      available: false,
      reason: 'Bubblewrap (bwrap) is only supported on Linux.',
    };
  } else {
    const bwrapPath = resolveBin('bwrap');
    if (!bwrapPath) {
      bwrap = {
        available: false,
        reason: 'bwrap was not found on PATH. Install bubblewrap to enable Linux bwrap sandboxing.',
      };
    } else if (await probe(bwrapPath, ['--version'])) {
      bwrap = { available: true, path: bwrapPath };
    } else {
      bwrap = {
        available: false,
        path: bwrapPath,
        reason: 'bwrap was found on PATH but failed its version check.',
      };
    }
  }

  let container: SandboxAvailability['container'] = {
    available: false,
    reason: 'Neither docker nor podman was found on PATH. Install Docker or Podman to enable container sandboxing.',
  };

  for (const runtime of ['docker', 'podman'] as const) {
    const binPath = resolveBin(runtime);
    if (!binPath) continue;
    if (await probe(binPath, ['--version'])) {
      container = { available: true, runtime, path: binPath };
      break;
    }
  }

  return { bwrap, container };
}

function normalizeExtraPaths(
  extraReadOnlyPaths: string[] | undefined,
  platform: NodeJS.Platform
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of extraReadOnlyPaths ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = resolveForPlatform(trimmed, platform);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function isDirectoryOnDisk(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function appendMissingToolDirsToPath(
  basePath: string | undefined,
  extraRoPaths: string[],
  hasDir: (p: string) => boolean,
  platform: NodeJS.Platform
): string | null {
  if (extraRoPaths.length === 0) return null;
  const delim = platform === 'win32' ? ';' : ':';
  const parts = (basePath ?? '').split(delim).filter(Boolean);
  const normalize = (p: string) => {
    const cleaned = p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    return platform === 'win32' ? cleaned.toLowerCase() : cleaned;
  };
  const seen = new Set(parts.map(normalize));
  let changed = false;

  for (const roPath of extraRoPaths) {
    if (seen.has(normalize(roPath))) continue;
    const binDir = joinForPlatform(roPath, 'bin', platform);
    if (hasDir(binDir)) {
      const normBin = normalize(binDir);
      if (!seen.has(normBin)) {
        parts.push(binDir);
        seen.add(normBin);
        changed = true;
      }
    } else {
      parts.push(roPath);
      seen.add(normalize(roPath));
      changed = true;
    }
  }

  return changed ? parts.join(delim) : null;
}

/**
 * Wraps a command and argv for the requested sandbox mode.
 * Fails closed with `SandboxUnavailableError` when `mode !== 'off'` and the requested
 * runtime is unavailable — never silently downgrades to unsandboxed execution.
 */
export function wrapCommandForSandbox(
  cmd: string,
  args: string[],
  cwd: string,
  config: SandboxConfig,
  options: WrapSandboxOptions = {}
): WrappedSandboxCommand {
  const platform = options.platform ?? process.platform;
  const resolvedCwd = resolveForPlatform(cwd, platform);
  if (!config || config.mode === 'off') {
    return {
      command: cmd,
      args: [...args],
      cwd: resolvedCwd,
      mode: 'off',
    };
  }

  const env = options.env ?? process.env;
  const resolveBin = options.resolveBinary ?? ((bin: string) => findBinaryOnPath(bin, env, platform));
  const pathExists = options.pathExists ?? ((p: string) => fs.existsSync(p));
  const dirExists = options.pathExists ?? isDirectoryOnDisk;
  const allowNetwork = config.allowNetwork === true;
  const worktreeGitDirs = resolveWorktreeGitDirs(resolvedCwd, platform);
  const extraRoPaths = normalizeExtraPaths(config.extraReadOnlyPaths, platform);

  for (const roPath of extraRoPaths) {
    if (!dirExists(roPath)) {
      throw new SandboxUnavailableError(
        config.mode,
        `Read-only tool folder "${roPath}" no longer exists or is not a folder. Remove or update it in Security & Sandbox settings.`
      );
    }
  }

  if (config.mode === 'bwrap') {
    if (platform !== 'linux') {
      throw new SandboxUnavailableError(
        'bwrap',
        `Sandbox mode "bwrap" is only available on Linux (current platform: ${platform}). Use "container" or set sandbox mode to "off".`
      );
    }

    const bwrapBin = resolveBin('bwrap');
    if (!bwrapBin) {
      throw new SandboxUnavailableError(
        'bwrap',
        'Sandbox mode "bwrap" requires bubblewrap (`bwrap`), which was not found on PATH. Install bubblewrap or switch sandbox mode to "off".'
      );
    }

    const bwrapArgs: string[] = [];

    // 1. Read-only system mounts
    for (const sysDir of BWRAP_SYSTEM_RO_MOUNTS) {
      bwrapArgs.push(pathExists(sysDir) ? '--ro-bind' : '--ro-bind-try', sysDir, sysDir);
    }

    // 2. Virtual filesystems and private /tmp
    bwrapArgs.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');

    // 3. Hide real $HOME secrets with a private tmpfs before mounting cwd on top
    const homeDir = resolveForPlatform(options.homeDir ?? os.homedir(), platform);
    if (homeDir && homeDir !== '/') {
      bwrapArgs.push('--tmpfs', homeDir);
    }

    // 4. Read-write bind for workspace cwd (and git worktree common/git dirs)
    bwrapArgs.push('--bind', resolvedCwd, resolvedCwd);
    for (const gitDir of worktreeGitDirs) {
      bwrapArgs.push('--bind', gitDir, gitDir);
    }

    // 5. Additional explicit read-only paths
    for (const roPath of extraRoPaths) {
      bwrapArgs.push('--ro-bind', roPath, roPath);
    }

    // 6. Working directory, network/PID isolation, and parent-death enforcement
    bwrapArgs.push('--chdir', resolvedCwd);
    if (!allowNetwork) {
      bwrapArgs.push('--unshare-net');
    }
    bwrapArgs.push('--unshare-pid', '--die-with-parent', '--new-session', '--', cmd, ...args);

    const updatedPath = appendMissingToolDirsToPath(env.PATH, extraRoPaths, dirExists, platform);

    return {
      command: bwrapBin,
      args: bwrapArgs,
      cwd: resolvedCwd,
      ...(updatedPath !== null ? { envOverrides: { PATH: updatedPath } } : {}),
      mode: 'bwrap',
    };
  }

  if (config.mode === 'container') {
    const preferred: ContainerRuntime[] = config.containerRuntime
      ? [config.containerRuntime]
      : ['docker', 'podman'];

    let chosenRuntime: ContainerRuntime | null = null;
    let runtimeBin: string | null = null;
    for (const rt of preferred) {
      const found = resolveBin(rt);
      if (found) {
        chosenRuntime = rt;
        runtimeBin = found;
        break;
      }
    }

    if (!chosenRuntime || !runtimeBin) {
      const needed = config.containerRuntime ? `\`${config.containerRuntime}\`` : '`docker` or `podman`';
      throw new SandboxUnavailableError(
        'container',
        `Sandbox mode "container" requires ${needed} on PATH, but no container runtime was found. Install Docker or Podman, or switch sandbox mode to "off".`
      );
    }

    const image = config.containerImage?.trim() || DEFAULT_SANDBOX_CONTAINER_IMAGE;
    const containerName =
      options.containerName?.trim() || `agenticdeck-sbx-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const containerArgs: string[] = [
      'run',
      '--rm',
      '-i',
      '--name',
      containerName,
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges',
    ];

    if (!allowNetwork) {
      containerArgs.push('--network=none');
    }

    // Non-root user mapping on POSIX hosts
    if (platform !== 'win32') {
      const uid = options.uid !== undefined ? options.uid : process.getuid?.() ?? null;
      const gid = options.gid !== undefined ? options.gid : process.getgid?.() ?? null;
      if (chosenRuntime === 'podman') {
        containerArgs.push('--userns=keep-id');
      }
      if (typeof uid === 'number' && typeof gid === 'number') {
        containerArgs.push('--user', `${uid}:${gid}`);
      }
    }

    // Mount workspace cwd (same path on POSIX so worktree absolute gitdir references resolve)
    const containerCwd = platform === 'win32' ? '/workspace' : resolvedCwd;
    containerArgs.push('-v', `${resolvedCwd}:${containerCwd}`, '-w', containerCwd);

    // Mount worktree git dirs read-write so git commands work inside the container
    for (const gitDir of worktreeGitDirs) {
      containerArgs.push('-v', `${gitDir}:${gitDir}`);
    }

    // Mount additional read-only host paths
    for (const roPath of extraRoPaths) {
      containerArgs.push('-v', `${roPath}:${roPath}:ro`);
    }

    // Forward only explicitly provided env vars (never leak host secrets)
    if (options.forwardEnv) {
      for (const [key, value] of Object.entries(options.forwardEnv)) {
        if (value === undefined) continue;
        containerArgs.push('-e', `${key}=${value}`);
      }
    }

    containerArgs.push(image, cmd, ...args);

    return {
      command: runtimeBin,
      args: containerArgs,
      cwd: resolvedCwd,
      mode: 'container',
      containerRuntime: chosenRuntime,
      containerName,
    };
  }

  throw new SandboxUnavailableError(
    config.mode,
    `Unsupported sandbox mode "${String(config.mode)}". Supported modes: "off", "bwrap", "container".`
  );
}

/**
 * Shared helper for wrapping a shell command string (`sh -c` inside the sandbox).
 * - With sandbox off: returns `{ shell: true, command, args: [] }` and preserves existing env behaviour.
 * - With sandbox on: sanitizes the child env with `sanitizeChildEnv`, forwards only sanitized `extraEnv`
 *   into containers (never host secrets), and wraps `/bin/sh -c <command>` via `wrapCommandForSandbox`.
 */
export function wrapShellCommandForSandbox(
  shellCommand: string,
  cwd: string,
  sandbox?: SandboxConfig,
  options: WrapShellCommandOptions = {}
): PreparedShellCommand {
  const resolvedCwd = path.resolve(cwd);
  const rawEnv: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
  const definedExtraEnv: Record<string, string> = {};
  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (value === undefined) continue;
      rawEnv[key] = value;
      definedExtraEnv[key] = value;
    }
  }

  if (!sandbox || sandbox.mode === 'off') {
    const applyHygiene =
      options.envHygiene === true ||
      (typeof options.envHygiene === 'object' && options.envHygiene.enabled !== false);
    const env = applyHygiene
      ? sanitizeChildEnv(
          rawEnv,
          typeof options.envHygiene === 'object'
            ? { profile: 'shell', ...options.envHygiene }
            : { profile: 'shell' }
        )
      : rawEnv;
    return {
      command: shellCommand,
      args: [],
      cwd: resolvedCwd,
      shell: true,
      env,
      mode: 'off',
    };
  }

  const hygieneOpts: EnvHygieneOptions =
    typeof options.envHygiene === 'object'
      ? { profile: 'shell', ...options.envHygiene, enabled: true }
      : { profile: 'shell', enabled: true };
  const sanitizedEnv = sanitizeChildEnv(rawEnv, hygieneOpts);

  let forwardEnv: Record<string, string | undefined> | undefined;
  if (sandbox.mode === 'container') {
    const sanitizedExtra = sanitizeChildEnv(definedExtraEnv, hygieneOpts);
    forwardEnv = {};
    for (const [key, value] of Object.entries(sanitizedExtra)) {
      if (value !== undefined) forwardEnv[key] = value;
    }
  }

  const wrapped = wrapCommandForSandbox('/bin/sh', ['-c', shellCommand], resolvedCwd, sandbox, {
    platform: options.platform,
    homeDir: options.homeDir,
    env: options.env ?? sanitizedEnv,
    resolveBinary: options.resolveBinary,
    pathExists: options.pathExists,
    uid: options.uid,
    gid: options.gid,
    containerName: options.containerName,
    ...(forwardEnv ? { forwardEnv } : {}),
  });

  return {
    command: wrapped.command,
    args: wrapped.args,
    cwd: wrapped.cwd,
    shell: false,
    env: wrapped.envOverrides ? { ...sanitizedEnv, ...wrapped.envOverrides } : sanitizedEnv,
    mode: wrapped.mode,
    ...(wrapped.containerRuntime ? { containerRuntime: wrapped.containerRuntime } : {}),
    ...(wrapped.containerName ? { containerName: wrapped.containerName } : {}),
  };
}

/**
 * Force-removes a sandbox container by name (`docker`/`podman rm -f <name>`).
 * Safe to call even if the container has already exited; never throws.
 */
export function removeSandboxContainer(
  runtimeCommand: string,
  containerName: string,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  if (!runtimeCommand || !containerName) return Promise.resolve();
  return new Promise((resolve) => {
    execFile(
      runtimeCommand,
      ['rm', '-f', containerName],
      { timeout: options.timeoutMs ?? 5000, windowsHide: true },
      () => resolve()
    );
  });
}

/** Removes the container associated with a wrapped sandbox command, if any. */
export function cleanupSandboxCommand(
  wrapped: Pick<WrappedSandboxCommand, 'mode' | 'command' | 'containerName'>,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  if (wrapped.mode !== 'container' || !wrapped.containerName) return Promise.resolve();
  return removeSandboxContainer(wrapped.command, wrapped.containerName, options);
}

/** Short note explaining when a sandboxed dev server cannot be reached from the host. */
export function sandboxProcessNetworkNote(sandbox?: SandboxConfig): string | null {
  if (!sandbox || sandbox.mode === 'off') return null;
  if (sandbox.mode === 'container') {
    return sandbox.allowNetwork
      ? 'Container ports are not published — a dev server started here cannot be reached from the host.'
      : 'Sandbox network is off and container ports are not published — a dev server started here cannot be reached from the host.';
  }
  if (!sandbox.allowNetwork) {
    return 'Sandbox network is off — a dev server started here cannot be reached from the host.';
  }
  return null;
}
