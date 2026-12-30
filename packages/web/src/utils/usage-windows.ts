import type { UsageWindow } from '../types';

/**
 * Usage windows as of `now`: a window whose reset time has passed shows as reset
 * (0% used, `reset: true`, no limit status) until fresh data replaces it. The old
 * `resetsAt` stays: the next reset time is unknown until new data arrives.
 * Same rule as the daemon's `expireUsageWindows` (applied again here so the meter
 * drops to 0% at the reset moment without waiting for a fetch).
 */
export function expireUsageWindows(windows: UsageWindow[], now = Date.now()): UsageWindow[] {
  return windows.map((w) => {
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (Number.isNaN(t) || t > now) return w;
    const { status: _status, ...rest } = w;
    return { ...rest, usedPercent: 0, reset: true };
  });
}

export function isFiveHourWindow(label: string): boolean {
  return /\b5h\b|5-hour|five/i.test(label);
}

export function isWeeklyWindow(label: string): boolean {
  return /week|seven|7-day/i.test(label);
}

function windowOrder(label: string): number {
  if (isFiveHourWindow(label)) return 0;
  if (isWeeklyWindow(label)) return 1;
  return 2;
}

/**
 * Orders usage windows consistently across agents: 5-hour limit first, then weekly
 * limit, then any other windows, while keeping windows grouped in their original
 * group order (e.g. Antigravity's model groups stay together).
 */
export function sortUsageWindows(windows: UsageWindow[]): UsageWindow[] {
  const groupOrder = new Map<string, number>();
  for (const w of windows) {
    if (!groupOrder.has(w.group)) groupOrder.set(w.group, groupOrder.size);
  }
  return [...windows].sort((a, b) => {
    const groupDiff = (groupOrder.get(a.group) ?? 0) - (groupOrder.get(b.group) ?? 0);
    if (groupDiff !== 0) return groupDiff;
    return windowOrder(a.label) - windowOrder(b.label);
  });
}

/** The soonest reset time still in the future across the windows, or null. */
export function nextResetAt(windows: UsageWindow[], now = Date.now()): number | null {
  let next: number | null = null;
  for (const w of windows) {
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!Number.isNaN(t) && t > now && (next === null || t < next)) next = t;
  }
  return next;
}

/** Hint under a window's bar. */
export function formatReset(w: Pick<UsageWindow, 'resetsAt' | 'reset'>, now = Date.now()): string {
  if (w.reset) return 'reset, waiting for new data';
  const iso = w.resetsAt;
  if (!iso) return '';
  const ms = Date.parse(iso) - now;
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return 'resets now';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `resets in ${hours}h ${mins % 60}m`;
  return `resets ${new Date(iso).toLocaleDateString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
}

/** Compact reset countdown ("45m", "3h", "3d"), or "" when unknown or already reset. */
export function formatResetShort(w: Pick<UsageWindow, 'resetsAt' | 'reset'>, now = Date.now()): string {
  if (w.reset || !w.resetsAt) return '';
  const ms = Date.parse(w.resetsAt) - now;
  if (Number.isNaN(ms)) return '';
  const mins = Math.round(ms / 60_000);
  if (mins <= 0) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}
