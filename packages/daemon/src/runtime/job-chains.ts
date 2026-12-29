import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  detectAntigravityCli,
  detectCodexCli,
  getCodexUsage,
  detectClaudeCli,
  getAntigravityUsage,
  runGit,
  type AgentEvent,
  type ApprovalMode,
  type MessageAttachment,
  type Session,
  type SessionBackend,
  type StoredMessage,
  type ThinkingMode,
  type UsageWindow,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { expireUsageWindows } from './usage-windows.js';
import type { JobMergeResult } from './job-worktree-merge.js';
import { repoWorkspaceIds } from './repo-group.js';

/**
 * Job chains: AgenticDeck runs a list of job prompts one after another, each in its own new chat,
 * so no agent chat has to wait (or spend quota) to hand over to the next one. A job counts as done
 * only when its turn completed, the turn-end push reported no failure, and the reply ends with
 * `JOB DONE`; otherwise the chain pauses with a reason. Chains are stored in `job_chains`
 * (one JSON document per chain), so they continue after a restart.
 */

export const MAX_CHAIN_JOBS = 50;
export const MAX_JOB_PROMPT_LENGTH = 100_000;
export const MAX_JOB_TITLE_LENGTH = 120;
export const DEFAULT_MAX_PARALLEL = 3;
export const MAX_PARALLEL_JOBS = 6;
/** Branch prefix for temporary worktrees created by parallel job chains. */
export const CHAIN_WORKTREE_PREFIX = 'agenticdeck-chain/';
/** Automatic merge-conflict resolution turns per job before the chain pauses (reset by Resume). */
export const MAX_MERGE_ATTEMPTS = 2;

export type JobChainStatus = 'queued' | 'running' | 'waiting' | 'paused' | 'done' | 'cancelled';
export type ChainJobStatus = 'pending' | 'running' | 'done' | 'paused' | 'skipped' | 'cancelled';
/** Why a chain paused. `user`: paused from the API. */
export type ChainPauseReason =
  | 'blocked'
  | 'error'
  | 'stopped'
  | 'step_limit'
  | 'push_conflict'
  | 'merge_conflict'
  | 'usage_limit'
  | 'missing_marker'
  | 'user';

/** Agent settings of one job (copied from the source chat unless given). */
export interface ChainJobSettings {
  backend: SessionBackend;
  modelId: string | null;
  claudeModel: string | null;
  antigravityModel: string | null;
  codexModel: string | null;
  thinkingMode: ThinkingMode;
  approvalMode: ApprovalMode;
  enabledMcpServers: string[];
}

export interface ChainJob extends ChainJobSettings {
  id: string;
  title: string;
  prompt: string;
  status: ChainJobStatus;
  /** The job's chat (created when the job starts). */
  sessionId: string | null;
  turnId: string | null;
  /** Commit of the job: the turn-end push commit, else HEAD when it moved during the job. */
  commitSha: string | null;
  reason: ChainPauseReason | null;
  message: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  attempts: number;
  /** Job IDs in this chain that must be `done` or `skipped` before this job starts (parallel mode). */
  dependsOn: string[];
  /** Temporary git worktree branch used while running this job in parallel (null for main checkout). */
  worktreeBranch?: string | null;
  /** Internal: path to the active worktree directory (cleared once merged or removed). */
  worktreePath?: string | null;
  /** HEAD when the job started (to find the job's commit when Always push is off). */
  baseSha?: string | null;
  /** Next start continues in the job's existing chat instead of a new one (resume, restart). */
  continueInChat?: boolean;
  /**
   * Set while the job's own chat resolves a conflict between its worktree branch and the main
   * checkout's branch (`branch`); cleared once the merge succeeds. Its next turn gets `conflictPrompt`.
   */
  mergeConflict?: MergeConflictInfo | null;
  /** Automatic conflict-resolution turns used since the last Resume (at most `MAX_MERGE_ATTEMPTS`). */
  mergeAttempts?: number;
}

export interface MergeConflictInfo {
  /** Files git reported as conflicting (may be empty for chains stored before this was recorded). */
  files: string[];
  /** Local branch of the main checkout the job merges into. */
  branch: string | null;
  /** What the last resolution turn left unfinished (unmerged files, markers), if anything. */
  unresolved?: string | null;
}

/** Most fallback agents a chain can name. */
export const MAX_FALLBACK_AGENTS = 3;

/** An agent allowed to take over after a usage limit. `model` null: keep the job's model for that agent. */
export interface ChainFallbackAgent {
  backend: SessionBackend;
  model: string | null;
}

export interface JobChain {
  id: string;
  workspaceId: string;
  sourceSessionId: string | null;
  title: string;
  status: JobChainStatus;
  pauseReason: ChainPauseReason | null;
  pauseMessage: string | null;
  /** Usage limit: when the quota resets (ms), if the usage data said so. */
  resumeAt: number | null;
  /** Resume by itself at `resumeAt`. */
  autoResume: boolean;
  /** Hand off the job (and subsequent jobs) to another available agent if the current agent hits its quota limit. */
  allowAgentFallback: boolean;
  /** Who takes over, in priority order. Empty: any available agent, local model last. */
  fallbackAgents: ChainFallbackAgent[];
  /** Run independent jobs concurrently in isolated git worktrees and merge them back when each finishes. */
  allowParallel: boolean;
  /** Maximum concurrent jobs when `allowParallel` is true (1..MAX_PARALLEL_JOBS). */
  maxParallel: number;
  /** Backends that hit their quota limit in this chain, mapped to their reset timestamp (ms). Internal bookkeeping. */
  exhaustedBackends?: Partial<Record<SessionBackend, number>>;
  /** Pause requested while a job runs: pause once it is over. */
  pauseRequested: boolean;
  /** The next job waits until another chat stops working in the folder. Not stored across restarts. */
  waitingForChat?: boolean;
  /** While `queued`: chains of the same repo that must finish before this one starts. */
  startAfter?: string[];
  /** Settings for jobs added later without their own. */
  defaults: ChainJobSettings;
  jobs: ChainJob[];
  createdAt: number;
  updatedAt: number;
}

export interface JobChainUpdatedEvent {
  type: 'job_chain_updated';
  chain: JobChain;
  /** Set when a summary note was just added to the source chat. */
  note?: StoredMessage;
}

export interface JobChainDeletedEvent {
  type: 'job_chain_deleted';
  chainId: string;
}

export type JobChainEvent = JobChainUpdatedEvent | JobChainDeletedEvent;

/** One turn fully over (after its turn-end commit/push), from `SessionManager.onTurnSettled`. */
export interface TurnSettled {
  sessionId: string;
  turnId: string;
  push: { status: Extract<AgentEvent, { type: 'git_sync' }>['status']; commitSha?: string; message: string } | null;
}

/** What the chain runner needs from `SessionManager` (kept narrow to avoid an import cycle). */
export interface ChainHost {
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    attachments?: MessageAttachment[],
    options?: { modelNote?: string }
  ): Promise<{ turnId: string }>;
  abortTurn(sessionId: string): boolean;
  isRunning(sessionId: string): boolean;
  /** True while the workspace's folder is being moved or relinked (no new job starts). */
  isRelocating?(workspaceId: string): boolean;
  /** True when `backend` is installed/signed in (or has a local model ready) and can run a job. */
  isBackendAvailable?(backend: SessionBackend): Promise<boolean>;
  /** Creates an isolated git worktree for a parallel job. Returns null when the workspace is not a git repo. */
  createJobWorktree?(
    workspaceId: string,
    sessionId: string,
    branchName: string
  ): Promise<{ path: string; branch: string } | null>;
  /** Merges a finished parallel job's worktree branch back into the main checkout and cleans up the worktree. */
  mergeJobWorktree?(
    workspaceId: string,
    worktreePath: string,
    branchName: string,
    jobTitle: string,
    /** `conflictFiles`: after a resolution turn, refuse to merge while these still hold conflict markers. */
    options?: { conflictFiles?: string[] }
  ): Promise<JobMergeResult>;
  /** Whether a job's branch is already in the main checkout (merged by hand, or the branch is gone). */
  isJobBranchMerged?(workspaceId: string, branchName: string): Promise<boolean>;
  /** Removes a parallel job's worktree and temporary branch without merging (e.g. on cancel or fresh restart). */
  removeJobWorktree?(workspaceId: string, worktreePath: string, branchName?: string | null): Promise<void>;
  readonly isStopping: boolean;
  readonly turnFiles: { inFolder(folder: string): Array<{ sessionId: string }> };
  /** True while chats or waiting messages of the repo go before a queued chain. */
  repoBusy?(workspaceId: string): boolean;
}

export interface JobInput {
  id?: unknown;
  title?: unknown;
  prompt?: unknown;
  dependsOn?: unknown;
  backend?: unknown;
  modelId?: unknown;
  claudeModel?: unknown;
  antigravityModel?: unknown;
  codexModel?: unknown;
  thinkingMode?: unknown;
  approvalMode?: unknown;
  enabledMcpServers?: unknown;
}

export interface CreateChainInput {
  workspaceId?: string;
  sourceSessionId?: string;
  title?: string;
  autoResume?: boolean;
  allowAgentFallback?: boolean;
  fallbackAgents?: unknown;
  allowParallel?: boolean;
  maxParallel?: unknown;
  /** Chain ids to wait for; the chain stays `queued` until they are done or cancelled. */
  startAfter?: unknown;
  jobs: JobInput[];
}

export interface RunningChainInfo {
  chainId: string;
  title: string;
  jobNumber: number;
  jobCount: number;
  sessionId: string | null;
  backend: SessionBackend;
}

