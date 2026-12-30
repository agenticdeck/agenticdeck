import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { getAugmentedEnv } from '../config/env.js';
import { CheckpointManager } from '../git/checkpoint-manager.js';
import type {
  AgentEvent,
  ApprovalMode,
  CheckpointInfo,
  CodexCliStatus,
  EnvHygieneOptions,
  MessageAttachment,
  PlanItem,
  SandboxConfig,
  StoredMessage,
  ThinkingMode,
  TurnFailureDetails,
} from '../types/index.js';
import { TurnFailedError } from '../agent/turn-failure.js';
import { cliSpawnFailure, cliTurnFailure, runCliProcess } from './cli-process.js';
import { TurnUsageTracker } from '../agent/turn-usage.js';
import {
  CODEX_NOT_FOUND_HINT,
  codexHasWindowsSandboxSetting,
  codexMcpServerNames,
  findCodexBinary,
  findCodexSessionFile,
  getCodexHome,
  parseCodexTurnUsage,
} from './codex-files.js';
import { CodexTurnEmitter, codexToolUses, planFromCodexTodoList, type CodexItem } from './codex-events.js';

export * from './codex-events.js';

const execFileAsync = promisify(execFile);

const CODEX_NOT_SIGNED_IN =
  'Codex CLI is not signed in yet. Click Sign in in the top bar to authenticate directly inside AgenticDeck.';

/** `authenticated: false` only when Codex says so; null = couldn't tell. */
async function checkCodexAuthStatus(
  binaryPath: string,
  env: NodeJS.ProcessEnv
): Promise<{ authenticated: boolean | null; accountInfo: string | null }> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['login', 'status'], {
      env,
      timeout: 6000,
      windowsHide: true,
    });
    return { authenticated: true, accountInfo: codexAccountLine(`${stdout}\n${stderr}`) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; killed?: boolean };
    if (e.killed) return { authenticated: null, accountInfo: null };
    return {
      authenticated: /not logged in/i.test(`${e.stdout ?? ''}\n${e.stderr ?? ''}`) ? false : null,
      accountInfo: null,
    };
  }
}

/** "Logged in using ChatGPT" (other lines are warnings; an API key is printed masked, so it's dropped). */
export function codexAccountLine(output: string): string | null {
  const line = output.split(/\r?\n/).find((l) => /^\s*logged in/i.test(l));
  return line ? line.split(' - ')[0]!.trim().slice(0, 80) : null;
}

export async function detectCodexCli(): Promise<CodexCliStatus> {
  const env = getAugmentedEnv();
  const binaryPath = findCodexBinary(env);
  if (!binaryPath) {
    return { available: false, binaryPath: null, version: null, authenticated: false, accountInfo: null };
  }
  const [version, auth] = await Promise.all([
    execFileAsync(binaryPath, ['--version'], { env, timeout: 6000, windowsHide: true })
      .then(({ stdout }) => stdout.trim().split(/\r?\n/)[0] || null)
      .catch(() => null),
    checkCodexAuthStatus(binaryPath, env),
  ]);
  return { available: true, binaryPath, version, ...auth };
}

/** `codex --effort` has no "off": it maps to the lowest level. */
export function codexEffort(mode: ThinkingMode | null | undefined): Exclude<ThinkingMode, 'default' | 'none'> | null {
  if (!mode || mode === 'default') return null;
  return mode === 'none' ? 'low' : mode;
}

export interface CodexPermissionOptions {
  approvalMode: ApprovalMode;
  platform?: NodeJS.Platform;
  /** The user's config.toml already picks a Windows sandbox. */
  hasWindowsSandboxSetting?: boolean;
  /** MCP servers in Codex's config, approved in `auto-edit`. */
  mcpServers?: string[];
  /** Code review turn: read-only sandbox whatever the mode, MCP servers switched off. */
  readOnly?: boolean;
}

