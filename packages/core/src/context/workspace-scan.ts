import fs from 'node:fs/promises';
import path from 'node:path';
import { listWorkspaceFiles } from '../mentions/mentions.js';
import { readWorkspaceFile } from '../tools/types.js';
import { extractImports, isImportSource, parsePackageJson, type FileImports, type PackageInfo } from './imports.js';
import { extractSymbols, isCodeFile } from './symbols.js';

/**
 * One incremental pass over a folder's files, shared by the repo map and the import graph so each
 * file is read once: the files are re-listed and stat'ed on every call, and only those whose size
 * or modification time changed are read and parsed again.
 */

/** Larger files are listed but not parsed. */
export const MAX_PARSE_BYTES = 256 * 1024;
const BATCH = 64;

export interface ScannedFile {
  mtimeMs: number;
  size: number;
  symbols: string[];
  imports?: FileImports;
  /** Only for `package.json` files with a name. */
  pkg?: PackageInfo;
}

/** Never changed in place: the same object comes back until a file is added, changed or removed. */
export interface WorkspaceScan {
  root: string;
  /** Workspace-relative paths with forward slashes, sorted. */
  files: Map<string, ScannedFile>;
}

const cache = new Map<string, WorkspaceScan>();

export function scanStats(): { cachedFolders: number } {
  return { cachedFolders: cache.size };
}

export function clearScanCache(): void {
  cache.clear();
}

/** Forgets one folder (and its sub-folders). */
export function dropScanCache(root: string): void {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const base = norm(root);
  for (const key of [...cache.keys()]) {
    const k = norm(key);
    if (k === base || k.startsWith(base + path.sep)) cache.delete(key);
  }
}

/** Runs `fn` over `items`, a batch at a time, keeping the order of the results. */
export async function mapInBatches<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) {
    out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))));
  }
  return out;
}

function parseFile(rel: string, content: string): Pick<ScannedFile, 'symbols' | 'imports' | 'pkg'> {
  if (path.posix.basename(rel) === 'package.json') return { symbols: [], pkg: parsePackageJson(content) };
  return { symbols: extractSymbols(rel, content), imports: extractImports(rel, content) };
}

/** Scans `workspacePath`; `parsed` is how many files had to be read. Throws when it can't be listed. */
export async function scanWorkspace(workspacePath: string): Promise<{ scan: WorkspaceScan; parsed: number }> {
  const root = path.resolve(workspacePath);
  const rels = (await listWorkspaceFiles(root)).sort();
  // Use lstat so tracked/untracked symlinks returned by git ls-files are never followed out of the folder
  const stats = await mapInBatches(rels, (rel) => fs.lstat(path.join(root, rel)).catch(() => null));
  const prev = cache.get(root);

  const files = new Map<string, ScannedFile>();
  const toRead: string[] = [];
  let changed = false;
  rels.forEach((rel, i) => {
    const st = stats[i];
    if (!st?.isFile() || st.isSymbolicLink()) return;
    const old = prev?.files.get(rel);
    if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) {
      files.set(rel, old);
      return;
    }
    changed = true;
    files.set(rel, { mtimeMs: st.mtimeMs, size: st.size, symbols: [] });
    const parseable = isCodeFile(rel) || isImportSource(rel) || path.posix.basename(rel) === 'package.json';
    if (parseable && st.size <= MAX_PARSE_BYTES) toRead.push(rel);
  });
  if (prev && !changed && prev.files.size === files.size) return { scan: prev, parsed: 0 };

  let parsed = 0;
  await mapInBatches(toRead, async (rel) => {
    try {
      Object.assign(files.get(rel)!, parseFile(rel, (await readWorkspaceFile(root, rel, 'utf8')).content));
      parsed++;
    } catch {
      // Unreadable: listed without symbols or imports
    }
  });
  const scan: WorkspaceScan = { root, files };
  cache.set(root, scan);
  return { scan, parsed };
}
