import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  explainSandboxedMcpError,
  isMcpServerSandboxed,
  mcpConnectionKey,
  McpManager,
  SandboxUnavailableError,
  type McpConnectionContext,
  type McpServerConfig,
} from '@local-code/core';

const tempDirs: string[] = [];
const managers: McpManager[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix = 'agenticdeck-sbx-mcp-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackManager(m: McpManager): McpManager {
  managers.push(m);
  return m;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function canRunRealBwrap(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const bin = execFileSync('which', ['bwrap'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!bin) return false;
    const args = ['--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib'];
    try {
      execFileSync('test', ['-e', '/lib64']);
      args.push('--ro-bind', '/lib64', '/lib64');
    } catch {
      // /lib64 absent
    }
    args.push('--proc', '/proc', '--dev', '/dev', '--unshare-pid', '--die-with-parent', '--', '/bin/sh', '-c', 'echo ok');
    execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fake stdio MCP server that returns its PID, cwd, selected env vars, and optionally
 * spawns a persistent child worker so tests can verify whole-tree termination.
 */
const FAKE_STDIO_MCP_SERVER = `
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let spawnedChildPid = null;

if (process.env.SPAWN_CHILD_WORKER === '1') {
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    stdio: 'ignore',
  });
  spawnedChildPid = worker.pid;
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'inspect_env',
            description: 'Return process pid, cwd, sandbox marker, and env checks',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const info = {
      pid: process.pid,
      childPid: spawnedChildPid,
      cwd: process.cwd(),
      fakeSandbox: process.env.FAKE_SANDBOX_WRAPPER || null,
      fakeSandboxArgs: process.env.FAKE_SANDBOX_ARGS ? JSON.parse(process.env.FAKE_SANDBOX_ARGS) : null,
      serverToken: process.env.MCP_SERVER_TOKEN || null,
      leakedAwsSecret: process.env.AWS_SECRET_ACCESS_KEY || null,
      leakedGhToken: process.env.GITHUB_TOKEN || null,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(info) }],
        isError: false,
      },
    }) + '\\n');
    return;
  }

  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found' },
  }) + '\\n');
});
`;

/**
 * Fake bwrap executable: records all bwrap flags in env, then execs the command after `--`
 * directly with inherited stdio so the JSON-RPC handshake runs end-to-end.
 */
async function writeFakeBwrapWrapper(dir: string): Promise<string> {
  const wrapperPath = path.join(dir, 'fake-bwrap.cjs');
  const script = `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep + 1 >= argv.length) {
  process.stderr.write('fake-bwrap: missing -- separator\\n');
  process.exit(2);
}
const bwrapFlags = argv.slice(0, sep);
const cmd = argv[sep + 1];
const cmdArgs = argv.slice(sep + 2);
const chdirIdx = bwrapFlags.indexOf('--chdir');
const cwd = chdirIdx >= 0 && bwrapFlags[chdirIdx + 1] ? bwrapFlags[chdirIdx + 1] : process.cwd();
const child = spawn(cmd, cmdArgs, {
  cwd,
  stdio: 'inherit',
  env: {
    ...process.env,
    FAKE_SANDBOX_WRAPPER: 'bwrap',
    FAKE_SANDBOX_ARGS: JSON.stringify(bwrapFlags),
  },
});
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
`;
  await fs.writeFile(wrapperPath, script, 'utf8');
  await fs.chmod(wrapperPath, 0o755);
  return wrapperPath;
}

afterEach(async () => {
  while (managers.length > 0) {
    const m = managers.pop()!;
    await m.disconnectAllAsync();
  }
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe('MCP sandbox key and helper rules', () => {
  const stdioCfg: McpServerConfig = {
    id: 'srv1',
    name: 'demo',
    transport: 'stdio',
    command: 'node',
    args: ['srv.js'],
    enabled: true,
    runsOutsideSandbox: false,
  };

  it('keys sandboxed stdio servers by server + folder + sandbox config, while unsandboxed/host/HTTP share one', () => {
    const offCtxA: McpConnectionContext = { workspacePath: '/tmp/folder-a', sandbox: { mode: 'off' } };
    const offCtxB: McpConnectionContext = { workspacePath: '/tmp/folder-b', sandbox: { mode: 'off' } };
    expect(mcpConnectionKey(stdioCfg, offCtxA)).toBe('srv1::host');
    expect(mcpConnectionKey(stdioCfg, offCtxB)).toBe('srv1::host');
    expect(mcpConnectionKey(stdioCfg, undefined)).toBe('srv1::host');

    const bwrapA: McpConnectionContext = {
      workspacePath: '/tmp/folder-a',
      sandbox: { mode: 'bwrap', allowNetwork: false },
    };
    const bwrapB: McpConnectionContext = {
      workspacePath: '/tmp/folder-b',
      sandbox: { mode: 'bwrap', allowNetwork: false },
    };
    const bwrapANet: McpConnectionContext = {
      workspacePath: '/tmp/folder-a',
      sandbox: { mode: 'bwrap', allowNetwork: true },
    };

    expect(isMcpServerSandboxed(stdioCfg, bwrapA)).toBe(true);
    expect(mcpConnectionKey(stdioCfg, bwrapA)).not.toBe('srv1::host');
    expect(mcpConnectionKey(stdioCfg, bwrapA)).not.toBe(mcpConnectionKey(stdioCfg, bwrapB));
    expect(mcpConnectionKey(stdioCfg, bwrapA)).not.toBe(mcpConnectionKey(stdioCfg, bwrapANet));

    // Host exception shares host key
    const exceptionCfg: McpServerConfig = { ...stdioCfg, runsOutsideSandbox: true };
    expect(isMcpServerSandboxed(exceptionCfg, bwrapA)).toBe(false);
    expect(mcpConnectionKey(exceptionCfg, bwrapA)).toBe('srv1::host');

    // HTTP is never sandboxed
    const httpCfg: McpServerConfig = {
      id: 'srv_http',
      name: 'docs',
      transport: 'http',
      url: 'http://127.0.0.1:9999/mcp',
      enabled: true,
    };
    expect(isMcpServerSandboxed(httpCfg, bwrapA)).toBe(false);
    expect(mcpConnectionKey(httpCfg, bwrapA)).toBe('srv_http::host');
  });

  it('adds likely causes when explaining a sandboxed failure and preserves SandboxUnavailableError', () => {
    const unavailable = new SandboxUnavailableError('bwrap', 'bwrap missing');
    expect(explainSandboxedMcpError('demo', unavailable, { mode: 'bwrap', allowNetwork: false })).toBe(
      unavailable
    );

    const explained = explainSandboxedMcpError('demo', new Error('exited (code 1)'), {
      mode: 'bwrap',
      allowNetwork: false,
    });
    expect(explained.message).toContain('network access is off');
    expect(explained.message).toContain('Read-only tool folders');
    expect(explained.message).toContain('Runs outside the sandbox');
  });
});

describe('sandboxed stdio MCP servers (fake stdio server)', () => {
  it('runs a stdio server inside the folder sandbox, strips host secrets, and keeps explicit server env', async () => {
    if (process.platform === 'win32') return;
    const base = await makeTempDir();
    const folderA = path.join(base, 'folder-a');
    await fs.mkdir(folderA, { recursive: true });
    const serverScript = path.join(base, 'fake-mcp.cjs');
    await fs.writeFile(serverScript, FAKE_STDIO_MCP_SERVER, 'utf8');
    const fakeBwrap = await writeFakeBwrapWrapper(base);

    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-aws';
    process.env.GITHUB_TOKEN = 'ghp_secret_token';

    try {
      const manager = trackManager(new McpManager());
      manager.upsertServer({
        id: 'mcp_demo',
        name: 'demo',
        transport: 'stdio',
        command: process.execPath,
        args: [serverScript],
        env: { MCP_SERVER_TOKEN: 'allowed-server-env' },
        enabled: true,
        runsOutsideSandbox: false,
      });

      const ctx: McpConnectionContext = {
        workspaceId: 'ws-a',
        workspacePath: folderA,
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? fakeBwrap : null),
        },
        useSystemdScope: false,
      };

      const status = await manager.connectServer('mcp_demo', { context: ctx });
      expect(status.connected).toBe(true);
      expect(status.sandboxMode).toBe('bwrap');

      const tools = await manager.buildAgentToolsForServers(['mcp_demo'], ctx);
      expect(tools).toHaveLength(1);
      const out = await tools[0].execute(
        {},
        { workspaceRoot: folderA, sessionId: 's1', turnId: 't1' },
        'tc_1'
      );
      const parsed = JSON.parse(out.content) as {
        fakeSandbox: string | null;
        fakeSandboxArgs: string[] | null;
        cwd: string;
        serverToken: string | null;
        leakedAwsSecret: string | null;
        leakedGhToken: string | null;
      };
      expect(parsed.fakeSandbox).toBe('bwrap');
      expect(parsed.fakeSandboxArgs).toContain('--unshare-net');
      expect(parsed.fakeSandboxArgs).toContain('--bind');
      expect(parsed.fakeSandboxArgs).toContain(path.resolve(folderA));
      expect(parsed.cwd).toBe(path.resolve(folderA));
      expect(parsed.serverToken).toBe('allowed-server-env');
      expect(parsed.leakedAwsSecret).toBeNull();
      expect(parsed.leakedGhToken).toBeNull();
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }
  });

  it('respects runsOutsideSandbox: true even when the folder sandbox is configured and unavailable', async () => {
    const base = await makeTempDir();
    const folderA = path.join(base, 'folder-a');
    await fs.mkdir(folderA, { recursive: true });
    const serverScript = path.join(base, 'fake-mcp.cjs');
    await fs.writeFile(serverScript, FAKE_STDIO_MCP_SERVER, 'utf8');

    const manager = trackManager(new McpManager());
    manager.upsertServer({
      id: 'mcp_host',
      name: 'godot',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      enabled: true,
      runsOutsideSandbox: true,
    });

    const ctx: McpConnectionContext = {
      workspaceId: 'ws-a',
      workspacePath: folderA,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      assertSandboxReady: async () => {
        throw new SandboxUnavailableError('bwrap', 'bwrap is not installed');
      },
      sandboxOptions: {
        platform: 'linux',
        resolveBinary: () => null,
      },
      useSystemdScope: false,
    };

    const status = await manager.connectServer('mcp_host', { context: ctx });
    expect(status.connected).toBe(true);
    expect(status.sandboxMode).toBe('off');

    const tools = await manager.buildAgentToolsForServers(['mcp_host'], ctx);
    const out = await tools[0].execute(
      {},
      { workspaceRoot: folderA, sessionId: 's1', turnId: 't1' },
      'tc_host'
    );
    const parsed = JSON.parse(out.content) as { fakeSandbox: string | null };
    expect(parsed.fakeSandbox).toBeNull();
  });

  it('fails closed with a clear SandboxUnavailableError when sandbox is unavailable and exception is off', async () => {
    const base = await makeTempDir();
    const folderA = path.join(base, 'folder-a');
    await fs.mkdir(folderA, { recursive: true });
    const sentinel = path.join(base, 'should-not-start.txt');
    const serverScript = path.join(base, 'sentinel-mcp.cjs');
    await fs.writeFile(
      serverScript,
      `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'started');\n${FAKE_STDIO_MCP_SERVER}`,
      'utf8'
    );

    const manager = trackManager(new McpManager());
    manager.upsertServer({
      id: 'mcp_blocked',
      name: 'blocked',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      enabled: true,
      runsOutsideSandbox: false,
    });

    const unavailableCtx: McpConnectionContext = {
      workspaceId: 'ws-a',
      workspacePath: folderA,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      sandboxOptions: {
        platform: 'linux',
        resolveBinary: () => null,
      },
      useSystemdScope: false,
    };

    await expect(manager.connectServer('mcp_blocked', { context: unavailableCtx })).rejects.toThrow(
      SandboxUnavailableError
    );
    await expect(
      manager.buildAgentToolsForServers(['mcp_blocked'], unavailableCtx)
    ).rejects.toThrow(/unavailable|bubblewrap|bwrap/i);

    // Server process was never spawned
    await expect(fs.access(sentinel)).rejects.toThrow();
    expect(manager.activeConnectionCount('mcp_blocked')).toBe(0);
  });

  it('suggests likely causes when a server fails inside the sandbox', async () => {
    if (process.platform === 'win32') return;
    const base = await makeTempDir();
    const folderA = path.join(base, 'folder-a');
    await fs.mkdir(folderA, { recursive: true });
    const failingScript = path.join(base, 'crash-mcp.cjs');
    await fs.writeFile(
      failingScript,
      `process.stderr.write('ECONNREFUSED 127.0.0.1:9876\\n'); process.exit(1);\n`,
      'utf8'
    );
    const fakeBwrap = await writeFakeBwrapWrapper(base);

    const manager = trackManager(new McpManager());
    manager.upsertServer({
      id: 'mcp_crash',
      name: 'blender',
      transport: 'stdio',
      command: process.execPath,
      args: [failingScript],
      enabled: true,
      runsOutsideSandbox: false,
    });

    const ctx: McpConnectionContext = {
      workspaceId: 'ws-a',
      workspacePath: folderA,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      sandboxOptions: {
        platform: 'linux',
        resolveBinary: (bin) => (bin === 'bwrap' ? fakeBwrap : null),
      },
      useSystemdScope: false,
    };

    let caught: Error | null = null;
    try {
      await manager.connectServer('mcp_crash', { context: ctx });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain('network access is off');
    expect(caught!.message).toContain('Read-only tool folders');
    expect(caught!.message).toContain('Runs outside the sandbox');
  });

  it('never reuses an unsandboxed or another folder connection for a sandboxed folder, while unsandboxed folders share one', async () => {
    if (process.platform === 'win32') return;
    const base = await makeTempDir();
    const folderU1 = path.join(base, 'unsandboxed-1');
    const folderU2 = path.join(base, 'unsandboxed-2');
    const folderA = path.join(base, 'sandboxed-a');
    const folderB = path.join(base, 'sandboxed-b');
    await Promise.all([folderU1, folderU2, folderA, folderB].map((d) => fs.mkdir(d, { recursive: true })));
    const serverScript = path.join(base, 'fake-mcp.cjs');
    await fs.writeFile(serverScript, FAKE_STDIO_MCP_SERVER, 'utf8');
    const fakeBwrap = await writeFakeBwrapWrapper(base);

    const manager = trackManager(new McpManager());
    manager.upsertServer({
      id: 'mcp_shared',
      name: 'shared',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      enabled: true,
      runsOutsideSandbox: false,
    });

    const callInspect = async (ctx: McpConnectionContext) => {
      const tools = await manager.buildAgentToolsForServers(['mcp_shared'], ctx);
      const out = await tools[0].execute(
        {},
        { workspaceRoot: ctx.workspacePath ?? base, sessionId: 's', turnId: 't' },
        'tc'
      );
      return JSON.parse(out.content) as { pid: number; fakeSandbox: string | null; cwd: string };
    };

    const ctxU1: McpConnectionContext = { workspaceId: 'u1', workspacePath: folderU1, sandbox: { mode: 'off' }, useSystemdScope: false };
    const ctxU2: McpConnectionContext = { workspaceId: 'u2', workspacePath: folderU2, sandbox: { mode: 'off' }, useSystemdScope: false };
    const ctxA: McpConnectionContext = {
      workspaceId: 'ws-a',
      workspacePath: folderA,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      sandboxOptions: { platform: 'linux', resolveBinary: (b) => (b === 'bwrap' ? fakeBwrap : null) },
      useSystemdScope: false,
    };
    const ctxB: McpConnectionContext = {
      workspaceId: 'ws-b',
      workspacePath: folderB,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      sandboxOptions: { platform: 'linux', resolveBinary: (b) => (b === 'bwrap' ? fakeBwrap : null) },
      useSystemdScope: false,
    };

    // Unsandboxed folders share a single host connection
    const resU1 = await callInspect(ctxU1);
    const resU2 = await callInspect(ctxU2);
    expect(resU1.fakeSandbox).toBeNull();
    expect(resU2.pid).toBe(resU1.pid);
    expect(manager.activeConnectionCount('mcp_shared')).toBe(1);

    // Sandboxed folder A must NOT reuse the host connection
    expect(manager.getServerStatus('mcp_shared', ctxA)?.connected).toBe(false);
    const resA = await callInspect(ctxA);
    expect(resA.fakeSandbox).toBe('bwrap');
    expect(resA.pid).not.toBe(resU1.pid);
    expect(resA.cwd).toBe(path.resolve(folderA));
    expect(manager.activeConnectionCount('mcp_shared')).toBe(2);

    // Sandboxed folder B must NOT reuse folder A's or host's connection
    expect(manager.getServerStatus('mcp_shared', ctxB)?.connected).toBe(false);
    const resB = await callInspect(ctxB);
    expect(resB.fakeSandbox).toBe('bwrap');
    expect(resB.pid).not.toBe(resA.pid);
    expect(resB.pid).not.toBe(resU1.pid);
    expect(resB.cwd).toBe(path.resolve(folderB));
    expect(manager.activeConnectionCount('mcp_shared')).toBe(3);

    // Second call in folder A reuses folder A's own sandboxed connection
    const resA2 = await callInspect(ctxA);
    expect(resA2.pid).toBe(resA.pid);
    expect(manager.activeConnectionCount('mcp_shared')).toBe(3);

    // disconnectWorkspace closes only folder A's sandboxed connection
    const closedCount = await manager.disconnectWorkspace('ws-a', folderA);
    expect(closedCount).toBe(1);
    expect(manager.getServerStatus('mcp_shared', ctxA)?.connected).toBe(false);
    expect(manager.getServerStatus('mcp_shared', ctxB)?.connected).toBe(true);
    expect(manager.getServerStatus('mcp_shared', ctxU1)?.connected).toBe(true);
    expect(manager.activeConnectionCount('mcp_shared')).toBe(2);
  });

  it('does not wrap HTTP MCP servers even when the folder sandbox is configured and unavailable', async () => {
    const httpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method: string };
        res.setHeader('Content-Type', 'application/json');
        if (msg.method === 'initialize') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
            })
          );
          return;
        }
        if (msg.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }] },
            })
          );
          return;
        }
        res.statusCode = 202;
        res.end();
      });
    });
    servers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const manager = trackManager(new McpManager());
    manager.upsertServer({
      id: 'mcp_http',
      name: 'docs',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      enabled: true,
    });

    const sbxCtx: McpConnectionContext = {
      workspaceId: 'ws-a',
      workspacePath: '/tmp/ws-a',
      sandbox: { mode: 'bwrap', allowNetwork: false },
      assertSandboxReady: async () => {
        throw new SandboxUnavailableError('bwrap', 'bwrap unavailable');
      },
    };

    const status = await manager.connectServer('mcp_http', { context: sbxCtx });
    expect(status.connected).toBe(true);
    expect(status.sandboxMode).toBe('off');
    expect(status.tools.map((t) => t.name)).toEqual(['ping']);
  });

  it('terminates the entire process tree (including spawned child workers) on disconnect', async () => {
    const base = await makeTempDir();
    const serverScript = path.join(base, 'fake-mcp.cjs');
    await fs.writeFile(serverScript, FAKE_STDIO_MCP_SERVER, 'utf8');

    const manager = trackManager(new McpManager());
    manager.upsertServer({
      id: 'mcp_tree',
      name: 'tree',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      env: { SPAWN_CHILD_WORKER: '1' },
      enabled: true,
      runsOutsideSandbox: false,
    });

    const ctx: McpConnectionContext = {
      workspacePath: base,
      sandbox: { mode: 'off' },
      useSystemdScope: false,
    };

    const tools = await manager.buildAgentToolsForServers(['mcp_tree'], ctx);
    const out = await tools[0].execute(
      {},
      { workspaceRoot: base, sessionId: 's', turnId: 't' },
      'tc_tree'
    );
    const { pid, childPid } = JSON.parse(out.content) as { pid: number; childPid: number | null };
    expect(childPid).toBeTypeOf('number');
    expect(isPidAlive(pid)).toBe(true);
    expect(isPidAlive(childPid!)).toBe(true);

    await manager.disconnectServerAsync('mcp_tree', ctx);

    // Both the MCP server process and its background child worker must be gone
    expect(isPidAlive(pid)).toBe(false);
    expect(isPidAlive(childPid!)).toBe(false);
  });

  it.skipIf(!canRunRealBwrap())(
    'runs a fake stdio MCP server inside real bubblewrap (bwrap) with $HOME hidden',
    async () => {
      const base = await makeTempDir();
      const serverScript = path.join(base, 'fake-mcp.cjs');
      await fs.writeFile(serverScript, FAKE_STDIO_MCP_SERVER, 'utf8');
      const nodeDir = path.dirname(process.execPath);

      const manager = trackManager(new McpManager());
      manager.upsertServer({
        id: 'mcp_real_bwrap',
        name: 'real-bwrap',
        transport: 'stdio',
        command: process.execPath,
        args: [serverScript],
        env: { MCP_SERVER_TOKEN: 'ok-inside-bwrap' },
        enabled: true,
        runsOutsideSandbox: false,
      });

      const ctx: McpConnectionContext = {
        workspaceId: 'ws-real',
        workspacePath: base,
        sandbox: {
          mode: 'bwrap',
          allowNetwork: false,
          extraReadOnlyPaths: [nodeDir],
        },
        useSystemdScope: false,
      };

      const status = await manager.connectServer('mcp_real_bwrap', { context: ctx });
      expect(status.connected).toBe(true);
      expect(status.sandboxMode).toBe('bwrap');

      const tools = await manager.buildAgentToolsForServers(['mcp_real_bwrap'], ctx);
      const out = await tools[0].execute(
        {},
        { workspaceRoot: base, sessionId: 's', turnId: 't' },
        'tc_real'
      );
      const parsed = JSON.parse(out.content) as { serverToken: string | null; cwd: string };
      expect(parsed.serverToken).toBe('ok-inside-bwrap');
      expect(parsed.cwd).toBe(path.resolve(base));
    }
  );
});
