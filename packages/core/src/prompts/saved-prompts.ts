import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Reusable prompts (custom commands) per workspace, shown in the composer's `/` menu.
 * AgenticDeck's own live in `.localcode/prompts/*.md`; Claude Code's `.claude/commands/*.md`
 * files are read too (sub-folders become `folder:name`, like Claude Code). Optional front
 * matter: `description:` and `argument-hint:`. The body may use `$ARGUMENTS` and `$1`..`$9`.
 */

export type SavedPromptSource = 'localcode' | 'claude';

export interface SavedPrompt {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  source: SavedPromptSource;
  /** Path relative to the workspace, forward slashes. */
  file: string;
}

export const LOCALCODE_PROMPTS_DIR = '.localcode/prompts';
export const CLAUDE_COMMANDS_DIR = '.claude/commands';

const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_PROMPTS = 200;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function isValidPromptName(name: string): boolean {
  return NAME_RE.test(name);
}

/** Splits optional `---` front matter (simple `key: value` lines) from the body. */
export function parsePromptFile(text: string): { meta: Record<string, string>; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!m) return { meta: {}, body: normalized.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return { meta, body: m[2].trim() };
}

function describe(body: string): string {
  const first = body.split('\n').find((l) => l.trim()) ?? '';
  const clean = first.replace(/^#+\s*/, '').trim();
  return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
}

export async function collectPromptFiles(root: string, dir: string, source: SavedPromptSource, out: SavedPrompt[]) {
  const base = path.join(root, dir);
  const walk = async (rel: string, depth: number) => {
    if (depth > 3 || out.length >= MAX_PROMPTS) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(path.join(base, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(child, depth + 1);
        continue;
      }
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue;
      const name = child.slice(0, -3).split('/').join(':');
      if (!name.split(':').every(isValidPromptName)) continue;
      let text: string;
      try {
        const full = path.join(base, child);
        if ((await fs.stat(full)).size > MAX_PROMPT_BYTES) continue;
        text = await fs.readFile(full, 'utf8');
      } catch {
        continue;
      }
      const { meta, body } = parsePromptFile(text);
      if (!body) continue;
      out.push({
        name: name.toLowerCase(),
        description: meta.description || describe(body),
        argumentHint: meta['argument-hint'] || undefined,
        body,
        source,
        file: `${dir}/${child}`,
      });
    }
  };
  await walk('', 0);
}

/** Saved prompts of a workspace, sorted by name; a AgenticDeck prompt wins over a Claude command of the same name. */
export async function listSavedPrompts(workspacePath: string): Promise<SavedPrompt[]> {
  const found: SavedPrompt[] = [];
  await collectPromptFiles(workspacePath, LOCALCODE_PROMPTS_DIR, 'localcode', found);
  await collectPromptFiles(workspacePath, CLAUDE_COMMANDS_DIR, 'claude', found);
  const byName = new Map<string, SavedPrompt>();
  for (const p of found) if (!byName.has(p.name)) byName.set(p.name, p);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Writes `.localcode/prompts/<name>.md` (overwriting a prompt of the same name). */
export async function saveSavedPrompt(
  workspacePath: string,
  name: string,
  body: string,
  description?: string
): Promise<SavedPrompt> {
  const clean = name.trim().toLowerCase();
  if (!isValidPromptName(clean)) {
    throw new Error('Prompt names use letters, digits, "-" or "_" (up to 64 characters).');
  }
  const text = body.trim();
  if (!text) throw new Error('The prompt is empty.');
  const desc = description?.replace(/\s+/g, ' ').trim();
  const content = desc ? `---\ndescription: ${desc}\n---\n${text}\n` : `${text}\n`;
  const dir = path.join(workspacePath, LOCALCODE_PROMPTS_DIR);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${clean}.md`), content, 'utf8');
  return {
    name: clean,
    description: desc || describe(text),
    body: text,
    source: 'localcode',
    file: `${LOCALCODE_PROMPTS_DIR}/${clean}.md`,
  };
}

/** Deletes a AgenticDeck prompt; Claude Code commands are left alone. Returns false if none existed. */
export async function deleteSavedPrompt(workspacePath: string, name: string): Promise<boolean> {
  const clean = name.trim().toLowerCase();
  if (!isValidPromptName(clean)) return false;
  try {
    await fs.unlink(path.join(workspacePath, LOCALCODE_PROMPTS_DIR, `${clean}.md`));
    return true;
  } catch {
    return false;
  }
}
