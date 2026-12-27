import type { Schedule, ScheduleRule } from '../types';

/** Window event the Schedules panel listens to, so it reloads when the daemon reports a change. */
export const SCHEDULES_CHANGED = 'agenticdeck:schedules';

const RUN_LABELS = { running: 'running', done: 'done', failed: 'failed', paused: 'paused', skipped: 'skipped' } as const;

export function scheduleRunText(name: string, run: NonNullable<Schedule['lastRun']>): string {
  return `Schedule "${name}": ${RUN_LABELS[run.status]}${run.note ? ` (${run.note})` : ''}`;
}

export function ruleLabel(rule: ScheduleRule): string {
  if (rule.kind === 'once') return `Once, ${new Date(rule.at).toLocaleString()}`;
  if (rule.kind === 'hours') return `Every ${rule.every} hour${rule.every === 1 ? '' : 's'}`;
  return `${rule.kind === 'daily' ? 'Daily' : 'Weekdays'} at ${rule.time}`;
}

/** Value of a `datetime-local` input for a timestamp, in local time. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** The rule being edited; every field is kept so switching the kind loses nothing. */
export interface RuleDraft {
  kind: ScheduleRule['kind'];
  at: string;
  time: string;
  every: number;
}

export function ruleDraftFrom(rule: ScheduleRule | null, now = Date.now()): RuleDraft {
  return {
    kind: rule?.kind ?? 'daily',
    at: toLocalInput(rule?.kind === 'once' ? rule.at : now + 60 * 60_000),
    time: rule?.kind === 'daily' || rule?.kind === 'weekdays' ? rule.time : '09:00',
    every: rule?.kind === 'hours' ? rule.every : 6,
  };
}

export function ruleFromDraft(draft: RuleDraft): ScheduleRule {
  if (draft.kind === 'once') return { kind: 'once', at: new Date(draft.at).getTime() };
  if (draft.kind === 'hours') return { kind: 'hours', every: draft.every };
  return { kind: draft.kind, time: draft.time };
}
