import path from 'node:path';
import { readWorkspaceFile } from '../tools/types.js';
import { codeGraphOf } from './code-graph.js';
import { importLang } from './imports.js';
import { isCodeFile } from './symbols.js';
import { mapInBatches, MAX_PARSE_BYTES, scanWorkspace } from './workspace-scan.js';

/**
 * What may break when a file changes, for the `code_impact` tool. Import edges are exact; matches
 * by symbol or file name are only possible ones, and labelled so.
 */

export interface ImpactEntry {
  path: string;
  /** The importer it goes through, for depth 2. */
  via?: string;
  /** It imports the asked symbol by name. */
  namesSymbol?: boolean;
}

export interface ImpactTest {
  path: string;
  /** `exact`: imports the file (directly, or through `via`); `possible`: only its name matches. */
  match: 'exact' | 'possible';
  via?: string;
}

export interface CodeImpact {
  path: string;
  symbol?: string;
  /** False when the file's language has no import edges. */
  importsTracked: boolean;
  /** False when `symbol` isn't in the file's text. */
  symbolFound?: boolean;
  /** Without test files, which are all in `tests`. */
  direct: ImpactEntry[];
  indirect: ImpactEntry[];
  tests: ImpactTest[];
  /** Code files outside the lists above whose text has the symbol's name. */
  mentions: Array<{ path: string; line: number }>;
}

