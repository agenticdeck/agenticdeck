import crypto from 'node:crypto';
import type { AgentEvent, MessageAttachment, SessionBackend, UsageWindow, Workspace } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import {
  ChainError,
  MAX_CHAIN_JOBS,
  buildJob,
  jobSettingsFrom,
  pickSettings,
  type ChainJobSettings,
  type CreateChainInput,
  type JobChain,
  type JobChainEvent,
  type JobInput,
  type TurnSettled,
} from './job-chains.js';
import { expireUsageWindows } from './usage-windows.js';

/**
 * Schedules: a saved prompt or a list of jobs that starts by itself in a workspace (once, daily,
 * weekdays or every N hours), with its own agent settings. A prompt run is a new chat; a job-list
 * run is a job chain. Checked every minute and only while the daemon is running.
 */

export type ScheduleRule =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'hours'; every: number };

export type ScheduleTarget =
  | { kind: 'prompt'; prompt: string }
  | { kind: 'chain'; jobs: Array<{ title: string; prompt: string }> };

export type ScheduleRunStatus = 'running' | 'done' | 'failed' | 'paused' | 'skipped';

export interface ScheduleRun {
  at: number;
  status: ScheduleRunStatus;
  note: string | null;
  sessionId: string | null;
  chainId: string | null;
}

export interface Schedule {
  id: string;
  workspaceId: string;
  name: string;
  enabled: boolean;
  rule: ScheduleRule;
  target: ScheduleTarget;
  settings: ChainJobSettings;
  /** Run once on start when a run was missed while the app was closed. */
  catchUp: boolean;
  nextRunAt: number | null;
  /** Set once a run is due and waits (busy folder). */
  pendingSince: number | null;
  /** "Run now" was clicked and the run has not started yet. */
  runRequested: boolean;
  lastRun: ScheduleRun | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleUpdatedEvent {
  type: 'schedule_updated';
  id: string;
  /** Null when the schedule was deleted. */
  schedule: Schedule | null;
  /** A run just finished, paused or was skipped. */
  ended?: boolean;
}

export interface ScheduleInput {
  workspaceId?: unknown;
  name?: unknown;
  enabled?: unknown;
  rule?: unknown;
  target?: unknown;
  settings?: unknown;
  catchUp?: unknown;
}

/** What the scheduler needs from `SessionManager`. */
export interface ScheduleHost {
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    attachments?: MessageAttachment[],
    options?: { codexExec?: boolean }
  ): Promise<{ turnId: string }>;
  isRelocating?(workspaceId: string): boolean;
  readonly isStopping: boolean;
  readonly turnFiles: { inFolder(folder: string): unknown[] };
  readonly chains: {
    create(input: CreateChainInput): JobChain;
    get(id: string): JobChain | null;
    subscribe(listener: (event: JobChainEvent) => void): () => void;
    usageWindows: (backend: SessionBackend) => Promise<UsageWindow[] | null>;
  };
}

export const SCHEDULE_TICK_MS = 60_000;
/** A run later than this (app closed, computer asleep) counts as missed. */
export const MISSED_AFTER_MS = 5 * 60_000;
export const USAGE_FULL_PERCENT = 95;
const HOUR = 60 * 60_000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Next run strictly after `after` (local time), or null when there is none.
 * `previous` keeps "every N hours" on its original rhythm.
 */
export function nextRunAfter(rule: ScheduleRule, after: number, previous?: number | null): number | null {
  if (rule.kind === 'once') return rule.at > after ? rule.at : null;
  if (rule.kind === 'hours') {
    const step = rule.every * HOUR;
    if (!previous) return after + step;
    return previous > after ? previous : previous + (Math.floor((after - previous) / step) + 1) * step;
  }
  const [, h, m] = TIME_RE.exec(rule.time)!;
  const day = new Date(after);
  for (let i = 0; i <= 7; i++) {
    const d = new Date(day.getFullYear(), day.getMonth(), day.getDate() + i, Number(h), Number(m));
    if (d.getTime() <= after) continue;
    if (rule.kind === 'weekdays' && (d.getDay() === 0 || d.getDay() === 6)) continue;
    return d.getTime();
  }
  return null;
}

