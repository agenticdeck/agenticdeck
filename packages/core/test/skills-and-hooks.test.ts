import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  formatSkillsPreamble,
  hookMatches,
  listSkills,
  loadHooksFile,
  loadSkillTool,
  parseHooksConfig,
  parseSkillFile,
  runAgentTurn,
  type LMStudioClient,
  type StoredMessage,
  type ToolContext,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function folder(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-hooks-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return dir;
}

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false
  );

/** Records the event it got; blocks `write_file` with a reason on PreToolUse. */
const HOOK_SCRIPT = `
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const event = JSON.parse(input);
  fs.appendFileSync('events.log', JSON.stringify(event) + '\\n');
  if (event.hook_event_name === 'PreToolUse') {
    process.stderr.write('writes are frozen');
    process.exit(2);
  }
  if (event.hook_event_name === 'PostToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: 'remember the changelog' }));
  }
});
`;

const command = { type: 'command', command: 'node hook.js' };
const HOOKS = JSON.stringify({
  hooks: {
    PreToolUse: [{ matcher: 'Write|Edit', hooks: [command] }],
    PostToolUse: [{ matcher: 'read_file', hooks: [command] }],
    Stop: [{ hooks: [command] }],
  },
});

async function run(dir: string, trustedHooksHash: string | null) {
  const replies = [
    [
      { name: 'write_file', arguments: { path: 'out.txt', content: 'x' } },
      { name: 'read_file', arguments: { path: 'hook.js' } },
    ],
    [],
  ];
  const messages: StoredMessage[] = [];
  const requests: Array<{ messages: Array<{ content: unknown }>; tools: string[] }> = [];
  let next = 0;
  const llm = {
    streamChat: async (req: {
      messages: Array<{ content: unknown }>;
      tools: Array<{ function: { name: string } }>;
    }) => {
      requests.push({ messages: structuredClone(req.messages), tools: req.tools.map((t) => t.function.name) });
      const calls = replies[next++] ?? [];
      return {
        content: calls.length ? '' : 'done',
        thinking: '',
        toolCalls: calls.map((c, i) => ({ id: `call_${next}_${i}`, ...c })),
        finishReason: 'stop',
      };
    },
  } as unknown as LMStudioClient;
  await runAgentTurn({
    llm,
    model: 'm',
    maxContextTokens: 32000,
    workspacePath: dir,
    sessionId: 's',
    turnId: 't',
    history: [],
    approvalMode: 'auto-all',
    repoMapTokens: 0,
    trustedHooksHash,
    onEvent: () => {},
    onMessagePersist: (m) => messages.push(m),
    requestApproval: async () => ({ approved: true }),
  });
  return { results: messages.filter((m) => m.role === 'tool'), requests };
}

const events = async (dir: string) =>
  (await fs.readFile(path.join(dir, 'events.log'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, any>);

describe('skills', () => {
  it('parses front matter with quotes, block scalars and continuation lines', () => {
    expect(parseSkillFile('---\nname: "pdf"\ndescription: >-\n  Read and\n  fill PDFs.\n---\n# Body\n')).toEqual({
      meta: { name: 'pdf', description: 'Read and fill PDFs.' },
      body: '# Body',
    });
    expect(parseSkillFile('---\r\ndescription: First part\r\n  second part\r\n---\r\nText').meta.description).toBe(
      'First part second part'
    );
    expect(parseSkillFile('No front matter')).toEqual({ meta: {}, body: 'No front matter' });
  });

  it('lists both folders, AgenticDeck winning a name clash, and loads a body', async () => {
    const dir = await folder({
      '.claude/skills/release/SKILL.md': '---\nname: release\ndescription: Claude version\n---\nclaude body',
      '.claude/skills/docs/SKILL.md': '# Writing docs\nBe brief.',
      '.localcode/skills/release/SKILL.md': '---\ndescription: Publish a release\n---\nTag the commit.',
    });
    const skills = await listSkills(dir);
    expect(skills.map((s) => [s.name, s.description])).toEqual([
      ['docs', 'Writing docs'],
      ['release', 'Publish a release'],
    ]);
    expect(formatSkillsPreamble(skills)).toContain('- release: Publish a release');
    expect(formatSkillsPreamble([])).toBeNull();

    const ctx = { workspacePath: dir } as ToolContext;
    const loaded = await loadSkillTool.execute({ name: 'release' }, ctx, 'c1');
    expect(loaded.isError).toBe(false);
    expect(loaded.content).toContain('.localcode/skills/release');
    expect(loaded.content).toContain('Tag the commit.');
    const missing = await loadSkillTool.execute({ name: '../../secret' }, ctx, 'c2');
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain('docs, release');
  });

  it('puts the list in the preamble and offers load_skill only when the folder has skills', async () => {
    const withSkill = await run(await folder({ '.claude/skills/docs/SKILL.md': '# Writing docs' }), null);
    expect(withSkill.requests[0].tools).toContain('load_skill');
    expect(String(withSkill.requests[0].messages[1].content)).toContain('[Skills]');
    const without = await run(await folder({}), null);
    expect(without.requests[0].tools).not.toContain('load_skill');
  });
});

describe('hooks', () => {
  it('reads the Claude Code format and matches both tool names', () => {
    expect(parseHooksConfig(HOOKS).hooks.map((h) => h.event)).toEqual(['PreToolUse', 'PostToolUse', 'Stop']);
    expect(parseHooksConfig('nope').error).toContain('Invalid JSON');
    expect(hookMatches('Bash', 'run_command')).toBe(true);
    expect(hookMatches('run_command', 'run_command')).toBe(true);
    expect(hookMatches('', 'grep')).toBe(true);
    expect(hookMatches('Edit', 'write_file')).toBe(false);
  });

  it('runs no hook before the file is trusted', async () => {
    const dir = await folder({ '.localcode/hooks.json': HOOKS, 'hook.js': HOOK_SCRIPT });
    const { results } = await run(dir, null);
    expect(await events(dir)).toEqual([]);
    expect(results[0].isError).toBeFalsy();
    expect(await exists(path.join(dir, 'out.txt'))).toBe(true);
  });

  it('blocks a call with the reason, gives feedback after a call and runs Stop', async () => {
    const dir = await folder({ '.localcode/hooks.json': HOOKS, 'hook.js': HOOK_SCRIPT });
    const { results } = await run(dir, (await loadHooksFile(dir))!.hash);
    expect(results[0].isError).toBe(true);
    expect(results[0].content).toContain('Blocked by a PreToolUse hook: writes are frozen');
    expect(await exists(path.join(dir, 'out.txt'))).toBe(false);
    expect(results[1].content).toContain('PostToolUse hook: remember the changelog');

    const got = await events(dir);
    expect(got.map((e) => e.hook_event_name)).toEqual(['PreToolUse', 'PostToolUse', 'Stop']);
    expect(got[0]).toMatchObject({ session_id: 's', tool_name: 'Write' });
    expect(got[0].tool_input.file_path).toBe(path.join(dir, 'out.txt'));
    expect(got[1].tool_response).toContain('process.stdin');
  });

  it('drops the trust when the file changes', async () => {
    const dir = await folder({ '.localcode/hooks.json': HOOKS, 'hook.js': HOOK_SCRIPT });
    const trusted = (await loadHooksFile(dir))!.hash;
    await fs.appendFile(path.join(dir, '.localcode/hooks.json'), '\n');
    expect((await loadHooksFile(dir))!.hash).not.toBe(trusted);
    const { results } = await run(dir, trusted);
    expect(await events(dir)).toEqual([]);
    expect(results[0].isError).toBeFalsy();
  });
});
