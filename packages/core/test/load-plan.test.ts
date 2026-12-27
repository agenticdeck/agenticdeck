import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { freeMemory, getDefaultModelDirs, loadBytes, planLoad, readAvailableRam, readGgufMetadata } from '@local-code/core';
import { writeFakeGguf } from './fake-gguf.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const DECK_RAM = 14798 * MIB;
const deck = { vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 8192 } as const;
const onDeck = (availableMiB: number) => freeMemory(deck, 'vulkan', availableMiB * MIB, DECK_RAM);

// Qwen3.5 Q4_K_M files: 8 full-attention layers x 4 heads x (256 + 256) x 2 bytes
const qwen4b = { sizeBytes: 2740937888, contextBytesPerToken: 32768 };
const qwen9b = { sizeBytes: 5680522464, contextBytesPerToken: 32768 };
const DEFAULT_70 = 183296;

describe('loading on a GPU that shares the RAM (Steam Deck)', () => {
  it('never starts a model with the 183K default that ran the Deck out of memory', () => {
    for (const available of [2000, 3720, 5661, 8000, 12000]) {
      const free = onDeck(available);
      for (const model of [qwen4b, qwen9b]) {
        const plan = planLoad(model, DEFAULT_70, false, free);
        expect(plan.contextLength).toBeLessThanOrEqual(32768);
        if (!plan.short) expect(loadBytes(model, plan.contextLength)).toBeLessThanOrEqual(free.bytes);
      }
    }
  });

  it('still allows the 4B model with 3.7 GB available, where it was measured to work', () => {
    const plan = planLoad(qwen4b, DEFAULT_70, false, onDeck(3720));
    expect(plan.short).toBeUndefined();
    expect(plan.contextLength).toBeGreaterThanOrEqual(8192);
  });

  it('reports the 9B model as too big then, and allows it once memory is free', () => {
    const { short } = planLoad(qwen9b, DEFAULT_70, false, onDeck(3720));
    expect(short!.neededBytes).toBeGreaterThan(short!.freeBytes);
    expect(planLoad(qwen9b, DEFAULT_70, false, onDeck(9000)).short).toBeUndefined();
  });

  it('lowers a context the user chose only as far as needed', () => {
    expect(planLoad(qwen4b, 65536, true, onDeck(10000)).contextLength).toBe(65536);
    const lowered = planLoad(qwen4b, 65536, true, onDeck(4500)).contextLength;
    expect(lowered).toBeLessThan(65536);
    expect(lowered).toBeGreaterThanOrEqual(8192);
    expect(planLoad(qwen4b, 4096, true, onDeck(3720)).contextLength).toBe(4096);
  });

  it('uses at most 16K when the file does not tell what a token costs', () => {
    expect(planLoad({ sizeBytes: GIB }, DEFAULT_70, false, onDeck(9000)).contextLength).toBe(16384);
  });
});

describe('loading elsewhere', () => {
  const card = { vendor: 'nvidia', vramMiB: 24576 } as const;

  it('keeps the 70% default when it fits, and lowers it when it does not', () => {
    expect(planLoad(qwen4b, DEFAULT_70, false, freeMemory(card, 'cuda', 20 * GIB, 32 * GIB)).contextLength).toBe(DEFAULT_70);
    const small = freeMemory({ vendor: 'nvidia', vramMiB: 4096 }, 'cuda', 4 * GIB, 16 * GIB);
    expect(planLoad(qwen9b, DEFAULT_70, false, small).contextLength).toBeLessThan(DEFAULT_70);
  });

  it('never refuses, and leaves a chosen context alone', () => {
    const tight = freeMemory({ vendor: 'none' }, 'cpu', 2 * GIB, 8 * GIB);
    expect(planLoad(qwen9b, 65536, true, tight)).toEqual({ contextLength: 65536 });
    expect(planLoad(qwen9b, DEFAULT_70, false, tight)).toEqual({ contextLength: 8192 });
    expect(planLoad(qwen4b, DEFAULT_70, false, undefined)).toEqual({ contextLength: DEFAULT_70 });
  });

  it('does not count a CUDA or CPU load as shared memory', () => {
    expect(freeMemory(deck, 'cuda', GIB, DECK_RAM).shared).toBe(false);
    expect(freeMemory(deck, 'cpu', GIB, DECK_RAM).shared).toBe(false);
  });
});

describe('inputs', () => {
  it('reads what a token costs from the GGUF header', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-'));
    const cost = async (kv: Record<string, string | number>) => {
      await writeFakeGguf(path.join(dir, 'm.gguf'), kv);
      return (await readGgufMetadata(path.join(dir, 'm.gguf'))).contextBytesPerToken;
    };
    const hybrid = {
      'general.architecture': 'qwen35',
      'qwen35.block_count': 32,
      'qwen35.embedding_length': 2560,
      'qwen35.attention.head_count': 16,
      'qwen35.attention.head_count_kv': 4,
      'qwen35.attention.key_length': 256,
      'qwen35.attention.value_length': 256,
      'qwen35.full_attention_interval': 4,
    };
    expect(await cost(hybrid)).toBe(32768);
    expect(
      await cost({ 'general.architecture': 'llama', 'llama.block_count': 32, 'llama.embedding_length': 4096, 'llama.attention.head_count': 32, 'llama.attention.head_count_kv': 8 })
    ).toBe(32 * 8 * 256 * 2);
    expect(await cost({ 'general.architecture': 'llama', 'llama.block_count': 32 })).toBeUndefined();
  });

  it.runIf(process.platform === 'linux')('reads available RAM, not just unused RAM', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-')), 'meminfo');
    await fs.writeFile(file, 'MemTotal:  100 kB\nMemFree:  10 kB\nMemAvailable:   40 kB\n');
    expect(await readAvailableRam(file)).toBe(40 * 1024);
    expect(await readAvailableRam(`${file}.missing`)).toBeUndefined();
  });

  it('expands ~ in added model folders', async () => {
    expect(await getDefaultModelDirs(['~/my-models'])).toContain(path.join(os.homedir(), 'my-models'));
  });
});
