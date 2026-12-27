/**
 * Reads what a CLI added to one of its saved conversations after a given point, so messages typed in
 * a terminal ("Continue in terminal") can be shown in the chat again.
 *
 * Claude Code and Codex append to one JSONL file per conversation (the point is its size in bytes);
 * Antigravity writes numbered steps to a transcript per conversation (the point is the last number).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExternalCliSessionMessagePreview } from '../types/index.js';
import { parseCodexSessionFile } from './cli-history-importer.js';
import { isSafeConversationId, type TerminalAgent } from './cli-terminal.js';
import { findCodexSessionFile, getCodexHome } from './codex-files.js';

/** Where the CLIs keep their history (overridden in tests). */
export interface CliHistoryHomes {
  claudeDir?: string;
  codexHome?: string;
  geminiDir?: string;
}

type Message = ExternalCliSessionMessagePreview;
type Json = Record<string, unknown>;

/** The history file of a conversation, or null when there is none. */
export async function findCliHistoryFile(
  agent: TerminalAgent,
  conversationId: string,
  homes: CliHistoryHomes = {}
): Promise<string | null> {
  if (!isSafeConversationId(conversationId)) return null;
  if (agent === 'codex') return findCodexSessionFile(conversationId, homes.codexHome ?? getCodexHome());
  if (agent === 'antigravity') {
    const logs = path.join(
      homes.geminiDir ?? path.join(os.homedir(), '.gemini'),
      'antigravity-cli',
      'brain',
      conversationId,
      '.system_generated',
      'logs'
    );
    // `transcript.jsonl` cuts long texts off; the full one doesn't
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const file = path.join(logs, name);
      if (await isFile(file)) return file;
    }
    return null;
  }
  const projects = path.join(homes.claudeDir ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), 'projects');
  const dirs = await fs.readdir(projects).catch(() => [] as string[]);
  for (const dir of dirs) {
    const file = path.join(projects, dir, `${conversationId}.jsonl`);
    if (await isFile(file)) return file;
  }
  return null;
}

/** Where a conversation's history ends now, or null when it can't be read. */
export async function markCliHistory(
  agent: TerminalAgent,
  conversationId: string,
  homes: CliHistoryHomes = {}
): Promise<number | null> {
  try {
    const file = await findCliHistoryFile(agent, conversationId, homes);
    if (!file) return null;
    if (agent !== 'antigravity') return (await fs.stat(file)).size;
    return jsonLines(await fs.readFile(file, 'utf8')).reduce((max, o) => Math.max(max, stepIndex(o)), -1);
  } catch {
    return null;
  }
}

/**
 * The prompts and replies written after `mark`, oldest first. Null when the history is missing, was
 * rewritten or has a format this can't read, so the caller can say nothing was imported.
 */
export async function readCliMessagesSince(
  agent: TerminalAgent,
  conversationId: string,
  mark: number,
  homes: CliHistoryHomes = {}
): Promise<Message[] | null> {
  try {
    const file = await findCliHistoryFile(agent, conversationId, homes);
    if (!file) return null;
    if (agent === 'antigravity') {
      const lines = jsonLines(await fs.readFile(file, 'utf8'));
      if (lines.length === 0 || lines.every((o) => stepIndex(o) < 0)) return null;
      return antigravityMessages(lines.filter((o) => stepIndex(o) > mark));
    }
    const size = (await fs.stat(file)).size;
    if (size < mark) return null;
    const buffer = Buffer.alloc(size - mark);
    const handle = await fs.open(file, 'r');
    try {
      await handle.read(buffer, 0, buffer.length, mark);
    } finally {
      await handle.close();
    }
    const added = buffer.toString('utf8');
    // New text with no entry at all means the format is not the one read here
    if (added.trim() && jsonLines(added).length === 0) return null;
    return agent === 'codex' ? codexMessages(added) : claudeMessages(jsonLines(added));
  } catch {
    return null;
  }
}

async function isFile(file: string): Promise<boolean> {
  return fs.stat(file).then(
    (s) => s.isFile(),
    () => false
  );
}

function jsonLines(content: string): Json[] {
  const out: Json[] = [];
  for (const line of content.split('\n')) {
    try {
      const value = JSON.parse(line) as unknown;
      if (value && typeof value === 'object') out.push(value as Json);
    } catch {
      // Blank or half-written line
    }
  }
  return out;
}

function timeOf(value: unknown): number | undefined {
  return typeof value === 'string' ? Date.parse(value) || undefined : undefined;
}

/** Entries Claude Code writes as user text that the user didn't type. */
const CLAUDE_INTERNAL =
  /^(?:<(?:local-command|command-name|command-message|command-args|bash-(?:input|stdout|stderr)|system-reminder|ide_[a-z_]+|task-notification)|\[Request interrupted)/i;

function claudeMessages(entries: Json[]): Message[] {
  const out: Message[] = [];
  for (const entry of entries) {
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    if (entry.isMeta || entry.isSidechain || entry.isCompactSummary || entry.isApiErrorMessage) continue;
    const message = entry.message as { content?: unknown; model?: unknown } | undefined;
    if (!message || message.model === '<synthetic>') continue;
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(blocks)) continue;
    const text = (blocks as Array<{ type?: string; text?: unknown }>)
      .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text.trim() : ''))
      .filter((t) => t && !CLAUDE_INTERNAL.test(t))
      .join('\n');
    if (text) out.push({ role: entry.type, content: text, createdAt: timeOf(entry.timestamp) });
  }
  return out;
}

function codexMessages(content: string): Message[] {
  // Versions that write `item_completed` may also write the older entries: read one kind only
  const lines = content.split('\n');
  const hasItems = lines.some((l) => /"type":\s*"(?:UserMessage|AgentMessage)"/.test(l));
  const wanted = hasItems ? lines.filter((l) => !/"type":\s*"(?:user_message|agent_message)"/.test(l)) : lines;
  return parseCodexSessionFile(wanted.join('\n')).messages;
}

function stepIndex(entry: Json): number {
  return typeof entry.step_index === 'number' ? entry.step_index : -1;
}

function antigravityMessages(entries: Json[]): Message[] {
  const out: Message[] = [];
  for (const entry of entries) {
    if (typeof entry.content !== 'string') continue;
    let role: Message['role'];
    let text = entry.content;
    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') {
      role = 'user';
      text = /<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/.exec(text)?.[1] ?? text;
    } else if (entry.type === 'PLANNER_RESPONSE') {
      role = 'assistant';
    } else {
      continue;
    }
    if (text.trim()) out.push({ role, content: text.trim(), createdAt: timeOf(entry.created_at) });
  }
  return out;
}
