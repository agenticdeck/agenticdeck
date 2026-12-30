import path from 'node:path';
import type { PermissionRule, PermissionRuleKind } from '../types/index.js';
import {
  claudeBaselineDisallowedTools,
  matchBaselineCommandDeny,
  matchBaselinePathDeny,
} from './baseline-safety.js';

/**
 * Per-workspace allow / deny rules on top of the three approval modes.
 *
 * - `command` rules match the full shell command (`run_command`, `manage_process start`, Claude's
 *   `Bash`). `*` matches any text, so `pnpm test*` allows every `pnpm test ...` command.
 * - `path` rules match a workspace-relative path with forward slashes. `*` stays inside one folder,
 *   `**` crosses folders, and a plain folder (`secrets` or `secrets/`) covers everything inside it.
 *
 * Deny wins over allow. A call is auto-allowed only when every command / path it touches is allowed.
 */

export interface ToolTargets {
  commands: string[];
  paths: string[];
}

export type PermissionVerdict =
  | { verdict: 'deny'; rule: PermissionRule }
  | { verdict: 'allow'; rules: PermissionRule[] }
  | { verdict: 'none' };

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Commands and paths a tool call touches, for local tools and Claude Code's own tools. */
export function toolTargets(toolName: string, args: Record<string, unknown>): ToolTargets {
  const commands: string[] = [];
  const paths: string[] = [];
  const push = (list: string[], v: unknown) => {
    const s = str(v);
    if (s) list.push(s);
  };
  switch (toolName) {
    // Local-model tools
    case 'run_command':
      push(commands, args.command);
      break;
    case 'manage_process':
      if (args.action === 'start') push(commands, args.command);
      break;
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_dir':
    case 'diagnostics':
    case 'code_impact':
    case 'lsp_symbols':
    case 'lsp_definition':
    case 'lsp_references':
      push(paths, args.path);
      break;
    case 'grep':
    case 'glob':
      paths.push(str(args.path) ?? '.');
      break;
    // Claude Code tools
    case 'Bash':
      push(commands, args.command);
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      push(paths, args.file_path);
      break;
    case 'NotebookEdit':
      push(paths, args.notebook_path);
      break;
    case 'Glob':
    case 'Grep':
    case 'LS':
      push(paths, args.path);
      break;
    default:
      break;
  }
  return { commands, paths };
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

/** Workspace-relative, forward-slash path; null when it is outside the workspace. */
export function toWorkspaceRelative(workspacePath: string, inputPath: string): string | null {
  const root = path.resolve(workspacePath);
  const abs = path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(root, inputPath);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/') || '.';
}

function normalizePathPattern(pattern: string): string {
  let p = pattern.trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  if (p.length > 1 && p.endsWith('/')) p = `${p}**`;
  return p || '.';
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
}

export function commandMatches(pattern: string, command: string): boolean {
  const p = normalizeCommand(pattern);
  if (!p) return false;
  const re = new RegExp(`^${p.split('*').map((part) => escapeRegex(part)).join('[\\s\\S]*')}$`);
  return re.test(normalizeCommand(command));
}

/** `relPath` must already be workspace-relative with forward slashes. */
export function pathMatches(pattern: string, relPath: string): boolean {
  const p = normalizePathPattern(pattern);
  if (p === '.' || p === '**') return true;
  // A pattern without wildcards also covers everything inside that folder
  if (!p.includes('*')) return relPath === p || relPath.startsWith(`${p}/`);
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else {
      re += escapeRegex(ch);
    }
  }
  return new RegExp(`^${re}$`).test(relPath);
}

function ruleMatches(rule: PermissionRule, kind: PermissionRuleKind, target: string): boolean {
  if (rule.kind !== kind) return false;
  return kind === 'command' ? commandMatches(rule.pattern, target) : pathMatches(rule.pattern, target);
}

export interface EvaluatePermissionOptions {
  /** Enable built-in baseline safety deny rules (default: true). */
  baselineSafety?: boolean;
  /** Override user home directory for baseline path matching (for tests). */
  homeDir?: string;
  /** Override LOCAL_CODE_HOME directory for baseline path matching (for tests). */
  localCodeHome?: string;
}

