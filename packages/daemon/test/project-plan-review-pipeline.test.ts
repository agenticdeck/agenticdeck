/**
 * End-to-end & restart-safety tests for Phase 17 automatic phase review pipeline,
 * fix rounds, early stops, opt-in tester cleanup, Needs You gating, and HTTP routes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hashPlanCommand,
  runGit,
  type AgentEvent,
  type PhaseReviewRun,
  type SessionBackend,
  type TesterEvidence,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { CreateChainInput, JobChain, JobChainEvent, TurnSettled } from '../src/runtime/job-chains.js';
import {
  ProjectPlanReviewRunner,
  type ProjectPlanReviewHost,
  type ProjectPlanReviewRunnerOptions,
} from '../src/runtime/project-plan-review-runner.js';
import type { PhaseReviewerOutcome, RunPhaseReviewerInput } from '../src/runtime/project-plan-reviewer.js';
import { startDaemon, type RunningDaemon } from '../src/server/start-server.js';

const cli = {
  reply: 'JOB DONE',
  replies: [] as string[],
};

vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: {
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    const content = cli.replies.length > 0 ? cli.replies.shift()! : cli.reply;
    const message = {
      id: `m_${o.turnId}`,
      sessionId: o.sessionId,
      turnId: o.turnId,
      role: 'assistant',
      content,
      createdAt: Date.now(),
    };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

const BASE_PLAN = `# Plan: Demo feature

Goal overview.

## Phases

### P1: Core engine

- Status: open
- Continue: when-clean

**Goal:** Build the core engine.

**Done when:**

- P1-C1 [auto]: \`echo check-one\`
- P1-C2 [review]: Core exports work properly.
- P1-C3 [you]: Visually inspect the output.

### P2: Follow-up

- Status: open

**Goal:** Build the follow-up.
`;

interface FakeChainHarness {
  chains: Map<string, JobChain>;
  createdFixChains: CreateChainInput[];
  cancelledIds: string[];
  listeners: Set<(event: JobChainEvent) => void>;
  eventListeners: Set<(event: AgentEvent) => void>;
  settleListeners: Set<(s: TurnSettled) => void>;
  runningSessions: Set<string>;
  abortedSessions: string[];
  stoppedProcesses: string[];
  host: ProjectPlanReviewHost;
  emitChain(chain: JobChain): void;
  makeLinkedChain(overrides?: Partial<JobChain>): JobChain;
  onFixChainCreated?: (chain: JobChain, input: CreateChainInput) => void;
}

function createFakeHost(workspaceId: string): FakeChainHarness {
  const chains = new Map<string, JobChain>();
  const createdFixChains: CreateChainInput[] = [];
  const cancelledIds: string[] = [];
  const listeners = new Set<(event: JobChainEvent) => void>();
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const settleListeners = new Set<(s: TurnSettled) => void>();
  const runningSessions = new Set<string>();
  const abortedSessions: string[] = [];
  const stoppedProcesses: string[] = [];
  let seq = 0;

  const harness: FakeChainHarness = {
    chains,
    createdFixChains,
    cancelledIds,
    listeners,
    eventListeners,
    settleListeners,
    runningSessions,
    abortedSessions,
    stoppedProcesses,
    emitChain(chain: JobChain) {
      chains.set(chain.id, chain);
      for (const listener of [...listeners]) {
        listener({ type: 'job_chain_updated', chain });
      }
    },
    makeLinkedChain(overrides: Partial<JobChain> = {}): JobChain {
      const id = overrides.id ?? `chain_${++seq}`;
      const now = Date.now();
      return {
        id,
        workspaceId,
        sourceSessionId: null,
        title: 'Phase chain',
        planLink: { slug: 'demo', phaseId: 'P1', planTitle: 'Demo feature' },
        status: 'running',
        pauseReason: null,
        pauseMessage: null,
        resumeAt: null,
        autoResume: false,
        allowAgentFallback: false,
        fallbackAgents: [],
        allowParallel: false,
        maxParallel: 1,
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
        jobs: [
          {
            id: 'job_1',
            title: 'Build',
            prompt: 'Build it',
            dependsOn: [],
            backend: 'claude-code',
            modelId: null,
            claudeModel: null,
            antigravityModel: null,
            codexModel: null,
            thinkingMode: 'default',
            approvalMode: 'auto-edit',
            enabledMcpServers: [],
            status: 'done',
            sessionId: null,
            commitSha: null,
            baseSha: null,
            message: null,
            startedAt: now - 1000,
            finishedAt: now,
          },
        ],
        createdAt: now - 1000,
        updatedAt: now,
        ...overrides,
      };
    },
    host: {
      chains: {
        list: (wsId?: string) =>
          [...chains.values()].filter((c) => !wsId || c.workspaceId === wsId),
        get: (id: string) => chains.get(id) ?? null,
        create: (input: CreateChainInput) => {
          createdFixChains.push(input);
          const id = `fix_chain_${++seq}`;
          const now = Date.now();
          const chain: JobChain = {
            id,
            workspaceId: input.workspaceId ?? workspaceId,
            sourceSessionId: input.sourceSessionId ?? null,
            title: input.title ?? 'Fix chain',
            planLink: input.planLink as JobChain['planLink'],
            status: 'running',
            pauseReason: null,
            pauseMessage: null,
            resumeAt: null,
            autoResume: false,
            allowAgentFallback: false,
            fallbackAgents: [],
            allowParallel: false,
            maxParallel: 1,
            deliveryMode: 'branch',
            pauseRequested: false,
            defaults: {
              backend: (input.jobs[0]?.backend as SessionBackend) ?? 'claude-code',
              modelId: null,
              claudeModel: null,
              antigravityModel: null,
              codexModel: null,
              thinkingMode: 'default',
              approvalMode: (input.jobs[0]?.approvalMode as 'auto-edit') ?? 'auto-edit',
              enabledMcpServers: [],
            },
            jobs: input.jobs.map((j, i) => ({
              id: `fix_job_${i + 1}`,
              title: String(j.title ?? `Fix ${i + 1}`),
              prompt: String(j.prompt ?? ''),
              dependsOn: [],
              backend: (j.backend as SessionBackend) ?? 'claude-code',
              modelId: null,
              claudeModel: null,
              antigravityModel: null,
              codexModel: null,
              thinkingMode: 'default',
              approvalMode: (j.approvalMode as 'auto-edit') ?? 'auto-edit',
              enabledMcpServers: [],
              status: 'running',
              sessionId: null,
              commitSha: null,
              baseSha: null,
              message: null,
              startedAt: now,
              finishedAt: null,
            })),
            createdAt: now,
            updatedAt: now,
          };
          chains.set(chain.id, chain);
          harness.onFixChainCreated?.(chain, input);
          return chain;
        },
        cancel: (id: string) => {
          cancelledIds.push(id);
          const chain = chains.get(id)!;
          chain.status = 'cancelled';
          chain.updatedAt = Date.now();
          return chain;
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      processes: {
        list: () => [],
        stop: (id: string) => {
          stoppedProcesses.push(id);
          return true;
        },
      },
      isBackendAvailable: async () => true,
      getReadyWorkspaceSandbox: async () => undefined,
      subscribe: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onTurnSettled: (listener) => {
        settleListeners.add(listener);
        return () => settleListeners.delete(listener);
      },
      startTurn: async () => ({ turnId: `turn_${++seq}` }),
      abortTurn: (sessionId: string) => {
        abortedSessions.push(sessionId);
        runningSessions.delete(sessionId);
        return true;
      },
      isRunning: (sessionId: string) => runningSessions.has(sessionId),
      isStopping: false,
    },
  };

  return harness;
}

function makeCleanOutcome(overrides: Partial<PhaseReviewerOutcome> = {}): PhaseReviewerOutcome {
  return {
    reviewer: {
      backend: 'codex',
      model: null,
      effort: null,
      sameAgentFallback: false,
      fallbackReason: null,
    },
    reviewSessionId: 'sess_rev_1',
    reviewTurnId: 'turn_rev_1',
    checks: [{ id: 'P1-C2', verdict: 'pass', evidence: 'Checked src/core.ts:12.' }],
    findings: [],
    parseError: null,
    invalidFindings: 0,
    clean: true,
    diffHash: 'hash_clean',
    interrupted: false,
    reply: '{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"Checked src/core.ts:12."}],"findings":[]}',
    ...overrides,
  };
}

async function initGitRepo(dir: string): Promise<string> {
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test'], { cwd: dir });
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'src.txt'), 'initial\n');
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'init'], { cwd: dir });
  return (await runGit(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
}

async function writePlan(repo: string, content = BASE_PLAN, slug = 'demo') {
  const file = path.join(repo, 'docs', 'plans', `${slug}.md`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

describe('ProjectPlanReviewRunner (Phase 17a–17d pipeline)', () => {
  let tmp: string;
  let repo: string;
  let db: LocalCodeDatabase;
  let workspaceId: string;
  let baseSha: string;
  let activeRunners: ProjectPlanReviewRunner[];
  const previousHome = process.env.LOCAL_CODE_HOME;

  beforeEach(async () => {
    activeRunners = [];
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-review-pipe-')));
    process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
    repo = path.join(tmp, 'repo');
    await fs.mkdir(repo);
    baseSha = await initGitRepo(repo);
    await writePlan(repo);
    await fs.writeFile(path.join(repo, 'src.txt'), 'initial\nphase1-change\n');
    db = new LocalCodeDatabase(path.join(tmp, 'state.db'));
    workspaceId = db.createOrOpenWorkspace(repo).id;
    db.updateWorkspaceSecurity(workspaceId, { trusted: true });
  });

  afterEach(async () => {
    for (const r of activeRunners) {
      await r.dispose();
    }
    db.close();
    if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
    else process.env.LOCAL_CODE_HOME = previousHome;
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  function createRunner(
    host: ProjectPlanReviewHost,
    options: ProjectPlanReviewRunnerOptions = {}
  ): ProjectPlanReviewRunner {
    const runner = new ProjectPlanReviewRunner(db, host, options);
    activeRunners.push(runner);
    return runner;
  }

  function latestReview(slug = 'demo', phaseId = 'P1'): PhaseReviewRun | null {
    return db.listProjectPlanReviews({ workspaceId, slug, phaseId })[0] ?? null;
  }

  it('waits for unapproved auto command, runs auto + reviewer after approval, and marks clean', async () => {
    const harness = createFakeHost(workspaceId);
    const executedCmds: string[] = [];
    const changedSlugs: string[] = [];
    let reviewerInput: RunPhaseReviewerInput | null = null;

    const runner = createRunner(harness.host, {
      onChanged: (_ws, slug) => changedSlugs.push(slug),
      commandRunner: async (cmd) => {
        executedCmds.push(cmd);
        return { ok: true, exitCode: 0, output: 'check-one ok', timedOut: false };
      },
      reviewerRunner: async (input) => {
        reviewerInput = input;
        return makeCleanOutcome({ diffHash: input.diffHash ?? 'h1' });
      },
    });
    await runner.start();

    const chain = harness.makeLinkedChain({ status: 'done' });
    chain.jobs[0]!.baseSha = baseSha;
    harness.emitChain(chain);

    // Must stop at awaiting_approval and NOT run the command yet
    await vi.waitFor(() => expect(latestReview()?.status).toBe('awaiting_approval'));
    expect(executedCmds).toEqual([]);
    expect(changedSlugs).toContain('demo');

    // Approve exact command hash -> immediately resumes and completes clean
    runner.approveCommands(workspaceId, 'demo', 'P1');
    await vi.waitFor(() => expect(latestReview()?.status).toBe('clean'));

    const review = latestReview()!;
    expect(review.clean).toBe(true);
    expect(review.round).toBe(1);
    expect(executedCmds).toEqual(['echo check-one']);
    expect(reviewerInput?.autoResults).toHaveLength(1);
    expect(reviewerInput?.autoResults?.[0]?.ok).toBe(true);
    expect(reviewerInput?.diff).toContain('+phase1-change');

    // `you` check from the phase is synced to Needs You
    const needsYou = db.listPlanNeedsYouItems({ workspaceId, slug: 'demo', phaseId: 'P1' });
    expect(needsYou).toHaveLength(1);
    expect(needsYou[0]!.kind).toBe('you');
    expect(needsYou[0]!.checkId).toBe('P1-C3');
  });

  it('re-prompts for approval whenever an auto command is edited', async () => {
    const harness = createFakeHost(workspaceId);
    const executedCmds: string[] = [];

    // Pre-approve original command
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    // Edit the command in the plan file
    await writePlan(repo, BASE_PLAN.replace('`echo check-one`', '`echo check-edited`'));

    const runner = createRunner(harness.host, {
      commandRunner: async (cmd) => {
        executedCmds.push(cmd);
        return { ok: true, exitCode: 0, output: 'ok', timedOut: false };
      },
      reviewerRunner: async (input) => makeCleanOutcome({ diffHash: input.diffHash ?? 'h1' }),
    });
    await runner.start();

    harness.emitChain(harness.makeLinkedChain({ status: 'done' }));
    await vi.waitFor(() => expect(latestReview()?.status).toBe('awaiting_approval'));
    expect(executedCmds).toEqual([]);

    // Approving the edited command resumes execution
    runner.approveCommands(workspaceId, 'demo', 'P1', ['echo check-edited']);
    await vi.waitFor(() => expect(latestReview()?.status).toBe('clean'));
    expect(executedCmds).toEqual(['echo check-edited']);
  });

  it('runs a linked fix chain on failing review and finishes clean on round 2', async () => {
    const harness = createFakeHost(workspaceId);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    let reviewCalls = 0;
    const runner = createRunner(harness.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      reviewerRunner: async (input) => {
        reviewCalls++;
        if (reviewCalls === 1) {
          return {
            reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
            reviewSessionId: 'sess_r1',
            reviewTurnId: 'turn_r1',
            checks: [{ id: 'P1-C2', verdict: 'fail', evidence: 'Missing export in src.txt.' }],
            findings: [{ file: 'src.txt', line: 2, severity: 'major', summary: 'Broken export' }],
            parseError: null,
            invalidFindings: 0,
            clean: false,
            diffHash: input.diffHash ?? 'h1',
            interrupted: false,
            reply: '',
          };
        }
        return makeCleanOutcome({
          reviewSessionId: 'sess_r2',
          reviewTurnId: 'turn_r2',
          diffHash: input.diffHash ?? 'h2',
        });
      },
    });
    await runner.start();

    const trigger = harness.makeLinkedChain({ status: 'done' });
    trigger.jobs[0]!.baseSha = baseSha;
    harness.emitChain(trigger);

    // Round 1 fails -> creates fix chain and waits in `fixing`
    await vi.waitFor(() => expect(latestReview()?.status).toBe('fixing'));
    expect(harness.createdFixChains).toHaveLength(1);
    const fixInput = harness.createdFixChains[0]!;
    expect(fixInput.planLink).toEqual({ slug: 'demo', phaseId: 'P1', planTitle: 'Demo feature' });
    expect(String(fixInput.jobs[0]!.prompt)).toContain('P1-C2');
    expect(String(fixInput.jobs[0]!.prompt)).toContain('Broken export');

    // Simulate fix chain making a code change and finishing
    await fs.writeFile(path.join(repo, 'src.txt'), 'initial\nphase1-change\nfixed-export\n');
    const fixChainId = latestReview()!.fixChainIds[0]!;
    const fixChain = harness.chains.get(fixChainId)!;
    fixChain.status = 'done';
    harness.emitChain(fixChain);

    // Round 2 runs and finishes clean!
    await vi.waitFor(() => expect(latestReview()?.status).toBe('clean'));
    expect(reviewCalls).toBe(2);
    expect(latestReview()!.round).toBe(2);
    expect(latestReview()!.rounds).toHaveLength(2);
  });

  it('stops early at max_rounds (3 reviews cap) when new failures keep appearing', async () => {
    const harness = createFakeHost(workspaceId);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    let reviewCalls = 0;
    harness.onFixChainCreated = (fixChain) => {
      // Each fix modifies a file and completes asynchronously
      queueMicrotask(async () => {
        await fs.writeFile(path.join(repo, 'src.txt'), `change-${reviewCalls}-${Date.now()}\n`);
        fixChain.status = 'done';
        harness.emitChain(fixChain);
      });
    };

    const runner = createRunner(harness.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      reviewerRunner: async (input) => {
        reviewCalls++;
        return {
          reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
          reviewSessionId: `sess_r${reviewCalls}`,
          reviewTurnId: `turn_r${reviewCalls}`,
          checks: [{ id: 'P1-C2', verdict: 'pass', evidence: 'ok' }],
          findings: [
            {
              file: `file_${reviewCalls}.ts`,
              line: reviewCalls * 10,
              severity: 'major',
              summary: `Distinct failure number ${reviewCalls} in module ${reviewCalls}`,
            },
          ],
          parseError: null,
          invalidFindings: 0,
          clean: false,
          diffHash: input.diffHash ?? `h${reviewCalls}`,
          interrupted: false,
          reply: '',
        };
      },
    });
    await runner.start();

    const trigger = harness.makeLinkedChain({ status: 'done' });
    trigger.jobs[0]!.baseSha = baseSha;
    harness.emitChain(trigger);

    await vi.waitFor(() => expect(latestReview()?.status).toBe('stopped'));
    const review = latestReview()!;
    expect(review.stopReason).toBe('max_rounds');
    expect(review.round).toBe(3);
    expect(reviewCalls).toBe(3);
    expect(harness.createdFixChains).toHaveLength(2);
    const stoppedItem = db
      .listPlanNeedsYouItems({ workspaceId, slug: 'demo', phaseId: 'P1' })
      .find((i) => i.kind === 'stopped_review');
    expect(stoppedItem?.blocking).toBe(true);
    expect(stoppedItem?.steps).toContain('max_rounds');
  });

  it('stops early with repeated when the same blocking finding repeats after fixing', async () => {
    const harness = createFakeHost(workspaceId);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    let reviewCalls = 0;
    harness.onFixChainCreated = (fixChain) => {
      queueMicrotask(async () => {
        await fs.writeFile(path.join(repo, 'src.txt'), `attempt-${reviewCalls}\n`);
        fixChain.status = 'done';
        harness.emitChain(fixChain);
      });
    };

    const runner = createRunner(harness.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      reviewerRunner: async (input) => {
        reviewCalls++;
        return {
          reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
          reviewSessionId: `sess_rep_${reviewCalls}`,
          reviewTurnId: `turn_rep_${reviewCalls}`,
          checks: [{ id: 'P1-C2', verdict: 'fail', evidence: 'Still missing null check.' }],
          findings: [
            { file: 'src.txt', line: 10, severity: 'critical', summary: 'Null pointer dereference on empty input' },
          ],
          parseError: null,
          invalidFindings: 0,
          clean: false,
          diffHash: input.diffHash ?? `h${reviewCalls}`,
          interrupted: false,
          reply: '',
        };
      },
    });
    await runner.start();

    const trigger = harness.makeLinkedChain({ status: 'done' });
    trigger.jobs[0]!.baseSha = baseSha;
    harness.emitChain(trigger);

    await vi.waitFor(() => expect(latestReview()?.status).toBe('stopped'));
    expect(latestReview()!.stopReason).toBe('repeated');
    expect(reviewCalls).toBe(2);
    expect(harness.createdFixChains).toHaveLength(1);
  });

  it('stops early with no_changes without spending a second review turn when fix makes no diff changes', async () => {
    const harness = createFakeHost(workspaceId);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    let reviewCalls = 0;
    harness.onFixChainCreated = (fixChain) => {
      // Fix chain finishes WITHOUT touching any files
      queueMicrotask(() => {
        fixChain.status = 'done';
        harness.emitChain(fixChain);
      });
    };

    const runner = createRunner(harness.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      reviewerRunner: async (input) => {
        reviewCalls++;
        return {
          reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
          reviewSessionId: 'sess_nc',
          reviewTurnId: 'turn_nc',
          checks: [{ id: 'P1-C2', verdict: 'fail', evidence: 'Still broken.' }],
          findings: [],
          parseError: null,
          invalidFindings: 0,
          clean: false,
          diffHash: input.diffHash ?? 'same_hash',
          interrupted: false,
          reply: '',
        };
      },
    });
    await runner.start();

    const trigger = harness.makeLinkedChain({ status: 'done' });
    trigger.jobs[0]!.baseSha = baseSha;
    harness.emitChain(trigger);

    await vi.waitFor(() => expect(latestReview()?.status).toBe('stopped'));
    expect(latestReview()!.stopReason).toBe('no_changes');
    // Crucial: reviewer was NEVER called a second time!
    expect(reviewCalls).toBe(1);
  });

  it('stops early with fix_chain_paused and merge_failed when fix chain pauses', async () => {
    const harness = createFakeHost(workspaceId);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    const failingOutcome = async (input: RunPhaseReviewerInput): Promise<PhaseReviewerOutcome> => ({
      reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
      reviewSessionId: 'sess_f',
      reviewTurnId: 'turn_f',
      checks: [{ id: 'P1-C2', verdict: 'fail', evidence: 'Failed.' }],
      findings: [],
      parseError: null,
      invalidFindings: 0,
      clean: false,
      diffHash: input.diffHash ?? 'h1',
      interrupted: false,
      reply: '',
    });

    const runner = createRunner(harness.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      reviewerRunner: failingOutcome,
    });
    await runner.start();

    // Case 1: merge_conflict -> merge_failed
    const c1 = harness.makeLinkedChain({ id: 'chain_m1', status: 'done' });
    c1.jobs[0]!.baseSha = baseSha;
    harness.emitChain(c1);
    await vi.waitFor(() => expect(latestReview()?.status).toBe('fixing'));

    const fix1 = harness.chains.get(latestReview()!.fixChainIds[0]!)!;
    fix1.status = 'paused';
    fix1.pauseReason = 'merge_conflict';
    fix1.pauseMessage = 'Conflict in src.txt';
    harness.emitChain(fix1);

    await vi.waitFor(() => expect(latestReview()?.status).toBe('stopped'));
    expect(latestReview()!.stopReason).toBe('merge_failed');
    expect(latestReview()!.stopMessage).toContain('Conflict in src.txt');

    // Case 2: verify_failed -> fix_chain_paused
    const c2 = harness.makeLinkedChain({ id: 'chain_m2', status: 'done' });
    c2.jobs[0]!.baseSha = baseSha;
    harness.emitChain(c2);
    await vi.waitFor(() => expect(latestReview()?.status).toBe('fixing'));

    const fix2 = harness.chains.get(latestReview()!.fixChainIds[0]!)!;
    fix2.status = 'paused';
    fix2.pauseReason = 'verify_failed';
    fix2.pauseMessage = 'Tests failed';
    harness.emitChain(fix2);

    await vi.waitFor(() => expect(latestReview()?.status).toBe('stopped'));
    expect(latestReview()!.stopReason).toBe('fix_chain_paused');
    expect(latestReview()!.stopMessage).toContain('verify_failed');
  });

  it('recovers safely across restart without re-running completed auto checks, duplicate fix chains, or second review chats', async () => {
    const planTwoAuto = BASE_PLAN.replace(
      '- P1-C1 [auto]: `echo check-one`',
      '- P1-C1 [auto]: `echo check-one`\n- P1-C4 [auto]: `echo check-two`'
    );
    await writePlan(repo, planTwoAuto);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-two'),
      commandText: 'echo check-two',
    });

    // 1. Simulate crash mid-auto_checks (P1-C1 already persisted, P1-C1B remaining)
    const now = Date.now();
    const persistedAutoRun: PhaseReviewRun = {
      id: 'rev_restart_auto',
      workspaceId,
      slug: 'demo',
      phaseId: 'P1',
      triggerChainId: 'chain_restart_1',
      baseSha,
      round: 1,
      maxRounds: 3,
      status: 'auto_checks',
      stopReason: null,
      stopMessage: null,
      clean: false,
      rounds: [
        {
          round: 1,
          autoResults: [
            {
              checkId: 'P1-C1',
              command: 'echo check-one',
              commandHash: hashPlanCommand('echo check-one'),
              ok: true,
              exitCode: 0,
              output: 'already done',
              timedOut: false,
              deniedByRule: false,
              durationMs: 5,
              finishedAt: now - 500,
            },
          ],
          tester: null,
          reviewer: null,
          reviewSessionId: null,
          reviewTurnId: null,
          checks: [],
          findings: [],
          parseError: null,
          invalidFindings: 0,
          clean: false,
          diffHash: null,
          fixChainId: null,
          startedAt: now - 1000,
          finishedAt: null,
        },
      ],
      fixChainIds: [],
      seenFindingKeys: [],
      seenBlockers: [],
      lastDiffHash: null,
      createdAt: now - 1000,
      updatedAt: now - 500,
    };
    db.saveProjectPlanReview(persistedAutoRun);

    const harness1 = createFakeHost(workspaceId);
    const ranCommands: string[] = [];
    const runner1 = createRunner(harness1.host, {
      commandRunner: async (cmd) => {
        ranCommands.push(cmd);
        return { ok: true, exitCode: 0, output: 'second check ok', timedOut: false };
      },
      reviewerRunner: async (input) => makeCleanOutcome({ diffHash: input.diffHash ?? 'h1' }),
    });
    await runner1.start();

    await vi.waitFor(() => expect(db.getProjectPlanReview('rev_restart_auto')?.status).toBe('clean'));
    // P1-C1 was NOT re-run; only P1-C1B ran!
    expect(ranCommands).toEqual(['echo check-two']);

    // Replaying the same triggerChainId must NOT start a second review!
    harness1.emitChain(harness1.makeLinkedChain({ id: 'chain_restart_1', status: 'done' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(db.listProjectPlanReviews({ workspaceId })).toHaveLength(1);
    await runner1.dispose();

    // 2. Simulate restart mid-fixing while fix chain is still running -> NO duplicate fix chain created
    const harness2 = createFakeHost(workspaceId);
    const existingFix = harness2.makeLinkedChain({ id: 'fix_existing', status: 'running' });
    harness2.chains.set(existingFix.id, existingFix);
    db.saveProjectPlanReview({
      ...persistedAutoRun,
      id: 'rev_restart_fix',
      triggerChainId: 'chain_restart_2',
      status: 'fixing',
      fixChainIds: ['fix_existing'],
      rounds: [
        {
          ...persistedAutoRun.rounds[0]!,
          fixChainId: 'fix_existing',
          finishedAt: now,
        },
      ],
      lastDiffHash: 'old_diff_hash',
      createdAt: now + 10,
      updatedAt: now + 10,
    });

    const runner2 = createRunner(harness2.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      reviewerRunner: async (input) => makeCleanOutcome({ diffHash: input.diffHash ?? 'new_diff_hash' }),
    });
    await runner2.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(harness2.createdFixChains).toHaveLength(0);
    expect(db.getProjectPlanReview('rev_restart_fix')?.status).toBe('fixing');

    // Now the existing fix chain finishes -> advances to round 2 and becomes clean
    existingFix.status = 'done';
    harness2.emitChain(existingFix);
    await vi.waitFor(() => expect(db.getProjectPlanReview('rev_restart_fix')?.status).toBe('clean'));
    expect(db.getProjectPlanReview('rev_restart_fix')?.round).toBe(2);
    expect(harness2.createdFixChains).toHaveLength(0);
    await runner2.dispose();

    // 3. Simulate restart mid-reviewing where reviewSessionId + reviewTurnId already finished in SQLite
    const reviewSession = db.createSession({
      id: 'sess_persisted_rev',
      workspaceId,
      title: 'Phase review',
      backend: 'codex',
      approvalMode: 'ask',
    });
    db.insertMessage({
      id: 'msg_persisted_rev',
      sessionId: reviewSession.id,
      turnId: 'turn_persisted_rev',
      role: 'assistant',
      content: '```json\n{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"Verified src.txt."}],"findings":[]}\n```',
      createdAt: now + 100,
    });
    db.saveProjectPlanReview({
      ...persistedAutoRun,
      id: 'rev_restart_reviewing',
      triggerChainId: 'chain_restart_3',
      status: 'reviewing',
      rounds: [
        {
          ...persistedAutoRun.rounds[0]!,
          autoResults: [
            persistedAutoRun.rounds[0]!.autoResults[0]!,
            {
              checkId: 'P1-C4',
              command: 'echo check-two',
              commandHash: hashPlanCommand('echo check-two'),
              ok: true,
              exitCode: 0,
              output: 'ok',
              timedOut: false,
              deniedByRule: false,
              durationMs: 5,
              finishedAt: now,
            },
          ],
          reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
          reviewSessionId: reviewSession.id,
          reviewTurnId: 'turn_persisted_rev',
        },
      ],
      createdAt: now + 20,
      updatedAt: now + 20,
    });

    const harness3 = createFakeHost(workspaceId);
    const startTurnSpy = vi.spyOn(harness3.host, 'startTurn');
    const runner3 = createRunner(harness3.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
    });
    await runner3.start();

    // Uses REAL runPhaseReviewer resume path: reads stored reply and marks clean WITHOUT calling startTurn!
    await vi.waitFor(() => expect(db.getProjectPlanReview('rev_restart_reviewing')?.status).toBe('clean'));
    expect(startTurnSpy).not.toHaveBeenCalled();
  });

  it('runs opt-in tester only when testerEnabled is true and cleans up worktrees on cancel and restart', async () => {
    const harness = createFakeHost(workspaceId);
    db.approvePlanCommand({
      workspaceId,
      slug: 'demo',
      commandHash: hashPlanCommand('echo check-one'),
      commandText: 'echo check-one',
    });

    // 1. Default testerEnabled === false -> tester is NOT called
    let testerCalls = 0;
    let receivedTester: TesterEvidence | null | undefined;
    const runnerOff = createRunner(harness.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      testerRunner: async () => {
        testerCalls++;
        return { ok: true, summary: 'ran', output: 'ok', timedOut: false, durationMs: 10, error: null };
      },
      reviewerRunner: async (input) => {
        receivedTester = input.tester;
        return makeCleanOutcome({ diffHash: input.diffHash ?? 'h1' });
      },
    });
    await runnerOff.start();
    harness.emitChain(harness.makeLinkedChain({ id: 'chain_t1', status: 'done' }));
    await vi.waitFor(() => expect(latestReview()?.status).toBe('clean'));
    expect(testerCalls).toBe(0);
    expect(receivedTester).toBeNull();
    await runnerOff.dispose();

    // 2. Enable testerEnabled -> tester runs and passes evidence to reviewer
    db.setProjectPlanSettings(workspaceId, 'demo', { testerEnabled: true });
    const harnessOn = createFakeHost(workspaceId);
    const runnerOn = createRunner(harnessOn.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      testerRunner: async () => {
        testerCalls++;
        return { ok: true, summary: 'App booted cleanly', output: 'HTTP 200', timedOut: false, durationMs: 25, error: null };
      },
      reviewerRunner: async (input) => {
        receivedTester = input.tester;
        return makeCleanOutcome({ diffHash: input.diffHash ?? 'h2' });
      },
    });
    await runnerOn.start();
    harnessOn.emitChain(harnessOn.makeLinkedChain({ id: 'chain_t2', status: 'done' }));
    await vi.waitFor(() => expect(latestReview()?.status).toBe('clean'));
    expect(testerCalls).toBe(1);
    expect(receivedTester?.summary).toBe('App booted cleanly');
    await runnerOn.dispose();

    // 3. Orphaned tester worktree cleanup on restart (`start()`) and on cancel
    const orphanWorktree = path.join(tmp, 'worktrees', 'plan-tester-orphan1');
    const orphanTempData = path.join(tmp, 'temp-data-orphan1');
    await fs.mkdir(path.dirname(orphanWorktree), { recursive: true });
    await fs.mkdir(orphanTempData, { recursive: true });
    await runGit(['worktree', 'add', '--detach', orphanWorktree, 'HEAD'], { cwd: repo });
    db.insertPlanTesterRun({
      id: 'orphan1',
      workspaceId,
      reviewId: 'rev_orphan',
      worktreePath: orphanWorktree,
      tempDataDir: orphanTempData,
      branchName: '',
      createdAt: Date.now() - 5000,
    });

    const harnessRecovery = createFakeHost(workspaceId);
    const runnerRecovery = createRunner(harnessRecovery.host);
    await runnerRecovery.start();

    expect(db.listPlanTesterRuns()).toEqual([]);
    await expect(fs.stat(orphanWorktree)).rejects.toThrow();
    await expect(fs.stat(orphanTempData)).rejects.toThrow();

    // 4. Cancel while tester is running cleans up its worktree immediately
    const cancelWorktree = path.join(tmp, 'worktrees', 'plan-tester-cancel1');
    const cancelTempData = path.join(tmp, 'temp-data-cancel1');
    await fs.mkdir(cancelTempData, { recursive: true });
    await runGit(['worktree', 'add', '--detach', cancelWorktree, 'HEAD'], { cwd: repo });

    let releaseTester!: () => void;
    const testerBlocked = new Promise<void>((r) => (releaseTester = r));
    const harnessCancel = createFakeHost(workspaceId);
    const runnerCancel = createRunner(harnessCancel.host, {
      commandRunner: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
      testerRunner: async (input) => {
        db.insertPlanTesterRun({
          id: 'cancel1',
          workspaceId,
          reviewId: input.reviewId,
          worktreePath: cancelWorktree,
          tempDataDir: cancelTempData,
          branchName: '',
          createdAt: Date.now(),
        });
        input.signal?.addEventListener('abort', () => releaseTester(), { once: true });
        await testerBlocked;
        return { ok: false, summary: 'Cancelled', output: '', timedOut: false, durationMs: 5, error: 'Cancelled' };
      },
      reviewerRunner: async () => makeCleanOutcome(),
    });
    await runnerCancel.start();
    harnessCancel.emitChain(harnessCancel.makeLinkedChain({ id: 'chain_t3', status: 'done' }));
    await vi.waitFor(() => expect(latestReview()?.status).toBe('tester'));

    const cancelled = await runnerCancel.cancelReview(workspaceId, 'demo', 'P1');
    expect(cancelled.status).toBe('stopped');
    expect(cancelled.stopReason).toBe('cancelled');
    expect(db.listPlanTesterRuns()).toEqual([]);
    await expect(fs.stat(cancelWorktree)).rejects.toThrow();
    await expect(fs.stat(cancelTempData)).rejects.toThrow();
  });
});

describe('Phase 17 Needs You, next-phase gating & HTTP routes', () => {
  let tmp: string;
  let repo: string;
  let daemon: RunningDaemon;
  let workspaceId: string;
  let base: string;
  const previousHome = process.env.LOCAL_CODE_HOME;

  beforeEach(async () => {
    cli.reply = 'JOB DONE';
    cli.replies = [];
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-review-routes-')));
    process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
    repo = path.join(tmp, 'repo');
    await fs.mkdir(repo);
    await initGitRepo(repo);
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    workspaceId = daemon.db.createOrOpenWorkspace(repo).id;
    daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: true });
    base = `/api/workspaces/${workspaceId}/project-plans`;
  });

  afterEach(async () => {
    await daemon.close();
    if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
    else process.env.LOCAL_CODE_HOME = previousHome;
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const req = async (url: string, method = 'GET', body?: object) => {
    const res = await fetch(`${daemon.url}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  it('handles settings, command approval, review start/cancel, Needs You pass/later/fail, next-phase 409 gating, and /attention', async () => {
    const multiCheckPlan = `# Plan: Gated rollout

## Phases

### P1: First phase

- Status: done (2026-12-31)

**Goal:** Ship first phase.

**Done when:**

- P1-C1 [auto]: \`echo ok\`
- P1-C2 [you, blocking]: Confirm hardware switch works.

### P2: Second phase

- Status: open

**Goal:** Ship second phase.
`;
    await writePlan(repo, multiCheckPlan, 'gated');

    // 1. Settings route: defaults + PUT update + validation
    const initialPlan = (await req(`${base}/gated`)).body.plan;
    expect(initialPlan.settings).toEqual({
      testerEnabled: false,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });

    const badSettings = await req(`${base}/gated/settings`, 'PUT', { needsYouThreshold: -1 });
    expect(badSettings.status).toBe(400);

    const updatedSettings = await req(`${base}/gated/settings`, 'PUT', {
      testerEnabled: true,
      needsYouThreshold: 2,
    });
    expect(updatedSettings.status).toBe(200);
    expect(updatedSettings.body.settings).toEqual({
      testerEnabled: true,
      needsYouThreshold: 2,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
    expect(updatedSettings.body.plan.settings).toEqual({
      testerEnabled: true,
      needsYouThreshold: 2,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });

    // 2. Seed a blocking Needs You item on P1 -> blocks P2 startJobList with 409 & shows in /attention
    const now = Date.now();
    const blockingItem = daemon.db.upsertPlanNeedsYouItem({
      id: 'ny_block_1',
      workspaceId,
      slug: 'gated',
      phaseId: 'P1',
      kind: 'you',
      checkId: 'P1-C2',
      reviewId: null,
      title: 'P1-C2 (blocking) · First phase',
      steps: 'Confirm hardware switch works.',
      blocking: true,
      status: 'waiting',
      note: null,
      fixChainId: null,
      createdAt: now,
      updatedAt: now,
    });

    const attention1 = await req('/api/project-plans/attention');
    expect(attention1.status).toBe(200);
    expect(attention1.body.attention).toHaveLength(1);
    expect(attention1.body.attention[0]).toMatchObject({
      workspaceId,
      slug: 'gated',
      blockingCount: 1,
      waitingCount: 1,
    });

    const blockedP2 = await req(`${base}/gated/phases/P2/jobs`, 'POST', { backend: 'claude-code' });
    expect(blockedP2.status).toBe(409);
    expect(blockedP2.body.error).toContain('blocking');

    // 3. Needs You: Fail creates a linked fix chain and stores fixChainId on the item
    const failRes = await req(`${base}/gated/needs-you/${blockingItem.id}`, 'POST', {
      action: 'fail',
      note: 'Switch did not respond',
    });
    expect(failRes.status).toBe(200);
    expect(failRes.body.item.status).toBe('failed');
    expect(failRes.body.item.note).toBe('Switch did not respond');
    expect(failRes.body.chain).toBeTruthy();
    expect(failRes.body.chain.planLink).toEqual({
      slug: 'gated',
      phaseId: 'P1',
      planTitle: 'Gated rollout',
    });
    expect(failRes.body.item.fixChainId).toBe(failRes.body.chain.id);

    // Wait for the fix chain to finish (or cancel it)
    await vi.waitFor(() => {
      const c = daemon.sessions.chains.get(failRes.body.chain.id);
      expect(c?.status).toBe('done');
    });

    // 4. Mark blocking item as Pass -> clears blocking gate
    const passRes = await req(`${base}/gated/needs-you/${blockingItem.id}`, 'POST', { action: 'pass' });
    expect(passRes.status).toBe(200);
    expect(passRes.body.item.status).toBe('passed');
    expect(passRes.body.plan.nextPhaseGate.blocked).toBe(false);

    // 5. Threshold gating: custom threshold is 2 -> 3 non-blocking waiting/later items block P2 with 409
    for (let i = 1; i <= 3; i++) {
      daemon.db.upsertPlanNeedsYouItem({
        id: `ny_wait_${i}`,
        workspaceId,
        slug: 'gated',
        phaseId: 'P1',
        kind: 'unverified',
        checkId: `P1-U${i}`,
        reviewId: null,
        title: `Unverified ${i}`,
        steps: `Check ${i}`,
        blocking: false,
        status: 'waiting',
        note: null,
        fixChainId: null,
        createdAt: now + i,
        updatedAt: now + i,
      });
    }
    // Marking one as `later` still counts as unresolved waiting!
    const laterRes = await req(`${base}/gated/needs-you/ny_wait_1`, 'POST', { action: 'later' });
    expect(laterRes.status).toBe(200);
    expect(laterRes.body.item.status).toBe('later');
    expect(laterRes.body.plan.nextPhaseGate).toMatchObject({
      blocked: true,
      waitingCount: 3,
      threshold: 2,
    });

    const blockedByThreshold = await req(`${base}/gated/phases/P2/jobs`, 'POST', { backend: 'claude-code' });
    expect(blockedByThreshold.status).toBe(409);
    expect(blockedByThreshold.body.error).toContain('limit of 2');

    // Raise threshold back to default 5 -> 3 waiting items now allowed!
    await req(`${base}/gated/settings`, 'PUT', { needsYouThreshold: 5 });
    expect((await req(`${base}/gated`)).body.plan.nextPhaseGate.blocked).toBe(false);

    // Add 3 more waiting items (total 6 > default 5) -> blocked again
    for (let i = 4; i <= 6; i++) {
      daemon.db.upsertPlanNeedsYouItem({
        id: `ny_wait_${i}`,
        workspaceId,
        slug: 'gated',
        phaseId: 'P1',
        kind: 'unverified',
        checkId: `P1-U${i}`,
        reviewId: null,
        title: `Unverified ${i}`,
        steps: `Check ${i}`,
        blocking: false,
        status: 'waiting',
        note: null,
        fixChainId: null,
        createdAt: now + i,
        updatedAt: now + i,
      });
    }
    const blockedByDefault = await req(`${base}/gated/phases/P2/jobs`, 'POST', { backend: 'claude-code' });
    expect(blockedByDefault.status).toBe(409);
    expect(blockedByDefault.body.error).toContain('limit of 5');

    // Pass 2 items (4 remaining <= 5) -> P2 startJobList succeeds!
    await req(`${base}/gated/needs-you/ny_wait_5`, 'POST', { action: 'pass' });
    await req(`${base}/gated/needs-you/ny_wait_6`, 'POST', { action: 'pass' });
    cli.reply = '**Job 1: Build P2 (waits for: nothing)**\n```text\nDo P2.\n```';
    const startedP2 = await req(`${base}/gated/phases/P2/jobs`, 'POST', { backend: 'claude-code' });
    expect(startedP2.status).toBe(202);
    await vi.waitFor(() => expect(daemon.sessions.isRunning(startedP2.body.session.id)).toBe(false));

    // 6. Manual review start + awaiting_approval attention + approve-commands + cancel routes
    vi.spyOn(daemon.sessions, 'isBackendAvailable').mockImplementation(async (b) => b === 'claude-code');
    cli.reply = '```json\n{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"Verified in repo."}],"findings":[]}\n```';
    await writePlan(repo, BASE_PLAN, 'manual-rev');
    const startRev = await req(`${base}/manual-rev/phases/P1/review/start`, 'POST');
    expect(startRev.status).toBe(202);
    await vi.waitFor(async () => {
      const p = (await req(`${base}/manual-rev`)).body.plan;
      expect(p.phases[0].review?.status).toBe('awaiting_approval');
    });

    const attApproval = await req('/api/project-plans/attention');
    expect(attApproval.body.attention.some((a: { slug: string; unapprovedCommandCount: number }) => a.slug === 'manual-rev' && a.unapprovedCommandCount === 1)).toBe(true);

    // Approve commands route -> resumes and finishes clean using mocked Claude reviewer
    const approveRes = await req(`${base}/manual-rev/phases/P1/review/approve-commands`, 'POST', {
      commands: ['echo check-one'],
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.approved).toHaveLength(1);
    expect(approveRes.body.plan.phases[0].unapprovedCommands).toEqual([]);

    await vi.waitFor(
      async () => {
        const p = (await req(`${base}/manual-rev`)).body.plan;
        expect(p.phases[0].review?.status).toBe('clean');
      },
      { timeout: 10_000 }
    );

    // Invalid action returns 400
    const badAction = await req(`${base}/gated/needs-you/ny_wait_1`, 'POST', { action: 'nope' });
    expect(badAction.status).toBe(400);
  });
});
