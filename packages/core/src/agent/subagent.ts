import crypto from 'node:crypto';
import type { AgentEvent, StoredMessage, SubagentRun, ToolCall, ToolExecutionResult } from '../types/index.js';
import { compactHistory, computeContextUsage, fitsContext, storedMessagesToLLM } from '../context/context-manager.js';
import type { LMStudioClient } from '../llm/lmstudio-client.js';
import { ToolRegistry } from '../tools/registry.js';
import { SUBAGENT_DEFAULT_TOOLS, SUBAGENT_FORBIDDEN_TOOLS, TASK_TOOL_NAME } from '../tools/task-tool.js';
import type { TurnUsageTracker } from './turn-usage.js';
import { RepeatDetector, repeatNote, repeatStopReason } from './repeat-detector.js';

export const MAX_SUBAGENTS_PER_TURN = 3;
export const SUBAGENT_MAX_STEPS = 10;
const SUMMARY_MAX_CHARS = 8000;
/** Room kept in the helper's context for one reply. */
const HELPER_REPLY_TOKENS = 1024;
/** Longest argument string kept on the chat card. */
const CARD_ARG_MAX_CHARS = 300;

export const SUBAGENT_SYSTEM_PROMPT = `You are a subagent of AgenticDeck, doing one job for the main agent in the user's workspace.
Use your tools to do the job, then reply with a final summary. The main agent sees only that last reply, so put everything it needs in it (file paths, line numbers, findings) and keep it concise.
You cannot ask questions and you cannot start other subagents.`;

const LAST_STEP_NOTE =
  '[Turn limit reached: no more tool calls. Reply now with your final summary of what you found and what is left.]';

/** A small second model, reserved until `release()` is called. */
export interface SubagentHelper {
  llm: LMStudioClient;
  modelId: string;
  maxContextTokens: number;
  release: () => void;
}

/** Reserves the helper for a job of this size; null = not available, so the main model does it. */
export type AcquireSubagentHelper = (request: {
  promptTokens: number;
  replyTokens: number;
  signal?: AbortSignal;
}) => Promise<SubagentHelper | null>;

export interface SubagentDeps {
  llm: LMStudioClient;
  model: string;
  maxContextTokens: number;
  /** Only asked for subagents whose tools are all read-only. */
  acquireHelper?: AcquireSubagentHelper;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  signal?: AbortSignal;
  sessionId: string;
  turnId: string;
  repoInstructions: string | null;
  repoMap: string | null;
  maxSteps: number;
  /** The parent's tools; the child gets a subset. */
  registry: ToolRegistry;
  usage: TurnUsageTracker;
  onEvent: (event: AgentEvent) => void;
  /** Counts the child's output into the turn's live total. */
  addOutputTokens: (tokens: number, streaming: boolean) => void;
  /** The child changed something, so the parent may read it again. */
  onWorkspaceChange: () => void;
  /** The parent's own tool execution: permission rules, approvals, checkpoint and diagnostics. */
  runToolCall: (tc: ToolCall, registry: ToolRegistry, parentToolCallId: string) => Promise<ToolExecutionResult>;
}

