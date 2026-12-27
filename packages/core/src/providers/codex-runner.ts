import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { getAugmentedEnv } from '../config/env.js';
import { CheckpointManager } from '../git/checkpoint-manager.js';
import type {
  AgentEvent,
  ApprovalMode,
  CheckpointInfo,
  CodexCliStatus,
  MessageAttachment,
  MessageImage,
  PlanItem,
  StoredMessage,
  ThinkingMode,
  ToolCall,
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

const execFileAsync = promisify(execFile);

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
  const after: string[] = [];
  // Without a Windows sandbox, Codex treats every write as needing approval
  if ((options.platform ?? process.platform) === 'win32' && !options.hasWindowsSandboxSetting) {
    after.push('-c', 'windows.sandbox="unelevated"');
  }
  if (options.readOnly) {
    for (const name of options.mcpServers ?? []) after.push('-c', `mcp_servers.${name}.enabled=false`);
  }
  if (writable) {
    for (const name of options.mcpServers ?? []) {
      after.push('-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`);
    }
  }
  return { before: ['-a', 'never', '-s', writable ? 'workspace-write' : 'read-only'], after };
}

export const CODEX_READ_ONLY_NOTE =
  '[AgenticDeck] This turn is read-only (approval mode "ask"; Codex cannot prompt here). Do not try to change files: explain the change, and say that switching the approval mode lets you apply it.';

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
  const images: string[] = [];
  const fileLines: string[] = [];
  for (const att of options.attachments ?? []) {
    if (!att.savedPath) continue;
    if (att.kind === 'image') images.push(att.savedPath);
    else fileLines.push(`- ${att.name} (${att.mimeType || 'file'}, ${att.size} bytes): ${att.savedPath}`);
  }
  let stdin = options.prompt.trim() || 'Please inspect the attached file(s).';
  if (fileLines.length > 0) stdin += `\n\n[Attached files saved on disk]\n${fileLines.join('\n')}`;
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

/** Drops the shell wrapper Codex puts around commands (`powershell.exe -Command '…'`, `bash -lc '…'`). */
export function unwrapShellCommand(command: string): string {
  const m = /^"?[^"']*?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|(?:ba|z)?sh)"?\s+(?:-NoProfile\s+)?(?:-Command|-l?c)\s+([\s\S]+)$/i.exec(
    command
  );
  const inner = (m?.[1] ?? command).trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(inner);
  return quoted ? quoted[2]! : inner;
}

export interface CodexItem {
  id?: string;
  type?: string;
  status?: string;
  text?: string;
  message?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  changes?: Array<{ path?: string; kind?: string }>;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: { message?: string } | null;
  query?: string;
  items?: Array<{ text?: string; completed?: boolean }>;
}

export interface CodexToolUse {
  call: ToolCall;
  output: string;
  isError: boolean;
  filePath?: string;
  /** Images an MCP tool returned (e.g. a browser screenshot). */
  images?: MessageImage[];
}

/** Image blocks of an MCP result (`mimeType`, or `mime_type` as some serializers write it). */
export function mcpResultImages(result: unknown): MessageImage[] {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  const images: MessageImage[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    if (o.type !== 'image' || typeof o.data !== 'string') continue;
    const mime = typeof o.mimeType === 'string' ? o.mimeType : typeof o.mime_type === 'string' ? o.mime_type : 'image/png';
    images.push({ mimeType: mime, data: o.data });
  }
  return images;
}

function mcpResultText(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  if (Array.isArray(content)) {
    const text = content
      .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n');
    if (text) return text;
    if (mcpResultImages(result).length) return '(image)';
  }
  return result == null ? '(completed)' : JSON.stringify(result, null, 2);
}

/** The tool calls a `codex exec --json` item stands for (a `file_change` can cover several files). */
export function codexToolUses(item: CodexItem, idPrefix: string): CodexToolUse[] {
  const id = `${idPrefix}_${item.id ?? crypto.randomUUID().slice(0, 6)}`;
  const failed = item.status === 'failed' || item.status === 'declined';
  switch (item.type) {
    case 'command_execution':
      return [
        {
          call: { id, name: 'Bash', arguments: { command: unwrapShellCommand(item.command ?? '') } },
          output: item.aggregated_output?.trim() || (failed ? '(command failed or was blocked by the sandbox)' : '(completed)'),
          isError: failed || Boolean(item.exit_code),
        },
      ];
    case 'file_change':
      return (item.changes ?? []).map((change, i) => ({
        call: {
          id: `${id}_${i}`,
          name: change.kind === 'add' ? 'Write' : 'Edit',
          arguments: { file_path: change.path ?? '', kind: change.kind ?? 'update' },
        },
        output: failed ? `Could not ${change.kind ?? 'update'} the file (blocked or rejected).` : `${change.kind ?? 'update'}: ${change.path ?? ''}`,
        isError: failed,
        filePath: change.path,
      }));
    case 'mcp_tool_call':
      return [
        {
          call: {
            id,
            name: `mcp__${item.server ?? 'server'}__${item.tool ?? 'tool'}`,
            arguments: item.arguments && typeof item.arguments === 'object' ? (item.arguments as Record<string, unknown>) : {},
          },
          output: item.error?.message ?? mcpResultText(item.result),
          isError: failed || Boolean(item.error),
          images: mcpResultImages(item.result),
        },
      ];
    case 'web_search':
      return [{ call: { id, name: 'WebSearch', arguments: { query: item.query ?? '' } }, output: '(searched)', isError: false }];
    default:
      return [];
  }
}

