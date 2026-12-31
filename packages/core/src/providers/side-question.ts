import { sanitizeChildEnv } from '../process/env-hygiene.js';
import { spawnIsolatedProcess } from '../process/process-isolation.js';
import {
  cleanupSandboxCommand,
  SandboxUnavailableError,
  wrapCommandForSandbox,
  type WrapSandboxOptions,
} from '../process/sandbox.js';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import type { EnvHygieneOptions, EnvHygieneProfile, SandboxConfig } from '../types/index.js';
import { antigravityModelHasEmbeddedEffort } from './antigravity-runner.js';
import { resolveClaudeModel } from './cli-models.js';
import { findCodexBinary } from './codex-files.js';

/**
 * `/btw` side questions: a one-off answer that never enters the chat's transcript or CLI session.
 * Claude Code forks the chat's session without saving the fork; Antigravity can't fork, so it gets
 * the recent transcript as context in a fresh call (so does Codex, read-only; Gemini has no
 * unsaved mode, so the session it saves is removed afterwards).
 */

export const SIDE_QUESTION_TIMEOUT_MS = 180_000;

/** Wraps the question so the agent answers briefly and doesn't treat it as a new task. */
export function sideQuestionPrompt(question: string): string {
  return [
    '[Side question] Answer this side question briefly, from what you already know about this conversation and project.',
    "Don't use tools, don't change any files, and don't continue or restart the main task.",
    '',
    question.trim(),
  ].join('\n');
}

/**
 * `claude -p` arguments for a side question. With a session id the chat's session is resumed as a
 * fork (`--fork-session`) that is never written to disk (`--no-session-persistence`), so the main
 * session and its transcript stay untouched. No built-in tools, no MCP servers, no slash commands.
 */
export function buildClaudeSideQuestionArgs(options: {
  prompt: string;
  claudeSessionId?: string | null;
  model?: string | null;
  effort?: string | null;
}): string[] {
  const args = [
    '-p',
    options.prompt,
    '--output-format',
    'json',
    '--no-session-persistence',
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
  ];
  if (options.claudeSessionId) args.push('--resume', options.claudeSessionId, '--fork-session');
  const model = options.model?.trim() || null;
  if (model) args.push('--model', model);
  if (options.effort && !antigravityModelHasEmbeddedEffort(model)) {
    args.push('--effort', options.effort);
  }
  return args;
}

/** `agy -p` arguments for a side question (fresh call; the prompt already carries the transcript). */
export function buildAntigravitySideQuestionArgs(options: {
  prompt: string;
  model?: string | null;
  effort?: string | null;
}): string[] {
  const args = ['-p', options.prompt, '--output-format', 'text', '--disable-slash-commands'];
  const model = options.model?.trim() || null;
  if (model) args.push('--model', model);
  if (options.effort && !antigravityModelHasEmbeddedEffort(model)) {
    args.push('--effort', options.effort);
  }
  return args;
}

/** `codex exec` arguments for a side question: read-only, not saved, prompt on stdin. */
export function buildCodexSideQuestionArgs(options: { model?: string | null; effort?: string | null }): string[] {
  const args = ['-a', 'never', '-s', 'read-only', 'exec', '--ephemeral', '--json', '--skip-git-repo-check'];
  const model = options.model?.trim();
  if (model) args.push('--model', model);
  if (options.effort) args.push('--effort', options.effort);
  args.push('-');
  return args;
}

/** The last reply in `codex exec --json` output; throws with the turn's error. */
export function parseCodexSideAnswer(stdout: string): string {
  let answer = '';
  for (const line of stdout.split(/\r?\n/)) {
    let event: { type?: string; item?: { type?: string; text?: string }; error?: { message?: string } };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'turn.failed') throw new Error(event.error?.message || 'Codex failed.');
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text?.trim() ?? '';
  }
  if (!answer) throw new Error('Codex returned no answer.');
  return answer;
}

/** Reads the answer from `claude -p --output-format json` (one result object, possibly after other lines). */
export function parseClaudeJsonResult(stdout: string): string {
  const lines = stdout.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed: { type?: string; result?: unknown; is_error?: boolean; subtype?: string };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed.type !== 'result' && parsed.result === undefined) continue;
    const text = typeof parsed.result === 'string' ? parsed.result.trim() : '';
    if (parsed.is_error) throw new Error(text || `Claude Code failed (${parsed.subtype ?? 'error'}).`);
    return text;
  }
  throw new Error(stdout.trim() ? `Unexpected Claude Code output: ${stdout.trim().slice(0, 300)}` : 'Claude Code returned no answer.');
}

const SANDBOX_CLI_NOT_VISIBLE_RE =
  /(?:not found|no such file|enoent|execvp|executable file not found|command not found|exit(?:ed)? with code 127)/i;