/** `-c` settings both Codex runners need: the Windows sandbox and what MCP servers may do. */
export function codexConfigOverrides(options: CodexPermissionOptions): string[] {
  const out: string[] = [];
  const auto = options.approvalMode === 'auto-all' && !options.readOnly;
  // Without a Windows sandbox, Codex treats every write as needing approval
  if (!auto && (options.platform ?? process.platform) === 'win32' && !options.hasWindowsSandboxSetting) {
    out.push('-c', 'windows.sandbox="unelevated"');
  }
  for (const name of options.mcpServers ?? []) {
    if (options.readOnly) out.push('-c', `mcp_servers.${name}.enabled=false`);
    else if (options.approvalMode !== 'ask') out.push('-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`);
  }
  return out;
}

/**
 * `codex exec` cannot ask the user anything: whatever would need approval just
 * fails. So each approval mode is a sandbox level:
 * - `ask` → read-only (nothing changes without the user switching mode);
 * - `auto-edit` → edits and sandboxed commands inside the folder, MCP tools approved;
 * - `auto-all` → no sandbox, no approvals.
 * `before` goes ahead of `exec`, `after` goes with the `exec` flags.
 */
export function codexPermissionArgs(options: CodexPermissionOptions): { before: string[]; after: string[] } {
  if (options.approvalMode === 'auto-all' && !options.readOnly) {
    return { before: [], after: ['--dangerously-bypass-approvals-and-sandbox'] };
  }
  const writable = options.approvalMode === 'auto-edit' && !options.readOnly;
  const after = codexConfigOverrides(options);
  return { before: ['-a', 'never', '-s', writable ? 'workspace-write' : 'read-only'], after };
}

export const CODEX_READ_ONLY_NOTE =
  '[AgenticDeck] This turn is read-only (approval mode "ask"; Codex cannot prompt here). Do not try to change files: explain the change, and say that switching the approval mode lets you apply it.';

/** A turn's prompt: images are passed by path, other attachments are listed in the text. */
export function codexPromptInput(
  prompt: string,
  attachments: MessageAttachment[] | undefined
): { text: string; images: string[] } {
  const images: string[] = [];
  const fileLines: string[] = [];
  for (const att of attachments ?? []) {
    if (!att.savedPath) continue;
    if (att.kind === 'image') images.push(att.savedPath);
    else fileLines.push(`- ${att.name} (${att.mimeType || 'file'}, ${att.size} bytes): ${att.savedPath}`);
  }
  let text = prompt.trim() || 'Please inspect the attached file(s).';
  if (fileLines.length > 0) text += `\n\n[Attached files saved on disk]\n${fileLines.join('\n')}`;
  return { text, images };
}

/**
 * Builds the `codex exec` arguments for a turn; the prompt goes on stdin.
 * Exported for unit testing.
 */
export function buildCodexInvocation(
  options: CodexPermissionOptions & {
    prompt: string;
    attachments?: MessageAttachment[];
    codexThreadId?: string | null;
    model?: string | null;
    effort?: ThinkingMode | null;
  }
): { args: string[]; stdin: string } {
  const { text, images } = codexPromptInput(options.prompt, options.attachments);
  let stdin = text;
  if (options.approvalMode === 'ask' && !options.readOnly) stdin += `\n\n${CODEX_READ_ONLY_NOTE}`;

  const permissions = codexPermissionArgs(options);
  const resume = options.codexThreadId || null;
  const args = [...permissions.before, 'exec', ...(resume ? ['resume'] : [])];
  // `-i` takes several values, so another flag must follow it
  for (const image of images) args.push('-i', image);
  args.push('--json', '--skip-git-repo-check', ...permissions.after);
  if (options.model?.trim()) args.push('--model', options.model.trim());
  const effort = codexEffort(options.effort);
  if (effort) args.push('--effort', effort);
  if (resume) args.push(resume);
  args.push('-');
  return { args, stdin };
}

export interface CodexTurnOptions {
  prompt: string;
  attachments?: MessageAttachment[];
  workspacePath: string;
  sessionId: string;
  turnId: string;
  approvalMode: ApprovalMode;
  codexThreadId?: string | null;
  /** Passed as --model (a slug from `codex debug models`); null/empty = CLI default. */
  model?: string | null;
  effort?: ThinkingMode | null;
  readOnly?: boolean;
  checkpoints?: CheckpointManager;
  signal?: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  onMessagePersist: (message: StoredMessage) => void;
  onPlanPersist?: (plan: PlanItem[]) => void;
  onThreadId?: (threadId: string) => void;
  onCheckpointPersist?: (checkpoint: CheckpointInfo) => void;
  /** Built-in baseline safety deny rules (used by app-server approvals; default: true). */
  baselineSafety?: boolean;
  /** Optional child-process env secret stripping config (adds 'codex' profile automatically). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config for the Codex CLI process. */
  sandbox?: SandboxConfig;
  /** Test hooks */
  binaryOverride?: string;
  argsOverride?: string[];
  skipAuthCheck?: boolean;
  codexHome?: string;
}

/** The binary to run a turn with, or why there can't be one. */
export async function findSignedInCodex(
  env: NodeJS.ProcessEnv,
  options: Pick<CodexTurnOptions, 'binaryOverride' | 'skipAuthCheck'>
): Promise<{ binary: string } | { error: string }> {
  const binary = options.binaryOverride ?? findCodexBinary(env);
  if (!binary) return { error: CODEX_NOT_FOUND_HINT };
  if (!options.skipAuthCheck && (await checkCodexAuthStatus(binary, env)).authenticated === false) {
    return { error: CODEX_NOT_SIGNED_IN };
  }
  return { binary };
}

/** The shadow Git checkpoint before a turn that may change files. */
export async function createCodexCheckpoint(
  options: CodexTurnOptions,
  onEvent: (event: AgentEvent) => void
): Promise<void> {
  if (options.readOnly) return;
  const { sessionId, turnId, workspacePath } = options;
  try {
    const checkpoints = options.checkpoints ?? new CheckpointManager();
    const cp = await checkpoints.createCheckpoint(workspacePath, sessionId, turnId, 'Before Codex turn');
    if (cp) {
      options.onCheckpointPersist?.(cp);
      onEvent({ type: 'checkpoint_created', sessionId, turnId, checkpoint: cp });
    }
  } catch {
    // Non-git workspace
  }
}

/**
 * Runs a turn with the user's installed OpenAI Codex CLI (`codex exec --json`)
 * in the workspace folder, streaming replies, tool calls and the plan, with the
 * same shadow Git checkpoints as the other CLI agents.
 */
export async function runCodexTurn(options: CodexTurnOptions): Promise<{ status: 'completed' | 'aborted' }> {
  const { sessionId, turnId, signal } = options;
  const usageTracker = new TurnUsageTracker();
  const onEvent = usageTracker.wrap(options.onEvent);
  const fail = (error: string, details?: TurnFailureDetails): never => {
    onEvent({ type: 'turn_error', sessionId, turnId, error, details });
    throw new TurnFailedError(error, details);
  };

  const env = getAugmentedEnv();
  const ready = await findSignedInCodex(env, options);
  if ('error' in ready) return fail(ready.error);
  const { binary } = ready;

  await createCodexCheckpoint(options, onEvent);

  const codexHome = options.codexHome ?? getCodexHome(env);
  const { args, stdin } = buildCodexInvocation({
    prompt: options.prompt,
    attachments: options.attachments,
    approvalMode: options.approvalMode,
    codexThreadId: options.codexThreadId,
    model: options.model,
    effort: options.effort,
    hasWindowsSandboxSetting: codexHasWindowsSandboxSetting(codexHome),
    mcpServers: codexMcpServerNames(codexHome),
    readOnly: options.readOnly,
  });

  let threadId = options.codexThreadId ?? null;
  let failure: string | null = null;
  let lastError: string | null = null;
  let ended = false;
  let eventUsage: Record<string, number> | null = null;
  const emit = new CodexTurnEmitter({ ...options, onEvent });

  const handleEvent = (raw: Record<string, unknown>) => {
    const event = raw as {
      type?: string;
      thread_id?: string;
      item?: CodexItem;
      usage?: Record<string, number>;
      message?: string;
      error?: { message?: string };
    };

    if (event.type === 'thread.started' && event.thread_id) {
      threadId = event.thread_id;
      options.onThreadId?.(event.thread_id);
    } else if (event.type === 'turn.started') {
      onEvent({ type: 'stream_progress', sessionId, turnId, phase: 'thinking' });
    } else if (event.type === 'turn.completed') {
      ended = true;
      eventUsage = event.usage ?? null;
    } else if (event.type === 'turn.failed') {
      failure = event.error?.message || lastError || 'Codex could not finish the turn.';
    } else if (event.type === 'error') {
      // Also used for retries, so it only counts if the turn then fails
      lastError = event.message ?? null;
    } else if (event.item && event.type?.startsWith('item.')) {
      const item = event.item;
      const done = event.type === 'item.completed';
      const plan = planFromCodexTodoList(item);
      if (plan) {
        emit.plan(plan);
      } else if (item.type === 'agent_message' && done && item.text?.trim()) {
        emit.text(item.text);
        emit.reply(item.text.trim());
      } else if (item.type === 'reasoning' && done && item.text) {
        emit.reasoning(`${emit.reasoningBreak()}${item.text}`);
      } else {
        for (const use of codexToolUses(item, `codex_${turnId}`)) {
          if (done) emit.finishTool(use);
          else emit.startTool(use);
        }
      }
    }
  };

  // Stopped while still preparing: an already-fired signal wouldn't reach the listener below
  if (signal?.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }

  const codexEnvHygiene: EnvHygieneOptions | false | undefined =
    options.envHygiene === true
      ? { profile: 'codex' }
      : typeof options.envHygiene === 'object'
        ? { profile: 'codex', ...options.envHygiene }
        : options.envHygiene;

  const run = await runCliProcess({
    binary,
    args: options.argsOverride ?? args,
    cwd: options.workspacePath,
    env,
    stdin,
    signal,
    envHygiene: codexEnvHygiene,
    sandbox: options.sandbox,
    onJson: handleEvent,
  }).catch((err: unknown) => {
    const spawnFailure = cliSpawnFailure('Codex CLI', err, options.workspacePath);
    return fail(spawnFailure.error, spawnFailure.details);
  });

  // Tokens of this turn only: the session file allows subtracting earlier turns
  let usage: ReturnType<typeof parseCodexTurnUsage> = null;
  if (threadId) {
    try {
      const file = await findCodexSessionFile(threadId, codexHome);
      if (file) usage = parseCodexTurnUsage(await fs.readFile(file, 'utf8'));
    } catch {
      // Fall back to the event below
    }
  }
  const reported = eventUsage as Record<string, number> | null;
  // The event counts the whole thread, so it only fits a thread's first turn
  if (!usage && reported && !options.codexThreadId) {
    usage = {
      inputTokens: reported.input_tokens ?? 0,
      cachedInputTokens: reported.cached_input_tokens ?? 0,
      outputTokens: reported.output_tokens ?? 0,
    };
  }
  if (usage) usageTracker.add(usage);

  if (run.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }
  const failed = cliTurnFailure('Codex CLI', run, {
    ended,
    replied: emit.replied,
    lastWasReply: emit.lastWasReply,
    agentError: failure,
    cause: lastError,
  });
  if (failed) return fail(failed.error, failed.details);
  onEvent({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
  return { status: 'completed' };
}
