import fs from 'node:fs/promises';
import path from 'node:path';
import { pathMatches, toWorkspaceRelative } from '../permissions/permission-rules.js';

/**
 * Path-scoped project rules (`.localcode/rules/*.md` and `.claude/rules/*.md`)
 * using YAML frontmatter `paths:` globs (same convention as Claude Code).
 *
 * Rules are loaded lazily: when a local model reads or edits a matching file for
 * the first time in a turn, the rule body is appended once to that tool result
 * (bounded by per-rule and per-turn character caps) so the global preamble and
 * earlier KV-cache prefix stay untouched.
 */

export const LOCALCODE_RULES_DIR = '.localcode/rules';
export const CLAUDE_RULES_DIR = '.claude/rules';
export const MAX_PATH_RULE_CHARS = 2_000;
export const MAX_TOTAL_PATH_RULES_CHARS = 6_000;

const MAX_RULE_BYTES = 64 * 1024;
const MAX_RULES = 50;
const MAX_BRACE_EXPANSIONS = 32;

export type PathRuleSource = 'localcode' | 'claude';

export interface PathRule {
  /** Path relative to the rules directory with forward slashes (e.g. `api.md` or `web/ui.md`). */
  name: string;
  /** Workspace-relative path of the rule file (e.g. `.claude/rules/api.md`). */
  file: string;
  source: PathRuleSource;
  /** Normalized glob patterns from YAML frontmatter `paths:`. */
  paths: string[];
  /** Markdown rule body without frontmatter (trimmed). */
  body: string;
}

function stripInlineComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Splits a YAML inline flow array body (inside `[...]`) on commas outside quotes and braces. */
function splitFlowArray(inner: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        buf += inner[++i];
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (ch === '{') {
      braceDepth++;
      buf += ch;
    } else if (ch === '}') {
      if (braceDepth > 0) braceDepth--;
      buf += ch;
    } else if (ch === ',' && braceDepth === 0) {
      const item = unquote(buf);
      if (item) parts.push(item);
      buf = '';
    } else {
      buf += ch;
    }
  }
  const last = unquote(buf);
  if (last) parts.push(last);
  return parts;
}

function normalizeGlob(pattern: string): string {
  let p = pattern.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  return p;
}

/**
 * Parses YAML frontmatter `paths:` globs from a rule markdown file.
 * Supports block lists (`paths:` followed by `- "..."` lines), inline flow
 * arrays (`paths: ["...", "..."]`), and single string values.
 */
export function parsePathRuleFile(text: string): { paths: string[]; body: string } {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n([\s\S]*))?$/.exec(normalized);
  if (!match) return { paths: [], body: normalized.trim() };

  const frontmatter = match[1];
  const body = (match[2] ?? '').trim();
  const paths: string[] = [];
  const lines = frontmatter.split('\n');
  let inPathsList = false;

  for (const rawLine of lines) {
    const keyMatch = /^([\w-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (keyMatch) {
      const key = keyMatch[1].toLowerCase();
      if (key !== 'paths') {
        inPathsList = false;
        continue;
      }
      const value = stripInlineComment(keyMatch[2]);
      if (!value) {
        inPathsList = true;
      } else if (value.startsWith('[') && value.endsWith(']')) {
        inPathsList = false;
        for (const item of splitFlowArray(value.slice(1, -1))) {
          const g = normalizeGlob(item);
          if (g) paths.push(g);
        }
      } else {
        inPathsList = false;
        const g = normalizeGlob(unquote(value));
        if (g) paths.push(g);
      }
      continue;
    }

    if (inPathsList) {
      const itemMatch = /^\s*-\s+(.+)$/.exec(rawLine);
      if (itemMatch) {
        const g = normalizeGlob(unquote(stripInlineComment(itemMatch[1])));
        if (g) paths.push(g);
      } else if (rawLine.trim() && !rawLine.trim().startsWith('#')) {
        inPathsList = false;
      }
    }
  }

  return { paths, body };
}

/** Expands simple `{a,b}` brace groups in a glob pattern, capped to prevent blowups. */
function expandBraces(pattern: string): string[] {
  const results: string[] = [pattern];
  let i = 0;
  while (i < results.length && results.length < MAX_BRACE_EXPANSIONS) {
    const current = results[i];
    const open = current.indexOf('{');
    if (open === -1) {
      i++;
      continue;
    }
    let depth = 0;
    let close = -1;
    for (let j = open; j < current.length; j++) {
      if (current[j] === '{') depth++;
      else if (current[j] === '}') {
        depth--;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close === -1) {
      i++;
      continue;
    }
    const prefix = current.slice(0, open);
    const suffix = current.slice(close + 1);
    const body = current.slice(open + 1, close);
    const alternatives: string[] = [];
    let buf = '';
    let innerDepth = 0;
    for (let j = 0; j < body.length; j++) {
      const ch = body[j];
      if (ch === '{') {
        innerDepth++;
        buf += ch;
      } else if (ch === '}') {
        innerDepth--;
        buf += ch;
      } else if (ch === ',' && innerDepth === 0) {
        alternatives.push(buf);
        buf = '';
      } else {
        buf += ch;
      }
    }
    alternatives.push(buf);

    results.splice(i, 1);
    for (const alt of alternatives) {
      if (results.length >= MAX_BRACE_EXPANSIONS) break;
      results.push(`${prefix}${alt}${suffix}`);
    }
  }
  return results;
}

function globMatchesPath(pattern: string, relPath: string): boolean {
  const normalizedPath = normalizeGlob(relPath);
  if (!normalizedPath) return false;
  return expandBraces(normalizeGlob(pattern)).some((p) => pathMatches(p, normalizedPath));
}

export function matchPathRules(rules: PathRule[], relPath: string): PathRule[] {
  return rules.filter((rule) => rule.paths.some((pattern) => globMatchesPath(pattern, relPath)));
}

async function walkMarkdownFiles(dir: string, relBase = ''): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files: string[] = [];
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkMarkdownFiles(full, rel)));
    } else if (entry.name.endsWith('.md')) {
      files.push(rel);
    }
  }
  return files;
}

