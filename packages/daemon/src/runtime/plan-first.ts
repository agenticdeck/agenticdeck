/**
 * The per-chat "Plan first" switch. While it is on, `startTurn` runs the chat's turns read-only
 * (the same mechanism as a code review) and adds a model note; "Approve plan" turns it off and
 * starts a normal turn.
 */

/** Model-only note added to every plan turn (never stored in the visible message). */
export const PLAN_FIRST_NOTE = `[AgenticDeck: Plan first is on for this chat]
This turn is read-only: do not write or edit code, run commands or commit. Reading files is fine. Reply with, in this order:
1. Goal: the goal restated in your own words.
2. Questions: up to 5 clarifying questions, each with the default answer you will use if the user doesn't answer. Ask them in your reply, not with an interactive question tool. If nothing is unclear, say so.
3. Plan: the steps, the scope (what is in and what is out), the risks, and the "done" checks: numbered checks someone else could run to see that the work is finished.
Write the whole plan in the reply itself, not in a file. If the user answers or asks for changes, reply with the updated plan. The user approves it with the "Approve plan" button; do not implement it before that.`;

/** The visible message "Approve plan" sends. */
export const APPROVE_PLAN_PROMPT =
  'Plan approved. Plan first is now off: implement the plan we agreed on, using your default answers for any question I didn\'t answer. Stay within the agreed scope. When you\'re done, report each "done" check with its result: passed, failed or not run (and why).';

export class PlanApprovalError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409
  ) {
    super(message);
    this.name = 'PlanApprovalError';
  }
}
