/**
 * KV-cache quantization helpers for llama-server.
 * `q8_0` cuts KV-cache memory nearly in half with negligible quality loss;
 * `q4_0` is intentionally omitted because it degrades multi-turn tool calling.
 */
export type KvCacheQuant = 'auto' | 'f16' | 'q8_0';

export const KV_CACHE_K_SHORT = '-ctk';
export const KV_CACHE_V_SHORT = '-ctv';
export const KV_CACHE_K_FLAG = '--cache-type-k';
export const KV_CACHE_V_FLAG = '--cache-type-v';

/** Exact ggml q8_0 vs f16 ratio: 34 bytes (2-byte scale + 32 int8s) vs 64 bytes per 32 elements. */
export const Q8_0_KV_RATIO = 17 / 32;

const KV_CACHE_FLAGS = new Set([
  KV_CACHE_K_SHORT,
  KV_CACHE_K_FLAG,
  KV_CACHE_V_SHORT,
  KV_CACHE_V_FLAG,
]);

/** The user's extra arguments already configure KV-cache quantization. */
export function controlsKvCache(extraArgs: string[]): boolean {
  return extraArgs.some((arg) => KV_CACHE_FLAGS.has(arg.split('=')[0]));
}

/** Whether the installed llama-server lists both `--cache-type-k` and `--cache-type-v`. */
export function engineSupportsKvCache(flags: Set<string>): boolean {
  return flags.has(KV_CACHE_K_FLAG) && flags.has(KV_CACHE_V_FLAG);
}

/**
 * Whether this load should pass `-ctk q8_0 -ctv q8_0`, before checking engine `--help`.
 * llama.cpp requires flash attention to be enabled (not `'off'`) for quantized V cache.
 */
export function wantsKvCacheQuant(input: {
  setting: KvCacheQuant;
  flashAttention: 'auto' | 'on' | 'off';
  extraArgs: string[];
}): boolean {
  if (input.setting !== 'auto' && input.setting !== 'q8_0') return false;
  if (input.flashAttention === 'off') return false;
  return !controlsKvCache(input.extraArgs);
}

/** Estimated KV-cache bytes per token for `quant`, given the 16-bit baseline from the GGUF header. */
export function kvBytesPerToken(f16BytesPerToken: number, quant: 'f16' | 'q8_0'): number {
  return quant === 'q8_0' ? f16BytesPerToken * Q8_0_KV_RATIO : f16BytesPerToken;
}