/** True when every usage group of the agent has a window that is (nearly) used up. */
export function usageNearlyFull(windows: UsageWindow[] | null, now = Date.now()): boolean {
  const groups = new Map<string, boolean>();
  for (const w of expireUsageWindows(windows ?? [], now)) {
    const full = w.usedPercent >= USAGE_FULL_PERCENT || w.status === 'rejected';
    groups.set(w.group, Boolean(groups.get(w.group)) || full);
  }
  return groups.size > 0 && [...groups.values()].every(Boolean);
}

function parseRule(raw: unknown): ScheduleRule {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.kind === 'once' && typeof r.at === 'number' && Number.isFinite(r.at)) return { kind: 'once', at: r.at };
  if ((r.kind === 'daily' || r.kind === 'weekdays') && typeof r.time === 'string' && TIME_RE.test(r.time)) {
    return { kind: r.kind, time: r.time };
  }
  if (r.kind === 'hours' && Number.isInteger(r.every) && (r.every as number) >= 1 && (r.every as number) <= 720) {
    return { kind: 'hours', every: r.every as number };
  }
  throw new ChainError('The schedule needs a valid time rule.');
}

/** Validates the target and agent settings with the same rules as job chains. */
function parseWork(
  rawTarget: unknown,
  rawSettings: unknown,
  workspace?: Pick<Workspace, 'trusted' | 'allowAutonomousAutoAll'> | null
): { target: ScheduleTarget; settings: ChainJobSettings } {
  const t = (rawTarget ?? {}) as Record<string, unknown>;
  const s = (rawSettings ?? {}) as JobInput;
  const list =
    t.kind === 'prompt' ? [{ title: 'Scheduled', prompt: t.prompt }] : t.kind === 'chain' && Array.isArray(t.jobs) ? t.jobs : null;
  if (!list || list.length === 0) throw new ChainError('The schedule needs a prompt or at least one job.');
  if (list.length > MAX_CHAIN_JOBS) throw new ChainError(`A chain can have at most ${MAX_CHAIN_JOBS} jobs.`);
  const defaults = jobSettingsFrom(null, workspace);
  const jobs = list.map((j, i) =>
    buildJob({ ...s, title: (j as JobInput)?.title, prompt: (j as JobInput)?.prompt }, defaults, i)
  );
  return {
    target:
      t.kind === 'prompt'
        ? { kind: 'prompt', prompt: jobs[0]!.prompt }
        : { kind: 'chain', jobs: jobs.map((j) => ({ title: j.title, prompt: j.prompt })) },
    settings: pickSettings(jobs[0]!),
  };
}

export class ScheduleRunner {
  private readonly items = new Map<string, Schedule>();
  private readonly listeners = new Set<(event: ScheduleUpdatedEvent) => void>();
  /** Turn result per scheduled chat, until the turn settles. */
  private readonly outcomes = new Map<string, { status: ScheduleRunStatus; note: string | null }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> = Promise.resolve();
  private started = false;
  private disposed = false;

