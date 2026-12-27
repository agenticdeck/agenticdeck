import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentCommandNote, listAgentCommands } from '../src/prompts/agent-commands.js';

describe('agent commands', () => {
  let tmp: string;
  let homeDir: string;
  let repo: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-agent-commands-'));
    homeDir = path.join(tmp, 'home');
    repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  async function write(file: string, text: string) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const skill = (name: string, description: string, extra = '') =>
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\nDo it.\n`;
  const names = async (backend: string, dir = repo) =>
    (await listAgentCommands(backend, dir, { homeDir })).map((c) => c.name);

  it('lists Claude Code skills and commands from the project, the home folder and the synced account', async () => {
    await write(path.join(repo, '.claude/skills/deploy/SKILL.md'), skill('other', 'Project deploy', 'argument-hint: <env>\n'));
    await write(path.join(homeDir, '.claude/skills/deploy/SKILL.md'), skill('deploy', 'Home deploy'));
    await write(path.join(repo, '.claude/commands/git/sync.md'), 'Sync it');
    await write(path.join(homeDir, '.claude/commands/standup.md'), 'Write the standup');
    await write(path.join(homeDir, '.claude/skills/synced/acc1/docx/SKILL.md'), skill('docx', 'Word files'));
    const list = await listAgentCommands('claude-code', repo, { homeDir });
    expect(list.map((c) => c.name)).toEqual(['anthropic-skills:docx', 'deploy', 'git:sync', 'standup']);
    expect(list[1]).toMatchObject({ description: 'Project deploy', argumentHint: '<env>' });
  });

  it('lists Antigravity skills by their own name, up to the repository root, and skips hidden or broken ones', async () => {
    await write(path.join(repo, '.agents/skills/a/SKILL.md'), skill('from-root', '>-\n  Folded\n  text'));
    await write(path.join(repo, 'sub/_agent/skills/b/SKILL.md'), skill('from-sub', 'x'));
    await write(path.join(tmp, '.agents/skills/out/SKILL.md'), skill('outside-repo', 'x'));
    await write(path.join(homeDir, '.gemini/config/skills/c/SKILL.md'), skill('global', 'x'));
    await write(path.join(homeDir, '.gemini/antigravity-cli/builtin/skills/d/SKILL.md'), skill('swarm', 'x'));
    await write(path.join(homeDir, '.gemini/config/skills/h/SKILL.md'), skill('hidden', 'x', 'user-invocable: false\n'));
    await write(path.join(homeDir, '.gemini/config/skills/empty/SKILL.md'), '');
    await write(path.join(repo, '.claude/skills/claude-only/SKILL.md'), skill('claude-only', 'x'));
    expect(await names('antigravity', path.join(repo, 'sub'))).toEqual(['from-root', 'from-sub', 'global', 'swarm']);
    expect((await listAgentCommands('antigravity', repo, { homeDir }))[0].description).toBe('Folded text');
  });

  it('has nothing for other backends or missing folders', async () => {
    await write(path.join(repo, '.claude/skills/deploy/SKILL.md'), skill('deploy', 'x'));
    expect(await names('lmstudio')).toEqual([]);
    expect(await names('codex')).toEqual([]);
    expect(await names('antigravity', path.join(tmp, 'missing'))).toEqual([]);
  });

  it('writes a note only for the known commands of that agent', async () => {
    const file = path.join(repo, '.claude/skills/deploy/SKILL.md');
    await write(file, skill('deploy', 'x'));
    const note = (prompt: string, backend = 'claude-code') => agentCommandNote(prompt, backend, repo, { homeDir });
    expect(await note('/Deploy to prod\nnow')).toContain('/deploy;');
    expect(await note('/deploy')).toContain(file);
    expect(await note('/deploy', 'antigravity')).toBe('');
    expect(await note('/deploy/file is missing')).toBe('');
    expect(await note('please /deploy')).toBe('');
    expect(await note('/compact')).toBe('');
  });
});
