import { codeGraphOf } from './code-graph.js';
import { clearScanCache, dropScanCache, scanStats, scanWorkspace, type WorkspaceScan } from './workspace-scan.js';

export { extractSymbols, findSymbols, type SymbolAt } from './symbols.js';

/**
 * Repo map: a compact outline of the workspace (file paths plus the exported / top-level
 * symbols of code files, found with light regex parsing) that is given to local models so they
 * don't have to `glob` / `grep` the whole tree every turn. It is kept within a token budget and
 * cached per folder (`workspace-scan.ts`): each turn re-lists and stats the files, re-reads only
 * files whose size or modification time changed, and re-renders only when something changed.
 * Files imported by many others (`code-graph.ts`) are preferred. No embeddings.
 */

/** Default budget for the repo map (tokens); 0 turns it off. */
export const DEFAULT_REPO_MAP_TOKENS = 1500;
/** The map never takes more than this share of the model's context window. */
export const REPO_MAP_MAX_CONTEXT_SHARE = 0.1;

const MAX_SYMBOLS_PER_FILE = 12;

/** Same estimate as `estimateTokens` in context-manager (kept local to avoid an import cycle). */
function tokens(text: string): number {
  return Math.ceil(text.length / 3.8);
}

export interface RepoMapFile {
  path: string;
  symbols: string[];
  /** How many files import it. */
  importers?: number;
}

const MAX_IMPORTER_BONUS = 4;

/**
 * Lower is shown first when the budget is tight: shallow, non-test source files with symbols, and
 * files many others import (1 importer = 1 level shallower, 3 = 2, 7 = 3, 15 or more = 4).
 */
function fileRank(f: RepoMapFile): number {
  const depth = f.path.split('/').length - 1;
  const isTest = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[^/]+$/i.test(f.path);
  // Integer log2, so the order never depends on floating point
  const importerBonus = Math.min(MAX_IMPORTER_BONUS, 31 - Math.clz32((f.importers ?? 0) + 1));
  return depth + (isTest ? 4 : 0) + (f.symbols.length === 0 ? 2 : 0) - importerBonus;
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

/** Rendered maps by budget; a scan object is replaced as soon as any file changes. */
const rendered = new WeakMap<WorkspaceScan, Map<number, string>>();
/** Files re-read by the last `getRepoMap` call (for tests and diagnostics). */
let lastParsedCount = 0;

export function repoMapStats(): { cachedFolders: number; lastParsed: number } {
  return { cachedFolders: scanStats().cachedFolders, lastParsed: lastParsedCount };
}

export function clearRepoMapCache(): void {
  clearScanCache();
}

/** Forgets one folder's cached outline and import graph (and its sub-folders'), e.g. after it moved. */
export function dropRepoMapCache(root: string): void {
  dropScanCache(root);
}

/**
 * The repo map for `workspacePath` within `budgetTokens` (null when off, empty, or unreadable).
 * Cached per folder; files are re-parsed only when their size or mtime changes.
 */
export async function getRepoMap(workspacePath: string, budgetTokens: number): Promise<string | null> {
  lastParsedCount = 0;
  const budget = Math.floor(budgetTokens);
  if (!workspacePath || !(budget > 0)) return null;
  let scan: WorkspaceScan;
  try {
    const result = await scanWorkspace(workspacePath);
    scan = result.scan;
    lastParsedCount = result.parsed;
  } catch {
    return null;
  }
  const texts = rendered.get(scan) ?? new Map<number, string>();
  rendered.set(scan, texts);
  let text = texts.get(budget);
  if (text === undefined) {
    const { importers } = codeGraphOf(scan);
    text = renderRepoMap(
      [...scan.files].map(([p, f]) => ({ path: p, symbols: f.symbols, importers: importers.get(p)?.size ?? 0 })),
      budget
    );
    texts.set(budget, text);
  }
  return text || null;
}

/** Budget actually used for a turn: the setting, capped to a share of the context window. */
export function repoMapBudget(settingTokens: number | undefined, maxContextTokens: number): number {
  const wanted = settingTokens === undefined ? DEFAULT_REPO_MAP_TOKENS : Math.floor(settingTokens);
  if (!(wanted > 0)) return 0;
  return Math.min(wanted, Math.floor(maxContextTokens * REPO_MAP_MAX_CONTEXT_SHARE));
}
