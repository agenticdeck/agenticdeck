import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnIsolatedProcess } from '../process/process-isolation.js';
import {
  cleanupSandboxCommand,
  SandboxUnavailableError,
  wrapShellCommandForSandbox,
  type WrapShellCommandOptions,
} from '../process/sandbox.js';
import type { EnvHygieneOptions, SandboxConfig } from '../types/index.js';

/** Root-level local environment files always copied to new worktrees if missing. */
const DEFAULT_LOCAL_ENV_FILES = ['.env', '.env.local'] as const;

export const WORKTREE_SETUP_FILE = '.localcode/worktree.json';
export const DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS = 120;
export const MIN_WORKTREE_SETUP_TIMEOUT_SECONDS = 5;
export const MAX_WORKTREE_SETUP_TIMEOUT_SECONDS = 600;

const MAX_WORKTREE_SETUP_BYTES = 64 * 1024;
const MAX_SETUP_OUTPUT_CHARS = 10_000;

export interface WorktreeSetupStatus {
  exists: boolean;
  commands: string[];
  timeoutSeconds: number;
  /** SHA-256 hex digest of the raw `.localcode/worktree.json` contents, or null if missing/unreadable. */
  hash: string | null;
  error?: string;
}

export interface WorktreeSetupRunResult {
  ran: boolean;
  ok: boolean;
  skippedReason?: 'missing' | 'invalid' | 'no_commands' | 'untrusted' | 'aborted' | 'sandbox_unavailable';
  output?: string;
  error?: string;
}

/** Directories skipped when scanning a repo for `.worktreeinclude` matches. */
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

function normalizeRelPath(p: string): string {
  return p.split(path.sep).join('/');
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Converts a simple gitignore-style relative glob pattern into a RegExp.
 * Supports `*` (single path segment), `**` (any depth), and `?` (single char).
 */
function globToRegExp(pattern: string): RegExp {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // Handle `**/` matching zero or more directories.
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

/**
 * Parses `.worktreeinclude` into safe, normalized relative file patterns.
 * Skips blank lines, `#` comments, negation lines, and `..` traversal.
 */
export function parseWorktreeInclude(content: string): string[] {
  const patterns: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    line = line.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!line) continue;
    const segments = line.split('/').filter(Boolean);
    if (segments.includes('..')) continue;
    if (line.endsWith('/')) {
      line = `${line}**`;
    }
    patterns.push(line);
  }
  return patterns;
}

function matchesAnyPattern(relPosix: string, compiled: RegExp[]): boolean {
  const baseName = path.posix.basename(relPosix);
  for (const re of compiled) {
    if (re.test(relPosix)) return true;
    // Unanchored filename match (e.g. `*.local` or `.env.test`).
    if (re.test(baseName)) return true;
  }
  return false;
}

async function copyFileIfMissing(
  repoRootReal: string,
  worktreeRootReal: string,
  relPosix: string
): Promise<boolean> {
  const srcPath = path.join(repoRootReal, relPosix);
  const destPath = path.join(worktreeRootReal, relPosix);

  let srcStat;
  try {
    srcStat = await fs.lstat(srcPath);
  } catch {
    return false;
  }
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    return false;
  }

  let srcReal: string;
  try {
    srcReal = await fs.realpath(srcPath);
  } catch {
    return false;
  }
  if (!isInsideRoot(repoRootReal, srcReal)) {
    return false;
  }

  // Never overwrite tracked or already-present files in the worktree.
  try {
    await fs.lstat(destPath);
    return false;
  } catch {
    // Missing in worktree; safe to copy.
  }

  await fs.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fs.copyFile(srcReal, destPath, fsConstants.COPYFILE_EXCL);
    return true;
  } catch {
    return false;
  }
}

async function walkMatchingFiles(
  repoRootReal: string,
  dirPath: string,
  compiledPatterns: RegExp[],
  out: string[]
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walkMatchingFiles(repoRootReal, fullPath, compiledPatterns, out);
    } else if (entry.isFile()) {
      const relPosix = normalizeRelPath(path.relative(repoRootReal, fullPath));
      if (matchesAnyPattern(relPosix, compiledPatterns)) {
        out.push(relPosix);
      }
    }
  }
}

