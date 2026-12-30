import { modelFit, type MemoryBudget, type ModelFit } from './model-fit.js';

const GIB = 1024 * 1024 * 1024;
/**
 * Shared-memory devices (such as the Steam Deck with 16 GB unified RAM) cannot page GPU allocations
 * out safely, so stay on the compact starter model below this usable-memory threshold.
 */
const SHARED_COMPACT_CAP_BYTES = 20 * GIB;

export interface StarterModelEntry {
  id: string;
  label: string;
  repo: string;
  filename: string;
  approxBytes: number;
  minVramOrRamBytes: number;
  summary: string;
  /** Whether the model uses a mixture-of-experts architecture (affects fit classification). */
  moe?: boolean;
}

export interface StarterModelRecommendation {
  model: StarterModelEntry;
  fit: ModelFit;
  /** Short plain-English explanation of why this model fits the detected computer. */
  reason: string;
}

/** Input accepted by `recommendStarterModel`; `shared` is optional for compatibility with `MemoryBudget`. */
export type StarterMemoryInput = MemoryBudget & { shared?: boolean };

/**
 * Curated open coding GGUF starter models ordered from smallest to largest.
 * Repos and filenames are Hugging Face GGUFs compatible with `downloadHfGguf`.
 */
export const STARTER_GGUF_CATALOG: readonly StarterModelEntry[] = [
  {
    id: 'qwen3.5-4b-q4_k_m',
    label: 'Qwen3.5 4B (Q4_K_M)',
    repo: 'unsloth/Qwen3.5-4B-GGUF',
    filename: 'Qwen3.5-4B-Q4_K_M.gguf',
    approxBytes: 2_740_000_000,
    minVramOrRamBytes: 6 * GIB,
    summary: 'Compact coding model that runs fast on Steam Deck, 8–16 GB RAM, or CPU-only laptops.',
  },
  {
    id: 'qwen3.5-9b-q4_k_m',
    label: 'Qwen3.5 9B (Q4_K_M)',
    repo: 'unsloth/Qwen3.5-9B-GGUF',
    filename: 'Qwen3.5-9B-Q4_K_M.gguf',
    approxBytes: 5_700_000_000,
    minVramOrRamBytes: 8 * GIB,
    summary: 'Balanced coding model for 8–12 GB GPUs or systems with 24–32 GB RAM.',
  },
  {
    id: 'qwen3-coder-30b-a3b-q4_k_m',
    label: 'Qwen3 Coder 30B-A3B (Q4_K_M)',
    repo: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF',
    filename: 'Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf',
    approxBytes: 18_600_000_000,
    minVramOrRamBytes: 22 * GIB,
    summary: 'Fast MoE coding model sized for GPUs with 24 GB or more VRAM.',
    moe: true,
  },
];

function effectiveFit(entry: StarterModelEntry, memory: StarterMemoryInput): ModelFit {
  const fit = modelFit(entry.approxBytes, Boolean(entry.moe), memory);
  if (fit) return fit;
  return entry.approxBytes / 0.9 <= memory.totalBytes ? 'dense-ram' : 'disk';
}

function fitReason(entry: StarterModelEntry, fit: ModelFit, sharedLimited: boolean): string {
  if (sharedLimited) {
    return 'Picked the compact model to leave safe headroom on shared-memory hardware (prevents OOM).';
  }
  if (fit === 'gpu') {
    return `Fits comfortably in GPU memory (${entry.label}).`;
  }
  if (fit === 'moe-ram') {
    return 'Uses GPU memory with MoE experts in system RAM for good speed.';
  }
  if (fit === 'dense-ram') {
    return 'Runs on system RAM / CPU; chosen as the smoothest fit for your memory.';
  }
  return 'Memory is tight — this is the smallest starter model and may stream from disk slowly.';
}

/**
 * Deterministically picks the best-fitting starter coding GGUF for the detected `MemoryBudget`.
 * On shared-RAM devices under 20 GiB usable (e.g. Steam Deck 16 GB), always caps at the compact
 * starter model to avoid out-of-memory crashes.
 */
export function recommendStarterModel(memory: StarterMemoryInput): StarterModelRecommendation {
  const compact = STARTER_GGUF_CATALOG[0];
  const sharedLimited = Boolean(memory.shared) && memory.totalBytes < SHARED_COMPACT_CAP_BYTES;

  if (sharedLimited) {
    return {
      model: compact,
      fit: effectiveFit(compact, memory),
      reason: fitReason(compact, effectiveFit(compact, memory), true),
    };
  }

  // Prefer the largest model that fits completely in GPU memory.
  for (let i = STARTER_GGUF_CATALOG.length - 1; i >= 0; i--) {
    const entry = STARTER_GGUF_CATALOG[i];
    const fit = effectiveFit(entry, memory);
    if (fit === 'gpu' && (memory.gpuBytes ?? 0) >= entry.minVramOrRamBytes) {
      return { model: entry, fit, reason: fitReason(entry, fit, false) };
    }
  }

  // Otherwise pick the largest model safely within total usable RAM/VRAM (excluding 30B on CPU-only <= 20 GB).
  for (let i = STARTER_GGUF_CATALOG.length - 1; i >= 0; i--) {
    const entry = STARTER_GGUF_CATALOG[i];
    if (i > 0 && memory.totalBytes < Math.max(entry.minVramOrRamBytes, SHARED_COMPACT_CAP_BYTES)) {
      continue;
    }
    const fit = effectiveFit(entry, memory);
    if (fit === 'moe-ram' || fit === 'dense-ram') {
      return { model: entry, fit, reason: fitReason(entry, fit, false) };
    }
  }

  const fallbackFit = effectiveFit(compact, memory);
  return {
    model: compact,
    fit: fallbackFit,
    reason: fitReason(compact, fallbackFit, false),
  };
}
