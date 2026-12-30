import type { AppSettings, ApprovalMode, CodexExecTurn } from '../types';

/** `auto` = `codex app-server` with approval cards; `exec` = `codex exec`, which can't ask. */
export type CodexTransport = NonNullable<AppSettings['codexTransport']>;

export const codexTransportOf = (settings: Pick<AppSettings, 'codexTransport'>): CodexTransport =>
  settings.codexTransport === 'exec' ? 'exec' : 'auto';

export const CODEX_TRANSPORT_HELP: Record<CodexTransport, string> = {
  auto: 'Codex asks in the chat and follows your permission rules. If the installed Codex is too old for that, the turn runs without approval cards and says so. Code reviews and scheduled prompts always run without them.',
  exec: "Codex runs without approval cards and ignores your permission rules: only its sandbox limits it. Use this if turns with approval cards don't work on this computer.",
};

/** Which agents follow the per-folder permission rules. */
export function permissionRulesAgentsText(transport: CodexTransport): string {
  return transport === 'exec'
    ? "Local models and Claude Code follow these rules. Antigravity and Codex don't: they run without asking AgenticDeck (Codex because its approval cards are turned off in the Codex sign-in window)."
    : "Local models, Claude Code and Codex follow these rules. Antigravity doesn't ask AgenticDeck, so it ignores them, and so do Codex's plan turns (for commands), code reviews, scheduled prompts and turns marked as having no approval cards.";
}

/** The empty chat's hint about what Codex may do. */
export const CODEX_READY_HINT: Record<CodexTransport, string> = {
  auto: 'In Ask mode it asks before it edits files or runs commands.',
  exec: 'Ask mode is read-only; switch to Auto-Edit to let it change files.',
};

/** The short names of the approval modes on Codex's permission buttons. */
export function codexModeLabel(mode: ApprovalMode, transport: CodexTransport): string {
  if (mode === 'auto-all') return 'Allow All (Auto-All)';
  if (transport === 'exec') return mode === 'ask' ? 'Read-only' : 'Auto-Edit (sandbox)';
  return mode === 'ask' ? 'Ask in Chat' : 'Auto-Edit + Ask';
}

/** The line under the prompt of a turn that ran with `codex exec` although cards were expected. */
export function codexExecTurnText(turn: CodexExecTurn): string {
  const why =
    turn.reason === 'schedule'
      ? 'Scheduled Codex prompts run without approval cards.'
      : 'This turn had no approval cards: the installed Codex does not support them. Updating Codex may help.';
  const limits = turn.readOnly
    ? "It was read-only, enforced by Codex's own sandbox."
    : "Your permission rules did not apply, only Codex's sandbox: Ask is read-only, Auto-Edit edits files and runs commands in the folder, Auto-All has no sandbox.";
  return `${why} ${limits}`;
}
