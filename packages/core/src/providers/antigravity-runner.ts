import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { CheckpointManager } from '../git/checkpoint-manager.js';
import type {
  AgentEvent,
  AntigravityCliStatus,
  ApprovalMode,
  CheckpointInfo,
  EnvHygieneOptions,
  MessageAttachment,
  PlanItem,
  SandboxConfig,
  StoredMessage,
  ToolCall,
  TurnFailureDetails,
} from '../types/index.js';
import { isAgyPlanTool, planFromAgyUpdateSteps } from '../agent/plan-sources.js';
import { TurnUsageTracker } from '../agent/turn-usage.js';
import { TurnFailedError } from '../agent/turn-failure.js';
import { cliSpawnFailure, cliTurnFailure, runCliProcess } from './cli-process.js';

const execFileAsync = promisify(execFile);

function extractCleanAccountLine(raw: string): string | null {
  const cleaned = raw
    .replace(/\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~])/g, '')
    .trim();
  if (!cleaned) return null;
  const emailMatch = cleaned.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (emailMatch) return emailMatch[0];
  const firstLine = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return firstLine ? firstLine.slice(0, 80) : null;
}

async function checkAntigravityAuthStatus(
  binaryPath: string,
  env: NodeJS.ProcessEnv
): Promise<{ authenticated: boolean | null; accountInfo: string | null; keychainUnavailable?: boolean }> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['login', '--status'], {
      env,
      timeout: 4500,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`;
    const lower = combined.toLowerCase();
    if (/not logged in|not signed in|unauthenticated|signed out/i.test(lower)) {
      return { authenticated: false, accountInfo: null };
    }
    return {
      authenticated: true,
      accountInfo: extractCleanAccountLine(stdout || stderr),
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; killed?: boolean };
    if (e.killed) {
      return { authenticated: null, accountInfo: null };
    }
    const combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    if (/unknown flag|unknown command|unrecognized/i.test(combined)) {
      return { authenticated: null, accountInfo: null };
    }
    // agy keeps its login in the system keychain and says so when that isn't running
    const keychainUnavailable = /org\.freedesktop\.secrets|keyring.{0,20}unavailable/i.test(combined);
    return { authenticated: false, accountInfo: null, ...(keychainUnavailable && { keychainUnavailable }) };
  }
}

export async function detectAntigravityCli(): Promise<AntigravityCliStatus> {
  const env = getAugmentedEnv();
  const binaryPath = findBinaryInPath('agy', env);
  if (!binaryPath) {
    return {
      available: false,
      binaryPath: null,
      version: null,
      authenticated: false,
      accountInfo: null,
    };
  }

  const [versionResult, authResult] = await Promise.all([
    execFileAsync(binaryPath, ['--version'], {
      env,
      timeout: 4000,
      windowsHide: true,
    })
      .then(({ stdout }) => stdout.trim().split(/\r?\n/)[0] || null)
      .catch(() => null),
    checkAntigravityAuthStatus(binaryPath, env),
  ]);

  return {
    available: true,
    binaryPath,
    version: versionResult,
    authenticated: authResult.authenticated,
    accountInfo: authResult.accountInfo,
    ...(authResult.keychainUnavailable && { keychainUnavailable: true }),
  };
}

export interface AntigravityTurnOptions {
  prompt: string;
  attachments?: MessageAttachment[];
  /** Session attachments directory so `agy` can read attached files outside the workspace via `--add-dir`. */
  attachmentsDir?: string;
  workspacePath: string;
  sessionId: string;
  turnId: string;
  approvalMode: ApprovalMode;
  antigravityConversationId?: string | null;
  /** Passed as --model (an ID from `agy models`); null/empty = CLI default. */
  model?: string | null;
  /** Passed as --effort (none|low|medium|high). */
  effort?: 'none' | 'low' | 'medium' | 'high' | null;
  /** Code review turn: plan mode in a sandbox; whatever needs permission is auto-denied. */
  readOnly?: boolean;
  checkpoints?: CheckpointManager;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  onMessagePersist: (message: StoredMessage) => void;
  /** Saves the plan built from agy's `update_steps` tool calls. */
  onPlanPersist?: (plan: PlanItem[]) => void;
  onConversationId?: (conversationId: string) => void;
  onCheckpointPersist?: (checkpoint: CheckpointInfo) => void;
  /** Optional child-process env secret stripping config (adds 'antigravity' profile automatically). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config for the Antigravity CLI process. */
  sandbox?: SandboxConfig;
  /** Test hooks */
  binaryOverride?: string;
  argsOverride?: string[];
  skipAuthCheck?: boolean;
}

const AGY_EMBEDDED_EFFORT_RE = /(?:^|[-_])(?:none|low|medium|high|xhigh|max)$/i;

/**
 * Antigravity model IDs like `gemini-4-neon-high` or `claude-opus-5-5-low` bake
 * the effort level into the model name; passing `--effort` alongside them fails
 * in `agy` whenever the flag doesn't match the suffix.
 */
export function antigravityModelHasEmbeddedEffort(model: string | null | undefined): boolean {
  const trimmed = model?.trim();
  return Boolean(trimmed && AGY_EMBEDDED_EFFORT_RE.test(trimmed));
}

export const ANTIGRAVITY_READ_ONLY_NOTE =
  '[AgenticDeck] Approval mode is "ask" and Antigravity CLI cannot prompt interactively here: shell commands and file edits without saved allow-rules are auto-denied and stop the turn. Answer using read-only file tools only (skip shell commands unless already allowed), and tell the user to switch to Auto-Edit (for file edits) or Auto-All (for commands and edits) if changes or commands are needed.';

/**
 * Builds the `agy` CLI arguments for a headless streaming turn.
 * Exported for unit testing.
 */
export function buildAntigravityInvocation(options: {
  prompt: string;
  attachments?: MessageAttachment[];
  attachmentsDir?: string;
  approvalMode: ApprovalMode;
  antigravityConversationId?: string | null;
  model?: string | null;
  effort?: 'none' | 'low' | 'medium' | 'high' | null;
  readOnly?: boolean;
}): { args: string[] } {
  const attachments = options.attachments ?? [];
  const fileLines: string[] = [];
  const extraDirs = new Set<string>();
  if (options.attachmentsDir?.trim()) {
    extraDirs.add(options.attachmentsDir.trim());
  }

  for (const att of attachments) {
    if (att.savedPath) {
      fileLines.push(
        `- ${att.name} (${att.mimeType || 'file'}, ${att.size} bytes): ${att.savedPath}`
      );
      const dir = path.dirname(att.savedPath);
      if (dir && dir !== '.') {
        extraDirs.add(dir);
      }
    }
  }

  let effectivePrompt = options.prompt.trim() || 'Please inspect the attached file(s).';
  if (fileLines.length > 0) {
    effectivePrompt += `\n\n[Attached screenshots/files saved on disk — inspect them directly with view_file]\n${fileLines.join('\n')}`;
  }
  if (options.approvalMode === 'ask' && !options.readOnly) {
    effectivePrompt += `\n\n${ANTIGRAVITY_READ_ONLY_NOTE}`;
  }

  const args = ['-p', effectivePrompt, '--output-format', 'stream-json'];
  if (options.antigravityConversationId) {
    args.push('--conversation', options.antigravityConversationId);
  }
  for (const dir of extraDirs) {
    args.push('--add-dir', dir);
  }
  const model = options.model?.trim() || null;
  if (model) {
    args.push('--model', model);
  }
  if (options.effort && !antigravityModelHasEmbeddedEffort(model)) {
    args.push('--effort', options.effort);
  }
  if (options.readOnly) {
    args.push('--mode', 'plan', '--sandbox');
  } else if (options.approvalMode === 'auto-all') {
    args.push('--dangerously-skip-permissions');
  } else if (options.approvalMode === 'auto-edit') {
    args.push('--mode', 'accept-edits');
  }

  return { args };
}

/**
 * Runs a turn using the user's locally installed Google Antigravity CLI (`agy -p`)
 * in the active workspace folder, streaming live assistant text, tool invocations
 * with indented command/file sub-lines, and live token counts into local_code's UI,
 * with automatic shadow Git checkpoints for one-click Undo Turn.
 */
export async function runAntigravityTurn(options: AntigravityTurnOptions): Promise<{
  status: 'completed' | 'aborted';
}> {
  const {
    prompt,
    attachments,
    workspacePath,
    sessionId,
    turnId,
    approvalMode,
    signal,
    onEvent: emitEvent,
    onMessagePersist,
  } = options;
  // Reports the turn's tokens (and cost) once, just before it ends
  const usageTracker = new TurnUsageTracker();
  const onEvent = usageTracker.wrap(emitEvent);
  const fail = (error: string, details?: TurnFailureDetails): never => {
    onEvent({ type: 'turn_error', sessionId, turnId, error, details });
    throw new TurnFailedError(error, details);
  };

  const env = getAugmentedEnv();
  const agyBin = options.binaryOverride ?? findBinaryInPath('agy', env);
  if (!agyBin) {
    return fail(
      'Antigravity CLI (`agy`) was not found in PATH. Install it with `irm https://antigravity.google/cli/install.ps1 | iex` (Windows) or `curl -fsSL https://antigravity.google/cli/install.sh | bash` (Linux/macOS), then click Sign in in the top bar.'
    );
  }

  const authCheck = options.skipAuthCheck
    ? { authenticated: true, keychainUnavailable: false }
    : await checkAntigravityAuthStatus(agyBin, env);
  if (authCheck.authenticated === false) {
    return fail(
      authCheck.keychainUnavailable
        ? 'Antigravity CLI cannot read its login: the system keychain is not running in this session. On a Steam Deck, open AgenticDeck in Desktop Mode, where the login still works.'
        : 'Antigravity CLI is not signed in yet. Click Sign in in the top bar to authenticate directly inside AgenticDeck.'
    );
  }

  // Snapshot repo before Antigravity edits anything so Undo Turn works identically
  const checkpointManager = options.checkpoints ?? new CheckpointManager();
  try {
    const cp = options.readOnly
      ? null
      : await checkpointManager.createCheckpoint(workspacePath, sessionId, turnId, 'Before Antigravity turn');
    if (cp) {
      options.onCheckpointPersist?.(cp);
      onEvent({ type: 'checkpoint_created', sessionId, turnId, checkpoint: cp });
    }
  } catch {
    // Non-git workspace
  }

  const { args: builtArgs } = buildAntigravityInvocation({
    prompt,
    attachments,
    attachmentsDir: options.attachmentsDir,
    approvalMode,
    antigravityConversationId: options.antigravityConversationId,
    model: options.model,
    effort: options.effort,
    readOnly: options.readOnly,
  });
  const args = options.argsOverride ?? builtArgs;

  let replied = false;
  let lastWasReply = false;
  /** The `result` event said the turn ended without an error. */
  let ended = false;
  let finalResultText = '';
  let terminalError: string | null = null;
  let deniedActions: Array<{ action?: string; display_name?: string }> = [];
  /** Tool steps that failed on a permission check, to tell a stopped turn from one that worked around it. */
  let deniedSteps = 0;
  let totalOutputTokens = 0;

  const stepTextBuffers = new Map<number, string>();
  const startedToolSteps = new Set<number>();
  let lastPlanKey = '';
  const finalizedToolSteps = new Set<number>();

  // Stopped while still preparing: an already-fired signal wouldn't reach the listener below
  if (signal?.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }

  const handleEvent = (envelope: Record<string, unknown>) => {
    const eventKind = envelope.event;

    if (typeof envelope.conversation_id === 'string' && envelope.conversation_id) {
      options.onConversationId?.(envelope.conversation_id);
    }

    if (eventKind === 'init') {
      onEvent({
        type: 'stream_progress',
        sessionId,
        turnId,
        phase: 'thinking',
      });
      return;
    }

    if (eventKind === 'step_update' && envelope.step_update && typeof envelope.step_update === 'object') {
      const step = envelope.step_update as {
        conversation_id?: string;
        step_index?: number;
        state?: string;
        step_type?: string;
        tool_name?: string;
        text_delta?: string;
        usage?: { output_tokens?: number; thinking_tokens?: number };
        tool_info?: {
          name?: string;
          parameters?: Record<string, unknown>;
          output?: unknown;
          error?: { type?: string; message?: string };
        };
      };

      if (typeof step.conversation_id === 'string' && step.conversation_id) {
        options.onConversationId?.(step.conversation_id);
      }

      const stepIdx = typeof step.step_index === 'number' ? step.step_index : -1;

      if (step.usage) {
        const stepOut = (step.usage.output_tokens ?? 0) + (step.usage.thinking_tokens ?? 0);
        if (stepOut > 0) {
          totalOutputTokens += stepOut;
          onEvent({
            type: 'stream_progress',
            sessionId,
            turnId,
            outputTokens: totalOutputTokens,
          });
        }
      }

      if (step.step_type === 'agent_response') {
        if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
          const prev = stepTextBuffers.get(stepIdx) ?? '';
          stepTextBuffers.set(stepIdx, prev + step.text_delta);
          onEvent({ type: 'text_delta', sessionId, turnId, delta: step.text_delta });
          onEvent({
            type: 'stream_progress',
            sessionId,
            turnId,
            outputTokens: Math.max(
              totalOutputTokens,
              Math.ceil((prev.length + step.text_delta.length) / 3.8)
            ),
            phase: 'responding',
          });
        }

        if (step.state === 'DONE') {
          const fullText = (stepTextBuffers.get(stepIdx) ?? '').trim();
          stepTextBuffers.delete(stepIdx);
          if (fullText) {
            replied = true;
            lastWasReply = true;
            const stored: StoredMessage = {
              id: `msg_${crypto.randomUUID().slice(0, 12)}`,
              sessionId,
              turnId,
              role: 'assistant',
              content: fullText,
              createdAt: Date.now(),
            };
            onMessagePersist(stored);
            onEvent({ type: 'assistant_message', sessionId, turnId, message: stored });
          }
        }
        return;
      }

      if (step.step_type === 'tool') {
        lastWasReply = false;
        const toolName = step.tool_info?.name || step.tool_name || 'tool';
        const params =
          step.tool_info?.parameters && typeof step.tool_info.parameters === 'object'
            ? step.tool_info.parameters
            : {};
        const callId = `agy_${turnId}_${stepIdx >= 0 ? stepIdx : crypto.randomUUID().slice(0, 6)}`;
        const tc: ToolCall = {
          id: callId,
          name: toolName,
          arguments: params,
        };

        // `update_steps` carries agy's whole plan; show it as the chat's live checklist.
        if (isAgyPlanTool(toolName)) {
          const plan = planFromAgyUpdateSteps(params);
          const key = plan ? JSON.stringify(plan) : '';
          if (plan && key !== lastPlanKey) {
            lastPlanKey = key;
            options.onPlanPersist?.(plan);
            onEvent({ type: 'plan_updated', sessionId, turnId, plan });
          }
        }

        if (stepIdx >= 0 && !startedToolSteps.has(stepIdx)) {
          startedToolSteps.add(stepIdx);
          onEvent({
            type: 'tool_call_start',
            sessionId,
            turnId,
            toolCall: tc,
            riskLevel: 'write',
          });
        }

        const isTerminalToolState =
          step.state === 'DONE' ||
          step.state === 'ERROR' ||
          step.state === 'FAILED' ||
          step.state === 'CANCELLED';

        if (isTerminalToolState && (stepIdx < 0 || !finalizedToolSteps.has(stepIdx))) {
          if (stepIdx >= 0) finalizedToolSteps.add(stepIdx);
          const isError = Boolean(step.tool_info?.error) || step.state !== 'DONE';
          const denial = `${step.tool_info?.error?.type ?? ''} ${step.tool_info?.error?.message ?? ''}`;
          if (isError && /denied|permission/i.test(denial)) deniedSteps++;
          const rawOutput = step.tool_info?.error?.message
            ? step.tool_info.error.message
            : typeof step.tool_info?.output === 'string'
              ? step.tool_info.output
              : step.tool_info?.output !== undefined
                ? JSON.stringify(step.tool_info.output, null, 2)
                : isError
                  ? '(tool failed or denied)'
                  : '(completed)';

          const filePath =
            (typeof params.AbsolutePath === 'string' && params.AbsolutePath) ||
            (typeof params.TargetFile === 'string' && params.TargetFile) ||
            (typeof params.Path === 'string' && params.Path) ||
            (typeof params.file_path === 'string' && params.file_path) ||
            (typeof params.path === 'string' && params.path) ||
            undefined;

          const stored: StoredMessage = {
            id: `msg_${crypto.randomUUID().slice(0, 12)}`,
            sessionId,
            turnId,
            role: 'tool',
            content: rawOutput,
            toolCalls: [tc],
            toolCallId: callId,
            toolName,
            filePath,
            isError,
            createdAt: Date.now(),
          };
          onMessagePersist(stored);
          onEvent({
            type: 'tool_result',
            sessionId,
            turnId,
            message: stored,
            result: {
              toolCallId: callId,
              name: toolName,
              content: rawOutput,
              filePath,
              isError,
            },
          });
        }
        return;
      }
      return;
    }

    if (eventKind === 'result' && envelope.result && typeof envelope.result === 'object') {
      const res = envelope.result as {
        conversation_id?: string;
        status?: string;
        response?: string;
        error?: string;
        denied_actions?: Array<{ action?: string; display_name?: string }>;
        usage?: { output_tokens?: number; thinking_tokens?: number };
      };
      if (typeof res.conversation_id === 'string' && res.conversation_id) {
        options.onConversationId?.(res.conversation_id);
      }
      if (typeof res.response === 'string') {
        finalResultText = res.response;
      }
      const failed = /^(?:ERROR|FAILED|CANCELL?ED|TIMEOUT)$/i.test(res.status ?? '');
      ended = !failed;
      if (failed) {
        terminalError = (typeof res.error === 'string' && res.error.trim()) || `Antigravity CLI ended the turn with status ${res.status}.`;
      }
      if (Array.isArray(res.denied_actions) && res.denied_actions.length > 0) {
        deniedActions = res.denied_actions;
      }
      if (res.usage) {
        const out = (res.usage.output_tokens ?? 0) + (res.usage.thinking_tokens ?? 0);
        if (out > totalOutputTokens) {
          totalOutputTokens = out;
          onEvent({
            type: 'stream_progress',
            sessionId,
            turnId,
            outputTokens: totalOutputTokens,
          });
        }
      }
    }
  };

  const agyEnvHygiene: EnvHygieneOptions | false | undefined =
    options.envHygiene === true
      ? { profile: 'antigravity' }
      : typeof options.envHygiene === 'object'
        ? { profile: 'antigravity', ...options.envHygiene }
        : options.envHygiene;

  const run = await runCliProcess({
    binary: agyBin,
    args,
    cwd: workspacePath,
    env,
    signal,
    envHygiene: agyEnvHygiene,
    sandbox: options.sandbox,
    onJson: handleEvent,
  }).catch((err: unknown) => {
    const failure = cliSpawnFailure('Antigravity CLI', err, workspacePath);
    return fail(failure.error, failure.details);
  });

  if (run.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }

  if (!terminalError && !replied && finalResultText.trim()) {
    replied = true;
    // The reply came with the result, so it is the last thing agy did
    lastWasReply = true;
    const stored: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId,
      role: 'assistant',
      content: finalResultText.trim(),
      createdAt: Date.now(),
    };
    onMessagePersist(stored);
    onEvent({ type: 'assistant_message', sessionId, turnId, message: stored });
  }

  const failure = cliTurnFailure('Antigravity CLI', run, { ended, replied, lastWasReply, agentError: terminalError });

  // A denied action stops headless agy, even after some text. Not a failure when it went on and
  // replied after every denied step, or in a review, where denials are expected.
  const workedAround = replied && lastWasReply && (options.readOnly || deniedSteps >= deniedActions.length);
  if (!terminalError && deniedActions.length > 0 && !workedAround) {
    const names = Array.from(
      new Set(
        deniedActions.map((d) => {
          const label = d.display_name?.trim();
          const action = d.action?.trim();
          return label && action && label.toLowerCase() !== action.toLowerCase()
            ? `${label} (${action})`
            : label || action || 'tool';
        })
      )
    );
    return fail(
      `Antigravity CLI stopped ${replied ? 'before finishing' : 'without replying'} because headless mode cannot prompt for permission (${names.join(', ')}). ` +
        `Switch this chat to Auto-All (or Auto-Edit for file edits), or add an allow-rule in Antigravity's settings.json, then try again.`,
      { reason: 'denied', exitCode: run.exitCode, stderr: failure?.details.stderr }
    );
  }
  if (failure) return fail(failure.error, failure.details);

  onEvent({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
  return { status: 'completed' };
}
