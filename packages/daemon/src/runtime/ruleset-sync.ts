/**
 * Daemon adapter for the deterministic managed ruleset engine in `@local-code/core`.
 * Handles workspace defaults, unified diffs, legacy duplicate-rule detection,
 * turn-running guards, and snapshot verification across plan -> preview -> apply.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BUILTIN_RULESET_ID,
  RULESET_CONFIG_FILE,
  applyRulesetSync,
  computeRepoRulesetHealth,
  detectLegacyDuplicateRules,
  isManagedBuiltinRuleset,
  planRulesetSync,
  type LegacyDuplicateRulesReport,
  type RepoRulesetConfig,
  type ResolvedRepoRulesetConfig,
  type RulesetApplyResult,
  type RulesetBlockAction,
  type RulesetBlockChoices,
  type RulesetBlockState,
  type RulesetFileAction,
  type RulesetFileSnapshot,
  type RulesetHealthReport,
  type RulesetPlanSummary,
  type RulesetSectionId,
  type RulesetSyncMode,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { SessionManager } from './session-manager.js';

export interface RulesetPlanRequestBody {
  rulesetId?: string;
  config?: Partial<RepoRulesetConfig>;
  isBuiltinEdited?: boolean;
  customRulesetText?: string;
  blockChoices?: RulesetBlockChoices;
}

export interface RulesetApplyRequestBody extends RulesetPlanRequestBody {
  snapshots?: RulesetFileSnapshot[];
}

export interface RulesetFilePreview {
  path: string;
  action: RulesetFileAction;
  exists: boolean;
  diff: string | null;
  conflictReason?: string;
}

export interface RulesetBlockPreview {
  id: RulesetSectionId;
  title: string;
  state: RulesetBlockState;
  action: RulesetBlockAction;
  expectedHash: string;
  storedHash: string | null;
  actualHash: string | null;
  /** Unified diff from local block to managed block (populated for `edited-locally` blocks). */
  diff: string | null;
  existingBlock: string | null;
  renderedBlock: string;
}

export interface RulesetPlanResponse {
  workspaceId: string;
  cwd: string;
  mode: RulesetSyncMode;
  rulesetId: string;
  hasConfigFile: boolean;
  isEmptyRepo: boolean;
  isGitRepo: boolean;
  turnRunning: boolean;
  config: ResolvedRepoRulesetConfig;
  legacyMarker: { id: string; hash: string; raw: string } | null;
  legacySyncStatus?: 'synced' | 'outdated' | 'never';
  legacyDuplicateRules: LegacyDuplicateRulesReport;
  blocks: RulesetBlockPreview[];
  extraBlockIds: string[];
  files: RulesetFilePreview[];
  snapshots: RulesetFileSnapshot[];
  hasChanges: boolean;
  hasConflicts: boolean;
  summary: RulesetPlanSummary;
  health?: RulesetHealthReport;
}

export interface RulesetApplyResponse extends RulesetApplyResult {
  status: number;
  error?: string;
  isEmptyRepo?: boolean;
  legacyDuplicateRules?: LegacyDuplicateRulesReport;
  postReason?: 'turn-running' | 'files-changed' | 'conflicts';
}

const RULESET_BOOTSTRAP_ENTRIES = new Set([
  '.git',
  '.localcode',
  '.claude',
  'AGENTS.md',
  'CLAUDE.md',
  'GLOSSARY.md',
  'README.md',
  '.gitignore',
  '.gitattributes',
]);

async function readTextIfExists(cwd: string, relPosixPath: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(cwd, ...relPosixPath.split('/')), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/** True when the folder has no project/code entries beyond git metadata and starter rule files. */
export async function isEmptyRepoForRuleset(cwd: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(cwd);
    return entries.every((name) => RULESET_BOOTSTRAP_ENTRIES.has(name));
  } catch {
    return false;
  }
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

interface DiffOp {
  type: 'equal' | 'del' | 'add';
  line: string;
}

function computeLineOps(a: string[], b: string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: 'equal', line: a[i] });

  // Guard against quadratic memory on unexpectedly huge files
  if (aMid.length * bMid.length > 250_000) {
    for (const line of aMid) ops.push({ type: 'del', line });
    for (const line of bMid) ops.push({ type: 'add', line });
  } else {
    const m = aMid.length;
    const n = bMid.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] =
          aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: 'equal', line: aMid[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', line: aMid[i] });
        i++;
      } else {
        ops.push({ type: 'add', line: bMid[j] });
        j++;
      }
    }
    while (i < m) ops.push({ type: 'del', line: aMid[i++] });
    while (j < n) ops.push({ type: 'add', line: bMid[j++] });
  }

  for (let i = a.length - suffix; i < a.length; i++) ops.push({ type: 'equal', line: a[i] });
  return ops;
}

