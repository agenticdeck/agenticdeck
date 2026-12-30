import fs from 'node:fs/promises';
import os from 'node:os';
import type { NativeEngineVariant } from './engine-installer.js';
import type { GpuInfo } from './gpu.js';
import { kvBytesPerToken } from './kv-cache.js';
import type { NativeModelFile } from './model-library.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Compute buffers and the server itself; about 1 GB was measured on a Steam Deck (Vulkan, 16K context). */
export const LOAD_OVERHEAD_BYTES = GIB;
/** RAM a load leaves free for the system and other programs. */
const FREE_RESERVE_BYTES = 768 * MIB;
/** Loads aren't reduced below this. */
export const MIN_FITTED_CONTEXT = 8192;
/** Default context at most, on a computer with under 32 GB whose GPU shares the RAM. */
const SMALL_SHARED_DEFAULT_CONTEXT = 32768;
/** Default context at most, when the GPU shares the RAM and the model file doesn't say what a token costs. */
const UNKNOWN_COST_DEFAULT_CONTEXT = 16384;

/** Memory free right now for a model load. */
export interface FreeMemory {
  /**
   * The GPU uses system RAM. Such memory can't be paged out or read back from the model file,
   * so a load that doesn't fit takes the whole computer down instead of failing.
   */
  shared: boolean;
  /** What a load may use, with the reserve already taken off */
  bytes: number;
  ramBytes: number;
}

export interface LoadPlan {
  contextLength: number;
  /** Set when even the smallest context doesn't fit in memory shared with the GPU */
  short?: { neededBytes: number; freeBytes: number };
}

/** RAM that programs can still get, or undefined where the system gives no useful number (macOS). */
export async function readAvailableRam(meminfo = '/proc/meminfo'): Promise<number | undefined> {
  if (process.platform === 'win32') return os.freemem();
  if (process.platform !== 'linux') return undefined;
  const kib = /^MemAvailable:\s+(\d+) kB/m.exec(await fs.readFile(meminfo, 'utf8').catch(() => ''))?.[1];
  return kib ? Number(kib) * 1024 : undefined;
}

export function freeMemory(gpu: GpuInfo, variant: NativeEngineVariant, availableRam: number, ramBytes: number): FreeMemory {
  const shared = variant !== 'cpu' && variant !== 'cuda' && Boolean(gpu.integrated);
  const dedicated = variant === 'cpu' ? 0 : (gpu.vramMiB ?? 0) * MIB;
  const free = Math.max(0, availableRam + dedicated - FREE_RESERVE_BYTES);
  const gpuMax = shared && gpu.sharedMiB ? dedicated + gpu.sharedMiB * MIB : Infinity;
  return { shared, bytes: Math.min(free, gpuMax), ramBytes };
}

type PlannedModel = Pick<NativeModelFile, 'sizeBytes' | 'contextBytesPerToken'>;

/** Estimated memory of a loaded model. */
export function loadBytes(model: PlannedModel, contextLength: number, kvQuant: 'f16' | 'q8_0' = 'f16'): number {
  return model.sizeBytes + LOAD_OVERHEAD_BYTES + contextLength * kvBytesPerToken(model.contextBytesPerToken ?? 0, kvQuant);
}

/**
 * Context to really load a model with. A default (`chosen` false) is lowered to what fits everywhere;
 * a context the user chose only where the GPU shares the RAM.
 */
export function planLoad(
  model: PlannedModel,
  wanted: number,
  chosen: boolean,
  free: FreeMemory | undefined,
  kvQuant: 'f16' | 'q8_0' = 'f16'
): LoadPlan {
  if (!free || (chosen && !free.shared)) return { contextLength: wanted };
  const perToken = model.contextBytesPerToken ? kvBytesPerToken(model.contextBytesPerToken, kvQuant) : undefined;
  let ctx = wanted;
  if (!chosen && free.shared) {
    if (free.ramBytes < 32 * GIB) ctx = Math.min(ctx, SMALL_SHARED_DEFAULT_CONTEXT);
    if (!perToken) ctx = Math.min(ctx, UNKNOWN_COST_DEFAULT_CONTEXT);
  }
  const smallest = Math.min(ctx, MIN_FITTED_CONTEXT);
  if (perToken) {
    let room = free.bytes - loadBytes(model, 0, kvQuant);
    // Elsewhere the weights may stay on disk, so the context can use up to half the memory
    if (!free.shared) room = Math.max(room, (free.bytes - LOAD_OVERHEAD_BYTES) / 2);
    const fitting = Math.floor(room / perToken / 1024) * 1024;
    if (ctx > fitting) ctx = Math.max(smallest, fitting);
  }
  const neededBytes = loadBytes(model, smallest, kvQuant);
  if (!free.shared || neededBytes <= free.bytes) return { contextLength: ctx };
  return { contextLength: ctx, short: { neededBytes, freeBytes: free.bytes } };
}
