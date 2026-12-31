import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInsideWorkspace } from '../tools/types.js';

export interface LspPosition {
  /** 0-based line number (LSP wire format). */
  line: number;
  /** 0-based UTF-16 character offset (LSP wire format). */
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  originSelectionRange?: LspRange;
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange?: LspRange;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export type LspRawSymbol = LspDocumentSymbol | LspSymbolInformation;

export interface LspDiagnostic {
  range: LspRange;
  /** 1 = error, 2 = warning, 3 = information, 4 = hint; servers may omit it (then it's an error). */
  severity?: number;
  code?: number | string;
  source?: string;
  message: string;
}

export interface FileDiagnostics {
  /** Workspace-relative path. */
  path: string;
  diagnostics: LspDiagnostic[];
}

export const MAX_DIAGNOSTIC_LINES = 20;
export const MAX_LSP_SYMBOL_RESULTS = 40;
const MAX_MESSAGE_CHARS = 300;
const MAX_DETAIL_CHARS = 80;

const SYMBOL_KIND_NAMES: Record<number, string> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enumMember',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'typeParameter',
};

export function lspSymbolKindName(kind: number): string {
  return SYMBOL_KIND_NAMES[kind] ?? 'symbol';
}

/**
 * One `path:line:column: message` line per error (warnings and hints are left out),
 * at most `maxLines` lines including the "more errors" note. Null when there are no errors.
 */
export function formatDiagnostics(
  files: FileDiagnostics[],
  maxLines = MAX_DIAGNOSTIC_LINES
): { text: string; count: number } | null {
  const lines: string[] = [];
  for (const file of files) {
    const errors = file.diagnostics
      .filter((d) => (d.severity ?? 1) === 1)
      .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
    for (const d of errors) {
      let message = d.message.replace(/\s*\r?\n\s*/g, ' ').trim();
      if (message.length > MAX_MESSAGE_CHARS) message = `${message.slice(0, MAX_MESSAGE_CHARS)}…`;
      const tag = [d.source, d.code].filter((v) => v !== undefined && v !== '').join(' ');
      lines.push(
        `${file.path}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${message}${tag ? ` [${tag}]` : ''}`
      );
    }
  }
  if (lines.length === 0) return null;
  const count = lines.length;
  if (count > maxLines) {
    lines.splice(maxLines - 1);
    lines.push(`... and ${count - lines.length} more errors`);
  }
  return { text: lines.join('\n'), count };
}

/** True when an LSP `file://` URI resolves strictly inside `workspacePath` (including through symlinks). */
export function isUriInsideWorkspace(uri: string, workspacePath: string): boolean {
  try {
    const abs = path.resolve(fileURLToPath(uri));
    return isPathInsideWorkspace(workspacePath, abs);
  } catch {
    return false;
  }
}

/** Converts an LSP `file://` URI into a clean workspace-relative path (or normalized path if outside). */
export function uriToDisplayPath(uri: string, workspacePath: string): string {
  try {
    const abs = path.resolve(fileURLToPath(uri));
    const root = path.resolve(workspacePath);
    const rel = path.relative(root, abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/') || '.';
    }
    return abs.split(path.sep).join('/');
  } catch {
    return uri;
  }
}

function isRange(value: unknown): value is LspRange {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<LspRange>;
  return (
    typeof r.start?.line === 'number' &&
    typeof r.start?.character === 'number' &&
    typeof r.end?.line === 'number' &&
    typeof r.end?.character === 'number'
  );
}

/** Normalizes LSP `Location | Location[] | LocationLink[] | null` responses into a flat `LspLocation[]`. */
export function normalizeLocations(raw: unknown): LspLocation[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: LspLocation[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.uri === 'string' && isRange(obj.range)) {
      out.push({ uri: obj.uri, range: obj.range });
    } else if (typeof obj.targetUri === 'string') {
      const range = isRange(obj.targetSelectionRange)
        ? obj.targetSelectionRange
        : isRange(obj.targetRange)
          ? obj.targetRange
          : null;
      if (range) out.push({ uri: obj.targetUri, range });
    }
  }
  return out;
}

function isSymbolInformation(sym: LspRawSymbol): sym is LspSymbolInformation {
  return 'location' in sym && Boolean(sym.location);
}

function symbolRange(sym: LspRawSymbol): LspRange {
  return isSymbolInformation(sym) ? sym.location.range : sym.range;
}

