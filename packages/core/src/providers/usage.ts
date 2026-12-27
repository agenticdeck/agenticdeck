import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import type { UsageWindow } from '../types/index.js';

const execFileAsync = promisify(execFile);

/** `usedPercent` as shown (rounded), plus `usedPercentExact` when rounding would lose something. */
export function usedPercentFields(percent: number): Pick<UsageWindow, 'usedPercent' | 'usedPercentExact'> {
  const usedPercent = Math.round(percent);
  // 4 decimals: 0.58 * 100 must not count as unrounded
  const exact = Math.round(percent * 10_000) / 10_000;
  return exact === usedPercent ? { usedPercent } : { usedPercent, usedPercentExact: exact };
}

/**
 * Parses Claude Code's stream-json `rate_limit_event` into usage windows
 * (5-hour and 7-day utilization of the user's plan, as on claude.ai).
 */
export function parseClaudeRateLimitEvent(evt: Record<string, unknown>): UsageWindow[] | null {
  const info = evt.rate_limit_info as Record<string, unknown> | undefined;
  const windows = info?.unifiedWindows as Record<string, Record<string, unknown>> | undefined;
  if (!windows || typeof windows !== 'object') return null;
  const labels: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'Weekly limit' };
  const result: UsageWindow[] = [];
  for (const [key, w] of Object.entries(windows)) {
    if (!w || typeof w.utilization !== 'number') continue;
    result.push({
      group: 'Claude',
      label: labels[key] ?? key.replace(/_/g, ' '),
      ...usedPercentFields(Math.min(1, Math.max(0, w.utilization)) * 100),
      resetsAt: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : null,
      status: typeof w.status === 'string' ? w.status : undefined,
    });
  }
  return result.length > 0 ? result : null;
}

/** Parses `agy usage`: `<group>\t<Five Hour|Weekly> Limit Remaining\t<n>%\t<reset ISO>` per line. */
export function parseAntigravityUsage(output: string): UsageWindow[] {
  const result: UsageWindow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    if (!pct) continue;
    const remainingLabel = /remaining/i.test(cols[1]);
    const value = Number(pct[1]);
    result.push({
      group: cols[0],
      label: cols[1].replace(/\s*Remaining\s*/i, '').replace(/Five Hour/i, '5-hour').replace(/Weekly/i, 'Weekly').trim(),
      ...usedPercentFields(remainingLabel ? 100 - value : value),
      resetsAt: cols[3] && !Number.isNaN(Date.parse(cols[3])) ? new Date(cols[3]).toISOString() : null,
    });
  }
  return result;
}

let agyUsageCache: { at: number; windows: UsageWindow[] } | null = null;

/** The last answer of `agy usage`, whatever its age, without running it. */
export function peekAntigravityUsage(): { windows: UsageWindow[]; updatedAt: number } | null {
  return agyUsageCache ? { windows: agyUsageCache.windows, updatedAt: agyUsageCache.at } : null;
}

/** Current Antigravity quota usage (`agy usage`), cached for 60 seconds. */
export async function getAntigravityUsage(force = false): Promise<UsageWindow[] | null> {
  if (!force && agyUsageCache && Date.now() - agyUsageCache.at < 60_000) return agyUsageCache.windows;
  const env = getAugmentedEnv();
  const bin = findBinaryInPath('agy', env);
  if (!bin) return null;
  const { stdout } = await execFileAsync(bin, ['usage'], { env, timeout: 30_000, windowsHide: true });
  const windows = parseAntigravityUsage(stdout);
  agyUsageCache = { at: Date.now(), windows };
  return windows;
}
