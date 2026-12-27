import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

type LoadOpts = { contextLength: number; moeCacheFit?: boolean };
interface FakeNative {
  activeEngine: () => Promise<unknown>;
  getGpu: () => Promise<unknown>;
  listModels: () => Promise<unknown[]>;
  server: { load: (e: unknown, m: unknown, o: LoadOpts) => Promise<unknown>; getLogs: () => string[] };
  load: (id: string, overrides?: object) => Promise<{ note?: string }>;
}

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;
let home: string;
let native: FakeNative;
let tried: Array<[number, boolean]>;

/** An engine whose `--help` lists the given flags. */
async function fakeEngine(variant: string, flags: string[]) {
  const dir = await fs.mkdtemp(path.join(home, 'engine-'));
  const serverPath = path.join(dir, 'llama-server');
  await fs.writeFile(serverPath, `#!/bin/sh\ncat <<'END'\n${flags.map((f) => `${f}   text`).join('\n')}\nEND\n`, { mode: 0o755 });
  native.activeEngine = async () => ({ variant, tag: 'b1', serverPath, installedAt: 1 });
}

function loads(fail: (o: LoadOpts) => string | null) {
  native.server.load = async (_e, _m, o) => {
    tried.push([o.contextLength, Boolean(o.moeCacheFit)]);
    const error = fail(o);
    if (error) throw new Error(error);
    return { status: 'loaded', modelId: 'moe', contextLength: o.contextLength };
  };
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-moe-home-'));
  process.env.LOCAL_CODE_HOME = home;
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  native = daemon.sessions.native as unknown as FakeNative;
  daemon.sessions.native.readAvailableRam = async () => undefined; // not this computer's
  native.listModels = async () => [
    { id: 'moe', name: 'Moe', path: 'x', sizeBytes: 20 * 1024 ** 3, root: 'x', maxContextLength: 32768, expertCount: 64 },
    { id: 'dense', name: 'Dense', path: 'x', sizeBytes: 1024 ** 3, root: 'x', maxContextLength: 32768 },
  ];
  tried = [];
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

// The fake engine is a shell script
describe.skipIf(process.platform === 'win32')('automatic MoE offloading when loading', () => {
  it('passes the flag to MoE models on CUDA and leaves no note when it works', async () => {
    await fakeEngine('cuda', ['--moe-cache-fit']);
    loads(() => null);
    expect((await native.load('moe')).note).toBeUndefined();
    await native.load('dense');
    await native.load('moe', { moeOffload: 'off' });
    await native.load('moe', { gpuLayers: 10 });
    expect(tried.map(([, moe]) => moe)).toEqual([true, false, false, false]);
  });

  it('never passes a flag the engine does not list, and follows the setting on Vulkan', async () => {
    loads(() => null);
    await fakeEngine('cuda', ['--cpu-moe']);
    await native.load('moe', { moeOffload: 'on' });
    await fakeEngine('vulkan', ['--moe-cache-fit']);
    await native.load('moe');
    await fetch(`${daemon!.url}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nativeMoeOffload: 'on' }),
    });
    await native.load('moe');
    expect(tried.map(([, moe]) => moe)).toEqual([false, false, true]);
  });

  it('retries once without the flag at the same context and explains it', async () => {
    await fakeEngine('cuda', ['--moe-cache-fit']);
    loads((o) => (o.moeCacheFit ? 'llama-server exited (code 1). no cacheable layers' : null));
    const state = await native.load('moe');
    expect(tried).toEqual([[22528, true], [22528, false]]);
    expect(state.note).toMatch(/automatic MoE offloading failed .*no cacheable layers.*loaded without it/);
    expect(state.note).not.toMatch(/tokens instead/);
  });

  it('then halves the context if memory is still short, with both notes', async () => {
    await fakeEngine('cuda', ['--moe-cache-fit']);
    loads((o) => (o.contextLength > 12000 ? 'cudaMalloc failed: out of memory' : null));
    const state = await native.load('moe');
    expect(tried).toEqual([[22528, true], [22528, false], [11264, false]]);
    expect(state.note).toMatch(/loaded without it\. Not enough memory .*11,264 tokens/);
  });

  it('gives up after the retry when the failure is not about memory', async () => {
    await fakeEngine('cuda', ['--moe-cache-fit']);
    loads(() => 'unknown model architecture');
    await expect(native.load('moe')).rejects.toThrow(/unknown model architecture/);
    expect(tried).toHaveLength(2);
  });
});

describe('native model list', () => {
  it('sends the hint and the memory budget to the UI', async () => {
    native.activeEngine = async () => ({ variant: 'cuda', tag: 'b1', serverPath: 'x', installedAt: 1 });
    native.getGpu = async () => ({ vendor: 'nvidia', name: 'RTX', vramMiB: 8192 });
    const { models } = (await (await fetch(`${daemon!.url}/api/native/models`)).json()) as { models: Array<{ id: string; fit?: string }> };
    expect(models.find((m) => m.id === 'dense')?.fit).toBe('gpu');
    expect(['moe-ram', 'disk']).toContain(models.find((m) => m.id === 'moe')?.fit); // depends on this machine's RAM
    const status = (await (await fetch(`${daemon!.url}/api/native/status`)).json()) as { memory: { gpuBytes: number; totalBytes: number } };
    expect(status.memory.gpuBytes).toBe(8 * 1024 ** 3);
    expect(status.memory.totalBytes).toBeGreaterThan(status.memory.gpuBytes);
  });
});
