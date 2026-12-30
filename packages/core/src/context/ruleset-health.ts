/**
 * Pure and filesystem-backed repository health check for the deterministic
 * managed ruleset engine. Replaces marker-only status for managed repos.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  findLeftoverGlossaryNotes,
  validateGlossaryHygiene,
} from './glossary-hygiene.js';
import type { RulesetSyncPlan } from './ruleset-engine.js';
import { DEFAULT_CLAUDE_SETTINGS } from './ruleset-sections.js';
import {
  DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS,
  PROJECT_INSTRUCTION_FILES,
} from './system-prompts.js';

export type RulesetHealthStatus = 'pass' | 'warn' | 'fail';

export type RulesetHealthCheckId =
  | 'managed-blocks'
  | 'claude-import'
  | 'claude-settings'
  | 'glossary'
  | 'glossary-hygiene'
  | 'glossary-notes'
  | 'git-branch-remote'
  | 'instruction-budget';

export interface RulesetHealthCheck {
  id: RulesetHealthCheckId;
  label: string;
  status: RulesetHealthStatus;
  detail: string;
  /** True when the managed ruleset engine can repair this issue automatically. */
  fixable: boolean;
}

export interface RulesetHealthReport {
  status: RulesetHealthStatus;
  checks: RulesetHealthCheck[];
  counts: {
    pass: number;
    warn: number;
    fail: number;
  };
  instructionChars: number;
  instructionLimit: number;
}

export interface RulesetHealthGitInfo {
  isGitRepo: boolean;
  hasWorkBranch: boolean;
  hasRemote: boolean;
  currentBranch?: string | null;
}

export interface RulesetHealthInput {
  plan: RulesetSyncPlan;
  claudeMdRaw: string | null;
  claudeSettingsRaw: string | null;
  glossaryExists: boolean;
  glossaryRaw?: string | null;
  glossaryNotes?: string[];
  currentBranch?: string | null;
  instructionChars: number;
  instructionLimit?: number;
  git: RulesetHealthGitInfo;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function worstStatus(checks: RulesetHealthCheck[]): RulesetHealthStatus {
  if (checks.some((c) => c.status === 'fail')) return 'fail';
  if (checks.some((c) => c.status === 'warn')) return 'warn';
  return 'pass';
}

function checkManagedBlocks(plan: RulesetSyncPlan): RulesetHealthCheck {
  const agentsFile = plan.files.find((f) => f.path === 'AGENTS.md');
  if (agentsFile?.action === 'conflict') {
    return {
      id: 'managed-blocks',
      label: 'AGENTS.md managed blocks',
      status: 'fail',
      detail: agentsFile.conflictReason ?? 'Managed block markers in AGENTS.md have a conflict.',
      fixable: false,
    };
  }

  const { missing, outdated, editedLocally, current } = plan.summary.blocks;
  if (missing > 0 || outdated > 0) {
    const parts: string[] = [];
    if (missing > 0) parts.push(`${missing} missing`);
    if (outdated > 0) parts.push(`${outdated} outdated`);
    if (editedLocally > 0) parts.push(`${editedLocally} edited locally`);
    return {
      id: 'managed-blocks',
      label: 'AGENTS.md managed blocks',
      status: 'fail',
      detail: `${parts.join(', ')}.`,
      fixable: true,
    };
  }

  if (editedLocally > 0) {
    return {
      id: 'managed-blocks',
      label: 'AGENTS.md managed blocks',
      status: 'warn',
      detail: `${editedLocally} block${editedLocally === 1 ? '' : 's'} edited locally (hash mismatch).`,
      fixable: true,
    };
  }

  return {
    id: 'managed-blocks',
    label: 'AGENTS.md managed blocks',
    status: 'pass',
    detail: `All ${current} managed block${current === 1 ? '' : 's'} match expected hashes.`,
    fixable: false,
  };
}

function checkClaudeImport(claudeMdRaw: string | null): RulesetHealthCheck {
  if (claudeMdRaw === null) {
    return {
      id: 'claude-import',
      label: 'CLAUDE.md imports AGENTS.md',
      status: 'fail',
      detail: 'CLAUDE.md is missing.',
      fixable: true,
    };
  }
  const lf = claudeMdRaw.replace(/\r\n/g, '\n');
  if (!/^[ \t]*@AGENTS\.md[ \t]*$/m.test(lf)) {
    return {
      id: 'claude-import',
      label: 'CLAUDE.md imports AGENTS.md',
      status: 'fail',
      detail: 'CLAUDE.md does not contain @AGENTS.md.',
      fixable: true,
    };
  }
  return {
    id: 'claude-import',
    label: 'CLAUDE.md imports AGENTS.md',
    status: 'pass',
    detail: 'CLAUDE.md imports @AGENTS.md.',
    fixable: false,
  };
}

function checkClaudeSettings(
  claudeSettingsRaw: string | null,
  extraDenyPaths: readonly string[]
): RulesetHealthCheck {
  if (claudeSettingsRaw === null || !claudeSettingsRaw.trim()) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: '.claude/settings.json is missing or empty.',
      fixable: true,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(claudeSettingsRaw);
  } catch (err) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      fixable: false,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: 'Expected a JSON object.',
      fixable: false,
    };
  }

  if ('env' in parsed && parsed.env !== undefined && !isPlainObject(parsed.env)) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: '"env" must be a JSON object.',
      fixable: false,
    };
  }
  if (
    'permissions' in parsed &&
    parsed.permissions !== undefined &&
    !isPlainObject(parsed.permissions)
  ) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: '"permissions" must be a JSON object.',
      fixable: false,
    };
  }
  const perms = isPlainObject(parsed.permissions) ? parsed.permissions : undefined;
  if (perms && 'deny' in perms && perms.deny !== undefined && !Array.isArray(perms.deny)) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: '"permissions.deny" must be an array.',
      fixable: false,
    };
  }

  const env = isPlainObject(parsed.env) ? parsed.env : {};
  const missingEnv: string[] = [];
  const alteredLimits: string[] = [];
  for (const [key, expected] of Object.entries(DEFAULT_CLAUDE_SETTINGS.env)) {
    if (!(key in env)) {
      missingEnv.push(key);
      continue;
    }
    const rawVal = env[key];
    const numVal = typeof rawVal === 'string' || typeof rawVal === 'number' ? Number(rawVal) : NaN;
    const expectedNum = Number(expected);
    if (!Number.isFinite(numVal) || numVal <= 0 || numVal > expectedNum) {
      alteredLimits.push(`${key}=${String(rawVal)}`);
    }
  }

  const requiredDeny = [...new Set([...DEFAULT_CLAUDE_SETTINGS.permissions.deny, ...extraDenyPaths])];
  const existingDeny = new Set(
    Array.isArray(perms?.deny) ? perms.deny.filter((v): v is string => typeof v === 'string') : []
  );
  const missingDeny = requiredDeny.filter((rule) => !existingDeny.has(rule));

  if (missingEnv.length > 0 || missingDeny.length > 0) {
    const parts: string[] = [];
    if (missingEnv.length > 0) parts.push(`missing env: ${missingEnv.join(', ')}`);
    if (missingDeny.length > 0) {
      parts.push(`${missingDeny.length} missing deny rule${missingDeny.length === 1 ? '' : 's'}`);
    }
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'fail',
      detail: parts.join('; ') + '.',
      fixable: true,
    };
  }

  if (alteredLimits.length > 0) {
    return {
      id: 'claude-settings',
      label: '.claude/settings.json limits',
      status: 'warn',
      detail: `Custom limit${alteredLimits.length === 1 ? '' : 's'} above default: ${alteredLimits.join(', ')}.`,
      fixable: false,
    };
  }

  return {
    id: 'claude-settings',
    label: '.claude/settings.json limits',
    status: 'pass',
    detail: 'Valid JSON with expected output limits and deny rules.',
    fixable: false,
  };
}

