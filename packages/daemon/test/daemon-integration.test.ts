import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let mockLlm: http.Server | null = null;
let daemon: RunningDaemon | null = null;
let repoDir: string | null = null;

afterEach(async () => {
  if (daemon) {
    await daemon.close();
    daemon = null;
  }
  if (mockLlm) {
    await new Promise<void>((r) => mockLlm!.close(() => r()));
    mockLlm = null;
  }
  if (repoDir) {
    await fs.rm(repoDir, { recursive: true, force: true });
    repoDir = null;
  }
});

describe('Daemon end-to-end integration', () => {
  it('streams thinking/text, gates write_file approval, creates checkpoint, and restores on undo', async () => {
    // 1. Spin up mock LM Studio server
    let chatTurnCount = 0;
    mockLlm = http.createServer(async (req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'qwen2.5-coder-32b-instruct',
                type: 'llm',
                state: 'loaded',
                arch: 'qwen2',
                quantization: 'Q4_K_M',
                loaded_context_length: 32768,
                max_context_length: 32768,
              },
            ],
          })
        );
        return;
      }

      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        chatTurnCount++;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });

        const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

        if (chatTurnCount === 1) {
          // Stream thinking + tool call to write a file
          send({ choices: [{ delta: { content: '<think>I should create game.js</think>' } }] });
          send({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_write_1',
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({
                          path: 'game.js',
                          content: 'console.log("ready");\n',
                        }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Second step: final assistant message
        send({ choices: [{ delta: { content: 'Created `game.js` successfully!' }, finish_reason: 'stop' }] });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
    const llmPort = (mockLlm.address() as { port: number }).port;

    // 2. Create temp git repo
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-e2e-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'dev@local_code.local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Local Dev'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Game\n');
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    // 3. Start daemon with in-memory SQLite
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });

    // Point daemon at mock LM Studio
    await fetch(`${daemon.url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: `http://127.0.0.1:${llmPort}` }),
    });

    // Discover LM Studio models
    const modelsRes = await fetch(`${daemon.url}/api/models`).then((r) => r.json());
    expect(modelsRes.connected).toBe(true);
    expect(modelsRes.models[0].contextLength).toBe(32768);

    // Create workspace & session
    const { workspace } = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repoDir }),
    }).then((r) => r.json());

    const { session } = await fetch(`${daemon.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: workspace.id, approvalMode: 'ask' }),
    }).then((r) => r.json());

    // Connect WebSocket client
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'subscribe', sessionId: session.id }));

    const events: AgentEvent[] = [];
    const donePromise = new Promise<void>((resolve, reject) => {
      ws.on('message', async (raw) => {
        const evt = JSON.parse(raw.toString('utf8')) as AgentEvent;
        events.push(evt);
        if (evt.type === 'tool_approval_required') {
          await fetch(`${daemon!.url}/api/sessions/${session.id}/approvals/${evt.request.approvalId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approved: true }),
          });
        } else if (evt.type === 'turn_complete') {
          resolve();
        } else if (evt.type === 'turn_error') {
          reject(new Error(evt.error));
        }
      });
    });

    // Trigger turn
    const turnRes = await fetch(`${daemon.url}/api/sessions/${session.id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Create a simple game.js file' }),
    });
    expect(turnRes.status).toBe(202);

    await donePromise;
    ws.close();

    // Verify file created, thinking streamed, checkpoint recorded
    expect(await fs.readFile(path.join(repoDir, 'game.js'), 'utf8')).toBe('console.log("ready");\n');
    expect(events.some((e) => e.type === 'thinking_delta')).toBe(true);
    const cpEvent = events.find((e) => e.type === 'checkpoint_created');
    expect(cpEvent).toBeDefined();
    if (!cpEvent || cpEvent.type !== 'checkpoint_created') throw new Error('missing checkpoint');

    // Undo via checkpoint restore endpoint
    const restoreRes = await fetch(
      `${daemon.url}/api/sessions/${session.id}/checkpoints/${cpEvent.checkpoint.id}/restore`,
      { method: 'POST' }
    ).then((r) => r.json());
    expect(restoreRes.restored).toBe(true);
    await expect(fs.access(path.join(repoDir, 'game.js'))).rejects.toThrow();
  });

  it('cleanly rejects startDaemon with EADDRINUSE instead of crashing when port is already in use', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    await expect(
      startDaemon({ port: daemon.port, dbPath: ':memory:' })
    ).rejects.toThrow(/EADDRINUSE/);
  });
});
