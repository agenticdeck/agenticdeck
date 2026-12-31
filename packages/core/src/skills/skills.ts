import fs from 'node:fs/promises';
import path from 'node:path';
import { openWorkspaceFileRead, resolveWorkspacePath } from '../tools/types.js';

/**
 * Skills of a workspace for the local loop: `<dir>/<skill>/SKILL.md` with `name` and
 * `description` front matter. Only names and descriptions go into the preamble; the
 * `load_skill` tool returns a body when the model needs it.
 */

export type SkillSource = 'localcode' | 'claude';

export interface Skill {
  name: string;
  description: string;
  source: SkillSource;
  /** SKILL.md path relative to the workspace, forward slashes. */
  file: string;
  body: string;
}

export const LOCALCODE_SKILLS_DIR = '.localcode/skills';
export const CLAUDE_SKILLS_DIR = '.claude/skills';
export const SKILL_FILE = 'SKILL.md';

const MAX_SKILL_BYTES = 64 * 1024;
const MAX_SKILLS = 50;
const MAX_DESCRIPTION_CHARS = 250;
const MAX_PREAMBLE_CHARS = 4000;
const NAME_RE = /^[a-z0-9][a-z0-9_:.-]{0,63}$/i;

/**
 * Front matter as used by skill files: `key: value`, quoted values, block scalars
 * (`>` / `|`) and indented continuation lines.
 */
export function parseSkillFile(text: string): { meta: Record<string, string>; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/.exec(normalized);
  if (!match) return { meta: {}, body: normalized.trim() };
  const meta: Record<string, string> = {};
  let key: string | null = null;
  let block: '|' | '>' | null = null;
  for (const line of match[1].split('\n')) {
    const top = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (top) {
      key = top[1].toLowerCase();
      const value = top[2].trim();
      const scalar = /^([|>])[+-]?$/.exec(value);
      block = scalar ? (scalar[1] as '|' | '>') : null;
      meta[key] = block ? '' : value;
    } else if (key && (/^\s+\S/.test(line) || (block && !line.trim()))) {
      const separator = block === '|' ? '\n' : ' ';
      meta[key] = meta[key] ? `${meta[key]}${separator}${line.trim()}` : line.trim();
    }
  }
  for (const k of Object.keys(meta)) meta[k] = meta[k].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
  return { meta, body: (match[2] ?? '').trim() };
}

function oneLine(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_DESCRIPTION_CHARS ? `${clean.slice(0, MAX_DESCRIPTION_CHARS - 3)}...` : clean;
}

async function collect(root: string, dir: string, source: SkillSource, out: Map<string, Skill>): Promise<void> {
  let names: string[];
  try {
    const { realPath: dirReal } = resolveWorkspacePath(root, dir);
    names = (await fs.readdir(dirReal)).sort((a, b) => a.localeCompare(b));
  } catch {
    return;
  }
  for (const folder of names) {
    if (out.size >= MAX_SKILLS) return;
    const relSkillFile = path.posix.join(dir, folder, SKILL_FILE);
    let text: string;
    try {
      // Follow links only when they stay inside the workspace, and read via O_NOFOLLOW.
      const opened = await openWorkspaceFileRead(root, relSkillFile);
      try {
        if (opened.stat.size > MAX_SKILL_BYTES) continue;
        text = await opened.handle.readFile('utf8');
      } finally {
        await opened.handle.close();
      }
    } catch {
      continue;
    }
    const { meta, body } = parseSkillFile(text);
    const name = (meta.name && NAME_RE.test(meta.name) ? meta.name : folder).toLowerCase();
    if (!body || !NAME_RE.test(name) || out.has(name)) continue;
    const firstLine = body.split('\n').find((l) => l.trim()) ?? '';
    out.set(name, {
      name,
      description: oneLine(meta.description || firstLine.replace(/^#+\s*/, '')),
      source,
      file: `${dir}/${folder}/${SKILL_FILE}`,
      body,
    });
  }
}

/** Skills of a workspace, sorted by name; a AgenticDeck skill wins over a Claude skill of the same name. */
export async function listSkills(workspacePath: string): Promise<Skill[]> {
  const found = new Map<string, Skill>();
  await collect(workspacePath, LOCALCODE_SKILLS_DIR, 'localcode', found);
  await collect(workspacePath, CLAUDE_SKILLS_DIR, 'claude', found);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The preamble block listing the skills (bounded), or null when there are none. */
export function formatSkillsPreamble(skills: Skill[]): string | null {
  if (skills.length === 0) return null;
  const lines: string[] = [];
  let used = 0;
  for (const s of skills) {
    const line = `- ${s.name}: ${s.description}`;
    if (used + line.length > MAX_PREAMBLE_CHARS) {
      lines.push(`- (${skills.length - lines.length} more skills not listed)`);
      break;
    }
    used += line.length + 1;
    lines.push(line);
  }
  return `Instructions for specific kinds of task. When one matches the task, call \`load_skill\` with its name before working.\n${lines.join('\n')}`;
}
