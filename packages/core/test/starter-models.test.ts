import { describe, expect, it } from 'vitest';
import { memoryBudget } from '../src/native/model-fit.js';
import { recommendStarterModel, STARTER_GGUF_CATALOG } from '../src/native/starter-models.js';

const GIB = 1024 * 1024 * 1024;

describe('starter models recommender', () => {
  it('orders the curated starter catalog from smallest to largest', () => {
    expect(STARTER_GGUF_CATALOG.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < STARTER_GGUF_CATALOG.length; i++) {
      expect(STARTER_GGUF_CATALOG[i].approxBytes).toBeGreaterThan(STARTER_GGUF_CATALOG[i - 1].approxBytes);
    }
    for (const entry of STARTER_GGUF_CATALOG) {
      expect(entry.id).toBeTruthy();
      expect(entry.label).toBeTruthy();
      expect(entry.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
      expect(entry.filename.endsWith('.gguf')).toBe(true);
      expect(entry.summary).toBeTruthy();
    }
  });

  it('caps Steam Deck (16 GB shared RAM) at the compact 4B model to avoid OOM', () => {
    const steamDeckBudget = memoryBudget(
      { vendor: 'amd', name: 'AMD Custom GPU 0405', integrated: true, sharedMiB: 10240 },
      16 * GIB,
      'vulkan'
    );
    const rec = recommendStarterModel({ ...steamDeckBudget, shared: true });
    expect(rec.model.id).toBe('qwen3.5-4b-q4_k_m');
    expect(rec.fit).toBe('gpu');
    expect(rec.reason.toLowerCase()).toContain('shared-memory');
  });

  it('recommends the mid 9B model for an 8 GB NVIDIA GPU', () => {
    const budget = memoryBudget(
      { vendor: 'nvidia', name: 'RTX 4060', vramMiB: 8192 },
      32 * GIB,
      'cuda'
    );
    const rec = recommendStarterModel(budget);
    expect(rec.model.id).toBe('qwen3.5-9b-q4_k_m');
    expect(rec.fit).toBe('gpu');
    expect(rec.reason).toContain('GPU');
  });

  it('recommends the largest coding model for a 24 GB NVIDIA GPU', () => {
    const budget = memoryBudget(
      { vendor: 'nvidia', name: 'RTX 4090', vramMiB: 24576 },
      32 * GIB,
      'cuda'
    );
    const rec = recommendStarterModel(budget);
    expect(rec.model.id).toBe('qwen3-coder-30b-a3b-q4_k_m');
    expect(rec.fit).toBe('gpu');
  });

  it('falls back to the compact 4B model on CPU-only 8 GB laptops', () => {
    const budget = memoryBudget({ vendor: 'none' }, 8 * GIB, 'cpu');
    const rec = recommendStarterModel(budget);
    expect(rec.model.id).toBe('qwen3.5-4b-q4_k_m');
    expect(rec.fit).toBe('dense-ram');
    expect(rec.reason.toLowerCase()).toContain('cpu');
  });

  it('handles very low memory systems gracefully with a disk warning', () => {
    const rec = recommendStarterModel({ gpuBytes: 0, totalBytes: 2 * GIB });
    expect(rec.model.id).toBe('qwen3.5-4b-q4_k_m');
    expect(rec.fit).toBe('disk');
    expect(rec.reason.toLowerCase()).toContain('tight');
  });
});
