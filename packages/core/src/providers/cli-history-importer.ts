import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import type {
  ExternalCliSessionInfo,
  ExternalCliSessionMessagePreview,
} from '../types/index.js';
import { stripAnsi } from './cli-auth-manager.js';
import { getCodexHome, listCodexSessionFiles } from './codex-files.js';

const execFileAsync = promisify(execFile);

const MAX_PREVIEW_MESSAGES = 40;
const MAX_JSONL_BYTES_TO_READ = 2 * 1024 * 1024; // 2 MB cap per transcript for snappy discovery

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
      parts.push(obj.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function isInternalTagOnly(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^<(?:local-command|command-name|command-message|system-reminder|ide_opened_file)/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * Discovers local Claude Code CLI sessions stored under `~/.claude/projects/<project>/*.jsonl`.
 * Returns metadata plus recent conversation turns so AgenticDeck can import and resume them
 * via `claude --resume <session-id>`.
 */
export async function discoverClaudeCliSessions(options?: {
  claudeDir?: string;
  limit?: number;
}): Promise<ExternalCliSessionInfo[]> {
  const claudeDir = options?.claudeDir ?? path.join(os.homedir(), '.claude');
  const projectsDir = path.join(claudeDir, 'projects');
  const limit = options?.limit ?? 50;

  let projectEntries: Array<{ name: string; fullPath: string }>;
  try {
    const dirs = await fs.readdir(projectsDir, { withFileTypes: true });
    projectEntries = dirs
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, fullPath: path.join(projectsDir, d.name) }));
  } catch {
    return [];
  }

  const candidateFiles: Array<{ filePath: string; sessionId: string; mtimeMs: number; size: number }> = [];

  for (const proj of projectEntries) {
    try {
      const files = await fs.readdir(proj.fullPath, { withFileTypes: true });
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        // Skip internal subagent transcripts
        if (f.name.startsWith('agent-')) continue;
        const full = path.join(proj.fullPath, f.name);
        try {
          const st = await fs.stat(full);
          if (st.size === 0) continue;
          candidateFiles.push({
            filePath: full,
            sessionId: f.name.replace(/\.jsonl$/i, ''),
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          // Ignore unreadable file
        }
      }
    } catch {
      // Ignore unreadable dir
    }
  }

  candidateFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topFiles = candidateFiles.slice(0, limit * 2);
  const results: ExternalCliSessionInfo[] = [];

  for (const file of topFiles) {
    if (results.length >= limit) break;
    try {
      let raw: string;
      if (file.size <= MAX_JSONL_BYTES_TO_READ) {
        raw = await fs.readFile(file.filePath, 'utf8');
      } else {
        const fh = await fs.open(file.filePath, 'r');
        try {
          const buf = Buffer.alloc(MAX_JSONL_BYTES_TO_READ);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          raw = buf.toString('utf8', 0, bytesRead);
        } finally {
          await fh.close();
        }
      }

      let sessionId = file.sessionId;
      let cwd: string | null = null;
      let summaryTitle: string | null = null;
      const messages: ExternalCliSessionMessagePreview[] = [];

      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (typeof obj.sessionId === 'string' && obj.sessionId) {
          sessionId = obj.sessionId;
        }
        if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
          cwd = obj.cwd.trim();
        }
        if (obj.type === 'summary' && typeof obj.summary === 'string' && obj.summary.trim()) {
          summaryTitle = obj.summary.trim();
          continue;
        }
        if (obj.isMeta) continue;

        if ((obj.type === 'user' || obj.type === 'assistant') && obj.message && typeof obj.message === 'object') {
          const msgObj = obj.message as { role?: string; content?: unknown };
          const text = extractMessageText(msgObj.content);
          if (!text || isInternalTagOnly(text)) continue;
          const ts =
            typeof obj.timestamp === 'string'
              ? Date.parse(obj.timestamp) || undefined
              : typeof obj.timestamp === 'number'
                ? obj.timestamp
                : undefined;
          messages.push({
            role: obj.type === 'user' ? 'user' : 'assistant',
            content: text,
            createdAt: ts,
          });
        }
      }

      if (messages.length === 0 && !summaryTitle) continue;
      const firstUser = messages.find((m) => m.role === 'user');
      const titleSource = summaryTitle || firstUser?.content || `Claude session ${sessionId.slice(0, 8)}`;
      const title = titleSource.replace(/\s+/g, ' ').trim().slice(0, 72);

      results.push({
        provider: 'claude-code',
        externalId: sessionId,
        title,
        cwd,
        updatedAt: Math.round(file.mtimeMs),
        messageCount: messages.length,
        previewMessages: messages.slice(-MAX_PREVIEW_MESSAGES),
      });
    } catch {
      // Skip malformed transcript
    }
  }

  return results;
}

