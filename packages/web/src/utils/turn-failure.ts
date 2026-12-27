import type { StoredMessage, TurnFailure } from '../types';

export function turnFailureTitle(failure: TurnFailure, quota: boolean): string {
  if (quota) return 'Usage limit reached';
  switch (failure.details?.reason) {
    case 'interrupted':
      return 'This turn was cut off';
    case 'denied':
      return 'Stopped: permission denied';
    case 'spawn':
      return "The agent couldn't start";
    case 'no_reply':
      return 'No reply';
    case 'incomplete':
      return 'Stopped before finishing';
    default:
      return 'This turn failed';
  }
}

/** Lines for the expandable details, without the stderr text itself. */
export function turnFailureFacts(failure: TurnFailure): string[] {
  const { exitCode, signal } = failure.details ?? {};
  const facts: string[] = [];
  if (typeof exitCode === 'number') facts.push(`Exit code: ${exitCode}`);
  if (signal) facts.push(`Ended by signal: ${signal}`);
  return facts;
}

/** Failures by the message they are shown under: the last one of the failed turn. */
export function failuresByMessage(messages: StoredMessage[], failures: TurnFailure[]): Map<string, TurnFailure> {
  const byTurn = new Map(failures.map((f) => [f.turnId, f]));
  const lastOfTurn = new Map<string, string>();
  for (const m of messages) if (byTurn.has(m.turnId)) lastOfTurn.set(m.turnId, m.id);
  return new Map([...lastOfTurn].map(([turnId, messageId]) => [messageId, byTurn.get(turnId)!]));
}
