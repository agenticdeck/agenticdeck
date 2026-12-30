import { execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { CheckpointManager } from '../git/checkpoint-manager.js';
import { TurnFailedError } from '../agent/turn-failure.js';
import { cliSpawnFailure, cliTurnFailure, runCliProcess } from './cli-process.js';
import { parseClaudeRateLimitEvent } from './usage.js';
import { resolveClaudeModel } from './cli-models.js';
import type {
  UsageWindow,
  AgentEvent,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  CheckpointInfo,
  ClaudeCliStatus,
  EnvHygieneOptions,
  MessageAttachment,
  MessageImage,
  TurnFailureDetails,
  PermissionRule,
  PlanItem,
  SandboxConfig,
  StoredMessage,
  ToolCall,
  ToolRiskLevel,
} from '../types/index.js';
import { stripAnsi } from './cli-auth-manager.js';
import { ClaudePlanTracker } from '../agent/plan-sources.js';
import {
  claudeDisallowedTools,
  evaluatePermission,
  suggestRuleForToolCall,
} from '../permissions/permission-rules.js';
import { TurnUsageTracker, usageFromClaudeResult } from '../agent/turn-usage.js';

const execFileAsync = promisify(execFile);

const CLAUDE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

// Stay comfortably under Claude Code CLI's 10 MB stdin limit
const MAX_STREAM_JSON_BASE64_BYTES = 7 * 1024 * 1024;

function parseClaudeAuthOutput(raw: string, exitOk: boolean): {
  authenticated: boolean | null;
  accountInfo: string | null;
} {
  const trimmed = raw.trim();
  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
      const loggedIn =
        typeof parsed.loggedIn === 'boolean'
          ? parsed.loggedIn
          : typeof parsed.authenticated === 'boolean'
            ? parsed.authenticated
            : null;
      const parts = [
        typeof parsed.email === 'string' ? parsed.email : null,
        typeof parsed.authMethod === 'string'
          ? parsed.authMethod
          : typeof parsed.apiProvider === 'string'
            ? parsed.apiProvider
            : null,
        typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType : null,
      ].filter((v): v is string => Boolean(v && v.trim()));
      if (loggedIn !== null) {
        return {
          authenticated: loggedIn,
          accountInfo: parts.length > 0 ? parts.join(' · ') : null,
        };
      }
    } catch {
      // Fall through to text heuristics
    }
  }

  const lower = trimmed.toLowerCase();
  if (/unknown command|unrecognized|not a valid/i.test(lower)) {
    return { authenticated: null, accountInfo: null };
  }
  if (/not logged in|logged out|unauthenticated|please run \/login|no active/i.test(lower)) {
    return { authenticated: false, accountInfo: null };
  }
  if (exitOk && trimmed.length > 0) {
    const emailMatch = trimmed.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return {
      authenticated: true,
      accountInfo: emailMatch ? emailMatch[0] : trimmed.split(/\r?\n/)[0].slice(0, 80) || null,
    };
  }
  return { authenticated: exitOk ? true : false, accountInfo: null };
}

/**
 * Enables Claude Code's deferred MCP tool search by default so MCP schemas
 * are lazy-loaded on demand instead of sent on every turn.
 */
export function applyClaudeToolSearchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.ENABLE_TOOL_SEARCH === undefined) {
    env.ENABLE_TOOL_SEARCH = 'auto';
  }
  return env;
}

async function checkClaudeAuthStatus(
  binaryPath: string,
  env: NodeJS.ProcessEnv
): Promise<{ authenticated: boolean | null; accountInfo: string | null }> {
  const cleanEnv = { ...env };
  delete cleanEnv.CLAUDECODE;

  if (cleanEnv.ANTHROPIC_API_KEY && cleanEnv.ANTHROPIC_API_KEY.trim()) {
    return { authenticated: true, accountInfo: 'ANTHROPIC_API_KEY' };
  }

  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['auth', 'status'], {
      env: cleanEnv,
      timeout: 4500,
      windowsHide: true,
    });
    const parsed = parseClaudeAuthOutput(`${stdout}\n${stderr}`, true);
    if (parsed.authenticated !== null) return parsed;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; killed?: boolean };
    if (!e.killed) {
      const combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
      const parsed = parseClaudeAuthOutput(combined, false);
      if (parsed.authenticated !== null) return parsed;
    }
  }

  // Fallback for older Claude CLI builds without `claude auth status`: inspect ~/.claude/.credentials.json
  try {
    const credPath = path.join(os.homedir(), '.claude', '.credentials.json');
    if (fs.existsSync(credPath)) {
      const text = fs.readFileSync(credPath, 'utf8').trim();
      if (text.length > 2) {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.claudeAiOauth || parsed.accessToken || parsed.oauthAccount) {
          return { authenticated: true, accountInfo: 'Claude.ai credentials' };
        }
      }
    }
  } catch {
    // Ignore unreadable credentials file
  }

  return { authenticated: null, accountInfo: null };
}

