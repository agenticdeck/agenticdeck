import type { NativeEngineVariant } from './engine-installer.js';
import type { GpuInfo } from './gpu.js';
import { kvBytesPerToken } from './kv-cache.js';

const MIB = 1024 * 1024;

/** Memory available to a model, with RAM shared by an integrated GPU counted once. */
export interface MemoryBudget {
  /** What the GPU can use; 0 on a CPU engine, undefined when the GPU's memory is unknown */
  gpuBytes?: number;
  /** GPU memory plus system RAM, minus a reserve for the system */
  totalBytes: number;
}

/**
 * - `gpu`: fits in GPU memory
 * - `moe-ram`: MoE with experts in RAM, usually still usable
 * - `dense-ram`: dense with layers on the CPU, slow
 * - `disk`: larger than all memory, read from the SSD while it runs
 */
export type ModelFit = 'gpu' | 'moe-ram' | 'dense-ram' | 'disk';

export function memoryBudget(gpu: GpuInfo, ramBytes: number, variant: NativeEngineVariant): MemoryBudget {
  const dedicated = (gpu.vramMiB ?? 0) * MIB;
  const reserve = Math.max(2 * 1024 * MIB, ramBytes * 0.1);
  // The operating system's RAM total already leaves out what the firmware reserved for an integrated GPU,
  // so that part is added; `sharedMiB` is inside the RAM total, so it isn't.
  const totalBytes = Math.max(0, ramBytes - reserve) + (variant === 'cpu' ? 0 : dedicated);
  if (variant === 'cpu') return { gpuBytes: 0, totalBytes };
  const gpuBytes = dedicated + (gpu.integrated ? (gpu.sharedMiB ?? 0) * MIB : 0);
  return { gpuBytes: gpuBytes > 0 ? Math.min(gpuBytes, totalBytes) : undefined, totalBytes };
}

/** Estimated KV-cache memory in bytes for a given context length and quantization (`q8_0` ≈ half of `f16`). */
export function estimateKvCacheBytes(
  contextLength: number,
  f16BytesPerToken: number,
  quant: 'f16' | 'q8_0' = 'f16'
): number {
  return contextLength * kvBytesPerToken(f16BytesPerToken, quant);
}

/** Where a model of this size would run; undefined when the GPU's memory is unknown and the RAM is enough. */
export function modelFit(
  sizeBytes: number,
  moe: boolean,
  budget: MemoryBudget,
  kv?: { contextLength: number; contextBytesPerToken?: number; kvCacheQuant?: 'f16' | 'q8_0' }
): ModelFit | undefined {
  const needed =
    kv?.contextBytesPerToken && kv.contextLength > 0
      ? sizeBytes +
        estimateKvCacheBytes(kv.contextLength, kv.contextBytesPerToken, kv.kvCacheQuant ?? 'f16') +
        1024 * MIB
      : sizeBytes / 0.9; // context and compute buffers
  if (budget.gpuBytes !== undefined && needed <= budget.gpuBytes) return 'gpu';
  if (needed > budget.totalBytes) return 'disk';
  if (budget.gpuBytes === undefined) return undefined;
  return moe ? 'moe-ram' : 'dense-ram';
}
