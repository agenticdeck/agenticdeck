import fs from 'node:fs/promises';
import path from 'node:path';
import type { LLMMessage, StoredMessage } from '../types/index.js';
import { stripThinkingBlocks } from '../llm/think-parser.js';

export const PROJECT_MEMORY_DIR = '.localcode';
export const PROJECT_MEMORY_FILE = 'memory.md';
export const PROJECT_MEMORY_MAX_CHARS = 8_000;
export const PROJECT_MEMORY_MAX_LINES = 200;

const MAX_CAPTURE_DIGEST_CHARS = 6_000;
const MAX_CAPTURE_MSG_CHARS = 500;
const MAX_CAPTURE_EXISTING_CHARS = 2_000;

export interface ProjectMemoryReadResult {
  content: string;
  chars: number;
  lines: number;
  truncated: boolean;
  exists: boolean;
}

export function projectMemoryPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, PROJECT_MEMORY_DIR, PROJECT_MEMORY_FILE);
}

function normalizeLF(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split('\n').length;
}

/**
 * Normalizes line endings to LF and enforces both `PROJECT_MEMORY_MAX_LINES`
 * and `PROJECT_MEMORY_MAX_CHARS`, cutting at a line boundary whenever possible.
 */
export function enforceProjectMemoryCap(raw: string): {
  content: string;
  chars: number;
  lines: number;
  truncated: boolean;
} {
  const normalized = normalizeLF(raw).replace(/\n+$/, '');
  if (!normalized.trim()) {
    return { content: '', chars: 0, lines: 0, truncated: false };
  }

  let truncated = false;
  let lineList = normalized.split('\n');
  if (lineList.length > PROJECT_MEMORY_MAX_LINES) {
    lineList = lineList.slice(0, PROJECT_MEMORY_MAX_LINES);
    truncated = true;
  }

  let content = lineList.join('\n');
  if (content.length > PROJECT_MEMORY_MAX_CHARS) {
    truncated = true;
    const cutAt = content.lastIndexOf('\n', PROJECT_MEMORY_MAX_CHARS);
    content = cutAt > 0 ? content.slice(0, cutAt) : content.slice(0, PROJECT_MEMORY_MAX_CHARS);
  }

  return {
    content,
    chars: content.length,
    lines: countLines(content),
    truncated,
  };
}

/**
 * Reads `<workspaceRoot>/.localcode/memory.md` and enforces the char/line caps.
 */
export async function readProjectMemory(workspaceRoot: string): Promise<ProjectMemoryReadResult> {
  const filePath = projectMemoryPath(workspaceRoot);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { content: '', chars: 0, lines: 0, truncated: false, exists: false };
    }
    throw err;
  }

  const capped = enforceProjectMemoryCap(raw);
  return { ...capped, exists: true };
}

/**
 * Writes `<workspaceRoot>/.localcode/memory.md` as UTF-8 LF, creating `.localcode/`
 * if needed and enforcing the char/line caps before writing.
 */
export async function writeProjectMemory(
  workspaceRoot: string,
  content: string
): Promise<ProjectMemoryReadResult> {
  const filePath = projectMemoryPath(workspaceRoot);
  const capped = enforceProjectMemoryCap(content);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, capped.content, 'utf8');
  return { ...capped, exists: true };
}

/**
 * Removes `<workspaceRoot>/.localcode/memory.md` if present.
 * Returns true if the file existed and was deleted, false otherwise.
 */