/**
 * Copies local, untracked/gitignored config files from the main repo root into
 * a newly created worktree without overwriting any existing files.
 * Strictly file-copy only (never executes scripts).
 */
export async function copyWorktreeLocalFiles(
  repoRoot: string,
  worktreeDir: string
): Promise<{ copied: string[] }> {
  const repoRootReal = await fs.realpath(repoRoot);
  const worktreeRootReal = await fs.realpath(worktreeDir);
  const copied: string[] = [];
  const seen = new Set<string>();

  const tryCopy = async (relPosix: string): Promise<void> => {
    if (seen.has(relPosix)) return;
    seen.add(relPosix);
    if (await copyFileIfMissing(repoRootReal, worktreeRootReal, relPosix)) {
      copied.push(relPosix);
    }
  };

  for (const file of DEFAULT_LOCAL_ENV_FILES) {
    await tryCopy(file);
  }

  const includePath = path.join(repoRootReal, '.worktreeinclude');
  let includeContent: string | null = null;
  try {
    const stat = await fs.lstat(includePath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      includeContent = await fs.readFile(includePath, 'utf8');
    }
  } catch {
    // No `.worktreeinclude` present.
  }

  if (includeContent) {
    const patterns = parseWorktreeInclude(includeContent);
    if (patterns.length > 0) {
      const compiled = patterns.map((p) => globToRegExp(p));
      const matches: string[] = [];
      await walkMatchingFiles(repoRootReal, repoRootReal, compiled, matches);
      for (const relPosix of matches) {
        await tryCopy(relPosix);
      }
    }
  }

  return { copied };
}

/** Deterministic SHA-256 hex digest of raw `.localcode/worktree.json` contents. */
export function hashWorktreeSetup(raw: string | Buffer): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Parses `.localcode/worktree.json` (`{ setup?: string[]; timeoutSeconds?: number }`).
 * Validates types, rejects invalid JSON or empty/non-string commands, and clamps timeout to 5..600s (default 120s).
 */
export function parseWorktreeSetupConfig(text: string): {
  commands: string[];
  timeoutSeconds: number;
  error?: string;
} {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    return {
      commands: [],
      timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      commands: [],
      timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
      error: 'The file must hold a JSON object.',
    };
  }
  const obj = data as Record<string, unknown>;

  const commands: string[] = [];
  if (obj.setup !== undefined) {
    if (!Array.isArray(obj.setup)) {
      return {
        commands: [],
        timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
        error: '"setup" must be an array of non-empty command strings.',
      };
    }
    for (const item of obj.setup) {
      if (typeof item !== 'string' || !item.trim()) {
        return {
          commands: [],
          timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
          error: 'Each setup command must be a non-empty string.',
        };
      }
      commands.push(item.trim());
    }
  }

  let timeoutSeconds = DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS;
  if (obj.timeoutSeconds !== undefined) {
    if (typeof obj.timeoutSeconds !== 'number' || !Number.isFinite(obj.timeoutSeconds)) {
      return {
        commands: [],
        timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
        error: '"timeoutSeconds" must be a finite number.',
      };
    }
    timeoutSeconds = Math.min(
      MAX_WORKTREE_SETUP_TIMEOUT_SECONDS,
      Math.max(MIN_WORKTREE_SETUP_TIMEOUT_SECONDS, obj.timeoutSeconds)
    );
  }

  return { commands, timeoutSeconds };
}

/**
 * Reads and validates `<repoRoot>/.localcode/worktree.json` and computes its SHA-256 hash.
 * Never executes commands.
 */
