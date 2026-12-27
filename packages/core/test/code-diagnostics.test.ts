import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectLanguageServers,
  diagnosticsTool,
  encodeMessage,
  formatDiagnostics,
  GitService,
  JsonRpcConnection,
  LspManager,
  MessageDecoder,
  runAgentTurn,
  type AgentEvent,
  type ApprovalRequest,
  type LanguageServerDefinition,
  type LMStudioClient,
  type PermissionRule,
  type StoredMessage,
  type ToolContext,
} from '../src/index.js';

const FAKE_SERVER: LanguageServerDefinition = {
  id: 'fake',
  label: 'Fake',
  languages: { '.fake': 'fake' },
  command: process.execPath,
  args: [fileURLToPath(new URL('./fake-lsp-server.mjs', import.meta.url))],
  installHint: 'install the fake server',
};

const managers: LspManager[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) m.dispose();
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function manager(servers = [FAKE_SERVER]): LspManager {
  const lsp = new LspManager({ servers, settleMs: 80, waitMs: 5000 });
  managers.push(lsp);
  return lsp;
}

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-lsp-'));
  dirs.push(dir);
  return dir;
}

const error = (line: number, message: string, severity?: number) => ({
  range: { start: { line, character: 2 }, end: { line, character: 3 } },
  severity,
  message,
});

describe('JSON-RPC framing', () => {
  it('reassembles messages cut anywhere, counting bytes rather than characters', () => {
    const bytes = Buffer.concat([
      Buffer.from('a banner\r\n\r\n'),
      encodeMessage({ method: 'one', params: { text: 'ação ✓' } }),
      encodeMessage({ id: 2, result: null }),
    ]);
    const decoder = new MessageDecoder();
    const out = [];
    for (let i = 0; i < bytes.length; i += 3) out.push(...decoder.push(bytes.subarray(i, i + 3)));
    expect(out).toEqual([
      { jsonrpc: '2.0', method: 'one', params: { text: 'ação ✓' } },
      { jsonrpc: '2.0', id: 2, result: null },
    ]);
  });

  it('matches replies to requests and rejects the pending ones on close', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const connection = new JsonRpcConnection(input, output);
    const first = connection.request('a', {}, 1000);
    const second = connection.request('b', {}, 1000);
    input.write(encodeMessage({ id: 1, result: 'done' }));
    await expect(first).resolves.toBe('done');
    connection.close();
    await expect(second).rejects.toThrow('closed');
  });
});

describe('diagnostics formatting', () => {
  it('keeps errors only, one line each', () => {
    const out = formatDiagnostics([
      {
        path: 'src/a.ts',
        diagnostics: [
          { ...error(4, 'Type mismatch.\n  Expected number.', 1), source: 'ts', code: 2322 },
          error(0, 'unused', 2),
          error(1, 'no severity means error'),
        ],
      },
    ]);
    expect(out).toEqual({
      count: 2,
      text: 'src/a.ts:2:3: no severity means error\nsrc/a.ts:5:3: Type mismatch. Expected number. [ts 2322]',
    });
    expect(formatDiagnostics([{ path: 'a', diagnostics: [error(0, 'w', 2)] }])).toBeNull();
  });

  it('caps the output at 20 lines', () => {
    const diagnostics = Array.from({ length: 30 }, (_, i) => error(i, `e${i}`, 1));
    const out = formatDiagnostics([{ path: 'a.ts', diagnostics }])!;
    const lines = out.text.split('\n');
    expect(lines).toHaveLength(20);
    expect(lines[19]).toBe('... and 11 more errors');
    expect(out.count).toBe(30);
  });
});

describe('LSP manager', () => {
  it('starts one server, follows file changes and stops it', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'x.fake');
    const lsp = manager();
    await fs.writeFile(file, 'ok\nBROKEN here\nWARN only\n');
    const first = await lsp.checkFile(dir, file);
    expect(first.status).toBe('ok');
    if (first.status === 'ok') expect(first.file.diagnostics.map((d) => d.severity)).toEqual([1, 2]);
    await fs.writeFile(file, 'ok\n');
    expect(await lsp.checkFile(dir, file)).toEqual({ status: 'ok', file: { path: 'x.fake', diagnostics: [] } });
    expect(lsp.runningCount).toBe(1);
    expect(lsp.openFiles(dir)).toEqual([file]);
    lsp.stopWorkspace(dir);
    expect(lsp.runningCount).toBe(0);
  });

  it('skips missing servers with their install hint and reports them as not found', async () => {
    const missing = { ...FAKE_SERVER, command: 'local-code-no-such-server' };
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'x.fake'), 'BROKEN');
    const result = await manager([missing]).checkFile(dir, path.join(dir, 'x.fake'));
    expect(result).toMatchObject({ status: 'no_server', message: expect.stringContaining('install the fake server') });
    expect(await detectLanguageServers(dir, [missing])).toEqual([
      { id: 'fake', label: 'Fake', found: false, location: null, installHint: 'install the fake server' },
    ]);
  });

  it('finds a server in node_modules/.bin, but not after the model wrote there', async () => {
    const dir = await tempDir();
    const bin = path.join(dir, 'node_modules', '.bin');
    await fs.mkdir(bin, { recursive: true });
    const name = process.platform === 'win32' ? 'local-code-ls.cmd' : 'local-code-ls';
    await fs.writeFile(path.join(bin, name), '', { mode: 0o755 });
    const local = { ...FAKE_SERVER, command: 'local-code-ls' };
    const lsp = manager([local]);
    expect(await lsp.canCheck(dir, 'x.fake')).toBe(true);
    lsp.noteWrite(dir, 'node_modules/.bin/local-code-ls');
    expect(await lsp.canCheck(dir, 'x.fake')).toBe(false);
  });
});