/**
 * Formats hierarchical `DocumentSymbol[]` or flat `SymbolInformation[]` as a compact
 * outline capped at `maxResults` entries (default 40).
 */
export function formatDocumentSymbols(
  relPath: string,
  symbols: ReadonlyArray<LspRawSymbol>,
  maxResults = MAX_LSP_SYMBOL_RESULTS
): { text: string; total: number; truncated: boolean } {
  const lines: string[] = [];

  const appendHierarchical = (items: ReadonlyArray<LspDocumentSymbol>, depth: number) => {
    const sorted = [...items].sort(
      (a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character
    );
    const indent = '  '.repeat(Math.min(depth, 4));
    for (const sym of sorted) {
      const startLine = sym.range.start.line + 1;
      const endLine = sym.range.end.line + 1;
      const span = endLine > startLine ? `L${startLine}-${endLine}` : `L${startLine}`;
      const rawDetail = sym.detail?.replace(/\s+/g, ' ').trim();
      const detail =
        rawDetail && rawDetail.length > 0
          ? ` — ${rawDetail.length > MAX_DETAIL_CHARS ? `${rawDetail.slice(0, MAX_DETAIL_CHARS - 1)}…` : rawDetail}`
          : '';
      lines.push(`${indent}${lspSymbolKindName(sym.kind)} ${sym.name} (${span})${detail}`);
      if (sym.children && sym.children.length > 0) {
        appendHierarchical(sym.children, depth + 1);
      }
    }
  };

  const flat = symbols.filter(isSymbolInformation);
  const hierarchical = symbols.filter((s): s is LspDocumentSymbol => !isSymbolInformation(s));

  if (hierarchical.length > 0) {
    appendHierarchical(hierarchical, 0);
  }
  if (flat.length > 0) {
    const sorted = [...flat].sort(
      (a, b) =>
        symbolRange(a).start.line - symbolRange(b).start.line ||
        symbolRange(a).start.character - symbolRange(b).start.character
    );
    for (const sym of sorted) {
      const startLine = sym.location.range.start.line + 1;
      const endLine = sym.location.range.end.line + 1;
      const span = endLine > startLine ? `L${startLine}-${endLine}` : `L${startLine}`;
      const container = sym.containerName ? ` in ${sym.containerName}` : '';
      lines.push(`${lspSymbolKindName(sym.kind)} ${sym.name}${container} (${span})`);
    }
  }

  const total = lines.length;
  if (total === 0) {
    return { text: `No symbols found in ${relPath}.`, total: 0, truncated: false };
  }

  const truncated = total > maxResults;
  const shown = truncated ? lines.slice(0, maxResults) : lines;
  const header = `Symbols in ${relPath} (${total}):`;
  const body = shown.join('\n');
  const footer = truncated ? `\n... and ${total - maxResults} more symbols (truncated to ${maxResults})` : '';
  return { text: `${header}\n${body}${footer}`, total, truncated };
}

/**
 * Formats deduplicated, sorted LSP locations (`path:line:column`, 1-based),
 * capped at `maxResults` entries (default 40).
 */
export function formatLocations(
  locations: ReadonlyArray<LspLocation>,
  workspacePath: string,
  maxResults = MAX_LSP_SYMBOL_RESULTS,
  label = 'results'
): { text: string; total: number; truncated: boolean } {
  const entries = locations.map((loc) => ({
    displayPath: uriToDisplayPath(loc.uri, workspacePath),
    line: loc.range.start.line + 1,
    column: loc.range.start.character + 1,
  }));

  entries.sort(
    (a, b) =>
      (a.displayPath < b.displayPath ? -1 : a.displayPath > b.displayPath ? 1 : 0) ||
      a.line - b.line ||
      a.column - b.column
  );

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const formatted = `${e.displayPath}:${e.line}:${e.column}`;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      unique.push(formatted);
    }
  }

  const total = unique.length;
  if (total === 0) {
    return { text: `No ${label} found.`, total: 0, truncated: false };
  }

  const truncated = total > maxResults;
  const shown = truncated ? unique.slice(0, maxResults) : unique;
  const footer = truncated ? `\n... and ${total - maxResults} more ${label} (truncated to ${maxResults})` : '';
  return { text: `${shown.join('\n')}${footer}`, total, truncated };
}
