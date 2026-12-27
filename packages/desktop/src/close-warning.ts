import type { RunningTurn } from '@local-code/daemon';

const AGENT_NAMES: Record<RunningTurn['backend'], string> = {
  'claude-code': 'Claude CLI',
  antigravity: 'Antigravity CLI',
  codex: 'Codex CLI',
  lmstudio: 'local model',
};

const MAX_LISTED = 5;

/** Text of the "a turn is still running" question. */
export function closeWarningText(turns: RunningTurn[]): { message: string; detail: string } {
  const one = turns.length === 1;
  const listed = turns.slice(0, MAX_LISTED).map((t) => `• ${t.title} (${AGENT_NAMES[t.backend]})`);
  if (turns.length > MAX_LISTED) listed.push(`• and ${turns.length - MAX_LISTED} more`);
  return {
    message: one ? 'A chat is still working' : `${turns.length} chats are still working`,
    detail: `${listed.join('\n')}\n\nIf you close AgenticDeck now, ${
      one ? 'this turn' : 'these turns'
    } will stop and the unfinished work will be lost. Files already changed stay as they are.`,
  };
}

export interface CloseGuardOptions {
  getRunningTurns(): RunningTurn[];
  /** Asks the user; true = close anyway. Must not block: turns run in this same process. */
  confirm(turns: RunningTurn[]): Promise<boolean>;
  quit(): void;
}

/** Holds back closing the app while a turn runs, until the user confirms. */
export function createCloseGuard({ getRunningTurns, confirm, quit }: CloseGuardOptions) {
  let confirmed = false;
  let asking = false;
  /** For the window's `close` and the app's `before-quit`. True = closing was held back. */
  return (event: { preventDefault(): void }): boolean => {
    if (confirmed) return false;
    const turns = getRunningTurns();
    if (turns.length === 0 && !asking) return false;
    event.preventDefault();
    if (asking) return true;
    asking = true;
    confirm(turns)
      .then((close) => {
        confirmed = close;
      })
      .catch(() => {
        // The question couldn't be shown: don't trap the user in the app
        confirmed = true;
      })
      .finally(() => {
        asking = false;
        if (confirmed) quit();
      });
    return true;
  };
}
