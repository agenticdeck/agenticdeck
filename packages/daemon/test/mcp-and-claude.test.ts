import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAntigravityInvocation,
  buildClaudeCodeInvocation,
  CliAuthManager,
  discoverAntigravityCliSessions,
  discoverClaudeCliSessions,
  importClaudeMcpServers,
  McpManager,
  runClaudeCodeTurn,
  runGit,
  setupBlenderMcp,
  storedMessagesToLLM,
  type ToolContext,
} from '@local-code/core';
import { playwrightSetupTestHooks, startDaemon, type RunningDaemon } from '@local-code/daemon';

// Tiny 1x1 transparent PNG in base64 (simulating Blender MCP viewport screenshot)
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const MOCK_MCP_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return; // notification

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-blender-mcp', version: '1.0.0' }
      }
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
            name: 'get_viewport_screenshot',
            description: 'Capture current Blender 3D viewport screenshot',
            inputSchema: {
              type: 'object',
              properties: { max_size: { type: 'number' } }
            }
          }
        ]
      }
    }) + '\\n');
    return;
  }

  if (msg.method === 'tools/call') {
    const args = (msg.params && msg.params.arguments) || {};
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [
          { type: 'text', text: 'Captured viewport at max_size=' + (args.max_size || 800) },
          { type: 'image', mimeType: 'image/png', data: '${SAMPLE_PNG_BASE64}' }
        ],
        isError: false
      }
    }) + '\\n');
    return;
  }

  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found' }
  }) + '\\n');
});
`;

let daemon: RunningDaemon | null = null;
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (daemon) {
    await daemon.close();
    daemon = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('MCP Client, McpManager & Inline Images', () => {
  it('connects to a stdio MCP server, discovers tools, and extracts inline PNG images', async () => {
    const tmp = await makeTempDir('local-code-mcp-');
    const serverScript = path.join(tmp, 'mock-mcp.cjs');
    await fs.writeFile(serverScript, MOCK_MCP_SERVER_SCRIPT, 'utf8');

    const manager = new McpManager();
    manager.upsertServer({
      id: 'mcp_blender_test',
      name: 'blender',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      enabled: true,
    });

    try {
      const status = await manager.connectServer('mcp_blender_test');
      expect(status.connected).toBe(true);
      expect(status.tools).toHaveLength(1);
      expect(status.tools[0].name).toBe('get_viewport_screenshot');
      expect(status.tools[0].qualifiedName).toBe('mcp__blender__get_viewport_screenshot');

      const agentTools = await manager.buildAgentToolsForServers(['mcp_blender_test']);
      expect(agentTools).toHaveLength(1);

      const ctx: ToolContext = {
        workspaceRoot: tmp,
        sessionId: 'sess_test',
        turnId: 'turn_test',
      };
      const result = await agentTools[0].execute({ max_size: 512 }, ctx);
      expect(result.isError).toBe(false);
      expect(result.content).toContain('Captured viewport at max_size=512');
      expect(result.images).toHaveLength(1);
      expect(result.images?.[0]).toEqual({
        mimeType: 'image/png',
        data: SAMPLE_PNG_BASE64,
      });
    } finally {
      manager.disconnectAll();
    }
  });
});

describe('Claude Code MCP Config Importer', () => {
  it('imports MCP servers from ~/.claude.json (global + project) and workspace .mcp.json', async () => {
    const fakeHome = await makeTempDir('local-code-home-');
    const fakeWorkspace = await makeTempDir('local-code-game-');

    await fs.writeFile(
      path.join(fakeHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          blender: {
            command: 'uvx',
            args: ['blender-mcp'],
          },
        },
        projects: {
          [fakeWorkspace]: {
            mcpServers: {
              'game-assets': {
                url: 'http://localhost:8765/mcp',
              },
            },
          },
        },
      }),
      'utf8'
    );

    await fs.writeFile(
      path.join(fakeWorkspace, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          blender: {
            command: 'uvx',
            args: ['blender-mcp', '--port', '9876'],
          },
        },
      }),
      'utf8'
    );

    const imported = await importClaudeMcpServers(fakeWorkspace, fakeHome);
    const byName = new Map(imported.map((i) => [i.config.name, i]));

    expect(byName.size).toBe(2);
    // Workspace .mcp.json overrides ~/.claude.json for same server name
    expect(byName.get('blender')?.config.transport).toBe('stdio');
    expect(byName.get('blender')?.config.command).toBe('uvx');
    expect(byName.get('blender')?.config.args).toEqual(['blender-mcp', '--port', '9876']);
    expect(byName.get('game-assets')?.config.transport).toBe('http');
    expect(byName.get('game-assets')?.config.url).toBe('http://localhost:8765/mcp');
  });
});

describe('Daemon MCP & Claude Code Backend Routes', () => {
  it('manages MCP servers via REST API and persists session backend + enabledMcpServers', async () => {
    const tmp = await makeTempDir('local-code-daemon-mcp-');
    const serverScript = path.join(tmp, 'mock-mcp.cjs');
    await fs.writeFile(serverScript, MOCK_MCP_SERVER_SCRIPT, 'utf8');

    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
    });
    const base = daemon.url;

    // 1. Check Claude CLI detection route
    const claudeRes = await fetch(`${base}/api/providers/claude`);
    expect(claudeRes.status).toBe(200);
    const claudeJson = (await claudeRes.json()) as { available: boolean };
    expect(typeof claudeJson.available).toBe('boolean');

    // 2. Add & auto-connect mock MCP server
    const addRes = await fetch(`${base}/api/mcp/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'blender',
        transport: 'stdio',
        command: process.execPath,
        args: [serverScript],
        autoConnect: true,
      }),
    });
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as {
      server: { config: { id: string; name: string }; connected: boolean; tools: Array<{ name: string }> };
    };
    expect(added.server.connected).toBe(true);
    expect(added.server.tools.map((t) => t.name)).toContain('get_viewport_screenshot');
    const serverId = added.server.config.id;

    // 3. Create workspace + session with backend='claude-code' and enabledMcpServers
    const wsRes = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: tmp, name: 'game-proj' }),
    });
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    const sessRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.id,
        backend: 'claude-code',
        enabledMcpServers: [serverId],
      }),
    });
    expect(sessRes.status).toBe(201);
    const { session } = (await sessRes.json()) as {
      session: { id: string; backend: string; enabledMcpServers: string[] };
    };
    expect(session.backend).toBe('claude-code');
    expect(session.enabledMcpServers).toEqual([serverId]);

    // 4. Switch backend back to lmstudio via PATCH
    const patchRes = await fetch(`${base}/api/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend: 'lmstudio', enabledMcpServers: [serverId] }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      session: { backend: string; enabledMcpServers: string[] };
    };
    expect(patched.session.backend).toBe('lmstudio');
    expect(patched.session.enabledMcpServers).toEqual([serverId]);

    // 5. Disconnect & delete MCP server cleanly
    const discRes = await fetch(`${base}/api/mcp/servers/${serverId}/disconnect`, { method: 'POST' });
    expect(discRes.status).toBe(200);
    const disc = (await discRes.json()) as { server: { connected: boolean } };
    expect(disc.server.connected).toBe(false);

    const delRes = await fetch(`${base}/api/mcp/servers/${serverId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
  });

  it('builds Claude Code stream-json multimodal payloads and LM Studio VLM messages for dropped images & files', () => {
    const inv = buildClaudeCodeInvocation({
      prompt: 'Fix the slope spin shown in this Godot screenshot',
      attachmentsDir: '/tmp/local_code_attachments/sess_1',
      approvalMode: 'auto-edit',
      claudeSessionId: 'claude-sess-42',
      attachments: [
        {
          id: 'att_1',
          name: 'godot_bug.png',
          mimeType: 'image/png',
          size: 68,
          kind: 'image',
          data: SAMPLE_PNG_BASE64,
          savedPath: '/tmp/local_code_attachments/sess_1/godot_bug.png',
        },
        {
          id: 'att_2',
          name: 'player.gd',
          mimeType: 'text/plain',
          size: 42,
          kind: 'file',
          savedPath: '/tmp/local_code_attachments/sess_1/player.gd',
          textContent: 'extends CharacterBody3D\n',
        },
      ],
    });

    expect(inv.args).toContain('--input-format');
    expect(inv.args).toContain('stream-json');
    expect(inv.args).toContain('--include-partial-messages');
    expect(inv.args).toContain('--add-dir');
    expect(inv.args).toContain('/tmp/local_code_attachments/sess_1');
    expect(inv.args).toContain('--resume');
    expect(inv.stdinPayload).not.toBeNull();

    const textOnly = buildClaudeCodeInvocation({
      prompt: 'Continue phase 8',
      approvalMode: 'auto-edit',
    });
    expect(textOnly.args).toContain('--include-partial-messages');
    expect(textOnly.args).toContain('--permission-prompt-tool');
    expect(textOnly.args).toContain('stdio');
    expect(textOnly.keepStdinOpen).toBe(true);
    expect(textOnly.stdinPayload).not.toBeNull();

    const autoAll = buildClaudeCodeInvocation({
      prompt: 'Continue phase 8',
      approvalMode: 'auto-all',
    });
    expect(autoAll.args).toContain('--dangerously-skip-permissions');
    expect(autoAll.stdinPayload).toBeNull();
    expect(autoAll.keepStdinOpen).toBe(false);

    const parsed = JSON.parse(inv.stdinPayload!.trim()) as {
      type: string;
      message: { role: string; content: Array<Record<string, unknown>> };
    };
    expect(parsed.type).toBe('user');
    expect(parsed.message.content[0]).toEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: SAMPLE_PNG_BASE64,
      },
    });
    const textBlock = parsed.message.content.find((b) => b.type === 'text') as { text: string };
    expect(textBlock.text).toContain('Fix the slope spin');
    expect(textBlock.text).toContain('/tmp/local_code_attachments/sess_1/player.gd');

    // Verify LM Studio multimodal formatting as well
    const llmMsgs = storedMessagesToLLM([
      {
        id: 'm1',
        sessionId: 's1',
        turnId: 't1',
        role: 'user',
        content: 'Check this screenshot',
        images: [{ mimeType: 'image/png', data: SAMPLE_PNG_BASE64 }],
        attachments: [
          {
            id: 'att_2',
            name: 'player.gd',
            mimeType: 'text/plain',
            size: 24,
            kind: 'file',
            savedPath: '/tmp/player.gd',
            textContent: 'extends CharacterBody3D',
          },
        ],
        createdAt: Date.now(),
      },
    ]);
    const userMsg = llmMsgs[llmMsgs.length - 1];
    expect(Array.isArray(userMsg.content)).toBe(true);
    const parts = userMsg.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts[0].text).toContain('extends CharacterBody3D');
    expect(parts[1].image_url?.url).toBe(`data:image/png;base64,${SAMPLE_PNG_BASE64}`);
  });

  it('saves dropped screenshots and files on disk and persists them on user messages via /turns', async () => {
    const tmp = await makeTempDir('local-code-attach-');
    const prevHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = tmp;

    try {
      daemon = await startDaemon({
        port: 0,
        dbPath: ':memory:',
      });
      const base = daemon.url;

      const wsRes = await fetch(`${base}/api/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tmp, name: 'godot-game' }),
      });
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

      const sessRes = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspace.id, backend: 'claude-code' }),
      });
      const { session } = (await sessRes.json()) as { session: { id: string } };

      const gdBase64 = Buffer.from('extends Node3D\nfunc _ready(): pass\n', 'utf8').toString('base64');
      const turnRes = await fetch(`${base}/api/sessions/${session.id}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '',
          attachments: [
            {
              id: 'att_img',
              name: 'viewport.png',
              mimeType: 'image/png',
              size: 68,
              kind: 'image',
              data: SAMPLE_PNG_BASE64,
            },
            {
              id: 'att_gd',
              name: 'ship.gd',
              mimeType: 'text/plain',
              size: 35,
              kind: 'file',
              data: gdBase64,
            },
          ],
        }),
      });
      expect(turnRes.status).toBe(202);
      const { userMessage } = (await turnRes.json()) as {
        userMessage: {
          content: string;
          images?: Array<{ mimeType: string; data: string }>;
          attachments?: Array<{ name: string; savedPath?: string; textContent?: string }>;
        };
      };

      expect(userMessage.images).toHaveLength(1);
      expect(userMessage.images?.[0].data).toBe(SAMPLE_PNG_BASE64);
      expect(userMessage.attachments).toHaveLength(2);
      const savedImgPath = userMessage.attachments?.[0].savedPath;
      const savedGdAtt = userMessage.attachments?.[1];
      expect(savedImgPath).toBeTruthy();
      expect(savedGdAtt?.textContent).toContain('extends Node3D');

      // Verify files actually exist on disk under local_code_data/attachments/<sessionId>
      const diskStat = await fs.stat(savedImgPath!);
      expect(diskStat.size).toBeGreaterThan(0);

      // Verify messages reload from SQLite with images & attachments intact
      const msgsRes = await fetch(`${base}/api/sessions/${session.id}/messages`);
      const msgsJson = (await msgsRes.json()) as {
        messages: Array<{ role: string; images?: unknown[]; attachments?: unknown[] }>;
      };
      const persistedUser = msgsJson.messages.find((m) => m.role === 'user');
      expect(persistedUser?.images).toHaveLength(1);
      expect(persistedUser?.attachments).toHaveLength(2);
    } finally {
      if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = prevHome;
    }
  });

  it('builds Antigravity CLI stream-json invocations and exposes /api/providers/antigravity', async () => {
    const inv = buildAntigravityInvocation({
      prompt: 'Inspect the Blender render and tweak lighting',
      approvalMode: 'auto-all',
      antigravityConversationId: 'conv-agy-123',
      attachments: [
        {
          id: 'att_img',
          name: 'render.png',
          mimeType: 'image/png',
          size: 120,
          kind: 'image',
          savedPath: 'C:\\Users\\me\\local_code_data\\attachments\\s1\\render.png',
        },
      ],
    });

    expect(inv.args).toContain('-p');
    expect(inv.args).toContain('--output-format');
    expect(inv.args).toContain('stream-json');
    expect(inv.args).toContain('--conversation');
    expect(inv.args).toContain('conv-agy-123');
    expect(inv.args).toContain('--dangerously-skip-permissions');
    expect(inv.args[1]).toContain('render.png');

    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
    });
    const base = daemon.url;

    const agyRes = await fetch(`${base}/api/providers/antigravity`);
    expect(agyRes.status).toBe(200);
    const agyJson = (await agyRes.json()) as { available: boolean };
    expect(typeof agyJson.available).toBe('boolean');

    const tmp = await makeTempDir('local-code-agy-');
    const wsRes = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: tmp, name: 'agy-game' }),
    });
    const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

    const sessRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id, backend: 'antigravity' }),
    });
    expect(sessRes.status).toBe(201);
    const { session } = (await sessRes.json()) as { session: { id: string; backend: string } };
    expect(session.backend).toBe('antigravity');
  });

  it('runs in-app interactive CLI login (extracts OAuth URL, accepts pasted code via stdin, masks secret, succeeds)', async () => {
    const tmp = await makeTempDir('local-code-cli-auth-');
    const mockLoginScript = path.join(tmp, 'mock-oauth-cli.cjs');
    await fs.writeFile(
      mockLoginScript,
      `
const readline = require('node:readline');
process.stdout.write('\\x1b[32mOpen this URL in your browser:\\x1b[0m https://auth.example.test/oauth?client=demo\\n');
process.stdout.write('Paste authorization code here: ');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once('line', (line) => {
  if (line.trim() === 'SECRET-CODE-9876') {
    process.stdout.write('Successfully authenticated!\\n');
    rl.close();
    process.exit(0);
  } else {
    process.stderr.write('Invalid code\\n');
    rl.close();
    process.exit(1);
  }
});
`,
      'utf8'
    );

    const auth = new CliAuthManager();
    try {
      const started = auth.startLogin('antigravity', {
        noBrowser: true,
        binaryOverride: process.execPath,
        argsOverride: [mockLoginScript],
      });
      expect(started.status).toBe('running');
      expect(started.needsCodeInput).toBe(true);

      // Wait for mock CLI to print URL
      const deadline = Date.now() + 4000;
      while (!auth.getState('antigravity').authUrl && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      const mid = auth.getState('antigravity');
      expect(mid.authUrl).toBe('https://auth.example.test/oauth?client=demo');
      expect(mid.output).not.toContain('\x1b[');

      // Submit pasted code over stdin
      const submitted = auth.submitCode('antigravity', 'SECRET-CODE-9876');
      expect(submitted.output).not.toContain('SECRET-CODE-9876');
      expect(submitted.output).toContain('Submitted code');

      // Wait for clean exit 0
      const doneDeadline = Date.now() + 4000;
      while (auth.getState('antigravity').status === 'running' && Date.now() < doneDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      const finalState = auth.getState('antigravity');
      expect(finalState.status).toBe('success');
      expect(finalState.output).toContain('Successfully authenticated!');

      // Also verify cancel resets running state cleanly
      auth.startLogin('claude-code', {
        binaryOverride: process.execPath,
        argsOverride: [mockLoginScript],
      });
      expect(auth.getState('claude-code').status).toBe('running');
      const canceled = auth.cancelLogin('claude-code');
      expect(canceled.status).toBe('idle');
    } finally {
      auth.disposeAll();
    }
  });

  it('exposes /api/providers/:provider/login/* endpoints on the daemon', async () => {
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
    });
    const base = daemon.url;

    const statusRes = await fetch(`${base}/api/providers/antigravity/login/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      login: { provider: string; status: string };
      cli: { available: boolean };
    };
    expect(statusJson.login.provider).toBe('antigravity');
    expect(statusJson.login.status).toBe('idle');
    expect(typeof statusJson.cli.available).toBe('boolean');

    const badRes = await fetch(`${base}/api/providers/unknown/login/start`, { method: 'POST' });
    expect(badRes.status).toBe(400);

    const cancelRes = await fetch(`${base}/api/providers/claude-code/login/cancel`, {
      method: 'POST',
    });
    expect(cancelRes.status).toBe(200);
    const cancelJson = (await cancelRes.json()) as { login: { status: string } };
    expect(cancelJson.login.status).toBe('idle');
  });

  it('initializes git repos, clones repos on a chosen branch, and enriches workspaces with repoFullName', async () => {
    const tmp = await makeTempDir('local-code-git-picker-');
    const plainFolder = path.join(tmp, 'plain-game');
    const sourceRepo = path.join(tmp, 'source-repo');
    const clonedTarget = path.join(tmp, 'cloned-game');
    await fs.mkdir(plainFolder, { recursive: true });
    await fs.mkdir(sourceRepo, { recursive: true });

    // Create a local source git repo with `main` and `dev` branches
    await runGit(['init', '-b', 'main'], { cwd: sourceRepo });
    await runGit(['config', 'user.email', 'test@local.dev'], { cwd: sourceRepo });
    await runGit(['config', 'user.name', 'Test'], { cwd: sourceRepo });
    await fs.writeFile(path.join(sourceRepo, 'README.md'), '# Game\n', 'utf8');
    await runGit(['add', '-A'], { cwd: sourceRepo });
    await runGit(['commit', '-m', 'init'], { cwd: sourceRepo });
    await runGit(['checkout', '-b', 'dev'], { cwd: sourceRepo });
    await fs.writeFile(path.join(sourceRepo, 'dev.txt'), 'dev branch\n', 'utf8');
    await runGit(['add', '-A'], { cwd: sourceRepo });
    await runGit(['commit', '-m', 'dev work'], { cwd: sourceRepo });
    await runGit(['checkout', 'main'], { cwd: sourceRepo });

    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
    });
    const base = daemon.url;

    // 1. Open non-git folder & initialize git with a GitHub origin URL
    const wsRes = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: plainFolder, name: 'plain-game' }),
    });
    const { workspace } = (await wsRes.json()) as { workspace: { id: string; repoFullName: string | null } };
    expect(workspace.repoFullName).toBeNull();

    const initRes = await fetch(`${base}/api/workspaces/${workspace.id}/git/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remoteUrl: 'https://github.com/example/sample-app.git',
        defaultBranch: 'main',
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      status: { isRepo: boolean; remoteOwner: string; remoteRepo: string };
    };
    expect(initJson.status.isRepo).toBe(true);
    expect(initJson.status.remoteOwner).toBe('example');
    expect(initJson.status.remoteRepo).toBe('sample-app');

    // 2. GET /api/workspaces now enriches with repoFullName & gitBranch for sidebar grouping
    const listWsRes = await fetch(`${base}/api/workspaces`);
    const listWsJson = (await listWsRes.json()) as {
      workspaces: Array<{ id: string; repoFullName: string | null; gitBranch: string | null }>;
    };
    const enriched = listWsJson.workspaces.find((w) => w.id === workspace.id);
    expect(enriched?.repoFullName).toBe('example/sample-app');
    expect(enriched?.gitBranch).toBe('main');

    // 3. Clone sourceRepo directly on `dev` branch via /api/github/repos/clone
    const cloneRes = await fetch(`${base}/api/github/repos/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cloneUrl: sourceRepo,
        repoName: 'cloned-game',
        branch: 'dev',
        targetDir: clonedTarget,
      }),
    });
    expect(cloneRes.status).toBe(201);
    const cloneJson = (await cloneRes.json()) as {
      workspace: { id: string; gitBranch: string };
      session: { id: string };
    };
    expect(cloneJson.workspace.gitBranch).toBe('dev');
    expect(cloneJson.session.id).toBeTruthy();

    // Verify remote branch `main` is listed and can be checked out seamlessly
    const gitStatusRes = await fetch(`${base}/api/workspaces/${cloneJson.workspace.id}/git/status`);
    const gitStatusJson = (await gitStatusRes.json()) as {
      branches: Array<{ name: string; current: boolean; remote?: boolean }>;
    };
    expect(gitStatusJson.branches.some((b) => b.name === 'dev' && b.current)).toBe(true);
    expect(gitStatusJson.branches.some((b) => b.name === 'main' && b.remote)).toBe(true);

    const switchRes = await fetch(`${base}/api/workspaces/${cloneJson.workspace.id}/git/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'main', create: false }),
    });
    expect(switchRes.status).toBe(200);
    const switched = (await switchRes.json()) as { status: { branch: string } };
    expect(switched.status.branch).toBe('main');
  });

  it('discovers local Claude Code and Antigravity CLI sessions and imports them into local_code', async () => {
    const tmp = await makeTempDir('local-code-cli-history-');
    const fakeWorkspace = path.join(tmp, 'sample-app');
    const fakeClaudeDir = path.join(tmp, '.claude');
    const fakeProjDir = path.join(fakeClaudeDir, 'projects', '-home-user-sample-app');
    const fakeGeminiDir = path.join(tmp, '.gemini');
    await fs.mkdir(fakeWorkspace, { recursive: true });
    await fs.mkdir(fakeProjDir, { recursive: true });
    await fs.mkdir(path.join(fakeGeminiDir, 'antigravity-cli', 'cache'), { recursive: true });
    await fs.mkdir(path.join(fakeGeminiDir, 'antigravity-cli', 'conversations'), { recursive: true });

    const claudeUuid = '11111111-2222-3333-4444-555555555555';
    await fs.writeFile(
      path.join(fakeProjDir, `${claudeUuid}.jsonl`),
      [
        JSON.stringify({
          type: 'user',
          sessionId: claudeUuid,
          cwd: fakeWorkspace,
          message: { role: 'user', content: 'Fix the Godot camera stutter on slopes' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: claudeUuid,
          cwd: fakeWorkspace,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'I updated camera_rig.gd to interpolate in _physics_process.' }],
          },
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const agyUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    await fs.writeFile(
      path.join(fakeGeminiDir, 'antigravity-cli', 'cache', 'last_conversations.json'),
      JSON.stringify({ [fakeWorkspace]: agyUuid }),
      'utf8'
    );
    await fs.writeFile(
      path.join(fakeGeminiDir, 'antigravity-cli', 'conversations', `${agyUuid}.db`),
      'placeholder',
      'utf8'
    );

    const claudeFound = await discoverClaudeCliSessions({ claudeDir: fakeClaudeDir });
    expect(claudeFound).toHaveLength(1);
    expect(claudeFound[0].externalId).toBe(claudeUuid);
    expect(claudeFound[0].cwd).toBe(fakeWorkspace);
    expect(claudeFound[0].title).toContain('Godot camera stutter');
    expect(claudeFound[0].previewMessages).toHaveLength(2);

    const agyFound = await discoverAntigravityCliSessions({
      geminiDir: fakeGeminiDir,
      skipCliCommand: true,
    });
    expect(agyFound).toHaveLength(1);
    expect(agyFound[0].externalId).toBe(agyUuid);
    expect(agyFound[0].cwd).toBe(fakeWorkspace);

    // Import discovered Claude session into daemon and verify messages + deduplication
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
    });
    const base = daemon.url;

    const impRes = await fetch(`${base}/api/providers/history/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'claude-code',
        externalId: claudeUuid,
        title: claudeFound[0].title,
        cwd: claudeFound[0].cwd,
        previewMessages: claudeFound[0].previewMessages,
      }),
    });
    expect(impRes.status).toBe(201);
    const impJson = (await impRes.json()) as {
      session: { id: string; backend: string; claudeSessionId: string };
      workspace: { path: string };
      alreadyImported: boolean;
    };
    expect(impJson.alreadyImported).toBe(false);
    expect(impJson.session.backend).toBe('claude-code');
    expect(impJson.session.claudeSessionId).toBe(claudeUuid);
    expect(impJson.workspace.path).toBe(path.resolve(fakeWorkspace));

    const msgsRes = await fetch(`${base}/api/sessions/${impJson.session.id}/messages`);
    const msgsJson = (await msgsRes.json()) as { messages: Array<{ role: string; content: string }> };
    expect(msgsJson.messages).toHaveLength(2);
    expect(msgsJson.messages[1].content).toContain('camera_rig.gd');

    // Re-importing the same ID reuses the existing session cleanly
    const impAgainRes = await fetch(`${base}/api/providers/history/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'claude-code',
        externalId: claudeUuid,
      }),
    });
    expect(impAgainRes.status).toBe(200);
    const impAgainJson = (await impAgainRes.json()) as {
      session: { id: string };
      alreadyImported: boolean;
    };
    expect(impAgainJson.alreadyImported).toBe(true);
    expect(impAgainJson.session.id).toBe(impJson.session.id);
  });

  it('handles interactive Claude Code control_request (can_use_tool) permission prompts and sends control_response', async () => {
    const tmp = await makeTempDir('local-code-claude-perm-');
    const mockClaude = path.join(tmp, 'mock-claude-perm.cjs');
    await fs.writeFile(
      mockClaude,
      `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let stage = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (stage === 0 && msg.type === 'user') {
    stage = 1;
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'req_websearch_1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'WebSearch',
        input: { query: 'Blender MCP setup 2026' },
        decision_reason: 'Claude wants to search the web',
        permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'WebSearch' }] }]
      }
    }) + '\\n');
    return;
  }

  if (stage === 1 && msg.type === 'control_response') {
    const inner = msg.response && msg.response.response;
    if (
      msg.response.request_id === 'req_websearch_1' &&
      inner &&
      inner.behavior === 'allow' &&
      inner.updatedInput &&
      inner.updatedInput.query === 'Blender MCP setup 2026' &&
      Array.isArray(inner.updatedPermissions) &&
      inner.updatedPermissions.length === 1
    ) {
      process.stdout.write(JSON.stringify({
        type: 'assistant',
        session_id: 'claude-perm-sess-1',
        message: { content: [{ type: 'text', text: 'WebSearch approved and completed!' }] }
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'WebSearch approved and completed!'
      }) + '\\n');
    } else {
      process.stderr.write('Unexpected control_response: ' + line + '\\n');
      process.exit(2);
    }
  }
});

rl.on('close', () => {
  process.exit(0);
});
`,
      'utf8'
    );

    const events: Array<{ type: string }> = [];
    const persisted: Array<{ role: string; content: string }> = [];
    let sawApprovalReq: { description: string; riskLevel: string; canAlwaysAllow?: boolean } | null = null;

    const res = await runClaudeCodeTurn({
      prompt: 'Search for Blender MCP setup',
      workspacePath: tmp,
      sessionId: 'sess_perm',
      turnId: 'turn_perm',
      approvalMode: 'auto-edit',
      binaryOverride: process.execPath,
      argsOverride: [mockClaude],
      skipAuthCheck: true,
      onEvent: (evt) => events.push({ type: evt.type }),
      onMessagePersist: (m) => persisted.push({ role: m.role, content: m.content }),
      requestApproval: async (req) => {
        sawApprovalReq = {
          description: req.description,
          riskLevel: req.riskLevel,
          canAlwaysAllow: req.canAlwaysAllow,
        };
        return { approved: true, rememberPermission: true };
      },
    });

    expect(res.status).toBe('completed');
    expect(sawApprovalReq).not.toBeNull();
    expect(sawApprovalReq!.riskLevel).toBe('network');
    expect(sawApprovalReq!.canAlwaysAllow).toBe(true);
    expect(events.some((e) => e.type === 'tool_approval_required')).toBe(true);
    expect(events.some((e) => e.type === 'tool_approval_resolved')).toBe(true);
    expect(persisted.some((m) => m.content.includes('WebSearch approved and completed!'))).toBe(true);
  });

  it('runs 1-click Blender MCP setup (copies addon into Blender folder and configures Claude & Antigravity)', async () => {
    const tmp = await makeTempDir('local-code-blender-setup-');
    const fakeHome = path.join(tmp, 'home');
    const fakeAppData = path.join(tmp, 'AppData', 'Roaming');
    const blenderVerDir = path.join(fakeAppData, 'Blender Foundation', 'Blender', '4.4');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(blenderVerDir, { recursive: true });

    // Pre-populate ~/.claude.json with an existing setting to make sure we preserve it
    await fs.writeFile(
      path.join(fakeHome, '.claude.json'),
      JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'node', args: ['x.js'] } } }),
      'utf8'
    );

    const prevLocalHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = path.join(tmp, 'local_code_data');
    try {
      const result = await setupBlenderMcp({
        homeDir: fakeHome,
        appDataDir: fakeAppData,
        platform: 'win32',
        skipInstallUv: true,
        uvxPathOverride: 'C:\\Users\\Test\\.local\\bin\\uvx.exe',
        addonSourceOverride: 'bl_info = {"name": "Blender MCP"}\n',
      });

      expect(result.ok).toBe(true);
      expect(result.uvxPath).toBe('C:\\Users\\Test\\.local\\bin\\uvx.exe');
      expect(result.addonPaths[0]).toBe(path.join(blenderVerDir, 'scripts', 'addons', 'blender_mcp.py'));
      const addonContent = await fs.readFile(result.addonPaths[0], 'utf8');
      expect(addonContent).toContain('Blender MCP');

      const claudeCfg = JSON.parse(await fs.readFile(path.join(fakeHome, '.claude.json'), 'utf8')) as {
        theme: string;
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(claudeCfg.theme).toBe('dark');
      expect(claudeCfg.mcpServers.other.command).toBe('node');
      expect(claudeCfg.mcpServers.blender).toEqual({
        command: 'C:\\Users\\Test\\.local\\bin\\uvx.exe',
        args: ['blender-mcp'],
      });

      const agyCfg = JSON.parse(
        await fs.readFile(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')
      ) as { mcpServers: Record<string, { command: string; args: string[] }> };
      expect(agyCfg.mcpServers.blender.args).toEqual(['blender-mcp']);
    } finally {
      if (prevLocalHome === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = prevLocalHome;
    }
  });
});

