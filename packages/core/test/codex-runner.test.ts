import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCodexInvocation,
  codexAccountLine,
  codexEffort,
  codexPermissionArgs,
  runCodexTurn,
  unwrapShellCommand,
} from '../src/providers/codex-runner.js';
import {
  buildCodexMcpAddArgs,
  codexHasWindowsSandboxSetting,
  codexMcpServerNames,
  findVendoredCodexExe,
  getCodexUsage,
  parseCodexRateLimits,
  parseCodexTurnUsage,
} from '../src/providers/codex-files.js';
import { discoverCodexCliSessions } from '../src/providers/cli-history-importer.js';
import { parseCodexModels } from '../src/providers/cli-models.js';
import { buildCodexSideQuestionArgs, parseCodexSideAnswer } from '../src/providers/side-question.js';
import type { AgentEvent, PlanItem, StoredMessage } from '../src/types/index.js';

// Fixtures recorded from codex-cli 0.180.0 against a local fake model server
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'codex');
const fixture = (name: string) => fs.readFileSync(path.join(fixtures, name), 'utf8');

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-codex-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSession(content: string, threadId: string): void {
  const dir = path.join(tmp, 'sessions', '2026', '12', '23');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-12-23T10-00-00-${threadId}.jsonl`), content);
}

/** Runs a turn whose "CLI" is Node printing a fixture and echoing its stdin to a file. */
async function play(name: string, extra: Partial<Parameters<typeof runCodexTurn>[0]> = {}) {
  const script = path.join(tmp, 'fake-codex.cjs');
  fs.writeFileSync(
    script,
    `const fs=require('fs');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{
fs.writeFileSync(${JSON.stringify(path.join(tmp, 'stdin.txt'))},s);
process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(fixtures, name))}));});`
  );
  const events: AgentEvent[] = [];
  const messages: StoredMessage[] = [];
  let thread = '';
  let plan: PlanItem[] = [];
  let error: Error | null = null;
  await runCodexTurn({
    prompt: 'say hi',
    workspacePath: tmp,
    sessionId: 's1',
    turnId: 't1',
    approvalMode: 'auto-edit',
    binaryOverride: process.execPath,
    argsOverride: [script],
    skipAuthCheck: true,
    codexHome: tmp,
    checkpoints: { createCheckpoint: async () => null } as never,
    onEvent: (e) => events.push(e),
    onMessagePersist: (m) => messages.push(m),
    onThreadId: (id) => (thread = id),
    onPlanPersist: (p) => (plan = p),
    ...extra,
  }).catch((e: Error) => (error = e));
  return { events, messages, thread, plan, error: error as Error | null };
}

describe('codex arguments', () => {
  it('maps approval modes to sandbox levels', () => {
    expect(codexPermissionArgs({ approvalMode: 'ask', platform: 'linux', mcpServers: ['blender'] })).toEqual({
      before: ['-a', 'never', '-s', 'read-only'],
      after: [],
    });
    expect(codexPermissionArgs({ approvalMode: 'auto-edit', platform: 'linux', mcpServers: ['blender'] })).toEqual({
      before: ['-a', 'never', '-s', 'workspace-write'],
      after: ['-c', 'mcp_servers.blender.default_tools_approval_mode="approve"'],
    });
    expect(codexPermissionArgs({ approvalMode: 'auto-all', platform: 'win32' })).toEqual({
      before: [],
      after: ['--dangerously-bypass-approvals-and-sandbox'],
    });
  });

  it('sets a Windows sandbox unless the user chose one', () => {
    expect(codexPermissionArgs({ approvalMode: 'auto-edit', platform: 'win32' }).after).toEqual([
      '-c',
      'windows.sandbox="unelevated"',
    ]);
    expect(
      codexPermissionArgs({ approvalMode: 'auto-edit', platform: 'win32', hasWindowsSandboxSetting: true }).after
    ).toEqual([]);
  });

  it('starts a turn with the prompt on stdin', () => {
    const { args, stdin } = buildCodexInvocation({
      prompt: 'hello',
      approvalMode: 'auto-edit',
      platform: 'linux',
      model: 'gpt-x',
      effort: 'xhigh',
    });
    expect(args).toEqual([
      '-a', 'never', '-s', 'workspace-write', 'exec', '--json', '--skip-git-repo-check',
      '--model', 'gpt-x', '--effort', 'xhigh', '-',
    ]);
    expect(stdin).toBe('hello');
  });

  it('resumes a thread, attaches images and lists other files', () => {
    const { args, stdin } = buildCodexInvocation({
      prompt: 'look',
      approvalMode: 'ask',
      platform: 'linux',
      codexThreadId: 'thread-1',
      attachments: [
        { id: '1', name: 'a.png', kind: 'image', mimeType: 'image/png', size: 1, savedPath: '/x/a.png' },
        { id: '2', name: 'b.pdf', kind: 'file', mimeType: 'application/pdf', size: 2, savedPath: '/x/b.pdf' },
      ],
    });
    expect(args).toEqual([
      '-a', 'never', '-s', 'read-only', 'exec', 'resume', '-i', '/x/a.png', '--json', '--skip-git-repo-check',
      'thread-1', '-',
    ]);
    expect(stdin).toContain('/x/b.pdf');
    expect(stdin).not.toContain('/x/a.png');
    expect(stdin).toContain('read-only');
  });

  it('maps effort, shell wrappers, account lines and MCP registration', () => {
    expect(codexEffort('default')).toBeNull();
    expect(codexEffort('none')).toBe('low');
    expect(codexEffort('max')).toBe('max');
    expect(unwrapShellCommand(`"C:\\\\WINDOWS\\\\powershell.exe" -Command 'echo hello'`)).toBe('echo hello');
    expect(unwrapShellCommand(`/bin/bash -lc "ls -la"`)).toBe('ls -la');
    expect(unwrapShellCommand('git status')).toBe('git status');
    expect(codexAccountLine('WARNING: x\nLogged in using an API key - sk-abc***')).toBe('Logged in using an API key');
    expect(buildCodexMcpAddArgs('godot', { command: 'node', args: ['i.js'], env: { GODOT_PATH: '/g' } })).toEqual([
      'mcp', 'add', 'godot', '--env', 'GODOT_PATH=/g', '--', 'node', 'i.js',
    ]);
  });

  it('asks side questions read-only and unsaved', () => {
    expect(buildCodexSideQuestionArgs({ model: 'm', effort: 'low' })).toEqual([
      '-a', 'never', '-s', 'read-only', 'exec', '--ephemeral', '--json', '--skip-git-repo-check',
      '--model', 'm', '--effort', 'low', '-',
    ]);
    expect(parseCodexSideAnswer(fixture('turn.jsonl'))).toBe('Done.');
    expect(() => parseCodexSideAnswer(fixture('usage-limit.jsonl'))).toThrow(/usage limit/);
  });
});

describe('codex events', () => {
  it('turns recorded JSON lines into messages, tools, plan and usage', async () => {
    const r = await play('turn.jsonl');
    expect(r.error).toBeNull();
    expect(r.thread).toBe('01a2a5dd-295e-7532-90fd-a884d42ed451');
    const tools = r.messages.filter((m) => m.role === 'tool');
    expect(tools.map((m) => [m.toolName, m.content, m.isError])).toEqual([
      ['Bash', 'hello', false],
      ['mcp__probe__do_it', 'did it', false],
      ['Write', 'add: /home/user/ws/note.txt', false],
    ]);
    expect(tools[0]!.toolCalls![0]!.arguments).toEqual({ command: 'echo hello' });
    expect(tools[2]!.filePath).toBe('/home/user/ws/note.txt');
    expect(r.events.filter((e) => e.type === 'tool_call_start')).toHaveLength(3);
    const reply = r.messages.find((m) => m.role === 'assistant')!;
    expect(reply.content).toBe('Done.');
    expect(reply.thinking).toContain('Planning');
    expect(r.plan.map((p) => p.status)).toEqual(['completed', 'in_progress']);
    const usage = r.events.find((e) => e.type === 'turn_usage');
    expect(usage).toMatchObject({ usage: { inputTokens: 2400, cachedInputTokens: 2000, outputTokens: 100 } });
    expect(r.events.at(-1)).toMatchObject({ type: 'turn_complete', status: 'completed' });
    expect(fs.readFileSync(path.join(tmp, 'stdin.txt'), 'utf8')).toBe('say hi');
  });

  it('reports a failed turn', async () => {
    const r = await play('usage-limit.jsonl');
    expect(r.error?.message).toMatch(/usage limit/);
    expect(r.events.at(-1)).toMatchObject({ type: 'turn_error' });
  });

  it("does not take a resumed thread's running total as the turn's usage", async () => {
    const r = await play('turn.jsonl', { codexThreadId: '01a2a5dd-295e-7532-90fd-a884d42ed451' });
    const usage = r.events.find((e) => e.type === 'turn_usage');
    // No session file: only the live estimate of the reply's output
    expect(usage).toMatchObject({ usage: { inputTokens: 0 } });
  });
});

describe('codex files', () => {
  const thread = '01a2a5e2-fd03-79a0-ace9-51716d5d697c';

  it("subtracts earlier turns from the session's totals", () => {
    const line = (payload: unknown) => JSON.stringify({ type: 'event_msg', payload });
    const count = (input: number, output: number) =>
      line({ type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output } } });
    const content = [
      line({ type: 'task_started' }),
      count(100, 10),
      line({ type: 'task_started' }),
      count(250, 25),
      count(400, 45),
      count(400, 45),
    ].join('\n');
    expect(parseCodexTurnUsage(content)).toEqual({ inputTokens: 300, cachedInputTokens: 0, outputTokens: 35 });
    expect(parseCodexTurnUsage(line({ type: 'task_started' }))).toBeNull();
  });

  it('reads usage windows from the newest session file', async () => {
    writeSession(fixture('session.jsonl'), thread);
    const usage = await getCodexUsage(tmp);
    expect(usage!.windows).toEqual([
      { group: 'Codex', label: '5-hour limit', usedPercent: 13, usedPercentExact: 12.5, resetsAt: '2026-12-24T08:13:20.000Z' },
      { group: 'Codex', label: 'Weekly limit', usedPercent: 40, resetsAt: '2026-12-28T23:20:00.000Z' },
    ]);
    expect(parseCodexRateLimits(null)).toBeNull();
    expect(await getCodexUsage(path.join(tmp, 'missing'))).toBeNull();
  });

  it('lists sessions for history import without the injected instructions', async () => {
    writeSession(fixture('session.jsonl'), thread);
    const [session, ...rest] = await discoverCodexCliSessions({ codexHome: tmp });
    expect(rest).toEqual([]);
    expect(session).toMatchObject({ provider: 'codex', title: 'say hi' });
    expect(session!.externalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(session!.cwd).toContain('ws');
    expect(session!.previewMessages![0]).toEqual({ role: 'user', content: 'say hi' });
    expect(session!.previewMessages!.some((m) => m.content.includes('injected'))).toBe(false);
    expect(session!.previewMessages!.some((m) => m.role === 'assistant')).toBe(true);
  });

  it('reads config.toml for MCP servers and the sandbox choice', () => {
    fs.writeFileSync(
      path.join(tmp, 'config.toml'),
      "[mcp_servers.blender]\ncommand='x'\n[mcp_servers.godot.env]\nA='1'\n[windows]\nsandbox = \"elevated\"\n"
    );
    expect(codexMcpServerNames(tmp)).toEqual(['blender', 'godot']);
    expect(codexHasWindowsSandboxSetting(tmp)).toBe(true);
    expect(codexHasWindowsSandboxSetting(path.join(tmp, 'missing'))).toBe(false);
  });

  it('finds the native exe behind the npm shim', () => {
    const exe = path.join(
      tmp, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64',
      'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'
    );
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    expect(findVendoredCodexExe(tmp, 'x64')).toBe(exe);
    expect(findVendoredCodexExe(tmp, 'arm64')).toBeNull();
  });

  it('reads the model catalog without hidden models', () => {
    const catalog = JSON.stringify({
      models: [
        { slug: 'gpt-a', display_name: 'GPT A', visibility: 'list' },
        { slug: 'internal', display_name: 'X', visibility: 'hide' },
      ],
    });
    expect(parseCodexModels(`WARNING: something\n${catalog}`)).toEqual([{ id: 'gpt-a', label: 'GPT A' }]);
  });
});