const BACKENDS: SessionBackend[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'];
const BACKEND_LABELS: Record<SessionBackend, string> = {
  lmstudio: 'Local Model',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
};
const APPROVAL_MODES: ApprovalMode[] = ['ask', 'auto-edit', 'auto-all'];
const THINKING_MODES: ThinkingMode[] = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Fallback agent priority order when `from` hits its quota limit (prefers cloud agents before local). */
export function fallbackOrder(from: SessionBackend): SessionBackend[] {
  const cloud: SessionBackend[] = ['claude-code', 'antigravity', 'codex'];
  if (from === 'lmstudio') return cloud;
  return [...cloud.filter((b) => b !== from), 'lmstudio'];
}

/**
 * The agents a chain tries, in order, when `from` hits its usage limit: its own list, else
 * `fallbackOrder`, without `from` and the ones still marked exhausted. Also used by the forecast.
 */
export function fallbackCandidates(
  fallbackAgents: ChainFallbackAgent[],
  from: SessionBackend,
  exhausted: Partial<Record<SessionBackend, number>> | undefined,
  now: number
): ChainFallbackAgent[] {
  const agents = fallbackAgents.length ? fallbackAgents : fallbackOrder(from).map((backend) => ({ backend, model: null }));
  return agents.filter(({ backend }) => backend !== from && !((exhausted?.[backend] ?? 0) > now));
}

/** The first time an exhausted agent can work again. */
export function earliestReset(exhausted: Partial<Record<SessionBackend, number>> | undefined, now: number): number | null {
  const times = Object.values(exhausted ?? {}).filter((t): t is number => typeof t === 'number' && t > now);
  return times.length > 0 ? Math.min(...times) : null;
}

/** Valid entries only, one per agent, at most `MAX_FALLBACK_AGENTS`. */
export function parseFallbackAgents(value: unknown): ChainFallbackAgent[] {
  const out: ChainFallbackAgent[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const { backend, model } = (entry ?? {}) as { backend?: unknown; model?: unknown };
    if (!BACKENDS.includes(backend as SessionBackend) || out.some((a) => a.backend === backend)) continue;
    out.push({ backend: backend as SessionBackend, model: optString(model, null) });
    if (out.length === MAX_FALLBACK_AGENTS) break;
  }
  return out;
}

const MODEL_FIELDS = {
  lmstudio: 'modelId',
  'claude-code': 'claudeModel',
  antigravity: 'antigravityModel',
  codex: 'codexModel',
} as const;

/**
 * Settings a job's chat copies from the chat that started the chain. Same rules as the code
 * block **New chat** button (`web/src/utils/new-chat-from.ts`), except `approvalMode` defaults
 * to `auto-all` so unattended chain jobs do not stall waiting for approval: keep both in sync.
 */
export function jobSettingsFrom(source: Session | null | undefined): ChainJobSettings {
  return {
    backend: source?.backend ?? 'lmstudio',
    modelId: source?.modelId ?? null,
    claudeModel: source?.claudeModel ?? null,
    antigravityModel: source?.antigravityModel ?? null,
    codexModel: source?.codexModel ?? null,
    thinkingMode: source?.thinkingMode ?? 'default',
    approvalMode: 'auto-all',
    enabledMcpServers: source?.enabledMcpServers ?? [],
  };
}

/** Footer the model sees after the job prompt (never stored in the visible message). */
export function jobFooter(
  jobNumber: number,
  jobCount: number,
  title: string,
  options?: { worktreeBranch?: string | null; isLast?: boolean }
): string {
  const last = options?.isLast ?? jobNumber === jobCount;
  const gitLine = options?.worktreeBranch
    ? `- You are running in an isolated git worktree on branch \`${options.worktreeBranch}\` for parallel execution: commit your work on this branch, and do NOT switch branches or push directly to the main work branch. AgenticDeck will merge your branch back automatically when you finish.`
    : '- Commit and push your work as AGENTS.md says.';
  return [
    '---',
    `AgenticDeck job chain: job ${jobNumber} of ${jobCount} ("${title}").`,
    '- Finish this job completely; the next job starts in a new chat once you are done.',
    gitLine,
    last
      ? '- This is the last job: do the local build if AGENTS.md asks for one.'
      : '- Skip the local build: only the last job of the chain builds.',
    '- End your reply with a final line that is exactly `JOB DONE`, or `JOB BLOCKED: <reason>` if you cannot finish.',
  ].join('\n');
}

/** Prompt that continues an unfinished job in its own chat (resume, restart). */
export function continuePrompt(reason: ChainPauseReason | null, message: string | null): string {
  const why = reason ? ` It stopped before (${reasonLabel(reason)}${message ? `: ${message}` : ''}).` : '';
  return (
    `Continue this job where it stopped.${why} Check \`git status\` and what is already done first, ` +
    'then finish the remaining work.'
  );
}

/**
 * Prompt that asks a parallel job's own chat to resolve the conflict between its worktree branch
 * and the main checkout's local branch, so the chain can merge it.
 */
export function conflictPrompt(conflict: MergeConflictInfo, jobBranch: string | null): string {
  const target = conflict.branch ?? 'work';
  const files = conflict.files.length > 0 ? conflict.files.map((f) => `- \`${f}\``) : ['- (git lists them when you merge)'];
  return [
    `AgenticDeck could not merge this job's branch${jobBranch ? ` \`${jobBranch}\`` : ''} into the local \`${target}\` branch: both changed the same lines. Conflicting files:`,
    ...files,
    ...(conflict.unresolved ? ['', `Your last attempt left it unfinished: ${conflict.unresolved}`] : []),
    '',
    'Resolve it here, in this worktree:',
    `1. Merge the local \`${target}\` branch into this job's branch: \`git merge ${target}\` (it is a local branch this worktree already sees: don't fetch or pull).`,
    `2. Resolve every conflict keeping the intent of both sides: what this job did and what already landed on \`${target}\`.`,
    '3. Rerun the tests affected by the conflicting files and fix what breaks.',
    '4. Commit the merge on this branch.',
    '',
    "Do not push, do not switch branches, and do not discard either side (no `git merge --abort`, no `git reset --hard`, no taking one side's version of a whole file).",
    'End your reply with a final line that is exactly `JOB DONE` once the merge is committed, or `JOB BLOCKED: <reason>` if you cannot resolve it.',
  ].join('\n');
}

export function reasonLabel(reason: ChainPauseReason): string {
  switch (reason) {
    case 'blocked':
      return 'blocked';
    case 'error':
      return 'error';
    case 'stopped':
      return 'stopped by the user';
    case 'step_limit':
      return 'step limit';
    case 'push_conflict':
      return 'push conflict';
    case 'merge_conflict':
      return 'merge conflict';
    case 'usage_limit':
      return 'usage limit';
    case 'missing_marker':
      return 'no JOB DONE line';
    case 'user':
      return 'paused by the user';
  }
}

