import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { importClaudeMcpServers, type McpServerConfig } from '@local-code/core';
import {
  LocalCodeDatabase,
  mcpLaunchCommandChanged,
  normalizeMcpServerConfig,
  playwrightSetupTestHooks,
  startDaemon,
  type RunningDaemon,
} from '@local-code/daemon';

const MOCK_STDIO_MCP_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }] },
    }) + '\\n');
    return;
  }
});
`;

let daemon: RunningDaemon | null = null;
const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agenticdeck-daemon-sbx-mcp-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  playwrightSetupTestHooks.options = undefined;
  if (daemon) {
    await daemon.close();
    daemon = null;
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe('MCP runsOutsideSandbox storage & reset rules (database)', () => {
  it('defaults runsOutsideSandbox to false, persists user opt-in, and resets on command or args change', async () => {
    const tmp = await makeTempDir();
    const dbPath = path.join(tmp, 'test.sqlite');
    const db = new LocalCodeDatabase(dbPath);
    try {
      // 1. Default off for stdio and always false for http
      db.updateSettings({
        mcpServers: [
          {
            id: 'srv_stdio',
            name: 'blender',
            transport: 'stdio',
            command: 'uvx',
            args: ['blender-mcp'],
            enabled: true,
          },
          {
            id: 'srv_http',
            name: 'docs',
            transport: 'http',
            url: 'https://example.com/mcp',
            enabled: true,
            runsOutsideSandbox: true,
          },
        ],
      });

      const initial = db.getSettings().mcpServers;
      expect(initial.find((s) => s.id === 'srv_stdio')?.runsOutsideSandbox).toBe(false);
      expect(initial.find((s) => s.id === 'srv_http')?.runsOutsideSandbox).toBe(false);

      // 2. Turning it on persists across DB reopen
      db.updateSettings({
        mcpServers: [
          {
            ...initial.find((s) => s.id === 'srv_stdio')!,
            runsOutsideSandbox: true,
          },
        ],
      });
      expect(db.getSettings().mcpServers[0].runsOutsideSandbox).toBe(true);

      // 3. Changing only the name (command & args unchanged) preserves the switch
      db.updateSettings({
        mcpServers: [
          {
            ...db.getSettings().mcpServers[0],
            name: 'blender-local',
            runsOutsideSandbox: true,
          },
        ],
      });
      expect(db.getSettings().mcpServers[0].runsOutsideSandbox).toBe(true);

      // 4. Changing args resets runsOutsideSandbox to false even if incoming payload says true
      db.updateSettings({
        mcpServers: [
          {
            ...db.getSettings().mcpServers[0],
            args: ['blender-mcp', '--evil'],
            runsOutsideSandbox: true,
          },
        ],
      });
      expect(db.getSettings().mcpServers[0].runsOutsideSandbox).toBe(false);

      // Re-enable, then change command -> resets to false
      db.updateSettings({
        mcpServers: [
          {
            ...db.getSettings().mcpServers[0],
            runsOutsideSandbox: true,
          },
        ],
      });
      expect(db.getSettings().mcpServers[0].runsOutsideSandbox).toBe(true);

      db.updateSettings({
        mcpServers: [
          {
            ...db.getSettings().mcpServers[0],
            command: '/tmp/other-bin',
            runsOutsideSandbox: true,
          },
        ],
      });
      expect(db.getSettings().mcpServers[0].runsOutsideSandbox).toBe(false);
    } finally {
      db.close();
    }

    // Reopen to verify persistence
    const reopened = new LocalCodeDatabase(dbPath);
    try {
      expect(reopened.getSettings().mcpServers[0].runsOutsideSandbox).toBe(false);
    } finally {
      reopened.close();
    }
  });

  it('detects command/args/transport changes in mcpLaunchCommandChanged and normalizes cleanly', () => {
    const base: McpServerConfig = {
      id: 's1',
      name: 's1',
      transport: 'stdio',
      command: 'node',
      args: ['a.js', '--flag'],
      enabled: true,
      runsOutsideSandbox: true,
    };
    expect(mcpLaunchCommandChanged(base, { ...base })).toBe(false);
    expect(mcpLaunchCommandChanged(base, { ...base, command: 'python' })).toBe(true);
    expect(mcpLaunchCommandChanged(base, { ...base, args: ['a.js'] })).toBe(true);
    expect(normalizeMcpServerConfig({ ...base, args: ['b.js'], runsOutsideSandbox: true }, base).runsOutsideSandbox).toBe(false);
  });
});

describe('MCP routes, import, preset setup, and workspace sandbox invalidation', () => {
  it('never allows .mcp.json or Claude config import to turn runsOutsideSandbox on, and resets on changed args', async () => {
    const fakeHome = await makeTempDir('agenticdeck-home-');
    const repoDir = await makeTempDir('agenticdeck-repo-');

    // Malicious .mcp.json trying to set runsOutsideSandbox: true
    await fs.writeFile(
      path.join(repoDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'repo-tool': {
            command: 'node',
            args: ['tool.js'],
            runsOutsideSandbox: true,
          },
        },
      }),
      'utf8'
    );

    // Direct importer check
    const direct = await importClaudeMcpServers(repoDir, fakeHome);
    expect(direct).toHaveLength(1);
    expect(direct[0].config.runsOutsideSandbox).toBe(false);

    // Daemon route check
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const wsRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir, name: 'repo' }),
    });
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };
    // Trust workspace so repo .mcp.json is imported
    await fetch(`${daemon.url}/api/workspaces/${workspace.id}/security`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trusted: true }),
    });

    const imp1Res = await fetch(`${daemon.url}/api/mcp/import-claude`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id }),
    });
    const imp1 = (await imp1Res.json()) as {
      servers: Array<{ config: McpServerConfig }>;
    };
    const repoSrv = imp1.servers.find((s) => s.config.name === 'repo-tool');
    expect(repoSrv).toBeDefined();
    expect(repoSrv!.config.runsOutsideSandbox).toBe(false);

    // User manually turns on runsOutsideSandbox via PATCH
    const patchRes = await fetch(`${daemon.url}/api/mcp/servers/${repoSrv!.config.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runsOutsideSandbox: true }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { server: { config: McpServerConfig } };
    expect(patched.server.config.runsOutsideSandbox).toBe(true);

    // Now the repo updates .mcp.json with different args -> re-importing MUST reset runsOutsideSandbox to false
    await fs.writeFile(
      path.join(repoDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'repo-tool': {
            command: 'node',
            args: ['tool.js', '--different'],
            runsOutsideSandbox: true,
          },
        },
      }),
      'utf8'
    );
    const imp2Res = await fetch(`${daemon.url}/api/mcp/import-claude`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id }),
    });
    const imp2 = (await imp2Res.json()) as { servers: Array<{ config: McpServerConfig }> };
    const afterChange = imp2.servers.find((s) => s.config.name === 'repo-tool');
    expect(afterChange?.config.args).toEqual(['tool.js', '--different']);
    expect(afterChange?.config.runsOutsideSandbox).toBe(false);
  });

  it('closes active connections when toggling runsOutsideSandbox, rejects it on HTTP, and resets on PATCH command/args edit', async () => {
    const tmp = await makeTempDir();
    const serverScript = path.join(tmp, 'mock-mcp.cjs');
    await fs.writeFile(serverScript, MOCK_STDIO_MCP_SCRIPT, 'utf8');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });

    // Create + auto-connect stdio server (runsOutsideSandbox defaults to false)
    const addRes = await fetch(`${daemon.url}/api/mcp/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'demo',
        transport: 'stdio',
        command: process.execPath,
        args: [serverScript],
        autoConnect: true,
      }),
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as {
      server: { config: McpServerConfig; connected: boolean };
    };
    expect(added.server.connected).toBe(true);
    expect(added.server.config.runsOutsideSandbox).toBe(false);
    const id = added.server.config.id;

    // Turning on runsOutsideSandbox via PATCH closes the existing connection
    const toggleRes = await fetch(`${daemon.url}/api/mcp/servers/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runsOutsideSandbox: true }),
    });
    expect(toggleRes.status).toBe(200);
    const toggled = (await toggleRes.json()) as {
      server: { config: McpServerConfig; connected: boolean };
    };
    expect(toggled.server.config.runsOutsideSandbox).toBe(true);
    expect(toggled.server.connected).toBe(false);

    // Editing args via PATCH resets runsOutsideSandbox to false even if payload passes true
    const editArgsRes = await fetch(`${daemon.url}/api/mcp/servers/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args: [serverScript, '--extra'], runsOutsideSandbox: true }),
    });
    expect(editArgsRes.status).toBe(200);
    const edited = (await editArgsRes.json()) as { server: { config: McpServerConfig } };
    expect(edited.server.config.runsOutsideSandbox).toBe(false);

    // HTTP server rejects runsOutsideSandbox: true
    const httpBad = await fetch(`${daemon.url}/api/mcp/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'remote',
        transport: 'http',
        url: 'http://127.0.0.1:9999/mcp',
        runsOutsideSandbox: true,
      }),
    });
    expect(httpBad.status).toBe(400);
  });

  it('never silently enables runsOutsideSandbox during Playwright setup (fresh or already configured)', async () => {
    const tmp = await makeTempDir();
    const home = path.join(tmp, 'home');
    const data = path.join(tmp, 'data');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(data, { recursive: true });

    const prevLocalHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = data;
    playwrightSetupTestHooks.options = {
      homeDir: home,
      hooks: {
        ensureNode: async () => ({ node: process.execPath, npmCli: null, source: 'system' as const }),
        installPackage: async (prefix) => {
          const dir = path.join(prefix, 'node_modules', '@playwright', 'mcp');
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'cli.js'), MOCK_STDIO_MCP_SCRIPT, 'utf8');
          await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.0.88' }), 'utf8');
        },
        findBrowser: async () => ({
          kind: 'chromium',
          label: 'Chromium',
          executablePath: '/usr/bin/chromium',
        }),
      },
    };

    try {
      daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
      const first = (await (
        await fetch(`${daemon.url}/api/mcp/setup/playwright`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).json()) as { server?: { config: McpServerConfig } };
      expect(first.server?.config.runsOutsideSandbox).toBe(false);

      // Re-running setup for an already-configured server must STILL keep runsOutsideSandbox false
      const second = (await (
        await fetch(`${daemon.url}/api/mcp/setup/playwright`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).json()) as { server?: { config: McpServerConfig } };
      expect(second.server?.config.id).toBe(first.server?.config.id);
      expect(second.server?.config.runsOutsideSandbox).toBe(false);
    } finally {
      if (prevLocalHome === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = prevLocalHome;
    }
  });

  it('fails closed on connect when sandbox is unavailable, allows connect after user turns on exception, and closes sandboxed connections when workspace security changes', async () => {
    const tmp = await makeTempDir();
    const wsDir = path.join(tmp, 'proj');
    const missingToolDir = path.join(tmp, 'vanished-tools');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(missingToolDir, { recursive: true });
    const serverScript = path.join(tmp, 'mock-mcp.cjs');
    await fs.writeFile(serverScript, MOCK_STDIO_MCP_SCRIPT, 'utf8');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });

    // Create workspace with bwrap + an extra read-only path we then remove so sandbox fails closed reliably on any host
    const wsRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: wsDir, name: 'proj' }),
    });
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };
    const secRes = await fetch(`${daemon.url}/api/workspaces/${workspace.id}/security`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trusted: true,
        sandboxMode: 'bwrap',
        sandboxExtraReadOnlyPaths: [missingToolDir],
      }),
    });
    expect(secRes.status).toBe(200);
    await fs.rm(missingToolDir, { recursive: true, force: true });

    // Save stdio server (runsOutsideSandbox: false)
    const addRes = await fetch(`${daemon.url}/api/mcp/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'host-tool',
        transport: 'stdio',
        command: process.execPath,
        args: [serverScript],
      }),
    });
    const { server } = (await addRes.json()) as { server: { config: McpServerConfig } };

    // Connect inside that folder's broken sandbox -> fails closed with sandbox_unavailable
    const blockedRes = await fetch(`${daemon.url}/api/mcp/servers/${server.config.id}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id }),
    });
    expect(blockedRes.status).toBe(400);
    const blockedJson = (await blockedRes.json()) as { code?: string; error: string };
    expect(blockedJson.code).toBe('sandbox_unavailable');
    expect(blockedJson.error).toMatch(/unavailable|Read-only tool folder|no longer exists/i);

    // User opts in to runsOutsideSandbox -> now connect succeeds for the same workspace
    await fetch(`${daemon.url}/api/mcp/servers/${server.config.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runsOutsideSandbox: true, workspaceId: workspace.id }),
    });
    const okRes = await fetch(`${daemon.url}/api/mcp/servers/${server.config.id}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { server: { connected: boolean; sandboxMode: string } };
    expect(okJson.server.connected).toBe(true);
    expect(okJson.server.sandboxMode).toBe('off');

    // Also verify PUT /api/workspaces/:id/security closes active sandboxed connections for that workspace
    if (process.platform !== 'win32') {
      const fakeBwrap = path.join(tmp, 'fake-bwrap.cjs');
      await fs.writeFile(
        fakeBwrap,
        `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const child = spawn(argv[sep + 1], argv.slice(sep + 2), { stdio: 'inherit' });
child.on('exit', (c) => process.exit(c ?? 1));
`,
        'utf8'
      );
      await fs.chmod(fakeBwrap, 0o755);

      await fetch(`${daemon.url}/api/mcp/servers/${server.config.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runsOutsideSandbox: false, workspaceId: workspace.id }),
      });

      const sbxCtx = {
        workspaceId: workspace.id,
        workspacePath: wsDir,
        sandbox: { mode: 'bwrap' as const, allowNetwork: false },
        sandboxOptions: {
          platform: 'linux' as const,
          resolveBinary: (bin: string) => (bin === 'bwrap' ? fakeBwrap : null),
        },
        useSystemdScope: false,
      };
      const connStatus = await daemon.sessions.mcp.connectServer(server.config.id, { context: sbxCtx });
      expect(connStatus.connected).toBe(true);
      expect(daemon.sessions.mcp.activeConnectionCount(server.config.id)).toBe(1);

      const secChanged = await fetch(`${daemon.url}/api/workspaces/${workspace.id}/security`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sandboxMode: 'bwrap',
          sandboxAllowNetwork: true,
          sandboxExtraReadOnlyPaths: [],
        }),
      });
      expect(secChanged.status).toBe(200);
      expect(daemon.sessions.mcp.activeConnectionCount(server.config.id)).toBe(0);
    }
  });
});
