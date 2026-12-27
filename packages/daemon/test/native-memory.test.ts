import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

const MIB = 1024 ** 2;
let daemon: RunningDaemon;
let prevHome: string | undefined;
let loaded: number[];
let unloads: number;

const post = (body: object) =>
  fetch(`${daemon.url}/api/native/load`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const availableMiB = (n: number) => (daemon.sessions.native.readAvailableRam = async () => n * MIB);

/** A Steam Deck with the two models that ran it out of memory; no engine is ever started. */
beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-memory-home-'));
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  loaded = [];
  unloads = 0;
  const native = daemon.sessions.native;
  const model = (id: string, sizeBytes: number) => ({
    id, name: id, path: 'x', sizeBytes, root: 'x', maxContextLength: 262144, contextBytesPerToken: 32768,
  });
  native.getGpu = async () => ({ vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 8192 });
  native.activeEngine = async () => ({ variant: 'vulkan', tag: 'b1', serverPath: 'x', installedAt: 0 });
  native.listModels = async () => [model('4b', 2740937888), model('9b', 5680522464)];
  native.server.unload = async () => void unloads++;
  native.server.load = async (_engine, m, o) => {
    loaded.push(o.contextLength);
    return { status: 'loaded', modelId: m.id, contextLength: o.contextLength };
  };
});

afterEach(async () => {
  await daemon.close();
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

describe('loading when memory is shared with the GPU', () => {
  it('loads with a context that fits, without a note, and frees the old model first', async () => {
    availableMiB(3720);
    const res = await post({ modelId: '4b' });
    expect(res.status).toBe(200);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toBeGreaterThanOrEqual(8192);
    expect(loaded[0]).toBeLessThanOrEqual(16384);
    expect(((await res.json()) as { server: { note?: string } }).server.note).toBeUndefined();
    expect(unloads).toBe(1);
  });

  it('says so when a chosen context had to be lowered', async () => {
    availableMiB(4500);
    const res = await post({ modelId: '4b', contextLength: 131072 });
    expect(((await res.json()) as { server: { note?: string } }).server.note).toMatch(/Not enough memory for the requested context/);
  });

  it('refuses a model that cannot fit, for the button and for chats, unless confirmed', async () => {
    availableMiB(3720);
    const res = await post({ modelId: '9b' });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/Not enough free memory for 9b: it needs about 7\.0 GB/);
    await expect(daemon.sessions.native.ensureLoaded('9b')).rejects.toThrow(/Not enough free memory/);
    expect(loaded).toEqual([]);

    expect((await post({ modelId: '9b', allowLowMemory: true })).status).toBe(200);
    expect(loaded).toEqual([8192]);
  });

  it('tells Settings and the chat picker the same context and which model is too big', async () => {
    availableMiB(3720);
    const { models } = (await (await fetch(`${daemon.url}/api/native/models`)).json()) as {
      models: Array<{ id: string; defaultContextLength: number; memoryShort?: { neededBytes: number } }>;
    };
    expect(models.map((m) => Boolean(m.memoryShort))).toEqual([false, true]);
    const picker = await daemon.sessions.native.listModelInfos();
    expect(picker.models.map((m) => m.contextLength)).toEqual(models.map((m) => m.defaultContextLength));
    await post({ modelId: '4b' });
    expect(loaded).toEqual([models[0].defaultContextLength]);
  });
});