describe('diagnostics tool and agent loop', () => {
  const context = (dir: string, extra: Partial<ToolContext>): ToolContext => ({
    workspacePath: dir,
    sessionId: 's',
    turnId: 't',
    overflowDir: os.tmpdir(),
    git: new GitService(),
    ...extra,
  });

  it('uses the check command only when no language server fits', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'x.fake'), 'BROKEN');
    const ctx = context(dir, { diagnostics: manager(), getCheckCommand: () => 'node -e "console.log(123)"' });
    const resolve = (args: Record<string, unknown>) => diagnosticsTool.resolveShellCommand!(args, ctx);

    expect(await resolve({ path: 'x.fake' })).toBeNull();
    const report = await diagnosticsTool.execute({ path: 'x.fake' }, ctx, 'c1');
    expect(report.content).toBe('1 error(s):\nx.fake:1:1: bad line: BROKEN [fake]');
    expect(await resolve({})).toBeNull();

    const command = await resolve({ path: 'other.txt' });
    expect(command).toBe('node -e "console.log(123)"');
    const run = await diagnosticsTool.execute({ check: true }, { ...ctx, approvedCommand: command! }, 'c2');
    expect(run.content).toContain('Exit code: 0');
    expect(run.content).toContain('123');
  });

  /** A model that makes the given tool calls, one per step, then answers. */
  function scriptedLlm(calls: Array<{ name: string; arguments: Record<string, unknown> }>): LMStudioClient {
    let step = 0;
    return {
      streamChat: async () => {
        const call = calls[step++];
        return {
          content: call ? '' : 'done',
          thinking: '',
          toolCalls: call ? [{ id: `call_${step}`, ...call }] : [],
          finishReason: call ? 'tool_calls' : 'stop',
        };
      },
    } as unknown as LMStudioClient;
  }

  async function runTurn(
    dir: string,
    calls: Parameters<typeof scriptedLlm>[0],
    options: { mode?: 'auto-all' | 'auto-edit'; rules?: PermissionRule[] } = {}
  ) {
    const results: StoredMessage[] = [];
    const approvals: ApprovalRequest[] = [];
    await runAgentTurn({
      llm: scriptedLlm(calls),
      model: 'm',
      maxContextTokens: 32000,
      workspacePath: dir,
      sessionId: 's',
      turnId: 't',
      history: [],
      approvalMode: options.mode ?? 'auto-all',
      repoMapTokens: 0,
      diagnostics: manager(),
      getCheckCommand: () => 'node -e "console.log(123)"',
      getPermissionRules: () => options.rules ?? [],
      onEvent: (_e: AgentEvent) => {},
      onMessagePersist: (m) => m.role === 'tool' && results.push(m),
      requestApproval: async (request) => {
        approvals.push(request);
        return { approved: false };
      },
    });
    return { results, approvals };
  }

  it('appends the errors of an edited file to the tool result', async () => {
    const dir = await tempDir();
    const { results } = await runTurn(dir, [
      { name: 'write_file', arguments: { path: 'x.fake', content: 'fine\nBROKEN\n' } },
      { name: 'edit_file', arguments: { path: 'x.fake', old_text: 'BROKEN', new_text: 'fixed' } },
    ]);
    expect(results[0]!.content).toContain('Errors reported for this file:\nx.fake:2:1: bad line: BROKEN [fake]');
    expect(results[1]!.isError).toBeFalsy();
    expect(results[1]!.content).not.toContain('Errors reported');
  });

  it('gates the check command like a shell command', async () => {
    const dir = await tempDir();
    const calls = [{ name: 'diagnostics', arguments: { check: true } }];
    const asked = await runTurn(dir, calls, { mode: 'auto-edit' });
    expect(asked.approvals[0]).toMatchObject({
      riskLevel: 'shell',
      description: 'Run check command: node -e "console.log(123)"',
      suggestedRule: { kind: 'command' },
    });
    const denied = await runTurn(dir, calls, {
      rules: [{ id: '1', kind: 'command', action: 'deny', pattern: 'node *', createdAt: 0 }],
    });
    expect(denied.results[0]!.content).toContain('Blocked by a workspace permission rule');
  });
});
