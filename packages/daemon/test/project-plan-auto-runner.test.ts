import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hashPlanCommand,
  MAX_PHASE_REVIEW_ROUNDS,
  setProjectPlanPhaseStatus,
  type AgentEvent,
  type CliModelOption,
  type NeedsYouItem,
  type PhaseReviewRun,
  type ProjectPlanRun,
  type ProjectPlanUpdateProposal,
  type Session,
  type SessionBackend,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { ChatAgent } from '../src/runtime/agent-chat.js';
import type { CreateChainInput, JobChain, JobChainEvent, TurnSettled } from '../src/runtime/job-chains.js';
import {
  ProjectPlanAutoRunner,
  type ProjectPlanAutoHost,
  type ProjectPlanAutoRunnerOptions,
} from '../src/runtime/project-plan-auto-runner.js';
import type { PushAlertEvent } from '../src/runtime/push-notifications.js';

const dbs: LocalCodeDatabase[] = [];
const dirs: string[] = [];
const runners: ProjectPlanAutoRunner[] = [];

afterEach(async () => {
  for (const r of runners.splice(0)) {
    try {
      r.dispose();
    } catch {
      // Ignore cleanup errors
    }
  }
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
  }
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

const TWO_JOB_REPLY = [
  'Here is the job split:',
  '',
  '**Job 1: Core types (waits for: nothing; Model: Opus, Effort: high)**',
  '```text',
  'Add core types and exports.',
  '```',
  '',
  '**Job 2: Runner wiring (after Job 1; Model: Haiku, Effort: low)**',
  '```text',
  'Wire the runner and add tests.',
  '```',
].join('\n');

const ONE_JOB_REPLY = [
  '**Job 1: Single task (waits for: nothing; Model: Sonnet, Effort: medium)**',
  '```text',
  'Implement the feature cleanly.',
  '```',
].join('\n');

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition.');
}

interface HarnessOptions {
  planContent: string;
  slug?: string;
  trusted?: boolean;
  allowAutonomousAutoAll?: boolean;
  modelsByBackend?: Partial<Record<SessionBackend, CliModelOption[]>>;
  runnerOptions?: ProjectPlanAutoRunnerOptions;
  autoStartJobReply?: (phaseId: string, sessionId: string, turnId: string) => void;
}

class AutoRunnerHarness {
  readonly db: LocalCodeDatabase;
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly slug: string;
  readonly planFilePath: string;

  readonly chains = new Map<string, JobChain>();
  readonly createdChainInputs: CreateChainInput[] = [];
  readonly startJobListCalls: Array<{ phaseId: string; agent: ChatAgent }> = [];
  readonly markPhaseDoneCalls: Array<{ phaseId: string; revision: string }> = [];
  readonly pushAlerts: PushAlertEvent[] = [];
  readonly runningSessions = new Set<string>();

  private readonly agentListeners = new Set<(event: AgentEvent) => void>();
  private readonly settledListeners = new Set<(s: TurnSettled) => void>();
  private readonly chainListeners = new Set<(event: JobChainEvent) => void>();
  private readonly reviewListeners = new Set<(workspaceId: string, slug: string) => void>();
  private readonly modelsByBackend: Partial<Record<SessionBackend, CliModelOption[]>>;
  private readonly autoStartJobReply?: (phaseId: string, sessionId: string, turnId: string) => void;
  private chainSeq = 0;
  private turnSeq = 0;
  private reviewSeq = 0;
  clock = 100_000;
  /** Holds `startJobList` open until resolved. */
  jobListGate: Promise<void> | null = null;
  readonly pausedChainIds: string[] = [];

  constructor(
    db: LocalCodeDatabase,
    workspaceId: string,
    workspacePath: string,
    slug: string,
    opts: HarnessOptions
  ) {
    this.db = db;
    this.workspaceId = workspaceId;
    this.workspacePath = workspacePath;
    this.slug = slug;
    this.planFilePath = path.join(workspacePath, 'docs', 'plans', `${slug}.md`);
    this.modelsByBackend = opts.modelsByBackend ?? {};
    this.autoStartJobReply = opts.autoStartJobReply;
  }

  static async create(opts: HarnessOptions): Promise<AutoRunnerHarness> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-auto-'));
    dirs.push(dir);
    const repoDir = path.join(dir, 'repo');
    const plansDir = path.join(repoDir, 'docs', 'plans');
    await fs.mkdir(plansDir, { recursive: true });
    const slug = opts.slug ?? 'demo-plan';
    await fs.writeFile(path.join(plansDir, `${slug}.md`), opts.planContent, 'utf8');

