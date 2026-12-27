import type { RulesetSyncStatus } from './rulesets';

export const TOOLBAR_GAP = 8;
export const MORE_BUTTON_WIDTH = 32;

/**
 * How many items (from the left) fit in `available` px.
 * When `alwaysShowMore` is true (the "more" menu always has permanent items),
 * room for the ⋯ button is always reserved.
 */
export function countFitting(
  widths: number[],
  available: number,
  alwaysShowMore = false
): number {
  if (!alwaysShowMore) {
    const total =
      widths.reduce((sum, w) => sum + w, 0) + TOOLBAR_GAP * Math.max(0, widths.length - 1);
    if (total <= available) return widths.length;
  }
  let used = MORE_BUTTON_WIDTH;
  let count = 0;
  for (const w of widths) {
    used += w + TOOLBAR_GAP;
    if (used > available) break;
    count++;
  }
  return count;
}

export function rulesetNeedsSync(status: RulesetSyncStatus | null): boolean {
  return status === 'outdated' || status === 'never';
}

export function formatMcpConnectionCount(connected: number, total: number): string {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeConnected = Math.max(0, Math.min(safeTotal, Math.floor(connected)));
  return `${safeConnected}/${safeTotal}`;
}

export function mcpStatusTone(connected: number, total: number): 'online' | 'warn' | '' {
  if (connected > 0) return 'online';
  if (total > 0) return 'warn';
  return '';
}

export function moreMenuButtonLabel(hasRulesetWarning: boolean): string {
  return hasRulesetWarning ? 'More options — project ruleset needs sync' : 'More options';
}