/** The reply's final line: `JOB DONE`, `JOB BLOCKED: <reason>`, or neither. Markdown emphasis is ignored. */
export function parseJobMarker(text: string): { kind: 'done' } | { kind: 'blocked'; reason: string } | { kind: 'none' } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = (lines[lines.length - 1] ?? '').replace(/^[>*_`\s]+|[*_`\s]+$/g, '');
  if (/^JOB DONE\.?$/i.test(last)) return { kind: 'done' };
  const blocked = /^JOB BLOCKED\b\s*:?\s*(.*)$/i.exec(last);
  if (blocked) return { kind: 'blocked', reason: blocked[1]!.replace(/[*_`]+$/g, '').trim() || 'no reason given' };
  return { kind: 'none' };
}

/**
 * Rough check for "the agent ran out of quota" errors. Same pattern as `isQuotaError` in
 * `web/src/components/Handover.tsx` (Agent handover): keep the two in sync.
 */
export function isQuotaError(error: string): boolean {
  return /usage limit|rate limit|quota|limit reached|hit your (?:[\w-]+ )*limit|resets? (at|in)|too many requests|\b429\b/i.test(error);
}

/**
 * A job reply that is only the agent's usage-limit notice. The Claude CLI ends the turn normally
 * when the limit hits mid-turn ("You've hit your 5-hour limit · resets 1am (America/Sao_Paulo)"),
 * so the chain sees a reply without a JOB line instead of a turn error.
 */
export function isLimitReply(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 400 && isQuotaError(t);
}

/** Offset of a time zone from UTC at an instant, in ms (`undefined` = this computer's zone). */
function zoneOffset(t: number, timeZone: string | undefined): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(t);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(t / 1000) * 1000;
}

/** Calendar date of an instant in a time zone. */
function zoneDate(t: number, timeZone: string | undefined): { y: number; m: number; d: number } {
  const local = new Date(t + zoneOffset(t, timeZone));
  return { y: local.getUTCFullYear(), m: local.getUTCMonth(), d: local.getUTCDate() };
}

/** The instant a wall-clock time happens in a time zone. */
function zoneTime(y: number, m: number, d: number, h: number, min: number, timeZone: string | undefined): number {
  const guess = Date.UTC(y, m, d, h, min);
  const first = guess - zoneOffset(guess, timeZone);
  return guess - zoneOffset(first, timeZone);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Wall-clock reset time as the Claude CLI writes it: "resets 1am (America/Sao_Paulo)",
 * "resets 3:30pm", "resets Dec 24, 1am (UTC)". The next such time after `now`.
 */
function resetFromClock(text: string, now: number): number | null {
  const m =
    /resets?\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)\s]+)\))?/i.exec(
      text
    );
  if (!m) return null;
  let h = Number(m[3]) % 12;
  if (m[5]!.toLowerCase() === 'pm') h += 12;
  const min = m[4] ? Number(m[4]) : 0;
  if (min > 59) return null;
  let zone: string | undefined = m[6];
  try {
    if (zone) new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = undefined;
  }
  const today = zoneDate(now, zone);
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  if (m[1] && month >= 0) {
    for (const y of [today.y, today.y + 1]) {
      const t = zoneTime(y, month, Number(m[2]), h, min, zone);
      if (t > now) return t;
    }
    return null;
  }
  for (let add = 0; add <= 1; add++) {
    const t = zoneTime(today.y, today.m, today.d + add, h, min, zone);
    if (t > now) return t;
  }
  return null;
}

/**
 * Reset time named in an error text: `…|<unix seconds>` (Claude), an ISO date, or a wall-clock
 * time ("resets 1am (America/Sao_Paulo)"). `now` is when the text was written.
 */
export function resetFromError(text: string, now = Date.now()): number | null {
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) {
    const t = Number(epoch[1]) * 1000;
    if (t > now) return t;
  }
  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/.exec(text);
  if (iso) {
    const t = Date.parse(iso[0]);
    if (!Number.isNaN(t) && t > now) return t;
  }
  return resetFromClock(text, now);
}

/** When a usage limit gives no reset time, try again after this long. */
export const USAGE_RETRY_MS = 60 * 60 * 1000;

/**
 * When the usage limit that stopped the job resets: the latest future reset of the full windows.
 * Windows already past their reset time count as reset (same view as `GET /api/usage`).
 */
export function usageResetAt(windows: UsageWindow[] | null | undefined, now = Date.now()): number | null {
  const full = expireUsageWindows(windows ?? [], now).filter((w) => {
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    return !Number.isNaN(t) && t > now && (w.usedPercent >= 100 || /reject|exceed/i.test(w.status ?? ''));
  });
  if (full.length === 0) return null;
  return Math.max(...full.map((w) => Date.parse(w.resetsAt!)));
}

type Outcome =
  | { kind: 'complete'; turnId: string; status: 'completed' | 'aborted' | 'max_steps' }
  | { kind: 'error'; turnId: string; error: string };

type ChainListener = (event: JobChainEvent) => void;

/** A chain that will still start jobs by itself: running, or resuming after a usage limit. */
export function isActiveChain(chain: Pick<JobChain, 'status' | 'autoResume' | 'resumeAt'>): boolean {
  if (chain.status === 'running' || chain.status === 'waiting') return true;
  return chain.status === 'paused' && chain.autoResume && Boolean(chain.resumeAt);
}

export class ChainError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400
  ) {
    super(message);
  }
}

export class JobChainRunner {
  private readonly chains = new Map<string, JobChain>();
  private readonly listeners = new Set<ChainListener>();
  /** Turn result per job chat, from `turn_complete` / `turn_error`, until the turn settles. */
  private readonly outcomes = new Map<string, Outcome>();
  /** Job sessions currently waiting for an approval prompt. */
  private readonly waitingSessions = new Set<string>();
  /** Chains whose running jobs were aborted by `pause()` and are settling before entering `paused`. */
  private readonly userPausing = new Set<string>();
  /** Jobs currently awaiting `startTurn` (before the turn registers with `host`). */
  private readonly startingJobs = new Set<string>();
  /** Jobs currently inside `onSettled` (head check, worktree merge, or quota reset lookup). */
  private readonly settlingJobs = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private tickScheduled = false;
  private ticking: Promise<void> = Promise.resolve();
  private started = false;
  private disposed = false;

  /** Usage windows for a backend (usage-limit reset time). Replaceable in tests. */
  usageWindows: (backend: SessionBackend) => Promise<UsageWindow[] | null> = async (backend) => {
    if (backend === 'claude-code') return this.db.getMeta<{ windows: UsageWindow[] }>('claudeUsage')?.windows ?? null;
    if (backend === 'antigravity') return getAntigravityUsage().catch(() => null);
    if (backend === 'codex') return (await getCodexUsage().catch(() => null))?.windows ?? null;
    return null;
  };

  /** Whether a fallback backend is ready to run a job right now. Replaceable in tests. */
  isBackendAvailable: (backend: SessionBackend) => Promise<boolean> = async (backend) => {
    if (this.host.isBackendAvailable) return this.host.isBackendAvailable(backend);
    if (backend === 'claude-code') {
      const s = await detectClaudeCli().catch(() => null);
      return Boolean(s?.available && s.authenticated);
    }
    if (backend === 'antigravity') {
      const s = await detectAntigravityCli().catch(() => null);
      return Boolean(s?.available && s.authenticated);
    }
    return false;
  };

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ChainHost
  ) {
    for (const raw of this.db.listJobChainRows()) {
      const chain = sanitizeChain(raw);
      if (chain) this.chains.set(chain.id, chain);
    }
    this.host.subscribe((event) => this.onEvent(event));
    this.host.onTurnSettled((s) => {
      void this.onSettled(s).catch(() => {});
    });
  }

  subscribe(listener: ChainListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Called once the daemon is up: picks up chains that were running before a restart (an
   * interrupted job continues in its own chat), re-arms auto-resume timers, and starts work.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const chain of [...this.chains.values()]) {
      if (chain.status === 'running' || chain.status === 'waiting') {
        for (const job of chain.jobs.filter((j) => j.status === 'running')) {
          await this.recoverJob(chain, job);
        }
        if (chain.status === 'waiting') chain.status = 'running';
        this.save(chain);
      } else if (chain.status === 'paused') {
        if (this.isOrphanedPausedChain(chain)) {
          this.removeChain(chain);
          continue;
        }
        await this.reclassifyLimitPause(chain).catch(() => {});
        this.armTimer(chain);
      } else if (chain.status === 'queued' && chain.sourceSessionId && !this.db.getSession(chain.sourceSessionId)) {
        this.removeChain(chain);
      }
    }
    this.schedule();
  }

  /** Stops timers and new work (daemon shutting down); stored state is kept for the restart. */
  dispose(): void {
    this.disposed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  list(workspaceId?: string): JobChain[] {
    return [...this.chains.values()]
      .filter((c) => !workspaceId || c.workspaceId === workspaceId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(publicChain);
  }

  get(id: string): JobChain | null {
    const chain = this.chains.get(id);
    return chain ? publicChain(chain) : null;
  }

  /** Chains that are running (also between two jobs), for the close warning. */
  runningChains(): RunningChainInfo[] {
    const out: RunningChainInfo[] = [];
    for (const chain of this.chains.values()) {
      if (chain.status !== 'running' && chain.status !== 'waiting') continue;
      const index = chain.jobs.findIndex((j) => j.status === 'running' || j.status === 'pending');
      if (index < 0) continue;
      const job = chain.jobs[index]!;
      out.push({
        chainId: chain.id,
        title: chain.title,
        jobNumber: index + 1,
        jobCount: chain.jobs.length,
        sessionId: job.status === 'running' ? job.sessionId : chain.sourceSessionId,
        backend: job.backend,
      });
    }
    return out;
  }

  /**
   * Unfinished chains that hold back a message queued for the repo: active ones, and paused ones it
   * already waited for (`remembered`). A job chat of a chain never waits for that chain.
   */
  blockingChains(workspaceIds: ReadonlySet<string>, sessionId: string | null, remembered: readonly string[] = []): JobChain[] {
    return [...this.chains.values()]
      .filter(
        (c) =>
          workspaceIds.has(c.workspaceId) &&
          !(sessionId && c.jobs.some((j) => j.sessionId === sessionId)) &&
          (isActiveChain(c) || (c.status === 'paused' && remembered.includes(c.id)))
      )
      .map(publicChain);
  }

  create(input: CreateChainInput): JobChain {
    const source = input.sourceSessionId ? this.db.getSession(input.sourceSessionId) : null;
    if (input.sourceSessionId && !source) throw new ChainError(`Session not found: ${input.sourceSessionId}`, 404);
    const workspaceId = input.workspaceId ?? source?.workspaceId;
    if (!workspaceId) throw new ChainError('workspaceId or sourceSessionId is required.');
    if (!this.db.getWorkspace(workspaceId)) throw new ChainError(`Workspace not found: ${workspaceId}`, 404);
    if (source && source.workspaceId !== workspaceId) throw new ChainError('The source chat belongs to another workspace.');
    if (!Array.isArray(input.jobs) || input.jobs.length === 0) throw new ChainError('A chain needs at least one job.');
    if (input.jobs.length > MAX_CHAIN_JOBS) throw new ChainError(`A chain can have at most ${MAX_CHAIN_JOBS} jobs.`);
    const defaults = jobSettingsFrom(source);
    const jobs = input.jobs.map((j, i) => buildJob(j, defaults, i));
    resolveJobDependencies(input.jobs, jobs);
    const startAfter = this.waitList(input.startAfter, workspaceId);
    const now = Date.now();
    const title =
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, MAX_JOB_TITLE_LENGTH)
        : jobs.length === 1
          ? jobs[0]!.title
          : `${jobs[0]!.title} + ${jobs.length - 1} more`;
    const chain: JobChain = {
      id: `chain_${crypto.randomUUID().slice(0, 10)}`,
      workspaceId,
      sourceSessionId: source?.id ?? null,
      title,
      status: startAfter.length > 0 ? 'queued' : 'running',
      ...(startAfter.length > 0 ? { startAfter } : {}),
      pauseReason: null,
      pauseMessage: null,
      resumeAt: null,
      autoResume: input.autoResume === true,
      allowAgentFallback: input.allowAgentFallback === true,
      fallbackAgents: parseFallbackAgents(input.fallbackAgents),
      allowParallel: input.allowParallel === true,
      maxParallel: clampMaxParallel(input.maxParallel),
      pauseRequested: false,
      defaults,
      jobs,
      createdAt: now,
      updatedAt: now,
    };
    this.chains.set(chain.id, chain);
    this.changed(chain);
    this.schedule();
    return publicChain(chain);
  }

  update(
    id: string,
    patch: {
      title?: unknown;
      autoResume?: unknown;
      allowAgentFallback?: unknown;
      fallbackAgents?: unknown;
      allowParallel?: unknown;
      maxParallel?: unknown;
      /** Queued chains only; an empty list starts the chain now. */
      startAfter?: unknown;
    }
  ): JobChain {
    const chain = this.require(id);
    if (patch.startAfter !== undefined) this.setStartAfter(chain, patch.startAfter);
    if (typeof patch.title === 'string' && patch.title.trim()) chain.title = patch.title.trim().slice(0, MAX_JOB_TITLE_LENGTH);
    if (typeof patch.autoResume === 'boolean') {
      chain.autoResume = patch.autoResume;
      this.armTimer(chain);
    }
    if (typeof patch.allowAgentFallback === 'boolean') {
      chain.allowAgentFallback = patch.allowAgentFallback;
    }
    if (Array.isArray(patch.fallbackAgents)) chain.fallbackAgents = parseFallbackAgents(patch.fallbackAgents);
    if (typeof patch.allowParallel === 'boolean') {
      chain.allowParallel = patch.allowParallel;
    }
    if (patch.maxParallel !== undefined) {
      chain.maxParallel = clampMaxParallel(patch.maxParallel, chain.maxParallel);
    }
    this.changed(chain);
    if (chain.status === 'running' || chain.status === 'queued') this.schedule();
    return publicChain(chain);
  }

  private setStartAfter(chain: JobChain, value: unknown): void {
    if (chain.status !== 'queued') throw new ChainError(`Only a queued chain can change what it waits for (it is ${chain.status}).`, 409);
    const wait = this.waitList(value, chain.workspaceId);
    const seen = new Set<string>();
    const leadsBack = (id: string): boolean => {
      if (id === chain.id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return (this.chains.get(id)?.startAfter ?? []).some(leadsBack);
    };
    if (wait.some(leadsBack)) throw new ChainError('These chains would wait for each other.');
    if (wait.length > 0) {
      chain.startAfter = wait;
    } else {
      delete chain.startAfter;
      chain.status = 'running';
    }
  }

  /** The chains in `value` still to wait for, all of the same repo as `workspaceId`. */
  private waitList(value: unknown, workspaceId: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new ChainError('startAfter must be a list of chain ids.');
    const group = repoWorkspaceIds(this.db, workspaceId);
    const out: string[] = [];
    for (const id of value) {
      const other = typeof id === 'string' ? this.chains.get(id) : undefined;
      // Finished or deleted meanwhile: nothing to wait for
      if (!other || other.status === 'done' || other.status === 'cancelled' || out.includes(other.id)) continue;
      if (!group.has(other.workspaceId)) throw new ChainError('A chain can only wait for chains of the same repo.');
      out.push(other.id);
    }
    return out;
  }

  /** Starts a queued chain once its chains are over and nothing in the repo goes first. */
  private releaseQueued(chain: JobChain): boolean {
    const wait = chain.startAfter ?? [];
    const left = wait.filter((id) => {
      const status = this.chains.get(id)?.status;
      return status !== undefined && status !== 'done' && status !== 'cancelled';
    });
    if (left.length !== wait.length) {
      chain.startAfter = left;
      this.changed(chain);
    }
    if (left.length > 0 || this.host.repoBusy?.(chain.workspaceId)) return false;
    delete chain.startAfter;
    chain.status = 'running';
    this.changed(chain);
    return true;
  }

  /** Pauses the chain now, stopping any running jobs while keeping their chats and worktrees for resume. */
  pause(id: string): JobChain {
    const chain = this.require(id);
    if (chain.status === 'done' || chain.status === 'cancelled') throw new ChainError(`The chain is ${chain.status}.`, 409);
    if ((chain.status as JobChainStatus) === 'paused') return publicChain(chain);
    if (chain.status === 'queued') throw new ChainError('The chain is queued: start it or cancel it.', 409);
    const running = chain.jobs.filter((j) => j.status === 'running');
    if (running.length === 0) {
      this.userPausing.delete(chain.id);
      this.pauseChain(chain, 'user', null);
      return publicChain(chain);
    }
    this.userPausing.add(chain.id);
    chain.pauseRequested = true;
    for (const job of running) {
      if (job.sessionId) this.waitingSessions.delete(job.sessionId);
      const aborted = job.sessionId ? this.host.abortTurn(job.sessionId) : false;
      if (!aborted && !this.startingJobs.has(job.id) && !this.settlingJobs.has(job.id)) {
        job.status = 'paused';
        job.reason = 'user';
        job.message = null;
        job.finishedAt = Date.now();
      }
    }
    if ((chain.status as JobChainStatus) === 'paused') return publicChain(chain);
    if (chain.jobs.some((j) => j.status === 'running')) {
      this.changed(chain);
    } else {
      this.userPausing.delete(chain.id);
      this.pauseChain(chain, 'user', null);
    }
    return publicChain(chain);
  }

  /**
   * Resumes a paused chain: from `fromJobId` when given (earlier unfinished jobs are skipped,
   * that job and the later ones run again), else from the first unfinished job. A paused job
   * continues in its own chat unless `fresh` is set.
   */
  resume(id: string, options: { fromJobId?: string; fresh?: boolean } = {}): JobChain {
    const chain = this.require(id);
    if (chain.status !== 'paused') throw new ChainError(`Only a paused chain can be resumed (it is ${chain.status}).`, 409);
    const now = Date.now();
    const pausedAtLimit = chain.pauseReason === 'usage_limit' && chain.resumeAt && chain.resumeAt > now;
    const resetJobForRestart = (job: ChainJob, continueInChat: boolean, resumeConflict = false) => {
      // A merge conflict resumes its resolution in the job's worktree with fresh attempts. Kept
      // even without the chat or worktree: `startJob` first checks whether it was merged by hand.
      if (resumeConflict && job.status === 'paused' && job.reason === 'merge_conflict' && job.worktreeBranch) {
        job.status = 'pending';
        job.continueInChat = true;
        job.mergeAttempts = 0;
        job.mergeConflict ??= { files: [], branch: null };
        return;
      }
      job.status = 'pending';
      job.continueInChat = continueInChat;
      if (!continueInChat) {
        if (job.worktreePath) {
          void this.host.removeJobWorktree?.(chain.workspaceId, job.worktreePath, job.worktreeBranch).catch(() => {});
        }
        job.sessionId = null;
        job.turnId = null;
        job.commitSha = null;
        job.reason = null;
        job.message = null;
        job.worktreePath = null;
        job.worktreeBranch = null;
        job.mergeConflict = null;
        job.mergeAttempts = 0;
      }
    };

    if (options.fromJobId) {
      const index = chain.jobs.findIndex((j) => j.id === options.fromJobId);
      if (index < 0) throw new ChainError(`Job not found: ${options.fromJobId}`, 404);
      const target = chain.jobs[index]!;
      if (pausedAtLimit && chain.allowAgentFallback && target.status === 'paused' && target.reason === 'usage_limit') {
        this.markBackendExhausted(chain, target.backend, chain.resumeAt!, now);
      }
      if (chain.allowParallel) {
        const dependents = transitiveDependents(chain.jobs, target.id);
        const prereqs = transitivePrerequisites(chain.jobs, target.id);
        for (const job of chain.jobs) {
          if (prereqs.has(job.id) && job.status !== 'done') {
            job.status = 'skipped';
          } else if (job.id === target.id || dependents.has(job.id)) {
            const continueInChat =
              job.id === target.id &&
              !options.fresh &&
              job.status === 'paused' &&
              Boolean(job.sessionId && this.db.getSession(job.sessionId));
            resetJobForRestart(job, continueInChat, job.id === target.id && !options.fresh);
          }
        }
      } else {
        chain.jobs.forEach((job, i) => {
          if (i < index) {
            if (job.status !== 'done') job.status = 'skipped';
            return;
          }
          const continueInChat =
            i === index && !options.fresh && job.status === 'paused' && Boolean(job.sessionId && this.db.getSession(job.sessionId));
          if (i === index || job.status !== 'pending') {
            resetJobForRestart(job, continueInChat);
          }
        });
      }
    } else {
      for (const job of chain.jobs) {
        if (job.status !== 'paused') continue;
        if (pausedAtLimit && chain.allowAgentFallback && job.reason === 'usage_limit') {
          this.markBackendExhausted(chain, job.backend, chain.resumeAt!, now);
        }
        const continueInChat = !options.fresh && Boolean(job.sessionId && this.db.getSession(job.sessionId));
        resetJobForRestart(job, continueInChat, !options.fresh);
      }
    }
    chain.status = 'running';
    chain.pauseReason = null;
    chain.pauseMessage = null;
    chain.resumeAt = null;
    chain.pauseRequested = false;
    this.userPausing.delete(chain.id);
    this.clearTimer(chain.id);
    this.changed(chain);
    this.schedule();
    return publicChain(chain);
  }

  /** Agents this chain found over their limit, with when they reset (for the forecast). */
  exhaustedBackends(id: string): Partial<Record<SessionBackend, number>> {
    return { ...this.chains.get(id)?.exhaustedBackends };
  }

  /** Cancels the chain; a running job's turn is stopped. */
  cancel(id: string): JobChain {
    const chain = this.require(id);
    if (chain.status === 'done' || chain.status === 'cancelled') return publicChain(chain);
    chain.status = 'cancelled';
    delete chain.startAfter;
    chain.pauseRequested = false;
    chain.resumeAt = null;
    this.userPausing.delete(chain.id);
    this.clearTimer(chain.id);
    for (const job of chain.jobs) {
      if (job.sessionId) this.waitingSessions.delete(job.sessionId);
      if (job.worktreePath) {
        void this.host.removeJobWorktree?.(chain.workspaceId, job.worktreePath, job.worktreeBranch).catch(() => {});
        job.worktreePath = null;
      }
      if (job.status === 'running') {
        if (job.sessionId) this.host.abortTurn(job.sessionId);
        job.status = 'cancelled';
        job.finishedAt = Date.now();
      } else if (job.status === 'pending' || job.status === 'paused') {
        job.status = 'cancelled';
      }
    }
    this.finishWithNote(chain);
    return publicChain(chain);
  }

  /** Deletes the chain (stopping any running job turns and cleaning up worktrees/timers). */
  delete(id: string): JobChain {
    const chain = this.require(id);
    this.removeChain(chain);
    return publicChain(chain);
  }

  /**
   * Called after a chat is deleted: cleans up any paused chain that referenced it when neither
   * its source chat nor any of its job chats remain in the database.
   */
  onSessionDeleted(sessionId: string): void {
    for (const chain of [...this.chains.values()]) {
      const referenced =
        chain.sourceSessionId === sessionId || chain.jobs.some((j) => j.sessionId === sessionId);
      // A queued chain whose source chat is gone would start unseen
      const unseen = chain.status === 'queued' && chain.sourceSessionId === sessionId;
      if (unseen || (referenced && this.isOrphanedPausedChain(chain))) {
        this.removeChain(chain);
      }
    }
  }

  /**
   * Replaces the chain's pending jobs with `jobs`, in order (after the jobs that already started).
   * An entry with the `id` of a pending job edits it; one without an id adds a job; pending jobs
   * that are not listed are removed.
   */
  editPendingJobs(id: string, jobs: JobInput[]): JobChain {
    const chain = this.require(id);
    if (chain.status === 'done' || chain.status === 'cancelled') throw new ChainError(`The chain is ${chain.status}.`, 409);
    if (!Array.isArray(jobs)) throw new ChainError('jobs must be a list.');
    const fixed = chain.jobs.filter((j) => j.status !== 'pending');
    const pending = new Map(chain.jobs.filter((j) => j.status === 'pending').map((j) => [j.id, j]));
    if (fixed.length + jobs.length === 0) throw new ChainError('A chain needs at least one job.');
    if (fixed.length + jobs.length > MAX_CHAIN_JOBS) throw new ChainError(`A chain can have at most ${MAX_CHAIN_JOBS} jobs.`);
    const next = jobs.map((input, i) => {
      const existing = typeof input.id === 'string' ? pending.get(input.id) : undefined;
      if (typeof input.id === 'string' && !existing) throw new ChainError(`Not a pending job: ${input.id}`, 409);
      const base = existing ? { ...chain.defaults, ...pickSettings(existing) } : chain.defaults;
      const built = buildJob({ title: existing?.title, prompt: existing?.prompt, ...stripUndefined(input) }, base, fixed.length + i);
      return existing
        ? { ...built, id: existing.id, dependsOn: [...existing.dependsOn], continueInChat: existing.continueInChat }
        : built;
    });
    const existingIds = new Map<string, string>(fixed.map((j) => [j.id, j.id]));
    resolveJobDependencies(jobs, next, existingIds);
    chain.jobs = [...fixed, ...next];
    this.changed(chain);
    if (chain.status === 'running') this.schedule();
    return publicChain(chain);
  }

  /** Runs `tick` soon, one at a time. */
  schedule(): void {
    if (this.tickScheduled || this.disposed || !this.started) return;
    this.tickScheduled = true;
    setTimeout(() => {
      this.tickScheduled = false;
      this.ticking = this.ticking.then(() => this.tick()).catch(() => {});
    }, 0);
  }

  /** Waits for the scheduled work (tests). */
  async idle(): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
    await this.ticking;
  }

  // ---- Internals ----

  /** Starts the next job(s) of each running chain whose workspace has capacity and ready jobs. */
  private async tick(): Promise<void> {
    if (this.disposed || this.host.isStopping) return;
    const mainBusyWorkspaces = new Set<string>();
    for (const c of this.chains.values()) {
      if (c.jobs.some((j) => j.status === 'running' && !j.worktreePath)) mainBusyWorkspaces.add(c.workspaceId);
    }
    const ordered = [...this.chains.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const chain of ordered) {
      if (this.disposed || this.host.isStopping) return;
      if (chain.status === 'queued' && !this.releaseQueued(chain)) continue;
      if (chain.status !== 'running' && chain.status !== 'waiting') continue;
      const workspace = this.db.getWorkspace(chain.workspaceId);
      if (!workspace) {
        // Workspace removed: nothing left to run in
        this.chains.delete(chain.id);
        continue;
      }
      const runningJobs = chain.jobs.filter((j) => j.status === 'running');
      if (chain.pauseRequested) {
        if (runningJobs.length === 0) {
          const pausedJob = chain.jobs.find((j) => j.status === 'paused');
          this.pauseChain(chain, pausedJob?.reason ?? 'user', pausedJob?.message ?? null);
        }
        continue;
      }

      if (!chain.allowParallel) {
        if (runningJobs.length > 0) continue;
        const job = chain.jobs.find((j) => j.status === 'pending');
        if (mainBusyWorkspaces.has(chain.workspaceId) && job) {
          this.setWaitingForChat(chain, true);
          continue;
        }
        if (!job) {
          if (mainBusyWorkspaces.has(chain.workspaceId)) continue;
          const pausedJob = chain.jobs.find((j) => j.status === 'paused');
          if (pausedJob) {
            this.pauseChain(chain, pausedJob.reason ?? 'error', pausedJob.message);
          } else {
            chain.status = 'done';
            this.finishWithNote(chain);
          }
          continue;
        }
        // Another chat is working (or still committing) in the shared checkout: wait for it
        if (this.host.turnFiles.inFolder(workspace.path).length > 0) {
          this.setWaitingForChat(chain, this.otherChatWorking(chain, workspace.path));
          continue;
        }
        if (this.host.isRelocating?.(chain.workspaceId)) continue;
        mainBusyWorkspaces.add(chain.workspaceId);
        await this.startJob(chain, job, workspace.path, false);
        continue;
      }

      // Parallel-capable DAG mode
      if (!chain.jobs.some((j) => j.status === 'pending' || j.status === 'running')) {
        const pausedJob = chain.jobs.find((j) => j.status === 'paused');
        if (pausedJob) {
          this.pauseChain(chain, pausedJob.reason ?? 'error', pausedJob.message);
        } else {
          chain.status = 'done';
          this.finishWithNote(chain);
        }
        continue;
      }

      const byId = new Map(chain.jobs.map((j) => [j.id, j]));
      const readyJobs = chain.jobs.filter(
        (j) =>
          j.status === 'pending' &&
          j.dependsOn.every((depId) => {
            const dep = byId.get(depId);
            return !dep || dep.status === 'done' || dep.status === 'skipped';
          })
      );

      if (readyJobs.length === 0) {
        if (runningJobs.length === 0) {
          const pausedJob = chain.jobs.find((j) => j.status === 'paused');
          this.pauseChain(
            chain,
            pausedJob?.reason ?? 'error',
            pausedJob?.message ?? 'Remaining jobs are waiting on unfinished dependencies.'
          );
        }
        continue;
      }

      // Without "Always push" nothing commits a job's changes, so a new worktree would not
      // see earlier jobs' work: run one job at a time in the main checkout instead.
      if (!workspace.autoPush) {
        if (runningJobs.length > 0) continue;
        if (mainBusyWorkspaces.has(chain.workspaceId)) {
          this.setWaitingForChat(chain, true);
          continue;
        }
        if (this.host.turnFiles.inFolder(workspace.path).length > 0) {
          this.setWaitingForChat(chain, this.otherChatWorking(chain, workspace.path));
          continue;
        }
        if (this.host.isRelocating?.(chain.workspaceId)) continue;
        // A paused job may have left partial changes in this folder
        const pausedJob = chain.jobs.find((j) => j.status === 'paused');
        if (pausedJob) {
          this.pauseChain(chain, pausedJob.reason ?? 'error', pausedJob.message);
          continue;
        }
        mainBusyWorkspaces.add(chain.workspaceId);
        await this.startJob(chain, readyJobs[0]!, workspace.path, false);
        continue;
      }

      const limit = clampMaxParallel(chain.maxParallel);
      const slots = Math.max(0, limit - runningJobs.length);
      if (slots === 0) continue;
      if (this.host.isRelocating?.(chain.workspaceId)) continue;

      const toStart = readyJobs.slice(0, slots);
      const mainBusy =
        mainBusyWorkspaces.has(chain.workspaceId) || this.host.turnFiles.inFolder(workspace.path).length > 0;
      const useWorktree = runningJobs.length > 0 || toStart.length > 1 || mainBusy;

      if (!useWorktree) {
        mainBusyWorkspaces.add(chain.workspaceId);
        await this.startJob(chain, toStart[0]!, workspace.path, false);
        continue;
      }

      if (!this.host.createJobWorktree) {
        if (!mainBusy && runningJobs.length === 0) {
          mainBusyWorkspaces.add(chain.workspaceId);
          await this.startJob(chain, toStart[0]!, workspace.path, false);
        } else if (runningJobs.length === 0) {
          this.setWaitingForChat(chain, this.otherChatWorking(chain, workspace.path));
        }
        continue;
      }

      for (const job of toStart) {
        if (this.disposed || this.host.isStopping) return;
        if ((chain.status !== 'running' && chain.status !== 'waiting') || chain.pauseRequested) break;
        const usedMain = await this.startJob(chain, job, workspace.path, true, !mainBusy && runningJobs.length === 0);
        if (usedMain) {
          // Workspace is not a git repo; fell back to single-job main checkout execution
          mainBusyWorkspaces.add(chain.workspaceId);
          break;
        }
      }
      if (
        chain.pauseRequested &&
        (chain.status === 'running' || chain.status === 'waiting') &&
        !chain.jobs.some((j) => j.status === 'running')
      ) {
        const pausedJob = chain.jobs.find((j) => j.status === 'paused');
        this.pauseChain(chain, pausedJob?.reason ?? 'user', pausedJob?.message ?? null);
        continue;
      }
      // Not a git repo (no worktree) while the folder is busy: nothing could start
      if (mainBusy && !chain.jobs.some((j) => j.status === 'running') && chain.status === 'running') {
        this.setWaitingForChat(chain, this.otherChatWorking(chain, workspace.path));
      }
    }
  }

  /** True when a chat that isn't one of this chain's jobs is working in the folder. */
  private otherChatWorking(chain: JobChain, folder: string): boolean {
    const own = new Set(chain.jobs.map((j) => j.sessionId));
    const otherTurn = this.host.turnFiles.inFolder(folder).some((t) => !own.has(t.sessionId));
    const otherChainJob = [...this.chains.values()].some(
      (c) => c.id !== chain.id && c.workspaceId === chain.workspaceId && c.jobs.some((j) => j.status === 'running' && !j.worktreePath)
    );
    return otherTurn || otherChainJob;
  }

  private setWaitingForChat(chain: JobChain, waiting: boolean): void {
    if (Boolean(chain.waitingForChat) === waiting) return;
    chain.waitingForChat = waiting;
    this.changed(chain);
  }

  /**
   * Starts a single job. Returns `true` when it ran directly in the main checkout (e.g. sequential
   * or non-git fallback), `false` when it used an isolated worktree or did not start.
   */
  private async startJob(
    chain: JobChain,
    job: ChainJob,
    cwd: string,
    useWorktree: boolean,
    allowMainFallback = false
  ): Promise<boolean> {
    if (job.mergeConflict && job.worktreeBranch && (await this.conflictJobSettled(chain, job))) return false;
    if (chain.allowAgentFallback) {
      const now = Date.now();
      this.pruneExhaustedBackends(chain, now);
      const exhaustedUntil = chain.exhaustedBackends?.[job.backend];
      if (exhaustedUntil && exhaustedUntil > now) {
        const fallback = await this.pickFallbackBackend(chain, job.backend, now);
        if (this.disposed || this.host.isStopping || (chain.status !== 'running' && chain.status !== 'waiting') || chain.pauseRequested) {
          this.schedule();
          return false;
        }
        if (!fallback) {
          job.status = 'paused';
          job.reason = 'usage_limit';
          job.message = 'All available agents have reached their usage limit.';
          chain.resumeAt = this.earliestResetAt(chain, now) ?? exhaustedUntil;
          if (!chain.jobs.some((j) => j.status === 'running')) {
            this.pauseChain(chain, 'usage_limit', job.message);
          } else {
            chain.pauseRequested = true;
            this.changed(chain);
          }
          return false;
        }
        this.switchAgent(job, fallback, Boolean(job.continueInChat));
      }
    }

    let session = job.continueInChat && job.sessionId ? this.db.getSession(job.sessionId) : null;
    let effectiveCwd = cwd;
    let worktreePath: string | null = session?.worktreePath ?? null;
    let worktreeBranch: string | null = worktreePath ? (session?.worktreeBranch ?? null) : null;
    const conflict = session && job.mergeConflict ? job.mergeConflict : null;
    const prompt = !session
      ? job.prompt
      : conflict
        ? conflictPrompt(
            { ...conflict, branch: conflict.branch ?? this.db.getWorkspace(chain.workspaceId)?.workBranch ?? null },
            worktreeBranch ?? job.worktreeBranch ?? null
          )
        : continuePrompt(job.reason, job.message);
    let pendingSessionId: string | null = null;
    let createdWorktree = false;
    let createdNewBranch = false;

    const haltedBeforeStart = () =>
      this.disposed || this.host.isStopping || (chain.status !== 'running' && chain.status !== 'waiting') || chain.pauseRequested;

    if (!session) {
      pendingSessionId = `sess_${crypto.randomUUID().slice(0, 10)}`;
      if (useWorktree && this.host.createJobWorktree) {
        const branchName = `${CHAIN_WORKTREE_PREFIX}${chain.id.replace(/^chain_/, '')}-${job.id.replace(/^job_/, '')}`;
        try {
          const created = await this.host.createJobWorktree(chain.workspaceId, pendingSessionId, branchName);
          if (created) {
            worktreePath = created.path;
            worktreeBranch = created.branch;
            effectiveCwd = created.path;
            createdWorktree = true;
            createdNewBranch = true;
          } else if (!allowMainFallback) {
            return false;
          }
        } catch (err) {
          if (haltedBeforeStart()) {
            this.schedule();
            return false;
          }
          job.status = 'paused';
          job.finishedAt = Date.now();
          job.reason = 'error';
          job.message = `Could not create worktree for parallel job: ${err instanceof Error ? err.message : String(err)}`;
          if (!chain.jobs.some((j) => j.status === 'running')) {
            this.pauseChain(chain, 'error', job.message);
          } else {
            chain.pauseRequested = true;
            this.changed(chain);
          }
          return false;
        }
      }
    } else if (worktreePath) {
      if (existsSync(worktreePath)) {
        effectiveCwd = worktreePath;
      } else {
        // The worktree folder disappeared on disk (e.g. already removed before a push failure, or
        // deleted externally). Recreate it when the branch still has unmerged commits or isolation
        // is needed; otherwise fall back cleanly to the main checkout.
        const branchAlreadyInMain =
          worktreeBranch && this.host.isJobBranchMerged
            ? await this.host.isJobBranchMerged(chain.workspaceId, worktreeBranch).catch(() => false)
            : !worktreeBranch;
        if (haltedBeforeStart()) {
          this.schedule();
          return false;
        }
        const needWorktree = useWorktree || !branchAlreadyInMain;
        if (needWorktree && this.host.createJobWorktree) {
          const branchName =
            worktreeBranch ?? `${CHAIN_WORKTREE_PREFIX}${chain.id.replace(/^chain_/, '')}-${job.id.replace(/^job_/, '')}`;
          try {
            const created = await this.host.createJobWorktree(chain.workspaceId, session.id, branchName);
            if (haltedBeforeStart()) {
              if (created) {
                void this.host
                  .removeJobWorktree?.(chain.workspaceId, created.path, branchAlreadyInMain ? created.branch : null)
                  .catch(() => {});
              }
              this.schedule();
              return false;
            }
            if (created) {
              const folderChanged = session.worktreePath !== created.path;
              worktreePath = created.path;
              worktreeBranch = created.branch;
              effectiveCwd = created.path;
              createdWorktree = true;
              createdNewBranch = branchAlreadyInMain;
              this.db.updateSession(session.id, {
                worktreePath: created.path,
                worktreeBranch: created.branch,
                ...(folderChanged
                  ? { claudeSessionId: null, antigravityConversationId: null, codexThreadId: null }
                  : {}),
              });
            } else if (!allowMainFallback && useWorktree) {
              return false;
            } else {
              worktreePath = null;
              worktreeBranch = null;
              effectiveCwd = cwd;
              this.db.updateSession(session.id, {
                worktreePath: null,
                worktreeBranch: null,
                claudeSessionId: null,
                antigravityConversationId: null,
                codexThreadId: null,
              });
            }
          } catch (err) {
            if (haltedBeforeStart()) {
              this.schedule();
              return false;
            }
            job.status = 'paused';
            job.finishedAt = Date.now();
            job.reason = 'error';
            job.message = `Could not recreate worktree for job: ${err instanceof Error ? err.message : String(err)}`;
            if (!chain.jobs.some((j) => j.status === 'running')) {
              this.pauseChain(chain, 'error', job.message);
            } else {
              chain.pauseRequested = true;
              this.changed(chain);
            }
            return false;
          }
        } else if (useWorktree && !allowMainFallback) {
          return false;
        } else {
          worktreePath = null;
          worktreeBranch = null;
          effectiveCwd = cwd;
          this.db.updateSession(session.id, {
            worktreePath: null,
            worktreeBranch: null,
            claudeSessionId: null,
            antigravityConversationId: null,
            codexThreadId: null,
          });
        }
      }
    } else if (useWorktree && !allowMainFallback) {
      return false;
    }

    const baseSha = await headSha(effectiveCwd);
    if (haltedBeforeStart()) {
      if (createdWorktree && worktreePath) {
        void this.host
          .removeJobWorktree?.(chain.workspaceId, worktreePath, createdNewBranch ? worktreeBranch : null)
          .catch(() => {});
      }
      this.schedule();
      return false;
    }

    if (!session) {
      session = this.db.createSession({
        id: pendingSessionId!,
        workspaceId: chain.workspaceId,
        title: job.title,
        backend: job.backend,
        modelId: job.modelId,
        approvalMode: job.approvalMode,
        enabledMcpServers: job.enabledMcpServers,
        worktreePath,
        worktreeBranch,
      });
      this.db.updateSession(session.id, {
        claudeModel: job.claudeModel,
        antigravityModel: job.antigravityModel,
        codexModel: job.codexModel,
        thinkingMode: job.thinkingMode,
      });
    }

    const index = chain.jobs.indexOf(job);
    const isLast = chain.jobs.every((j) => j.id === job.id || j.status === 'done' || j.status === 'skipped');
    chain.waitingForChat = false;
    job.status = 'running';
    job.sessionId = session.id;
    job.turnId = null;
    job.reason = null;
    job.message = null;
    job.continueInChat = false;
    job.worktreePath = worktreePath;
    job.worktreeBranch = worktreeBranch;
    job.startedAt = Date.now();
    job.finishedAt = null;
    job.attempts += 1;
    job.baseSha = baseSha;
    if (chain.status !== 'waiting') chain.status = 'running';
    this.outcomes.delete(session.id);
    this.changed(chain);
    this.startingJobs.add(job.id);
    try {
      const { turnId } = await this.host.startTurn(session.id, prompt, undefined, [], {
        modelNote: jobFooter(index + 1, chain.jobs.length, job.title, {
          worktreeBranch,
          isLast,
        }),
      });
      if (job.status === 'running' && !job.turnId) {
        job.turnId = turnId;
        this.changed(chain);
      }
      const latestStatus = chain.status as JobChainStatus;
      if (this.userPausing.has(chain.id) || latestStatus === 'paused' || latestStatus === 'cancelled') {
        this.host.abortTurn(session.id);
      }
    } catch (err) {
      if (job.status !== 'running') return !worktreePath;
      const byUser = this.userPausing.has(chain.id);
      job.status = 'paused';
      job.finishedAt = Date.now();
      job.reason = byUser ? 'user' : 'error';
      job.message = byUser ? null : `Could not start the job: ${err instanceof Error ? err.message : String(err)}`;
      if (!chain.jobs.some((j) => j.status === 'running')) {
        this.pauseChain(chain, job.reason, job.message);
      } else {
        chain.pauseRequested = true;
        this.changed(chain);
      }
    } finally {
      this.startingJobs.delete(job.id);
    }
    return !worktreePath;
  }

  /** A job that was running when the daemon stopped: done if its reply says so, else continue it in its chat. */
  private async recoverJob(chain: JobChain, job: ChainJob): Promise<void> {
    const marker = job.sessionId && job.turnId ? parseJobMarker(this.lastReply(job.sessionId, job.turnId)) : { kind: 'none' as const };
    if (marker.kind === 'done') {
      const workspace = this.db.getWorkspace(chain.workspaceId);
      if (job.worktreePath && job.worktreeBranch && this.host.mergeJobWorktree) {
        const result = await this.mergeBack(chain, job);
        if (result.kind === 'resolving' || result.kind === 'gone') return;
        if (result.kind === 'failed') {
          job.status = 'paused';
          job.reason = result.reason;
          job.message = result.message;
          job.finishedAt = Date.now();
          this.pauseChain(chain, result.reason, result.message);
          return;
        }
      } else {
        const head = workspace ? await headSha(workspace.path) : null;
        job.commitSha = head && head !== job.baseSha ? head : null;
      }
      job.status = 'done';
      job.finishedAt = Date.now();
      return;
    }
    if (marker.kind === 'blocked') {
      const blocked = blockedPause(job, marker.reason);
      job.status = 'paused';
      job.reason = blocked.reason;
      job.message = blocked.message;
      job.finishedAt = Date.now();
      this.pauseChain(chain, blocked.reason, blocked.message);
      return;
    }
    job.status = 'pending';
    job.continueInChat = Boolean(job.sessionId && this.db.getSession(job.sessionId));
  }

  /** Whether the chat runs a chain job right now (still true while its turn's end events go out). */
  isRunningJobChat(sessionId: string): boolean {
    return this.runningJobOf(sessionId) !== null;
  }

  private runningJobOf(sessionId: string): { chain: JobChain; job: ChainJob } | null {
    for (const chain of this.chains.values()) {
      const job = chain.jobs.find((j) => j.status === 'running' && j.sessionId === sessionId);
      if (job) return { chain, job };
    }
    return null;
  }

  private onEvent(event: AgentEvent): void {
    if (this.disposed) return;
    if (event.type !== 'turn_start' && event.type !== 'turn_complete' && event.type !== 'turn_error' && event.type !== 'session_status') return;
    const found = this.runningJobOf(event.sessionId);
    if (!found) return;
    const { chain, job } = found;
    if (event.type === 'turn_start') {
      if (job.turnId !== event.turnId) {
        job.turnId = event.turnId;
        this.changed(chain);
      }
    } else if (event.type === 'turn_complete') {
      this.outcomes.set(event.sessionId, { kind: 'complete', turnId: event.turnId, status: event.status });
    } else if (event.type === 'turn_error') {
      this.outcomes.set(event.sessionId, { kind: 'error', turnId: event.turnId, error: event.error });
    } else if (event.waitingForApproval !== undefined && event.running) {
      if (event.waitingForApproval) this.waitingSessions.add(event.sessionId);
      else this.waitingSessions.delete(event.sessionId);
      const anyWaiting = chain.jobs.some((j) => j.status === 'running' && j.sessionId && this.waitingSessions.has(j.sessionId));
      const status: JobChainStatus = anyWaiting ? 'waiting' : 'running';
      if (chain.status !== status && (chain.status === 'running' || chain.status === 'waiting')) {
        chain.status = status;
        this.changed(chain);
      }
    }
  }

  private async onSettled(s: TurnSettled): Promise<void> {
    // Shutting down: the job stays "running" in the database and continues after the restart
    if (this.disposed || this.host.isStopping) return;
    this.waitingSessions.delete(s.sessionId);
    const found = this.runningJobOf(s.sessionId);
    if (!found) return;
    const { chain, job } = found;
    this.settlingJobs.add(job.id);
    try {
      await this.settleJob(chain, job, s);
    } finally {
      this.settlingJobs.delete(job.id);
    }
  }

  private async settleJob(chain: JobChain, job: ChainJob, s: TurnSettled): Promise<void> {
    const outcome = this.outcomes.get(s.sessionId);
    this.outcomes.delete(s.sessionId);
    const workspace = this.db.getWorkspace(chain.workspaceId);
    job.turnId = outcome?.turnId ?? s.turnId;
    job.finishedAt = Date.now();
    const headCwd = job.worktreePath || workspace?.path || null;
    const head = headCwd ? await headSha(headCwd) : null;
    job.commitSha = s.push?.commitSha ?? (head && head !== job.baseSha ? head : null);
    if (job.status !== 'running') return; // cancelled meanwhile

    let reason: ChainPauseReason | null = null;
    let message: string | null = null;
    if (!outcome) {
      reason = 'error';
      message = 'The turn ended without a result.';
    } else if (outcome.kind === 'error') {
      reason = isQuotaError(outcome.error) ? 'usage_limit' : 'error';
      message = outcome.error;
    } else if (outcome.status === 'aborted') {
      reason = this.userPausing.has(chain.id) ? 'user' : 'stopped';
    } else if (outcome.status === 'max_steps') {
      reason = 'step_limit';
    } else if (s.push?.status === 'error') {
      reason = 'push_conflict';
      message = s.push.message;
    } else {
      const reply = this.lastReply(s.sessionId, job.turnId);
      const marker = parseJobMarker(reply);
      if (marker.kind === 'blocked') {
        ({ reason, message } = blockedPause(job, marker.reason));
      } else if (marker.kind === 'none' && isLimitReply(reply)) {
        reason = 'usage_limit';
        message = reply.trim();
      } else if (marker.kind === 'none') {
        reason = 'missing_marker';
        message = 'The reply did not end with JOB DONE or JOB BLOCKED.';
      }
    }

    const syncWaitingStatus = () => {
      if (chain.status === 'waiting') {
        const anyWaiting = chain.jobs.some(
          (j) => j.status === 'running' && j.sessionId && this.waitingSessions.has(j.sessionId)
        );
        if (!anyWaiting) chain.status = 'running';
      }
    };

    // Merge finished parallel worktree branch back into the main checkout
    if (!reason && job.worktreePath && job.worktreeBranch && this.host.mergeJobWorktree) {
      const result = await this.mergeBack(chain, job);
      if (result.kind === 'gone') return; // cancelled while merging
      if (result.kind === 'resolving') {
        // Its own chat resolves the conflict next (tick starts it); siblings keep running
        syncWaitingStatus();
        this.changed(chain);
        this.schedule();
        return;
      }
      if (result.kind === 'failed') {
        reason = result.reason;
        message = result.message;
      }
    }

    if (!reason) {
      job.status = 'done';
      syncWaitingStatus();
      const stillRunning = chain.jobs.some((j) => j.status === 'running');
      if (chain.pauseRequested) {
        if (!stillRunning) {
          const pausedJob = chain.jobs.find((j) => j.status === 'paused');
          const chainReason = this.userPausing.has(chain.id) ? 'user' : (pausedJob?.reason ?? 'user');
          const chainMsg = this.userPausing.has(chain.id) ? null : (pausedJob?.message ?? null);
          this.pauseChain(chain, chainReason, chainMsg);
        } else {
          this.changed(chain);
        }
      } else if (!stillRunning && !chain.jobs.some((j) => j.status === 'pending')) {
        const pausedJob = chain.jobs.find((j) => j.status === 'paused');
        if (pausedJob) {
          this.pauseChain(chain, pausedJob.reason ?? 'error', pausedJob.message);
        } else {
          chain.status = 'done';
          this.finishWithNote(chain);
        }
      } else {
        this.changed(chain);
        this.schedule();
      }
      return;
    }
    job.status = 'paused';
    job.reason = reason;
    job.message = message;
    syncWaitingStatus();
    if (reason === 'usage_limit') {
      const now = Date.now();
      const resetAt = await this.limitResetAt(job.backend, message ?? '', now);
      if (chain.allowAgentFallback && !chain.pauseRequested) {
        this.markBackendExhausted(chain, job.backend, resetAt, now);
        const fallback = await this.pickFallbackBackend(chain, job.backend, now);
        if (fallback) {
          const previousBackend = job.backend;
          job.status = 'pending';
          job.reason = 'usage_limit';
          job.message = `${BACKEND_LABELS[previousBackend]} hit its usage limit; continuing with ${BACKEND_LABELS[fallback.backend]}.`;
          job.continueInChat = Boolean(job.sessionId && this.db.getSession(job.sessionId));
          this.switchAgent(job, fallback, job.continueInChat);
          this.changed(chain);
          this.schedule();
          return;
        }
        chain.resumeAt = this.earliestResetAt(chain, now) ?? resetAt;
      } else {
        chain.resumeAt = resetAt;
      }
    }
    if (chain.jobs.some((j) => j.status === 'running')) {
      chain.pauseRequested = true;
      this.changed(chain);
      return;
    }
    this.pauseChain(chain, reason, message);
  }

  /**
   * Merges a finished worktree job back into the main checkout. On a conflict the job returns to
   * `pending` so its own chat resolves it next (`conflictPrompt`, at most `MAX_MERGE_ATTEMPTS`
   * automatic turns): `resolving`. `gone`: the job was cancelled meanwhile.
   */
  private async mergeBack(
    chain: JobChain,
    job: ChainJob
  ): Promise<{ kind: 'merged' | 'resolving' | 'gone' } | { kind: 'failed'; reason: ChainPauseReason; message: string }> {
    const merged: JobMergeResult = await this.host
      .mergeJobWorktree!(chain.workspaceId, job.worktreePath!, job.worktreeBranch!, job.title, {
        conflictFiles: job.mergeConflict?.files ?? [],
      })
      .catch((err) => ({
        ok: false as const,
        conflict: false,
        message: `Merge failed: ${err instanceof Error ? err.message : String(err)}`,
      }));
    if (job.status !== 'running') return { kind: 'gone' };
    if (merged.ok) {
      job.commitSha = merged.commitSha ?? job.commitSha;
      job.worktreePath = null;
      job.mergeConflict = null;
      if (job.sessionId) {
        this.db.updateSession(job.sessionId, {
          worktreePath: null,
          claudeSessionId: null,
          antigravityConversationId: null,
          codexThreadId: null,
        });
      }
      return { kind: 'merged' };
    }
    if (!merged.conflict) {
      if (merged.worktreeRemoved) {
        job.commitSha = merged.commitSha ?? job.commitSha;
        job.worktreePath = null;
        job.mergeConflict = null;
        if (job.sessionId) {
          this.db.updateSession(job.sessionId, {
            worktreePath: null,
            claudeSessionId: null,
            antigravityConversationId: null,
            codexThreadId: null,
          });
        }
      }
      return { kind: 'failed', reason: 'push_conflict', message: merged.message };
    }
    const m = merged as Extract<JobMergeResult, { ok: false }>;
    job.mergeConflict = {
      files: m.files?.length ? m.files : (job.mergeConflict?.files ?? []),
      branch: m.targetBranch ?? job.mergeConflict?.branch ?? null,
      unresolved: m.unresolved ? m.message : null,
    };
    const attempts = job.mergeAttempts ?? 0;
    if (attempts >= MAX_MERGE_ATTEMPTS) {
      return {
        kind: 'failed',
        reason: 'merge_conflict',
        message: `${m.message} The job's chat could not resolve it in ${attempts} tries; Resume tries again.`,
      };
    }
    if (!job.sessionId || !this.db.getSession(job.sessionId)) return { kind: 'failed', reason: 'merge_conflict', message: m.message };
    job.mergeAttempts = attempts + 1;
    job.status = 'pending';
    job.continueInChat = true;
    job.reason = null;
    job.message = `Resolving a merge conflict in the job's chat (try ${attempts + 1} of ${MAX_MERGE_ATTEMPTS}). ${m.message}`;
    return { kind: 'resolving' };
  }

  /**
   * Before a merge-conflict resolution turn: a branch already merged by hand makes the job done
   * without running it; a missing chat or worktree pauses it. True when the job must not start.
   */
  private async conflictJobSettled(chain: JobChain, job: ChainJob): Promise<boolean> {
    const branch = job.worktreeBranch!;
    const merged = this.host.isJobBranchMerged
      ? await this.host.isJobBranchMerged(chain.workspaceId, branch).catch(() => false)
      : false;
    if (job.status !== 'pending' || (chain.status !== 'running' && chain.status !== 'waiting') || chain.pauseRequested) {
      this.schedule();
      return true; // paused or cancelled meanwhile
    }
    const session = job.sessionId ? this.db.getSession(job.sessionId) : null;
    const worktree = session?.worktreePath ?? job.worktreePath ?? null;
    if (merged) {
      if (worktree) void this.host.removeJobWorktree?.(chain.workspaceId, worktree, branch).catch(() => {});
      if (session?.worktreePath) {
        this.db.updateSession(session.id, {
          worktreePath: null,
          claudeSessionId: null,
          antigravityConversationId: null,
          codexThreadId: null,
        });
      }
      job.status = 'done';
      job.reason = null;
      job.message = `Its branch \`${branch}\` was already merged by hand.`;
      job.mergeConflict = null;
      job.worktreePath = null;
      job.continueInChat = false;
      job.finishedAt = Date.now();
      this.changed(chain);
      this.schedule();
      return true;
    }
    if (session && worktree && existsSync(worktree)) return false;
    job.status = 'paused';
    job.reason = 'merge_conflict';
    job.message = `The job's ${session ? 'worktree' : 'chat'} is gone, so the conflict on \`${branch}\` can't be resolved there: merge the branch by hand, or restart the job in a new chat.`;
    job.finishedAt = Date.now();
    if (!chain.jobs.some((j) => j.status === 'running')) {
      this.pauseChain(chain, 'merge_conflict', job.message);
    } else {
      chain.pauseRequested = true;
      this.changed(chain);
    }
    return true;
  }

  /** Moves a job to a fallback agent; `inChat` also moves its existing chat (CLI sessions start over). */
  private switchAgent(job: ChainJob, agent: ChainFallbackAgent, inChat: boolean): void {
    const field = MODEL_FIELDS[agent.backend];
    job.backend = agent.backend;
    if (agent.model) job[field] = agent.model;
    if (!inChat || !job.sessionId || !this.db.getSession(job.sessionId)) return;
    this.db.updateSession(job.sessionId, {
      backend: agent.backend,
      [field]: job[field],
      claudeSessionId: null,
      antigravityConversationId: null,
      codexThreadId: null,
    });
  }

  private pruneExhaustedBackends(chain: JobChain, now: number): void {
    if (!chain.exhaustedBackends) return;
    for (const backend of Object.keys(chain.exhaustedBackends) as SessionBackend[]) {
      const until = chain.exhaustedBackends[backend];
      if (!until || until <= now) delete chain.exhaustedBackends[backend];
    }
  }

  private markBackendExhausted(chain: JobChain, backend: SessionBackend, resetAt: number, now: number): void {
    this.pruneExhaustedBackends(chain, now);
    chain.exhaustedBackends = { ...(chain.exhaustedBackends ?? {}), [backend]: resetAt };
  }

  private earliestResetAt(chain: JobChain, now: number): number | null {
    this.pruneExhaustedBackends(chain, now);
    return earliestReset(chain.exhaustedBackends, now);
  }

  /** The first of the chain's fallback agents that is available and has quota left. */
  private async pickFallbackBackend(
    chain: JobChain,
    from: SessionBackend,
    now: number
  ): Promise<ChainFallbackAgent | null> {
    this.pruneExhaustedBackends(chain, now);
    for (const agent of fallbackCandidates(chain.fallbackAgents, from, chain.exhaustedBackends, now)) {
      const candidate = agent.backend;
      const available = await this.isBackendAvailable(candidate).catch(() => false);
      if (!available) continue;
      const windows = await this.usageWindows(candidate).catch(() => null);
      const fullUntil = usageResetAt(windows, now);
      if (fullUntil) {
        this.markBackendExhausted(chain, candidate, fullUntil, now);
        continue;
      }
      return agent;
    }
    return null;
  }

  /** When to retry after a usage limit: the time in the message, the usage windows, or in an hour. */
  private async limitResetAt(backend: SessionBackend, message: string, writtenAt: number): Promise<number> {
    const fromText = resetFromError(message, writtenAt);
    if (fromText) return fromText;
    const windows = await this.usageWindows(backend).catch(() => null);
    return usageResetAt(windows) ?? writtenAt + USAGE_RETRY_MS;
  }

  /**
   * Chains paused for a missing JOB line whose reply was only a usage-limit notice (stored before
   * that case was recognised) become usage-limit pauses, so auto-resume picks them up.
   */
  private async reclassifyLimitPause(chain: JobChain): Promise<void> {
    if (chain.pauseReason !== 'missing_marker') return;
    const job = chain.jobs.find((j) => j.status === 'paused' && j.reason === 'missing_marker');
    if (!job?.sessionId || !job.turnId) return;
    const replies = this.db
      .listMessages(job.sessionId)
      .filter((m) => m.turnId === job.turnId && m.role === 'assistant' && m.content.trim());
    const last = replies[replies.length - 1];
    if (!last || !isLimitReply(last.content)) return;
    job.reason = 'usage_limit';
    job.message = last.content.trim();
    chain.pauseReason = 'usage_limit';
    chain.pauseMessage = job.message;
    chain.resumeAt = await this.limitResetAt(job.backend, job.message, last.createdAt ?? Date.now());
    this.changed(chain);
  }

  private pauseChain(chain: JobChain, reason: ChainPauseReason, message: string | null): void {
    this.userPausing.delete(chain.id);
    chain.status = 'paused';
    chain.pauseReason = reason;
    chain.pauseMessage = message;
    chain.pauseRequested = false;
    if (reason !== 'usage_limit') chain.resumeAt = null;
    this.armTimer(chain);
    this.finishWithNote(chain);
  }

  /** Saves and broadcasts the chain with a summary note in the source chat (end or pause). */
  private finishWithNote(chain: JobChain): void {
    const note = this.addSummaryNote(chain);
    this.changed(chain, note ?? undefined);
    // Its last job no longer holds the folder: another chain may have been waiting for it
    this.schedule();
  }

  /** Summary of every job (its chat, commit and status) as a note in the source chat; no model call. */
  private addSummaryNote(chain: JobChain): StoredMessage | null {
    if (!chain.sourceSessionId || !this.db.getSession(chain.sourceSessionId)) return null;
    const head =
      chain.status === 'done'
        ? 'done'
        : chain.status === 'cancelled'
          ? 'cancelled'
          : `paused (${chain.pauseReason ? reasonLabel(chain.pauseReason) : 'paused'})`;
    const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
    const lines = [
      `**Job chain "${cell(chain.title)}": ${head}**`,
      '',
      '| # | Job | Chat | Commit | Status |',
      '|---|---|---|---|---|',
      ...chain.jobs.map((job, i) => {
        const chat = job.sessionId ? this.db.getSession(job.sessionId)?.title ?? 'deleted chat' : '—';
        const status = job.status === 'paused' && job.reason ? `paused: ${reasonLabel(job.reason)}` : job.status;
        return `| ${i + 1} | ${cell(job.title)} | ${cell(chat)} | ${job.commitSha ? `\`${job.commitSha.slice(0, 7)}\`` : '—'} | ${status} |`;
      }),
    ];
    if (chain.status === 'paused') {
      if (chain.pauseMessage) lines.push('', `Reason: ${chain.pauseMessage.replace(/\s+/g, ' ').slice(0, 500)}`);
      if (chain.resumeAt) {
        lines.push(
          '',
          `The usage limit resets at ${new Date(chain.resumeAt).toISOString()}.` +
            (chain.autoResume ? ' The chain resumes by itself then.' : ' Resume the chain then.')
        );
      }
    }
    const note: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId: chain.sourceSessionId,
      turnId: `note_${chain.id}_${Date.now().toString(36)}`,
      role: 'system',
      content: lines.join('\n'),
      createdAt: Date.now(),
    };
    try {
      this.db.insertMessage(note);
      return note;
    } catch {
      return null;
    }
  }

  private lastReply(sessionId: string, turnId: string | null): string {
    if (!turnId) return '';
    const replies = this.db
      .listMessages(sessionId)
      .filter((m) => m.turnId === turnId && m.role === 'assistant' && m.content.trim());
    return replies[replies.length - 1]?.content ?? '';
  }

  private armTimer(chain: JobChain): void {
    this.clearTimer(chain.id);
    if (this.disposed || chain.status !== 'paused' || !chain.autoResume || !chain.resumeAt) return;
    // setTimeout can't wait longer than ~24.8 days; check again then
    const delay = Math.min(Math.max(0, chain.resumeAt - Date.now()), 2 ** 31 - 1);
    this.timers.set(
      chain.id,
      setTimeout(() => {
        this.timers.delete(chain.id);
        const current = this.chains.get(chain.id);
        if (!current || current.status !== 'paused' || !current.autoResume || !current.resumeAt) return;
        if (current.resumeAt > Date.now()) return this.armTimer(current);
        try {
          this.resume(current.id);
        } catch {
          // Changed meanwhile
        }
      }, delay)
    );
  }

  private clearTimer(id: string): void {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
  }

  private require(id: string): JobChain {
    const chain = this.chains.get(id);
    if (!chain) throw new ChainError(`Job chain not found: ${id}`, 404);
    return chain;
  }

  private save(chain: JobChain): void {
    chain.updatedAt = Date.now();
    this.db.saveJobChain(chain);
  }

  private isOrphanedPausedChain(chain: JobChain): boolean {
    if (chain.status !== 'paused') return false;
    const hadSession = Boolean(chain.sourceSessionId) || chain.jobs.some((j) => Boolean(j.sessionId));
    if (!hadSession) return false;
    if (chain.sourceSessionId && this.db.getSession(chain.sourceSessionId)) return false;
    for (const job of chain.jobs) {
      if (job.sessionId && this.db.getSession(job.sessionId)) return false;
    }
    return true;
  }

  private removeChain(chain: JobChain): void {
    this.userPausing.delete(chain.id);
    this.clearTimer(chain.id);
    for (const job of chain.jobs) {
      if (job.sessionId) this.waitingSessions.delete(job.sessionId);
      if (job.worktreePath) {
        void this.host.removeJobWorktree?.(chain.workspaceId, job.worktreePath, job.worktreeBranch).catch(() => {});
        job.worktreePath = null;
      }
      if (job.status === 'running' && job.sessionId) {
        this.host.abortTurn(job.sessionId);
      }
    }
    this.chains.delete(chain.id);
    this.db.deleteJobChain(chain.id);
    this.emit({ type: 'job_chain_deleted', chainId: chain.id });
    // A queued chain may have been waiting for this one
    this.schedule();
  }

  private emit(event: JobChainEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener
      }
    }
  }

  private changed(chain: JobChain, note?: StoredMessage): void {
    this.save(chain);
    this.emit({ type: 'job_chain_updated', chain: publicChain(chain), ...(note ? { note } : {}) });
  }
}

async function headSha(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function pickSettings(job: ChainJobSettings): ChainJobSettings {
  return {
    backend: job.backend,
    modelId: job.modelId,
    claudeModel: job.claudeModel,
    antigravityModel: job.antigravityModel,
    codexModel: job.codexModel,
    thinkingMode: job.thinkingMode,
    approvalMode: job.approvalMode,
    enabledMcpServers: job.enabledMcpServers,
  };
}

/** `JOB BLOCKED` pause; during a merge-conflict resolution it stays a merge conflict (Resume resolves again). */
function blockedPause(job: ChainJob, why: string): { reason: ChainPauseReason; message: string } {
  return job.mergeConflict
    ? { reason: 'merge_conflict', message: `The job's chat could not resolve the merge conflict: ${why}` }
    : { reason: 'blocked', message: why };
}

function sanitizeConflict(raw: unknown): MergeConflictInfo | null {
  const c = raw as Partial<MergeConflictInfo> | null | undefined;
  if (!c || typeof c !== 'object') return null;
  return {
    files: Array.isArray(c.files) ? c.files.filter((f): f is string => typeof f === 'string') : [],
    branch: typeof c.branch === 'string' ? c.branch : null,
    unresolved: typeof c.unresolved === 'string' ? c.unresolved : null,
  };
}

function stripUndefined(input: JobInput): JobInput {
  return Object.fromEntries(Object.entries(input ?? {}).filter(([, v]) => v !== undefined)) as JobInput;
}

const optString = (v: unknown, fallback: string | null): string | null =>
  v === null ? null : typeof v === 'string' ? v.trim() || null : fallback;

export function buildJob(input: JobInput, defaults: ChainJobSettings, index: number): ChainJob {
  if (!input || typeof input !== 'object') throw new ChainError(`Job ${index + 1} is not an object.`);
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt) throw new ChainError(`Job ${index + 1} has no prompt.`);
  if (prompt.length > MAX_JOB_PROMPT_LENGTH) throw new ChainError(`Job ${index + 1}'s prompt is too long.`);
  if (input.backend !== undefined && !BACKENDS.includes(input.backend as SessionBackend)) throw new ChainError(`Job ${index + 1} has an unknown agent.`);
  if (input.approvalMode !== undefined && !APPROVAL_MODES.includes(input.approvalMode as ApprovalMode)) throw new ChainError(`Job ${index + 1} has an unknown approval mode.`);
  if (input.thinkingMode !== undefined && !THINKING_MODES.includes(input.thinkingMode as ThinkingMode)) throw new ChainError(`Job ${index + 1} has an unknown effort.`);
  const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : `Job ${index + 1}`;
  return {
    id: `job_${crypto.randomUUID().slice(0, 10)}`,
    title: title.replace(/\s+/g, ' ').slice(0, MAX_JOB_TITLE_LENGTH),
    prompt,
    backend: (input.backend as SessionBackend | undefined) ?? defaults.backend,
    modelId: optString(input.modelId, defaults.modelId),
    claudeModel: optString(input.claudeModel, defaults.claudeModel),
    antigravityModel: optString(input.antigravityModel, defaults.antigravityModel),
    codexModel: optString(input.codexModel, defaults.codexModel),
    thinkingMode: (input.thinkingMode as ThinkingMode | undefined) ?? defaults.thinkingMode,
    approvalMode: (input.approvalMode as ApprovalMode | undefined) ?? defaults.approvalMode,
    enabledMcpServers: Array.isArray(input.enabledMcpServers)
      ? input.enabledMcpServers.filter((s): s is string => typeof s === 'string')
      : [...defaults.enabledMcpServers],
    status: 'pending',
    sessionId: null,
    turnId: null,
    commitSha: null,
    reason: null,
    message: null,
    startedAt: null,
    finishedAt: null,
    attempts: 0,
    dependsOn: [],
  };
}

export function clampMaxParallel(value: unknown, fallback = DEFAULT_MAX_PARALLEL): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_PARALLEL_JOBS, Math.trunc(n)));
}

