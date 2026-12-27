import type { UsageWindow } from '@local-code/core';

/**
 * Usage windows as of `now`: a window whose reset time has passed is shown as reset
 * (0% used, `reset: true`, no limit status) until fresh data replaces it. Its old
 * `resetsAt` is kept as is: the next reset time is unknown until new data arrives.
 */
export function expireUsageWindows(windows: UsageWindow[], now = Date.now()): UsageWindow[] {
  return windows.map((w) => {
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (Number.isNaN(t) || t > now) return w;
    const { status: _status, usedPercentExact: _exact, ...rest } = w;
    return { ...rest, usedPercent: 0, reset: true };
  });
}
