import type { Session, SessionBackend } from '../types';

/** True of every plan turn, whatever the agent. */
export const PLAN_FIRST_SUMMARY =
  'Turns are read-only: the agent asks questions and proposes a plan. No git pull, commit or push, and no checkpoint (no Undo).';

/**
 * What keeps a plan turn from writing with each agent. `weaker` marks guarantees that rest partly
 * on the agent's own settings or sandbox (shown as a warning). Mirrors `readOnly` in the core runners.
 */
export function planFirstGuarantee(backend: SessionBackend): { weaker: boolean; text: string } {
  switch (backend) {
    case 'lmstudio':
      return { weaker: false, text: 'Only reading tools are offered; MCP servers and hooks are off.' };
    case 'claude-code':
      return {
        weaker: true,
        text: 'Writing and shell tools and MCP servers are off, but your own Claude Code settings still apply: its hooks run, and other tools they already allow run without asking.',
      };
    case 'codex':
      return {
        weaker: true,
        text: "Codex's read-only sandbox blocks writes and the MCP servers in your Codex config are off. Inside it, Codex runs commands without asking, so deny rules for commands don't apply. Servers set up elsewhere (such as a project .codex/config.toml) stay on, outside the sandbox. On Windows the sandbox may be Codex's weaker \"unelevated\" one.",
      };
    case 'antigravity':
      return {
        weaker: true,
        text: "Weakest guarantee: read-only is Antigravity's own plan mode and sandbox, not enforced by AgenticDeck, and its MCP servers stay on. AgenticDeck can't undo a change it does make.",
      };
  }
}

/** "Approve plan" shows once a plan turn has completed and nothing is running. */
export function canApprovePlan(
  session: Pick<Session, 'planFirst' | 'planProposed'> | null | undefined,
  busy: boolean
): boolean {
  return Boolean(session?.planFirst && session.planProposed && !busy);
}