export function planFromCodexTodoList(item: CodexItem): PlanItem[] | null {
  const items = item.items;
  if (item.type !== 'todo_list' || !Array.isArray(items) || items.length === 0) return null;
  const current = items.findIndex((t) => !t.completed);
  return items.map((t, i) => ({
    id: `codex_${i + 1}`,
    title: t.text ?? '',
    status: t.completed ? 'completed' : i === current ? 'in_progress' : 'pending',
  }));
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
  /** Test hooks */
  binaryOverride?: string;
  argsOverride?: string[];
  skipAuthCheck?: boolean;
  codexHome?: string;
}

/**
 * Runs a turn with the user's installed OpenAI Codex CLI (`codex exec --json`)
 * in the workspace folder, streaming replies, tool calls and the plan, with the
 * same shadow Git checkpoints as the other CLI agents.
 */
export async function runCodexTurn(options: CodexTurnOptions): Promise<{ status: 'completed' | 'aborted' }> {
  const { sessionId, turnId, signal, onMessagePersist } = options;
  const usageTracker = new TurnUsageTracker();
  const onEvent = usageTracker.wrap(options.onEvent);
  const fail = (error: string, details?: TurnFailureDetails): never => {
    onEvent({ type: 'turn_error', sessionId, turnId, error, details });
    throw new TurnFailedError(error, details);
  };

  const env = getAugmentedEnv();
  const binary = options.binaryOverride ?? findCodexBinary(env);
  if (!binary) return fail(CODEX_NOT_FOUND_HINT);
  if (!options.skipAuthCheck && (await checkCodexAuthStatus(binary, env)).authenticated === false) {
    return fail('Codex CLI is not signed in yet. Click Sign in in the top bar to authenticate directly inside AgenticDeck.');
  }

  const checkpoints = options.checkpoints ?? new CheckpointManager();
  try {
    const cp = options.readOnly
      ? null
      : await checkpoints.createCheckpoint(options.workspacePath, sessionId, turnId, 'Before Codex turn');
    if (cp) {
      options.onCheckpointPersist?.(cp);
      onEvent({ type: 'checkpoint_created', sessionId, turnId, checkpoint: cp });
    }
  } catch {
    // Non-git workspace
  }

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
  let thinking = '';
  let replied = false;
  let lastWasReply = false;
  let ended = false;
  let streamedChars = 0;
  let eventUsage: Record<string, number> | null = null;
  const started = new Set<string>();

  const say = (role: 'assistant', content: string) => {
    const message: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId,
      role,
      content,
      thinking: thinking || undefined,
      createdAt: Date.now(),
    };
    thinking = '';
    replied = true;
    lastWasReply = true;
    onMessagePersist(message);
    onEvent({ type: 'assistant_message', sessionId, turnId, message });
  };

  const startTool = (use: CodexToolUse) => {
    if (started.has(use.call.id)) return;
    started.add(use.call.id);
    lastWasReply = false;
    onEvent({ type: 'tool_call_start', sessionId, turnId, toolCall: use.call, riskLevel: 'write' });
  };

  const finishTool = (use: CodexToolUse) => {
    startTool(use);
    lastWasReply = false;
    const message: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId,
      role: 'tool',
      content: use.output,
      toolCalls: [use.call],
      toolCallId: use.call.id,
      toolName: use.call.name,
      filePath: use.filePath,
      isError: use.isError,
      images: use.images?.length ? use.images : undefined,
      createdAt: Date.now(),
    };
    onMessagePersist(message);
    onEvent({
      type: 'tool_result',
      sessionId,
      turnId,
      message,
      result: {
        toolCallId: use.call.id,
        name: use.call.name,
        content: use.output,
        filePath: use.filePath,
        isError: use.isError,
        images: use.images?.length ? use.images : undefined,
      },
    });
  };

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
        options.onPlanPersist?.(plan);
        onEvent({ type: 'plan_updated', sessionId, turnId, plan });
      } else if (item.type === 'agent_message' && done && item.text?.trim()) {
        streamedChars += item.text.length;
        onEvent({ type: 'text_delta', sessionId, turnId, delta: item.text });
        onEvent({ type: 'stream_progress', sessionId, turnId, phase: 'responding', outputTokens: Math.ceil(streamedChars / 3.8) });
        say('assistant', item.text.trim());
      } else if (item.type === 'reasoning' && done && item.text) {
        const delta = thinking ? `\n\n${item.text}` : item.text;
        thinking += delta;
        onEvent({ type: 'thinking_delta', sessionId, turnId, delta });
      } else {
        for (const use of codexToolUses(item, `codex_${turnId}`)) (done ? finishTool : startTool)(use);
      }
    }
  };

  // Stopped while still preparing: an already-fired signal wouldn't reach the listener below
  if (signal?.aborted) {
    onEvent({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
    return { status: 'aborted' };
  }

  const run = await runCliProcess({
    binary,
    args: options.argsOverride ?? args,
    cwd: options.workspacePath,
    env,
    stdin,
    signal,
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
  const failed = cliTurnFailure('Codex CLI', run, { ended, replied, lastWasReply, agentError: failure, cause: lastError });
  if (failed) return fail(failed.error, failed.details);
  onEvent({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
  return { status: 'completed' };
}
