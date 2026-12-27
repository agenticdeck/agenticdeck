import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseSkillFile, SKILL_FILE } from '../skills/skills.js';
import { CLAUDE_COMMANDS_DIR, collectPromptFiles, type SavedPrompt } from './saved-prompts.js';

/**
 * Commands a CLI agent runs itself when a message starts with `/name`: its skills and custom
 * commands, read from the folders that CLI uses. AgenticDeck only lists them; the CLI gets the
 * text unchanged. The CLIs' interactive built-ins (`/help`, `/usage`...) are not listed.
 */
export interface AgentCommand {
  name: string;
  description: string;
  argumentHint?: string;
  /** Absolute path of the file with the instructions. */
  file: string;
}

export interface AgentCommandOptions {
  /** Defaults to the user's home folder. */
  homeDir?: string;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_COMMANDS = 200;
const MAX_DESCRIPTION_CHARS = 160;
const NAME_RE = /^[a-z0-9][\w-]{0,63}$/i;
const AGENTS_DIRS = ['.agents', '.agent', '_agents', '_agent'];

function oneLine(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_DESCRIPTION_CHARS ? `${clean.slice(0, MAX_DESCRIPTION_CHARS - 3)}...` : clean;
}

async function subfolders(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).filter((n) => !n.startsWith('.')).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/** The workspace and its parents up to the repository root (only the workspace outside a repository). */
async function projectRoots(workspacePath: string): Promise<string[]> {
  const roots: string[] = [];
  let dir = path.resolve(workspacePath);
  for (;;) {
    roots.push(dir);
    // `.git` is a file in a worktree
    if (await fs.stat(path.join(dir, '.git')).then(() => true, () => false)) return roots;
    const parent = path.dirname(dir);
    if (parent === dir) return roots.slice(0, 1);
    dir = parent;
  }
}

function add(out: Map<string, AgentCommand>, command: AgentCommand): void {
  const key = command.name.toLowerCase();
  if (out.size < MAX_COMMANDS && !out.has(key)) out.set(key, command);
}

/** `<dir>/<skill>/SKILL.md`. Claude Code names a skill after its folder, Antigravity after its `name:`. */
async function addSkills(
  dir: string,
  out: Map<string, AgentCommand>,
  opts: { nameFrom: 'folder' | 'meta'; prefix?: string }
): Promise<void> {
  for (const folder of await subfolders(dir)) {
    const file = path.join(dir, folder, SKILL_FILE);
    let text: string;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const { meta, body } = parseSkillFile(text);
    const name = opts.nameFrom === 'meta' && meta.name ? meta.name : folder;
    if (!body || !NAME_RE.test(name) || meta['user-invocable']?.toLowerCase() === 'false') continue;
    add(out, {
      name: `${opts.prefix ?? ''}${name}`,
      description: oneLine(meta.description ?? ''),
      argumentHint: meta['argument-hint'] || undefined,
      file,
    });
  }
}

async function addClaudeCommands(root: string, out: Map<string, AgentCommand>): Promise<void> {
  const found: SavedPrompt[] = [];
  await collectPromptFiles(root, CLAUDE_COMMANDS_DIR, 'claude', found);
  for (const p of found) {
    add(out, {
      name: p.name,
      description: oneLine(p.description),
      argumentHint: p.argumentHint,
      file: path.join(root, p.file),
    });
  }
}

/** Commands of one agent for a workspace, sorted by name; project ones win over the user's own. */
export async function listAgentCommands(
  backend: string,
  workspacePath: string,
  options: AgentCommandOptions = {}
): Promise<AgentCommand[]> {
  const home = options.homeDir ?? os.homedir();
  const out = new Map<string, AgentCommand>();
  if (backend === 'claude-code') {
    for (const root of [...(await projectRoots(workspacePath)), home]) {
      await addSkills(path.join(root, '.claude', 'skills'), out, { nameFrom: 'folder' });
      await addClaudeCommands(root, out);
    }
    // Skills synced from the user's Claude account: one folder per account
    const synced = path.join(home, '.claude', 'skills', 'synced');
    for (const account of await subfolders(synced)) {
      await addSkills(path.join(synced, account), out, { nameFrom: 'folder', prefix: 'anthropic-skills:' });
    }
  } else if (backend === 'antigravity') {
    for (const root of await projectRoots(workspacePath)) {
      for (const dir of AGENTS_DIRS) await addSkills(path.join(root, dir, 'skills'), out, { nameFrom: 'meta' });
    }
    await addSkills(path.join(home, '.gemini', 'config', 'skills'), out, { nameFrom: 'meta' });
    await addSkills(path.join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), out, { nameFrom: 'meta' });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The CLIs only expand `/name` at the very start of a prompt. When history or a handover note has
 * to come first, this line makes the agent run the command anyway. (Moving the context after the
 * command doesn't work: everything after the name becomes its arguments.) '' for other messages.
 */
export async function agentCommandNote(
  prompt: string,
  backend: string,
  workspacePath: string,
  options: AgentCommandOptions = {}
): Promise<string> {
  const typed = /^\/([a-z0-9][\w:-]*)(?=\s|$)/i.exec(prompt.trim())?.[1].toLowerCase();
  if (!typed) return '';
  const command = (await listAgentCommands(backend, workspacePath, options)).find((c) => c.name.toLowerCase() === typed);
  if (!command) return '';
  return (
    `[Command] The user's message below runs the command /${command.name}; all text after the name is its arguments. ` +
    `Run it now. If you can't invoke it directly, read and follow its instructions in ${command.file}`
  );
}