const SANDBOX_CLI_AUTH_RE =
  /(?:not logged in|not authenticated|login required|please log in|sign in|unauthenticated|unauthorized|authentication|invalid api key|api key|credential|oauth|keychain|\b401\b)/i;

/**
 * Turns opaque CLI failures inside a sandbox into a clearer message when the CLI binary is
 * missing from the sandbox or cannot see host credentials. Never falls back outside the sandbox.
 */
export function explainSandboxedCliError(cliName: string, err: unknown, sandbox?: SandboxConfig): Error {
  if (!sandbox || sandbox.mode === 'off' || err instanceof SandboxUnavailableError) {
    return err instanceof Error ? err : new Error(String(err));
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (SANDBOX_CLI_NOT_VISIBLE_RE.test(msg)) {
    return new Error(
      `\`${cliName}\` is not available inside the ${sandbox.mode} sandbox (${msg}). Make sure \`${cliName}\` is installed in the sandbox environment (or add its directory to sandbox read-only paths) and try again.`
    );
  }
  if (SANDBOX_CLI_AUTH_RE.test(msg)) {
    return new Error(
      `\`${cliName}\` is not signed in inside the ${sandbox.mode} sandbox (${msg}). The sandbox isolates host credentials; sign in inside the sandbox or adjust sandbox settings.`
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

function resolveCliEnvHygiene(
  profile: EnvHygieneProfile,
  envHygiene?: EnvHygieneOptions | boolean,
  sandbox?: SandboxConfig
): EnvHygieneOptions | boolean | undefined {
  if (envHygiene === true) return { profile };
  if (typeof envHygiene === 'object') return { profile, ...envHygiene };
  if (sandbox && sandbox.mode !== 'off') return { profile, enabled: true };
  return envHygiene;
}

/** Runs a CLI once and returns stdout; rejects with stderr on a non-zero exit or after the timeout. */
export async function runCliOnce(options: {
  binary: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Written to the process's stdin (otherwise it gets none). */
  input?: string;
  /** Optional child-process env secret stripping config (off when omitted and unsandboxed). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config (default: mode 'off'). Fails closed if unavailable. */
  sandbox?: SandboxConfig;
  /** Optional sandbox readiness probe run before wrapping/spawning when sandboxed. */
  assertSandboxReady?: () => Promise<void>;
  /** Optional overrides passed through to `wrapCommandForSandbox` (primarily for tests). */
  sandboxOptions?: WrapSandboxOptions;
}): Promise<string> {
  const sandboxActive = Boolean(options.sandbox && options.sandbox.mode !== 'off');
  const applyHygiene =
    sandboxActive ||
    Boolean(options.envHygiene && (options.envHygiene === true || options.envHygiene.enabled !== false));

  const baseEnv = options.env ?? process.env;
  const sanitizedEnv = applyHygiene
    ? sanitizeChildEnv(
        baseEnv,
        typeof options.envHygiene === 'object' ? { ...options.envHygiene, enabled: true } : {}
      )
    : options.env;

  let spawnBinary = options.binary;
  let spawnArgs = options.args;
  let spawnCwd = options.cwd;
  let spawnEnv = sanitizedEnv;
  let containerCleanup: (() => Promise<void>) | undefined;

  if (sandboxActive && options.sandbox) {
    if (options.assertSandboxReady) {
      await options.assertSandboxReady();
    }
    const wrapped = wrapCommandForSandbox(options.binary, options.args, options.cwd, options.sandbox, {
      ...options.sandboxOptions,
      env: options.sandboxOptions?.env ?? sanitizedEnv,
    });
    spawnBinary = wrapped.command;
    spawnArgs = wrapped.args;
    spawnCwd = wrapped.cwd;
    if (wrapped.envOverrides) {
      spawnEnv = { ...(sanitizedEnv ?? process.env), ...wrapped.envOverrides };
    }
    if (wrapped.containerName) {
      containerCleanup = () => cleanupSandboxCommand(wrapped);
    }
  }

  const isolated = await spawnIsolatedProcess(spawnBinary, spawnArgs, {
    cwd: spawnCwd,
    env: spawnEnv,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    label: 'AgenticDeck side question',
    scopePrefix: 'sideq',
    onTerminate: containerCleanup,
  });
  const { child } = isolated;
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      void Promise.race([
        isolated.cleanupSurvivors({ graceMs: 500 }),
        new Promise<void>((r) => setTimeout(r, 2000).unref()),
      ]).then(fn);
    };
    const timer = setTimeout(() => {
      void isolated.terminateTree({ graceMs: 1000 });
      finish(() => reject(new Error('The side question timed out.')));
    }, options.timeoutMs ?? SIDE_QUESTION_TIMEOUT_MS);
    const onAbort = () => {
      void isolated.terminateTree({ graceMs: 1000 });
      finish(() => reject(new Error('The side question was cancelled.')));
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.on('error', () => {});
    child.stdin?.end(options.input);
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code) => {
      finish(() => {
        // Claude reports errors as a JSON result on stdout even with a non-zero exit code
        if (code === 0 || stdout.trim()) resolve(stdout);
        else reject(new Error(stderr.trim() || `The CLI exited with code ${code}.`));
      });
    });
  });
}

