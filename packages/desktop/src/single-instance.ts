import fs from 'node:fs';
import path from 'node:path';
import type { RunningTurn } from '@local-code/daemon';

export interface InstanceIdentity {
  /** Path to the portable `.exe` / `.AppImage`, or `process.execPath` in dev. */
  executablePath: string;
  /** App version from `packages/desktop/package.json`. */
  version: string;
  /** Modified time of `executablePath` at launch (ms), or null if unavailable. */
  mtimeMs: number | null;
  /** File size of `executablePath` at launch (bytes), or null if unavailable. */
  size: number | null;
}

const PORTABLE_ENV_KEYS = [
  'PORTABLE_EXECUTABLE_FILE',
  'PORTABLE_EXECUTABLE_DIR',
  'PORTABLE_EXECUTABLE_APP_FILENAME',
  'APPIMAGE',
  'APPDIR',
  'OWD',
] as const;

/** Resolves the user-launched executable (portable wrapper on Windows, AppImage on Linux, else execPath). */
export function resolveLaunchExecutable(
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; execPath?: string } = {}
): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (platform === 'win32') {
    const portable = env.PORTABLE_EXECUTABLE_FILE?.trim();
    if (portable) return portable;
  } else if (platform === 'linux') {
    const appImage = env.APPIMAGE?.trim();
    if (appImage) return appImage;
  }
  return opts.execPath ?? process.execPath;
}

/** Captures the current launch's executable path, version and file stats at startup. */
export function captureInstanceIdentity(opts: {
  version: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  statSync?: (filePath: string) => { mtimeMs: number; size: number };
}): InstanceIdentity {
  const executablePath = resolveLaunchExecutable(opts);
  const statFn = opts.statSync ?? ((p: string) => fs.statSync(p));
  let mtimeMs: number | null = null;
  let size: number | null = null;
  try {
    const stat = statFn(executablePath);
    if (Number.isFinite(stat.mtimeMs)) mtimeMs = Math.round(stat.mtimeMs);
    if (Number.isFinite(stat.size)) size = stat.size;
  } catch {
    // Unreadable path (e.g. deleted or virtual); compare by path/version only
  }
  return {
    executablePath,
    version: opts.version,
    mtimeMs,
    size,
  };
}

/** Validates the `additionalData` payload passed through Electron's single-instance lock. */
export function parseIncomingIdentity(additionalData: unknown): InstanceIdentity | null {
  if (!additionalData || typeof additionalData !== 'object') return null;
  const raw = additionalData as Record<string, unknown>;
  if (typeof raw.executablePath !== 'string' || !raw.executablePath.trim()) return null;
  if (typeof raw.version !== 'string') return null;
  const mtimeMs = typeof raw.mtimeMs === 'number' && Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : null;
  const size = typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : null;
  return {
    executablePath: raw.executablePath.trim(),
    version: raw.version,
    mtimeMs,
    size,
  };
}

function normalizeExePath(filePath: string, platform: NodeJS.Platform): string {
  const normalized = platform === 'win32' ? path.win32.normalize(filePath) : path.posix.normalize(filePath);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Returns true when a second-instance launch came from a different file or a rebuilt
 * binary at the same path (e.g. after renaming a running `.exe` to `.old.exe` and
 * building a new one, or replacing an AppImage in place).
 */
export function isDifferentBuild(
  current: InstanceIdentity,
  incoming: InstanceIdentity,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (normalizeExePath(current.executablePath, platform) !== normalizeExePath(incoming.executablePath, platform)) {
    return true;
  }
  if (current.version !== incoming.version) {
    return true;
  }
  if (current.size !== null && incoming.size !== null && current.size !== incoming.size) {
    return true;
  }
  if (current.mtimeMs !== null && incoming.mtimeMs !== null && Math.abs(current.mtimeMs - incoming.mtimeMs) > 1000) {
    return true;
  }
  return false;
}

function formatBuildLine(label: string, id: InstanceIdentity, showFullPath: boolean): string {
  const base = path.win32.basename(id.executablePath);
  const name = showFullPath ? id.executablePath : base;
  const parts = [`v${id.version}`];
  if (id.mtimeMs !== null) {
    parts.push(new Date(id.mtimeMs).toLocaleString());
  }
  return `${label}: ${name} (${parts.join(', ')})`;
}

/** Formats the confirmation dialog when a different/newer AgenticDeck build is launched. */
export function differentBuildDialogText(
  current: InstanceIdentity,
  incoming: InstanceIdentity,
  runningTurns: RunningTurn[] = []
): { message: string; detail: string } {
  const isNewer =
    incoming.mtimeMs !== null && current.mtimeMs !== null && incoming.mtimeMs > current.mtimeMs + 1000;
  const sameNameDifferentDir =
    path.win32.basename(current.executablePath).toLowerCase() ===
      path.win32.basename(incoming.executablePath).toLowerCase() &&
    current.executablePath.toLowerCase() !== incoming.executablePath.toLowerCase();

  const lines = [
    formatBuildLine('Currently running', current, sameNameDifferentDir),
    formatBuildLine('Just launched', incoming, sameNameDifferentDir),
  ];

  if (runningTurns.length > 0) {
    const listed = runningTurns.slice(0, 5).map((t) => `• ${t.title}`);
    if (runningTurns.length > 5) listed.push(`• and ${runningTurns.length - 5} more`);
    lines.push(
      '',
      runningTurns.length === 1
        ? 'Warning: 1 chat is currently working and will be stopped if you switch now:'
        : `Warning: ${runningTurns.length} chats are currently working and will be stopped if you switch now:`,
      ...listed
    );
  } else {
    lines.push('', 'Switch to the launched build? This window will close and reopen with the launched file.');
  }

  return {
    message: isNewer ? 'A newer AgenticDeck build was launched' : 'A different AgenticDeck build was launched',
    detail: lines.join('\n'),
  };
}

/** Strips portable-wrapper / AppImage env vars so a freshly spawned binary initializes cleanly. */
export function cleanLaunchEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of PORTABLE_ENV_KEYS) {
    delete next[key];
  }
  return next;
}

export interface SecondInstanceHandlerOptions {
  current: InstanceIdentity;
  platform?: NodeJS.Platform;
  focusWindow(): void;
  getRunningTurns(): RunningTurn[];
  executableExists?(filePath: string): boolean;
  confirmSwitch(current: InstanceIdentity, incoming: InstanceIdentity, turns: RunningTurn[]): Promise<boolean>;
  switchTo(executablePath: string): Promise<void> | void;
}

/**
 * Handles Electron's `second-instance` event: focuses the running window for normal
 * relaunches, and prompts to switch cleanly when a different/newer build was launched.
 */
export function createSecondInstanceHandler(opts: SecondInstanceHandlerOptions) {
  let prompting = false;
  const platform = opts.platform ?? process.platform;
  const exists = opts.executableExists ?? ((p: string) => fs.existsSync(p));

  return async (additionalData: unknown): Promise<'focused' | 'ignored' | 'cancelled' | 'switched'> => {
    opts.focusWindow();
    const incoming = parseIncomingIdentity(additionalData);
    if (!incoming || !isDifferentBuild(opts.current, incoming, platform)) {
      return 'focused';
    }
    if (prompting || !exists(incoming.executablePath)) {
      return 'ignored';
    }
    prompting = true;
    try {
      const confirmed = await opts.confirmSwitch(opts.current, incoming, opts.getRunningTurns());
      if (!confirmed) return 'cancelled';
      await opts.switchTo(incoming.executablePath);
      return 'switched';
    } finally {
      prompting = false;
    }
  };
}
