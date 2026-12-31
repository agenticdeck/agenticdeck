import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listWorkspaceFiles } from '../mentions/mentions.js';
import { isPathInsideWorkspace, readWorkspaceFile } from '../tools/types.js';
import { chunkFile, type CodeChunk } from './chunker.js';
import { EmbeddingError, type Embedder } from './embeddings.js';

/**
 * Search by meaning: keeps one vector per chunk of a folder's files, updating only the files
 * whose content changed, and ranks them against a query. The store is supplied by the daemon.
 */

export interface IndexedFile {
  mtimeMs: number;
  size: number;
  hash: string;
  /** Embedding model the vectors came from; another model means re-embedding. */
  model: string;
}

export interface StoredChunk {
  path: string;
  startLine: number;
  endLine: number;
  vector: Float32Array;
}

export interface CodeIndexStore {
  files(root: string): Map<string, IndexedFile>;
  /** Replaces the file's chunks. */
  putFile(root: string, path: string, file: IndexedFile, chunks: Array<Omit<StoredChunk, 'path'>>): void;
  /** Updates size / mtime of a file whose content didn't change. */
  touchFile(root: string, path: string, mtimeMs: number, size: number): void;
  deleteFiles(root: string, paths: string[]): void;
  /** Chunks of the same content already embedded elsewhere (e.g. another worktree). */
  findByHash(hash: string, model: string): Array<Omit<StoredChunk, 'path'>> | null;
  chunks(root: string, model: string): Iterable<StoredChunk>;
}

export interface SearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  text: string;
}

export interface IndexStats {
  /** Files (re)embedded */
  embedded: number;
  /** Files left as they were */
  unchanged: number;
  removed: number;
}

export const SEARCH_RESULTS = 8;
const MAX_INDEX_BYTES = 256 * 1024;
const EMBED_BATCH = 16;

const TEXT_EXTENSIONS = new Set(
  (
    'ts tsx mts cts js jsx mjs cjs py go rs gd cs java kt c h cpp cc hpp rb php swift scala lua r sh ps1 bat ' +
    'sql html css scss less vue svelte md mdx txt rst toml yaml yml json jsonc xml ini cfg gradle proto graphql ' +
    'dart zig ex exs erl hs ml clj tf cmake dockerfile gdshader shader glsl hlsl'
  ).split(' ')
);
const SKIP_NAMES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|Cargo\.lock|poetry\.lock|\.env[^/]*)$|\.min\.(js|css)$/i;

export function isIndexable(relPath: string): boolean {
  if (SKIP_NAMES.test(relPath)) return false;
  const base = relPath.split('/').pop()!.toLowerCase();
  const dot = base.lastIndexOf('.');
  return TEXT_EXTENSIONS.has(dot >= 0 ? base.slice(dot + 1) : base);
}

/** The path is part of what gets embedded, so a query can match file names too. */
function documentText(relPath: string, chunk: CodeChunk, prefix: string): string {
  return `${prefix}${relPath}\n${chunk.text}`;
}

async function embedOne(embed: Embedder, text: string, signal?: AbortSignal): Promise<Float32Array> {
  // Dense text can exceed the model's input even within the chunk limit: shorten until it fits
  for (let length = text.length; ; length = Math.floor(length / 2)) {
    try {
      return (await embed([text.slice(0, length)], signal))[0];
    } catch (err) {
      if (!(err instanceof EmbeddingError) || length < 500) throw err;
    }
  }
}

async function embedAll(embed: Embedder, texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    try {
      out.push(...(await embed(batch, signal)));
    } catch (err) {
      if (!(err instanceof EmbeddingError)) throw err;
      for (const text of batch) out.push(await embedOne(embed, text, signal));
    }
  }
  return out;
}

export async function updateCodeIndex(options: {
  root: string;
  store: CodeIndexStore;
  embed: Embedder;
  model: string;
  documentPrefix?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}): Promise<IndexStats> {
  const { store, embed, model, signal, documentPrefix = '' } = options;
  const root = path.resolve(options.root);
  // Same ignore rules as the repo map; fails (instead of emptying the index) if the folder is gone
  await fs.access(root);
  const paths = (await listWorkspaceFiles(root)).filter(isIndexable);
  const known = store.files(root);
  const seen = new Set<string>();
  const stats: IndexStats = { embedded: 0, unchanged: 0, removed: 0 };
  let done = 0;

  for (const rel of paths) {
    signal?.throwIfAborted();
    options.onProgress?.(done++, paths.length);
    const abs = path.join(root, rel);
    if (!isPathInsideWorkspace(root, rel)) continue;
    const stat = await fs.lstat(abs).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_INDEX_BYTES) continue;
    const old = known.get(rel);
    if (old && old.model === model && old.mtimeMs === stat.mtimeMs && old.size === stat.size) {
      seen.add(rel);
      stats.unchanged++;
      continue;
    }
    const content = await readWorkspaceFile(root, rel, 'utf8').then((r) => r.content).catch(() => null);
    if (content === null || content.includes('\0')) continue;
    seen.add(rel);
    // The path is embedded with the text, so it is part of the identity of the vectors
    const hash = crypto.createHash('sha256').update(rel).update('\0').update(content).digest('hex');
    if (old && old.model === model && old.hash === hash) {
      store.touchFile(root, rel, stat.mtimeMs, stat.size);
      stats.unchanged++;
      continue;
    }
    let chunks = store.findByHash(hash, model);
    if (!chunks) {
      const pieces = chunkFile(rel, content);
      const vectors = await embedAll(embed, pieces.map((c) => documentText(rel, c, documentPrefix)), signal);
      chunks = pieces.map((c, i) => ({ startLine: c.startLine, endLine: c.endLine, vector: vectors[i] }));
    }
    signal?.throwIfAborted();
    store.putFile(root, rel, { mtimeMs: stat.mtimeMs, size: stat.size, hash, model }, chunks);
    stats.embedded++;
  }

  const gone = [...known.keys()].filter((p) => !seen.has(p));
  if (gone.length > 0) store.deleteFiles(root, gone);
  stats.removed = gone.length;
  options.onProgress?.(paths.length, paths.length);
  return stats;
}

/** Cosine similarity of normalized vectors. */
function similarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

export function rankChunks(query: Float32Array, chunks: Iterable<StoredChunk>, limit = SEARCH_RESULTS) {
  const best: Array<{ path: string; startLine: number; endLine: number; score: number }> = [];
  for (const c of chunks) {
    const score = similarity(query, c.vector);
    if (best.length === limit && score <= best[limit - 1].score) continue;
    best.push({ path: c.path, startLine: c.startLine, endLine: c.endLine, score });
    best.sort((a, b) => b.score - a.score);
    if (best.length > limit) best.pop();
  }
  return best;
}

export async function searchCodeIndex(options: {
  root: string;
  store: CodeIndexStore;
  embed: Embedder;
  model: string;
  query: string;
  queryPrefix?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<SearchHit[]> {
  const root = path.resolve(options.root);
  const [vector] = await options.embed([`${options.queryPrefix ?? ''}${options.query}`], options.signal);
  const hits: SearchHit[] = [];
  for (const hit of rankChunks(vector, options.store.chunks(root, options.model), options.limit)) {
    if (!isPathInsideWorkspace(root, hit.path)) continue;
    const content = await readWorkspaceFile(root, hit.path, 'utf8').then((r) => r.content).catch(() => null);
    if (content === null) continue;
    const text = content.split(/\r?\n/).slice(hit.startLine - 1, hit.endLine).join('\n');
    hits.push({ ...hit, text });
  }
  return hits;
}
