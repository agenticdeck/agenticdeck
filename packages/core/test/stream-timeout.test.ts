import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LMStudioClient, StreamTimeoutError } from '../src/index.js';

let server: http.Server | null = null;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

async function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const chunk = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

describe('chat stream watchdog', () => {
  it('fails with a clear error when the server never answers', async () => {
    const url = await serve(() => {}); // accepts the request, never replies
    const client = new LMStudioClient({ baseUrl: url, firstTokenTimeoutMs: 80, idleTimeoutMs: 80 });
    const err = await client.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(err).toBeInstanceOf(StreamTimeoutError);
    expect(err.name).not.toBe('AbortError');
    expect(String(err.message)).toMatch(/sent no reply within/);
  });

  it('fails when a stream goes silent after its first data', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(chunk('Hel'));
    });
    const client = new LMStudioClient({ baseUrl: url, firstTokenTimeoutMs: 2000, idleTimeoutMs: 80 });
    const deltas: string[] = [];
    const err = await client
      .streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], onTextDelta: (d) => deltas.push(d) })
      .catch((e) => e);
    expect(err).toBeInstanceOf(StreamTimeoutError);
    expect(String(err.message)).toMatch(/stopped sending output/);
    expect(deltas.join('')).toBe('Hel');
  });

  it('keeps a user abort an abort, and lets slow but steady streams finish', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let n = 0;
      const t = setInterval(() => {
        if (n++ < 4) res.write(chunk('x'));
        else {
          clearInterval(t);
          res.end('data: [DONE]\n\n');
        }
      }, 40);
    });
    // Each gap (40 ms) is under the idle limit, the total is not
    const client = new LMStudioClient({ baseUrl: url, firstTokenTimeoutMs: 120, idleTimeoutMs: 120 });
    const out = await client.streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    expect(out.content).toBe('xxxx');

    const silent = await serve(() => {});
    const ctrl = new AbortController();
    const p = new LMStudioClient({ baseUrl: silent, firstTokenTimeoutMs: 5000 })
      .streamChat({ model: 'm', messages: [{ role: 'user', content: 'hi' }], signal: ctrl.signal })
      .catch((e) => e);
    ctrl.abort();
    expect((await p).name).toBe('AbortError');
  });
});