/**
 * Discovers local Antigravity CLI (`agy`) conversations via:
 * 1) `~/.gemini/antigravity-cli/cache/last_conversations.json` (workspace -> conversation ID map)
 * 2) `agy conversations list` CLI output
 * 3) `~/.gemini/antigravity-cli/conversations/` directory listing fallback
 */
export async function discoverAntigravityCliSessions(options?: {
  geminiDir?: string;
  limit?: number;
  skipCliCommand?: boolean;
}): Promise<ExternalCliSessionInfo[]> {
  const geminiDir = options?.geminiDir ?? path.join(os.homedir(), '.gemini');
  const agyDir = path.join(geminiDir, 'antigravity-cli');
  const limit = options?.limit ?? 50;

  const byId = new Map<string, ExternalCliSessionInfo>();
  const cwdById = new Map<string, string>();

  // 1. Read workspace -> last conversation ID cache
  try {
    const cachePath = path.join(agyDir, 'cache', 'last_conversations.json');
    const raw = await fs.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [workspacePath, val] of Object.entries(parsed)) {
      const id =
        typeof val === 'string'
          ? val.trim()
          : val && typeof val === 'object' && typeof (val as Record<string, unknown>).conversation_id === 'string'
            ? String((val as Record<string, unknown>).conversation_id).trim()
            : val && typeof val === 'object' && typeof (val as Record<string, unknown>).id === 'string'
              ? String((val as Record<string, unknown>).id).trim()
              : '';
      if (!id) continue;
      cwdById.set(id, workspacePath);
      byId.set(id, {
        provider: 'antigravity',
        externalId: id,
        title: `Antigravity (${path.basename(workspacePath) || workspacePath})`,
        cwd: workspacePath,
        updatedAt: Date.now(),
        messageCount: 0,
      });
    }
  } catch {
    // Cache may not exist yet
  }

  // 2. Scan ~/.gemini/antigravity-cli/conversations/ for stored conversation IDs & mtimes
  try {
    const convDir = path.join(agyDir, 'conversations');
    const entries = await fs.readdir(convDir, { withFileTypes: true });
    for (const e of entries) {
      const match = e.name.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (!match) continue;
      const id = match[1];
      try {
        const st = await fs.stat(path.join(convDir, e.name));
        const existing = byId.get(id);
        const mappedCwd = cwdById.get(id) ?? existing?.cwd ?? null;
        byId.set(id, {
          provider: 'antigravity',
          externalId: id,
          title:
            existing?.title ||
            (mappedCwd
              ? `Antigravity (${path.basename(mappedCwd)})`
              : `Antigravity ${id.slice(0, 8)}`),
          cwd: mappedCwd,
          updatedAt: Math.round(st.mtimeMs),
          messageCount: existing?.messageCount ?? 0,
        });
      } catch {
        // Ignore stat error
      }
    }
  } catch {
    // Directory may not exist yet
  }

  // 3. Query `agy conversations list` for human-readable titles if binary is installed
  if (!options?.skipCliCommand) {
    const env = getAugmentedEnv();
    const agyBin = findBinaryInPath('agy', env);
    if (agyBin) {
      try {
        const { stdout } = await execFileAsync(agyBin, ['conversations', 'list'], {
          env,
          timeout: 5000,
          windowsHide: true,
        });
        const clean = stripAnsi(stdout);
        for (const line of clean.split(/\r?\n/)) {
          const uuidMatch = line.match(
            /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i
          );
          if (!uuidMatch) continue;
          const id = uuidMatch[1];
          const remainder = line
            .replace(id, '')
            .replace(/\b\d+(\.\d+)?\s*(B|KB|MB|GB)\b/gi, '')
            .replace(/[│|]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const existing = byId.get(id);
          byId.set(id, {
            provider: 'antigravity',
            externalId: id,
            title:
              remainder && remainder.length >= 3
                ? remainder.slice(0, 72)
                : existing?.title || `Antigravity ${id.slice(0, 8)}`,
            cwd: existing?.cwd ?? cwdById.get(id) ?? null,
            updatedAt: existing?.updatedAt ?? Date.now(),
            messageCount: existing?.messageCount ?? 0,
          });
        }
      } catch {
        // Older agy builds may not support `conversations list`
      }
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

/**
 * Reads one Codex session file. Replies and prompts are `item_completed` entries
 * (`user_message` / `agent_message` in older versions); the other copies of the
 * messages also hold injected instructions, so they are skipped.
 */
export function parseCodexSessionFile(content: string): {
  id: string | null;
  cwd: string | null;
  /** Spawned by another session (a subagent), not a chat of the user's. */
  subagent: boolean;
  messages: ExternalCliSessionMessagePreview[];
} {
  let id: string | null = null;
  let cwd: string | null = null;
  let subagent = false;
  const messages: ExternalCliSessionMessagePreview[] = [];
  for (const line of content.split('\n')) {
    let entry: { type?: string; payload?: Record<string, unknown> };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const p = entry.payload;
    if (!p) continue;
    if (entry.type === 'session_meta' && !id) {
      id = typeof p.id === 'string' ? p.id : null;
      cwd = typeof p.cwd === 'string' ? p.cwd : null;
      subagent = p.thread_source === 'subagent' || typeof p.source === 'object';
      continue;
    }
    if (entry.type !== 'event_msg') continue;
    let role: 'user' | 'assistant' | null = null;
    let text = '';
    if (p.type === 'item_completed') {
      const item = p.item as { type?: string; content?: Array<{ text?: unknown }> } | undefined;
      role = item?.type === 'UserMessage' ? 'user' : item?.type === 'AgentMessage' ? 'assistant' : null;
      text = (item?.content ?? []).map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n').trim();
    } else if (p.type === 'user_message' || p.type === 'agent_message') {
      role = p.type === 'user_message' ? 'user' : 'assistant';
      text = typeof p.message === 'string' ? p.message.trim() : '';
    }
    if (role && text) messages.push({ role, content: text });
  }
  return { id, cwd, subagent, messages };
}

/** Discovers local Codex sessions, resumable with `codex exec resume <id>`. */
export async function discoverCodexCliSessions(options?: {
  codexHome?: string;
  limit?: number;
}): Promise<ExternalCliSessionInfo[]> {
  const limit = options?.limit ?? 50;
  const results: ExternalCliSessionInfo[] = [];
  for (const file of await listCodexSessionFiles(options?.codexHome ?? getCodexHome())) {
    if (results.length >= limit) break;
    try {
      const handle = await fs.open(file.path, 'r');
      let content: string;
      try {
        const buf = Buffer.alloc(Math.min((await handle.stat()).size, MAX_JSONL_BYTES_TO_READ));
        await handle.read(buf, 0, buf.length, 0);
        content = buf.toString('utf8');
      } finally {
        await handle.close();
      }
      const session = parseCodexSessionFile(content);
      if (!session.id || session.subagent || session.messages.length === 0) continue;
      const first = session.messages.find((m) => m.role === 'user')?.content ?? session.messages[0]!.content;
      results.push({
        provider: 'codex',
        externalId: session.id,
        title: first.replace(/\s+/g, ' ').slice(0, 72),
        cwd: session.cwd,
        updatedAt: Math.round(file.mtimeMs),
        messageCount: session.messages.length,
        previewMessages: session.messages.slice(-MAX_PREVIEW_MESSAGES),
      });
    } catch {
      // Unreadable or half-written file
    }
  }
  return results;
}

export async function discoverAllCliSessions(limit = 50): Promise<ExternalCliSessionInfo[]> {
  const [claude, agy, codex] = await Promise.all([
    discoverClaudeCliSessions({ limit }),
    discoverAntigravityCliSessions({ limit }),
    discoverCodexCliSessions({ limit }),
  ]);
  return [...claude, ...agy, ...codex]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}
