import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { openWorkspaceFileRead, resolveWorkspacePath } from '../tools/types.js';
import type { MessageAttachment } from '../types/index.js';

/**
 * `@` mentions in a chat prompt: `@path/to/file`, `@folder/`, `@diff` (current git diff) and
 * `@process` / `@process:<name>` (dev process logs). The local loop gets the content inlined
 * (as mention attachments); CLI backends get the paths (they read files themselves) plus the
 * diff / logs inlined, since those aren't files.
 */

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.vite', '.next', 'releases']);
const MAX_LIST = 20000;
export const MAX_MENTION_FILE_BYTES = 64 * 1024;
const MAX_FOLDER_ENTRIES = 200;
const MAX_DIFF_CHARS = 60000;
const PROCESS_LOG_LINES = 200;

export type MentionKind = 'file' | 'folder' | 'diff' | 'process';

export interface MentionEntry {
  /** Text inserted after `@` (e.g. `src/app.ts`, `diff`, `process:web`). */
  value: string;
  kind: MentionKind;
  /** Short help shown in the menu. */
  detail?: string;
}

export interface ResolvedMention {
  token: string;
  kind: MentionKind;
  /** Workspace-relative path for files / folders. */
  relPath?: string;
  absPath?: string;
  /** Inlined text (file body, folder listing, diff, logs). */
  content: string;
}

export interface MentionProcess {
  id: string;
  name: string;
  command: string;
  status: string;
}

export interface MentionContext {
  workspacePath: string;
  getDiff?: () => Promise<string>;
  listProcesses?: () => MentionProcess[];
  getProcessLogs?: (id: string, lines: number) => string[];
}

