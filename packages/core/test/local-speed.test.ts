import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LMStudioClient, TurnUsageTracker } from '@local-code/core';
import { LocalCodeDatabase } from '../../daemon/src/db/database';
import { formatTurnUsage } from '../../web/src/utils/turn-usage';

const servers: http.Server[] = [];

afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

/** A fake chat server that streams one reply, then a final chunk carrying `extra`. */
async function streamOnce(extra: Record<string, unknown>) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hi' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], ...extra })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const client = new LMStudioClient({ baseUrl: url, openAICompatibleOnly: true });
  return client.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
}

describe('local model speed', () => {
  it('reads llama-server timings and averages them over a turn by time', async () => {
    const first = await streamOnce({
      timings: {
        prompt_n: 1000,
        prompt_ms: 2000,
        predicted_n: 100,
        predicted_ms: 2000,
        draft_n: 80,
        draft_n_accepted: 60,
      },
    });
    // Speeds only, without `*_ms`
    const second = await streamOnce({
      timings: { prompt_n: 500, prompt_per_second: 500, predicted_n: 300, predicted_per_second: 50 },
    });
    const tracker = new TurnUsageTracker();
    tracker.add({ inputTokens: 1000, outputTokens: 100, timings: first.timings });
    tracker.add({ inputTokens: 500, outputTokens: 300, timings: second.timings });
    const usage = tracker.snapshot()!;
    expect(usage).toMatchObject({ promptTokensPerSecond: 500, outputTokensPerSecond: 50, draftAcceptance: 0.75 });
    expect(formatTurnUsage(usage)).toBe(
      '1.5k in · 400 out · read 500 tok/s · write 50 tok/s · 75% draft accepted'
    );
  });

  it('shows nothing when the server sends no timings', async () => {
    for (const extra of [{}, { timings: null }, { timings: { predicted_n: 0, predicted_ms: 0 } }]) {
      const reply = await streamOnce(extra);
      expect(reply.content).toBe('Hi');
      expect(reply.timings).toBeUndefined();
      const tracker = new TurnUsageTracker();
      tracker.add({ inputTokens: 10, outputTokens: 2, timings: reply.timings });
      expect(tracker.snapshot()).toEqual({ inputTokens: 10, outputTokens: 2 });
      expect(formatTurnUsage(tracker.snapshot()!)).toBe('10 in · 2 out');
    }
  });

  it('stores speeds, adding the columns to an older database', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-speed-'));
    const file = path.join(dir, 'db.sqlite');
    try {
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      const old = new DatabaseSync(file);
      old.exec(`CREATE TABLE turn_usage (
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL,
        estimated INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_id))`);
      old.close();

      const db = new LocalCodeDatabase(file);
      const ws = db.createOrOpenWorkspace(dir);
      const chat = db.createSession({ workspaceId: ws.id, model: 'm' });
      db.saveTurnUsage(chat.id, 't1', { inputTokens: 1, outputTokens: 2, outputTokensPerSecond: 41.5 });
      const [rec] = db.listTurnUsage(chat.id);
      expect(rec.outputTokensPerSecond).toBe(41.5);
      expect(rec).not.toHaveProperty('promptTokensPerSecond');
      expect(rec).not.toHaveProperty('draftAcceptance');
      db.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
