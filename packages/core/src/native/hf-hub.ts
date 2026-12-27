import path from 'node:path';
import { downloadToFile, parseSha256, type DownloadProgress } from './download.js';
import { getNativeModelsDir } from './model-library.js';

const HF = 'https://huggingface.co';

export interface HfModelResult {
  id: string;
  downloads: number;
  likes: number;
  lastModified?: string;
}

export interface HfGgufFile {
  /** Path inside the repo (first shard for split models) */
  path: string;
  /** Total bytes (all shards) */
  size: number;
  /** All files that make up this model (shards) */
  parts: string[];
  /** SHA-256 of each part, as Hugging Face lists it (large files always have one) */
  sha256?: Record<string, string>;
  isProjector: boolean;
  quantization?: string;
}

const SHARD_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;

function validRepo(repo: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(repo);
}

export async function searchHfGgufModels(query: string, signal?: AbortSignal): Promise<HfModelResult[]> {
  const url = `${HF}/api/models?search=${encodeURIComponent(query)}&filter=gguf&sort=downloads&direction=-1&limit=30`;
  const res = await fetch(url, { headers: { 'User-Agent': 'AgenticDeck' }, signal: signal ?? AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Hugging Face search failed (HTTP ${res.status}).`);
  const list = (await res.json()) as Array<{ id?: string; modelId?: string; downloads?: number; likes?: number; lastModified?: string }>;
  return list
    .map((m) => ({ id: m.id ?? m.modelId ?? '', downloads: m.downloads ?? 0, likes: m.likes ?? 0, lastModified: m.lastModified }))
    .filter((m) => m.id);
}

export async function listHfGgufFiles(repo: string, signal?: AbortSignal): Promise<HfGgufFile[]> {
  if (!validRepo(repo)) throw new Error('Invalid Hugging Face repo id.');
  const res = await fetch(`${HF}/api/models/${repo}/tree/main?recursive=true`, {
    headers: { 'User-Agent': 'AgenticDeck' },
    signal: signal ?? AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Could not list files of ${repo} (HTTP ${res.status}).`);
  const entries = (await res.json()) as Array<{ type: string; path: string; size?: number; lfs?: { size?: number; oid?: string } }>;
  const ggufs = entries.filter((e) => e.type === 'file' && e.path.toLowerCase().endsWith('.gguf'));

  const groups = new Map<string, HfGgufFile>();
  for (const e of ggufs) {
    const size = e.lfs?.size ?? e.size ?? 0;
    const shard = SHARD_RE.exec(e.path);
    const key = shard ? e.path.replace(SHARD_RE, '') : e.path;
    const hash = parseSha256(e.lfs?.oid);
    const sha256 = hash ? { [e.path]: hash } : {};
    const existing = groups.get(key);
    if (existing) {
      Object.assign(existing.sha256!, sha256);
      existing.size += size;
      existing.parts.push(e.path);
      existing.parts.sort();
      existing.path = existing.parts[0];
      continue;
    }
    const base = path.posix.basename(e.path);
    groups.set(key, {
      path: e.path,
      size,
      parts: [e.path],
      sha256,
      isProjector: /mmproj/i.test(base),
      quantization: /[-_.]((?:UD-)?I?Q\d[\w]*|BF16|F16|F32|MXFP4)(?:[-_.]|\.gguf$)/i.exec(base)?.[1]?.toUpperCase(),
    });
  }
  return [...groups.values()].sort((a, b) => Number(a.isProjector) - Number(b.isProjector) || a.size - b.size);
}

/** Where a downloaded repo file is stored: `<AgenticDeck home>/models/<owner>/<repo>/<file>` */
export function hfLocalPath(repo: string, file: string): string {
  const safe = file.split('/').filter((p) => p && p !== '..' && p !== '.');
  return path.join(getNativeModelsDir(), ...repo.split('/'), ...safe);
}

/** Downloads a GGUF (all shards) from a Hugging Face repo into AgenticDeck's model folder. */
export async function downloadHfGguf(
  repo: string,
  file: HfGgufFile,
  options: { onProgress?: (p: DownloadProgress) => void; signal?: AbortSignal; token?: string } = {}
): Promise<string> {
  if (!validRepo(repo)) throw new Error('Invalid Hugging Face repo id.');
  let done = 0;
  for (const part of file.parts) {
    const url = `${HF}/${repo}/resolve/main/${part.split('/').map(encodeURIComponent).join('/')}?download=true`;
    let partSize = 0;
    await downloadToFile(url, hfLocalPath(repo, part), {
      sha256: file.sha256?.[part],
      signal: options.signal,
      headers: options.token ? { Authorization: `Bearer ${options.token}` } : undefined,
      onProgress: (p) => {
        partSize = p.received;
        options.onProgress?.({ received: done + p.received, total: file.size || null });
      },
    });
    done += partSize;
  }
  return hfLocalPath(repo, file.parts[0]);
}
