import { describe, expect, it } from 'vitest';
import { ruleDraftFrom, ruleFromDraft, ruleLabel, scheduleRunText, toLocalInput } from '../src/utils/schedules';

describe('schedule helpers', () => {
  it('round-trips every rule through the editor draft', () => {
    const at = new Date(2030, 0, 2, 9, 30).getTime();
    for (const rule of [
      { kind: 'once', at },
      { kind: 'daily', time: '07:15' },
      { kind: 'weekdays', time: '18:00' },
      { kind: 'hours', every: 3 },
    ] as const) {
      expect(ruleFromDraft(ruleDraftFrom(rule))).toEqual(rule);
    }
    expect(toLocalInput(at)).toBe('2030-01-02T09:30');
  });

  it('describes rules and finished runs', () => {
    expect(ruleLabel({ kind: 'hours', every: 1 })).toBe('Every 1 hour');
    expect(ruleLabel({ kind: 'weekdays', time: '09:00' })).toBe('Weekdays at 09:00');
    const run = { at: 0, status: 'skipped', note: 'Busy.', sessionId: null, chainId: null } as const;
    expect(scheduleRunText('Nightly', run)).toBe('Schedule "Nightly": skipped (Busy.)');
  });
});
