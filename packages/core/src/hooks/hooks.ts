import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnIsolatedProcess, type IsolatedProcess } from '../process/process-isolation.js';
import {
  cleanupSandboxCommand,
  SandboxUnavailableError,
  wrapShellCommandForSandbox,
  type PreparedShellCommand,
  type WrapShellCommandOptions,
} from '../process/sandbox.js';
import type { EnvHygieneOptions, SandboxConfig } from '../types/index.js';

/**
 * Folder hooks for the local loop: `.localcode/hooks.json`, a subset of Claude Code's hook
 * format. Hooks are code from the folder, so they run only while the file's hash matches
 * the one the user trusted.
 */

export const HOOKS_FILE = '.localcode/hooks.json';
export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'Stop'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookCommand {
  event: HookEvent;
  /** Regular expression on the tool name; empty or `*` matches every tool. */
  matcher: string;
  command: string;
  timeoutMs: number;
}

export interface HooksFile {
  /** SHA-256 of the file's content. */
  hash: string;
  hooks: HookCommand[];
  error?: string;
}

const MAX_HOOKS_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 10_000;

/** Claude Code's names, so its matchers and scripts work unchanged. */
const CLAUDE_TOOL_NAMES: Record<string, string> = {
  run_command: 'Bash',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  list_dir: 'LS',
  grep: 'Grep',
  glob: 'Glob',
  task: 'Task',
  load_skill: 'Skill',
  update_plan: 'TodoWrite',
};

export function parseHooksConfig(text: string): { hooks: HookCommand[]; error?: string } {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    return { hooks: [], error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!data || typeof data !== 'object') return { hooks: [], error: 'The file must hold a JSON object.' };
  const root = ((data as { hooks?: unknown }).hooks ?? data) as Record<string, unknown>;
  const hooks: HookCommand[] = [];
  for (const event of HOOK_EVENTS) {
    const groups = root[event];
    if (!Array.isArray(groups)) continue;
    for (const group of groups as Array<{ matcher?: unknown; hooks?: unknown }>) {
      if (!group || !Array.isArray(group.hooks)) continue;
      const matcher = typeof group.matcher === 'string' ? group.matcher : '';
      for (const h of group.hooks as Array<{ type?: unknown; command?: unknown; timeout?: unknown }>) {
        if (!h || (h.type !== undefined && h.type !== 'command')) continue;
        if (typeof h.command !== 'string' || !h.command.trim()) continue;
        const seconds = Number(h.timeout);
        hooks.push({
          event,
          matcher,
          command: h.command,
          timeoutMs: seconds > 0 ? Math.min(MAX_TIMEOUT_MS, seconds * 1000) : DEFAULT_TIMEOUT_MS,
        });
      }
    }
  }
  return { hooks };
}

/** The folder's hooks file, or null when there is none. */
export async function loadHooksFile(workspacePath: string): Promise<HooksFile | null> {
  const file = path.join(workspacePath, HOOKS_FILE);
  let content: Buffer;
  try {
    if ((await fs.stat(file)).size > MAX_HOOKS_BYTES) return null;
    content = await fs.readFile(file);
  } catch {
    return null;
  }
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  return { hash, ...parseHooksConfig(content.toString('utf8')) };
}

export function hookMatches(matcher: string, toolName: string): boolean {
  if (!matcher || matcher === '*') return true;
  const names = [toolName, CLAUDE_TOOL_NAMES[toolName]].filter(Boolean) as string[];
  try {
    const re = new RegExp(`^(?:${matcher})$`);
    return names.some((n) => re.test(n));
  } catch {
    return names.includes(matcher);
  }
}

/** Translates a host Windows path inside `workspacePath` to the `/workspace` container mount path. */
export function translateHookProjectPath(hostOrRelPath: string, workspacePath: string): string {
  const resolvedWs = path.win32.resolve(workspacePath);
  const resolvedTarget = path.win32.resolve(resolvedWs, hostOrRelPath);
  const rel = path.win32.relative(resolvedWs, resolvedTarget);
  if (!rel) return '/workspace';
  if (!rel.startsWith('..') && !path.win32.isAbsolute(rel)) {
    return path.posix.join('/workspace', rel.split('\\').join('/'));
  }
  return resolvedTarget;
}

