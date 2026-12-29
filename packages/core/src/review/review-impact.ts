/** Which files import the changed ones, so a review can check whether the change breaks them. */
import { getCodeGraph } from '../context/code-graph.js';
import { isTestFile } from '../context/code-impact.js';
import { runGit } from '../git/git-service.js';
import type { SessionBackend } from '../types/index.js';

/** Most importing files listed. */
export const REVIEW_IMPACT_MAX_FILES = 40;
/** Most characters of the whole list. */
export const REVIEW_IMPACT_LIMIT = 4_000;
/** For local models (small context) and Antigravity (the prompt is a command-line argument). */
export const REVIEW_SMALL_IMPACT_LIMIT = 1_500;
/** Most changed files, and names per file, on one importer's line. */
const MAX_PER_LINE = 5;

export function impactLimit(backend: SessionBackend): number {
  return backend === 'lmstudio' || backend === 'antigravity' ? REVIEW_SMALL_IMPACT_LIMIT : REVIEW_IMPACT_LIMIT;
}

/**
 * The files a unified diff touches, repository-relative: old and new paths, so renames give both.
 * shortcut: paths git quotes (non-ASCII, quotes) are skipped, unquote them if such imports matter.
 */
export function changedFiles(diff: string): Set<string> {
  const files = new Set<string>();
  let inHeader = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) inHeader = true;
    else if (line.startsWith('@@')) inHeader = false;
    if (!inHeader) continue;
    const file = /^(?:--- a\/|\+\+\+ b\/|rename (?:from|to) )([^\t]+)/.exec(line)?.[1];
    if (file) files.add(file);
  }
  return files;
}

function listed(items: string[]): string {
  const more = items.length > MAX_PER_LINE ? [`+${items.length - MAX_PER_LINE} more`] : [];
  return [...items.slice(0, MAX_PER_LINE), ...more].join(', ');
}

/**
 * One line per unchanged file that imports a changed one, from the import graph of `cwd` (the
 * reviewed checkout). Null when there are none or the graph is unavailable. Pass the whole diff,
 * not the cut one.
 */
export async function reviewImpact(cwd: string, diff: string, limit = REVIEW_IMPACT_LIMIT): Promise<string | null> {
  try {
    const changed = changedFiles(diff);
    if (changed.size === 0) return null;
    // Diff paths start at the repository, graph paths at `cwd`, which can be a folder inside it
    const prefix = (await runGit(['rev-parse', '--show-prefix'], { cwd })).stdout.trim();
    const { importers } = await getCodeGraph(cwd);

    const found = new Map<string, string[]>();
    for (const file of [...changed].sort()) {
      if (!file.startsWith(prefix)) continue;
      for (const [from, names] of importers.get(file.slice(prefix.length)) ?? []) {
        const importer = prefix + from;
        if (changed.has(importer)) continue;
        const known = names.filter((n) => n !== '*');
        const entry = known.length > 0 ? `${file} (${listed(known)})` : file;
        found.set(importer, [...(found.get(importer) ?? []), entry]);
      }
    }
    if (found.size === 0) return null;

    // Tests last: they are the first to go when the list is cut
    const lines = [...found]
      .sort(
        ([a, x], [b, y]) =>
          Number(isTestFile(a)) - Number(isTestFile(b)) || y.length - x.length || (a < b ? -1 : 1)
      )
      .map(([from, entries]) => `- ${from} imports ${listed(entries)}`);
    const notice = (count: number) => `- (+${count} more not shown: search for them)`;
    const room = limit - notice(lines.length).length;
    const kept: string[] = [];
    let used = 0;
    for (const line of lines) {
      if (kept.length === REVIEW_IMPACT_MAX_FILES || used + line.length + 1 > room) break;
      kept.push(line);
      used += line.length + 1;
    }
    if (kept.length < lines.length) kept.push(notice(lines.length - kept.length));
    return kept.join('\n');
  } catch {
    return null; // Only an aid: the review runs without it
  }
}
