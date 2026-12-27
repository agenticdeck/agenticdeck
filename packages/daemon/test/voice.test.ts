import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let mock: http.Server | null = null;
let prevHome: string | undefined;
let prevUrl: string | undefined;

/** What the fake whisper-server received on its last /inference call. */
let received: Record<string, string> & { fileBytes?: number } = {};

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  prevUrl = process.env.LOCAL_CODE_WHISPER_URL;
  process.env.LOCAL_CODE_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-voice-home-'));
  delete process.env.LOCAL_CODE_WHISPER_URL;
  received = {};
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  await new Promise<void>((r) => (mock ? mock.close(() => r()) : r()));
  mock = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  if (prevUrl === undefined) delete process.env.LOCAL_CODE_WHISPER_URL;
  else process.env.LOCAL_CODE_WHISPER_URL = prevUrl;
});

/** Minimal stand-in for whisper.cpp's `whisper-server` `/inference` endpoint. */
async function startMockWhisper(reply: (fields: Record<string, string>) => { status: number; body: unknown }): Promise<string> {
  mock = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      if (req.method !== 'POST' || req.url !== '/inference') {
        res.writeHead(404).end();
        return;
      }
      const form = await new Response(Buffer.concat(chunks), {
        headers: { 'content-type': String(req.headers['content-type']) },
      }).formData();
      const fields: Record<string, string> = {};
      for (const [k, v] of form.entries()) {
        if (typeof v === 'string') fields[k] = v;
        else received.fileBytes = (await v.arrayBuffer()).byteLength;
      }
      Object.assign(received, fields);
      const out = reply(fields);
      res.writeHead(out.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => mock!.listen(0, '127.0.0.1', () => r()));
  const addr = mock.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

/** 16 kHz mono 16-bit PCM WAV of `samples` silent samples. */
function wav(samples = 16000): Uint8Array {
  const data = samples * 2;
  const b = new Uint8Array(44 + data);
  const v = new DataView(b.buffer);
  const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  s(0, 'RIFF');
  v.setUint32(4, 36 + data, true);
  s(8, 'WAVE');
  s(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  s(36, 'data');
  v.setUint32(40, data, true);
  return b;
}

const json = { 'Content-Type': 'application/json' };
const transcribe = (base: string, body: Uint8Array, query = '') =>
  fetch(`${base}/api/voice/transcribe${query}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body });

describe('voice input API', () => {
  it('transcribes a WAV through whisper-server with the language setting', async () => {
    process.env.LOCAL_CODE_WHISPER_URL = await startMockWhisper(() => ({ status: 200, body: { text: '  Olá,   mundo!\n' } }));
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;

    // Default: auto-detect, no translation
    let res = await transcribe(base, wav());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'Olá, mundo!', language: 'auto', model: 'external', durationSec: 1 });
    expect(received).toMatchObject({ language: 'auto', translate: 'false', response_format: 'json', fileBytes: 44 + 32000 });

    // Fixed language + translate from Settings
    const put = (await (
      await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ voiceLanguage: 'pt', voiceTranslate: true }) })
    ).json()) as { voiceLanguage: string; voiceTranslate: boolean };
    expect(put).toMatchObject({ voiceLanguage: 'pt', voiceTranslate: true });
    res = await transcribe(base, wav(8000));
    expect(((await res.json()) as { language: string; durationSec: number })).toMatchObject({ language: 'pt', durationSec: 0.5 });
    expect(received).toMatchObject({ language: 'pt', translate: 'true' });

    // Per-request override
    await transcribe(base, wav(), '?language=en&translate=0');
    expect(received).toMatchObject({ language: 'en', translate: 'false' });

    // Unknown languages fall back to auto-detect
    const bogus = (await (
      await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ voiceLanguage: 'klingon' }) })
    ).json()) as { voiceLanguage: string };
    expect(bogus.voiceLanguage).toBe('auto');

    const status = (await (await fetch(`${base}/api/voice/status`)).json()) as {
      ready: boolean;
      externalUrl?: string;
      languages: Record<string, string>;
      models: Array<{ id: string }>;
    };
    expect(status.ready).toBe(true);
    expect(status.externalUrl).toBe(process.env.LOCAL_CODE_WHISPER_URL);
    expect(status.languages.pt).toBe('Portuguese');
    expect(status.models.some((m) => /\.en[.-]/.test(m.id))).toBe(false);
  });

  it('rejects bad audio and reports server errors', async () => {
    process.env.LOCAL_CODE_WHISPER_URL = await startMockWhisper(() => ({ status: 500, body: { error: 'failed to read audio' } }));
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;

    let res = await transcribe(base, new TextEncoder().encode('definitely not a wav file, just text....'));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/PCM WAV/);

    res = await transcribe(base, wav(0));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/empty/);

    res = await transcribe(base, wav());
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/failed to read audio/);
  });

  it('asks for setup when no engine or model is installed', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const res = await transcribe(daemon.url, wav());
    const supported = ['win32', 'linux'].includes(process.platform);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/not installed|Settings → Voice/);
    const status = (await (await fetch(`${daemon.url}/api/voice/status`)).json()) as { ready: boolean; supported: boolean };
    expect(status.ready).toBe(false);
    expect(status.supported).toBe(supported);

    const bad = await fetch(`${daemon.url}/api/voice/models/download`, { method: 'POST', headers: json, body: JSON.stringify({ id: 'ggml-base.en.bin' }) });
    expect(bad.status).toBe(400);
  });
});