/** Tool arguments under our names plus Claude Code's (`file_path`, `old_string`, ...). */
function toolInput(
  args: Record<string, unknown>,
  workspacePath: string,
  translateToContainer: boolean
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...args };
  if (typeof args.path === 'string') {
    if (translateToContainer) {
      input.file_path = translateHookProjectPath(args.path, workspacePath);
      if (path.win32.isAbsolute(args.path)) {
        input.path = input.file_path;
      }
    } else {
      input.file_path = path.resolve(workspacePath, args.path);
    }
  }
  if (typeof args.old_text === 'string') input.old_string = args.old_text;
  if (typeof args.new_text === 'string') input.new_string = args.new_text;
  return input;
}

export interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when a sandboxed hook could not start because the sandbox was unavailable or failed to launch. */
  sandboxError?: string;
}

export interface RunHookCommandOptions {
  sandbox?: SandboxConfig;
  envHygiene?: EnvHygieneOptions | boolean;
  assertSandboxReady?: () => Promise<void>;
  sandboxOptions?: Omit<WrapShellCommandOptions, 'baseEnv' | 'extraEnv' | 'envHygiene'>;
}

export async function runHookCommand(
  hook: HookCommand,
  input: string,
  workspacePath: string,
  signal?: AbortSignal,
  options: RunHookCommandOptions = {}
): Promise<HookRun> {
  const { sandbox, envHygiene, assertSandboxReady, sandboxOptions } = options;
  const sandboxActive = Boolean(sandbox && sandbox.mode !== 'off');
  const effectivePlatform = sandboxOptions?.platform ?? process.platform;
  const isWinContainer = sandbox?.mode === 'container' && effectivePlatform === 'win32';
  const hookProjectDir = isWinContainer ? '/workspace' : workspacePath;

  // cmd.exe doesn't expand `$VAR`, and Claude Code hooks commonly use it for the project folder.
  // Inside a sandbox `/bin/sh -c` is used even on Windows (container), so keep `$CLAUDE_PROJECT_DIR`.
  const command =
    !sandboxActive && effectivePlatform === 'win32'
      ? hook.command.replace(/\$\{?CLAUDE_PROJECT_DIR\}?/g, '%CLAUDE_PROJECT_DIR%')
      : hook.command;

  if (sandboxActive && assertSandboxReady) {
    try {
      await assertSandboxReady();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { code: null, stdout: '', stderr: message, timedOut: false, sandboxError: message };
    }
  }

  let prepared: PreparedShellCommand;
  try {
    prepared = wrapShellCommandForSandbox(command, workspacePath, sandbox, {
      ...sandboxOptions,
      baseEnv: process.env,
      extraEnv: { CLAUDE_PROJECT_DIR: hookProjectDir },
      envHygiene,
    });
  } catch (err) {
    if (err instanceof SandboxUnavailableError) {
      return { code: null, stdout: '', stderr: err.message, timedOut: false, sandboxError: err.message };
    }
    throw err;
  }

  let isolated: IsolatedProcess;
  try {
    isolated = await spawnIsolatedProcess(prepared.command, prepared.args, {
      cwd: prepared.cwd,
      shell: prepared.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: prepared.env,
      label: 'AgenticDeck hook',
      scopePrefix: 'hook',
      onTerminate: prepared.containerName ? () => cleanupSandboxCommand(prepared) : undefined,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      code: sandboxActive ? null : 1,
      stdout: '',
      stderr: message,
      timedOut: false,
      ...(sandboxActive ? { sandboxError: message } : {}),
    };
  }
  const { child } = isolated;
  return new Promise<HookRun>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let sandboxError: string | undefined;
    const stop = () => {
      void isolated.terminateTree({ immediate: true });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, hook.timeoutMs);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      void Promise.race([
        isolated.cleanupSurvivors({ graceMs: 500 }),
        new Promise<void>((r) => setTimeout(r, 2000).unref()),
      ]).then(() => resolve({ code, stdout, stderr, timedOut, ...(sandboxError ? { sandboxError } : {}) }));
    };
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      if (sandboxActive && child.pid === undefined) {
        sandboxError = err.message;
        done(null);
      } else {
        done(1);
      }
    });
    child.on('close', (code) => done(code));
    // A hook may exit without reading its input
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/** The reason a hook gave for blocking (exit code 2 or a JSON decision on stdout), or null. */
function blockReason(run: HookRun): string | null {
  if (run.timedOut) return null;
  if (run.code === 2) return run.stderr.trim() || run.stdout.trim() || 'Blocked by a hook.';
  if (run.code !== 0) return null;
  const text = run.stdout.trim();
  if (!text.startsWith('{')) return null;
  try {
    const out = JSON.parse(text) as {
      decision?: string;
      reason?: string;
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    if (out.hookSpecificOutput?.permissionDecision === 'deny') {
      return out.hookSpecificOutput.permissionDecisionReason || 'Blocked by a hook.';
    }
    return out.decision === 'block' ? out.reason || 'Blocked by a hook.' : null;
  } catch {
    return null;
  }
}

function failureNote(hook: HookCommand, run: HookRun): string | null {
  if (!run.timedOut && run.code === 0) return null;
  const why = run.timedOut ? 'timed out' : `exit ${run.code ?? 'null'}`;
  const detail = run.stderr.trim().split('\n')[0]?.slice(0, 200);
  return `Note: a ${hook.event} hook failed (${why})${detail ? `: ${detail}` : ''}`;
}

export interface HookRunner {
  /** `block` is the reason the call must not run; `notes` report hooks that failed. */
  preToolUse(toolName: string, args: Record<string, unknown>): Promise<{ block: string | null; notes: string[] }>;
  /** Feedback to append to the tool result. */
  postToolUse(toolName: string, args: Record<string, unknown>, response: string): Promise<string[]>;
  stop(): Promise<void>;
}

/**
 * Runner for one turn, or null when the folder has no hooks or its file isn't the trusted
 * one. The file is read once, so editing it mid-turn changes nothing.
 */
export async function createHookRunner(options: {
  workspacePath: string;
  sessionId: string;
  trustedHash: string | null | undefined;
  signal?: AbortSignal;
  sandbox?: SandboxConfig;
  envHygiene?: EnvHygieneOptions | boolean;
  assertSandboxReady?: () => Promise<void>;
  sandboxOptions?: Omit<WrapShellCommandOptions, 'baseEnv' | 'extraEnv' | 'envHygiene'>;
}): Promise<HookRunner | null> {
  const { workspacePath, sessionId, trustedHash, signal, sandbox, envHygiene, assertSandboxReady, sandboxOptions } =
    options;
  if (!trustedHash) return null;
  const file = await loadHooksFile(workspacePath);
  if (!file || file.hash !== trustedHash || file.hooks.length === 0) return null;

  const effectivePlatform = sandboxOptions?.platform ?? process.platform;
  const isWinContainer = sandbox?.mode === 'container' && effectivePlatform === 'win32';
  const hookCwd = isWinContainer ? '/workspace' : workspacePath;
  const runOpts: RunHookCommandOptions = { sandbox, envHygiene, assertSandboxReady, sandboxOptions };

  const run = async (event: HookEvent, toolName: string | null, payload: Record<string, unknown>) => {
    const results: Array<{ hook: HookCommand; run: HookRun }> = [];
    const input = JSON.stringify({ session_id: sessionId, hook_event_name: event, cwd: hookCwd, ...payload });
    for (const hook of file.hooks) {
      if (hook.event !== event || (toolName !== null && !hookMatches(hook.matcher, toolName))) continue;
      if (signal?.aborted) break;
      results.push({ hook, run: await runHookCommand(hook, input, workspacePath, signal, runOpts) });
    }
    return results;
  };
  const toolPayload = (toolName: string, args: Record<string, unknown>) => ({
    tool_name: CLAUDE_TOOL_NAMES[toolName] ?? toolName,
    tool_input: toolInput(args, workspacePath, isWinContainer),
  });

  return {
    async preToolUse(toolName, args) {
      const notes: string[] = [];
      for (const { hook, run: r } of await run('PreToolUse', toolName, toolPayload(toolName, args))) {
        if (r.sandboxError) return { block: `Sandbox unavailable: ${r.sandboxError}`, notes };
        const reason = blockReason(r);
        if (reason) return { block: reason, notes };
        const note = failureNote(hook, r);
        if (note) notes.push(note);
      }
      return { block: null, notes };
    },
    async postToolUse(toolName, args, response) {
      const payload = { ...toolPayload(toolName, args), tool_response: response.slice(0, MAX_OUTPUT_CHARS) };
      const feedback: string[] = [];
      for (const { hook, run: r } of await run('PostToolUse', toolName, payload)) {
        if (r.sandboxError) {
          feedback.push(`Note: a PostToolUse hook could not start (sandbox unavailable): ${r.sandboxError}`);
          continue;
        }
        const reason = blockReason(r);
        const note = reason ? `PostToolUse hook: ${reason}` : failureNote(hook, r);
        if (note) feedback.push(note);
      }
      return feedback;
    },
    async stop() {
      await run('Stop', null, { stop_hook_active: false });
    },
  };
}