/** Decides a tool call against the workspace's rules and built-in baseline safety rules. Paths outside the workspace never auto-allow. */
export function evaluatePermission(
  rules: PermissionRule[] | undefined,
  toolName: string,
  args: Record<string, unknown>,
  workspacePath: string,
  options: EvaluatePermissionOptions = {}
): PermissionVerdict {
  const baselineEnabled = options.baselineSafety !== false;
  const hasRules = Boolean(rules && rules.length > 0);
  if (!hasRules && !baselineEnabled) return { verdict: 'none' };

  const targets = toolTargets(toolName, args);
  const items: Array<{ kind: PermissionRuleKind; value: string | null; raw: string }> = [
    ...targets.commands.map((c) => ({ kind: 'command' as const, value: c, raw: c })),
    ...targets.paths.map((p) => ({ kind: 'path' as const, value: toWorkspaceRelative(workspacePath, p), raw: p })),
  ];
  if (items.length === 0) return { verdict: 'none' };

  for (const item of items) {
    if (hasRules && item.value !== null) {
      const deny = rules!.find((r) => r.action === 'deny' && ruleMatches(r, item.kind, item.value as string));
      if (deny) return { verdict: 'deny', rule: deny };
    }
    if (baselineEnabled) {
      const baselineDeny =
        item.kind === 'command'
          ? matchBaselineCommandDeny(item.raw)
          : matchBaselinePathDeny(item.raw, workspacePath, {
              homeDir: options.homeDir,
              localCodeHome: options.localCodeHome,
            });
      if (baselineDeny) return { verdict: 'deny', rule: baselineDeny };
    }
  }

  if (!hasRules) return { verdict: 'none' };

  const allowed: PermissionRule[] = [];
  for (const item of items) {
    if (item.value === null) return { verdict: 'none' };
    const allow = rules!.find((r) => r.action === 'allow' && ruleMatches(r, item.kind, item.value as string));
    if (!allow) return { verdict: 'none' };
    allowed.push(allow);
  }
  return { verdict: 'allow', rules: allowed };
}

/** The rule "Always allow this" writes for a tool call: the exact command, else the exact path. */
export function suggestRuleForToolCall(
  toolName: string,
  args: Record<string, unknown>,
  workspacePath: string
): { kind: PermissionRuleKind; pattern: string } | null {
  const targets = toolTargets(toolName, args);
  if (targets.commands.length === 1 && targets.paths.length === 0) {
    return { kind: 'command', pattern: normalizeCommand(targets.commands[0]) };
  }
  if (targets.paths.length === 1 && targets.commands.length === 0) {
    const rel = toWorkspaceRelative(workspacePath, targets.paths[0]);
    if (rel && rel !== '.') return { kind: 'path', pattern: rel };
  }
  return null;
}

/** Validates and normalizes rules coming from the API; drops bad entries. */
export function sanitizePermissionRules(input: unknown): PermissionRule[] {
  if (!Array.isArray(input)) return [];
  const out: PermissionRule[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const kind = r.kind === 'command' || r.kind === 'path' ? r.kind : null;
    const action = r.action === 'allow' || r.action === 'deny' ? r.action : null;
    const pattern = typeof r.pattern === 'string' ? r.pattern.trim().slice(0, 500) : '';
    if (!kind || !action || !pattern) continue;
    const key = `${kind}\u0000${action}\u0000${pattern}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: typeof r.id === 'string' && r.id ? r.id.slice(0, 40) : `rule_${Math.random().toString(36).slice(2, 10)}`,
      kind,
      action,
      pattern,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
    });
  }
  return out;
}

/**
 * Claude Code `--disallowedTools` entries for the deny rules, so they hold even when Claude
 * doesn't ask (Auto-All / accept-edits). Command `git push*` → `Bash(git push:*)`.
 * Pass `{ baselineSafety: true }` to also include expressible built-in baseline deny rules.
 */
export function claudeDisallowedTools(
  rules: PermissionRule[] | undefined,
  options?: { baselineSafety?: boolean }
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (spec: string) => {
    if (seen.has(spec)) return;
    seen.add(spec);
    out.push(spec);
  };

  for (const rule of rules ?? []) {
    if (rule.action !== 'deny') continue;
    if (rule.kind === 'command') {
      const p = normalizeCommand(rule.pattern);
      if (p === '*') {
        add('Bash');
      } else if (p.endsWith('*') && !p.slice(0, -1).includes('*')) {
        add(`Bash(${p.slice(0, -1).trimEnd()}:*)`);
      } else if (!p.includes('*')) {
        add(`Bash(${p})`);
      }
    } else {
      const p = normalizePathPattern(rule.pattern);
      const spec = p.includes('*') ? p : `${p}/**`;
      for (const tool of ['Read', 'Edit', 'Write']) {
        add(`${tool}(./${spec})`);
        if (!p.includes('*')) add(`${tool}(./${p})`);
      }
    }
  }

  if (options?.baselineSafety) {
    for (const spec of claudeBaselineDisallowedTools()) {
      add(spec);
    }
  }

  return out;
}
