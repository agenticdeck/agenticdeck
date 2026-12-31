import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanupScopesForPath,
  getLocalCodeHome,
  PHASE_REVIEW_TESTER_OUTPUT_LIMIT,
  runGit,
  type ProjectPlanPhase,
  type SessionBackend,
  type TesterEvidence,
} from '@local-code/core';
import type { LocalCodeDatabase, ProjectPlanTesterRun } from '../db/database.js';

export const DEFAULT_PLAN_TESTER_TIMEOUT_MS = 5 * 60_000;
const TESTER_SUMMARY_LIMIT = 400;

export interface PlanTesterTurnResult {
  status: string;
  reply?: string;
  error?: string | null;
}

export interface PlanTesterHost {
  createSession(input: {
    workspaceId: string;
    title: string;
    backend?: SessionBackend;
    model?: string | null;
    effort?: string | null;
    worktreePath: string;
    worktreeBranch?: string | null;
  }): Promise<{ id: string }> | { id: string };
  startTurn(
    sessionId: string,
    message: string,
    options?: {
      modelNote?: string;
      env?: NodeJS.ProcessEnv;
      cwd?: string;
    }
  ): Promise<unknown> | unknown;
  abortTurn(sessionId: string): Promise<void> | void;
  waitForTurn(
    sessionId: string,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<PlanTesterTurnResult>;
  stopProcessesInPath(targetPath: string): Promise<void> | void;
  /** Optional cleanup hook to remove the temporary tester chat after evidence is captured. */
  deleteSession?(sessionId: string): Promise<void> | void;
}

export type PlanTesterCleanupHost = Pick<PlanTesterHost, 'stopProcessesInPath'> & {
  deleteSession?(sessionId: string): Promise<void> | void;
};

export interface RunPhaseTesterInput {
  db: Pick<
    LocalCodeDatabase,
    'getWorkspace' | 'getProjectPlanSettings' | 'insertPlanTesterRun' | 'deletePlanTesterRun'
  >;
  host: PlanTesterHost;
  workspaceId: string;
  slug: string;
  reviewId: string;
  planTitle: string;
  phase: Pick<ProjectPlanPhase, 'id' | 'title' | 'goal' | 'scope' | 'checks'>;
  /** Overrides per-plan `testerEnabled` when provided. */
  testerEnabled?: boolean;
  backend?: SessionBackend;
  model?: string | null;
  effort?: string | null;
  timeoutMs?: number;
  outputLimit?: number;
  signal?: AbortSignal;
  /** Optional override for the directory holding throwaway worktrees (defaults to `<LOCAL_CODE_HOME>/worktrees`). */
  worktreesDir?: string;
}

function boundText(text: string, limit: number): string {
  const safeLimit = Math.max(64, Math.floor(limit));
  if (text.length <= safeLimit) return text;
  const marker = `\n[output cut after ${safeLimit} characters]`;
  if (safeLimit <= marker.length) return text.slice(0, safeLimit);
  return text.slice(0, safeLimit - marker.length) + marker;
}

function summarizeReply(reply: string, fallback: string): string {
  const firstLine = reply
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const text = firstLine || fallback;
  return text.length <= TESTER_SUMMARY_LIMIT
    ? text
    : `${text.slice(0, TESTER_SUMMARY_LIMIT - 3)}...`;
}

function isSafeToRemove(targetPath: string, protectedPaths: readonly string[] = []): boolean {
  if (!targetPath || !targetPath.trim()) return false;
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  if (resolved === root) return false;
  const home = path.resolve(os.homedir());
  if (resolved === home) return false;
  for (const protectedPath of protectedPaths) {
    if (!protectedPath) continue;
    if (resolved === path.resolve(protectedPath)) return false;
  }
  return true;
}

async function resolveGitRepoRoot(workspacePath: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['rev-parse', '--show-toplevel'], { cwd: workspacePath });
    const top = stdout.trim();
    if (!top) return null;
    await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: top });
    return top;
  } catch {
    return null;
  }
}

function buildTesterPrompt(input: RunPhaseTesterInput): string {
  const checks = input.phase.checks.map((check) => `- ${check.id} [${check.kind}]: ${check.text}`);
  return [
    `Run and exercise the app for plan "${input.planTitle}", phase ${input.phase.id}: ${input.phase.title}.`,
    ...(input.phase.goal.trim() ? [`Goal: ${input.phase.goal.trim()}`] : []),
    ...(input.phase.scope.trim() ? [`Scope: ${input.phase.scope.trim()}`] : []),
    ...(checks.length > 0 ? ['Checks:', ...checks] : []),
    'Report concrete observed evidence: commands run, outputs, errors, and pass/fail observations.',
  ].join('\n\n');
}