export async function detectClaudeCli(): Promise<ClaudeCliStatus> {
  const env = { ...getAugmentedEnv() };
  delete env.CLAUDECODE;
  const binaryPath = findBinaryInPath('claude', env);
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
    checkClaudeAuthStatus(binaryPath, env),
  ]);

  return {
    available: true,
    binaryPath,
    version: versionResult,
    authenticated: authResult.authenticated,
    accountInfo: authResult.accountInfo,
  };
}

export interface ClaudeCodeTurnOptions {
  prompt: string;
  attachments?: MessageAttachment[];
  attachmentsDir?: string;
  workspacePath: string;
  sessionId: string;
  turnId: string;
  approvalMode: ApprovalMode;
  claudeSessionId?: string | null;
  /** Passed as --model (alias like 'opus' or a full model ID); null/empty = CLI default. */
  model?: string | null;
  /** Passed as --effort (low|medium|high). */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  /** Plan usage from Claude's `rate_limit_event` (5-hour / weekly utilization). */
  onUsage?: (windows: UsageWindow[]) => void;
  checkpoints?: CheckpointManager;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  onMessagePersist: (message: StoredMessage) => void;
  onClaudeSessionId?: (claudeSessionId: string) => void;
  onCheckpointPersist?: (checkpoint: CheckpointInfo) => void;
  /** Interactive permission prompt handler for `--permission-prompt-tool stdio` */
  requestApproval?: (request: ApprovalRequest) => Promise<ApprovalDecision>;
  onApprovalModeChange?: (mode: ApprovalMode) => void;
  /** Code review turn: every write is denied, whatever the mode or rules say. */
  readOnly?: boolean;
  /** Workspace permission rules: deny → `--disallowedTools` and auto-deny; allow → auto-approve prompts. */
  getPermissionRules?: () => PermissionRule[];
  /** Built-in baseline safety deny rules (default: true). */
  baselineSafety?: boolean;
  /** Skip loading repository `.mcp.json` servers via `--strict-mcp-config` (untrusted workspaces). */
  disableRepoMcp?: boolean;
  /** Optional child-process env secret stripping config (adds 'claude' profile automatically). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config for the Claude Code CLI process. */
  sandbox?: SandboxConfig;
  /** The chat's saved plan, so `TaskUpdate` calls can find items made in earlier turns. */
  plan?: PlanItem[];
  /** Saves the plan built from `TodoWrite` / `TaskCreate` / `TaskUpdate` calls. */
  onPlanPersist?: (plan: PlanItem[]) => void;
  /** Test hooks */
  binaryOverride?: string;
  argsOverride?: string[];
  skipAuthCheck?: boolean;
}

function inferClaudeToolRisk(toolName: string): ToolRiskLevel {
  const lower = toolName.toLowerCase();
  if (lower.includes('websearch') || lower.includes('webfetch') || lower.includes('fetch')) {
    return 'network';
  }
  if (lower.includes('bash') || lower.includes('powershell') || lower.includes('shell')) {
    return 'shell';
  }
  if (lower === 'read' || lower === 'glob' || lower === 'grep' || lower === 'ls') {
    return 'read';
  }
  return 'write';
}

/** Claude tools a read-only turn (code review, Plan first) may never use. */
export const CLAUDE_REVIEW_DISALLOWED = [
  'Bash',
  'PowerShell',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'KillShell',
  'Task',
  'Agent',
];

/**
 * Builds the CLI arguments and optional stream-json stdin payload for a Claude Code turn.
 * Exported for unit testing.
 */
