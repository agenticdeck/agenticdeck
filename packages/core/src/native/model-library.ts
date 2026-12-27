import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getLocalCodeHome } from '../config/paths.js';
import { ggufFileTypeLabel, readGgufMetadata, type GgufMetadata } from './gguf.js';

export interface NativeModelFile {
  /** Stable id used in chats (file name without .gguf, lower-cased, deduplicated) */
  id: string;
  name: string;
  path: string;
  sizeBytes: number;
  /** Folder the model was found under (one of the scanned roots) */
  root: string;
  /** Vision projector next to the model, passed as --mmproj */
  mmprojPath?: string;
  architecture?: string;
  quantization?: string;
  sizeLabel?: string;
  /** Maximum context the model was trained for */
  maxContextLength?: number;
  blockCount?: number;
  /** Above 0 = Mixture of Experts, otherwise dense */
  expertCount?: number;
  /** Memory the context takes per token, when the file tells (`load-plan.ts`) */
  contextBytesPerToken?: number;
  /** The model's own GGUF has Multi-Token Prediction heads (`--spec-type draft-mtp`) */
  mtpHeads?: boolean;
  supportsThinkingToggle?: boolean;
}

/** Share of a model's maximum context used when the user hasn't picked a value. */
export const DEFAULT_CONTEXT_FRACTION = 0.7;

/**
 * Context to load a model with: the user's per-model choice, else 70% of the
 * model's maximum (rounded to 1024), else the global fallback. `planLoad` then fits it to free memory.
 */
export function nativeContextFor(
  model: Pick<NativeModelFile, 'id' | 'maxContextLength'>,
  perModel: Record<string, number> | undefined,
  fallback: number
): number {
  const max = model.maxContextLength;
  const chosen = perModel?.[model.id];
  const value =
    chosen && chosen > 0
      ? chosen
      : max
        ? Math.max(4096, Math.floor((max * DEFAULT_CONTEXT_FRACTION) / 1024) * 1024)
        : fallback;
  return Math.max(512, max ? Math.min(value, max) : value);
}

/** AgenticDeck's own model folder (downloads from Hugging Face land here). */
export function getNativeModelsDir(): string {
  return path.join(getLocalCodeHome(), 'models');
}

/** LM Studio's model folder(s): the default `~/.lmstudio/models` and its configured downloadsFolder. */
export async function getLmStudioModelDirs(): Promise<string[]> {
  const home = os.homedir();
  const dirs = [path.join(home, '.lmstudio', 'models'), path.join(home, '.cache', 'lm-studio', 'models')];
  try {
    const raw = await fs.readFile(path.join(home, '.lmstudio', 'settings.json'), 'utf8');
    const folder = (JSON.parse(raw) as { downloadsFolder?: unknown }).downloadsFolder;
    if (typeof folder === 'string' && folder.trim()) dirs.unshift(folder.trim());
  } catch {
    // LM Studio not installed
  }
  return dirs;
}

export async function getDefaultModelDirs(extraDirs: string[] = []): Promise<string[]> {
  const all = [getNativeModelsDir(), ...(await getLmStudioModelDirs()), ...extraDirs];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of all) {
    const d = raw.replace(/^~(?=$|[\\/])/, os.homedir());
    const key = path.resolve(d).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path.resolve(d));
  }
  return out;
}

const SHARD_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;

function isProjector(fileName: string, meta?: GgufMetadata): boolean {
  return /^mmproj/i.test(fileName) || /[-_.]mmproj[-_.]/i.test(fileName) || meta?.architecture === 'clip';
}

async function walk(dir: string, depth: number, out: string[]): Promise<void> {
  if (depth > 5) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!e.name.startsWith('.')) await walk(full, depth + 1, out);
    } else if (e.isFile() && e.name.toLowerCase().endsWith('.gguf')) {
      out.push(full);
    }
  }
}

