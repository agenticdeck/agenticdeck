import fs from 'node:fs/promises';
import path from 'node:path';
import { listWorkspaceFiles } from '../mentions/mentions.js';

/**
 * Repo map: a compact outline of the workspace (file paths plus the exported / top-level
 * symbols of code files, found with light regex parsing) that is given to local models so they
 * don't have to `glob` / `grep` the whole tree every turn. It is kept within a token budget and
 * cached per folder: each turn re-lists and stats the files, re-reads only files whose size or
 * modification time changed, and re-renders only when something changed. No embeddings.
 */

/** Default budget for the repo map (tokens); 0 turns it off. */
export const DEFAULT_REPO_MAP_TOKENS = 1500;
/** The map never takes more than this share of the model's context window. */
export const REPO_MAP_MAX_CONTEXT_SHARE = 0.1;

const MAX_PARSE_BYTES = 256 * 1024;
const MAX_SYMBOLS_PER_FILE = 12;
const STAT_BATCH = 64;

type Lang = 'js' | 'py' | 'go' | 'rust' | 'gd' | 'cfamily';

const LANG_BY_EXT: Record<string, Lang> = {
  '.ts': 'js',
  '.tsx': 'js',
  '.mts': 'js',
  '.cts': 'js',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'py',
  '.go': 'go',
  '.rs': 'rust',
  '.gd': 'gd',
  '.cs': 'cfamily',
  '.java': 'cfamily',
  '.kt': 'cfamily',
};

/** Same estimate as `estimateTokens` in context-manager (kept local to avoid an import cycle). */
function tokens(text: string): number {
  return Math.ceil(text.length / 3.8);
}

function pushName(out: SymbolAt[], name: string | undefined, line: number, suffix = '') {
  if (name) out.push({ name: `${name}${suffix}`, line });
}

export interface SymbolAt {
  /** 'name()' for functions */
  name: string;
  /** 1-based */
  line: number;
}

/** Exported / top-level symbol names of a source file ('name()' for functions). */
export function extractSymbols(relPath: string, content: string): string[] {
  return [...new Set(findSymbols(relPath, content).map((s) => s.name))];
}

/** The same symbols with their line numbers (also the chunk boundaries of search by meaning). */
export function findSymbols(relPath: string, content: string): SymbolAt[] {
  const lang = LANG_BY_EXT[path.extname(relPath).toLowerCase()];
  if (!lang) return [];
  const out: SymbolAt[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    switch (lang) {
      case 'js': {
        m =
          /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(function\*?|class|interface|type|enum|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/.exec(
            line
          );
        if (m) {
          pushName(out, m[2], i + 1, m[1].startsWith('function') ? '()' : '');
          break;
        }
        m = /^export\s+(?:type\s+)?\{([^}]*)\}/.exec(line);
        if (m) {
          for (const part of m[1].split(',')) {
            const name = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (name && /^[A-Za-z_$][\w$]*$/.test(name)) pushName(out, name, i + 1);
          }
          break;
        }
        m = /^export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(line);
        if (m) pushName(out, m[1], i + 1);
        break;
      }
      case 'py':
        m = /^(?:async\s+)?def\s+([A-Za-z]\w*)/.exec(line);
        if (m) pushName(out, m[1], i + 1, '()');
        else if ((m = /^class\s+([A-Za-z]\w*)/.exec(line))) pushName(out, m[1], i + 1);
        break;
      case 'go':
        m = /^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)/.exec(line);
        if (m) pushName(out, m[1], i + 1, '()');
        else if ((m = /^type\s+([A-Z]\w*)/.exec(line))) pushName(out, m[1], i + 1);
        break;
      case 'rust':
        m = /^\s*pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const(?=\s+fn))\s+)*(fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_]\w*)/.exec(
          line
        );
        if (m) pushName(out, m[2], i + 1, m[1] === 'fn' ? '()' : '');
        break;
      case 'gd':
        m = /^class_name\s+(\w+)/.exec(line);
        if (m) pushName(out, m[1], i + 1);
        else if ((m = /^(?:static\s+)?func\s+([A-Za-z]\w*)/.exec(line))) pushName(out, m[1], i + 1, '()');
        else if ((m = /^signal\s+(\w+)/.exec(line))) pushName(out, m[1], i + 1);
        break;
      case 'cfamily':
        m =
          /^\s*(?:public|internal)\s+(?:(?:static|sealed|abstract|partial|final|open|data|readonly)\s+)*(class|interface|struct|enum|record|object)\s+([A-Za-z_]\w*)/.exec(
            line
          );
        if (m) pushName(out, m[2], i + 1);
        break;
    }
  }
  return out;
}

export interface RepoMapFile {
  path: string;
  symbols: string[];
}

/** Lower is shown first when the budget is tight: shallow, non-test source files with symbols. */
function fileRank(f: RepoMapFile): number {
  const depth = f.path.split('/').length - 1;
  const isTest = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[^/]+$/i.test(f.path);
  return depth + (isTest ? 4 : 0) + (f.symbols.length === 0 ? 2 : 0);
}

function fileLine(f: RepoMapFile): string {
  if (f.symbols.length === 0) return f.path;
  const shown = f.symbols.slice(0, MAX_SYMBOLS_PER_FILE);
  const more = f.symbols.length > shown.length ? `, +${f.symbols.length - shown.length}` : '';
  return `${f.path}: ${shown.join(', ')}${more}`;
}