  /** Replaceable in tests. */
  now: () => number = Date.now;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ScheduleHost
  ) {
    for (const raw of this.db.listScheduleRows()) {
      const s = raw as Schedule;
      if (!s?.id || !s.workspaceId || !s.rule || !s.target || !s.settings) continue;
      this.items.set(s.id, s);
    }
    this.host.subscribe((event) => this.onEvent(event));
    this.host.onTurnSettled((s) => this.onSettled(s));
    this.host.chains.subscribe((event) => {
      if (event.type === 'job_chain_updated') this.onChain(event.chain);
      else this.onChainDeleted(event.chainId);
    });
  }

  subscribe(listener: (event: ScheduleUpdatedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Called once the daemon is up: closes interrupted runs, handles missed ones, starts the clock. */
  async start(): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    for (const s of this.items.values()) {
      // Due time is judged again, so a run missed while closed follows `catchUp`
      s.pendingSince = null;
      const run = s.lastRun;
      if (run?.status === 'running') {
        const chain = run.chainId ? this.host.chains.get(run.chainId) : null;
        if (chain) this.applyChain(s, chain);
        else {
          s.lastRun = { ...run, status: 'failed', note: 'Interrupted: the app closed.' };
          this.save(s);
        }
      }
    }
    this.timer = setInterval(() => void this.tick(), SCHEDULE_TICK_MS);
    this.timer.unref?.();
    await this.tick();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): Schedule[] {
    this.prune();
    return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt).map((s) => structuredClone(s));
  }

  create(input: ScheduleInput): Schedule {
    const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : '';
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ChainError('Workspace not found.', 404);
    const now = this.now();
    const s: Schedule = {
      id: `sched_${crypto.randomUUID().slice(0, 10)}`,
      workspaceId,
      name: '',
      enabled: input.enabled !== false,
      rule: parseRule(input.rule),
      ...parseWork(input.target, input.settings, workspace),
      catchUp: input.catchUp === true,
      nextRunAt: null,
      pendingSince: null,
      runRequested: false,
      lastRun: null,
      createdAt: now,
      updatedAt: now,
    };
    s.name = scheduleName(input.name, s.target);
    this.arm(s);
    this.items.set(s.id, s);
    this.save(s);
    return structuredClone(s);
  }

  /** Changes the given fields; a new rule or re-enabling computes the next run from now. */
  update(id: string, patch: ScheduleInput): Schedule {
    const current = this.require(id);
    const workspace = this.db.getWorkspace(current.workspaceId);
    const s: Schedule = { ...current };
    if (patch.target !== undefined || patch.settings !== undefined) {
      Object.assign(s, parseWork(patch.target ?? s.target, patch.settings ?? s.settings, workspace));
    }
    if (patch.rule !== undefined) s.rule = parseRule(patch.rule);
    if (typeof patch.enabled === 'boolean') s.enabled = patch.enabled;
    if (typeof patch.catchUp === 'boolean') s.catchUp = patch.catchUp;
    if (patch.name !== undefined) s.name = scheduleName(patch.name, s.target);
    if (patch.rule !== undefined || s.enabled !== current.enabled) {
      s.pendingSince = null;
      this.arm(s);
    }
    this.items.set(id, s);
    this.save(s);
    return structuredClone(s);
  }

  remove(id: string): void {
    this.require(id);
    this.items.delete(id);
    this.db.deleteSchedule(id);
    this.emit({ type: 'schedule_updated', id, schedule: null });
  }

  /** Starts a run as soon as the folder is free, without moving the next scheduled time. */
  async runNow(id: string): Promise<Schedule> {
    const s = this.require(id);
    if (s.lastRun?.status === 'running') throw new ChainError('This schedule is already running.', 409);
    const workspace = this.db.getWorkspace(s.workspaceId);
    if (!workspace?.trusted) {
      throw new ChainError('This workspace is untrusted. Trust the workspace in Security & Sandbox before running schedules.', 403);
    }
    if (s.settings.approvalMode === 'auto-all' && !workspace.allowAutonomousAutoAll) {
      throw new ChainError(
        'Autonomous Auto-All is disabled for this workspace. Open Chat Settings (gear icon to the right of the chat name) → Security & Sandbox, make sure "Trust this workspace" is checked first, then enable "Allow autonomous Auto-All" — or switch the schedule to Auto-Edit.',
        403
      );
    }
    s.runRequested = true;
    this.save(s);
    await this.tick();
    return structuredClone(s);
  }

  /** Runs what is due, one at a time. */
  tick(): Promise<void> {
    this.ticking = this.ticking.then(() => this.runDue()).catch(() => {});
    return this.ticking;
  }

  // ---- Internals ----

  private require(id: string): Schedule {
    const s = this.items.get(id);
    if (!s) throw new ChainError('Schedule not found.', 404);
    return s;
  }

  /** Drops schedules of removed workspaces (their rows are deleted by the database). */
  private prune(): void {
    for (const s of this.items.values()) {
      if (!this.db.getWorkspace(s.workspaceId)) this.items.delete(s.id);
    }
  }

  private arm(s: Schedule): void {
    s.nextRunAt = s.enabled ? nextRunAfter(s.rule, this.now()) : null;
    if (s.enabled && s.nextRunAt === null) throw new ChainError('That time has already passed: pick a later one.');
  }

  /** Moves past the due time; a one-time schedule turns itself off. */
  private advance(s: Schedule): void {
    s.pendingSince = null;
    s.nextRunAt = nextRunAfter(s.rule, this.now(), s.nextRunAt);
    if (s.nextRunAt === null) s.enabled = false;
  }

  private async runDue(): Promise<void> {
    if (this.disposed || this.host.isStopping) return;
    this.prune();
    for (const s of this.items.values()) {
      const now = this.now();
      const due = s.enabled && s.nextRunAt !== null && s.nextRunAt <= now;
      if (due && s.pendingSince === null) {
        if (!s.catchUp && now - s.nextRunAt! > MISSED_AFTER_MS) {
          this.skip(s, 'Missed while the app was closed or asleep.', true);
          continue;
        }
        s.pendingSince = now;
        this.save(s);
      }
      if (!due && !s.runRequested) continue;
      if (s.lastRun?.status === 'running') {
        this.skip(s, 'The previous run was still going.', due);
        continue;
      }
      await this.launch(s, due);
    }
  }

  private skip(s: Schedule, note: string, due: boolean): void {
    if (due) this.advance(s);
    s.runRequested = false;
    // A still-running run keeps its status, so its end is recorded
    s.lastRun =
      s.lastRun?.status === 'running'
        ? { ...s.lastRun, note: `A later run was skipped: ${note}` }
        : { at: this.now(), status: 'skipped', note, sessionId: null, chainId: null };
    this.save(s, true);
  }

  private async launch(s: Schedule, due: boolean): Promise<void> {
    const workspace = this.db.getWorkspace(s.workspaceId);
    if (!workspace || this.host.isRelocating?.(s.workspaceId)) return;
    if (!workspace.trusted) {
      this.skip(s, 'Workspace is untrusted. Trust this workspace in Security & Sandbox to allow schedules to run.', due);
      return;
    }
    if (s.settings.approvalMode === 'auto-all' && !workspace.allowAutonomousAutoAll) {
      this.skip(
        s,
        'Autonomous Auto-All is disabled for this workspace. Open Chat Settings (gear icon to the right of the chat name) → Security & Sandbox, make sure "Trust this workspace" is checked first, then enable "Allow autonomous Auto-All" — or switch the schedule to Auto-Edit.',
        due
      );
      return;
    }
    // A chain waits for its folder by itself
    if (s.target.kind === 'prompt' && this.host.turnFiles.inFolder(workspace.path).length > 0) return;
    // "Run now" is the user's own choice, so only scheduled runs check the quota
    if (due && !s.runRequested) {
      const windows = await this.host.chains.usageWindows(s.settings.backend).catch(() => null);
      if (usageNearlyFull(windows, this.now())) {
        this.skip(s, "The agent's usage window is nearly full.", true);
        return;
      }
    }
    if (this.disposed || this.items.get(s.id) !== s) return;
    if (due) this.advance(s);
    s.runRequested = false;
    const run: ScheduleRun = { at: this.now(), status: 'running', note: null, sessionId: null, chainId: null };
    s.lastRun = run;
    try {
      if (s.target.kind === 'chain') {
        const chain = this.host.chains.create({
          workspaceId: s.workspaceId,
          title: s.name,
          autoResume: true,
          jobs: s.target.jobs.map((j) => ({ ...s.settings, ...j })),
        });
        run.chainId = chain.id;
        this.save(s);
        return;
      }
      const { settings } = s;
      const session = this.db.createSession({
        workspaceId: s.workspaceId,
        title: s.name,
        backend: settings.backend,
        modelId: settings.modelId,
        approvalMode: settings.approvalMode,
        enabledMcpServers: settings.enabledMcpServers,
      });
      this.db.updateSession(session.id, {
        claudeModel: settings.claudeModel,
        antigravityModel: settings.antigravityModel,
        codexModel: settings.codexModel,
        thinkingMode: settings.thinkingMode,
      });
      run.sessionId = session.id;
      this.save(s);
      await this.host.startTurn(session.id, s.target.prompt, undefined, [], { codexExec: true });
    } catch (err) {
      s.lastRun = { ...run, status: 'failed', note: (err as Error).message };
      this.save(s, true);
    }
  }

  private runningIn(sessionId: string): Schedule | undefined {
    return [...this.items.values()].find((s) => s.lastRun?.status === 'running' && s.lastRun.sessionId === sessionId);
  }

  private onEvent(event: AgentEvent): void {
    if (this.disposed || this.host.isStopping) return;
    if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
    if (!this.runningIn(event.sessionId)) return;
    this.outcomes.set(
      event.sessionId,
      event.type === 'turn_error'
        ? { status: 'failed', note: event.error }
        : event.status === 'completed'
          ? { status: 'done', note: null }
          : { status: 'failed', note: event.status === 'aborted' ? 'Stopped.' : 'Step limit reached.' }
    );
  }

  private onSettled({ sessionId, push }: TurnSettled): void {
    const s = this.runningIn(sessionId);
    const outcome = this.outcomes.get(sessionId);
    if (!s || !outcome || this.disposed) return;
    this.outcomes.delete(sessionId);
    const failedPush = push?.status === 'error' ? { status: 'failed' as const, note: push.message } : null;
    s.lastRun = { ...s.lastRun!, ...(failedPush ?? outcome) };
    this.save(s, true);
  }

  private onChain(chain: JobChain): void {
    if (this.disposed) return;
    for (const s of this.items.values()) {
      if (s.lastRun?.chainId === chain.id) this.applyChain(s, chain);
    }
  }

  private onChainDeleted(chainId: string): void {
    if (this.disposed) return;
    for (const s of this.items.values()) {
      if (s.lastRun?.chainId === chainId && s.lastRun.status === 'running') {
        s.lastRun = { ...s.lastRun, status: 'failed', note: 'Job chain was deleted.' };
        this.save(s, true);
      }
    }
  }

  private applyChain(s: Schedule, chain: JobChain): void {
    const status: ScheduleRunStatus =
      chain.status === 'done' ? 'done' : chain.status === 'cancelled' ? 'failed' : chain.status === 'paused' ? 'paused' : 'running';
    const note = chain.status === 'cancelled' ? 'Cancelled.' : chain.status === 'paused' ? chain.pauseMessage : null;
    if (s.lastRun!.status === status && s.lastRun!.note === note) return;
    s.lastRun = { ...s.lastRun!, status, note };
    this.save(s, status !== 'running');
  }

  private save(s: Schedule, ended = false): void {
    if (this.disposed || !this.items.has(s.id)) return;
    s.updatedAt = this.now();
    this.db.saveSchedule(s);
    this.emit({ type: 'schedule_updated', id: s.id, schedule: structuredClone(s), ...(ended ? { ended } : {}) });
  }

  private emit(event: ScheduleUpdatedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener
      }
    }
  }
}

function scheduleName(raw: unknown, target: ScheduleTarget): string {
  const given = typeof raw === 'string' ? raw.trim() : '';
  const fallback = target.kind === 'prompt' ? target.prompt : target.jobs[0]!.title;
  return (given || fallback).replace(/\s+/g, ' ').slice(0, 80);
}
