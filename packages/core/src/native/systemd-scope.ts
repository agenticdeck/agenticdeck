import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

let cachedSystemdScope: boolean | null = null;
let pendingProbe: Promise<boolean> | null = null;

/**
 * Checks whether `systemd-run --user --scope` works on this host.
 * Result is cached for the process lifetime (probe takes ~15 ms once on Linux).
 * Returns `false` on non-Linux platforms, containers, or hosts without a user systemd bus.
 */
export async function canUseSystemdScope(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== 'linux') return false;
  if (cachedSystemdScope !== null) return cachedSystemdScope;
  if (pendingProbe) return pendingProbe;

  pendingProbe = new Promise<boolean>((resolve) => {
    execFile('systemd-run', ['--user', '--scope', '--quiet', '--', 'true'], { timeout: 2000 }, (err) => {
      cachedSystemdScope = !err;
      pendingProbe = null;
      resolve(cachedSystemdScope);
    });
  });
  return pendingProbe;
}

/** Clears the cached probe result (for tests). */
export function resetSystemdScopeCache(): void {
  cachedSystemdScope = null;
  pendingProbe = null;
}

/**
 * Wraps a command in `systemd-run --user --scope` so an OOM kill inside the child
 * only hits its own transient scope instead of triggering `OOMPolicy=stop` on
 * AgenticDeck's desktop systemd unit.
 */
export function wrapWithSystemdScope(
  command: string,
  args: string[],
  description: string,
  useScope: boolean
): { command: string; args: string[] } {
  if (!useScope) return { command, args };
  return {
    command: 'systemd-run',
    args: ['--user', '--scope', '--quiet', `--description=${description}`, '--', command, ...args],
  };
}

/**
 * Spawns a heavy native server process (`llama-server`, `whisper-server`) inside its own
 * transient Linux systemd user scope when available, falling back to direct `spawn`.
 */
export async function spawnInIsolatedScope(
  command: string,
  args: string[],
  options: SpawnOptions,
  description: string
): Promise<ChildProcess> {
  const useScope = await canUseSystemdScope();
  const wrapped = wrapWithSystemdScope(command, args, description, useScope);
  return spawn(wrapped.command, wrapped.args, options);
}
