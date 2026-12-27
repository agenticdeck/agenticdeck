import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import type { UsageWindow } from '../types/index.js';
import { usedPercentFields } from './usage.js';

/** Where the OpenAI Codex CLI is, and what it writes under `CODEX_HOME`. */

const execFileAsync = promisify(execFile);

export const CODEX_NOT_FOUND_HINT =
  'Codex CLI (`codex`) was not found in PATH. Click Sign in in the top bar, then Install.';

/**
 * The `codex` executable. On Windows an npm install only puts `codex.cmd` (and a
 * shell script) on PATH, which `spawn` can't run, so the native exe shipped
 * inside the npm package is used instead.
 */
export function findCodexBinary(env: NodeJS.ProcessEnv = getAugmentedEnv()): string | null {
  if (process.platform !== 'win32') return findBinaryInPath('codex', env);
  const exe = findBinaryInPath('codex.exe', env);
  if (exe) return exe;
  const shim = findBinaryInPath('codex.cmd', env) ?? findBinaryInPath('codex', env);
  return shim ? findVendoredCodexExe(path.dirname(shim)) : null;
}

/** The native exe inside a global npm install whose shims are in `npmDir`. */
export function findVendoredCodexExe(npmDir: string, arch: string = process.arch): string | null {
  const [pkg, triple] =
    arch === 'arm64'
      ? ['codex-win32-arm64', 'aarch64-pc-windows-msvc']
      : ['codex-win32-x64', 'x86_64-pc-windows-msvc'];
  const codex = path.join(npmDir, 'node_modules', '@openai', 'codex');
  const roots = [
    path.join(codex, 'node_modules', '@openai', pkg),
    path.join(npmDir, 'node_modules', '@openai', pkg),
    codex,
  ];
  for (const root of roots) {
    for (const rel of [['bin'], ['codex']]) {
      const candidate = path.join(root, 'vendor', triple, ...rel, 'codex.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function getCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
}

function readConfigToml(codexHome: string): string {
  try {
    return fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return '';
  }
}

/** Names of the MCP servers in Codex's `config.toml` (only those usable in a dotted `-c` key). */
export function codexMcpServerNames(codexHome: string = getCodexHome()): string[] {
  const names = new Set<string>();
  for (const m of readConfigToml(codexHome).matchAll(/^\s*\[mcp_servers\.([A-Za-z0-9_-]+)(?:\.[^\]]*)?\]/gm)) {
    names.add(m[1]!);
  }
  return [...names];
}

/** True when the user chose a Windows sandbox themselves, so we don't override it. */
export function codexHasWindowsSandboxSetting(codexHome: string = getCodexHome()): boolean {
  const toml = readConfigToml(codexHome);
  if (/^\s*windows\.sandbox\s*=/m.test(toml)) return true;
  const section = toml.split(/^\s*\[windows\]\s*$/m)[1]?.split(/^\s*\[/m)[0];
  return Boolean(section && /^\s*sandbox\s*=/m.test(section));
}

/** Every session file (`sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`), newest first by change time. */
export async function listCodexSessionFiles(
  codexHome: string = getCodexHome()
): Promise<Array<{ path: string; mtimeMs: number }>> {
  const root = path.join(codexHome, 'sessions');
  let names: string[];
  try {
    names = (await fsp.readdir(root, { recursive: true })) as string[];
  } catch {
    return [];
  }
  const files: Array<{ path: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(root, name);
    try {
      files.push({ path: full, mtimeMs: (await fsp.stat(full)).mtimeMs });
    } catch {
      // Removed while listing
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function findCodexSessionFile(threadId: string, codexHome: string = getCodexHome()): Promise<string | null> {
  if (!/^[0-9a-f-]{8,}$/i.test(threadId)) return null;
  const files = await listCodexSessionFiles(codexHome);
  return files.find((f) => f.path.endsWith(`${threadId}.jsonl`))?.path ?? null;
}

interface CodexTokenTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

function parseLine(line: string): { type?: string; payload?: Record<string, unknown>; timestamp?: string } | null {
  if (!line.startsWith('{')) return null;
  try {
    return JSON.parse(line) as { type?: string; payload?: Record<string, unknown>; timestamp?: string };
  } catch {
    return null;
  }
}

function totalsFrom(payload: Record<string, unknown>): CodexTokenTotals | null {
  const info = payload.info as { total_token_usage?: Record<string, number> } | null | undefined;
  const total = info?.total_token_usage;
  if (!total) return null;
  return {
    inputTokens: total.input_tokens ?? 0,
    cachedInputTokens: total.cached_input_tokens ?? 0,
    // `output_tokens` already includes the reasoning tokens
    outputTokens: total.output_tokens ?? 0,
  };
}

/**
 * The last turn's tokens from a session file. The file (like the `turn.completed`
 * event) counts the whole thread, so the totals before the turn are subtracted.
 */
export function parseCodexTurnUsage(content: string): CodexTokenTotals | null {
  let before: CodexTokenTotals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let latest: CodexTokenTotals | null = null;
  for (const line of content.split('\n')) {
    const entry = parseLine(line);
    if (entry?.type !== 'event_msg' || !entry.payload) continue;
    if (entry.payload.type === 'task_started') {
      if (latest) before = latest;
      latest = null;
    } else if (entry.payload.type === 'token_count') {
      latest = totalsFrom(entry.payload) ?? latest;
    }
  }
  if (!latest) return null;
  return {
    inputTokens: Math.max(0, latest.inputTokens - before.inputTokens),
    cachedInputTokens: Math.max(0, latest.cachedInputTokens - before.cachedInputTokens),
    outputTokens: Math.max(0, latest.outputTokens - before.outputTokens),
  };
}

function windowLabel(minutes: number): string {
  if (minutes === 300) return '5-hour limit';
  if (minutes === 10080) return 'Weekly limit';
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}-day limit`;
  if (minutes >= 60) return `${Math.round(minutes / 60)}-hour limit`;
  return `${minutes}-minute limit`;
}

/** Parses the `rate_limits` of a session file's `token_count` entry into usage windows. */
export function parseCodexRateLimits(rateLimits: unknown): UsageWindow[] | null {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  const result: UsageWindow[] = [];
  for (const key of ['primary', 'secondary']) {
    const w = (rateLimits as Record<string, unknown>)[key] as
      | { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown }
      | null
      | undefined;
    if (!w || typeof w.used_percent !== 'number') continue;
    result.push({
      group: 'Codex',
      label: typeof w.window_minutes === 'number' ? windowLabel(w.window_minutes) : `${key} limit`,
      ...usedPercentFields(Math.min(100, Math.max(0, w.used_percent))),
      resetsAt: typeof w.resets_at === 'number' ? new Date(w.resets_at * 1000).toISOString() : null,
    });
  }
  return result.length > 0 ? result : null;
}

export interface CodexUsageSnapshot {
  windows: UsageWindow[];
  updatedAt: number;
}

/** The newest usage windows written in a session file's text. */
export function parseCodexSessionUsage(content: string): CodexUsageSnapshot | null {
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"rate_limits"')) continue;
    const entry = parseLine(lines[i]!);
    const windows = parseCodexRateLimits(entry?.payload?.rate_limits);
    if (windows) return { windows, updatedAt: Date.parse(entry?.timestamp ?? '') || Date.now() };
  }
  return null;
}

const USAGE_TAIL_BYTES = 256 * 1024;

async function readTail(file: string, bytes: number): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, size - length);
    return buf.toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * The plan's usage windows as of Codex's latest turn (from the app or a
 * terminal): Codex only reports them in its session files.
 */
export async function getCodexUsage(codexHome: string = getCodexHome()): Promise<CodexUsageSnapshot | null> {
  for (const file of (await listCodexSessionFiles(codexHome)).slice(0, 5)) {
    try {
      const usage = parseCodexSessionUsage(await readTail(file.path, USAGE_TAIL_BYTES));
      if (usage) return usage;
    } catch {
      // Unreadable file: try the next one
    }
  }
  return null;
}

/**
 * Adds an MCP server to Codex (`codex mcp add`, which replaces one of the same
 * name). Returns false when Codex isn't installed.
 */
export async function registerCodexMcpServer(
  name: string,
  server: { command: string; args?: string[]; env?: Record<string, string> },
  /** `homeDir`: register under that home's `.codex` instead of the user's (tests). */
  options: { homeDir?: string; binary?: string } = {}
): Promise<boolean> {
  const env = { ...getAugmentedEnv() };
  if (options.homeDir) env.CODEX_HOME = path.join(options.homeDir, '.codex');
  const bin = options.binary ?? findCodexBinary(env);
  if (!bin) return false;
  const args = buildCodexMcpAddArgs(name, server);
  if (env.CODEX_HOME) await fsp.mkdir(env.CODEX_HOME, { recursive: true });
  await execFileAsync(bin, args, { env, timeout: 30_000, windowsHide: true });
  return true;
}

export function buildCodexMcpAddArgs(
  name: string,
  server: { command: string; args?: string[]; env?: Record<string, string> }
): string[] {
  const env = Object.entries(server.env ?? {}).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  return ['mcp', 'add', name, ...env, '--', server.command, ...(server.args ?? [])];
}
