import { afterEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { expireUsageWindows } from '../src/runtime/usage-windows.js';
import { usageResetAt } from '../src/runtime/job-chains.js';

let daemon: RunningDaemon | null = null;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

const now = Date.parse('2026-12-22T10:00:00Z');
const windows = [
  { group: 'Claude', label: '5-hour limit', usedPercent: 100, resetsAt: '2026-12-22T09:59:59Z', status: 'rejected' },
  { group: 'Claude', label: 'Weekly limit', usedPercent: 40, resetsAt: '2026-12-25T00:00:00Z' },
  { group: 'Claude', label: 'Other', usedPercent: 12, resetsAt: null },
];

describe('usage windows past their reset time', () => {
  it('show as reset (0%) and keep the old reset time instead of inventing one', () => {
    const out = expireUsageWindows(windows, now);
    expect(out[0]).toEqual({ group: 'Claude', label: '5-hour limit', usedPercent: 0, resetsAt: '2026-12-22T09:59:59Z', reset: true });
    expect(out[1]).toBe(windows[1]);
    expect(out[2]).toBe(windows[2]);
    // exactly at the reset moment counts as reset
    expect(expireUsageWindows([{ ...windows[1]! }], Date.parse('2026-12-25T00:00:00Z'))[0]).toMatchObject({ usedPercent: 0, reset: true });
  });

  it('do not give the job chain a reset time', () => {
    expect(usageResetAt(windows, now)).toBeNull();
    // a full window still in the future still counts
    expect(usageResetAt([{ ...windows[0]!, resetsAt: '2026-12-22T12:00:00Z' }], now)).toBe(Date.parse('2026-12-22T12:00:00Z'));
  });

  it('GET /api/usage marks stale Claude windows as reset', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const past = new Date(Date.now() - 1000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    daemon.db.setMeta('claudeUsage', {
      windows: [
        { group: 'Claude', label: '5-hour limit', usedPercent: 97, resetsAt: past, status: 'allowed_warning' },
        { group: 'Claude', label: 'Weekly limit', usedPercent: 40, resetsAt: future },
      ],
      updatedAt: 1,
    });
    const body = (await (await fetch(`${daemon.url}/api/usage?antigravity=0`)).json()) as {
      claude: { windows: Array<Record<string, unknown>>; updatedAt: number };
    };
    expect(body.claude.updatedAt).toBe(1);
    expect(body.claude.windows[0]).toEqual({ group: 'Claude', label: '5-hour limit', usedPercent: 0, resetsAt: past, reset: true });
    expect(body.claude.windows[1]).toEqual({ group: 'Claude', label: 'Weekly limit', usedPercent: 40, resetsAt: future });
    // the stored data is left as it was
    expect(daemon.db.getMeta<{ windows: Array<{ usedPercent: number }> }>('claudeUsage')!.windows[0]!.usedPercent).toBe(97);
  });
});