async function collectRules(
  workspacePath: string,
  dir: string,
  source: PathRuleSource,
  out: Map<string, PathRule>
): Promise<void> {
  const relFiles = await walkMarkdownFiles(path.join(workspacePath, dir));
  for (const rel of relFiles) {
    if (out.size >= MAX_RULES) return;
    if (out.has(rel)) continue;
    const full = path.join(workspacePath, dir, rel);
    let text: string;
    try {
      const stat = await fs.stat(full);
      if (!stat.isFile() || stat.size > MAX_RULE_BYTES) continue;
      text = await fs.readFile(full, 'utf8');
    } catch {
      continue;
    }
    const { paths, body } = parsePathRuleFile(text);
    // Only path-scoped rules (with non-empty `paths:` frontmatter) are loaded lazily
    if (paths.length === 0 || !body) continue;
    out.set(rel, {
      name: rel,
      file: `${dir}/${rel}`,
      source,
      paths,
      body,
    });
  }
}

/**
 * Loads path-scoped markdown rules from `.localcode/rules/` and `.claude/rules/`.
 * A `.localcode/rules/` entry wins over a `.claude/rules/` entry with the same relative name.
 */
export async function loadPathRules(workspacePath: string): Promise<PathRule[]> {
  const found = new Map<string, PathRule>();
  await collectRules(workspacePath, LOCALCODE_RULES_DIR, 'localcode', found);
  await collectRules(workspacePath, CLAUDE_RULES_DIR, 'claude', found);
  return [...found.values()].sort((a, b) => a.file.localeCompare(b.file));
}

function formatRuleSection(rule: PathRule, budget: number): string | null {
  const header = `[Path Rule: ${rule.file}]`;
  const minUseful = header.length + 32;
  if (budget < minUseful) return null;

  const full = `${header}\n${rule.body}`;
  if (full.length <= budget) return full;

  const suffix = `\n... [truncated; read ${rule.file} for full rule]`;
  const bodyBudget = budget - header.length - 1 - suffix.length;
  if (bodyBudget <= 0) return null;
  return `${header}\n${rule.body.slice(0, bodyBudget).trimEnd()}${suffix}`;
}

/**
 * Tracks which path-scoped rules have already been appended during a single turn
 * so each matching rule is injected at most once and stays within per-rule and total caps.
 */
export class PathRuleTracker {
  private readonly injected = new Set<string>();
  private usedChars = 0;

  constructor(
    private readonly rules: PathRule[],
    private readonly workspacePath: string,
    private readonly maxRuleChars = MAX_PATH_RULE_CHARS,
    private readonly maxTotalChars = MAX_TOTAL_PATH_RULES_CHARS
  ) {}

  matchForFile(filePath: string): string | null {
    if (this.rules.length === 0 || this.usedChars >= this.maxTotalChars) return null;
    const relPath = toWorkspaceRelative(this.workspacePath, filePath);
    if (!relPath || relPath === '.') return null;

    const matching = matchPathRules(this.rules, relPath).filter((r) => !this.injected.has(r.file));
    if (matching.length === 0) return null;

    const sections: string[] = [];
    for (const rule of matching) {
      const sepCost = sections.length > 0 ? 2 : 0;
      const remaining = this.maxTotalChars - this.usedChars - sepCost;
      const ruleBudget = Math.min(this.maxRuleChars, remaining);
      const section = formatRuleSection(rule, ruleBudget);
      if (!section) break;
      this.injected.add(rule.file);
      this.usedChars += sepCost + section.length;
      sections.push(section);
    }

    return sections.length > 0 ? sections.join('\n\n') : null;
  }
}