/**
 * Resolves `dependsOn` entries on `inputs` (either string keys/IDs matching another job's `input.id`
 * or existing job IDs, or 0-based numeric indices into `jobs`) into concrete `job.id`s and verifies
 * the graph is acyclic.
 */
function resolveJobDependencies(inputs: JobInput[], jobs: ChainJob[], existingIds?: Map<string, string>): void {
  const keyToId = new Map<string, string>(existingIds ?? []);
  inputs.forEach((input, i) => {
    const job = jobs[i]!;
    keyToId.set(job.id, job.id);
    if (typeof input.id === 'string' && input.id.trim()) keyToId.set(input.id.trim(), job.id);
  });

  inputs.forEach((input, i) => {
    const job = jobs[i]!;
    if (!Array.isArray(input.dependsOn)) return;
    const resolved: string[] = [];
    for (const raw of input.dependsOn) {
      let target: string | undefined;
      if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw < jobs.length) {
        target = jobs[raw]!.id;
      } else if (typeof raw === 'string' && raw.trim()) {
        target = keyToId.get(raw.trim());
      }
      if (target && target !== job.id && !resolved.includes(target)) resolved.push(target);
    }
    job.dependsOn = resolved;
  });

  // Cycle detection (3-color DFS)
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = visited
  const visit = (id: string) => {
    const s = state.get(id);
    if (s === 1) throw new ChainError('Job dependencies contain a cycle.');
    if (s === 2) return;
    state.set(id, 1);
    const job = byId.get(id);
    if (job) {
      for (const dep of job.dependsOn) visit(dep);
    }
    state.set(id, 2);
  };
  for (const job of jobs) visit(job.id);
}