export interface CliSideQuestionOptions {
  provider: 'claude-code' | 'antigravity' | 'codex';
  /** The question already wrapped by `sideQuestionPrompt` (and, without a CLI session, the transcript). */
  prompt: string;
  cwd: string;
  claudeSessionId?: string | null;
  model?: string | null;
  effort?: string | null;
  signal?: AbortSignal;
  /** Child-process env secret stripping config (matches the main CLI turns). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config (default: mode 'off'). Fails closed if unavailable. */
  sandbox?: SandboxConfig;
  /** Optional sandbox readiness probe run before starting when sandboxed. */
  assertSandboxReady?: () => Promise<void>;
  /** Optional overrides passed through to `wrapCommandForSandbox` (primarily for tests). */
  sandboxOptions?: WrapSandboxOptions;
  /** Test hooks */
  binaryOverride?: string;
  argsOverride?: string[];
}

export async function askCliSideQuestion(options: CliSideQuestionOptions): Promise<string> {
  const sandboxActive = Boolean(options.sandbox && options.sandbox.mode !== 'off');
  if (sandboxActive && options.assertSandboxReady) {
    await options.assertSandboxReady();
  }
  const env = { ...getAugmentedEnv() };
  delete env.CLAUDECODE;
  const name = { 'claude-code': 'claude', antigravity: 'agy', codex: 'codex' }[options.provider];
  const profile: EnvHygieneProfile =
    options.provider === 'claude-code' ? 'claude' : options.provider === 'codex' ? 'codex' : 'antigravity';
  const binary =
    options.binaryOverride ??
    (options.sandbox?.mode === 'container'
      ? name
      : options.provider === 'codex'
        ? findCodexBinary(env)
        : findBinaryInPath(name, env));
  if (!binary) throw new Error(`\`${name}\` was not found in PATH.`);
  const args =
    options.argsOverride ??
    (options.provider === 'claude-code'
      ? buildClaudeSideQuestionArgs({ ...options, model: resolveClaudeModel(options.model, { cwd: options.cwd }) })
      : options.provider === 'codex'
        ? buildCodexSideQuestionArgs(options)
        : buildAntigravitySideQuestionArgs(options));
  const input = options.provider === 'codex' ? options.prompt : undefined;
  try {
    const stdout = await runCliOnce({
      binary,
      args,
      cwd: options.cwd,
      env,
      signal: options.signal,
      input,
      envHygiene: resolveCliEnvHygiene(profile, options.envHygiene, options.sandbox),
      sandbox: options.sandbox,
      sandboxOptions: options.sandboxOptions,
    });
    if (options.provider === 'codex') return parseCodexSideAnswer(stdout);
    if (options.provider === 'claude-code') return parseClaudeJsonResult(stdout);
    const answer = stdout.trim();
    if (!answer) throw new Error('Antigravity returned no answer.');
    return answer;
  } catch (err) {
    throw explainSandboxedCliError(name, err, options.sandbox);
  }
}

export interface ListClaudeCliMcpOptions {
  envHygiene?: EnvHygieneOptions | boolean;
  sandbox?: SandboxConfig;
  assertSandboxReady?: () => Promise<void>;
  sandboxOptions?: WrapSandboxOptions;
}

/** `claude mcp list` in the chat's folder: the MCP servers the CLI itself loads, with their status. */
export async function listClaudeCliMcpServers(
  cwd: string,
  binaryOverride?: string,
  options: ListClaudeCliMcpOptions = {}
): Promise<string> {
  const sandboxActive = Boolean(options.sandbox && options.sandbox.mode !== 'off');
  if (sandboxActive && options.assertSandboxReady) {
    await options.assertSandboxReady();
  }
  const env = { ...getAugmentedEnv() };
  delete env.CLAUDECODE;
  const binary =
    binaryOverride ?? (options.sandbox?.mode === 'container' ? 'claude' : findBinaryInPath('claude', env));
  if (!binary) throw new Error('`claude` was not found in PATH.');
  try {
    const out = await runCliOnce({
      binary,
      args: ['mcp', 'list'],
      cwd,
      env,
      timeoutMs: 60_000,
      envHygiene: resolveCliEnvHygiene('claude', options.envHygiene, options.sandbox),
      sandbox: options.sandbox,
      sandboxOptions: options.sandboxOptions,
    });
    return out.trim() || 'No MCP servers configured.';
  } catch (err) {
    throw explainSandboxedCliError('claude', err, options.sandbox);
  }
}