export async function loadWorktreeSetup(repoRoot: string): Promise<WorktreeSetupStatus> {
  const file = path.join(repoRoot, WORKTREE_SETUP_FILE);
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        exists: false,
        commands: [],
        timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
        hash: null,
      };
    }
    return {
      exists: true,
      commands: [],
      timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
      hash: null,
      error: `Failed to stat ${WORKTREE_SETUP_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!stat.isFile() || stat.isSymbolicLink()) {
    return {
      exists: true,
      commands: [],
      timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
      hash: null,
      error: `${WORKTREE_SETUP_FILE} must be a regular file.`,
    };
  }
  if (stat.size > MAX_WORKTREE_SETUP_BYTES) {
    return {
      exists: true,
      commands: [],
      timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
      hash: null,
      error: `${WORKTREE_SETUP_FILE} exceeds maximum size of 64 KiB.`,
    };
  }

  let content: Buffer;
  try {
    content = await fs.readFile(file);
  } catch (err) {
    return {
      exists: true,
      commands: [],
      timeoutSeconds: DEFAULT_WORKTREE_SETUP_TIMEOUT_SECONDS,
      hash: null,
      error: `Failed to read ${WORKTREE_SETUP_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const hash = hashWorktreeSetup(content);
  const parsed = parseWorktreeSetupConfig(content.toString('utf8'));
  return {
    exists: true,
    commands: parsed.commands,
    timeoutSeconds: parsed.timeoutSeconds,
    hash,
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}

interface SetupCommandRun {
  code: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

function appendBounded(current: string, chunk: string, maxChars: number): string {
  if (current.length >= maxChars) return current;
  return current + chunk.slice(0, maxChars - current.length);
}

async function runSetupCommand(
  command: string,
  worktreePath: string,
  timeoutMs: number,
  maxOutputChars: number,
  signal?: AbortSignal,
  options: {
    sandbox?: SandboxConfig;
    envHygiene?: EnvHygieneOptions | boolean;
    sandboxOptions?: Omit<WrapShellCommandOptions, 'baseEnv' | 'extraEnv' | 'envHygiene'>;
  } = {}
): Promise<SetupCommandRun> {
  const sandboxed = Boolean(options.sandbox && options.sandbox.mode !== 'off');
  const prepared = wrapShellCommandForSandbox(command, worktreePath, options.sandbox, {
    extraEnv: sandboxed ? { CI: '1', PAGER: 'cat' } : undefined,
    envHygiene: options.envHygiene,
    ...options.sandboxOptions,
  });
  const isolated = await spawnIsolatedProcess(prepared.command, prepared.args, {
    cwd: prepared.cwd,
    shell: prepared.shell,
    env: prepared.env,
    label: 'AgenticDeck worktree setup',
    scopePrefix: 'wtsetup',
    onTerminate: prepared.containerName ? () => cleanupSandboxCommand(prepared) : undefined,
  });
  const { child } = isolated;

  return new Promise<SetupCommandRun>((resolve) => {
    let output = '';
    let timedOut = false;
    let aborted = false;
    let spawnError: string | undefined;
    let settled = false;

    const stop = () => {
      void isolated.terminateTree({ immediate: true });
    };

    const onAbort = () => {
      aborted = true;
      stop();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1, timeoutMs));

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void Promise.race([
        isolated.cleanupSurvivors({ graceMs: 500 }),
        new Promise<void>((r) => setTimeout(r, 2000).unref()),
      ]).then(() => resolve({ code, output, timedOut, aborted, ...(spawnError ? { spawnError } : {}) }));
    };

    child.stdout?.on('data', (d: Buffer) => {
      output = appendBounded(output, d.toString('utf8'), maxOutputChars);
    });
    child.stderr?.on('data', (d: Buffer) => {
      output = appendBounded(output, d.toString('utf8'), maxOutputChars);
    });
    child.on('error', (err) => {
      spawnError = err.message;
      done(1);
    });
    child.on('close', (code) => done(code));
  });
}

/**
 * Runs `<repoRoot>/.localcode/worktree.json` setup commands sequentially in `worktreePath`
 * ONLY when the file exists, parses cleanly, and `trustedHash` matches its SHA-256 hash.
 */
export async function runWorktreeSetup(options: {
  repoRoot: string;
  worktreePath: string;
  trustedHash: string | null | undefined;
  signal?: AbortSignal;
  sandbox?: SandboxConfig;
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional readiness probe run before starting the first setup command when sandboxed. */
  assertSandboxReady?: () => Promise<void>;
  sandboxOptions?: Omit<WrapShellCommandOptions, 'baseEnv' | 'extraEnv' | 'envHygiene'>;
}): Promise<WorktreeSetupRunResult> {
  const { repoRoot, worktreePath, trustedHash, signal, sandbox, envHygiene, assertSandboxReady, sandboxOptions } =
    options;
  if (signal?.aborted) {
    return { ran: false, ok: false, skippedReason: 'aborted', error: 'Worktree setup was aborted.' };
  }

  const status = await loadWorktreeSetup(repoRoot);
  if (!status.exists) {
    return { ran: false, ok: true, skippedReason: 'missing' };
  }
  if (status.error || !status.hash) {
    return {
      ran: false,
      ok: false,
      skippedReason: 'invalid',
      error: status.error ?? `Invalid ${WORKTREE_SETUP_FILE}.`,
    };
  }
  if (!trustedHash || trustedHash !== status.hash) {
    return {
      ran: false,
      ok: false,
      skippedReason: 'untrusted',
      error: `${WORKTREE_SETUP_FILE} hash is not trusted.`,
    };
  }
  if (status.commands.length === 0) {
    return { ran: false, ok: true, skippedReason: 'no_commands' };
  }

  if (sandbox && sandbox.mode !== 'off' && assertSandboxReady) {
    try {
      await assertSandboxReady();
    } catch (err) {
      if (err instanceof SandboxUnavailableError) {
        return {
          ran: false,
          ok: false,
          skippedReason: 'sandbox_unavailable',
          error: err.message,
        };
      }
      throw err;
    }
  }

  const deadline = Date.now() + status.timeoutSeconds * 1000;
  let combinedOutput = '';

  for (const command of status.commands) {
    if (signal?.aborted) {
      return {
        ran: true,
        ok: false,
        output: combinedOutput,
        error: 'Worktree setup was aborted.',
      };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        ran: true,
        ok: false,
        output: combinedOutput,
        error: `Worktree setup timed out after ${status.timeoutSeconds}s.`,
      };
    }

    const header = `$ ${command}\n`;
    combinedOutput = appendBounded(combinedOutput, header, MAX_SETUP_OUTPUT_CHARS);
    const budgetForCmd = Math.max(0, MAX_SETUP_OUTPUT_CHARS - combinedOutput.length);
    let run: SetupCommandRun;
    try {
      run = await runSetupCommand(command, worktreePath, remainingMs, budgetForCmd, signal, {
        sandbox,
        envHygiene,
        sandboxOptions,
      });
    } catch (err) {
      if (err instanceof SandboxUnavailableError) {
        return {
          ran: false,
          ok: false,
          skippedReason: 'sandbox_unavailable',
          error: err.message,
        };
      }
      throw err;
    }
    combinedOutput = appendBounded(combinedOutput, run.output, MAX_SETUP_OUTPUT_CHARS);
    if (combinedOutput.length < MAX_SETUP_OUTPUT_CHARS && run.output && !run.output.endsWith('\n')) {
      combinedOutput += '\n';
    }

    if (run.aborted) {
      return {
        ran: true,
        ok: false,
        output: combinedOutput,
        error: 'Worktree setup was aborted.',
      };
    }
    if (run.timedOut) {
      return {
        ran: true,
        ok: false,
        output: combinedOutput,
        error: `Worktree setup timed out after ${status.timeoutSeconds}s.`,
      };
    }
    if (run.spawnError) {
      return {
        ran: true,
        ok: false,
        output: combinedOutput,
        error: `Setup command failed: ${run.spawnError}`,
      };
    }
    if (run.code !== 0) {
      return {
        ran: true,
        ok: false,
        output: combinedOutput,
        error: `Setup command exited with code ${run.code ?? 'null'}: ${command}`,
      };
    }
  }

  return { ran: true, ok: true, output: combinedOutput };
}