function buildTesterModelNote(worktreePath: string, tempDataDir: string, userCheckoutPath: string): string {
  return [
    '[AgenticDeck throwaway tester]',
    `Work strictly inside this isolated detached-HEAD worktree: ${worktreePath}`,
    `Always set LOCAL_CODE_HOME=${tempDataDir} for any app run, script, or test so real user data is never touched.`,
    `Never read, write, or start processes inside the user's checkout (${userCheckoutPath}) or real data folder (~/.local_code, releases/local_code_data).`,
    'Do not commit, push, or switch branches. All started processes and this worktree will be discarded when you finish.',
    'Report concise observed evidence including exact commands, exit codes, and any runtime errors seen.',
  ].join('\n');
}

async function cleanupTesterResources(options: {
  run: ProjectPlanTesterRun;
  repoRoot: string | null;
  protectedPath?: string | null;
  host: PlanTesterCleanupHost;
  db: Pick<LocalCodeDatabase, 'deletePlanTesterRun'>;
  sessionId?: string | null;
  shouldAbortTurn?: boolean;
}): Promise<void> {
  const { run, repoRoot, protectedPath, host, db, sessionId, shouldAbortTurn } = options;

  if (shouldAbortTurn && sessionId && 'abortTurn' in host && typeof host.abortTurn === 'function') {
    await Promise.resolve(host.abortTurn(sessionId)).catch(() => {});
  }

  await Promise.resolve(host.stopProcessesInPath(run.worktreePath)).catch(() => {});
  await cleanupScopesForPath(run.worktreePath).catch(() => {});

  const protectedList = protectedPath ? [protectedPath] : [];
  if (isSafeToRemove(run.worktreePath, protectedList)) {
    if (repoRoot) {
      await runGit(['worktree', 'remove', '--force', run.worktreePath], { cwd: repoRoot }).catch(
        () => {}
      );
      await runGit(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {});
    }
    try {
      fs.rmSync(run.worktreePath, { recursive: true, force: true });
    } catch {
      // Already removed or inaccessible
    }
  }

  if (isSafeToRemove(run.tempDataDir, protectedList)) {
    try {
      fs.rmSync(run.tempDataDir, { recursive: true, force: true });
    } catch {
      // Already removed or inaccessible
    }
  }

  if (sessionId && host.deleteSession) {
    await Promise.resolve(host.deleteSession(sessionId)).catch(() => {});
  }

  try {
    db.deletePlanTesterRun(run.id);
  } catch {
    // Already removed
  }
}

/**
 * Runs the optional Phase 17c throwaway-worktree tester when enabled for the plan
 * and the workspace is a git repository with a valid `HEAD`.
 * Always tears down the worktree, temp data dir, started processes, scopes, and DB record.
 */
