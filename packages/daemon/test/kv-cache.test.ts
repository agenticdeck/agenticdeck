import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

type LoadOpts = { contextLength: number; kvCacheQuant?: 'auto' | 'f16' | 'q8_0'; flashAttention?: 'auto' | 'on' | 'off' };
interface FakeNative {
  activeEngine: () => Promise<unknown>;
  listModels: () => Promise<unknown[]>;
  server: { load: (e: unknown, m: unknown, o: LoadOpts) => Promise<unknown>; getLogs: () => string[] };
  load: (id: string, overrides?: object) => Promise<{ note?: string }>;
}

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;
let home: string;
let native: FakeNative;
let tried: Array<[number, string | undefined]>;

async function fakeEngine(variant: string, flags: string[]) {
  const dir = await fs.mkdtemp(path.join(home, 'engine-'));
  const serverPath = path.join(dir, 'llama-server');
  await fs.writeFile(serverPath, `#!/bin/sh\ncat <<'END'\n${flags.map((f) => `${f}   text`).join('\n')}\nEND\n`, { mode: 0o755 });
  native.activeEngine = async () => ({ variant, tag: 'b1', serverPath, installedAt: 1 });
}

function loads(fail: (o: LoadOpts) => string | null) {
  native.server.load = async (_e, _m, o) => {
    tried.push([o.contextLength, o.kvCacheQuant]);
    const error = fail(o);
    if (error) throw new Error(error);
    return { status: 'loaded', modelId: 'm', contextLength: o.contextLength };
  };
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-kv-home-'));
  process.env.LOCAL_CODE_HOME = home;
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  native = daemon.sessions.native as unknown as FakeNative;
  daemon.sessions.native.readAvailableRam = async () => undefined;
  native.listModels = async () => [
    { id: 'm', name: 'M', path: 'x', sizeBytes: 4 * 1024 ** 3, root: 'x', maxContextLength: 32768 },
  ];
  tried = [];
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

describe.skipIf(process.platform === 'win32')('q8_0 KV-cache quantization when loading', () => {
  it('uses q8_0 by default when the engine supports both flags and leaves no note on success', async () => {
    await fakeEngine('vulkan', ['--cache-type-k', '--cache-type-v']);
    loads(() => null);
    const state = await native.load('m');
    expect(state.note).toBeUndefined();
    expect(tried).toEqual([[22528, 'q8_0']]);
  });

  it('falls back to f16 when engine lacks flags, setting is f16, or flash attention is off', async () => {
    loads(() => null);
    await fakeEngine('vulkan', ['--other']);
    await native.load('m');
    await fakeEngine('vulkan', ['--cache-type-k', '--cache-type-v']);
    await native.load('m', { kvCacheQuant: 'f16' });
    await native.load('m', { flashAttention: 'off' });
    expect(tried.map(([, q]) => q)).toEqual(['f16', 'f16', 'f16']);
  });

  it('retries once with f16 at the same context before halving context', async () => {
    await fakeEngine('vulkan', ['--cache-type-k', '--cache-type-v']);
    loads((o) => (o.kvCacheQuant === 'q8_0' ? 'llama-server exited (code 1). unsupported cache type' : null));
    const state = await native.load('m');
    expect(tried).toEqual([[22528, 'q8_0'], [22528, 'f16']]);
    expect(state.note).toMatch(/q8_0 KV-cache quantization failed.*unsupported cache type.*full-precision \(f16\)/);
    expect(state.note).not.toMatch(/tokens instead/);
  });

  it('normalizes unsupported kvCacheQuant values (like q4_0) back to auto', async () => {
    await fetch(`${daemon!.url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kvCacheQuant: 'q4_0' }),
    });
    const res = await fetch(`${daemon!.url}/api/settings`);
    const body = (await res.json()) as { kvCacheQuant?: string };
    expect(body.kvCacheQuant).toBe('auto');
  });
});