/** `@tokens` in the prompt, in order and without duplicates. Emails (`a@b.c`) aren't mentions. */
export function parseMentionTokens(text: string): string[] {
  const out: string[] = [];
  const re = /(^|[\s(])@([^\s@`"'<>]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const token = m[2].replace(/[.,;:!?)\]]+$/, '');
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

async function gitFileList(workspacePath: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard'],
      { cwd: workspacePath, maxBuffer: 32 * 1024 * 1024, windowsHide: true }
    );
    return stdout.split(/\r?\n/).filter(Boolean).slice(0, MAX_LIST);
  } catch {
    return null;
  }
}

async function walkFileList(workspacePath: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string, depth: number) => {
    if (out.length >= MAX_LIST || depth > 12) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(path.join(workspacePath, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_LIST) return;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(child, depth + 1);
      } else if (e.isFile()) {
        out.push(child);
      }
    }
  };
  await walk('', 0);
  return out;
}

/** Workspace files (git's list when it's a repo, so ignored files stay out), forward slashes. */
export async function listWorkspaceFiles(workspacePath: string): Promise<string[]> {
  const files = (await gitFileList(workspacePath)) ?? (await walkFileList(workspacePath));
  return files.filter((f) => !f.split('/').some((part) => SKIP_DIRS.has(part)));
}

function scoreEntry(entry: string, query: string): number {
  if (!query) return 1;
  const lower = entry.toLowerCase();
  const base = lower.replace(/\/$/, '').split('/').pop() ?? lower;
  if (base === query) return 100;
  if (base.startsWith(query)) return 80;
  if (lower.startsWith(query)) return 70;
  if (base.includes(query)) return 60;
  if (lower.includes(query)) return 40;
  // Fuzzy: query letters in order
  let i = 0;
  for (const ch of lower) if (ch === query[i]) i++;
  return i === query.length ? 10 : 0;
}

/** Files and folders that match `query`, best first; folders end with `/`. */
export function rankPathEntries(files: string[], query: string, limit = 30): MentionEntry[] {
  const q = query.trim().toLowerCase().replace(/\\/g, '/');
  const folders = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(`${parts.slice(0, i).join('/')}/`);
  }
  const all: Array<{ value: string; kind: MentionKind }> = [
    ...[...folders].map((value) => ({ value, kind: 'folder' as const })),
    ...files.map((value) => ({ value, kind: 'file' as const })),
  ];
  return all
    .map((e) => ({ ...e, score: scoreEntry(e.value, q) }))
    .filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score || a.value.length - b.value.length || a.value.localeCompare(b.value))
    .slice(0, limit)
    .map(({ value, kind }) => ({ value, kind }));
}

/** Menu entries for the `@` picker: `@diff`, `@process[:name]`, then matching files / folders. */
export async function mentionSuggestions(
  ctx: MentionContext,
  query: string,
  limit = 30
): Promise<MentionEntry[]> {
  const q = query.trim().toLowerCase();
  const specials: MentionEntry[] = [{ value: 'diff', kind: 'diff', detail: 'Current git diff (staged and unstaged)' }];
  const procs = ctx.listProcesses?.() ?? [];
  if (procs.length > 0) {
    specials.push({ value: 'process', kind: 'process', detail: 'Logs of all dev processes' });
    for (const p of procs) {
      specials.push({ value: `process:${p.name}`, kind: 'process', detail: `${p.status}: ${p.command}` });
    }
  }
  const matchingSpecials = specials.filter((s) => !q || s.value.toLowerCase().startsWith(q));
  const files = await listWorkspaceFiles(ctx.workspacePath);
  return [...matchingSpecials, ...rankPathEntries(files, query, limit)].slice(0, limit);
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function resolvePathMention(token: string, root: string): Promise<ResolvedMention | null> {
  let resolved: { absPath: string; relPath: string; realPath: string };
  try {
    resolved = resolveWorkspacePath(root, token.replace(/\\/g, '/'));
  } catch {
    return null;
  }
  const rel = resolved.relPath === '.' ? '' : resolved.relPath.split(path.sep).join('/');
  let stat: import('node:fs').Stats;
  try {
    stat = await fs.lstat(resolved.realPath);
  } catch {
    return null; // not a path (e.g. "@someone"): leave the text alone
  }
  if (stat.isDirectory()) {
    const files = (await listWorkspaceFiles(root)).filter((f) => rel === '' || f.startsWith(`${rel}/`));
    const shown = files.slice(0, MAX_FOLDER_ENTRIES);
    const more = files.length > shown.length ? `\n... and ${files.length - shown.length} more files` : '';
    return {
      token,
      kind: 'folder',
      relPath: rel || '.',
      absPath: resolved.absPath,
      content: shown.length > 0 ? `${shown.join('\n')}${more}` : '(empty folder)',
    };
  }
  if (!stat.isFile()) return null;
  let opened: Awaited<ReturnType<typeof openWorkspaceFileRead>>;
  try {
    opened = await openWorkspaceFileRead(root, resolved.absPath);
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(Math.min(opened.stat.size, MAX_MENTION_FILE_BYTES));
    await opened.handle.read(buf, 0, buf.length, 0);
    const content = looksBinary(buf)
      ? `(binary file, ${opened.stat.size} bytes)`
      : buf.toString('utf8') +
        (opened.stat.size > MAX_MENTION_FILE_BYTES
          ? `\n... [truncated: showing the first ${MAX_MENTION_FILE_BYTES} of ${opened.stat.size} bytes; use read_file for the rest]`
          : '');
    return { token, kind: 'file', relPath: rel, absPath: resolved.absPath, content };
  } finally {
    await opened.handle.close();
  }
}

function processLogs(ctx: MentionContext, procs: MentionProcess[]): string {
  return procs
    .map((p) => {
      const logs = ctx.getProcessLogs?.(p.id, PROCESS_LOG_LINES) ?? [];
      return `## ${p.name} (${p.status}): ${p.command}\n${logs.length > 0 ? logs.join('\n') : '(no output yet)'}`;
    })
    .join('\n\n');
}

/** Resolves the prompt's mentions; unknown tokens are skipped (they stay plain text). */
export async function resolveMentions(text: string, ctx: MentionContext): Promise<ResolvedMention[]> {
  const root = path.resolve(ctx.workspacePath);
  const out: ResolvedMention[] = [];
  for (const token of parseMentionTokens(text)) {
    const lower = token.toLowerCase();
    if (lower === 'diff') {
      if (!ctx.getDiff) continue;
      let diff = '';
      try {
        diff = await ctx.getDiff();
      } catch (err) {
        diff = `(git diff failed: ${err instanceof Error ? err.message : String(err)})`;
      }
      if (diff.length > MAX_DIFF_CHARS) {
        diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at ${MAX_DIFF_CHARS} characters]`;
      }
      out.push({ token, kind: 'diff', content: diff.trim() || '(no uncommitted changes)' });
      continue;
    }
    if (lower === 'process' || lower.startsWith('process:')) {
      const all = ctx.listProcesses?.() ?? [];
      const name = lower.startsWith('process:') ? lower.slice('process:'.length) : '';
      const picked = name ? all.filter((p) => p.name.toLowerCase() === name || p.id.toLowerCase() === name) : all;
      if (picked.length === 0 && name) continue;
      out.push({ token, kind: 'process', content: picked.length > 0 ? processLogs(ctx, picked) : '(no dev processes)' });
      continue;
    }
    const resolved = await resolvePathMention(token, root);
    if (resolved) out.push(resolved);
  }
  return out;
}

/** Local loop: one text attachment per mention, so the content stays in the chat's history. */
export function mentionAttachments(mentions: ResolvedMention[]): MessageAttachment[] {
  return mentions.map((m, i) => ({
    id: `mention_${Date.now().toString(36)}_${i}`,
    name: m.kind === 'folder' ? `@${m.relPath}/ (folder listing)` : `@${m.relPath ?? m.token}`,
    mimeType: 'text/plain',
    size: Buffer.byteLength(m.content, 'utf8'),
    kind: 'file' as const,
    textContent: m.content,
    mention: true,
  }));
}

/** CLI backends: the paths to read, plus the diff / logs inlined (they aren't files). */
export function mentionCliNote(mentions: ResolvedMention[]): string {
  if (mentions.length === 0) return '';
  const parts: string[] = [];
  const paths = mentions.filter((m) => m.kind === 'file' || m.kind === 'folder');
  if (paths.length > 0) {
    parts.push(
      `Mentioned paths (read them yourself):\n${paths
        .map((m) => `- ${m.relPath}${m.kind === 'folder' ? '/' : ''} (${m.absPath})`)
        .join('\n')}`
    );
  }
  for (const m of mentions) {
    if (m.kind === 'diff') parts.push(`@${m.token}: current git diff\n\`\`\`diff\n${m.content}\n\`\`\``);
    if (m.kind === 'process') parts.push(`@${m.token}: dev process logs\n\`\`\`\n${m.content}\n\`\`\``);
  }
  return parts.join('\n\n');
}