function checkGlossary(glossaryExists: boolean): RulesetHealthCheck {
  if (!glossaryExists) {
    return {
      id: 'glossary',
      label: 'GLOSSARY.md present',
      status: 'fail',
      detail: 'GLOSSARY.md is missing.',
      fixable: true,
    };
  }
  return {
    id: 'glossary',
    label: 'GLOSSARY.md present',
    status: 'pass',
    detail: 'GLOSSARY.md is present.',
    fixable: false,
  };
}

function checkGitBranchAndRemote(git: RulesetHealthGitInfo, workBranch: string): RulesetHealthCheck {
  if (!git.isGitRepo) {
    return {
      id: 'git-branch-remote',
      label: 'Work branch and remote',
      status: 'warn',
      detail: 'Not a git repository.',
      fixable: false,
    };
  }
  if (!git.hasWorkBranch && !git.hasRemote) {
    return {
      id: 'git-branch-remote',
      label: 'Work branch and remote',
      status: 'fail',
      detail: `Branch "${workBranch}" and remote "origin" not found.`,
      fixable: false,
    };
  }
  if (!git.hasWorkBranch) {
    return {
      id: 'git-branch-remote',
      label: 'Work branch and remote',
      status: 'fail',
      detail: `Branch "${workBranch}" not found.`,
      fixable: false,
    };
  }
  if (!git.hasRemote) {
    return {
      id: 'git-branch-remote',
      label: 'Work branch and remote',
      status: 'warn',
      detail: `Branch "${workBranch}" exists, but remote "origin" is not configured.`,
      fixable: false,
    };
  }
  return {
    id: 'git-branch-remote',
    label: 'Work branch and remote',
    status: 'pass',
    detail: `Branch "${workBranch}" and remote "origin" exist.`,
    fixable: false,
  };
}

function checkInstructionBudget(instructionChars: number, instructionLimit: number): RulesetHealthCheck {
  const fmt = (n: number) => n.toLocaleString('en-US');
  if (instructionChars > instructionLimit) {
    return {
      id: 'instruction-budget',
      label: 'Instructions within local-model limit',
      status: 'warn',
      detail: `${fmt(instructionChars)} / ${fmt(instructionLimit)} chars — exceeds default local-model limit.`,
      fixable: false,
    };
  }
  return {
    id: 'instruction-budget',
    label: 'Instructions within local-model limit',
    status: 'pass',
    detail: `${fmt(instructionChars)} / ${fmt(instructionLimit)} chars.`,
    fixable: false,
  };
}