export async function runPhaseTester(input: RunPhaseTesterInput): Promise<TesterEvidence | null> {
  const enabled =
    input.testerEnabled !== undefined
      ? input.testerEnabled
      : input.db.getProjectPlanSettings(input.workspaceId, input.slug).testerEnabled;
  if (!enabled) return null;

  const workspace = input.db.getWorkspace(input.workspaceId);
  if (!workspace) return null;

  const repoRoot = await resolveGitRepoRoot(workspace.path);
  if (!repoRoot) return null;

  const startedAt = Date.now();
  const outputLimit = input.outputLimit ?? PHASE_REVIEW_TESTER_OUTPUT_LIMIT;
  const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_PLAN_TESTER_TIMEOUT_MS);

  if (!workspace.trusted) {
    return {
      ok: false,
      summary: 'Tester refused: workspace is not trusted.',
      output: '',
      timedOut: false,
      durationMs: 0,
      error: `Workspace "${input.workspaceId}" is not trusted.`,
      sessionId: null,
    };
  }

  if (input.signal?.aborted) {
    return {
      ok: false,
      summary: 'Tester cancelled before starting.',
      output: '',
      timedOut: false,
      durationMs: 0,
      error: 'Cancelled',
      sessionId: null,
    };
  }

  const id = crypto.randomUUID().slice(0, 12);
  const worktreesRoot = input.worktreesDir ?? path.join(getLocalCodeHome(), 'worktrees');
  const worktreePath = path.join(worktreesRoot, `plan-tester-${id}`);
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticdeck-plan-tester-'));

  const runRecord: ProjectPlanTesterRun = {
    id,
    workspaceId: input.workspaceId,
    reviewId: input.reviewId,
    worktreePath,
    tempDataDir,
    branchName: '',
    createdAt: startedAt,
  };

  // Persist BEFORE creating the worktree or starting anything so crash/restart recovery always cleans it up.
  try {
    input.db.insertPlanTesterRun(runRecord);
  } catch (err) {
    try {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  let sessionId: string | null = null;
  let turnSettled = false;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  let onExternalAbort: (() => void) | undefined;
  const turnAbort = new AbortController();

  try {
    await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {});
    await runGit(['worktree', 'add', '--detach', worktreePath, 'HEAD'], { cwd: repoRoot });

    if (input.signal?.aborted) {
      return {
        ok: false,
        summary: 'Tester cancelled before launching agent turn.',
        output: '',
        timedOut: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        error: 'Cancelled',
        sessionId: null,
      };
    }

    const session = await input.host.createSession({
      workspaceId: input.workspaceId,
      title: `Plan tester · ${input.phase.id}`,
      backend: input.backend,
      model: input.model ?? null,
      effort: input.effort ?? null,
      worktreePath,
      worktreeBranch: '',
    });
    sessionId = session.id;

    const triggerAbort = () => {
      if (!turnAbort.signal.aborted) turnAbort.abort();
      if (sessionId) {
        void Promise.resolve(input.host.abortTurn(sessionId)).catch(() => {});
      }
    };

    const abortedPromise = new Promise<PlanTesterTurnResult>((resolve) => {
      const resolveAbort = () => {
        resolve({
          status: 'aborted',
          reply: '',
          error: timedOut ? `Tester timed out after ${timeoutMs}ms.` : 'Cancelled',
        });
      };
      if (turnAbort.signal.aborted) {
        resolveAbort();
      } else {
        turnAbort.signal.addEventListener('abort', resolveAbort, { once: true });
      }
    });

    timer = setTimeout(() => {
      timedOut = true;
      triggerAbort();
    }, timeoutMs);

    if (input.signal) {
      onExternalAbort = () => triggerAbort();
      if (input.signal.aborted) onExternalAbort();
      else input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const modelNote = buildTesterModelNote(worktreePath, tempDataDir, workspace.path);
    const prompt = buildTesterPrompt(input);

    await input.host.startTurn(sessionId, prompt, {
      modelNote,
      cwd: worktreePath,
      env: { LOCAL_CODE_HOME: tempDataDir },
    });

    const turnResult = await Promise.race([
      Promise.resolve(
        input.host.waitForTurn(sessionId, { signal: turnAbort.signal, timeoutMs })
      ),
      abortedPromise,
    ]);
    turnSettled = !timedOut && !input.signal?.aborted && turnResult.status !== 'aborted';

    const reply = turnResult.reply ?? '';
    const isCancelled = Boolean(input.signal?.aborted) && !timedOut;
    const ok = !timedOut && !isCancelled && turnResult.status === 'done' && !turnResult.error;
    const error = timedOut
      ? `Tester timed out after ${timeoutMs}ms.`
      : isCancelled
        ? 'Cancelled'
        : turnResult.error ?? (turnResult.status !== 'done' ? `Tester turn ended with status "${turnResult.status}".` : null);
    const fallbackSummary = timedOut
      ? `Tester timed out after ${timeoutMs}ms.`
      : isCancelled
        ? 'Tester cancelled.'
        : ok
          ? 'Tester completed.'
          : error ?? 'Tester failed.';

    return {
      ok,
      summary: summarizeReply(reply, fallbackSummary),
      output: boundText(reply || error || '', outputLimit),
      timedOut,
      durationMs: Math.max(0, Date.now() - startedAt),
      error,
      sessionId,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isCancelled = Boolean(input.signal?.aborted) && !timedOut;
    return {
      ok: false,
      summary: timedOut
        ? `Tester timed out after ${timeoutMs}ms.`
        : isCancelled
          ? 'Tester cancelled.'
          : summarizeReply(message, 'Tester failed.'),
      output: boundText(message, outputLimit),
      timedOut,
      durationMs: Math.max(0, Date.now() - startedAt),
      error: timedOut ? `Tester timed out after ${timeoutMs}ms.` : isCancelled ? 'Cancelled' : message,
      sessionId,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (input.signal && onExternalAbort) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
    await cleanupTesterResources({
      run: runRecord,
      repoRoot,
      protectedPath: workspace.path,
      host: input.host,
      db: input.db,
      sessionId,
      shouldAbortTurn: Boolean(sessionId) && !turnSettled,
    });
  }
}

/**
 * Daemon-startup recovery: cleans up every leftover tester worktree, temp data dir,
 * processes/scopes, and DB record recorded in `project_plan_tester_runs`. Never throws.
 */
export async function cleanupOrphanedPlanTesters(
  db: Pick<LocalCodeDatabase, 'listPlanTesterRuns' | 'deletePlanTesterRun' | 'getWorkspace'>,
  host: PlanTesterCleanupHost
): Promise<number> {
  let runs: ProjectPlanTesterRun[] = [];
  try {
    runs = db.listPlanTesterRuns();
  } catch {
    return 0;
  }

  let cleaned = 0;
  for (const run of runs) {
    try {
      const ws = db.getWorkspace(run.workspaceId);
      const repoRoot = ws?.path && fs.existsSync(ws.path) ? ws.path : null;
      await cleanupTesterResources({
        run,
        repoRoot,
        protectedPath: ws?.path ?? null,
        host,
        db,
      });
      cleaned++;
    } catch {
      // Never throw if a record/folder/repo is already gone.
    }
  }
  return cleaned;
}
