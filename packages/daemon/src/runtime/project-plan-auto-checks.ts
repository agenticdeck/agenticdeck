import {
  evaluatePermission,
  hashPlanCommand,
  PHASE_REVIEW_AUTO_OUTPUT_LIMIT,
  SandboxUnavailableError,
  type ApprovedPlanCommand,
  type AutoCheckResult,
  type EnvHygieneOptions,
  type EvaluatePermissionOptions,
  type ProjectPlanCheck,
  type SandboxConfig,
  type UnapprovedPlanCommand,
  type WrapShellCommandOptions,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import {
  runVerifyCommand,
  VERIFY_TIMEOUT_MS,
  type VerifyCommandResult,
} from './job-chains.js';

export { hashPlanCommand };

export class UntrustedWorkspaceError extends Error {
  constructor(workspaceId: string) {
    super(`Workspace "${workspaceId}" is not trusted; refusing to run automatic plan checks.`);
    this.name = 'UntrustedWorkspaceError';
  }
}

export class UnapprovedPlanCommandsError extends Error {
  readonly unapproved: UnapprovedPlanCommand[];

  constructor(unapproved: UnapprovedPlanCommand[]) {
    const ids = unapproved.map((item) => item.checkId).join(', ');
    super(`Refusing to run unapproved plan auto check(s): ${ids}.`);
    this.name = 'UnapprovedPlanCommandsError';
    this.unapproved = unapproved;
  }
}

export interface AutoCheckCommandRunnerOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  sandbox?: SandboxConfig;
  envHygiene?: EnvHygieneOptions | boolean;
  sandboxOptions?: Omit<WrapShellCommandOptions, 'baseEnv' | 'extraEnv' | 'envHygiene'>;
}

export type AutoCheckCommandRunner = (
  command: string,
  cwd: string,
  options?: AutoCheckCommandRunnerOptions
) => Promise<VerifyCommandResult>;

export interface AutoCheckHost {
  /** Resolves the workspace's sandbox config and verifies it is ready (throws SandboxUnavailableError if not). */
  getReadyWorkspaceSandbox(workspaceId: string): Promise<SandboxConfig | undefined>;
}

export interface RunPhaseAutoChecksInput {
  db: Pick<LocalCodeDatabase, 'getWorkspace' | 'getPermissionRules' | 'isPlanCommandApproved'>;
  host: AutoCheckHost;
  workspaceId: string;
  slug: string;
  phaseId?: string;
  /** Working directory for check execution. Defaults to `workspace.path`. */
  cwd?: string;
  checks: readonly ProjectPlanCheck[];
  /** Previously persisted results for this review round; matching `checkId`s are skipped. */
  existingResults?: readonly AutoCheckResult[];
  /** Called immediately after each check finishes so progress is persisted before starting the next. */
  onCheckComplete?: (result: AutoCheckResult) => void | Promise<void>;
  timeoutMs?: number;
  outputLimit?: number;
  signal?: AbortSignal;
  /** Defaults to `runVerifyCommand` from `job-chains.ts`. */
  commandRunner?: AutoCheckCommandRunner;
  /** Optional overrides forwarded to `evaluatePermission` (for tests). */
  permissionOptions?: Omit<EvaluatePermissionOptions, 'baselineSafety'>;
}

function createAbortError(message = 'Automatic phase checks cancelled.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function boundOutput(text: string, limit: number): string {
  const safeLimit = Math.max(64, Math.floor(limit));
  if (text.length <= safeLimit) return text;
  const marker = `\n[output cut after ${safeLimit} characters]`;
  if (safeLimit <= marker.length) return text.slice(0, safeLimit);
  return text.slice(0, safeLimit - marker.length) + marker;
}

/**
 * Returns every `auto` check whose exact command hash is not currently stored in
 * `project_plan_approved_commands`, so any added or edited command blocks execution.
 */
export function findUnapprovedAutoChecks(
  db: Pick<LocalCodeDatabase, 'isPlanCommandApproved'>,
  workspaceId: string,
  slug: string,
  checks: readonly ProjectPlanCheck[],
  phaseId?: string
): UnapprovedPlanCommand[] {
  const unapproved: UnapprovedPlanCommand[] = [];
  for (const check of checks) {
    if (check.kind !== 'auto') continue;
    const command = check.command;
    if (!command || !command.trim()) continue;
    const commandHash = hashPlanCommand(command);
    if (!db.isPlanCommandApproved(workspaceId, slug, commandHash)) {
      unapproved.push({
        checkId: check.id,
        command,
        commandHash,
        ...(phaseId ? { phaseId } : {}),
      });
    }
  }
  return unapproved;
}

/** Persists exact command text and SHA-256 hash for user-approved `auto` commands. */
export function approvePlanAutoCommands(
  db: Pick<LocalCodeDatabase, 'approvePlanCommand'>,
  workspaceId: string,
  slug: string,
  commands: readonly string[]
): ApprovedPlanCommand[] {
  const approved: ApprovedPlanCommand[] = [];
  const seen = new Set<string>();
  for (const command of commands) {
    if (!command || !command.trim()) continue;
    const commandHash = hashPlanCommand(command);
    if (seen.has(commandHash)) continue;
    seen.add(commandHash);
    approved.push(
      db.approvePlanCommand({
        workspaceId,
        slug,
        commandHash,
        commandText: command,
      })
    );
  }
  return approved;
}

