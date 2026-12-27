import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  loadProjectInstructions,
  normalizePromptSettings,
  resolveSystemPrompt,
  STATIC_SYSTEM_PROMPT,
} from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-prompts-'));
  tmpDirs.push(d);
  return d;
}

describe('System prompt presets & project instructions', () => {
  it('resolves per-chat custom prompt → chat preset → global preset → built-in', () => {
    const settings = normalizePromptSettings({
      ...DEFAULT_SETTINGS,
      systemPromptPresets: [{ id: 'blender', name: 'Blender', prompt: 'You are a Blender expert.' }],
      activeSystemPromptPresetId: 'blender',
    });
    // Built-in preset is always present
    expect(settings.systemPromptPresets.map((p) => p.id)).toEqual(['local_code', 'blender']);

    expect(resolveSystemPrompt(settings, {})).toBe('You are a Blender expert.');
    expect(resolveSystemPrompt(settings, { systemPromptPresetId: 'local_code' })).toBe(STATIC_SYSTEM_PROMPT);
    expect(
      resolveSystemPrompt(settings, { systemPromptPresetId: 'local_code', systemPromptOverride: 'Custom!' })
    ).toBe('Custom!');
    // Unknown active preset falls back to the built-in prompt
    expect(resolveSystemPrompt({ ...DEFAULT_SETTINGS, activeSystemPromptPresetId: 'gone' }, {})).toBe(
      STATIC_SYSTEM_PROMPT
    );
  });

  it('combines all instruction files and skips identical copies', async () => {
    const dir = await tempDir();
    expect(await loadProjectInstructions(dir)).toBeNull();
    await fs.writeFile(path.join(dir, 'AGENTS.md'), 'Use pnpm.\n');
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'Use pnpm.\n');
    await fs.mkdir(path.join(dir, '.claude'));
    await fs.writeFile(path.join(dir, '.claude', 'CLAUDE.md'), 'Never push to main.');
    const combined = await loadProjectInstructions(dir);
    expect(combined).toBe('## AGENTS.md\nUse pnpm.\n\n## .claude/CLAUDE.md\nNever push to main.');
  });

  it('sends the chosen prompt and project instructions to the local model, per chat', async () => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    mockLlm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            data: [{ id: 'test-model', type: 'llm', state: 'loaded', loaded_context_length: 32768, max_context_length: 32768 }],
          })
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          requests.push(JSON.parse(raw));
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
    const llmPort = (mockLlm.address() as { port: number }).port;

    const repo = await tempDir();
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };

    // Settings expose the built-in preset; add a second one and make it the global default
    const initial = (await (await fetch(`${base}/api/settings`)).json()) as {
      systemPromptPresets: Array<{ id: string; prompt: string }>;
    };
    expect(initial.systemPromptPresets[0]).toMatchObject({ id: 'local_code', prompt: STATIC_SYSTEM_PROMPT });
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({
        localProvider: 'lmstudio',
        lmStudioUrl: `http://127.0.0.1:${llmPort}`,
        systemPromptPresets: [
          ...initial.systemPromptPresets,
          { id: 'terse', name: 'Terse', prompt: 'Answer in one sentence.' },
        ],
        activeSystemPromptPresetId: 'terse',
      }),
    });

    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: repo }) })
    ).json()) as { workspace: { id: string } };

    // Write AGENTS.md through the API, reject paths outside the allowed list
    const put = await fetch(`${base}/api/workspaces/${workspace.id}/instructions`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ file: 'AGENTS.md', content: 'Always use tabs.' }),
    });
    expect(put.status).toBe(200);
    expect(await fs.readFile(path.join(repo, 'AGENTS.md'), 'utf8')).toBe('Always use tabs.');
    const bad = await fetch(`${base}/api/workspaces/${workspace.id}/instructions`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ file: '../evil.md', content: 'x' }),
    });
    expect(bad.status).toBe(400);

    const newChat = async () =>
      (
        (await (
          await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id }) })
        ).json()) as { session: { id: string } }
      ).session.id;

    const runTurn = async (sessionId: string) => {
      const before = requests.length;
      const res = await fetch(`${base}/api/sessions/${sessionId}/turns`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ prompt: 'hello' }),
      });
      expect(res.status).toBe(202);
      for (let i = 0; i < 100 && requests.length === before; i++) await new Promise((r) => setTimeout(r, 20));
      expect(requests.length).toBeGreaterThan(before);
      return requests[requests.length - 1].messages;
    };

    // Chat A: global default preset + project instructions
    const chatA = await newChat();
    const msgsA = await runTurn(chatA);
    expect(msgsA[0]).toEqual({ role: 'system', content: 'Answer in one sentence.' });
    expect(JSON.stringify(msgsA)).toContain('Always use tabs.');

    // Chat B in the same folder: custom prompt, no project instructions
    const chatB = await newChat();
    await fetch(`${base}/api/sessions/${chatB}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ systemPromptOverride: 'You are a Blender expert.', includeProjectInstructions: false }),
    });
    await new Promise((r) => setTimeout(r, 100)); // let chat A's turn finish
    const msgsB = await runTurn(chatB);
    expect(msgsB[0]).toEqual({ role: 'system', content: 'You are a Blender expert.' });
    expect(JSON.stringify(msgsB)).not.toContain('Always use tabs.');

    // Clearing the override falls back to the global preset; settings persisted on the session
    const cleared = (await (
      await fetch(`${base}/api/sessions/${chatB}`, {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify({ systemPromptOverride: null, systemPromptPresetId: 'local_code' }),
      })
    ).json()) as { session: { systemPromptOverride: string | null; systemPromptPresetId: string; includeProjectInstructions: boolean } };
    expect(cleared.session).toMatchObject({
      systemPromptOverride: null,
      systemPromptPresetId: 'local_code',
      includeProjectInstructions: false,
    });
  });
});
