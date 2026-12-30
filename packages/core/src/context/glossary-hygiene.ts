/**
 * Compact index generator and automated hygiene checks for `GLOSSARY.md`
 * and `docs/glossary-notes/`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export const GLOSSARY_INDEX_START = '<!-- glossary-index:start -->';
export const GLOSSARY_INDEX_END = '<!-- glossary-index:end -->';
export const DEFAULT_GLOSSARY_MAX_LINES = 2000;

export interface GlossaryEntry {
  section: string;
  title: string;
  /** 1-indexed line number of the `### ` heading. */
  line: number;
  /** 1-indexed last non-blank, non-separator line of the entry. */
  endLine: number;
}

export interface GlossaryHygieneIssue {
  severity: 'error' | 'warn';
  /** 1-indexed line number. */
  line: number;
  message: string;
}

export interface ValidateGlossaryHygieneOptions {
  maxLines?: number;
}

const SKIP_SECTION_PATTERNS = [
  /^how to use this file\b/i,
  /^architecture in one minute\b/i,
  /^compatibility rules\b/i,
];

const FENCE_RE = /^(`{3,}|~{3,})/;
const H2_RE = /^##\s+(.+?)\s*$/;
const H3_RE = /^###\s+(.+?)\s*$/;
const LIST_FIELD_RE = /^-\s+\*\*(Depends on|Used by):\*?\*\s*(.*)$/;
const DIRECT_NESTED_BULLET_RE = /^  -\s+(.*)$/;
const SUB_BULLET_RE = /^ {4,}-\s+/;

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function applyEol(text: string, eol: '\r\n' | '\n'): string {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

function isSkippedSection(section: string): boolean {
  return SKIP_SECTION_PATTERNS.some((re) => re.test(section.trim()));
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').trim();
}

function sortKey(bulletText: string): string {
  return bulletText.replace(/[*`]/g, '').trim().toLowerCase();
}

/**
 * Extracts feature entries (`### ` headings grouped under `## ` sections) from
 * `GLOSSARY.md`. Skips fenced code blocks and meta sections ("How to use this
 * file", "Architecture in one minute", "Compatibility rules").
 */
export function extractGlossaryEntries(markdown: string): GlossaryEntry[] {
  const lines = normalizeLf(markdown).split('\n');
  const entries: GlossaryEntry[] = [];

  let activeFence: string | null = null;
  let currentSection = '';
  let currentEntry: { section: string; title: string; line: number } | null = null;

  const flushEntry = (rawEndIdx: number) => {
    if (!currentEntry) return;
    let endIdx = rawEndIdx;
    while (endIdx > currentEntry.line - 1) {
      const trimmed = lines[endIdx]?.trim() ?? '';
      if (trimmed === '' || /^-{3,}$/.test(trimmed)) {
        endIdx--;
        continue;
      }
      break;
    }
    entries.push({
      ...currentEntry,
      endLine: Math.max(currentEntry.line, endIdx + 1),
    });
    currentEntry = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;

    if (line === GLOSSARY_INDEX_START) {
      while (i < lines.length && lines[i] !== GLOSSARY_INDEX_END) i++;
      continue;
    }

    const h2Match = line.match(H2_RE);
    if (h2Match) {
      flushEntry(i - 1);
      currentSection = h2Match[1].trim();
      continue;
    }

    const h3Match = line.match(H3_RE);
    if (h3Match) {
      flushEntry(i - 1);
      if (currentSection && !isSkippedSection(currentSection)) {
        currentEntry = {
          section: currentSection,
          title: h3Match[1].trim(),
          line: i + 1,
        };
      }
    }
  }

  flushEntry(lines.length - 1);
  return entries;
}

/**
 * Renders a compact markdown index table wrapped in `GLOSSARY_INDEX_START` and
 * `GLOSSARY_INDEX_END` so agents can jump directly to any feature's line range.
 */
export function renderGlossaryIndex(markdown: string): string {
  const entries = extractGlossaryEntries(markdown);
  const rows = entries.map(
    (e) =>
      `| ${escapeTableCell(e.title)} | ${escapeTableCell(e.section)} | L${e.line}-L${e.endLine} |`
  );
  return [
    GLOSSARY_INDEX_START,
    '## Quick index',
    '',
    '| Feature | Section | Lines |',
    '| --- | --- | --- |',
    ...rows,
    GLOSSARY_INDEX_END,
  ].join('\n');
}

function findIndexBlockBounds(lines: string[]): { startIdx: number; endIdx: number } {
  const startIdx = lines.findIndex((l) => l.trim() === GLOSSARY_INDEX_START);
  const endIdx = lines.findIndex((l) => l.trim() === GLOSSARY_INDEX_END);
  return { startIdx, endIdx };
}