/**
 * Renders the outline within `budgetTokens`. Files with symbols get their line first (best
 * ranked first), then bare paths fill what's left; the result is listed in path order, with a
 * note on how many files were left out.
 */
export function renderRepoMap(files: RepoMapFile[], budgetTokens: number): string {
  if (budgetTokens <= 0 || files.length === 0) return '';
  const header =
    'Outline of this workspace (paths, then exported / top-level symbols). Use it to find files; read a file before editing it.';
  let used = tokens(header) + 12; // room for the "more files" note
  const chosen = new Map<string, string>();
  const ranked = [...files].sort((a, b) => fileRank(a) - fileRank(b) || a.path.localeCompare(b.path));
  // Pass 1: full lines (with symbols); pass 2: bare paths of what didn't fit
  for (const f of ranked) {
    if (f.symbols.length === 0) continue;
    const line = fileLine(f);
    const cost = tokens(line) + 1;
    if (used + cost > budgetTokens) continue;
    chosen.set(f.path, line);
    used += cost;
  }
  for (const f of ranked) {
    if (chosen.has(f.path)) continue;
    const cost = tokens(f.path) + 1;
    if (used + cost > budgetTokens) continue;
    chosen.set(f.path, f.path);
    used += cost;
  }
  if (chosen.size === 0) return '';
  const lines = [...chosen.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, line]) => line);
  const omitted = files.length - chosen.size;
  const note = omitted > 0 ? `\n(+${omitted} more files not shown: use glob / grep to find them)` : '';
  return `${header}\n${lines.join('\n')}${note}`;
}

interface CachedFile {
  mtimeMs: number;
  size: number;
  symbols: string[];
}

interface RepoMapCacheEntry {
  files: Map<string, CachedFile>;
  signature: string;
  budget: number;
  text: string;
}

const cache = new Map<string, RepoMapCacheEntry>();
/** Files re-read by the last `getRepoMap` call (for tests and diagnostics). */
let lastParsedCount = 0;

export function repoMapStats(): { cachedFolders: number; lastParsed: number } {
  return { cachedFolders: cache.size, lastParsed: lastParsedCount };
}

export function clearRepoMapCache(): void {
  cache.clear();
}

/** Forgets one folder's cached outline (and its sub-folders'), e.g. after the folder moved. */
export function dropRepoMapCache(root: string): void {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const base = norm(root);
  for (const key of [...cache.keys()]) {
    const k = norm(key);
    if (k === base || k.startsWith(base + path.sep)) cache.delete(key);
  }
}

async function statFiles(root: string, rels: string[]): Promise<Map<string, { mtimeMs: number; size: number }>> {
  const out = new Map<string, { mtimeMs: number; size: number }>();
  for (let i = 0; i < rels.length; i += STAT_BATCH) {
    const batch = rels.slice(i, i + STAT_BATCH);
    const stats = await Promise.all(batch.map((rel) => fs.stat(path.join(root, rel)).catch(() => null)));
    stats.forEach((st, j) => {
      if (st?.isFile()) out.set(batch[j], { mtimeMs: st.mtimeMs, size: st.size });
    });
  }
  return out;
}

/**
 * The repo map for `workspacePath` within `budgetTokens` (null when off, empty, or unreadable).
 * Cached per folder; files are re-parsed only when their size or mtime changes.
 */
export async function getRepoMap(workspacePath: string, budgetTokens: number): Promise<string | null> {
  lastParsedCount = 0;
  const budget = Math.floor(budgetTokens);
  if (!workspacePath || !(budget > 0)) return null;
  const root = path.resolve(workspacePath);
  let rels: string[];
  try {
    rels = (await listWorkspaceFiles(root)).sort();
  } catch {
    return null;
  }
  const stats = await statFiles(root, rels);
  const signature = rels
    .filter((r) => stats.has(r))
    .map((r) => {
      const s = stats.get(r)!;
      return `${r}|${s.size}|${s.mtimeMs}`;
    })
    .join('\n');
  const prev = cache.get(root);
  if (prev && prev.signature === signature && prev.budget === budget) return prev.text || null;

  const files = new Map<string, CachedFile>();
  for (const rel of rels) {
    const st = stats.get(rel);
    if (!st) continue;
    const old = prev?.files.get(rel);
    if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) {
      files.set(rel, old);
      continue;
    }
    let symbols: string[] = [];
    if (LANG_BY_EXT[path.extname(rel).toLowerCase()] && st.size <= MAX_PARSE_BYTES) {
      try {
        symbols = extractSymbols(rel, await fs.readFile(path.join(root, rel), 'utf8'));
        lastParsedCount++;
      } catch {
        symbols = [];
      }
    }
    files.set(rel, { ...st, symbols });
  }
  const text = renderRepoMap(
    [...files.entries()].map(([p, f]) => ({ path: p, symbols: f.symbols })),
    budget
  );
  cache.set(root, { files, signature, budget, text });
  return text || null;
}

/** Budget actually used for a turn: the setting, capped to a share of the context window. */
export function repoMapBudget(settingTokens: number | undefined, maxContextTokens: number): number {
  const wanted = settingTokens === undefined ? DEFAULT_REPO_MAP_TOKENS : Math.floor(settingTokens);
  if (!(wanted > 0)) return 0;
  return Math.min(wanted, Math.floor(maxContextTokens * REPO_MAP_MAX_CONTEXT_SHARE));
}
