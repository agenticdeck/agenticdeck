/**
 * Filesystem-backed deterministic ruleset engine: `planRulesetSync` (read-only) and
 * `applyRulesetSync` (idempotent, atomic snapshot check refusing to write if files changed).
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  applyEol,
  detectEol,
  legacyRulesetSyncStatus,
  parseLegacyRulesetMarker,
  planAgentsMd,
  planClaudeMd,
  planClaudeSettings,
  planGlossaryMd,
  type LegacyRulesetMarker,
  type RulesetBlockChoices,
  type RulesetBlockPlan,
  type RulesetFilePlan,
} from './ruleset-blocks.js';
import {
  BUILTIN_RULESET_ID,
  RULESET_CONFIG_FILE,
  findConfigSecretErrors,
  normalizeRepoRulesetConfig,
  serializeRepoRulesetConfig,
  type RepoRulesetConfig,
  type ResolvedRepoRulesetConfig,
  type RulesetSectionId,
} from './ruleset-sections.js';

export type RulesetSyncMode = 'managed' | 'prompt';

export interface RulesetFileSnapshot {
  /** Relative POSIX path inside the repository. */
  path: string;
  exists: boolean;
  /** SHA-256 hex digest of raw file bytes when `exists` is true, else null. */
  sha256: string | null;
}

export interface RulesetPlanSummary {
  blocks: {
    missing: number;
    current: number;
    outdated: number;
    editedLocally: number;
  };
  files: {
    create: number;
    update: number;
    unchanged: number;
    conflict: number;
  };
}

export interface RulesetSyncPlan {
  cwd: string;
  mode: RulesetSyncMode;
  rulesetId: string;
  config: ResolvedRepoRulesetConfig;
  legacyMarker: LegacyRulesetMarker | null;
  /** Populated when `customRulesetText` is provided (useful for custom/prompt-mode rulesets). */
  legacySyncStatus?: 'synced' | 'outdated' | 'never';
  blocks: RulesetBlockPlan[];
  extraBlockIds: string[];
  files: RulesetFilePlan[];
  snapshots: RulesetFileSnapshot[];
  hasChanges: boolean;
  hasConflicts: boolean;
  summary: RulesetPlanSummary;
}

export interface PlanRulesetSyncOptions {
  /** Explicit config values overriding `.localcode/ruleset.json` for this plan. */
  config?: Partial<RepoRulesetConfig>;
  /** Fallback defaults used only when a field is absent from `.localcode/ruleset.json` and `config`. */
  defaults?: Partial<RepoRulesetConfig>;
  /** Explicit ruleset ID (defaults to config's `rulesetId`, which defaults to `BUILTIN_RULESET_ID`). */
  rulesetId?: string;
  /** True when the built-in ruleset preset was locally edited by the user (falls back to prompt sync). */
  isBuiltinEdited?: boolean;
  /** Full text of a custom ruleset (or edited built-in) to compute `legacySyncStatus`. */
  customRulesetText?: string;
  /** Per-block choices for locally edited blocks (`'keep'` is the default). */
  blockChoices?: RulesetBlockChoices;
}

export type RulesetApplyFailureReason = 'files-changed' | 'conflicts';

export interface RulesetApplyResult {
  ok: boolean;
  reason?: RulesetApplyFailureReason;
  /** Relative POSIX paths that changed on disk since `planRulesetSync` ran. */
  changedFiles: string[];
  /** Relative POSIX paths created or updated by `applyRulesetSync`. */
  writtenFiles: string[];
  /** Relative POSIX paths left untouched because they were already up to date. */
  unchangedFiles: string[];
  /** Section IDs skipped because their blocks were edited locally. */
  skippedBlocks: RulesetSectionId[];
  /** File-level conflicts that prevented writing. */
  conflicts: Array<{ path: string; reason: string }>;
}

const MANAGED_FILES = [
  RULESET_CONFIG_FILE,
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/settings.json',
  'GLOSSARY.md',
] as const;

/** True when `rulesetId` uses the deterministic managed engine instead of prompt-based sync. */
export function isManagedBuiltinRuleset(rulesetId: string, isBuiltinEdited = false): boolean {
  return rulesetId === BUILTIN_RULESET_ID && !isBuiltinEdited;
}

function toAbsPath(cwd: string, relPosixPath: string): string {
  return path.join(cwd, ...relPosixPath.split('/'));
}

async function readFileWithSnapshot(
  cwd: string,
  relPosixPath: string
): Promise<{ snapshot: RulesetFileSnapshot; text: string | null }> {
  const abs = toAbsPath(cwd, relPosixPath);
  try {
    const buf = await fs.readFile(abs);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return {
      snapshot: { path: relPosixPath, exists: true, sha256 },
      text: buf.toString('utf8'),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        snapshot: { path: relPosixPath, exists: false, sha256: null },
        text: null,
      };
    }
    throw err;
  }
}