/**
 * Runs approved `auto` checks for a phase review round:
 * - Refuses untrusted workspaces
 * - Re-verifies every `auto` check's exact command hash before running anything
 * - Skips checks already persisted in `existingResults` (restart-safe)
 * - Evaluates workspace permission rules + baseline safety before each command
 * - Resolves the workspace sandbox (fails closed on `SandboxUnavailableError`)
 * - Bounds output, enforces timeout and `AbortSignal`, and calls `onCheckComplete` after each check
 */
export async function runPhaseAutoChecks(
  input: RunPhaseAutoChecksInput
): Promise<AutoCheckResult[]> {
  const workspace = input.db.getWorkspace(input.workspaceId);
  if (!workspace) {
    throw new Error(`Workspace "${input.workspaceId}" not found.`);
  }
  if (!workspace.trusted) {
    throw new UntrustedWorkspaceError(input.workspaceId);
  }

  const autoChecks = input.checks.filter((c) => c.kind === 'auto');
  for (const check of autoChecks) {
    if (!check.command || !check.command.trim()) {
      throw new Error(`Auto check "${check.id}" has no command to run.`);
    }
  }

  const unapproved = findUnapprovedAutoChecks(
    input.db,
    input.workspaceId,
    input.slug,
    autoChecks,
    input.phaseId
  );
  if (unapproved.length > 0) {
    throw new UnapprovedPlanCommandsError(unapproved);
  }

  const completedById = new Map<string, AutoCheckResult>();
  for (const existing of input.existingResults ?? []) {
    completedById.set(existing.checkId, existing);
  }

  if (autoChecks.length === 0) {
    return [...(input.existingResults ?? [])];
  }

  const allCompleted = autoChecks.every((check) => completedById.has(check.id));
  if (allCompleted) {
    return autoChecks.map((check) => completedById.get(check.id)!);
  }

  if (input.signal?.aborted) {
    throw createAbortError();
  }

  // Fail closed when the workspace's configured sandbox is unavailable.
  const sandbox = await input.host.getReadyWorkspaceSandbox(input.workspaceId);

  const cwd = input.cwd ?? workspace.path;
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? VERIFY_TIMEOUT_MS);
  const outputLimit = input.outputLimit ?? PHASE_REVIEW_AUTO_OUTPUT_LIMIT;
  const runner = input.commandRunner ?? runVerifyCommand;
  const baselineSafety = workspace.baselineSafetyEnabled !== false;

  const results: AutoCheckResult[] = [];
  for (const check of autoChecks) {
    const existing = completedById.get(check.id);
    if (existing) {
      results.push(existing);
      continue;
    }

    if (input.signal?.aborted) {
      throw createAbortError();
    }

    const command = check.command!;
    const commandHash = hashPlanCommand(command);
    const rules = input.db.getPermissionRules(input.workspaceId);
    const verdict = evaluatePermission(rules, 'run_command', { command }, cwd, {
      ...input.permissionOptions,
      baselineSafety,
    });

    if (verdict.verdict === 'deny') {
      const denyReason = verdict.rule.id.startsWith('baseline:')
        ? `Denied by baseline safety rule: ${verdict.rule.pattern}`
        : `Denied by permission rule: ${verdict.rule.pattern}`;
      const deniedResult: AutoCheckResult = {
        checkId: check.id,
        command,
        commandHash,
        ok: false,
        exitCode: null,
        output: boundOutput(denyReason, outputLimit),
        timedOut: false,
        deniedByRule: true,
        durationMs: 0,
        finishedAt: Date.now(),
      };
      results.push(deniedResult);
      completedById.set(check.id, deniedResult);
      await input.onCheckComplete?.(deniedResult);
      continue;
    }

    const startedAt = Date.now();
    let runResult: VerifyCommandResult;
    try {
      runResult = await runner(command, cwd, {
        timeoutMs,
        signal: input.signal,
        envHygiene: true,
        ...(sandbox ? { sandbox } : {}),
      });
    } catch (err) {
      if (err instanceof SandboxUnavailableError) {
        throw err;
      }
      if (input.signal?.aborted) {
        throw createAbortError();
      }
      runResult = {
        ok: false,
        exitCode: null,
        output: err instanceof Error ? err.message : String(err),
        timedOut: false,
      };
    }

    if (input.signal?.aborted) {
      throw createAbortError();
    }

    const result: AutoCheckResult = {
      checkId: check.id,
      command,
      commandHash,
      ok: runResult.ok,
      exitCode: runResult.exitCode,
      output: boundOutput(runResult.output, outputLimit),
      timedOut: runResult.timedOut,
      deniedByRule: false,
      durationMs: Math.max(0, Date.now() - startedAt),
      finishedAt: Date.now(),
    };
    results.push(result);
    completedById.set(check.id, result);
    await input.onCheckComplete?.(result);
  }

  return results;
}