function replaceOrInsertIndex(lf: string, block: string): string {
  const lines = lf.split('\n');
  const { startIdx, endIdx } = findIndexBlockBounds(lines);

  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = lines.slice(0, startIdx);
    const after = lines.slice(endIdx + 1);
    return [...before, ...block.split('\n'), ...after].join('\n');
  }

  // Insert immediately before the first `---` or feature `## ` section after
  // `## Architecture in one minute`.
  const archIdx = lines.findIndex((l) => /^##\s+architecture in one minute\b/i.test(l));
  let insertIdx = -1;
  if (archIdx !== -1) {
    for (let i = archIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^-{3,}$/.test(trimmed)) {
        insertIdx = i;
        break;
      }
      const h2 = lines[i].match(H2_RE);
      if (h2 && !isSkippedSection(h2[1])) {
        insertIdx = i;
        break;
      }
    }
  } else {
    insertIdx = lines.findIndex((l) => {
      const h2 = l.match(H2_RE);
      return Boolean(h2 && !isSkippedSection(h2[1]));
    });
  }

  if (insertIdx === -1) {
    const sep = lf.endsWith('\n') ? '\n' : '\n\n';
    return `${lf}${sep}${block}\n`;
  }

  const before = lines.slice(0, insertIdx);
  const after = lines.slice(insertIdx);
  while (before.length > 0 && before[before.length - 1].trim() === '') {
    before.pop();
  }
  return [...before, '', ...block.split('\n'), '', ...after].join('\n');
}

/**
 * Inserts or replaces the compact index block in `GLOSSARY.md` and computes
 * line numbers against the final post-insertion layout.
 */
export function applyGlossaryIndex(markdown: string): string {
  const eol = detectEol(markdown);
  let current = normalizeLf(markdown);

  // Iterate to a fixed point so printed line ranges reflect the final layout.
  for (let pass = 0; pass < 3; pass++) {
    const block = renderGlossaryIndex(current);
    const next = replaceOrInsertIndex(current, block);
    if (next === current) break;
    current = next;
  }

  return applyEol(current, eol);
}

/**
 * Validates `GLOSSARY.md` formatting hygiene:
 * - `- **Depends on:**` / `- **Used by:**` must use nested `  - ` bullets
 *   (no inline comma-separated lists; whole-list remarks are allowed when
 *   nested bullets follow) in alphabetical order ignoring `*` and backticks.
 * - Warns if the compact index block is missing or stale.
 * - Warns if the file exceeds `maxLines` (default 2000).
 */
export function validateGlossaryHygiene(
  markdown: string,
  opts?: ValidateGlossaryHygieneOptions
): GlossaryHygieneIssue[] {
  const maxLines = opts?.maxLines ?? DEFAULT_GLOSSARY_MAX_LINES;
  const lf = normalizeLf(markdown);
  const lines = lf.split('\n');
  const issues: GlossaryHygieneIssue[] = [];

  // Compact index checks
  const { startIdx, endIdx } = findIndexBlockBounds(lines);
  if (startIdx === -1 && endIdx === -1) {
    issues.push({
      severity: 'warn',
      line: 1,
      message: 'Compact index block is missing (run `pnpm run check:hygiene -- --write-index`).',
    });
  } else if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    const badLine = (startIdx !== -1 ? startIdx : endIdx) + 1;
    issues.push({
      severity: 'error',
      line: badLine,
      message: 'Malformed compact index block markers in GLOSSARY.md.',
    });
  } else {
    const actualBlock = lines.slice(startIdx, endIdx + 1).join('\n');
    const expectedBlock = renderGlossaryIndex(lf);
    if (actualBlock !== expectedBlock) {
      issues.push({
        severity: 'warn',
        line: startIdx + 1,
        message: 'Compact index block is stale (run `pnpm run check:hygiene -- --write-index`).',
      });
    }
  }

  // Dependency list formatting & sort order checks
  let activeFence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;

    if (line.trim() === GLOSSARY_INDEX_START) {
      while (i < lines.length && lines[i].trim() !== GLOSSARY_INDEX_END) i++;
      continue;
    }

    const fieldMatch = line.match(LIST_FIELD_RE);
    if (!fieldMatch) continue;

    const fieldName = fieldMatch[1];
    const trailing = fieldMatch[2].trim();
    const fieldLineNum = i + 1;

    const directBullets: Array<{ line: number; text: string; key: string }> = [];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      const bulletMatch = next.match(DIRECT_NESTED_BULLET_RE);
      if (bulletMatch) {
        const text = bulletMatch[1].trim();
        directBullets.push({ line: j + 1, text, key: sortKey(text) });
        j++;
        continue;
      }
      if (SUB_BULLET_RE.test(next) || (next.startsWith('    ') && next.trim() !== '')) {
        j++;
        continue;
      }
      break;
    }

    if (trailing && directBullets.length === 0 && trailing.includes(',')) {
      issues.push({
        severity: 'error',
        line: fieldLineNum,
        message: `"${fieldName}" uses an inline comma-separated list; use nested "  - " bullets instead.`,
      });
    }

    for (let k = 1; k < directBullets.length; k++) {
      const prev = directBullets[k - 1];
      const curr = directBullets[k];
      if (curr.key.localeCompare(prev.key, 'en', { sensitivity: 'base' }) < 0) {
        issues.push({
          severity: 'error',
          line: curr.line,
          message: `"${fieldName}" entries are out of alphabetical order: "${curr.text}" should come before "${prev.text}".`,
        });
      }
    }

    i = j - 1;
  }

  // Size limit warning
  if (lines.length > maxLines) {
    issues.push({
      severity: 'warn',
      line: lines.length,
      message: `GLOSSARY.md has ${lines.length} lines (limit ${maxLines}).`,
    });
  }

  return issues;
}

/**
 * Returns sorted `.md` filenames found in `docs/glossary-notes/`.
 * Returns `[]` if the directory does not exist.
 */
export async function findLeftoverGlossaryNotes(cwd: string): Promise<string[]> {
  const dir = path.join(cwd, 'docs', 'glossary-notes');
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
  return entries.filter((name) => name.endsWith('.md')).sort((a, b) => a.localeCompare(b));
}
