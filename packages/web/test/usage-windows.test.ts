import { describe, expect, it } from 'vitest';
import { expireUsageWindows, formatReset, formatResetShort, nextResetAt, sortUsageWindows } from '../src/utils/usage-windows';

const now = Date.parse('2026-12-22T10:00:00Z');
const windows = [
  { group: 'Claude', label: '5-hour limit', usedPercent: 88, resetsAt: '2026-12-22T10:00:00Z', status: 'allowed_warning' },
  { group: 'Claude', label: 'Weekly limit', usedPercent: 40, resetsAt: '2026-12-22T12:30:00Z' },
  { group: 'Gemini', label: 'Daily', usedPercent: 5, resetsAt: null },
];

describe('usage meter reset time', () => {
  it('shows a window as 0% once its reset time has passed, keeping the old reset time', () => {
    const out = expireUsageWindows(windows, now);
    expect(out[0]).toEqual({ group: 'Claude', label: '5-hour limit', usedPercent: 0, resetsAt: '2026-12-22T10:00:00Z', reset: true });
    expect(out[1]).toBe(windows[1]);
    expect(out[2]).toBe(windows[2]);
    expect(expireUsageWindows(windows, now - 1)[0]).toBe(windows[0]);
  });

  it('finds the next reset moment still ahead (for the refetch timer)', () => {
    expect(nextResetAt(windows, now - 60_000)).toBe(Date.parse('2026-12-22T10:00:00Z'));
    expect(nextResetAt(windows, now)).toBe(Date.parse('2026-12-22T12:30:00Z'));
    expect(nextResetAt(windows, Date.parse('2026-12-23T00:00:00Z'))).toBeNull();
  });

  it('labels reset windows as waiting for new data', () => {
    expect(formatReset({ resetsAt: '2026-12-22T10:00:00Z', reset: true }, now)).toBe('reset, waiting for new data');
    expect(formatReset({ resetsAt: '2026-12-22T12:30:00Z' }, now)).toBe('resets in 2h 30m');
    expect(formatReset({ resetsAt: '2026-12-22T10:20:00Z' }, now)).toBe('resets in 20m');
    expect(formatReset({ resetsAt: null }, now)).toBe('');
  });

  it('formats compact reset countdowns (m, h, d) and hides reset or missing times', () => {
    expect(formatResetShort({ resetsAt: '2026-12-22T10:00:00Z', reset: true }, now)).toBe('');
    expect(formatResetShort({ resetsAt: null }, now)).toBe('');
    expect(formatResetShort({ resetsAt: '2026-12-22T10:00:20Z' }, now)).toBe('now');
    expect(formatResetShort({ resetsAt: '2026-12-22T10:45:00Z' }, now)).toBe('45m');
    expect(formatResetShort({ resetsAt: '2026-12-22T12:10:00Z' }, now)).toBe('2h');
    expect(formatResetShort({ resetsAt: '2026-12-23T09:40:00Z' }, now)).toBe('1d');
    expect(formatResetShort({ resetsAt: '2026-12-25T10:00:00Z' }, now)).toBe('3d');
  });

  it('orders 5-hour limits before weekly limits across all agents while preserving group order', () => {
    const unsorted = [
      { group: 'Gemini', label: 'Weekly Limit', usedPercent: 20, resetsAt: null },
      { group: 'Gemini', label: '5-hour Limit', usedPercent: 5, resetsAt: null },
      { group: 'Claude / GPT', label: 'Daily', usedPercent: 1, resetsAt: null },
      { group: 'Claude / GPT', label: 'Weekly Limit', usedPercent: 50, resetsAt: null },
      { group: 'Claude / GPT', label: '5-hour Limit', usedPercent: 10, resetsAt: null },
    ];
    expect(sortUsageWindows(unsorted).map((w) => `${w.group}:${w.label}`)).toEqual([
      'Gemini:5-hour Limit',
      'Gemini:Weekly Limit',
      'Claude / GPT:5-hour Limit',
      'Claude / GPT:Weekly Limit',
      'Claude / GPT:Daily',
    ]);
  });
});