/** Runs the subagents of one turn: one at a time, at most `MAX_SUBAGENTS_PER_TURN`. */
export function createSubagentRunner(deps: SubagentDeps) {
  let started = 0;

  return async (args: Record<string, unknown>, toolCallId: string): Promise<ToolExecutionResult> => {
    const fail = (content: string): ToolExecutionResult => ({
      toolCallId,
      name: TASK_TOOL_NAME,
      isError: true,
      content,
    });

    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return fail('The "prompt" argument is required: describe the job for the subagent.');
    const description =
      (typeof args.description === 'string' && args.description.trim()) || prompt.split(/\r?\n/)[0].slice(0, 60);

    const available = deps.registry
      .list()
      .map((t) => t.name)
      .filter((n) => !SUBAGENT_FORBIDDEN_TOOLS.includes(n));
    const requested = Array.isArray(args.tools) ? args.tools.map(String) : [];
    const refused = requested.filter((n) => !available.includes(n));
    if (refused.length > 0) {
      return fail(`A subagent cannot use: ${refused.join(', ')}. Available: ${available.join(', ')}.`);
    }
    const names = requested.length > 0 ? requested : SUBAGENT_DEFAULT_TOOLS.filter((n) => available.includes(n));

    if (started >= MAX_SUBAGENTS_PER_TURN) {
      return fail(`Only ${MAX_SUBAGENTS_PER_TURN} subagents can run per turn. Do the rest of the work yourself.`);
    }
    started++;

    // Registry order, so the child's tool definitions are deterministic
    const tools = new ToolRegistry(deps.registry.list().filter((t) => names.includes(t.name)));
    const run: SubagentRun = {
      description,
      prompt,
      tools: tools.list().map((t) => t.name),
      status: 'running',
      steps: 0,
      calls: [],
      inputTokens: 0,
      outputTokens: 0,
    };
    const snapshot = (): SubagentRun => ({ ...run, calls: run.calls.map((c) => ({ ...c })) });
    const report = () =>
      deps.onEvent({
        type: 'subagent_progress',
        sessionId: deps.sessionId,
        turnId: deps.turnId,
        toolCallId,
        run: snapshot(),
      });
    const finish = (status: SubagentRun['status'], content: string): ToolExecutionResult => {
      run.status = status;
      report();
      return {
        toolCallId,
        name: TASK_TOOL_NAME,
        isError: status === 'error' || status === 'aborted',
        content,
        metadata: { subagent: snapshot() },
      };
    };

    const message = (role: StoredMessage['role'], content: string, extra?: Partial<StoredMessage>): StoredMessage => ({
      id: `sub_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: deps.sessionId,
      turnId: deps.turnId,
      role,
      content,
      createdAt: Date.now(),
      ...extra,
    });

    // The child's own context: never stored, never shown to the parent model
    const task = message('user', prompt);
    const repeats = new RepeatDetector(deps.onWorkspaceChange);
    let history: StoredMessage[] = [];
    let compactedSummary: string | null = null;
    const toolSchemas = tools.schemas();
    const toolSchemasTokens = Math.ceil(JSON.stringify(toolSchemas).length / 3.8);
    const buildMessages = (messages: StoredMessage[]) =>
      storedMessagesToLLM(messages, {
        systemPrompt: SUBAGENT_SYSTEM_PROMPT,
        compactedSummary,
        repoInstructions: deps.repoInstructions,
        repoMap: deps.repoMap,
        codeSearch: tools.get('search_code') !== undefined,
      });
    report();

    const readOnly = tools.list().every((t) => t.riskLevel === 'read');
    let helper: SubagentHelper | null = null;
    const dropHelper = () => {
      helper?.release();
      helper = null;
    };
    try {
      for (let step = 0; step < deps.maxSteps; step++) {
        if (deps.signal?.aborted) return finish('aborted', 'The subagent was stopped by the user.');
        const lastStep = step === deps.maxSteps - 1;

        let llmMessages = buildMessages([task, ...history]);
        let estimate = computeContextUsage(llmMessages, deps.maxContextTokens, 0, toolSchemasTokens);
        if (estimate.ratio >= 0.72 && history.length > 8) {
          const compacted = compactHistory(history, compactedSummary);
          if (compacted) {
            repeats.forget(compacted.dropped.map((m) => m.id));
            history = compacted.kept;
            compactedSummary = compacted.summary;
            llmMessages = buildMessages([task, ...history]);
            estimate = computeContextUsage(llmMessages, deps.maxContextTokens, 1, toolSchemasTokens);
          }
        }
        if (lastStep && step > 0) {
          const last = llmMessages[llmMessages.length - 1];
          llmMessages[llmMessages.length - 1] = { ...last, content: `${String(last.content ?? '')}\n\n${LAST_STEP_NOTE}` };
        }

        let streamedChars = 0;
        const onDelta = (delta: string) => {
          streamedChars += delta.length;
          deps.addOutputTokens(Math.ceil(streamedChars / 3.8), true);
        };
        const ask = (llm: LMStudioClient, model: string) => {
          streamedChars = 0;
          return llm.streamChat({
            model,
            messages: llmMessages,
            tools: lastStep ? undefined : toolSchemas,
            reasoningEffort: deps.reasoningEffort,
            signal: deps.signal,
            onTextDelta: onDelta,
            onThinkingDelta: onDelta,
          });
        };

        const promptTokens = estimate.estimatedTokens;
        if (step === 0 && readOnly && deps.acquireHelper) {
          const request = { promptTokens, replyTokens: HELPER_REPLY_TOKENS, signal: deps.signal };
          helper = await deps.acquireHelper(request).catch(() => null);
          if (deps.signal?.aborted) return finish('aborted', 'The subagent was stopped by the user.');
        }
        // The main model takes over rather than cut the history to the helper's smaller context
        if (helper && !fitsContext(promptTokens, HELPER_REPLY_TOKENS, helper.maxContextTokens)) dropHelper();

        let reply;
        if (helper) {
          reply = await ask(helper.llm, helper.modelId).catch(() => undefined);
          // A load of the main model can stop the helper at any time. The history is all here and
          // nothing was changed, so the main model goes on from the same point.
          const empty = !reply || (reply.toolCalls.length === 0 && !reply.content.trim());
          if (empty && !deps.signal?.aborted) {
            reply = undefined;
            dropHelper();
          }
        }
        try {
          deps.signal?.throwIfAborted();
          reply ??= await ask(deps.llm, deps.model);
        } catch (err) {
          if (deps.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            return finish('aborted', 'The subagent was stopped by the user.');
          }
          return finish('error', `The subagent failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        const input = reply.usage?.promptTokens ?? estimate.estimatedTokens;
        const output = reply.usage?.completionTokens ?? Math.ceil(streamedChars / 3.8);
        deps.usage.add({
          inputTokens: input,
          outputTokens: output,
          estimated: reply.usage?.promptTokens === undefined || reply.usage?.completionTokens === undefined,
          timings: reply.timings,
        });
        deps.addOutputTokens(output, false);
        run.inputTokens += input;
        run.outputTokens += output;
        run.steps = step + 1;

        const calls = lastStep ? [] : reply.toolCalls;
        if (calls.length === 0) {
          const summary = reply.content.trim().slice(0, SUMMARY_MAX_CHARS);
          if (lastStep) {
            return finish(
              'turn_limit',
              summary
                ? `${summary}\n\n(The subagent hit its turn limit, so this may be incomplete.)`
                : 'The subagent reached its turn limit without a summary.'
            );
          }
          if (!summary) return finish('error', 'The subagent returned an empty reply.');
          return finish('completed', summary);
        }

        history.push(message('assistant', reply.content, { toolCalls: calls }));
        for (const tc of calls) {
          if (deps.signal?.aborted) return finish('aborted', 'The subagent was stopped by the user.');
          const card: SubagentRun['calls'][number] = {
            // Ids from the child's replies must not collide with the parent's
            id: `${toolCallId}:${run.calls.length}`,
            name: tc.name,
            arguments: shortArguments(tc.arguments),
            status: 'running',
          };
          run.calls.push(card);
          report();
          const result = await deps.runToolCall({ ...tc, id: card.id }, tools, toolCallId);
          card.status = result.isError ? 'error' : 'ok';
          if (result.isError) card.error = result.content.slice(0, CARD_ARG_MAX_CHARS);
          report();
          const toolMsg = message('tool', result.content, {
            toolCallId: tc.id,
            toolName: tc.name,
            isError: result.isError,
            images: result.images,
          });
          const verdict = repeats.observe(tc, tools.get(tc.name)?.riskLevel, result, toolMsg.id);
          if (verdict === 'stop') return finish('error', repeatStopReason(tc.name));
          if (verdict === 'warn') toolMsg.content = `${toolMsg.content}\n\n${repeatNote(tc.name)}`;
          history.push(toolMsg);
        }
      }
      return finish('turn_limit', 'The subagent reached its turn limit without a summary.');
    } finally {
      dropHelper();
    }
  };
}

function shortArguments(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args ?? {}).map(([key, value]) => [
      key,
      typeof value === 'string' && value.length > CARD_ARG_MAX_CHARS ? `${value.slice(0, CARD_ARG_MAX_CHARS)}…` : value,
    ])
  );
}