function transitiveDependents(jobs: ChainJob[], rootId: string): Set<string> {
  const out = new Set<string>();
  let added = true;
  while (added) {
    added = false;
    for (const j of jobs) {
      if (out.has(j.id)) continue;
      if (j.dependsOn.includes(rootId) || j.dependsOn.some((d) => out.has(d))) {
        out.add(j.id);
        added = true;
      }
    }
  }
  return out;
}

function transitivePrerequisites(jobs: ChainJob[], rootId: string): Set<string> {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const out = new Set<string>();
  const stack = [...(byId.get(rootId)?.dependsOn ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (out.has(id) || id === rootId) continue;
    out.add(id);
    const job = byId.get(id);
    if (job) stack.push(...job.dependsOn);
  }
  return out;
}

/** The chain as the API shows it (internal bookkeeping left out). */
function publicChain(chain: JobChain): JobChain {
  const { exhaustedBackends: _exhaustedBackends, ...rest } = chain;
  return {
    ...rest,
    ...(chain.startAfter ? { startAfter: [...chain.startAfter] } : {}),
    defaults: { ...chain.defaults, enabledMcpServers: [...chain.defaults.enabledMcpServers] },
    jobs: chain.jobs.map(({ baseSha: _baseSha, worktreePath: _worktreePath, ...job }) => ({
      ...job,
      dependsOn: [...job.dependsOn],
      enabledMcpServers: [...job.enabledMcpServers],
    })),
  };
}

/** Validates a stored chain (skips damaged rows instead of crashing the daemon). */
function sanitizeChain(raw: unknown): JobChain | null {
  const c = raw as Partial<JobChain> | null;
  if (!c || typeof c.id !== 'string' || typeof c.workspaceId !== 'string' || !Array.isArray(c.jobs)) return null;
  const statuses: JobChainStatus[] = ['queued', 'running', 'waiting', 'paused', 'done', 'cancelled'];
  const defaults = { ...jobSettingsFrom(null), ...(c.defaults ?? {}) };
  const jobs: ChainJob[] = [];
  for (const j of c.jobs as Array<Partial<ChainJob>>) {
    if (!j || typeof j.id !== 'string' || typeof j.prompt !== 'string') continue;
    jobs.push({
      ...pickSettings({ ...defaults, ...j } as ChainJobSettings),
      id: j.id,
      title: typeof j.title === 'string' ? j.title : 'Job',
      prompt: j.prompt,
      status: j.status ?? 'pending',
      sessionId: j.sessionId ?? null,
      turnId: j.turnId ?? null,
      commitSha: j.commitSha ?? null,
      reason: j.reason ?? null,
      message: j.message ?? null,
      startedAt: j.startedAt ?? null,
      finishedAt: j.finishedAt ?? null,
      attempts: typeof j.attempts === 'number' ? j.attempts : 0,
      dependsOn: Array.isArray(j.dependsOn) ? j.dependsOn.filter((d): d is string => typeof d === 'string') : [],
      worktreeBranch: typeof j.worktreeBranch === 'string' ? j.worktreeBranch : null,
      worktreePath: typeof j.worktreePath === 'string' ? j.worktreePath : null,
      baseSha: j.baseSha ?? null,
      continueInChat: j.continueInChat === true,
      mergeConflict: sanitizeConflict(j.mergeConflict),
      mergeAttempts: typeof j.mergeAttempts === 'number' ? j.mergeAttempts : 0,
    });
  }
  if (jobs.length === 0) return null;
  const exhaustedBackends: Partial<Record<SessionBackend, number>> = {};
  if (c.exhaustedBackends && typeof c.exhaustedBackends === 'object') {
    for (const b of BACKENDS) {
      const v = (c.exhaustedBackends as Record<string, unknown>)[b];
      if (typeof v === 'number' && Number.isFinite(v)) exhaustedBackends[b] = v;
    }
  }
  return {
    id: c.id,
    workspaceId: c.workspaceId,
    sourceSessionId: c.sourceSessionId ?? null,
    title: typeof c.title === 'string' ? c.title : 'Job chain',
    status: statuses.includes(c.status as JobChainStatus) ? (c.status as JobChainStatus) : 'paused',
    pauseReason: c.pauseReason ?? null,
    pauseMessage: c.pauseMessage ?? null,
    resumeAt: typeof c.resumeAt === 'number' ? c.resumeAt : null,
    autoResume: c.autoResume === true,
    allowAgentFallback: c.allowAgentFallback === true,
    fallbackAgents: parseFallbackAgents(c.fallbackAgents),
    allowParallel: c.allowParallel === true,
    maxParallel: clampMaxParallel(c.maxParallel),
    ...(Object.keys(exhaustedBackends).length > 0 ? { exhaustedBackends } : {}),
    pauseRequested: c.pauseRequested === true,
    ...(c.status === 'queued' && Array.isArray(c.startAfter)
      ? { startAfter: c.startAfter.filter((id): id is string => typeof id === 'string') }
      : {}),
    defaults,
    jobs,
    createdAt: typeof c.createdAt === 'number' ? c.createdAt : 0,
    updatedAt: typeof c.updatedAt === 'number' ? c.updatedAt : 0,
  };
}
