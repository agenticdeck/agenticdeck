import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { InstalledEngine, NativeEngineVariant } from './engine-installer.js';
import type { NativeModelFile } from './model-library.js';

const execFileAsync = promisify(execFile);

/** llama.cpp picks the MoE cache arguments itself from the free memory (upstream `docs/moe-cache.md`). */
export const MOE_FIT_FLAG = '--moe-cache-fit';

/** `auto`: on for CUDA only, because the fast path of the MoE cache is not merged for Vulkan. */
export type MoeOffloadSetting = 'auto' | 'on' | 'off';

const OFFLOAD_FLAGS = new Set([
  '-ngl', '--gpu-layers', '--n-gpu-layers',
  '-cmoe', '--cpu-moe',
  '-ncmoe', '--n-cpu-moe',
  '-ncffn', '--n-cpu-ffn',
  '-ot', '--override-tensor',
  '-fit', '--fit',
  '--moe-cache-mib', '--moe-cache-cpu-share', MOE_FIT_FLAG,
]);

/** The user's extra arguments already decide what runs on the GPU. */
export function controlsOffloading(extraArgs: string[]): boolean {
  return extraArgs.some(
    (arg, i) => OFFLOAD_FLAGS.has(arg.split('=')[0]) || ((arg === '-dev' || arg === '--device') && extraArgs[i + 1] === 'none')
  );
}

export function isMoeModel(model: Pick<NativeModelFile, 'expertCount'>): boolean {
  return (model.expertCount ?? 0) > 0;
}

/** Whether this load should use the MoE cache, before checking that the engine supports it. */
export function wantsMoeOffload(input: {
  setting: MoeOffloadSetting;
  variant: NativeEngineVariant;
  model: Pick<NativeModelFile, 'expertCount'>;
  gpuLayers: number;
  extraArgs: string[];
}): boolean {
  if (!isMoeModel(input.model) || input.variant === 'cpu') return false;
  if (input.setting === 'off' || (input.setting === 'auto' && input.variant !== 'cuda')) return false;
  return input.gpuLayers < 0 && !controlsOffloading(input.extraArgs);
}

/** Flags listed by `llama-server --help` (each entry starts at the line start: `-cmoe, --cpu-moe   text`). */
export function parseServerFlags(help: string): Set<string> {
  const flags = new Set<string>();
  for (const line of help.split(/\r?\n/)) {
    const names = /^-{1,2}[A-Za-z][\w-]*(?:,\s*-{1,2}[A-Za-z][\w-]*)*/.exec(line);
    if (names) for (const name of names[0].split(/,\s*/)) flags.add(name);
  }
  return flags;
}

const flagCache = new Map<string, Set<string>>();

/** Flags the installed engine accepts, asked once per engine build. Empty when it can't be asked. */
export async function engineFlags(engine: InstalledEngine): Promise<Set<string>> {
  const key = [engine.variant, engine.tag, engine.installedAt, engine.serverPath].join('|');
  const known = flagCache.get(key);
  if (known) return known;
  try {
    const { stdout } = await execFileAsync(engine.serverPath, ['--help'], {
      cwd: path.dirname(engine.serverPath),
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    const flags = parseServerFlags(stdout);
    if (flags.size > 0) flagCache.set(key, flags);
    return flags;
  } catch {
    return new Set();
  }
}