export function buildClaudeCodeInvocation(options: {
  prompt: string;
  attachments?: MessageAttachment[];
  attachmentsDir?: string;
  approvalMode: ApprovalMode;
  claudeSessionId?: string | null;
  model?: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
  interactivePermissions?: boolean;
  /** Code review turn: every write tool is disallowed, no MCP server is loaded. */
  readOnly?: boolean;
  /** Skip loading repository `.mcp.json` servers (`--strict-mcp-config`). */
  disableRepoMcp?: boolean;
  /** Claude tool specs to pass as `--disallowedTools` (from deny permission rules). */
  disallowedTools?: string[];
}): { args: string[]; stdinPayload: string | null; keepStdinOpen: boolean } {
  const attachments = options.attachments ?? [];

  const contentBlocks: Array<Record<string, unknown>> = [];
  const referencedFileLines: string[] = [];
  let inlineBytesUsed = 0;
  let hasInlineMultimodal = false;

  for (const att of attachments) {
    const normalizedMime = att.mimeType.toLowerCase().split(';')[0].trim();
    const isInlineImage = CLAUDE_INLINE_IMAGE_MIMES.has(normalizedMime) && Boolean(att.data);
    const isInlinePdf = normalizedMime === 'application/pdf' && Boolean(att.data);

    if ((isInlineImage || isInlinePdf) && att.data && inlineBytesUsed + att.data.length <= MAX_STREAM_JSON_BASE64_BYTES) {
      inlineBytesUsed += att.data.length;
      hasInlineMultimodal = true;
      if (isInlineImage) {
        contentBlocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: normalizedMime,
            data: att.data,
          },
        });
      } else {
        contentBlocks.push({
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: att.data,
          },
        });
      }
      if (att.savedPath) {
        referencedFileLines.push(`- ${att.name} (attached inline above; also saved at ${att.savedPath})`);
      }
    } else if (att.savedPath) {
      referencedFileLines.push(
        `- ${att.name} (${att.mimeType || 'file'}, ${att.size} bytes): ${att.savedPath}`
      );
    }
  }

  let effectiveText = options.prompt.trim() || 'Please inspect the attached file(s).';
  if (referencedFileLines.length > 0) {
    effectiveText += `\n\n[Attached files available for inspection via Read tool]\n${referencedFileLines.join('\n')}`;
  }

  const useInteractivePermissions =
    (options.readOnly || options.approvalMode !== 'auto-all') && options.interactivePermissions !== false;

  const extraArgs: string[] = [];
  if (options.claudeSessionId) {
    extraArgs.push('--resume', options.claudeSessionId);
  }
  if (options.model?.trim()) {
    extraArgs.push('--model', options.model.trim());
  }
  if (options.effort) {
    extraArgs.push('--effort', options.effort);
  }
  if (options.attachmentsDir && attachments.length > 0) {
    extraArgs.push('--add-dir', options.attachmentsDir);
  }
  const disallowed = [...(options.disallowedTools ?? []), ...(options.readOnly ? CLAUDE_REVIEW_DISALLOWED : [])];
  if (disallowed.length > 0) {
    extraArgs.push('--disallowedTools', ...disallowed);
  }
  if (options.readOnly) {
    // `default` overrides a looser mode in the user's own settings; anything that asks is denied
    extraArgs.push('--strict-mcp-config', '--permission-mode', 'default');
    if (useInteractivePermissions) {
      extraArgs.push('--permission-prompt-tool', 'stdio');
    }
  } else {
    if (options.disableRepoMcp) {
      extraArgs.push('--strict-mcp-config');
    }
    if (options.approvalMode === 'auto-all') {
      extraArgs.push('--dangerously-skip-permissions');
    } else {
      if (options.approvalMode === 'auto-edit') {
        extraArgs.push('--permission-mode', 'acceptEdits');
      }
      if (useInteractivePermissions) {
        extraArgs.push('--permission-prompt-tool', 'stdio');
      }
    }
  }

  if (hasInlineMultimodal || useInteractivePermissions) {
    contentBlocks.push({ type: 'text', text: effectiveText });
    const streamJsonLine = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: contentBlocks,
      },
    });
    return {
      args: [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        ...extraArgs,
      ],
      stdinPayload: `${streamJsonLine}\n`,
      keepStdinOpen: useInteractivePermissions,
    };
  }

  return {
    args: [
      '-p',
      effectiveText,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...extraArgs,
    ],
    stdinPayload: null,
    keepStdinOpen: false,
  };
}