describe('Browser testing (Playwright MCP one-click setup route)', () => {
  it('saves the playwright server, connects it, and keeps its id on a re-run', async () => {
    const tmp = await makeTempDir('local-code-playwright-route-');
    const home = path.join(tmp, 'home');
    const prevLocalHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = path.join(tmp, 'local_code_data');
    playwrightSetupTestHooks.options = {
      homeDir: home,
      hooks: {
        ensureNode: async () => ({ node: process.execPath, npmCli: null, source: 'system' }),
        // The "installed package" is the mock MCP server, so the route can really connect
        installPackage: async (prefix) => {
          const dir = path.join(prefix, 'node_modules', '@playwright', 'mcp');
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'cli.js'), MOCK_MCP_SERVER_SCRIPT, 'utf8');
          await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.0.88' }), 'utf8');
        },
        findBrowser: async () => ({ kind: 'msedge', label: 'Microsoft Edge', executablePath: 'C:\\Edge\\msedge.exe' }),
      },
    };
    try {
      daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
      type SetupJson = {
        ok: boolean;
        server?: { connected: boolean; config: { id: string; name: string; args: string[] }; tools: unknown[] };
        servers: Array<{ config: { name: string } }>;
        steps: Array<{ id: string; status: string }>;
      };
      const run = async () =>
        (await (await fetch(`${daemon!.url}/api/mcp/setup/playwright`, { method: 'POST', body: '{}' })).json()) as SetupJson;
      const first = await run();
      expect(first.ok).toBe(true);
      expect(first.server?.connected).toBe(true);
      expect(first.server?.config.name).toBe('playwright');
      expect(first.server?.config.args.slice(1)).toEqual(['--browser', 'msedge', '--executable-path', 'C:\\Edge\\msedge.exe']);
      expect(first.steps.find((s) => s.id === 'connect')?.status).toBe('ok');

      const claude = JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8'));
      expect(claude.mcpServers.playwright.command).toBe(process.execPath);

      const second = await run();
      expect(second.server?.config.id).toBe(first.server?.config.id);
      expect(second.servers.filter((s) => s.config.name === 'playwright')).toHaveLength(1);
    } finally {
      playwrightSetupTestHooks.options = undefined;
      if (prevLocalHome === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = prevLocalHome;
    }
  });
});
