import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanLaunchEnv } from './single-instance';

export const UPDATE_STAGING_PREFIX = '.AgenticDeck-update-';
export const UPDATE_BACKUP_SUFFIX = '.update-backup';

/** Builds the staging path in the same directory as `targetPath` so rename stays atomic / same-volume. */
export function stagingPathFor(targetPath: string, version: string, platform: NodeJS.Platform = process.platform): string {
  const safeVersion = version.replace(/[^0-9A-Za-z._-]/g, '_');
  const ext = platform === 'win32' ? '.exe' : '.AppImage';
  return path.join(path.dirname(targetPath), `${UPDATE_STAGING_PREFIX}${safeVersion}${ext}`);
}

/**
 * Best-effort cleanup of leftover staging/backup files from an earlier update
 * (called once on desktop startup). Never throws.
 */
export function cleanupUpdateArtifacts(
  targetPath: string,
  opts: { tmpDir?: string; nowMs?: number } = {}
): void {
  const dir = path.dirname(targetPath);
  const backupName = `${path.basename(targetPath)}${UPDATE_BACKUP_SUFFIX}`;
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(UPDATE_STAGING_PREFIX) || entry === backupName) {
        try {
          fs.rmSync(path.join(dir, entry), { force: true });
        } catch {
          // File may still be locked on Windows; skip silently
        }
      }
    }
  } catch {
    // Directory unreadable or gone
  }

  const tmpDir = opts.tmpDir ?? os.tmpdir();
  const nowMs = opts.nowMs ?? Date.now();
  try {
    for (const entry of fs.readdirSync(tmpDir)) {
      if (!/^agenticdeck-update-\d+-\d+\.ps1$/.test(entry)) continue;
      const full = path.join(tmpDir, entry);
      try {
        const stat = fs.statSync(full);
        if (nowMs - stat.mtimeMs > 60_000) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // Ignore
      }
    }
  } catch {
    // Ignore
  }
}

/**
 * PowerShell script that waits for Electron and the portable NSIS wrapper to exit,
 * swaps the verified new `.exe` into place (with rollback on failure), relaunches it,
 * and deletes the backup and itself. All paths arrive via environment variables so
 * no path escaping or injection is possible.
 */
export function buildWindowsSwapScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    '$appPid = [int]$env:LC_UPDATE_PID',
    '$parentPid = [int]$env:LC_UPDATE_PPID',
    '$target = $env:LC_UPDATE_TARGET',
    '$staged = $env:LC_UPDATE_STAGED',
    '$backup = $env:LC_UPDATE_BACKUP',
    '$selfScript = $env:LC_UPDATE_SCRIPT',
    '',
    'function Wait-PidExit([int]$id, [int]$maxWaitMs) {',
    '  if ($id -le 0) { return }',
    '  $deadline = [DateTime]::UtcNow.AddMilliseconds($maxWaitMs)',
    '  while ([DateTime]::UtcNow -lt $deadline) {',
    '    if (-not (Get-Process -Id $id -ErrorAction SilentlyContinue)) { return }',
    '    Start-Sleep -Milliseconds 200',
    '  }',
    '}',
    '',
    'Wait-PidExit $appPid 20000',
    'Wait-PidExit $parentPid 20000',
    'Start-Sleep -Milliseconds 250',
    '',
    '$swapped = $false',
    'for ($i = 0; $i -lt 15; $i++) {',
    '  try {',
    '    if (Test-Path -LiteralPath $backup) {',
    '      Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue',
    '    }',
    '    if (Test-Path -LiteralPath $target) {',
    '      [System.IO.File]::Move($target, $backup)',
    '    }',
    '    try {',
    '      [System.IO.File]::Move($staged, $target)',
    '      $swapped = $true',
    '      break',
    '    } catch {',
    '      if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $target)) {',
    '        try { [System.IO.File]::Move($backup, $target) } catch {}',
    '      }',
    '      throw',
    '    }',
    '  } catch {',
    '    Start-Sleep -Milliseconds 400',
    '  }',
    '}',
    '',
    'if (-not $swapped) {',
    '  exit 1',
    '}',
    '',
    "foreach ($k in @('LC_UPDATE_PID','LC_UPDATE_PPID','LC_UPDATE_TARGET','LC_UPDATE_STAGED','LC_UPDATE_BACKUP','LC_UPDATE_SCRIPT')) {",
    '  [Environment]::SetEnvironmentVariable($k, $null, "Process")',
    '}',
    '',
    'Start-Process -FilePath $target',
    'if (Test-Path -LiteralPath $backup) {',
    '  Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue',
    '}',
    'if ($selfScript -and (Test-Path -LiteralPath $selfScript)) {',
    '  Remove-Item -LiteralPath $selfScript -Force -ErrorAction SilentlyContinue',
    '}',
    '',
  ].join('\r\n');
}

