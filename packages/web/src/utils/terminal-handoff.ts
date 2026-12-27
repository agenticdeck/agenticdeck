import type { TerminalHandoff } from '../types';
import { BACKEND_NAMES } from '../components/Handover';

/** What the "Continued in terminal" card says about a handoff, one sentence per line. */
export function terminalHandoffLines(handoff: TerminalHandoff): string[] {
  const name = BACKEND_NAMES[handoff.backend];
  const lines = [
    handoff.resumed
      ? `The terminal resumes this chat's ${name} conversation.`
      : `There was no saved ${name} conversation, so the terminal started a new one. It doesn't know what was said here.`,
  ];
  if (handoff.missesOtherAgents) lines.push('That conversation lacks the turns other agents wrote here.');
  lines.push(
    handoff.canImport
      ? 'What you type there is imported when you return (not what goes to another conversation, e.g. after /clear).'
      : 'Messages typed there will not be imported into this chat.'
  );
  lines.push('Close the CLI in the terminal before you return.');
  return lines;
}
