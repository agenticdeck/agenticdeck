import { getAugmentedEnv } from '../config/env.js';
import { stderrTail, TurnFailedError } from '../agent/turn-failure.js';
import { TurnUsageTracker } from '../agent/turn-usage.js';
import type {
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  PermissionRule,
  PlanItem,
  TurnFailureDetails,
} from '../types/index.js';
import { cliSpawnFailure, cliTurnFailure } from './cli-process.js';
import {
  CodexApprovals,
  codexPolicyMismatch,
  codexShellScript,
  codexThreadPolicy,
} from './codex-app-server-approvals.js';
import { CodexAppServerClient, CodexRpcError, type CodexParams } from './codex-app-server-client.js';
import { CodexTurnEmitter, codexToolUses, type CodexItem } from './codex-events.js';
import { codexHasWindowsSandboxSetting, codexMcpServerNames, getCodexHome } from './codex-files.js';
import {
  codexConfigOverrides,
  codexEffort,
  codexPromptInput,
  createCodexCheckpoint,
  findSignedInCodex,
  type CodexTurnOptions,
} from './codex-runner.js';

const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Opening a thread also starts the user's MCP servers. */
const THREAD_TIMEOUT_MS = 120_000;
/** How long a stopped turn gets to end by itself before the server is closed. */
const INTERRUPT_GRACE_MS = 3000;
/** Command output kept while it streams, for a result that comes without it. */
const OUTPUT_KEEP_CHARS = 64_000;

export interface CodexAppServerTurnOptions extends CodexTurnOptions {
  /** Shows an approval card; without it, whatever would need one is declined. */
  requestApproval?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  /** Workspace permission rules, read again for every request. */
  getPermissionRules?: () => PermissionRule[];
  onApprovalModeChange?: (mode: ApprovalMode) => void;
}

export type CodexAppServerTurnResult =
  | { status: 'completed' | 'aborted' }
  /** This Codex can't do it. Nothing ran and no event was sent: use `runCodexTurn` for the turn. */
  | { status: 'unsupported'; reason: string };

/**
 * The chat's Codex thread couldn't be opened again, and nothing ran. The caller can recover by
 * clearing the thread id and starting a new thread with a recap of the chat.
 */
export class CodexThreadResumeError extends TurnFailedError {
  constructor(
    message: string,
    readonly threadId: string,
    details?: TurnFailureDetails
  ) {
    super(message, details);
    this.name = 'CodexThreadResumeError';
  }
}

/** A thread item of the app-server protocol, in the shape of a `codex exec` item. */
export function codexItemFromThreadItem(raw: CodexParams, streamedOutput = ''): CodexItem {
  const item = raw as Record<string, never>;
  const shared = { id: item.id, status: item.status };
  switch (raw.type) {
    case 'commandExecution':
      return {
        ...shared,
        type: 'command_execution',
        command: codexShellScript(String(raw.command ?? '')),
        aggregated_output: item.aggregatedOutput ?? streamedOutput,
        exit_code: item.exitCode,
      };
    case 'fileChange':
      return {
        ...shared,
        type: 'file_change',
        changes: (Array.isArray(raw.changes) ? raw.changes : []).map((c: { path?: string; kind?: { type?: string } }) => ({
          path: c.path,
          kind: c.kind?.type,
        })),
      };
    case 'mcpToolCall':
      return {
        ...shared,
        type: 'mcp_tool_call',
        server: item.server,
        tool: item.tool,
        arguments: item.arguments,
        result: item.result,
        error: item.error,
      };
    case 'webSearch':
      return { ...shared, type: 'web_search', query: item.query };
    default:
      return { ...shared, type: String(raw.type) };
  }
}

export function planFromCodexTurnPlan(steps: unknown): PlanItem[] | null {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  return steps.map((s: { step?: string; status?: string }, i) => ({
    id: `codex_${i + 1}`,
    title: s.step ?? '',
    status: s.status === 'completed' ? 'completed' : s.status === 'inProgress' ? 'in_progress' : 'pending',
  }));
}

interface Tokens {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** `total` counts the whole thread, so what came before this turn is subtracted. */
class ThreadTokens {
  private before: Tokens | null = null;
  private total: Tokens | null = null;