const CLAUDE_NOT_SIGNED_IN =
  'Claude Code CLI is not signed in. Click Sign in in the top bar to authenticate directly inside AgenticDeck.';

/**
 * Runs a turn using the user's locally installed Claude Code CLI (`claude -p`)
 * in the active workspace folder, streaming live assistant output, thinking,
 * tool calls, interactive permission prompts (`--permission-prompt-tool stdio`),
 * and MCP tool results (including Blender viewport screenshots)
 * right into local_code's UI, with automatic shadow Git checkpoints for Undo.
 */
export async function runClaudeCodeTurn(options: ClaudeCodeTurnOptions): Promise<{
  status: 'completed' | 'aborted';
}> {
  const {
    prompt,
    attachments,
    attachmentsDir,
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

  const env = { ...getAugmentedEnv() };
  // Avoid nested-session refusal if AgenticDeck was started from inside a Claude Code terminal
  delete env.CLAUDECODE;
  applyClaudeToolSearchEnv(env);

  const claudeBin = options.binaryOverride ?? findBinaryInPath('claude', env);
  if (!claudeBin) {
    return fail(
      'Claude Code CLI (`claude`) was not found in PATH. Install Claude Code or switch this chat back to LM Studio.'
    );
  }

  if (!options.skipAuthCheck) {
    const authCheck = await checkClaudeAuthStatus(claudeBin, env);
    if (authCheck.authenticated === false) {
      return fail(CLAUDE_NOT_SIGNED_IN);
    }
  }

  // Snapshot repo before Claude edits anything so Undo Turn works identically
  const checkpointManager = options.checkpoints ?? new CheckpointManager();
  try {
    // A read-only turn has nothing to undo
    const cp = options.readOnly
      ? null
      : await checkpointManager.createCheckpoint(workspacePath, sessionId, turnId, 'Before Claude Code turn');
    if (cp) {
      options.onCheckpointPersist?.(cp);
      onEvent({ type: 'checkpoint_created', sessionId, turnId, checkpoint: cp });
    }
  } catch {
    // Non-git workspace
  }

  const built = buildClaudeCodeInvocation({
    prompt,
    attachments,
    attachmentsDir,
    approvalMode,
    claudeSessionId: options.claudeSessionId,
    model: resolveClaudeModel(options.model, { cwd: workspacePath, env }),
    effort: options.effort,
    readOnly: options.readOnly,
    disableRepoMcp: options.disableRepoMcp,
    interactivePermissions: Boolean(options.requestApproval) && (options.readOnly || approvalMode !== 'auto-all'),
    disallowedTools: claudeDisallowedTools(options.getPermissionRules?.(), {
      baselineSafety: options.baselineSafety !== false,
    }),
  });
  const args = options.argsOverride ?? built.args;
  const stdinPayload = built.stdinPayload;
  const keepStdinOpen = built.keepStdinOpen;

  let replied = false;
  let lastWasReply = false;
  /** The run's `result` event said it ended without an error. */
  let ended = false;
  let agentError: string | null = null;
  let compacted = false;
  let finalResultText = '';
  let autoApproveRemainingTurn = false;
  const toolNameById = new Map<string, string>();
  // Plan checklist from TodoWrite / TaskCreate / TaskUpdate (full input arrives in `assistant` events).
  const planTracker = new ClaudePlanTracker(options.plan ?? []);
  const planSeenCallIds = new Set<string>();
  const emitPlan = (plan: PlanItem[] | null) => {
    if (!plan) return;
    options.onPlanPersist?.(plan);
    onEvent({ type: 'plan_updated', sessionId, turnId, plan });
  };
  const emittedToolCallIds = new Set<string>();

  // Partial streaming state (from --include-partial-messages stream_event lines)
  let sawPartialDeltaForStep = false;
  let cumulativeOutputTokens = 0;
  let currentStepOutputTokens = 0;
  let estimatedDeltaChars = 0;
  const partialToolBlocks = new Map<number, { id: string; name: string; inputJson: string }>();

  const emitEstimatedTokens = (phase: 'thinking' | 'responding' | 'tool') => {
    const estimated = Math.max(
      cumulativeOutputTokens + currentStepOutputTokens,
      Math.ceil(estimatedDeltaChars / 3.8)
    );
    onEvent({
      type: 'stream_progress',
      sessionId,
      turnId,
      outputTokens: estimated,
      phase,
    });
  };

  // Stopped while still preparing: an already-fired signal wouldn't reach the listener below
  if (signal?.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }

  let child: ChildProcess | null = null;

  const writeControlResponse = (
    requestId: string,
    responseBody: Record<string, unknown>
  ) => {
    if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    const frame = JSON.stringify({
      type: 'control_response',
      response: {
        request_id: requestId,
        subtype: 'success',
        response: responseBody,
      },
    });
    child.stdin.write(`${frame}\n`, 'utf8');
  };

  const handleControlRequest = (evt: Record<string, unknown>) => {
    const requestId = typeof evt.request_id === 'string' ? evt.request_id : '';
    const req = evt.request as Record<string, unknown> | undefined;
    if (!requestId || !req || req.subtype !== 'can_use_tool') return;

    const toolName =
      typeof req.tool_name === 'string' && req.tool_name ? req.tool_name : 'Tool';
    const toolInput =
      req.input && typeof req.input === 'object' && !Array.isArray(req.input)
        ? (req.input as Record<string, unknown>)
        : {};
    const suggestions = Array.isArray(req.permission_suggestions)
      ? req.permission_suggestions
      : [];
    const suppressAlways = Boolean(req.suppress_always_allow_rule);
    const rawReason =
      typeof req.decision_reason === 'string'
        ? stripAnsi(req.decision_reason).trim()
        : typeof req.description === 'string'
          ? stripAnsi(req.description).trim()
          : '';
    const blockedPath =
      typeof req.blocked_path === 'string' && req.blocked_path.trim()
        ? req.blocked_path.trim()
        : undefined;

    const permission = evaluatePermission(
      options.getPermissionRules?.(),
      toolName,
      toolInput,
      workspacePath,
      { baselineSafety: options.baselineSafety }
    );
    if (permission.verdict === 'deny') {
      writeControlResponse(requestId, {
        behavior: 'deny',
        message: `Blocked by a AgenticDeck workspace permission rule (deny ${permission.rule.kind} "${permission.rule.pattern}").`,
        interrupt: false,
      });
      return;
    }

    if (options.readOnly) {
      writeControlResponse(requestId, {
        behavior: 'deny',
        message: 'This is a read-only turn: nothing may be changed or run.',
        interrupt: false,
      });
      return;
    }

    if (autoApproveRemainingTurn || permission.verdict === 'allow') {
      writeControlResponse(requestId, {
        behavior: 'allow',
        updatedInput: toolInput,
        ...(suggestions.length > 0 && !suppressAlways
          ? { updatedPermissions: suggestions }
          : {}),
      });
      return;
    }

    if (!options.requestApproval) {
      writeControlResponse(requestId, {
        behavior: 'deny',
        message: 'Interactive approval handler is not attached.',
      });
      return;
    }

    const approvalId = `claudereq_${crypto.randomUUID().slice(0, 10)}`;
    const toolUseId =
      typeof req.tool_use_id === 'string' && req.tool_use_id
        ? req.tool_use_id
        : approvalId;
    const displayName =
      typeof req.display_name === 'string' && req.display_name
        ? req.display_name
        : toolName;

    const suggestedRule = suggestRuleForToolCall(toolName, toolInput, workspacePath) ?? undefined;
    const approvalReq: ApprovalRequest = {
      approvalId,
      sessionId,
      turnId,
      toolCall: {
        id: toolUseId,
        name: toolName,
        arguments: toolInput,
      },
      riskLevel: inferClaudeToolRisk(toolName),
      description: blockedPath
        ? `Claude wants to use ${displayName} (${blockedPath})`
        : `Claude wants to use ${displayName}`,
      reason: rawReason || undefined,
      blockedPath,
      canAlwaysAllow: (suggestions.length > 0 && !suppressAlways) || Boolean(suggestedRule),
      suggestedRule,
    };

    onEvent({
      type: 'tool_approval_required',
      sessionId,
      turnId,
      request: approvalReq,
    });

    void options
      .requestApproval(approvalReq)
      .then((decision) => {
        onEvent({
          type: 'tool_approval_resolved',
          sessionId,
          turnId,
          approvalId,
          decision,
        });

        if (decision.approved) {
          if (decision.upgradeMode) {
            options.onApprovalModeChange?.(decision.upgradeMode);
            if (decision.upgradeMode === 'auto-all') {
              autoApproveRemainingTurn = true;
            }
          }
          const shouldRemember =
            (decision.rememberPermission || decision.upgradeMode === 'auto-all') &&
            suggestions.length > 0 &&
            !suppressAlways;
          writeControlResponse(requestId, {
            behavior: 'allow',
            updatedInput: toolInput,
            ...(shouldRemember ? { updatedPermissions: suggestions } : {}),
          });
        } else {
          writeControlResponse(requestId, {
            behavior: 'deny',
            message: decision.feedback?.trim() || 'User denied permission.',
            interrupt: false,
          });
        }
      })
      .catch(() => {
        writeControlResponse(requestId, {
          behavior: 'deny',
          message: 'Permission prompt cancelled.',
          interrupt: true,
        });
      });
  };

  const handleEvent = (evt: Record<string, unknown>) => {
    // Capture Claude's session_id for seamless --resume continuity
    if (typeof evt.session_id === 'string' && evt.session_id) {
      options.onClaudeSessionId?.(evt.session_id);
    }

    if (evt.type === 'control_request') {
      handleControlRequest(evt);
      return;
    }

    if (evt.type === 'system' && evt.subtype === 'compact_boundary') {
      compacted = true;
      return;
    }

    if (evt.type === 'rate_limit_event') {
      const windows = parseClaudeRateLimitEvent(evt);
      if (windows) options.onUsage?.(windows);
      return;
    }

    // Real-time partial Anthropic streaming events (--include-partial-messages)
    if (evt.type === 'stream_event' && evt.event && typeof evt.event === 'object') {
      const inner = evt.event as Record<string, unknown>;
      const innerType = inner.type;

      if (innerType === 'message_start') {
        currentStepOutputTokens = 0;
        partialToolBlocks.clear();
        const msgObj = inner.message as { usage?: { output_tokens?: number } } | undefined;
        if (typeof msgObj?.usage?.output_tokens === 'number') {
          currentStepOutputTokens = msgObj.usage.output_tokens;
        }
      } else if (innerType === 'content_block_start') {
        const idx = typeof inner.index === 'number' ? inner.index : -1;
        const cb = inner.content_block as Record<string, unknown> | undefined;
        if (cb?.type === 'thinking') {
          emitEstimatedTokens('thinking');
        } else if (cb?.type === 'text') {
          emitEstimatedTokens('responding');
        } else if (cb?.type === 'tool_use' && typeof cb.name === 'string') {
          const callId =
            typeof cb.id === 'string' ? cb.id : `call_${crypto.randomUUID().slice(0, 10)}`;
          toolNameById.set(callId, cb.name);
          if (idx >= 0) {
            partialToolBlocks.set(idx, { id: callId, name: cb.name, inputJson: '' });
          }
          emitEstimatedTokens('tool');
        }
      } else if (innerType === 'content_block_delta') {
        const idx = typeof inner.index === 'number' ? inner.index : -1;
        const delta = inner.delta as Record<string, unknown> | undefined;
        if (!delta) return;

        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          sawPartialDeltaForStep = true;
          estimatedDeltaChars += delta.thinking.length;
          onEvent({ type: 'thinking_delta', sessionId, turnId, delta: delta.thinking });
          emitEstimatedTokens('thinking');
        } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          sawPartialDeltaForStep = true;
          estimatedDeltaChars += delta.text.length;
          onEvent({ type: 'text_delta', sessionId, turnId, delta: delta.text });
          emitEstimatedTokens('responding');
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          sawPartialDeltaForStep = true;
          estimatedDeltaChars += delta.partial_json.length;
          const block = partialToolBlocks.get(idx);
          if (block) {
            block.inputJson += delta.partial_json;
          }
          emitEstimatedTokens('tool');
        }
      } else if (innerType === 'content_block_stop') {
        const idx = typeof inner.index === 'number' ? inner.index : -1;
        const block = partialToolBlocks.get(idx);
        if (block) {
          partialToolBlocks.delete(idx);
          let parsedArgs: Record<string, unknown> = {};
          try {
            if (block.inputJson.trim()) {
              parsedArgs = JSON.parse(block.inputJson) as Record<string, unknown>;
            }
          } catch {
            parsedArgs = {};
          }
          if (!emittedToolCallIds.has(block.id)) {
            emittedToolCallIds.add(block.id);
            onEvent({
              type: 'tool_call_start',
              sessionId,
              turnId,
              toolCall: {
                id: block.id,
                name: block.name,
                arguments: parsedArgs,
              },
              riskLevel: 'write',
            });
          }
        }
      } else if (innerType === 'message_delta') {
        const usage = inner.usage as { output_tokens?: number } | undefined;
        if (typeof usage?.output_tokens === 'number' && usage.output_tokens > currentStepOutputTokens) {
          currentStepOutputTokens = usage.output_tokens;
          onEvent({
            type: 'stream_progress',
            sessionId,
            turnId,
            outputTokens: cumulativeOutputTokens + currentStepOutputTokens,
          });
        }
      }
      return;
    }

    if (evt.type === 'assistant' && evt.message && typeof evt.message === 'object') {
      const msg = evt.message as {
        content?: Array<Record<string, unknown>>;
        usage?: { output_tokens?: number };
      };
      if (typeof msg.usage?.output_tokens === 'number') {
        const stepOut = Math.max(currentStepOutputTokens, msg.usage.output_tokens);
        cumulativeOutputTokens += stepOut;
        currentStepOutputTokens = 0;
        onEvent({
          type: 'stream_progress',
          sessionId,
          turnId,
          outputTokens: cumulativeOutputTokens,
        });
      }

      const blocks = Array.isArray(msg.content) ? msg.content : [];
      let text = '';
      let thinking = '';
      const toolCalls: ToolCall[] = [];

      for (const block of blocks) {
        if (block.type === 'text' && typeof block.text === 'string') {
          text += block.text;
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          thinking += block.thinking;
        } else if (block.type === 'tool_use' && typeof block.name === 'string') {
          const callId =
            typeof block.id === 'string' ? block.id : `call_${crypto.randomUUID().slice(0, 10)}`;
          toolNameById.set(callId, block.name);
          const tc: ToolCall = {
            id: callId,
            name: block.name,
            arguments:
              block.input && typeof block.input === 'object'
                ? (block.input as Record<string, unknown>)
                : {},
          };
          toolCalls.push(tc);
          if (!planSeenCallIds.has(callId)) {
            planSeenCallIds.add(callId);
            emitPlan(planTracker.onToolUse(block.name, callId, tc.arguments));
          }
          if (!emittedToolCallIds.has(callId)) {
            emittedToolCallIds.add(callId);
            onEvent({
              type: 'tool_call_start',
              sessionId,
              turnId,
              toolCall: tc,
              riskLevel: 'write',
            });
          }
        }
      }

      // Only replay deltas if partial streaming events weren't emitted for this step
      if (!sawPartialDeltaForStep) {
        if (thinking) {
          onEvent({ type: 'thinking_delta', sessionId, turnId, delta: thinking });
        }
        if (text) {
          onEvent({ type: 'text_delta', sessionId, turnId, delta: text });
        }
      }
      sawPartialDeltaForStep = false;

      if (text || thinking || toolCalls.length > 0) {
        if (text.trim()) replied = true;
        if (text.trim() || toolCalls.length > 0) lastWasReply = toolCalls.length === 0;
        const stored: StoredMessage = {
          id: `msg_${crypto.randomUUID().slice(0, 12)}`,
          sessionId,
          turnId,
          role: 'assistant',
          content: text.trim(),
          thinking: thinking.trim() || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          createdAt: Date.now(),
        };
        onMessagePersist(stored);
        onEvent({ type: 'assistant_message', sessionId, turnId, message: stored });
      }
    } else if (evt.type === 'user' && evt.message && typeof evt.message === 'object') {
      // Tool results returned back to Claude (including Blender MCP screenshots!)
      const msg = evt.message as { content?: Array<Record<string, unknown>> };
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        if (block.type !== 'tool_result') continue;
        lastWasReply = false;
        const { text, images } = extractClaudeToolResultContent(block.content);
        const toolCallId =
          typeof block.tool_use_id === 'string'
            ? block.tool_use_id
            : `call_${crypto.randomUUID().slice(0, 8)}`;
        const resolvedToolName = toolNameById.get(toolCallId) ?? 'claude_tool';
        const isError = Boolean(block.is_error);
        if (!isError) emitPlan(planTracker.onToolResult(toolCallId, text));
        const stored: StoredMessage = {
          id: `msg_${crypto.randomUUID().slice(0, 12)}`,
          sessionId,
          turnId,
          role: 'tool',
          content: text,
          toolCallId,
          toolName: resolvedToolName,
          isError,
          images: images.length > 0 ? images : undefined,
          createdAt: Date.now(),
        };
        onMessagePersist(stored);
        onEvent({
          type: 'tool_result',
          sessionId,
          turnId,
          message: stored,
          result: {
            toolCallId,
            name: resolvedToolName,
            content: text,
            isError,
            images: images.length > 0 ? images : undefined,
          },
        });
      }
    } else if (evt.type === 'result') {
      // Each result closes one CLI run (more than one when messages are queued): add them up
      const resultUsage = usageFromClaudeResult(evt as Record<string, unknown>);
      if (resultUsage) usageTracker.add(resultUsage);
      if (typeof evt.result === 'string') {
        finalResultText = evt.result;
      }
      const subtype = typeof evt.subtype === 'string' ? evt.subtype : 'success';
      ended = !evt.is_error && subtype === 'success';
      agentError = ended ? null : claudeResultError(evt, subtype);
      if (!evt.origin && keepStdinOpen && child?.stdin && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    }
  };

  const claudeEnvHygiene: EnvHygieneOptions | false | undefined =
    options.envHygiene === true
      ? { profile: 'claude' }
      : typeof options.envHygiene === 'object'
        ? { profile: 'claude', ...options.envHygiene }
        : options.envHygiene;

  const run = await runCliProcess({
    binary: claudeBin,
    args,
    cwd: workspacePath,
    env,
    stdin: stdinPayload,
    keepStdinOpen,
    signal,
    envHygiene: claudeEnvHygiene,
    sandbox: options.sandbox,
    onJson: (evt, proc) => {
      child = proc;
      handleEvent(evt);
    },
  }).catch((err: unknown) => {
    const failure = cliSpawnFailure('Claude Code', err, workspacePath);
    return fail(failure.error, failure.details);
  });

  if (run.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }

  if (!ended && /not logged in|please run \/login|\/login isn't available/i.test(`${finalResultText}\n${run.stderr}`)) {
    return fail(CLAUDE_NOT_SIGNED_IN, { reason: 'agent_error', exitCode: run.exitCode });
  }

  // Built-in commands answer only in the result; `/compact` succeeds without any text
  const resultReply = finalResultText.trim() || (compacted ? 'Conversation compacted.' : '');
  if (!agentError && !replied && resultReply) {
    replied = true;
    lastWasReply = true;
    const stored: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId,
      role: 'assistant',
      content: resultReply,
      createdAt: Date.now(),
    };
    onMessagePersist(stored);
    onEvent({ type: 'assistant_message', sessionId, turnId, message: stored });
  }

  const failure = cliTurnFailure('Claude Code', run, { ended, replied, lastWasReply, agentError });
  if (failure) return fail(failure.error, failure.details);

  onEvent({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
  return { status: 'completed' };
}

/** The error text of a failed `result` event (`is_error`, or a subtype such as `error_max_turns`). */
function claudeResultError(evt: Record<string, unknown>, subtype: string): string {
  if (typeof evt.result === 'string' && evt.result.trim()) return evt.result.trim();
  const errors = Array.isArray(evt.errors) ? evt.errors.filter((e): e is string => typeof e === 'string') : [];
  if (errors.length > 0) return errors.join('\n');
  return subtype === 'success' ? 'Claude Code reported an error without details.' : `Claude Code stopped the turn (${subtype}).`;
}

function extractClaudeToolResultContent(raw: unknown): { text: string; images: MessageImage[] } {
  if (typeof raw === 'string') {
    return { text: raw, images: [] };
  }
  const textParts: string[] = [];
  const images: MessageImage[] = [];

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        textParts.push(obj.text);
      } else if (obj.type === 'image' && obj.source && typeof obj.source === 'object') {
        const src = obj.source as Record<string, unknown>;
        if (typeof src.data === 'string') {
          images.push({
            mimeType: typeof src.media_type === 'string' ? src.media_type : 'image/png',
            data: src.data,
          });
        }
      }
    }
  }

  return {
    text: textParts.join('\n').trim() || '(tool completed)',
    images,
  };
}