/** Builds a compact unified diff suitable for `DiffViewer` without invoking git. */
export function buildSimpleUnifiedDiff(
  relPath: string,
  before: string | null,
  after: string | null,
  contextLines = 3
): string {
  const a = splitLines(before ?? '');
  const b = splitLines(after ?? '');
  const oldHeader = before === null ? '--- /dev/null' : `--- a/${relPath}`;
  const newHeader = after === null ? '+++ /dev/null' : `+++ b/${relPath}`;

  if (before === null) {
    const body = b.map((l) => `+${l}`);
    return [oldHeader, newHeader, `@@ -0,0 +1,${b.length} @@`, ...body].join('\n');
  }

  const ops = computeLineOps(a, b);
  const changedIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') changedIndices.push(idx);
  });
  if (changedIndices.length === 0) return '';

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out: string[] = [oldHeader, newHeader];
  for (const [start, end] of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let k = 0; k < start; k++) {
      if (ops[k].type !== 'add') oldLine++;
      if (ops[k].type !== 'del') newLine++;
    }
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];
    for (let k = start; k <= end; k++) {
      const op = ops[k];
      if (op.type === 'equal') {
        hunkLines.push(` ${op.line}`);
        oldCount++;
        newCount++;
      } else if (op.type === 'del') {
        hunkLines.push(`-${op.line}`);
        oldCount++;
      } else {
        hunkLines.push(`+${op.line}`);
        newCount++;
      }
    }
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`, ...hunkLines);
  }
  return out.join('\n');
}

function sanitizeBlockChoices(raw: unknown): RulesetBlockChoices | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: RulesetBlockChoices = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === 'keep' || v === 'replace') {
      out[k as RulesetSectionId] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeSnapshots(raw: unknown): RulesetFileSnapshot[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RulesetFileSnapshot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const s = item as Record<string, unknown>;
    if (typeof s.path !== 'string' || typeof s.exists !== 'boolean') return null;
    if (s.sha256 !== null && typeof s.sha256 !== 'string') return null;
    out.push({ path: s.path, exists: s.exists, sha256: s.sha256 as string | null });
  }
  return out;
}

async function resolveOptions(
  db: LocalCodeDatabase,
  sessions: SessionManager,
  workspaceId: string,
  body: RulesetPlanRequestBody
) {
  const ws = db.getWorkspace(workspaceId);
  if (!ws) return null;

  const settings = db.getSettings();
  const overrideId = settings.workspaceRulesetIds?.[workspaceId];
  const configuredRulesetId = body.rulesetId?.trim() || overrideId || settings.defaultRulesetPresetId || BUILTIN_RULESET_ID;
  const storedPreset = settings.rulesetPresets?.find((p) => p.id === configuredRulesetId);

  const isBuiltinEdited =
    typeof body.isBuiltinEdited === 'boolean'
      ? body.isBuiltinEdited
      : configuredRulesetId === BUILTIN_RULESET_ID && Boolean(storedPreset);

  const customRulesetText =
    typeof body.customRulesetText === 'string'
      ? body.customRulesetText
      : !isManagedBuiltinRuleset(configuredRulesetId, isBuiltinEdited)
        ? storedPreset?.ruleset
        : undefined;

  const isGitRepo = await sessions.git.isGitRepo(ws.path).catch(() => false);
  const detectedMain = isGitRepo ? await sessions.git.getDefaultBaseBranch(ws.path).catch(() => 'main') : 'main';
  const defaultWork = ws.workBranch?.trim() || 'work';
  const defaultMain = detectedMain && detectedMain !== defaultWork ? detectedMain : 'main';

  const blockChoices = sanitizeBlockChoices(body.blockChoices);
  return {
    ws,
    isGitRepo,
    rulesetId: configuredRulesetId,
    planOptions: {
      rulesetId: configuredRulesetId,
      isBuiltinEdited,
      customRulesetText,
      config: body.config,
      defaults: {
        branches: {
          work: defaultWork,
          main: defaultMain,
        },
      },
      blockChoices,
    },
  };
}

export async function buildRulesetPlanResponse(
  db: LocalCodeDatabase,
  sessions: SessionManager,
  workspaceId: string,
  body: RulesetPlanRequestBody = {}
): Promise<RulesetPlanResponse | null> {
  const ctx = await resolveOptions(db, sessions, workspaceId, body);
  if (!ctx) return null;

  const { ws, isGitRepo, planOptions } = ctx;
  const [plan, isEmptyRepo, agentsRaw, remoteRepo, branches] = await Promise.all([
    planRulesetSync(ws.path, planOptions),
    isEmptyRepoForRuleset(ws.path),
    readTextIfExists(ws.path, 'AGENTS.md'),
    isGitRepo ? sessions.git.getRemoteRepo(ws.path).catch(() => null) : Promise.resolve(null),
    isGitRepo ? sessions.git.listBranches(ws.path).catch(() => []) : Promise.resolve([]),
  ]);

  const workBranch = plan.config.branches.work;
  const hasWorkBranch =
    isGitRepo &&
    branches.some((b) => b.name === workBranch || b.name === `origin/${workBranch}`);
  const health =
    plan.mode === 'managed'
      ? await computeRepoRulesetHealth(plan, {
          isGitRepo,
          hasWorkBranch,
          hasRemote: Boolean(remoteRepo),
        })
      : undefined;

  const files: RulesetFilePreview[] = await Promise.all(
    plan.files.map(async (f) => {
      let diff: string | null = null;
      if ((f.action === 'create' || f.action === 'update') && f.nextContent !== null) {
        const current = f.exists ? await readTextIfExists(ws.path, f.path) : null;
        diff = buildSimpleUnifiedDiff(f.path, current, f.nextContent);
      }
      return {
        path: f.path,
        action: f.action,
        exists: f.exists,
        diff,
        ...(f.conflictReason ? { conflictReason: f.conflictReason } : {}),
      };
    })
  );

  const blocks: RulesetBlockPreview[] = plan.blocks.map((b) => ({
    id: b.id,
    title: b.title,
    state: b.state,
    action: b.action,
    expectedHash: b.expectedHash,
    storedHash: b.storedHash,
    actualHash: b.actualHash,
    diff:
      b.state === 'edited-locally' && b.existingBlock !== null
        ? buildSimpleUnifiedDiff(`AGENTS.md#${b.id}`, b.existingBlock, b.renderedBlock)
        : null,
    existingBlock: b.existingBlock,
    renderedBlock: b.renderedBlock,
  }));

  const hasConfigFile = plan.snapshots.some((s) => s.path === RULESET_CONFIG_FILE && s.exists);
  return {
    workspaceId: ws.id,
    cwd: ws.path,
    mode: plan.mode,
    rulesetId: plan.rulesetId,
    hasConfigFile,
    isEmptyRepo,
    isGitRepo,
    turnRunning: sessions.isFolderBusy(ws.path),
    config: plan.config,
    legacyMarker: plan.legacyMarker,
    ...(plan.legacySyncStatus !== undefined ? { legacySyncStatus: plan.legacySyncStatus } : {}),
    legacyDuplicateRules: detectLegacyDuplicateRules(
      agentsRaw,
      plan.mode === 'managed' ? plan.blocks.map((b) => b.id) : undefined
    ),
    blocks,
    extraBlockIds: plan.extraBlockIds,
    files,
    snapshots: plan.snapshots,
    hasChanges: plan.hasChanges,
    hasConflicts: plan.hasConflicts,
    summary: plan.summary,
    ...(health ? { health } : {}),
  };
}

