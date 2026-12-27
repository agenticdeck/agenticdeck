import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  parseStoredSidebarWidth,
} from '../src/utils/sidebar-width';

describe('clampSidebarWidth', () => {
  it('keeps widths inside the range', () => {
    expect(clampSidebarWidth(300)).toBe(300);
    expect(clampSidebarWidth(50)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(5000)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(301.6)).toBe(302);
  });

  it('limits the sidebar to half the window', () => {
    expect(clampSidebarWidth(500, 800)).toBe(400);
    expect(clampSidebarWidth(500, 2000)).toBe(500);
  });

  it('never goes below the minimum on a very narrow window', () => {
    expect(clampSidebarWidth(300, 300)).toBe(SIDEBAR_MIN_WIDTH);
  });

  it('falls back to the default for non-numbers', () => {
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });
});

describe('parseStoredSidebarWidth', () => {
  it('uses the default when nothing valid is stored', () => {
    for (const raw of [null, undefined, '', '  ', 'abc', '-10', '0']) {
      expect(parseStoredSidebarWidth(raw)).toBe(SIDEBAR_DEFAULT_WIDTH);
    }
  });

  it('reads and clamps stored widths', () => {
    expect(parseStoredSidebarWidth('320')).toBe(320);
    expect(parseStoredSidebarWidth('10')).toBe(SIDEBAR_MIN_WIDTH);
    expect(parseStoredSidebarWidth('9999')).toBe(SIDEBAR_MAX_WIDTH);
  });
});