/**
 * Built-in MTP heads: the header declares them and the tensors are really there (a split
 * model keeps them in a later shard). Head-only files (`mtp-*.gguf`, assistant models)
 * are separate draft models, not this.
 */
async function hasMtpHeads(file: string, meta: GgufMetadata | null): Promise<boolean> {
  const layers = meta?.nextnLayers ?? 0;
  if (layers <= 0 || (meta?.blockCount !== undefined && layers >= meta.blockCount)) return false;
  if (/^mtp-/i.test(path.basename(file))) return false;
  if (meta?.hasNextnTensors) return true;
  const shard = SHARD_RE.exec(path.basename(file));
  if (!shard) return false;
  for (let i = 2; i <= Number(shard[2]); i++) {
    const part = file.replace(SHARD_RE, `-${String(i).padStart(5, '0')}-of-${shard[2]}.gguf`);
    const stat = await fs.stat(part).catch(() => null);
    if (stat && (await cachedMeta(part, stat.size, stat.mtimeMs))?.hasNextnTensors) return true;
  }
  return false;
}

const metaCache = new Map<string, GgufMetadata | null>();

async function cachedMeta(file: string, size: number, mtime: number): Promise<GgufMetadata | null> {
  const key = `${file}|${size}|${mtime}`;
  if (metaCache.has(key)) return metaCache.get(key)!;
  const meta = await readGgufMetadata(file).catch(() => null);
  metaCache.set(key, meta);
  return meta;
}

/** Finds GGUF chat models under the given folders (projectors are attached to their model, split shards collapsed). */
export async function scanNativeModels(dirs: string[]): Promise<NativeModelFile[]> {
  const models: NativeModelFile[] = [];
  const usedIds = new Set<string>();

  for (const root of dirs) {
    const files: string[] = [];
    await walk(root, 0, files);
    files.sort();
    const projectorsByDir = new Map<string, string>();
    const candidates: Array<{ file: string; size: number; meta: GgufMetadata | null }> = [];

    for (const file of files) {
      const base = path.basename(file);
      const shard = SHARD_RE.exec(base);
      if (shard && shard[1] !== '00001') continue;
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(file);
      } catch {
        continue;
      }
      const meta = await cachedMeta(file, stat.size, stat.mtimeMs);
      if (isProjector(base, meta ?? undefined)) {
        projectorsByDir.set(path.dirname(file), file);
        continue;
      }
      let size = stat.size;
      if (shard) {
        // total size of all shards
        const total = Number(shard[2]);
        size = 0;
        for (let i = 1; i <= total; i++) {
          const part = file.replace(SHARD_RE, `-${String(i).padStart(5, '0')}-of-${shard[2]}.gguf`);
          size += (await fs.stat(part).catch(() => ({ size: 0 }))).size;
        }
      }
      candidates.push({ file, size, meta });
    }

    for (const { file, size, meta } of candidates) {
      const stem = path.basename(file).replace(SHARD_RE, '').replace(/\.gguf$/i, '');
      let id = stem.toLowerCase();
      for (let n = 2; usedIds.has(id); n++) id = `${stem.toLowerCase()}-${n}`;
      usedIds.add(id);
      models.push({
        id,
        name: stem,
        path: file,
        sizeBytes: size,
        root,
        mmprojPath: projectorsByDir.get(path.dirname(file)),
        architecture: meta?.architecture,
        quantization: ggufFileTypeLabel(meta?.fileType) ?? /(I?Q\d[\w]*|BF16|F16|F32)/i.exec(stem)?.[1]?.toUpperCase(),
        sizeLabel: meta?.sizeLabel,
        maxContextLength: meta?.contextLength,
        blockCount: meta?.blockCount,
        expertCount: meta?.expertCount,
        contextBytesPerToken: meta?.contextBytesPerToken,
        mtpHeads: await hasMtpHeads(file, meta),
        supportsThinkingToggle: meta?.templateSupportsThinkingToggle,
      });
    }
  }
  return models;
}