const TEST_FILE = /(^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[^/]+$|(^|\/)test_[^/]+\.(?:py|gd)$|_test\.(?:py|gd)$/i;

export function isTestFile(file: string): boolean {
  return TEST_FILE.test(file);
}

/** 'src/repo-map.ts', 'repo-map.test.ts' and 'test_repo-map.py' all give 'repo-map'. */
function stem(file: string): string {
  const base = path.posix.basename(file).toLowerCase();
  return base.replace(/\..*$/, '').replace(/^test_|_test$/g, '');
}

function wordRegex(symbol: string): RegExp {
  return new RegExp(`(?<![\\w$])${symbol.replace(/\$/g, '\\$')}(?![\\w$])`);
}

/** What may break when `file` (workspace-relative) changes; null when it isn't a workspace file. */
export async function getCodeImpact(
  workspacePath: string,
  file: string,
  symbol?: string,
  signal?: AbortSignal
): Promise<CodeImpact | null> {
  const { scan } = await scanWorkspace(workspacePath);
  if (!scan.files.has(file)) return null;
  const { importers } = codeGraphOf(scan);
  const names = (list: string[]) => (symbol && list.includes(symbol) ? { namesSymbol: true } : {});

  const direct = new Map<string, ImpactEntry>();
  for (const [p, list] of importers.get(file) ?? []) direct.set(p, { path: p, ...names(list) });
  const indirect = new Map<string, ImpactEntry>();
  for (const via of [...direct.keys()].sort()) {
    for (const [p, list] of importers.get(via) ?? []) {
      if (p === file || direct.has(p)) continue;
      const known = indirect.get(p);
      const entry = { path: p, via, ...names(list) };
      if (!known || (entry.namesSymbol && !known.namesSymbol)) indirect.set(p, entry);
    }
  }

  const sorted = (entries: Iterable<ImpactEntry>) =>
    [...entries].sort(
      (a, b) => Number(b.namesSymbol ?? false) - Number(a.namesSymbol ?? false) || (a.path < b.path ? -1 : 1)
    );
  const target = stem(file);
  const sameName = (p: string) => stem(p) === target;
  const indirectTests = sorted(indirect.values()).filter((e) => isTestFile(e.path));
  const tests: ImpactTest[] = [
    ...sorted(direct.values()).filter((e) => isTestFile(e.path)),
    ...indirectTests.filter((e) => sameName(e.path)),
  ].map(({ path: p, via }) => ({ path: p, match: 'exact', ...(via ? { via } : {}) }));
  for (const p of scan.files.keys()) {
    if (p !== file && isCodeFile(p) && isTestFile(p) && sameName(p) && !direct.has(p) && !indirect.has(p)) {
      tests.push({ path: p, match: 'possible' });
    }
  }
  for (const e of indirectTests) if (!sameName(e.path)) tests.push({ path: e.path, match: 'exact', via: e.via });

  const impact: CodeImpact = {
    path: file,
    importsTracked: importLang(file) !== null || importers.has(file),
    direct: sorted(direct.values()).filter((e) => !isTestFile(e.path)),
    indirect: sorted(indirect.values()).filter((e) => !isTestFile(e.path)),
    tests,
    mentions: [],
  };
  if (!symbol) return impact;

  impact.symbol = symbol;
  const word = wordRegex(symbol);
  const read = (p: string) => readWorkspaceFile(scan.root, p, 'utf8').then((r) => r.content).catch(() => '');
  impact.symbolFound = word.test(await read(file));
  const listed = new Set([file, ...direct.keys(), ...indirect.keys(), ...tests.map((t) => t.path)]);
  const others = [...scan.files]
    .filter(([p, f]) => !listed.has(p) && isCodeFile(p) && f.size <= MAX_PARSE_BYTES)
    .map(([p]) => p);
  const found = await mapInBatches(others, async (p) => {
    if (signal?.aborted) return null;
    const content = await read(p);
    const at = word.exec(content)?.index;
    return at === undefined ? null : { path: p, line: content.slice(0, at).split('\n').length };
  });
  impact.mentions = found.filter((m) => m !== null);
  return impact;
}

/** Most entries shown per list, and the most characters of the whole answer. */
export const IMPACT_LIST_CAPS = { direct: 30, indirect: 20, tests: 15, mentions: 15 };
export const IMPACT_MAX_CHARS = 6000;

function section(title: string, lines: string[], cap: number): string {
  if (lines.length === 0) return `${title}: none found`;
  const more = lines.length > cap ? [`- (+${lines.length - cap} more not shown)`] : [];
  return [`${title} (${lines.length}):`, ...lines.slice(0, cap).map((l) => `- ${l}`), ...more].join('\n');
}

/** The answer of the `code_impact` tool: every list has a cap, halved until the text fits. */
export function formatCodeImpact(impact: CodeImpact): string {
  const { symbol } = impact;
  const via = (v?: string) => (v ? ` (via ${v})` : '');
  const importer = (e: ImpactEntry) => `${e.path}${via(e.via)}${e.namesSymbol ? ` [imports ${symbol}]` : ''}`;
  const render = (divide: number) => {
    const cap = (n: number) => Math.max(1, Math.floor(n / divide));
    const parts = [`Impact of changing ${impact.path}${symbol ? ` (symbol ${symbol})` : ''}`];
    if (!impact.importsTracked) {
      parts.push('Note: imports are only followed for TS/JS, Python and GDScript files.');
    }
    if (impact.symbolFound === false) parts.push(`Note: "${symbol}" does not appear in this file.`);
    parts.push(
      section('Direct importers, exact, tests listed below', impact.direct.map(importer), cap(IMPACT_LIST_CAPS.direct)),
      section('Indirect importers (depth 2), exact', impact.indirect.map(importer), cap(IMPACT_LIST_CAPS.indirect)),
      section(
        'Related tests',
        impact.tests.map((t) =>
          t.match === 'exact' ? `${t.path} [exact]${via(t.via)}` : `${t.path} [possible: same name, no import found]`
        ),
        cap(IMPACT_LIST_CAPS.tests)
      )
    );
    if (symbol) {
      parts.push(
        section(
          `Other files with the name "${symbol}", possible (may be an unrelated symbol)`,
          impact.mentions.map((m) => `${m.path}:${m.line}`),
          cap(IMPACT_LIST_CAPS.mentions)
        )
      );
    }
    parts.push('Path aliases (e.g. tsconfig "paths") are not followed: use grep to rule out other uses.');
    return parts.join('\n\n');
  };
  let text = render(1);
  for (let divide = 2; text.length > IMPACT_MAX_CHARS && divide <= 32; divide *= 2) text = render(divide);
  return text.length > IMPACT_MAX_CHARS ? `${text.slice(0, IMPACT_MAX_CHARS - 4)}\n...` : text;
}