export function resolveWindowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // Fall back to PATH lookup
  }
  return 'powershell.exe';
}

export interface ApplyUpdateOptions {
  platform?: NodeJS.Platform;
  targetPath: string;
  stagedPath: string;
  pid?: number;
  ppid?: number;
  env?: NodeJS.ProcessEnv;
  tmpDir?: string;
  releaseLock: () => void;
  closeDaemon: () => Promise<void>;
  stopGamingKeychain?: () => Promise<void>;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => { unref(): void };
  exit: (code: number) => void;
}

/**
 * Replaces the running executable with the verified staged download and launches
 * the updated copy cleanly.
 *
 * - Linux (AppImage): chmod + atomic `renameSync` while still running (so failures
 *   report cleanly without exiting), then close daemon & relaunch.
 * - Windows (portable `.exe`): write the swap helper script, close daemon so both
 *   Electron and the outer NSIS wrapper release their locks, spawn the hidden helper
 *   to swap and relaunch, then exit.
 */
export async function applyUpdateAndRelaunch(opts: ApplyUpdateOptions): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const spawnFn = opts.spawnProcess ?? ((cmd, args, o) => spawn(cmd, args, o));

  if (!fs.existsSync(opts.stagedPath)) {
    throw new Error('The downloaded update file is missing. Try checking for updates again.');
  }

  if (platform === 'linux') {
    let mode = 0o755;
    try {
      const origMode = fs.statSync(opts.targetPath).mode & 0o777;
      mode = (origMode | 0o111) || 0o755;
    } catch {
      // Keep default 0o755
    }
    fs.chmodSync(opts.stagedPath, mode);
    // Atomic rename on Linux keeps the running inode alive until exit; if this fails,
    // we haven't shut down the daemon yet so the UI can show the error cleanly.
    fs.renameSync(opts.stagedPath, opts.targetPath);

    opts.releaseLock();
    await opts.closeDaemon().catch(() => {});
    await opts.stopGamingKeychain?.().catch(() => {});

    const child = spawnFn(opts.targetPath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: cleanLaunchEnv(env),
    });
    child.unref();
    opts.exit(0);
    return;
  }

  if (platform === 'win32') {
    const pid = opts.pid ?? process.pid;
    const ppid = opts.ppid ?? process.ppid;
    const tmpDir = opts.tmpDir ?? os.tmpdir();
    const scriptPath = path.join(tmpDir, `agenticdeck-update-${pid}-${Date.now()}.ps1`);
    const backupPath = `${opts.targetPath}${UPDATE_BACKUP_SUFFIX}`;
    fs.writeFileSync(scriptPath, buildWindowsSwapScript(), 'utf8');

    const psExe = resolveWindowsPowerShell(env);
    opts.releaseLock();
    await opts.closeDaemon().catch(() => {});
    await opts.stopGamingKeychain?.().catch(() => {});

    const child = spawnFn(
      psExe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...cleanLaunchEnv(env),
          LC_UPDATE_PID: String(pid),
          LC_UPDATE_PPID: String(ppid),
          LC_UPDATE_TARGET: opts.targetPath,
          LC_UPDATE_STAGED: opts.stagedPath,
          LC_UPDATE_BACKUP: backupPath,
          LC_UPDATE_SCRIPT: scriptPath,
        },
      }
    );
    child.unref();
    opts.exit(0);
    return;
  }

  throw new Error(`In-place updates are not supported on ${platform}.`);
}