export async function applyRulesetForWorkspace(
  db: LocalCodeDatabase,
  sessions: SessionManager,
  workspaceId: string,
  body: RulesetApplyRequestBody = {}
): Promise<RulesetApplyResponse | null> {
  const ctx = await resolveOptions(db, sessions, workspaceId, body);
  if (!ctx) return null;

  const { ws, planOptions } = ctx;
  if (sessions.isFolderBusy(ws.path)) {
    return {
      status: 409,
      ok: false,
      postReason: 'turn-running',
      error: 'A turn is currently running in this folder. Wait for it to finish before applying rules.',
      changedFiles: [],
      writtenFiles: [],
      unchangedFiles: [],
      skippedBlocks: [],
      conflicts: [],
    };
  }

  const plan = await planRulesetSync(ws.path, planOptions);

  // Verify the caller's preview snapshots against current disk state before writing.
  if (body.snapshots !== undefined) {
    const clientSnapshots = sanitizeSnapshots(body.snapshots);
    if (!clientSnapshots) {
      return {
        status: 400,
        ok: false,
        error: 'Invalid snapshots payload.',
        changedFiles: [],
        writtenFiles: [],
        unchangedFiles: [],
        skippedBlocks: [],
        conflicts: [],
      };
    }
    const currentByPath = new Map(plan.snapshots.map((s) => [s.path, s]));
    const changedFiles: string[] = [];
    for (const prev of clientSnapshots) {
      const curr = currentByPath.get(prev.path);
      if (!curr || curr.exists !== prev.exists || curr.sha256 !== prev.sha256) {
        changedFiles.push(prev.path);
      }
    }
    if (changedFiles.length > 0) {
      return {
        status: 409,
        ok: false,
        reason: 'files-changed',
        postReason: 'files-changed',
        error: 'Managed files changed on disk since the preview. Refresh the preview and try again.',
        changedFiles,
        writtenFiles: [],
        unchangedFiles: [],
        skippedBlocks: plan.blocks
          .filter((b) => b.state === 'edited-locally' && b.action === 'skip-local-edit')
          .map((b) => b.id),
        conflicts: [],
      };
    }
  }

  const result = await applyRulesetSync(plan);
  if (!result.ok) {
    return {
      status: 409,
      ...result,
      postReason: result.reason,
      error:
        result.reason === 'files-changed'
          ? 'Managed files changed on disk while applying. Refresh the preview and try again.'
          : result.conflicts.map((c) => `${c.path}: ${c.reason}`).join(' '),
    };
  }

  const [isEmptyRepo, agentsRaw] = await Promise.all([
    isEmptyRepoForRuleset(ws.path),
    readTextIfExists(ws.path, 'AGENTS.md'),
  ]);
  return {
    status: 200,
    ...result,
    isEmptyRepo,
    legacyDuplicateRules: detectLegacyDuplicateRules(
      agentsRaw,
      plan.mode === 'managed' ? plan.blocks.map((b) => b.id) : undefined
    ),
  };
}