function checkGlossaryHygiene(glossaryRaw: string): RulesetHealthCheck {
  const issues = validateGlossaryHygiene(glossaryRaw);
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warn');

  if (errors.length > 0) {
    return {
      id: 'glossary-hygiene',
      label: 'GLOSSARY.md hygiene',
      status: 'fail',
      detail: `${errors.length} error${errors.length === 1 ? '' : 's'}${warnings.length > 0 ? `, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}: ${errors[0].message} (L${errors[0].line}).`,
      fixable: false,
    };
  }
  if (warnings.length > 0) {
    return {
      id: 'glossary-hygiene',
      label: 'GLOSSARY.md hygiene',
      status: 'warn',
      detail: `${warnings.length} warning${warnings.length === 1 ? '' : 's'}: ${warnings[0].message}`,
      fixable: false,
    };
  }
  return {
    id: 'glossary-hygiene',
    label: 'GLOSSARY.md hygiene',
    status: 'pass',
    detail: 'GLOSSARY.md index and dependency lists are clean.',
    fixable: false,
  };
}

function checkGlossaryNotes(
  glossaryNotes: string[],
  currentBranch: string | null | undefined,
  workBranch: string
): RulesetHealthCheck | null {
  if (glossaryNotes.length === 0) return null;
  if (currentBranch && currentBranch.startsWith('agenticdeck-chain/')) return null;

  const isWorkBranch = Boolean(currentBranch && currentBranch === workBranch);
  return {
    id: 'glossary-notes',
    label: 'Leftover glossary notes',
    status: isWorkBranch ? 'fail' : 'warn',
    detail: `${glossaryNotes.length} leftover note${glossaryNotes.length === 1 ? '' : 's'} in docs/glossary-notes/: ${glossaryNotes.join(', ')}.`,
    fixable: false,
  };
}

/** Pure evaluator producing a repo ruleset health report from already-read inputs. */
export function evaluateRepoRulesetHealth(input: RulesetHealthInput): RulesetHealthReport {
  const instructionLimit = input.instructionLimit ?? DEFAULT_MAX_PROJECT_INSTRUCTION_CHARS;
  const workBranch = input.plan.config.branches.work;
  const checks: RulesetHealthCheck[] = [
    checkManagedBlocks(input.plan),
    checkClaudeImport(input.claudeMdRaw),
    checkClaudeSettings(input.claudeSettingsRaw, input.plan.config.claudeDenyPaths),
    checkGlossary(input.glossaryExists),
    checkGitBranchAndRemote(input.git, workBranch),
    checkInstructionBudget(input.instructionChars, instructionLimit),
  ];

  if (typeof input.glossaryRaw === 'string') {
    checks.push(checkGlossaryHygiene(input.glossaryRaw));
  }
  if (input.glossaryNotes && input.glossaryNotes.length > 0) {
    const notesCheck = checkGlossaryNotes(
      input.glossaryNotes,
      input.currentBranch ?? input.git.currentBranch,
      workBranch
    );
    if (notesCheck) checks.push(notesCheck);
  }

  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.status]++;

  return {
    status: worstStatus(checks),
    checks,
    counts,
    instructionChars: input.instructionChars,
    instructionLimit,
  };
}

async function readTextIfExists(cwd: string, relPosixPath: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(cwd, ...relPosixPath.split('/')), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/** Counts combined project instruction characters (deduping identical file contents). */
export async function countProjectInstructionChars(cwd: string): Promise<number> {
  const seen = new Set<string>();
  let total = 0;
  for (const relPath of PROJECT_INSTRUCTION_FILES) {
    const content = await readTextIfExists(cwd, relPath);
    if (!content) continue;
    const trimmed = content.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    total += trimmed.length;
  }
  return total;
}

/** Computes the full read-only health check for a managed ruleset plan. */
export async function computeRepoRulesetHealth(
  plan: RulesetSyncPlan,
  git: RulesetHealthGitInfo
): Promise<RulesetHealthReport> {
  const [claudeMdRaw, claudeSettingsRaw, glossaryRaw, glossaryNotes, instructionChars] =
    await Promise.all([
      readTextIfExists(plan.cwd, 'CLAUDE.md'),
      readTextIfExists(plan.cwd, '.claude/settings.json'),
      readTextIfExists(plan.cwd, 'GLOSSARY.md'),
      findLeftoverGlossaryNotes(plan.cwd),
      countProjectInstructionChars(plan.cwd),
    ]);

  return evaluateRepoRulesetHealth({
    plan,
    claudeMdRaw,
    claudeSettingsRaw,
    glossaryExists: glossaryRaw !== null,
    glossaryRaw,
    glossaryNotes,
    currentBranch: git.currentBranch ?? null,
    instructionChars,
    git,
  });
}