export async function clearProjectMemory(workspaceRoot: string): Promise<boolean> {
  const filePath = projectMemoryPath(workspaceRoot);
  try {
    await fs.unlink(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Formats project memory as a `[Project Memory]` preamble block, or returns
 * an empty string when blank.
 */
export function formatProjectMemoryBlock(content: string | null | undefined): string {
  if (!content || !content.trim()) return '';
  const capped = enforceProjectMemoryCap(content.trim());
  if (!capped.content) return '';
  return `[Project Memory]\n${capped.content}`;
}

function normalizeNoteKey(line: string): string {
  return line
    .trim()
    .replace(/^[-*•]\s+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function extractBullets(input: string | string[]): string[] {
  if (Array.isArray(input)) {
    const out: string[] = [];
    for (const item of input) {
      const trimmed = normalizeLF(item).replace(/\s+/g, ' ').trim();
      if (!trimmed || /^none\.?$/i.test(trimmed)) continue;
      const body = trimmed.replace(/^[-*•]\s+/, '').trim();
      if (!body) continue;
      out.push(`- ${body}`);
    }
    return out;
  }

  const trimmedAll = normalizeLF(input).trim();
  if (!trimmedAll || /^none\.?$/i.test(trimmedAll)) return [];

  const out: string[] = [];
  for (const rawLine of trimmedAll.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^none\.?$/i.test(line)) continue;
    const match = /^[-*•]\s+(.+)$/.exec(line);
    if (match) {
      const body = match[1].replace(/\s+/g, ' ').trim();
      if (body) out.push(`- ${body}`);
    }
  }
  return out;
}

/**
 * Deduplicates and appends concise bullet notes to existing project memory
 * while staying strictly within `PROJECT_MEMORY_MAX_CHARS` and `PROJECT_MEMORY_MAX_LINES`.
 */
export function mergeMemoryNotes(existing: string, newBullets: string | string[]): string {
  const base = enforceProjectMemoryCap(existing).content;
  const seen = new Set<string>();
  if (base) {
    for (const line of base.split('\n')) {
      const key = normalizeNoteKey(line);
      if (key) seen.add(key);
    }
  }

  const candidates = extractBullets(newBullets);
  if (candidates.length === 0) return base;

  const lines = base ? base.split('\n') : [];
  let chars = base.length;

  for (const bullet of candidates) {
    const key = normalizeNoteKey(bullet);
    if (!key || seen.has(key)) continue;

    const addedChars = (lines.length > 0 ? 1 : 0) + bullet.length;
    if (lines.length + 1 > PROJECT_MEMORY_MAX_LINES) break;
    if (chars + addedChars > PROJECT_MEMORY_MAX_CHARS) break;

    seen.add(key);
    lines.push(bullet);
    chars += addedChars;
  }

  return lines.join('\n');
}

function buildCompactDigest(messages: StoredMessage[]): string {
  const lines: string[] = [];
  let total = 0;

  for (const msg of messages) {
    let text = '';
    if (msg.role === 'user') {
      text = `User: ${msg.content.replace(/\s+/g, ' ').trim()}`;
    } else if (msg.role === 'assistant') {
      const cleaned = stripThinkingBlocks(msg.content).replace(/\s+/g, ' ').trim();
      const tools = msg.toolCalls?.map((t) => t.name).join(', ');
      if (cleaned) text = `Assistant: ${cleaned}`;
      else if (tools) text = `Assistant called: ${tools}`;
    } else if (msg.role === 'tool' && msg.isError) {
      const label = msg.toolName ?? 'tool';
      text = `Tool error (${label}): ${msg.content.replace(/\s+/g, ' ').trim()}`;
    }

    if (!text) continue;
    if (text.length > MAX_CAPTURE_MSG_CHARS) {
      text = `${text.slice(0, MAX_CAPTURE_MSG_CHARS - 3)}...`;
    }
    if (total + text.length + 1 > MAX_CAPTURE_DIGEST_CHARS) break;

    lines.push(text);
    total += text.length + 1;
  }

  return lines.join('\n');
}

/**
 * Builds a compact non-tool prompt asking the model for 0–5 durable repo-gotcha
 * bullet lines (or `NONE`) to save into `.localcode/memory.md` before compaction.
 */
export function buildMemoryCaptureMessages(
  messagesToCompact: StoredMessage[],
  existingMemory?: string | null
): LLMMessage[] {
  const existing = (existingMemory ?? '').trim().slice(0, MAX_CAPTURE_EXISTING_CHARS);
  const digest = buildCompactDigest(messagesToCompact);

  const userParts: string[] = [];
  if (existing) {
    userParts.push(`[Existing Memory]\n${existing}`);
  }
  userParts.push(`[Conversation Excerpt Being Compacted]\n${digest || '(empty)'}`);

  return [
    {
      role: 'system',
      content: [
        'Extract 0 to 5 concise, durable repository gotchas, build/test commands, or conventions discovered in the conversation that future chats should remember.',
        'Format each note as a single markdown bullet line starting with "- ".',
        'Do NOT repeat anything already in [Existing Memory].',
        'Do NOT include transient task progress, file dumps, or one-off mistakes.',
        'If nothing durable is worth saving, reply with exactly: NONE',
      ].join('\n'),
    },
    {
      role: 'user',
      content: userParts.join('\n\n'),
    },
  ];
}
