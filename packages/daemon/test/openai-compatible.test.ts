import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, LMStudioClient } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

const json = { 'Content-Type': 'application/json' };
let daemon: RunningDaemon | null = null;
let mock: http.Server | null = null;
const tmpDirs: string[] = [];
const prevHome = process.env.LOCAL_CODE_HOME;

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  await new Promise<void>((r) => (mock ? mock.close(() => r()) : r()));
  mock = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function tmpDir(prefix: string) {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

/** OpenRouter-like server under `/api/v1` that records every request. */
async function startMockOpenAI() {
  const calls: Array<{ url: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      calls.push({ url: req.url ?? '', auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
      if (req.url === '/api/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            data: [
              { id: 'vendor/big-model', name: 'Vendor: Big Model', context_length: 131072 },
              { id: 'plain-model' },
            ],
          })
        );
        return;
      }
      if (req.url === '/api/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Remote answer.' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => mock!.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(mock.address() as { port: number }).port}/api/v1`, calls };
}

describe('Credential store: OpenAI-compatible API key', () => {
  it('stores the key encrypted next to the GitHub token and clears it on its own', async () => {
    const dir = await tmpDir('lc-cred-');
    const store = new CredentialStore(dir);
    await store.setGitHubToken('gho_example');
    await store.setOpenAICompatibleKey('sk-or-secret-123');

    const onDisk = await fs.readFile(path.join(dir, 'credentials.enc.json'), 'utf8');
    expect(onDisk).not.toContain('sk-or-secret-123');
    expect(await new CredentialStore(dir).getOpenAICompatibleKey()).toBe('sk-or-secret-123');

    await store.clearOpenAICompatibleKey();
    expect(await store.getOpenAICompatibleKey()).toBeNull();
    expect(await store.getGitHubToken()).toBe('gho_example');
  });
});

describe('LMStudioClient in OpenAI-compatible mode', () => {
  it('skips the LM Studio probe and reads advertised context lengths', async () => {
    const server = await startMockOpenAI();
    const client = new LMStudioClient({ baseUrl: server.url, apiKey: 'k', defaultContextLength: 4096, openAICompatibleOnly: true });
    const result = await client.listModels();
    expect(result.connected).toBe(true);
    expect(result.models).toEqual([
      expect.objectContaining({ id: 'vendor/big-model', name: 'Vendor: Big Model', contextLength: 131072, maxContextLength: 131072 }),
      expect.objectContaining({ id: 'plain-model', name: 'plain-model', contextLength: 4096 }),
    ]);
    expect(server.calls.map((c) => c.url)).toEqual(['/api/v1/models']);
    expect(server.calls[0].auth).toBe('Bearer k');
  });
});

describe('OpenAI-compatible runner (daemon)', () => {
  it('saves the key encrypted, never returns it, and sends it to the endpoint', async () => {
    const home = await tmpDir('lc-openai-home-');
    process.env.LOCAL_CODE_HOME = home;
    const work = await tmpDir('lc-openai-work-');
    const server = await startMockOpenAI();
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;

    const defaults = (await (await fetch(`${base}/api/settings`)).json()) as { openaiBaseUrl: string; localProvider: string };
    expect(defaults.openaiBaseUrl).toBe('http://localhost:11434/v1');
    expect(defaults.localProvider).toBe('native');

    const keyUrl = `${base}/api/providers/openai/key`;
    expect(await (await fetch(keyUrl)).json()).toEqual({ hasKey: false });
    expect((await fetch(keyUrl, { method: 'PUT', headers: json, body: JSON.stringify({}) })).status).toBe(400);
    const put = await fetch(keyUrl, { method: 'PUT', headers: json, body: JSON.stringify({ apiKey: '  sk-test-456 ' }) });
    expect(await put.json()).toEqual({ hasKey: true });
    expect(await (await fetch(keyUrl)).json()).toEqual({ hasKey: true });

    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ localProvider: 'openai', openaiBaseUrl: server.url }),
    });
    const settingsText = await (await fetch(`${base}/api/settings`)).text();
    expect(settingsText).not.toContain('sk-test-456');
    expect(await fs.readFile(path.join(home, 'credentials.enc.json'), 'utf8')).not.toContain('sk-test-456');

    const models = (await (await fetch(`${base}/api/models`)).json()) as { connected: boolean; models: Array<{ id: string }> };
    expect(models.connected).toBe(true);
    expect(models.models.map((m) => m.id)).toEqual(['vendor/big-model', 'plain-model']);

    // A real request (the /btw side question) goes to the endpoint with the stored key
    const { workspace } = (await (
      await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })
    ).json()) as { workspace: { id: string } };
    const { session } = (await (
      await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ workspaceId: workspace.id, backend: 'lmstudio', modelId: 'vendor/big-model' }),
      })
    ).json()) as { session: { id: string } };
    const btw = await fetch(`${base}/api/sessions/${session.id}/btw`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ question: 'quick one?' }),
    });
    expect(btw.status).toBe(200);
    expect(((await btw.json()) as { answer: string }).answer).toBe('Remote answer.');
    const chat = server.calls.find((c) => c.url === '/api/v1/chat/completions');
    expect(chat?.auth).toBe('Bearer sk-test-456');
    expect(chat?.body.model).toBe('vendor/big-model');
    expect(server.calls.some((c) => c.url.includes('/api/v0/'))).toBe(false);

    // Removing the key stops sending it
    expect(await (await fetch(keyUrl, { method: 'DELETE' })).json()).toEqual({ hasKey: false });
    server.calls.length = 0;
    await fetch(`${base}/api/models`);
    expect(server.calls[0].auth).toBeUndefined();
  });
});
