import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  CheckpointInfo,
  PermissionRule,
  PlanItem,
  StoredMessage,
  SubagentRun,
  ToolCall,
  ToolExecutionResult,
  ToolRiskLevel,
} from '../types/index.js';
import {
  compactHistory,
  computeContextUsage,
  STATIC_SYSTEM_PROMPT,
  storedMessagesToLLM,
} from '../context/context-manager.js';
import { getRepoMap, repoMapBudget } from '../context/repo-map.js';
import { loadProjectInstructionsDetailed } from '../context/system-prompts.js';
import { CheckpointManager } from '../git/checkpoint-manager.js';
import { GitService } from '../git/git-service.js';
import type { GitHubService } from '../github/github-service.js';
import { ContextOverflowError, type LMStudioClient } from '../llm/lmstudio-client.js';
import type { ProcessManager } from '../process/process-manager.js';
import { ToolRegistry } from '../tools/registry.js';
import type { ToolContext } from '../tools/types.js';
import type { LspManager } from '../lsp/manager.js';
import { formatDiagnostics } from '../lsp/format.js';
import { evaluatePermission, suggestRuleForToolCall } from '../permissions/permission-rules.js';
import { TurnUsageTracker } from './turn-usage.js';
import { createSubagentRunner, SUBAGENT_MAX_STEPS } from './subagent.js';
import { createHookRunner } from '../hooks/hooks.js';
import { RepeatDetector, repeatNote, repeatStopReason } from './repeat-detector.js';
import { formatSkillsPreamble, listSkills } from '../skills/skills.js';
import { loadSkillTool } from '../tools/load-skill-tool.js';

export interface AgentLoopOptions {
  llm: LMStudioClient;
  model: string;
  maxContextTokens: number;
  workspacePath: string;
  sessionId: string;
  turnId: string;
  history: StoredMessage[];
  compactedSummary?: string | null;
  plan?: PlanItem[];
  approvalMode: ApprovalMode;
  /** Code review turn: only read tools run (no MCP, no hooks), whatever the approval mode or rules say. */
  readOnly?: boolean;
  /** Resolved system prompt (preset or per-chat override); defaults to the built-in prompt. */
  systemPrompt?: string;
  /** Send repo AGENTS.md / CLAUDE.md / LOCAL_CODE.md to the model (default true). */
  includeProjectInstructions?: boolean;
  /** Repo map budget in tokens (0 = off; undefined = default), capped to 10% of the context. */
  repoMapTokens?: number;
  /** Thinking control for reasoning models ('none' disables thinking); undefined = model default. */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  tools?: ToolRegistry;
  git?: GitService;
  checkpoints?: CheckpointManager;
  github?: GitHubService;
  processes?: ProcessManager;
  getGitHubToken?: () => Promise<string | null>;
  maxSteps?: number;
  /** Model calls one subagent may make (default `SUBAGENT_MAX_STEPS`). */
  subagentMaxSteps?: number;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  onMessagePersist: (message: StoredMessage) => void;
  onPlanPersist?: (plan: PlanItem[]) => void;
  onCompactionPersist?: (summary: string, droppedMessageIds: string[]) => void;
  onApprovalModeChange?: (mode: ApprovalMode) => void;
  onCheckpointPersist?: (checkpoint: CheckpointInfo) => void;
  requestApproval: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  /** Workspace permission rules, read before each tool call (so "Always allow" applies mid-turn). */
  getPermissionRules?: () => PermissionRule[];
  /** Hash of the folder's hooks file the user trusted; hooks run only when it matches. */
  trustedHooksHash?: string | null;
  /** Language servers: errors are appended to edits and the `diagnostics` tool uses them. */
  diagnostics?: LspManager;
  getCheckCommand?: () => string | null;
  /** Used by the `search_code` tool, which the caller registers when the index is ready. */
  searchCode?: ToolContext['searchCode'];
}

export function requiresApproval(mode: ApprovalMode, risk: ToolRiskLevel): boolean {
  if (risk === 'read') return false;
  if (mode === 'auto-all') return false;
  if (mode === 'auto-edit') {
    return risk !== 'write';
  }
  return true;
}

