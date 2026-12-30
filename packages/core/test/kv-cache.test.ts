import { describe, expect, it } from 'vitest';
import {
  buildServerArgs,
  controlsKvCache,
  engineSupportsKvCache,
  estimateKvCacheBytes,
  freeMemory,
  kvBytesPerToken,
  loadBytes,
  memoryBudget,
  modelFit,
  parseServerFlags,
  planLoad,
  Q8_0_KV_RATIO,
  wantsKvCacheQuant,
} from '../src/index.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const model = { id: 'm', name: 'M', path: '/m.gguf', sizeBytes: 4 * GIB, root: '/' };
const baseOpts = {
  contextLength: 16384,
  gpuLayers: -1,
  flashAttention: 'auto' as const,
  useMmproj: true,
  extraArgs: [] as string[],
};

describe('KV-cache quantization argv & guards', () => {
  it('passes -ctk q8_0 -ctv q8_0 when kvCacheQuant is auto or q8_0 and safe', () => {
    for (const setting of ['auto', 'q8_0'] as const) {
      const args = buildServerArgs(model, 8080, { ...baseOpts, kvCacheQuant: setting });
      const idx = args.indexOf('-ctk');
      expect(idx).toBeGreaterThan(-1);
      expect(args.slice(idx, idx + 4)).toEqual(['-ctk', 'q8_0', '-ctv', 'q8_0']);
    }
    const onArgs = buildServerArgs(model, 8080, { ...baseOpts, flashAttention: 'on', kvCacheQuant: 'auto' });
    expect(onArgs).toContain('-ctk');
    expect(onArgs).toContain('-ctv');
  });

  it('omits -ctk/-ctv when kvCacheQuant is f16 or omitted', () => {
    expect(buildServerArgs(model, 8080, { ...baseOpts, kvCacheQuant: 'f16' })).not.toContain('-ctk');
    expect(buildServerArgs(model, 8080, { ...baseOpts, kvCacheQuant: 'f16' })).not.toContain('-ctv');
    expect(buildServerArgs(model, 8080, baseOpts)).not.toContain('-ctk');
  });

  it('skips q8_0 when flash attention is off', () => {
    expect(wantsKvCacheQuant({ setting: 'auto', flashAttention: 'off', extraArgs: [] })).toBe(false);
    expect(wantsKvCacheQuant({ setting: 'q8_0', flashAttention: 'off', extraArgs: [] })).toBe(false);
    const args = buildServerArgs(model, 8080, { ...baseOpts, flashAttention: 'off', kvCacheQuant: 'q8_0' });
    expect(args).not.toContain('-ctk');
    expect(args).not.toContain('-ctv');
  });

  it('detects extraArgs overrides for -ctk / --cache-type-k / -ctv / --cache-type-v', () => {
    for (const raw of [
      '-ctk f16',
      '--cache-type-k q4_0',
      '--cache-type-k=f16',
      '-ctv f16',
      '--cache-type-v q8_0',
      '--cache-type-v=f16',
    ]) {
      const extraArgs = raw.split(' ');
      expect(controlsKvCache(extraArgs), raw).toBe(true);
      expect(wantsKvCacheQuant({ setting: 'auto', flashAttention: 'auto', extraArgs }), raw).toBe(false);
      const args = buildServerArgs(model, 8080, { ...baseOpts, kvCacheQuant: 'auto', extraArgs });
      expect(args.filter((a) => a === '-ctk').length).toBe(extraArgs.includes('-ctk') ? 1 : 0);
    }
    expect(controlsKvCache(['--top-k', '40'])).toBe(false);
  });

  it('detects --cache-type-k and --cache-type-v support in llama-server --help', () => {
    const helpWithBoth = [
      '-ctk, --cache-type-k TYPE               KV cache data type for K',
      '-ctv, --cache-type-v TYPE               KV cache data type for V',
    ].join('\n');
    expect(engineSupportsKvCache(parseServerFlags(helpWithBoth))).toBe(true);
    expect(engineSupportsKvCache(parseServerFlags('-ctk, --cache-type-k TYPE\n'))).toBe(false);
    expect(engineSupportsKvCache(parseServerFlags('--unrelated-flag   text\n'))).toBe(false);
  });
});

describe('KV-cache memory estimation', () => {
  const f16PerToken = 32768; // Qwen3.5 4B/9B f16 KV bytes/token

  it('reduces KV-cache bytes by Q8_0_KV_RATIO (~half of f16)', () => {
    expect(kvBytesPerToken(f16PerToken, 'f16')).toBe(f16PerToken);
    expect(kvBytesPerToken(f16PerToken, 'q8_0')).toBeCloseTo(f16PerToken * Q8_0_KV_RATIO, 6);
    expect(kvBytesPerToken(f16PerToken, 'q8_0') / f16PerToken).toBeGreaterThan(0.5);
    expect(kvBytesPerToken(f16PerToken, 'q8_0') / f16PerToken).toBeLessThan(0.55);

    const f16Bytes = estimateKvCacheBytes(32768, f16PerToken, 'f16');
    const q8Bytes = estimateKvCacheBytes(32768, f16PerToken, 'q8_0');
    expect(q8Bytes).toBeLessThan(f16Bytes * 0.55);
    expect(q8Bytes).toBeGreaterThan(f16Bytes * 0.5);
  });

  it('lets modelFit classify a model as fitting on GPU under q8_0 when f16 overflows', () => {
    const budget = memoryBudget({ vendor: 'nvidia', vramMiB: 8192 }, 32 * GIB, 'cuda');
    // 6.5 GiB weights + 1 GiB overhead = 7.5 GiB; leaves ~0.5 GiB free in 8 GiB VRAM
    // At 32K ctx with 32 KiB/tok: f16 = 1 GiB (overflows -> dense-ram), q8_0 = ~0.53 GiB (fits if 6.4 GiB weights)
    const weights = Math.round(6.4 * GIB);
    const kv = { contextLength: 32768, contextBytesPerToken: f16PerToken };
    expect(modelFit(weights, false, budget, { ...kv, kvCacheQuant: 'f16' })).toBe('dense-ram');
    expect(modelFit(weights, false, budget, { ...kv, kvCacheQuant: 'q8_0' })).toBe('gpu');
  });

  it('lets planLoad choose a larger default context on Steam Deck under q8_0', () => {
    const deck = { vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 8192 } as const;
    const free = freeMemory(deck, 'vulkan', 4200 * MIB, 14798 * MIB);
    const qwen4b = { sizeBytes: 2740937888, contextBytesPerToken: f16PerToken };
    const f16Plan = planLoad(qwen4b, 183296, false, free, 'f16');
    const q8Plan = planLoad(qwen4b, 183296, false, free, 'q8_0');
    expect(loadBytes(qwen4b, 32768, 'q8_0')).toBeLessThan(loadBytes(qwen4b, 32768, 'f16'));
    expect(q8Plan.contextLength).toBeGreaterThan(f16Plan.contextLength);
    expect(loadBytes(qwen4b, q8Plan.contextLength, 'q8_0')).toBeLessThanOrEqual(free.bytes);
  });
});
