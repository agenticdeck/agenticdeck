import { describe, expect, it } from 'vitest';
import {
  MORE_BUTTON_WIDTH,
  TOOLBAR_GAP,
  countFitting,
  formatMcpConnectionCount,
  mcpStatusTone,
  moreMenuButtonLabel,
  rulesetNeedsSync,
} from '../src/utils/topbar-more';

describe('countFitting', () => {
  it('fits all items without reserving the more button when alwaysShowMore is false', () => {
    const widths = [100, 120];
    const exact = 100 + TOOLBAR_GAP + 120;
    expect(countFitting(widths, exact, false)).toBe(2);
  });

  it('always reserves space for the more button when alwaysShowMore is true', () => {
    const widths = [100, 120];
    const exactWithoutMore = 100 + TOOLBAR_GAP + 120;
    expect(countFitting(widths, exactWithoutMore, true)).toBe(1);

    const exactWithMore = 100 + TOOLBAR_GAP + 120 + TOOLBAR_GAP + MORE_BUTTON_WIDTH;
    expect(countFitting(widths, exactWithMore, true)).toBe(2);
    expect(countFitting(widths, exactWithMore - 1, true)).toBe(1);
  });

  it('returns 0 when not even the first item fits beside the more button', () => {
    expect(countFitting([200, 100], 180, true)).toBe(0);
    expect(countFitting([], 500, true)).toBe(0);
  });
});

describe('topbar-more helpers', () => {
  it('detects when a ruleset status requires a warning dot', () => {
    expect(rulesetNeedsSync('outdated')).toBe(true);
    expect(rulesetNeedsSync('never')).toBe(true);
    expect(rulesetNeedsSync('synced')).toBe(false);
    expect(rulesetNeedsSync(null)).toBe(false);
  });

  it('formats connected/total MCP counts safely', () => {
    expect(formatMcpConnectionCount(0, 0)).toBe('0/0');
    expect(formatMcpConnectionCount(2, 3)).toBe('2/3');
    expect(formatMcpConnectionCount(5, 3)).toBe('3/3');
    expect(formatMcpConnectionCount(-1, 2)).toBe('0/2');
  });

  it('maps MCP counts to status tones', () => {
    expect(mcpStatusTone(2, 3)).toBe('online');
    expect(mcpStatusTone(0, 3)).toBe('warn');
    expect(mcpStatusTone(0, 0)).toBe('');
  });

  it('includes sync warning in the more-button label when needed', () => {
    expect(moreMenuButtonLabel(false)).toBe('More options');
    expect(moreMenuButtonLabel(true)).toMatch(/ruleset needs sync/i);
  });
});
