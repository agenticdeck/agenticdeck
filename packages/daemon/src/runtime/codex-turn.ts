import {
  CodexThreadResumeError,
  runCodexAppServerTurn,
  runCodexTurn,
  type AgentEvent,
  type CodexAppServerTurnOptions,
  type CodexExecTurn,
} from '@local-code/core';

export interface CodexChatTurn {
  options: CodexAppServerTurnOptions;
  /** The prompt with a recap of the chat, for when Codex can't open the chat's thread any more. */
  promptWithRecap: string;
  /** Run `codex exec` without trying the app-server. */
  exec: boolean;
  /** The turn is about to run with `codex exec` because this Codex has no usable app-server. */
  onFallback: (why: Pick<CodexExecTurn, 'reason' | 'detail'>) => void;
}

/**
 * Runs a chat turn with `codex app-server`, or with `codex exec` when that is chosen or the only
 * thing the installed Codex can do. The prompt is only sent again after a runner said nothing ran.
 */
export async function runCodexChatTurn(turn: CodexChatTurn): Promise<{ status: 'completed' | 'aborted' }> {
  let { options } = turn;
  if (turn.exec) return runCodexTurn(options);

  let result;
  try {
    result = await runAppServer(options, true);
  } catch (err) {
    if (!(err instanceof CodexThreadResumeError)) throw err;
    // Nothing ran: go on in a new thread, whose id replaces the lost one
    options = { ...options, codexThreadId: null, prompt: turn.promptWithRecap };
    result = await runAppServer(options, false);
  }
  if (result.status !== 'unsupported') return { status: result.status };
  turn.onFallback({ reason: 'unsupported', detail: result.reason });
  return runCodexTurn(options);
}

/** `recovers`: the error of a thread that can't be opened is only thrown, not shown. */
async function runAppServer(options: CodexAppServerTurnOptions, recovers: boolean) {
  let failure: AgentEvent | null = null;
  const onEvent = (event: AgentEvent) => {
    // Sent right before the runner throws, so holding it back delays nothing
    if (event.type === 'turn_error') failure = event;
    else options.onEvent(event);
  };
  try {
    return await runCodexAppServerTurn({ ...options, onEvent });
  } catch (err) {
    if (failure && !(recovers && err instanceof CodexThreadResumeError)) options.onEvent(failure);
    throw err;
  }
}