  note(usage: { total?: Tokens; last?: Tokens } | undefined, inTurn: boolean): void {
    const { total, last } = usage ?? {};
    if (!total) return;
    if (!inTurn) {
      this.before = total; // a resumed thread reports where it stands
      return;
    }
    this.before ??= last ? minus(total, last) : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    this.total = total;
  }

  turn(): Tokens | null {
    return this.total && this.before ? minus(this.total, this.before) : null;
  }
}

function minus(a: Tokens, b: Tokens): Tokens {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  };
}

/** The server doesn't know the method or its parameters: an app-server from before this protocol. */
function isProtocolGap(err: unknown): boolean {
  return (
    err instanceof CodexRpcError &&
    (err.code === -32601 || /unknown variant|method not found|missing field|requires experimentalApi/i.test(err.message))
  );
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Runs a turn with `codex app-server`: like `runCodexTurn`, plus streamed text and real approvals
 * (`codexThreadPolicy` explains what is asked). One server per turn; the thread lives in Codex's
 * session files, so both runners can continue each other's threads.
 */
export async function runCodexAppServerTurn(options: CodexAppServerTurnOptions): Promise<CodexAppServerTurnResult> {
  const { sessionId, turnId, signal, workspacePath, codexThreadId } = options;
  const usageTracker = new TurnUsageTracker();
  const onEvent = usageTracker.wrap(options.onEvent);
  const failWith = (error: TurnFailedError): never => {
    onEvent({ type: 'turn_error', sessionId, turnId, error: error.message, details: error.details });
    throw error;
  };
  const fail = (error: string, details?: TurnFailureDetails) => failWith(new TurnFailedError(error, details));
  const aborted = (): CodexAppServerTurnResult => {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  };

  const env = getAugmentedEnv();
  const ready = await findSignedInCodex(env, options);
  if ('error' in ready) return fail(ready.error);
  if (signal?.aborted) return aborted();

  const codexHome = options.codexHome ?? getCodexHome(env);
  const overrides = codexConfigOverrides({
    approvalMode: options.approvalMode,
    readOnly: options.readOnly,
    hasWindowsSandboxSetting: codexHasWindowsSandboxSetting(codexHome),
    mcpServers: codexMcpServerNames(codexHome),
  });

  const emit = new CodexTurnEmitter({ ...options, onEvent });
  const approvals = new CodexApprovals({ ...options, onEvent });
  const tokens = new ThreadTokens();
  const outputs = new Map<string, string>();
  const streamedReplies = new Map<string, string>();
  let threadId = codexThreadId ?? null;
  /** From here on Codex may have done something, so the turn can't be handed to another runner. */
  let turnSent = false;
  let codexTurnId: string | null = null;
  const streamedReasoning = new Set<string>();
  let lastReasoning = '';
  let lastError: string | null = null;
  let finalTurn: { status?: string; error?: { message?: string } | null } | null = null;
  let onTurnEnd = () => {};
  const turnEnded = new Promise<void>((resolve) => (onTurnEnd = resolve));

  const onNotification = (method: string, params: CodexParams) => {
    const item = (params.item ?? {}) as CodexParams;
    if (method === 'item/started' || method === 'item/completed') approvals.noteItem(params.threadId, item);
    // Subagents have threads of their own
    if (!threadId || params.threadId !== threadId) return;
    if (method === 'thread/tokenUsage/updated') {
      const inTurn = turnSent && (!codexTurnId || params.turnId === codexTurnId);
      tokens.note(params.tokenUsage as Parameters<ThreadTokens['note']>[0], inTurn);
      return;
    }
    if (!turnSent || (codexTurnId && params.turnId && params.turnId !== codexTurnId)) return;

    const itemId = String(params.itemId ?? item.id ?? '');
    const delta = typeof params.delta === 'string' ? params.delta : '';
    switch (method) {
      case 'turn/started':
        codexTurnId ??= (params.turn as { id?: string } | undefined)?.id ?? null;
        onEvent({ type: 'stream_progress', sessionId, turnId, phase: 'thinking' });
        break;
      case 'item/agentMessage/delta':
        streamedReplies.set(itemId, (streamedReplies.get(itemId) ?? '') + delta);
        emit.text(delta);
        break;
      case 'item/reasoning/summaryTextDelta': {
        const part = `${itemId}/${String(params.summaryIndex)}`;
        emit.reasoning(part === lastReasoning ? delta : `${emit.reasoningBreak()}${delta}`);
        lastReasoning = part;
        streamedReasoning.add(itemId);
        break;
      }
      case 'item/commandExecution/outputDelta':
        outputs.set(itemId, ((outputs.get(itemId) ?? '') + delta).slice(-OUTPUT_KEEP_CHARS));
        break;
      case 'turn/plan/updated': {
        const plan = planFromCodexTurnPlan(params.plan);
        if (plan) emit.plan(plan);
        break;
      }
      case 'item/started':
      case 'item/completed':
        onItem(item, itemId, method === 'item/completed');
        break;
      case 'error':
        // Also sent before a retry, so it only counts if the turn then fails
        lastError = (params.error as { message?: string } | undefined)?.message ?? lastError;
        break;
      case 'turn/completed': {
        const turn = (params.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } | null };
        if (codexTurnId && turn.id !== codexTurnId) break;
        finalTurn = turn;
        onTurnEnd();
        break;
      }
    }
  };

  const onItem = (item: CodexParams, itemId: string, done: boolean) => {
    if (item.type === 'agentMessage') {
      const reply = typeof item.text === 'string' ? item.text : '';
      if (!done || !reply.trim()) return;
      const streamed = streamedReplies.get(itemId) ?? '';
      if (reply.length > streamed.length && reply.startsWith(streamed)) emit.text(reply.slice(streamed.length));
      emit.reply(reply.trim());
    } else if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary.join('\n\n') : '';
      if (done && summary && !streamedReasoning.has(itemId)) emit.reasoning(`${emit.reasoningBreak()}${summary}`);
    } else {
      for (const use of codexToolUses(codexItemFromThreadItem(item, outputs.get(itemId)), `codex_${turnId}`)) {
        if (done) emit.finishTool(use);
        else emit.startTool(use);
      }
    }
  };

  const codexEnvHygiene =
    options.envHygiene === true
      ? { profile: 'codex' as const }
      : typeof options.envHygiene === 'object'
        ? { profile: 'codex' as const, ...options.envHygiene }
        : options.envHygiene;

  const client = await CodexAppServerClient.start({
    binary: ready.binary,
    args: options.argsOverride ?? [...overrides, 'app-server'],
    cwd: workspacePath,
    env,
    envHygiene: codexEnvHygiene,
    sandbox: options.sandbox,
    onNotification,
    onServerRequest: (request) => approvals.answer(request),
  }).catch((err: unknown) => {
    const failure = cliSpawnFailure('Codex CLI', err, workspacePath);
    return fail(failure.error, failure.details);
  });

  let onStop = () => {};
  const stopped = new Promise<'stopped'>((resolve) => (onStop = () => resolve('stopped')));
  signal?.addEventListener('abort', onStop, { once: true });
  if (signal?.aborted) onStop();

  try {
    // ---- Before the turn: nothing has run yet ----
    const hello = await Promise.race([client.initialize(HANDSHAKE_TIMEOUT_MS).then(() => null, messageOf), stopped]);
    if (hello === 'stopped' || signal?.aborted) {
      await client.close();
      return aborted();
    }
    if (hello !== null) {
      const { stderr } = await client.close();
      const cause = stderrTail(stderr)?.split(/\r?\n/)[0]?.slice(0, 200);
      return { status: 'unsupported', reason: cause ? `${hello} (${cause})` : hello };
    }

    const policy = codexThreadPolicy(options.approvalMode, options.readOnly);
    const thread = await Promise.race([openThread(client, options, policy).catch((err: unknown) => ({ err })), stopped]);
    if (thread === 'stopped' || signal?.aborted) {
      await client.close();
      return aborted();
    }
    if ('err' in thread) {
      const run = await client.close();
      if (isProtocolGap(thread.err)) return { status: 'unsupported', reason: messageOf(thread.err) };
      const details: TurnFailureDetails = { reason: 'agent_error', stderr: stderrTail(run.stderr) };
      return failWith(
        codexThreadId
          ? new CodexThreadResumeError(
              `Codex could not continue this chat's earlier thread, and nothing was run: ${messageOf(thread.err)}`,
              codexThreadId,
              details
            )
          : new TurnFailedError(`Codex could not start a thread: ${messageOf(thread.err)}`, details)
      );
    }
    if (thread.approvalPolicy === undefined || thread.sandbox === undefined || thread.approvalsReviewer === undefined) {
      await client.close();
      return { status: 'unsupported', reason: 'This Codex version does not say which approval settings it applied.' };
    }
    const mismatch = codexPolicyMismatch(thread, policy);
    if (mismatch) {
      await client.close();
      return fail(
        `Codex did not accept the approval settings of this chat: ${mismatch}. Nothing was run. A managed Codex configuration may be overriding them.`,
        { reason: 'agent_error' }
      );
    }
    threadId = String((thread.thread as { id?: unknown } | undefined)?.id ?? threadId ?? '');
    options.onThreadId?.(threadId);
    await createCodexCheckpoint(options, onEvent);
    if (signal?.aborted) {
      await client.close();
      return aborted();
    }

    // ---- The turn ----
    const { text, images } = codexPromptInput(options.prompt, options.attachments);
    const effort = codexEffort(options.effort);
    turnSent = true;
    let startError: string | null = null;
    // No timeout: only the user knows how long is too long
    const started = client
      .request('turn/start', {
        threadId,
        input: [
          { type: 'text', text, text_elements: [] },
          ...images.map((image) => ({ type: 'localImage', path: image })),
        ],
        ...(options.model?.trim() ? { model: options.model.trim() } : {}),
        ...(effort ? { effort } : {}),
      })
      .then(
        (response) => {
          codexTurnId ??= (response.turn as { id?: string } | undefined)?.id ?? null;
        },
        (err: unknown) => {
          // A lost connection is reported by how the process ended
          if (err instanceof CodexRpcError) startError = err.message;
          onTurnEnd();
        }
      );

    const outcome = await Promise.race([turnEnded, client.closed, stopped]);
    if (outcome === 'stopped') {
      // Codex saves an interrupted turn properly; an empty id stops one that is still starting
      client.request('turn/interrupt', { threadId, turnId: codexTurnId ?? '' }).catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, INTERRUPT_GRACE_MS)));
      await Promise.race([turnEnded, client.closed, grace]);
      clearTimeout(timer);
    }
    const run = await client.close();
    await started;

    const used = tokens.turn();
    if (used) usageTracker.add(used);
    if (signal?.aborted) return aborted();

    const final = finalTurn as { status?: string; error?: { message?: string } | null } | null;
    const ended = final?.status === 'completed';
    let agentError: string | null = startError;
    if (final && !ended) {
      agentError =
        final.error?.message ||
        lastError ||
        (final.status === 'interrupted' ? 'Codex stopped the turn before it was finished.' : 'Codex could not finish the turn.');
    }
    const failed = cliTurnFailure(
      'Codex CLI',
      // Once the turn is over the server is stopped from here, so how it exits says nothing
      final || startError ? { ...run, exitCode: 0, exitSignal: null } : run,
      { ended, replied: emit.replied, lastWasReply: emit.lastWasReply, agentError, cause: lastError }
    );
    if (failed) return fail(failed.error, failed.details);
    if (!ended) return fail('Codex CLI stopped before finishing the turn.', { reason: 'incomplete', exitCode: run.exitCode });
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
    return { status: 'completed' };
  } finally {
    signal?.removeEventListener('abort', onStop);
    void client.close();
  }
}

/** Starts the chat's thread, or opens the one it already has. */
function openThread(
  client: CodexAppServerClient,
  options: CodexAppServerTurnOptions,
  policy: ReturnType<typeof codexThreadPolicy>
): Promise<CodexParams> {
  const settings = {
    ...policy,
    // Codex may otherwise let a model approve requests (`auto_review`)
    approvalsReviewer: 'user',
    ...(options.model?.trim() ? { model: options.model.trim() } : {}),
  };
  if (options.codexThreadId) {
    return client.request(
      'thread/resume',
      { threadId: options.codexThreadId, cwd: options.workspacePath, excludeTurns: true, ...settings },
      THREAD_TIMEOUT_MS
    );
  }
  // No `cwd`: Codex would mark the project as trusted in the user's config.toml. It uses the
  // folder the process runs in, which is the workspace.
  return client.request('thread/start', settings, THREAD_TIMEOUT_MS);
}