async function snapshotFile(cwd: string, relPosixPath: string): Promise<RulesetFileSnapshot> {
  return (await readFileWithSnapshot(cwd, relPosixPath)).snapshot;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqualJson(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        deepEqualJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    );
  }
  return false;
}

function planConfigFile(
  existingRaw: string | null,
  existingParsed: unknown,
  parseError: string | null,
  resolved: ResolvedRepoRulesetConfig
): RulesetFilePlan {
  const exists = existingRaw !== null;
  if (parseError) {
    return {
      path: RULESET_CONFIG_FILE,
      action: 'conflict',
      exists,
      nextContent: null,
      conflictReason: parseError,
    };
  }
  const serialized = serializeRepoRulesetConfig(resolved);
  if (exists && deepEqualJson(existingParsed, serialized)) {
    return {
      path: RULESET_CONFIG_FILE,
      action: 'unchanged',
      exists,
      nextContent: null,
    };
  }
  const eol = detectEol(existingRaw);
  const nextContent = applyEol(`${JSON.stringify(serialized, null, 2)}\n`, eol);
  return {
    path: RULESET_CONFIG_FILE,
    action: exists ? 'update' : 'create',
    exists,
    nextContent,
  };
}

function summarizePlan(blocks: RulesetBlockPlan[], files: RulesetFilePlan[]): RulesetPlanSummary {
  const summary: RulesetPlanSummary = {
    blocks: { missing: 0, current: 0, outdated: 0, editedLocally: 0 },
    files: { create: 0, update: 0, unchanged: 0, conflict: 0 },
  };
  for (const b of blocks) {
    if (b.state === 'missing') summary.blocks.missing++;
    else if (b.state === 'current') summary.blocks.current++;
    else if (b.state === 'outdated') summary.blocks.outdated++;
    else if (b.state === 'edited-locally') summary.blocks.editedLocally++;
  }
  for (const f of files) {
    if (f.action === 'create') summary.files.create++;
    else if (f.action === 'update') summary.files.update++;
    else if (f.action === 'unchanged') summary.files.unchanged++;
    else if (f.action === 'conflict') summary.files.conflict++;
  }
  return summary;
}

/**
 * Reads and parses `.localcode/ruleset.json` if present (no writes).
 */