/** Appends the edited file's errors to the tool result, so the model sees them right away. */
async function appendDiagnostics(
  lsp: LspManager,
  workspacePath: string,
  result: ToolExecutionResult,
  signal?: AbortSignal
): Promise<ToolExecutionResult> {
  if (result.isError || !result.filePath) return result;
  try {
    const checked = await lsp.checkFile(workspacePath, path.resolve(workspacePath, result.filePath), signal);
    const errors = checked.status === 'ok' ? formatDiagnostics([checked.file]) : null;
    if (!errors) return result;
    return { ...result, content: `${result.content}\n\nErrors reported for this file:\n${errors.text}` };
  } catch {
    return result;
  }
}

export async function runAgentTurn(options: AgentLoopOptions): Promise<{
  status: 'completed' | 'aborted' | 'max_steps';
}> {
  const {
    llm,
    model,
    maxContextTokens,
    workspacePath,
    sessionId,
    turnId,
    signal,
    onEvent: emitEvent,
    onMessagePersist,
  } = options;
  // Reports the turn's tokens (and cost) once, just before it ends
  const usageTracker = new TurnUsageTracker();
  const onEvent = usageTracker.wrap(emitEvent);

  const allTools = options.tools ?? new ToolRegistry();
  // A read-only turn (code review, Plan first) is only offered the tools that read
  const registry = options.readOnly
    ? new ToolRegistry(allTools.list().filter((t) => t.riskLevel === 'read'))
    : allTools;
  const git = options.git ?? new GitService();
  const checkpointManager = options.checkpoints ?? new CheckpointManager();
  const maxSteps = options.maxSteps ?? 25;
  const overflowDir = path.join(os.tmpdir(), 'local_code_logs', sessionId);
  const instructionsResult =
    options.includeProjectInstructions === false
      ? null
      : await loadProjectInstructionsDetailed(workspacePath, { maxContextTokens });
  const repoInstructions = instructionsResult?.text ?? null;
  if (instructionsResult?.truncated) {
    onEvent({
      type: 'instructions_truncated',
      sessionId,
      turnId,
      originalChars: instructionsResult.originalChars,
      limitChars: instructionsResult.limitChars,
      maxContextTokens: instructionsResult.maxContextTokens,
      omittedSections: instructionsResult.omittedSections,
      ...(instructionsResult.partialSection ? { partialSection: instructionsResult.partialSection } : {}),
    });
  }
  // Built once per turn (cached per folder) so the preamble stays identical across steps
  const repoMap = await getRepoMap(workspacePath, repoMapBudget(options.repoMapTokens, maxContextTokens)).catch(
    () => null
  );
  // Resolved once per turn so the prompt stays byte-identical across steps (KV-cache reuse)
  const systemPrompt = options.systemPrompt?.trim() || STATIC_SYSTEM_PROMPT;

  let currentApprovalMode: ApprovalMode = options.approvalMode;
  let currentPlan: PlanItem[] = options.plan ? [...options.plan] : [];
  let compactedSummary: string | null = options.compactedSummary ?? null;
  let compactedCount = compactedSummary ? 1 : 0;
  let activeHistory: StoredMessage[] = [...options.history];
  let checkpointCreatedForTurn = false;
  let cumulativeOutputTokens = 0;
  const repeats = new RepeatDetector();

  // Skills and hooks are read once per turn: the preamble stays stable and a hooks file
  // edited mid-turn doesn't change what runs
  const skills = formatSkillsPreamble(await listSkills(workspacePath).catch(() => []));
  if (skills) registry.register(loadSkillTool);
  const hooks = await createHookRunner({
    workspacePath,
    sessionId,
    // Hooks run shell commands, so a read-only turn has none
    trustedHash: options.readOnly ? undefined : options.trustedHooksHash,
    signal,
  });

  const toolSchemas = registry.schemas();
  const codeSearch = registry.get('search_code') !== undefined;
  const toolSchemasTokens = Math.ceil(JSON.stringify(toolSchemas).length / 3.8);

  const maybeCompact = () => {
    const llmMsgs = storedMessagesToLLM(activeHistory, {
      systemPrompt,
      compactedSummary,
      repoInstructions,
      repoMap,
      codeSearch,
      skills,
      plan: currentPlan,
    });
    const usage = computeContextUsage(llmMsgs, maxContextTokens, compactedCount, toolSchemasTokens);
    onEvent({ type: 'context_usage', sessionId, turnId, usage });

    if (usage.ratio >= 0.72 && activeHistory.length > 8) {
      // Preserve the most recent 6 messages (and ensure we don't split a tool_call/tool pair)
      const compacted = compactHistory(activeHistory, compactedSummary);
      if (compacted) {
        const { dropped } = compacted;
        activeHistory = compacted.kept;
        compactedSummary = compacted.summary;
        compactedCount++;
        repeats.forget(dropped.map((m) => m.id));
        options.onCompactionPersist?.(
          compactedSummary,
          dropped.map((m) => m.id)
        );
        onEvent({
          type: 'compaction',
          sessionId,
          turnId,
          summary: compactedSummary,
          droppedCount: dropped.length,
        });
      }
    }
  };

  const runSubagent = createSubagentRunner({
    llm,
    model,
    maxContextTokens,
    reasoningEffort: options.reasoningEffort,
    signal,
    sessionId,
    turnId,
    repoInstructions,
    repoMap,
    maxSteps: options.subagentMaxSteps ?? SUBAGENT_MAX_STEPS,
    registry,
    usage: usageTracker,
    onEvent,
    onWorkspaceChange: () => repeats.reset(),
    addOutputTokens: (tokens, streaming) => {
      if (!streaming) cumulativeOutputTokens += tokens;
      onEvent({
        type: 'stream_progress',
        sessionId,
        turnId,
        outputTokens: cumulativeOutputTokens + (streaming ? tokens : 0),
        phase: 'tool',
      });
    },
    runToolCall: (tc, childRegistry, parentToolCallId) => runToolCall(tc, childRegistry, parentToolCallId),
  });

  /**
   * Runs one tool call with the permission rules, the approval gate, the checkpoint and the
   * diagnostics. Subagent calls (`parentToolCallId`) go through the very same path.
   */
  async function runToolCall(
    tc: ToolCall,
    tools: ToolRegistry,
    parentToolCallId?: string
  ): Promise<ToolExecutionResult> {
    const failed = (content: string): ToolExecutionResult => ({
      toolCallId: tc.id,
      name: tc.name,
      isError: true,
      content,
    });
    const tool = tools.get(tc.name);

    // Self-repair: invalid tool name or malformed JSON arguments
    if (!tool || tc.parseError) {
      return failed(
        !tool
          ? `Unknown tool "${tc.name}". Available tools: ${tools
              .list()
              .map((t) => t.name)
              .join(', ')}.`
          : `Invalid arguments for "${tc.name}": ${tc.parseError}. Please fix the JSON arguments and call the tool again.`
      );
    }

    const toolContext: ToolContext = {
      workspacePath,
      sessionId,
      turnId,
      overflowDir,
      signal,
      git,
      github: options.github,
      processes: options.processes,
      getGitHubToken: options.getGitHubToken,
      diagnostics: options.diagnostics,
      getCheckCommand: options.getCheckCommand,
      searchCode: options.searchCode,
      runSubagent: parentToolCallId ? undefined : runSubagent,
      onPlanUpdated: (nextPlan) => {
        currentPlan = nextPlan;
        options.onPlanPersist?.(nextPlan);
        onEvent({ type: 'plan_updated', sessionId, turnId, plan: nextPlan });
      },
    };
    // A call may turn out to run a shell command (a bad path fails later, in execute)
    const shellCommand = (await tool.resolveShellCommand?.(tc.arguments, toolContext).catch(() => null)) ?? null;
    const riskLevel: ToolRiskLevel = shellCommand ? 'shell' : tool.riskLevel;
    const action = shellCommand ? `Run check command: ${shellCommand}` : tool.describeAction(tc.arguments);
    const description = parentToolCallId ? `[Subagent] ${action}` : action;

    onEvent({ type: 'tool_call_start', sessionId, turnId, toolCall: tc, riskLevel, parentToolCallId });

    if (options.readOnly && riskLevel !== 'read') {
      return failed('This is a read-only turn: nothing may be changed or run. Describe it in your reply instead.');
    }

    // Workspace permission rules: deny blocks the call, allow skips the approval gate
    const rules = options.getPermissionRules?.();
    let permission = evaluatePermission(rules, tc.name, tc.arguments, workspacePath);
    if (shellCommand && permission.verdict !== 'deny') {
      permission = evaluatePermission(rules, 'run_command', { command: shellCommand }, workspacePath);
    }
    if (permission.verdict === 'deny') {
      return failed(
        `Blocked by a workspace permission rule (deny ${permission.rule.kind} "${permission.rule.pattern}"). Choose a different approach or ask the user.`
      );
    }

    // Hooks see a hidden shell command (a check command) as a `run_command` call
    const hookTool = shellCommand ? 'run_command' : tc.name;
    const hookArgs = shellCommand ? { command: shellCommand } : tc.arguments;
    const pre = await hooks?.preToolUse(hookTool, hookArgs);
    if (pre?.block) {
      return failed(`Blocked by a PreToolUse hook: ${pre.block}`);
    }
    const withNotes = (result: ToolExecutionResult, notes: string[]): ToolExecutionResult =>
      notes.length > 0 ? { ...result, content: `${result.content}\n\n${notes.join('\n')}` } : result;

    // Approval gate
    if (permission.verdict !== 'allow' && requiresApproval(currentApprovalMode, riskLevel)) {
      const suggestedRule =
        (shellCommand
          ? suggestRuleForToolCall('run_command', { command: shellCommand }, workspacePath)
          : suggestRuleForToolCall(tc.name, tc.arguments, workspacePath)) ?? undefined;
      const approvalRequest: ApprovalRequest = {
        approvalId: `apr_${crypto.randomUUID().slice(0, 10)}`,
        sessionId,
        turnId,
        toolCall: tc,
        riskLevel,
        description,
        canAlwaysAllow: Boolean(suggestedRule),
        suggestedRule,
      };
      onEvent({ type: 'tool_approval_required', sessionId, turnId, request: approvalRequest });

      const decision = await options.requestApproval(approvalRequest);
      onEvent({
        type: 'tool_approval_resolved',
        sessionId,
        turnId,
        approvalId: approvalRequest.approvalId,
        decision,
      });

      if (decision.upgradeMode) {
        currentApprovalMode = decision.upgradeMode;
        options.onApprovalModeChange?.(decision.upgradeMode);
      }

      if (!decision.approved) {
        return failed(
          decision.feedback
            ? `User rejected this action with feedback: ${decision.feedback}`
            : 'User rejected this action. Ask how they would like to proceed or choose a different approach.'
        );
      }
    }

    // Automatically snapshot the repo before the first mutating action in this turn
    if (!checkpointCreatedForTurn && (riskLevel === 'write' || riskLevel === 'shell')) {
      checkpointCreatedForTurn = true;
      try {
        const cp = await checkpointManager.createCheckpoint(
          workspacePath,
          sessionId,
          turnId,
          `Before ${action.slice(0, 60)}`
        );
        if (cp) {
          options.onCheckpointPersist?.(cp);
          onEvent({ type: 'checkpoint_created', sessionId, turnId, checkpoint: cp });
        }
      } catch {
        // Non-fatal if repo is not initialized with git
      }
    }

    try {
      const isFileEdit = tc.name === 'write_file' || tc.name === 'edit_file';
      if (isFileEdit) options.diagnostics?.noteWrite(workspacePath, String(tc.arguments.path ?? ''));
      const result = await tool.execute(
        tc.arguments,
        { ...toolContext, approvedCommand: shellCommand ?? undefined },
        tc.id
      );
      const post =
        hooks && !result.isError ? await hooks.postToolUse(hookTool, hookArgs, result.content) : [];
      // Checked after the hooks, so what a hook rewrote (a formatter) is what gets reported
      const checked =
        isFileEdit && options.diagnostics
          ? await appendDiagnostics(options.diagnostics, workspacePath, result, signal)
          : result;
      return withNotes(checked, [...(pre?.notes ?? []), ...post]);
    } catch (err) {
      return failed(`Tool "${tc.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) {
      onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
      return { status: 'aborted' };
    }

    maybeCompact();

    const llmMessages = storedMessagesToLLM(activeHistory, {
      systemPrompt,
      compactedSummary,
      repoInstructions,
      repoMap,
      codeSearch,
      skills,
      plan: currentPlan,
    });

    const usageBefore = computeContextUsage(
      llmMessages,
      maxContextTokens,
      compactedCount,
      toolSchemasTokens
    );
    onEvent({ type: 'context_usage', sessionId, turnId, usage: usageBefore });

    let stepStreamedChars = 0;
    let streamResult;
    try {
      streamResult = await llm.streamChat({
        model,
        messages: llmMessages,
        tools: toolSchemas,
        reasoningEffort: options.reasoningEffort,
        signal,
        onTextDelta: (delta) => {
          stepStreamedChars += delta.length;
          onEvent({ type: 'text_delta', sessionId, turnId, delta });
          onEvent({
            type: 'stream_progress',
            sessionId,
            turnId,
            outputTokens: cumulativeOutputTokens + Math.ceil(stepStreamedChars / 3.8),
            phase: 'responding',
          });
        },
        onThinkingDelta: (delta) => {
          stepStreamedChars += delta.length;
          onEvent({ type: 'thinking_delta', sessionId, turnId, delta });
          onEvent({
            type: 'stream_progress',
            sessionId,
            turnId,
            outputTokens: cumulativeOutputTokens + Math.ceil(stepStreamedChars / 3.8),
            phase: 'thinking',
          });
        },
      });
      const stepOutputTokens = streamResult.usage?.completionTokens ?? Math.ceil(stepStreamedChars / 3.8);
      cumulativeOutputTokens += stepOutputTokens;
      usageTracker.add({
        inputTokens: streamResult.usage?.promptTokens ?? usageBefore.estimatedTokens,
        outputTokens: stepOutputTokens,
        estimated: streamResult.usage?.promptTokens === undefined || streamResult.usage?.completionTokens === undefined,
        timings: streamResult.timings,
      });
      onEvent({
        type: 'stream_progress',
        sessionId,
        turnId,
        outputTokens: cumulativeOutputTokens,
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
        return { status: 'aborted' };
      }
      let message = err instanceof Error ? err.message : String(err);
      if (err instanceof ContextOverflowError) {
        // Show where the tokens go so the user knows what to trim
        const est = (text: string) => Math.ceil(text.length / 3.8);
        const historyTokens = Math.max(0, usageBefore.estimatedTokens - est(systemPrompt) - toolSchemasTokens);
        message +=
          `\n\nEstimated breakdown: system prompt ≈ ${est(systemPrompt).toLocaleString('en-US')} tokens` +
          (repoInstructions ? ` (+ project instructions ≈ ${est(repoInstructions).toLocaleString('en-US')})` : '') +
          (repoMap ? ` (+ repo map ≈ ${est(repoMap).toLocaleString('en-US')})` : '') +
          `, tool definitions ≈ ${toolSchemasTokens.toLocaleString('en-US')}, conversation ≈ ${historyTokens.toLocaleString('en-US')}.`;
      }
      onEvent({ type: 'turn_error', sessionId, turnId, error: message });
      throw err;
    }

    // A reply with no text, thinking or tool calls means generation failed silently;
    // don't store an empty assistant message (it would also pollute later prompts).
    if (!streamResult.content && !streamResult.thinking && streamResult.toolCalls.length === 0) {
      const error = `The model returned an empty reply${
        streamResult.finishReason ? ` (finish reason: ${streamResult.finishReason})` : ''
      }. Check LM Studio's server log, or try again.`;
      onEvent({ type: 'turn_error', sessionId, turnId, error });
      return { status: 'completed' };
    }

    const assistantMsg: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId,
      role: 'assistant',
      content: streamResult.content,
      thinking: streamResult.thinking || undefined,
      toolCalls: streamResult.toolCalls.length > 0 ? streamResult.toolCalls : undefined,
      createdAt: Date.now(),
    };

    activeHistory.push(assistantMsg);
    onMessagePersist(assistantMsg);
    onEvent({ type: 'assistant_message', sessionId, turnId, message: assistantMsg });

    // No tool calls means the model finished its turn
    if (streamResult.toolCalls.length === 0) {
      await hooks?.stop();
      onEvent({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
      return { status: 'completed' };
    }

    // Execute requested tool calls sequentially
    let repeatStop: string | null = null;
    for (const tc of streamResult.toolCalls) {
      if (signal?.aborted) {
        onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
        return { status: 'aborted' };
      }

      const messageId = `msg_${crypto.randomUUID().slice(0, 12)}`;
      let result: ToolExecutionResult;
      if (repeatStop) {
        // Every call still needs a result, or the history would be malformed next turn
        result = { toolCallId: tc.id, name: tc.name, isError: true, content: 'Not run: the turn was ended.' };
      } else {
        result = await runToolCall(tc, registry);
        const verdict = repeats.observe(tc, registry.get(tc.name)?.riskLevel, result, messageId);
        if (verdict === 'warn') result = { ...result, content: `${result.content}\n\n${repeatNote(tc.name)}` };
        if (verdict === 'stop') repeatStop = repeatStopReason(tc.name);
      }
      const toolMsg: StoredMessage = {
        id: messageId,
        sessionId,
        turnId,
        role: 'tool',
        content: result.content,
        toolCallId: tc.id,
        toolName: tc.name,
        isError: result.isError,
        diff: result.diff,
        filePath: result.filePath,
        images: result.images,
        subagent: result.metadata?.subagent as SubagentRun | undefined,
        createdAt: Date.now(),
      };

      activeHistory.push(toolMsg);
      onMessagePersist(toolMsg);
      onEvent({ type: 'tool_result', sessionId, turnId, message: toolMsg, result });
    }

    if (repeatStop) {
      await hooks?.stop();
      onEvent({ type: 'turn_error', sessionId, turnId, error: repeatStop, details: { reason: 'incomplete' } });
      return { status: 'completed' };
    }
  }

  await hooks?.stop();
  onEvent({ type: 'turn_complete', sessionId, turnId, status: 'max_steps' });
  return { status: 'max_steps' };
}

/**
 * Uses the local model to draft a clean conventional commit message from the git diff.
 */
export async function generateCommitMessage(
  llm: LMStudioClient,
  model: string,
  diff: string,
  statusSummary: string
): Promise<string> {
  const res = await llm.streamChat({
    model,
    temperature: 0.1,
    maxTokens: 120,
    messages: [
      {
        role: 'system',
        content:
          'You write concise, conventional git commit messages (e.g. "feat: add game pause menu"). Return ONLY the single-line commit message with no quotes or markdown.',
      },
      {
        role: 'user',
        content: `Changed files:\n${statusSummary}\n\nDiff excerpt:\n${diff.slice(0, 6000)}`,
      },
    ],
  });
  return res.content.split(/\r?\n/)[0].replace(/^["'`]+|["'`]+$/g, '').trim() || 'chore: update workspace';
}

/**
 * Uses the local model to draft a Pull Request title and structured markdown summary.
 */
export async function generatePrDraft(
  llm: LMStudioClient,
  model: string,
  params: { branch: string; base: string; commits: string; diff: string; contextHint?: string }
): Promise<{ title: string; body: string }> {
  const res = await llm.streamChat({
    model,
    temperature: 0.2,
    maxTokens: 600,
    messages: [
      {
        role: 'system',
        content:
          'You draft clear GitHub Pull Request titles and descriptions. Respond strictly in JSON: {"title": "...", "body": "..."} where body is concise markdown with "## Summary" and "## Changes" sections.',
      },
      {
        role: 'user',
        content: [
          `Branch: ${params.branch} -> ${params.base}`,
          params.contextHint ? `Task context: ${params.contextHint}` : '',
          `Commits:\n${params.commits || '(none)'}`,
          `Diff excerpt:\n${params.diff.slice(0, 8000)}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
  });

  try {
    const jsonMatch = res.content.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as { title?: string; body?: string };
      if (parsed.title) {
        return {
          title: parsed.title.trim(),
          body: (parsed.body ?? '').trim(),
        };
      }
    }
  } catch {
    // Fall back to clean deterministic format
  }

  return {
    title: `${params.branch.replace(/[-_/]+/g, ' ')}`.trim(),
    body: res.content.trim() || `## Summary\n\nChanges from branch \`${params.branch}\`.`,
  };
}