    const db = new LocalCodeDatabase(path.join(dir, 'state.db'));
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(repoDir);
    if (opts.trusted !== false) {
      db.updateWorkspaceSecurity(ws.id, {
        trusted: true,
        allowAutonomousAutoAll: Boolean(opts.allowAutonomousAutoAll),
      });
    }
    return new AutoRunnerHarness(db, ws.id, repoDir, slug, opts);
  }

  makeHost(): ProjectPlanAutoHost {
    return {
      chains: {
        list: (workspaceId?: string) =>
          [...this.chains.values()].filter((c) => !workspaceId || c.workspaceId === workspaceId),
        get: (id: string) => this.chains.get(id) ?? null,
        create: (input: CreateChainInput) => {
          this.createdChainInputs.push(input);
          const id = `chain_${++this.chainSeq}`;
          const now = this.clock;
          const chain: JobChain = {
            id,
            workspaceId: input.workspaceId ?? this.workspaceId,
            sourceSessionId: input.sourceSessionId ?? null,
            title: input.title ?? `Chain ${this.chainSeq}`,
            planLink: input.planLink as JobChain['planLink'],
            status: 'running',
            pauseReason: null,
            pauseMessage: null,
            resumeAt: null,
            autoResume: Boolean(input.autoResume),
            allowAgentFallback: Boolean(input.allowAgentFallback),
            fallbackAgents: (input.fallbackAgents as JobChain['fallbackAgents']) ?? [],
            allowParallel: Boolean(input.allowParallel),
            maxParallel: typeof input.maxParallel === 'number' ? input.maxParallel : 3,
            deliveryMode: 'branch',
            pauseRequested: false,
            defaults: {
              backend: 'claude-code',
              modelId: null,
              claudeModel: null,
              antigravityModel: null,
              codexModel: null,
              thinkingMode: 'default',
              approvalMode: 'auto-edit',
              enabledMcpServers: [],
            },
            jobs: input.jobs.map((j, idx) => ({
              id: typeof j.id === 'string' ? j.id : `job_${idx + 1}`,
              title: String(j.title ?? `Job ${idx + 1}`),
              prompt: String(j.prompt ?? ''),
              status: 'running',
              sessionId: null,
              turnId: null,
              commitSha: null,
              reason: null,
              message: null,
              startedAt: now,
              finishedAt: null,
              attempts: 1,
              dependsOn: Array.isArray(j.dependsOn) ? (j.dependsOn as string[]) : [],
              backend: (j.backend as SessionBackend) ?? 'claude-code',
              modelId: (j.modelId as string | null) ?? null,
              claudeModel: (j.claudeModel as string | null) ?? null,
              antigravityModel: (j.antigravityModel as string | null) ?? null,
              codexModel: (j.codexModel as string | null) ?? null,
              thinkingMode: (j.thinkingMode as JobChain['defaults']['thinkingMode']) ?? 'default',
              approvalMode: (j.approvalMode as JobChain['defaults']['approvalMode']) ?? 'auto-edit',
              enabledMcpServers: Array.isArray(j.enabledMcpServers)
                ? (j.enabledMcpServers as string[])
                : [],
            })),
            createdAt: now,
            updatedAt: now,
          };
          this.chains.set(id, chain);
          this.emitChain({ type: 'job_chain_updated', chain });
          return chain;
        },
        pause: (id: string) => {
          this.pausedChainIds.push(id);
          return this.updateChain(id, { status: 'paused', pauseReason: 'user' });
        },
        subscribe: (listener) => {
          this.chainListeners.add(listener);
          return () => this.chainListeners.delete(listener);
        },
      },
      subscribe: (listener) => {
        this.agentListeners.add(listener);
        return () => this.agentListeners.delete(listener);
      },
      onTurnSettled: (listener) => {
        this.settledListeners.add(listener);
        return () => this.settledListeners.delete(listener);
      },
      isRunning: (sessionId: string) => this.runningSessions.has(sessionId),
      startJobList: async (workspaceId, slug, phaseId, agent) => {
        this.startJobListCalls.push({ phaseId, agent });
        const sessionId = `sess_jobs_${phaseId}_${++this.turnSeq}`;
        const turnId = `turn_${this.turnSeq}`;
        const session: Session = this.db.createSession({
          id: sessionId,
          workspaceId,
          title: `Jobs: ${slug} · ${phaseId}`,
          backend: agent.backend,
          approvalMode: 'ask',
        });
        this.db.addProjectPlanChat({
          sessionId,
          workspaceId,
          kind: 'jobs',
          slug,
          phaseId,
          createdAt: this.clock,
        });
        this.db.insertMessage({
          id: `msg_u_${this.turnSeq}`,
          sessionId,
          turnId,
          role: 'user',
          content: `Draft jobs for ${phaseId}`,
          createdAt: this.clock,
        });
        this.runningSessions.add(sessionId);
        if (this.autoStartJobReply) {
          this.autoStartJobReply(phaseId, sessionId, turnId);
        }
        await this.jobListGate;
        return { session, turnId };
      },
      markPhaseDone: async (_workspaceId, _slug, phaseId, revision) => {
        this.markPhaseDoneCalls.push({ phaseId, revision });
        setProjectPlanPhaseStatus(
          this.planFilePath,
          phaseId,
          { state: 'done', date: '2026-12-31', commit: 'abc1234' },
          revision
        );
      },
      listModelsForBackend: async (backend) => this.modelsByBackend[backend] ?? [],
      subscribeReviewChanges: (listener) => {
        this.reviewListeners.add(listener);
        return () => this.reviewListeners.delete(listener);
      },
    };
  }

  createRunner(extraOptions: ProjectPlanAutoRunnerOptions = {}): ProjectPlanAutoRunner {
    const runner = new ProjectPlanAutoRunner(this.db, this.makeHost(), {
      now: () => this.clock,
      tickIntervalMs: 50,
      onPushAlert: (e) => this.pushAlerts.push(e),
      ...extraOptions,
    });
    runners.push(runner);
    return runner;
  }

  finishJobListTurn(
    sessionId: string,
    turnId: string,
    reply: string,
    status: 'completed' | 'aborted' | 'max_steps' = 'completed'
  ): void {
    if (reply) {
      this.db.insertMessage({
        id: `msg_a_${crypto.randomUUID().slice(0, 8)}`,
        sessionId,
        turnId,
        role: 'assistant',
        content: reply,
        createdAt: this.clock,
      });
    }
    this.runningSessions.delete(sessionId);
    for (const l of this.agentListeners) {
      l({ type: 'turn_complete', sessionId, turnId, status });
    }
    for (const l of this.settledListeners) {
      l({ sessionId, turnId, push: null });
    }
  }

  failJobListTurn(sessionId: string, turnId: string, error: string): void {
    this.db.saveTurnFailure({
      sessionId,
      turnId,
      error,
      createdAt: this.clock,
    });
    this.runningSessions.delete(sessionId);
    for (const l of this.agentListeners) {
      l({ type: 'turn_error', sessionId, turnId, error });
    }
    for (const l of this.settledListeners) {
      l({ sessionId, turnId, push: null });
    }
  }

  updateChain(chainId: string, patch: Partial<JobChain>): JobChain {
    const chain = this.chains.get(chainId);
    if (!chain) throw new Error(`Chain ${chainId} not found`);
    const next: JobChain = { ...chain, ...patch, updatedAt: this.clock };
    this.chains.set(chainId, next);
    this.emitChain({ type: 'job_chain_updated', chain: next });
    return next;
  }

  saveReview(
    phaseId: string,
    triggerChainId: string,
    overrides: Partial<PhaseReviewRun> = {}
  ): PhaseReviewRun {
    const id = overrides.id ?? `rev_${++this.reviewSeq}`;
    const review: PhaseReviewRun = {
      id,
      workspaceId: this.workspaceId,
      slug: this.slug,
      phaseId,
      triggerChainId,
      baseSha: 'abc1234',
      round: 1,
      maxRounds: MAX_PHASE_REVIEW_ROUNDS,
      status: overrides.status ?? 'clean',
      stopReason: overrides.stopReason ?? null,
      stopMessage: overrides.stopMessage ?? null,
      clean: overrides.clean ?? (overrides.status === undefined || overrides.status === 'clean'),
      rounds: overrides.rounds ?? [],
      fixChainIds: overrides.fixChainIds ?? [],
      seenFindingKeys: [],
      seenBlockers: [],
      lastDiffHash: null,
      createdAt: this.clock,
      updatedAt: this.clock,
    };
    this.db.saveProjectPlanReview(review);
    for (const l of this.reviewListeners) {
      l(this.workspaceId, this.slug);
    }
    return review;
  }

  addNeedsYou(overrides: Partial<NeedsYouItem> & { phaseId: string }): NeedsYouItem {
    const item: NeedsYouItem = {
      id: overrides.id ?? `ny_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: this.workspaceId,
      slug: this.slug,
      phaseId: overrides.phaseId,
      kind: overrides.kind ?? 'you',
      checkId: overrides.checkId ?? null,
      reviewId: overrides.reviewId ?? null,
      title: overrides.title ?? 'Manual check',
      steps: overrides.steps ?? 'Verify manually',
      blocking: overrides.blocking ?? false,
      status: overrides.status ?? 'waiting',
      note: overrides.note ?? null,
      fixChainId: overrides.fixChainId ?? null,
      createdAt: this.clock,
      updatedAt: this.clock,
    };
    this.db.upsertPlanNeedsYouItem(item);
    return item;
  }

  latestRun(): ProjectPlanRun | null {
    return this.db.getLatestProjectPlanRun(this.workspaceId, this.slug);
  }

  private emitChain(event: JobChainEvent): void {
    for (const l of this.chainListeners) l(event);
  }
}

const DEFAULT_AGENT = {
  backend: 'claude-code' as const,
  claudeModel: 'sonnet',
  thinkingMode: 'default' as const,
};

function twoPhasePlan(p1Continue: 'when-clean' | 'wait' | 'always', extraP2 = ''): string {
  return [
    '# Demo Plan',
    '',
    '## Phases',
    '',
    '### P1: First phase',
    `- Continue: ${p1Continue}`,
    '**Goal:** Build part one.',
    '- P1-C1 [review]: Part one is implemented.',
    '',
    '### P2: Second phase',
    '- Continue: when-clean',
    '**Goal:** Build part two.',
    '- P2-C1 [review]: Part two is implemented.',
    ...(extraP2 ? [extraP2] : []),
    '',
  ].join('\n');
}

describe('ProjectPlanAutoRunner', () => {
  it('refuses to start on untrusted workspace, plan errors, active run in workspace, or no open phases', async () => {
    const untrusted = await AutoRunnerHarness.create({
      planContent: twoPhasePlan('when-clean'),
      trusted: false,
    });
    const rUntrusted = untrusted.createRunner();
    expect(() =>
      rUntrusted.startHandsOff(untrusted.workspaceId, untrusted.slug, { agent: DEFAULT_AGENT })
    ).toThrow(/trust/i);

    const broken = await AutoRunnerHarness.create({
      planContent: '# Bad Plan\n\n## Phases\n\n### P1: Bad\n- Continue: invalid-mode\n',
    });
    const rBroken = broken.createRunner();
    expect(() =>
      rBroken.startHandsOff(broken.workspaceId, broken.slug, { agent: DEFAULT_AGENT })
    ).toThrow(/Fix the plan file/i);

    const allDone = await AutoRunnerHarness.create({
      planContent: '# Done Plan\n\n## Phases\n\n### P1: Done\n- Status: done (2026-12-31)\n**Goal:** Done.\n',
    });
    const rDone = allDone.createRunner();
    expect(() =>
      rDone.startHandsOff(allDone.workspaceId, allDone.slug, { agent: DEFAULT_AGENT })
    ).toThrow(/No open phases/i);

    // Concurrent second plan in same workspace refused
    const active = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    await fs.writeFile(
      path.join(active.workspacePath, 'docs', 'plans', 'second-plan.md'),
      twoPhasePlan('when-clean'),
      'utf8'
    );
    const rActive = active.createRunner();
    rActive.startHandsOff(active.workspaceId, active.slug, { agent: DEFAULT_AGENT });
    expect(() =>
      rActive.startHandsOff(active.workspaceId, 'second-plan', { agent: DEFAULT_AGENT })
    ).toThrow(/already running hands-off/i);
  });

  it('advances P1 -> P2 under when-clean after clean review, then completes with plan_finished alert', async () => {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    const runner = h.createRunner();
    const run = runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

    // P1 drafting -> chain -> clean review
    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    const p1Session = h.latestRun()!.currentSessionId!;
    h.finishJobListTurn(p1Session, 'turn_1', ONE_JOB_REPLY);

    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const p1ChainId = h.latestRun()!.currentChainId!;
    expect(h.latestRun()!.jobsUsed).toBe(1);
    h.updateChain(p1ChainId, { status: 'done' });

    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', p1ChainId, { status: 'clean', clean: true });

    // Should mark P1 done and start drafting P2
    await waitUntil(() => h.latestRun()?.currentPhaseId === 'P2' && h.latestRun()?.currentSessionId !== null);
    expect(h.markPhaseDoneCalls.map((c) => c.phaseId)).toEqual(['P1']);

    const p2Session = h.latestRun()!.currentSessionId!;
    h.finishJobListTurn(p2Session, 'turn_2', ONE_JOB_REPLY);

    await waitUntil(() => h.latestRun()?.stage === 'running_chain' && h.latestRun()?.currentPhaseId === 'P2');
    const p2ChainId = h.latestRun()!.currentChainId!;
    h.updateChain(p2ChainId, { status: 'done' });

    await waitUntil(() => h.latestRun()?.stage === 'reviewing' && h.latestRun()?.currentPhaseId === 'P2');
    h.saveReview('P2', p2ChainId, { status: 'clean', clean: true });

    await waitUntil(() => h.latestRun()?.status === 'completed');
    const finalRun = h.db.getProjectPlanRun(run.id)!;
    expect(finalRun.status).toBe('completed');
    expect(finalRun.jobsUsed).toBe(2);
    expect(h.markPhaseDoneCalls.map((c) => c.phaseId)).toEqual(['P1', 'P2']);
    expect(h.pushAlerts).toEqual([
      expect.objectContaining({ kind: 'plan_finished', workspaceId: h.workspaceId, slug: h.slug }),
    ]);
  });

  it('stops after P1 with phase_wait and plan_needs_you when Continue is wait', async () => {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('wait') });
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);

    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const p1ChainId = h.latestRun()!.currentChainId!;
    h.updateChain(p1ChainId, { status: 'done' });

    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', p1ChainId, { status: 'clean', clean: true });

    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(h.markPhaseDoneCalls.map((c) => c.phaseId)).toEqual(['P1']);
    expect(h.startJobListCalls.map((c) => c.phaseId)).toEqual(['P1']);
    expect(h.latestRun()?.stopReason).toBe('phase_wait');
    expect(h.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'phase_wait', phaseId: 'P1' })
    );
  });

  it('stops under when-clean when review is not clean (e.g. unverified_only)', async () => {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);

    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const p1ChainId = h.latestRun()!.currentChainId!;
    h.updateChain(p1ChainId, { status: 'done' });

    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', p1ChainId, {
      status: 'stopped',
      stopReason: 'unverified_only',
      stopMessage: 'One check could not be verified automatically.',
      clean: false,
    });

    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(h.latestRun()?.stopReason).toBe('review_not_clean');
    expect(h.markPhaseDoneCalls).toHaveLength(0);
    expect(h.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'review_not_clean' })
    );
  });

  it('advances past non-blocking open problems under always, while stopping on hard blockers', async () => {
    // 1) `always` advances past unverified_only + non-blocking Needs You item
    const hAdvance = await AutoRunnerHarness.create({ planContent: twoPhasePlan('always') });
    const rAdvance = hAdvance.createRunner();
    rAdvance.startHandsOff(hAdvance.workspaceId, hAdvance.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hAdvance.latestRun()?.currentSessionId !== null);
    hAdvance.finishJobListTurn(hAdvance.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);

    await waitUntil(() => hAdvance.latestRun()?.stage === 'running_chain');
    const c1 = hAdvance.latestRun()!.currentChainId!;
    hAdvance.updateChain(c1, { status: 'done' });

    await waitUntil(() => hAdvance.latestRun()?.stage === 'reviewing');
    hAdvance.addNeedsYou({ phaseId: 'P1', blocking: false, status: 'waiting' });
    hAdvance.saveReview('P1', c1, { status: 'stopped', stopReason: 'unverified_only', clean: false });

    await waitUntil(() => hAdvance.latestRun()?.currentPhaseId === 'P2');
    expect(hAdvance.markPhaseDoneCalls.map((c) => c.phaseId)).toEqual(['P1']);

    // 2) `always` NEVER bypasses a blocking Needs You item
    const hBlocking = await AutoRunnerHarness.create({ planContent: twoPhasePlan('always') });
    const rBlocking = hBlocking.createRunner();
    rBlocking.startHandsOff(hBlocking.workspaceId, hBlocking.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hBlocking.latestRun()?.currentSessionId !== null);
    hBlocking.finishJobListTurn(hBlocking.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => hBlocking.latestRun()?.stage === 'running_chain');
    const cb = hBlocking.latestRun()!.currentChainId!;
    hBlocking.updateChain(cb, { status: 'done' });
    await waitUntil(() => hBlocking.latestRun()?.stage === 'reviewing');
    hBlocking.addNeedsYou({ phaseId: 'P1', blocking: true, status: 'waiting' });
    hBlocking.saveReview('P1', cb, { status: 'clean', clean: true });

    await waitUntil(() => hBlocking.latestRun()?.status === 'stopped');
    expect(hBlocking.latestRun()?.stopReason).toBe('blocking_needs_you');
    expect(hBlocking.markPhaseDoneCalls).toHaveLength(0);

    // 3) `always` NEVER bypasses a paused chain (non-auto-resume) or merge failure
    const hMerge = await AutoRunnerHarness.create({ planContent: twoPhasePlan('always') });
    const rMerge = hMerge.createRunner();
    rMerge.startHandsOff(hMerge.workspaceId, hMerge.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hMerge.latestRun()?.currentSessionId !== null);
    hMerge.finishJobListTurn(hMerge.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => hMerge.latestRun()?.stage === 'running_chain');
    const cm = hMerge.latestRun()!.currentChainId!;
    hMerge.updateChain(cm, { status: 'paused', pauseReason: 'merge_conflict', pauseMessage: 'Conflict in app.ts' });

    await waitUntil(() => hMerge.latestRun()?.status === 'stopped');
    expect(hMerge.latestRun()?.stopReason).toBe('merge_failed');
    expect(hMerge.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'merge_failed' })
    );

    // 4) `always` NEVER bypasses a paused review fix chain
    const hFixPaused = await AutoRunnerHarness.create({ planContent: twoPhasePlan('always') });
    const rFixPaused = hFixPaused.createRunner();
    rFixPaused.startHandsOff(hFixPaused.workspaceId, hFixPaused.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hFixPaused.latestRun()?.currentSessionId !== null);
    hFixPaused.finishJobListTurn(hFixPaused.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => hFixPaused.latestRun()?.stage === 'running_chain');
    const cfp = hFixPaused.latestRun()!.currentChainId!;
    hFixPaused.updateChain(cfp, { status: 'done' });
    await waitUntil(() => hFixPaused.latestRun()?.stage === 'reviewing');
    hFixPaused.saveReview('P1', cfp, {
      status: 'stopped',
      stopReason: 'fix_chain_paused',
      stopMessage: 'Fix chain paused (verify_failed).',
      clean: false,
    });

    await waitUntil(() => hFixPaused.latestRun()?.status === 'stopped');
    expect(hFixPaused.latestRun()?.stopReason).toBe('chain_paused');

    // 5) `always` NEVER bypasses unapproved `auto` commands (on P2 or P1)
    const hUnapproved = await AutoRunnerHarness.create({
      planContent: twoPhasePlan('always', '- P2-C2 [auto]: `pnpm test`'),
    });
    const rUnapproved = hUnapproved.createRunner();
    rUnapproved.startHandsOff(hUnapproved.workspaceId, hUnapproved.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hUnapproved.latestRun()?.currentSessionId !== null);
    hUnapproved.finishJobListTurn(hUnapproved.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => hUnapproved.latestRun()?.stage === 'running_chain');
    const cu = hUnapproved.latestRun()!.currentChainId!;
    hUnapproved.updateChain(cu, { status: 'done' });
    await waitUntil(() => hUnapproved.latestRun()?.stage === 'reviewing');
    hUnapproved.saveReview('P1', cu, { status: 'clean', clean: true });

    await waitUntil(() => hUnapproved.latestRun()?.status === 'stopped');
    expect(hUnapproved.latestRun()?.stopReason).toBe('unapproved_commands');
    expect(hUnapproved.startJobListCalls.map((c) => c.phaseId)).toEqual(['P1']);
  });

  it('waits on usage_limit pause when autoResume and resumeAt are set, then continues when resumed', async () => {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('wait') });
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, {
      agent: DEFAULT_AGENT,
      chainOptions: { autoResume: true },
    });

    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const cid = h.latestRun()!.currentChainId!;

    h.updateChain(cid, {
      status: 'paused',
      pauseReason: 'usage_limit',
      autoResume: true,
      resumeAt: h.clock + 60_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.latestRun()?.status).toBe('running');

    // Auto-resumes and finishes
    h.updateChain(cid, { status: 'done', pauseReason: null, resumeAt: null });
    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', cid, { status: 'clean', clean: true });
    await waitUntil(() => h.latestRun()?.stopReason === 'phase_wait');
  });

  it('stops cleanly on invalid generated job lists (unreadable, unknown dep, cycle, >12 jobs, aborted turn)', async () => {
    const cases: Array<{ name: string; reply: string; abort?: boolean; expectMsg: RegExp }> = [
      {
        name: 'unreadable',
        reply: 'No code blocks here, just prose.',
        expectMsg: /No readable job blocks/i,
      },
      {
        name: 'unknown dependency',
        reply: '**Job 1: First (after Job 99)**\n```text\nDo work.\n```',
        expectMsg: /unknown Job 99/i,
      },
      {
        name: 'circular dependency',
        reply: [
          '**Job 1: A (after Job 2)**\n```text\nDo A.\n```',
          '**Job 2: B (after Job 1)**\n```text\nDo B.\n```',
        ].join('\n\n'),
        expectMsg: /Circular dependency/i,
      },
      {
        name: 'more than 12 jobs',
        reply: Array.from(
          { length: 13 },
          (_, i) => `**Job ${i + 1}: Task ${i + 1} (waits for: nothing)**\n\`\`\`text\nDo task ${i + 1}.\n\`\`\``
        ).join('\n\n'),
        expectMsg: /exceeding the limit of 12/i,
      },
      {
        name: 'aborted job-list turn',
        reply: ONE_JOB_REPLY,
        abort: true,
        expectMsg: /did not complete \(aborted\)/i,
      },
    ];

    for (const tc of cases) {
      const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
      const runner = h.createRunner();
      runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

      await waitUntil(() => h.latestRun()?.currentSessionId !== null);
      const sess = h.latestRun()!.currentSessionId!;
      h.finishJobListTurn(sess, 'turn_1', tc.reply, tc.abort ? 'aborted' : 'completed');

      await waitUntil(() => h.latestRun()?.status === 'stopped');
      expect(h.latestRun()?.stopReason, tc.name).toBe('invalid_job_list');
      expect(h.latestRun()?.stopMessage, tc.name).toMatch(tc.expectMsg);
      expect(h.createdChainInputs, tc.name).toHaveLength(0);
      expect(h.pushAlerts, tc.name).toContainEqual(
        expect.objectContaining({ kind: 'plan_needs_you', reason: 'invalid_job_list' })
      );
    }
  });

  it('maps proposed models and efforts via resolveModelForBackend and respects workspace approval rules', async () => {
    const agyModels: CliModelOption[] = [
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)', tier: 'high', preferred: true },
      { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)', tier: 'high', preferred: true },
      { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)', tier: 'low', preferred: true },
      { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)', tier: 'low', preferred: true },
    ];
    const h = await AutoRunnerHarness.create({
      planContent: twoPhasePlan('when-clean'),
      allowAutonomousAutoAll: false,
      modelsByBackend: { antigravity: agyModels },
    });
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, {
      agent: {
        backend: 'antigravity',
        antigravityModel: 'gemini-4-neon-medium',
        thinkingMode: 'medium',
      },
      chainOptions: {
        approvalMode: 'auto-all', // Must downgrade to auto-edit since workspace didn't opt into autonomous Auto-All
        allowParallel: true,
        maxParallel: 2,
      },
    });

    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', TWO_JOB_REPLY);

    await waitUntil(() => h.createdChainInputs.length === 1);
    const created = h.createdChainInputs[0]!;
    expect(created.allowParallel).toBe(true);
    expect(created.maxParallel).toBe(2);
    expect(created.planLink).toEqual({ slug: h.slug, phaseId: 'P1', planTitle: 'Demo Plan' });
    expect(created.jobs).toHaveLength(2);
    // Job 1 proposed Opus / high -> mapped to gemini-4-neon-high
    expect(created.jobs[0]).toMatchObject({
      id: 'job_1',
      dependsOn: [],
      backend: 'antigravity',
      antigravityModel: 'gemini-4-neon-high',
      thinkingMode: 'high',
      approvalMode: 'auto-edit',
    });
    // Job 2 proposed Haiku / low -> mapped to gemini-4-hydrogen-low, depends on job_1
    expect(created.jobs[1]).toMatchObject({
      id: 'job_2',
      dependsOn: ['job_1'],
      backend: 'antigravity',
      antigravityModel: 'gemini-4-hydrogen-low',
      thinkingMode: 'low',
      approvalMode: 'auto-edit',
    });
  });

  it('enforces per-plan maxJobs and maxRunningMinutes limits', async () => {
    // 1) maxJobs exceeded by generated job count
    const hJobs = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    hJobs.db.setProjectPlanSettings(hJobs.workspaceId, hJobs.slug, { maxJobs: 1 });
    const rJobs = hJobs.createRunner();
    rJobs.startHandsOff(hJobs.workspaceId, hJobs.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hJobs.latestRun()?.currentSessionId !== null);
    hJobs.finishJobListTurn(hJobs.latestRun()!.currentSessionId!, 'turn_1', TWO_JOB_REPLY);

    await waitUntil(() => hJobs.latestRun()?.status === 'stopped');
    expect(hJobs.latestRun()?.stopReason).toBe('limit_jobs');
    expect(hJobs.createdChainInputs).toHaveLength(0);
    expect(hJobs.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'limit_jobs' })
    );

    // 2) maxRunningMinutes enforced by periodic timer while waiting on chain
    const hTime = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    hTime.db.setProjectPlanSettings(hTime.workspaceId, hTime.slug, { maxRunningMinutes: 10 });
    const rTime = hTime.createRunner({ tickIntervalMs: 50 });
    rTime.startHandsOff(hTime.workspaceId, hTime.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => hTime.latestRun()?.currentSessionId !== null);
    hTime.finishJobListTurn(hTime.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => hTime.latestRun()?.stage === 'running_chain');

    // Advance fake clock past 10 minutes
    hTime.clock += 11 * 60_000;
    await waitUntil(() => hTime.latestRun()?.status === 'stopped');
    expect(hTime.latestRun()?.stopReason).toBe('limit_time');
    expect(hTime.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'limit_time' })
    );
  });

  it('recovers cleanly across restarts mid-drafting, mid-chain, and mid-review with zero duplicates', async () => {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    let runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

    // --- Restart 1: mid-drafting ---
    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    const p1Session = h.latestRun()!.currentSessionId!;
    expect(h.startJobListCalls).toHaveLength(1);

    runner.dispose();
    expect(h.latestRun()?.status).toBe('running'); // dispose never marks stopped!

    runner = h.createRunner();
    await runner.start();
    // Still running: zero duplicate job-list chats
    await new Promise((r) => setTimeout(r, 40));
    expect(h.startJobListCalls).toHaveLength(1);

    // Finish drafting turn on the recovered runner
    h.finishJobListTurn(p1Session, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const p1ChainId = h.latestRun()!.currentChainId!;
    expect(h.createdChainInputs).toHaveLength(1);

    // --- Restart 2: mid-chain ---
    runner.dispose();
    expect(h.latestRun()?.status).toBe('running');

    runner = h.createRunner();
    await runner.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(h.createdChainInputs).toHaveLength(1);

    // Chain finishes -> attaches to review
    h.updateChain(p1ChainId, { status: 'done' });
    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    const p1Review = h.saveReview('P1', p1ChainId, { status: 'reviewing', clean: false });
    await waitUntil(() => h.latestRun()?.currentReviewId === p1Review.id);

    // --- Restart 3: mid-review ---
    runner.dispose();
    expect(h.latestRun()?.status).toBe('running');

    runner = h.createRunner();
    await runner.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(h.startJobListCalls).toHaveLength(1);
    expect(h.createdChainInputs).toHaveLength(1);

    // Complete review -> advances to P2
    h.saveReview('P1', p1ChainId, { id: p1Review.id, status: 'clean', clean: true });
    await waitUntil(() => h.latestRun()?.currentPhaseId === 'P2' && h.latestRun()?.currentSessionId !== null);
    expect(h.startJobListCalls.map((c) => c.phaseId)).toEqual(['P1', 'P2']);
    expect(h.db.listProjectPlanReviews({ workspaceId: h.workspaceId, slug: h.slug, phaseId: 'P1' })).toHaveLength(1);
  });

  it('stops with plan_update_proposed without editing the plan file when between-phases hook proposes a diff', async () => {
    const initialContent = twoPhasePlan('when-clean');
    const h = await AutoRunnerHarness.create({ planContent: initialContent });

    const proposeSpy = vi.fn(async ({ afterPhaseId, run, planFile }) => {
      const proposal: ProjectPlanUpdateProposal = {
        id: 'prop_between_1',
        workspaceId: h.workspaceId,
        slug: h.slug,
        afterPhaseId,
        runId: run.id,
        sessionId: 'sess_prop_1',
        status: 'pending',
        summary: 'Add extra validation check to P2',
        baseRevision: planFile.revision,
        proposedContent: `${planFile.content}- P2-C2 [review]: Extra check.\n`,
        diff: '--- a/docs/plans/demo-plan.md\n+++ b/docs/plans/demo-plan.md\n@@ -12 +12,2 @@\n - P2-C1 [review]: Part two is implemented.\n+- P2-C2 [review]: Extra check.\n',
        changedPhaseIds: ['P2'],
        error: null,
        createdAt: h.clock,
        updatedAt: h.clock,
        decidedAt: null,
      };
      return proposal;
    });

    const runner = h.createRunner({ proposeBetweenPhases: proposeSpy });
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const c1 = h.latestRun()!.currentChainId!;
    h.updateChain(c1, { status: 'done' });
    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', c1, { status: 'clean', clean: true });

    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(proposeSpy).toHaveBeenCalledTimes(1);
    expect(h.latestRun()?.stopReason).toBe('plan_update_proposed');
    expect(h.startJobListCalls.map((c) => c.phaseId)).toEqual(['P1']);
    expect(h.db.getProjectPlanProposal('prop_between_1')?.status).toBe('pending');
    expect(h.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'plan_update_proposed' })
    );

    // Plan file must NOT have P2 edited (only P1 marked done)
    const onDisk = await fs.readFile(h.planFilePath, 'utf8');
    expect(onDisk).not.toContain('P2-C2');
    expect(onDisk).toContain('- Status: done');
  });

  it('stopHandsOff marks run stopped with reason user without emitting plan_needs_you', async () => {
    const h = await AutoRunnerHarness.create({
      planContent: twoPhasePlan('when-clean'),
    });
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });
    await waitUntil(() => h.latestRun()?.currentSessionId !== null);

    const stopped = runner.stopHandsOff(h.workspaceId, h.slug);
    expect(stopped.status).toBe('stopped');
    expect(stopped.stopReason).toBe('user');
    expect(h.pushAlerts).toEqual([]);
  });

  /** Starts a run and finishes its job-list turn, leaving the P1 chain running. */
  async function startWithChain(mode: 'when-clean' | 'wait') {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan(mode) });
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });
    await waitUntil(() => Boolean(h.latestRun()?.currentSessionId));
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    return { h, runner, chainId: h.latestRun()!.currentChainId! };
  }

  it('keeps a run stopped when Stop is pressed while the job-list chat is starting', async () => {
    const h = await AutoRunnerHarness.create({ planContent: twoPhasePlan('when-clean') });
    let release!: () => void;
    h.jobListGate = new Promise((r) => (release = r));
    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });
    await waitUntil(() => h.startJobListCalls.length === 1);
    runner.stopHandsOff(h.workspaceId, h.slug);
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(h.latestRun()?.status).toBe('stopped');
    expect(h.latestRun()?.stopReason).toBe('user');
  });

  it('resumes onto a paused chain instead of starting a second one', async () => {
    const { h, runner, chainId } = await startWithChain('when-clean');
    h.updateChain(chainId, { status: 'paused', pauseReason: 'merge_conflict' });
    await waitUntil(() => h.latestRun()?.status === 'stopped');

    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });
    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(h.latestRun()?.stopReason).toBe('merge_failed');
    expect(h.startJobListCalls).toHaveLength(1);
    expect(h.createdChainInputs).toHaveLength(1);
  });

  it('does not mark an unclean phase done in wait mode, and resume does not redo it', async () => {
    const { h, runner, chainId } = await startWithChain('wait');
    h.updateChain(chainId, { status: 'done' });
    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', chainId, { status: 'stopped', stopReason: 'unverified_only', clean: false });
    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(h.latestRun()?.stopReason).toBe('review_not_clean');
    expect(h.markPhaseDoneCalls).toHaveLength(0);

    h.clock += 1000;
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });
    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(h.latestRun()?.stopReason).toBe('review_not_clean');
    expect(h.startJobListCalls).toHaveLength(1);
  });

  it('pauses the active chain when the running-time limit is reached', async () => {
    const { h, chainId } = await startWithChain('when-clean');
    h.clock += 24 * 60 * 60_000;
    await waitUntil(() => h.latestRun()?.stopReason === 'limit_time');
    expect(h.pausedChainIds).toEqual([chainId]);
  });

  it('stops with unapproved_commands if review enters awaiting_approval mid-run', async () => {
    const h = await AutoRunnerHarness.create({
      planContent: [
        '# Demo Plan',
        '',
        '## Phases',
        '',
        '### P1: First phase',
        '- Continue: always',
        '**Goal:** Build part one.',
        '- P1-C1 [auto]: `pnpm test`',
        '',
      ].join('\n'),
    });
    // Approve P1 command initially so P1 starts, then simulate review entering awaiting_approval
    // (e.g. if the plan file's auto command changed while the chain was running)
    h.db.approvePlanCommand({
      workspaceId: h.workspaceId,
      slug: h.slug,
      commandHash: hashPlanCommand('pnpm test'),
      commandText: 'pnpm test',
    });

    const runner = h.createRunner();
    runner.startHandsOff(h.workspaceId, h.slug, { agent: DEFAULT_AGENT });

    await waitUntil(() => h.latestRun()?.currentSessionId !== null);
    h.finishJobListTurn(h.latestRun()!.currentSessionId!, 'turn_1', ONE_JOB_REPLY);
    await waitUntil(() => h.latestRun()?.stage === 'running_chain');
    const c1 = h.latestRun()!.currentChainId!;
    h.updateChain(c1, { status: 'done' });
    await waitUntil(() => h.latestRun()?.stage === 'reviewing');
    h.saveReview('P1', c1, { status: 'awaiting_approval', clean: false });

    await waitUntil(() => h.latestRun()?.status === 'stopped');
    expect(h.latestRun()?.stopReason).toBe('unapproved_commands');
    expect(h.pushAlerts).toContainEqual(
      expect.objectContaining({ kind: 'plan_needs_you', reason: 'unapproved_commands' })
    );
  });
});