export async function readRepoRulesetConfig(cwd: string): Promise<{
  exists: boolean;
  config: ResolvedRepoRulesetConfig | null;
  error: string | null;
}> {
  const { text } = await readFileWithSnapshot(cwd, RULESET_CONFIG_FILE);
  if (text === null) return { exists: false, config: null, error: null };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, config: null, error: `${RULESET_CONFIG_FILE} must contain a JSON object.` };
    }
    const secretErrors = findConfigSecretErrors(parsed);
    if (secretErrors.length > 0) {
      return { exists: true, config: null, error: secretErrors.join(' ') };
    }
    return {
      exists: true,
      config: normalizeRepoRulesetConfig(parsed as Partial<RepoRulesetConfig>),
      error: null,
    };
  } catch (err) {
    return {
      exists: true,
      config: null,
      error: `Invalid JSON in ${RULESET_CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Computes a deterministic sync plan for `cwd` without writing any files.
 * Captures SHA-256 snapshots of all managed files so `applyRulesetSync` can refuse if anything changes.
 */
export async function planRulesetSync(
  cwd: string,
  options: PlanRulesetSyncOptions = {}
): Promise<RulesetSyncPlan> {
  const reads = await Promise.all(MANAGED_FILES.map((rel) => readFileWithSnapshot(cwd, rel)));
  const [configRead, agentsRead, claudeRead, settingsRead, glossaryRead] = reads;
  const snapshots = reads.map((r) => r.snapshot);

  let diskConfigParsed: unknown = null;
  let configError: string | null = null;
  if (configRead.text !== null) {
    try {
      diskConfigParsed = JSON.parse(configRead.text);
      if (!diskConfigParsed || typeof diskConfigParsed !== 'object' || Array.isArray(diskConfigParsed)) {
        configError = `${RULESET_CONFIG_FILE} must contain a JSON object.`;
        diskConfigParsed = null;
      } else {
        const secretErrors = findConfigSecretErrors(diskConfigParsed);
        if (secretErrors.length > 0) {
          configError = secretErrors.join(' ');
        }
      }
    } catch (err) {
      configError = `Invalid JSON in ${RULESET_CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (!configError && options.config) {
    const overrideSecretErrors = findConfigSecretErrors(options.config);
    if (overrideSecretErrors.length > 0) {
      configError = overrideSecretErrors.join(' ');
    }
  }

  const baseWithDefaults = normalizeRepoRulesetConfig(
    (diskConfigParsed as Partial<RepoRulesetConfig> | null) ?? undefined,
    options.defaults
  );
  const resolvedConfig = normalizeRepoRulesetConfig(
    {
      ...(options.config ?? {}),
      ...(options.rulesetId ? { rulesetId: options.rulesetId } : {}),
    },
    baseWithDefaults
  );

  const rulesetId = options.rulesetId ?? resolvedConfig.rulesetId;
  const legacyMarker = parseLegacyRulesetMarker(agentsRead.text);
  const legacySyncStatus =
    options.customRulesetText !== undefined
      ? legacyRulesetSyncStatus(agentsRead.text, rulesetId, options.customRulesetText)
      : undefined;

  if (!isManagedBuiltinRuleset(rulesetId, options.isBuiltinEdited)) {
    return {
      cwd,
      mode: 'prompt',
      rulesetId,
      config: resolvedConfig,
      legacyMarker,
      legacySyncStatus,
      blocks: [],
      extraBlockIds: [],
      files: [],
      snapshots,
      hasChanges: false,
      hasConflicts: false,
      summary: summarizePlan([], []),
    };
  }

  const configFilePlan = planConfigFile(configRead.text, diskConfigParsed, configError, resolvedConfig);
  const agentsPlan = planAgentsMd(agentsRead.text, resolvedConfig, options.blockChoices);
  const claudePlan = planClaudeMd(claudeRead.text);
  const settingsPlan = planClaudeSettings(settingsRead.text, resolvedConfig.claudeDenyPaths);
  const glossaryPlan = planGlossaryMd(glossaryRead.text);

  const files: RulesetFilePlan[] = [
    configFilePlan,
    agentsPlan.file,
    claudePlan,
    settingsPlan,
    glossaryPlan,
  ];
  const summary = summarizePlan(agentsPlan.blocks, files);
  const hasConflicts = summary.files.conflict > 0;
  const hasChanges = !hasConflicts && (summary.files.create > 0 || summary.files.update > 0);

  return {
    cwd,
    mode: 'managed',
    rulesetId,
    config: resolvedConfig,
    legacyMarker,
    legacySyncStatus,
    blocks: agentsPlan.blocks,
    extraBlockIds: agentsPlan.extraBlockIds,
    files,
    snapshots,
    hasChanges,
    hasConflicts,
    summary,
  };
}

/**
 * Applies a plan produced by `planRulesetSync`.
 * - Refuses to write anything if any managed file changed on disk since the plan was computed.
 * - Refuses to write anything if the plan contains conflicts (invalid JSON or malformed markers).
 * - Never overwrites locally edited managed blocks or text outside managed blocks.
 * - Idempotent: applying a clean plan writes zero files.
 */
export async function applyRulesetSync(plan: RulesetSyncPlan): Promise<RulesetApplyResult> {
  const skippedBlocks = plan.blocks
    .filter((b) => b.state === 'edited-locally' && b.action === 'skip-local-edit')
    .map((b) => b.id);

  // Always verify snapshots first so stale plans are rejected before any write.
  const currentSnapshots = await Promise.all(plan.snapshots.map((s) => snapshotFile(plan.cwd, s.path)));
  const changedFiles: string[] = [];
  for (let i = 0; i < plan.snapshots.length; i++) {
    const prev = plan.snapshots[i];
    const curr = currentSnapshots[i];
    if (prev.exists !== curr.exists || prev.sha256 !== curr.sha256) {
      changedFiles.push(prev.path);
    }
  }
  if (changedFiles.length > 0) {
    return {
      ok: false,
      reason: 'files-changed',
      changedFiles,
      writtenFiles: [],
      unchangedFiles: [],
      skippedBlocks,
      conflicts: [],
    };
  }

  if (plan.mode === 'prompt') {
    return {
      ok: true,
      changedFiles: [],
      writtenFiles: [],
      unchangedFiles: [],
      skippedBlocks: [],
      conflicts: [],
    };
  }

  const conflicts = plan.files
    .filter((f) => f.action === 'conflict')
    .map((f) => ({ path: f.path, reason: f.conflictReason ?? 'Conflict detected.' }));
  if (conflicts.length > 0) {
    return {
      ok: false,
      reason: 'conflicts',
      changedFiles: [],
      writtenFiles: [],
      unchangedFiles: [],
      skippedBlocks,
      conflicts,
    };
  }

  const writtenFiles: string[] = [];
  const unchangedFiles: string[] = [];

  for (const file of plan.files) {
    if ((file.action === 'create' || file.action === 'update') && file.nextContent !== null) {
      const abs = toAbsPath(plan.cwd, file.path);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, file.nextContent, 'utf8');
      writtenFiles.push(file.path);
    } else {
      unchangedFiles.push(file.path);
    }
  }

  return {
    ok: true,
    changedFiles: [],
    writtenFiles,
    unchangedFiles,
    skippedBlocks,
    conflicts: [],
  };
}
