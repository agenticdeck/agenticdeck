import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GitService,
  type AgentEvent,
  type MessageAttachment,
  type StoredMessage,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { JobChain, TurnSettled } from '../src/runtime/job-chains.js';
import { readPlan } from '../src/runtime/project-plan-files.js';
import {
  NO_PLAN_CHANGES_SENTINEL,
  planUpdateProposalNote,
  planUpdateProposalPrompt,
} from '../src/runtime/project-plan-prompts.js';
import {
  ProjectPlanUpdateService,
  type ProjectPlanUpdateHost,
} from '../src/runtime/project-plan-updates.js';

const PLAN_WITH_P1_DONE = `# Plan: Sync engine

Reliable offline sync.

## Phases

### P1: Local store

- Status: done (2026-12-01, abc1234)
- Continue: when-clean

**Goal:** Persist records locally.

**Done when:**

- P1-C1 [auto]: \`pnpm test store\`

### P2: Conflict resolver

- Status: open
- Continue: when-clean

**Goal:** Merge concurrent edits cleanly.

**Done when:**

- P2-C1 [auto]: \`pnpm test merge\`
`;

const UPDATED_P2_PLAN = `# Plan: Sync engine

Reliable offline sync.

## Phases

### P1: Local store

- Status: done (2026-12-01, abc1234)
- Continue: when-clean

**Goal:** Persist records locally.

**Done when:**

- P1-C1 [auto]: \`pnpm test store\`

### P2: Conflict resolver

- Status: open
- Continue: when-clean

**Goal:** Merge concurrent edits cleanly using vector clocks discovered in P1.

**Done when:**

- P2-C1 [auto]: \`pnpm test merge\`
- P2-C2 [review]: Vector clock tie-breakers are deterministic.
`;

const ILLEGAL_P1_EDIT_PLAN = PLAN_WITH_P1_DONE.replace(
  '**Goal:** Persist records locally.',
  '**Goal:** Rewrite local store history.'
);

const ILLEGAL_INSERT_BEFORE_P1_PLAN = `# Plan: Sync engine

Reliable offline sync.

## Phases

### P0: Sneaky prelude

- Status: open

**Goal:** Inserted before finished phase.

### P1: Local store

- Status: done (2026-12-01, abc1234)
- Continue: when-clean

**Goal:** Persist records locally.

**Done when:**

- P1-C1 [auto]: \`pnpm test store\`

### P2: Conflict resolver

- Status: open
- Continue: when-clean

**Goal:** Merge concurrent edits cleanly.

**Done when:**

- P2-C1 [auto]: \`pnpm test merge\`
`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

interface FakeUpdateHost {
  host: ProjectPlanUpdateHost;
  chains: JobChain[];
  startCalls: Array<{
    sessionId: string;
    prompt: string;
    readOnly?: boolean;
    modelNote?: string;
    cwd?: string;
  }>;
  nextReply: string;
  nextError: string | null;
}

function createFakeHost(db: LocalCodeDatabase): FakeUpdateHost {
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const settleListeners = new Set<(s: TurnSettled) => void>();
  const chains: JobChain[] = [];
  const startCalls: FakeUpdateHost['startCalls'] = [];
  let seq = 0;

  const state: FakeUpdateHost = {
    chains,
    startCalls,
    nextReply: NO_PLAN_CHANGES_SENTINEL,
    nextError: null,
    host: {
      git: new GitService(),
      credentials: { getGitHubToken: async () => null },
      turnFiles: { inFolder: () => [] },
      chains: { list: () => chains },
      withGitLock: async (_key, fn) => fn(),
      isRunning: () => false,
      abortTurn: () => false,
      subscribe: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onTurnSettled: (listener) => {
        settleListeners.add(listener);
        return () => settleListeners.delete(listener);
      },
      startTurn: async (
        sessionId: string,
        prompt: string,
        _overrideModelId?: string,
        _attachments?: MessageAttachment[],
        options?: { modelNote?: string; readOnly?: boolean; cwd?: string }
      ) => {
        const turnId = `turn_${++seq}`;
        startCalls.push({
          sessionId,
          prompt,
          readOnly: options?.readOnly,
          modelNote: options?.modelNote,
          cwd: options?.cwd,
        });
        const userMessage: StoredMessage = {
          id: `u_${turnId}`,
          sessionId,
          turnId,
          role: 'user',
          content: prompt,
          createdAt: Date.now(),
        };
        db.insertMessage(userMessage);

        queueMicrotask(() => {
          if (state.nextError) {
            for (const l of eventListeners) {
              l({ type: 'turn_error', sessionId, turnId, error: state.nextError });
            }
          } else {
            const assistantMsg: StoredMessage = {
              id: `a_${turnId}`,
              sessionId,
              turnId,
              role: 'assistant',
              content: state.nextReply,
              createdAt: Date.now(),
            };
            db.insertMessage(assistantMsg);
            for (const l of eventListeners) {
              l({ type: 'turn_complete', sessionId, turnId, status: 'completed' });
            }
          }
          for (const l of settleListeners) {
            l({ sessionId, turnId, push: null });
          }
        });
        return { turnId, userMessage };
      },
    },
  };

  return state;
}

describe('ProjectPlanUpdateService (Phase 18c)', () => {
  let tmp: string;
  let repo: string;
  let db: LocalCodeDatabase;
  let workspaceId: string;
  let fake: FakeUpdateHost;
  let service: ProjectPlanUpdateService;
  let changedEvents: Array<{ workspaceId: string; slug: string }>;

  const planPathOnDisk = (slug = 'sync-engine') => path.join(repo, 'docs', 'plans', `${slug}.md`);

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-updates-')));
    repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    git(repo, 'init', '-b', 'work');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    await fs.writeFile(planPathOnDisk(), PLAN_WITH_P1_DONE, 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'Add initial plan');

    db = new LocalCodeDatabase(':memory:');
    workspaceId = db.createOrOpenWorkspace(repo).id;
    fake = createFakeHost(db);
    changedEvents = [];
    service = new ProjectPlanUpdateService(db, fake.host, {
      onChanged: (wsId, slug) => changedEvents.push({ workspaceId: wsId, slug }),
    });
  });

  afterEach(async () => {
    service.dispose();
    db.close();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  it('builds a read-only update proposal prompt with immutable phases and compact context', () => {
    const file = readPlan(repo, 'sync-engine')!;
    const prompt = planUpdateProposalPrompt(file.plan.title, 'P1');
    expect(prompt).toContain('P1');
    expect(prompt).toContain('Sync engine');

    const note = planUpdateProposalNote({
      slug: 'sync-engine',
      planFile: file,
      afterPhaseId: 'P1',
      startedPhaseIds: ['P1'],
      changedSummary: 'src/store.ts | 42 +++',
      openFindingsSummary: '- [medium] src/store.ts:10: Missing retry',
      unverifiedSummary: '- P1-C2: Manual check',
    });
    expect(note).toContain('read-only');
    expect(note).toContain(NO_PLAN_CHANGES_SENTINEL);
    expect(note).toContain('ONLY suggest edits to unstarted open phases (P2)');
    expect(note).toContain('finished or already-started phases (P1)');
    expect(note).toContain('src/store.ts | 42 +++');
    expect(note).toContain('Missing retry');
    expect(note).toContain('P1-C2: Manual check');
    expect(note).toContain('````markdown');
  });

  it('returns no proposal when the agent replies NO PLAN CHANGES and enforces read-only rules', async () => {
    fake.nextReply = 'NO PLAN CHANGES';
    const res = await service.proposeUpdates(workspaceId, 'sync-engine', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code', model: null, effort: 'default' },
    });

    expect(res).toEqual({ proposal: null, hasChanges: false });
    expect(fake.startCalls).toHaveLength(1);
    expect(fake.startCalls[0]!.readOnly).toBe(true);
    expect(service.turnRules(fake.startCalls[0]!.sessionId)?.readOnly).toBe(true);
    expect(db.listProjectPlanProposals({ workspaceId, slug: 'sync-engine' })).toHaveLength(0);
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);
  });

  it('persists valid edits to unstarted phases as pending without modifying the file until accepted', async () => {
    const before = readPlan(repo, 'sync-engine')!;
    fake.nextReply = `Tighten P2 scope with vector clocks learned in P1.\n\n\`\`\`\`markdown\n${UPDATED_P2_PLAN}\`\`\`\``;

    const proposed = await service.proposeUpdates(workspaceId, 'sync-engine', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code', model: null, effort: 'default' },
    });

    expect(proposed.hasChanges).toBe(true);
    expect(proposed.proposal).not.toBeNull();
    expect(proposed.proposal!.status).toBe('pending');
    expect(proposed.proposal!.baseRevision).toBe(before.revision);
    expect(proposed.proposal!.changedPhaseIds).toEqual(['P2']);
    expect(proposed.proposal!.diff).toContain('vector clocks discovered in P1');
    expect(proposed.proposal!.summary).toContain('Tighten P2 scope');

    // File on disk MUST remain completely untouched before acceptance.
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);

    // Stale revision is rejected with 409 stale.
    await expect(
      service.acceptProposal(workspaceId, 'sync-engine', proposed.proposal!.id, 'wrong-rev')
    ).rejects.toMatchObject({ status: 409, code: 'stale' });
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);

    // Accepting with the current revision writes and commits the diff when autoPush is on.
    db.updateWorkspaceGitSync(workspaceId, { autoPush: true, workBranch: 'work' });
    const accepted = await service.acceptProposal(
      workspaceId,
      'sync-engine',
      proposed.proposal!.id,
      before.revision
    );

    expect(accepted.proposal.status).toBe('accepted');
    expect(accepted.proposal.decidedAt).not.toBeNull();
    expect(accepted.git.committed).toBe(true);
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(UPDATED_P2_PLAN);
    expect(git(repo, 'log', '-1', '--pretty=%s')).toContain('Apply plan update after P1');

    // Re-accepting is refused.
    await expect(
      service.acceptProposal(workspaceId, 'sync-engine', proposed.proposal!.id, readPlan(repo, 'sync-engine')!.revision)
    ).rejects.toMatchObject({ status: 409 });
  });

  it('rejects a pending proposal without modifying the plan file', async () => {
    fake.nextReply = `Adjust P2.\n\n\`\`\`\`markdown\n${UPDATED_P2_PLAN}\`\`\`\``;
    const { proposal } = await service.proposeUpdates(workspaceId, 'sync-engine', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code', model: null, effort: 'default' },
    });
    expect(proposal?.status).toBe('pending');

    const rejected = service.rejectProposal(workspaceId, 'sync-engine', proposal!.id);
    expect(rejected.status).toBe('rejected');
    expect(rejected.decidedAt).not.toBeNull();
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);

    await expect(
      service.acceptProposal(workspaceId, 'sync-engine', proposal!.id, readPlan(repo, 'sync-engine')!.revision)
    ).rejects.toMatchObject({ status: 409 });
  });

  it('marks proposals that alter or insert before finished phases as invalid and refuses to accept them', async () => {
    fake.nextReply = `Oops edit P1.\n\n\`\`\`\`markdown\n${ILLEGAL_P1_EDIT_PLAN}\`\`\`\``;
    const editFinished = await service.proposeUpdates(workspaceId, 'sync-engine', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code', model: null, effort: 'default' },
    });

    expect(editFinished.hasChanges).toBe(false);
    expect(editFinished.proposal?.status).toBe('invalid');
    expect(editFinished.proposal?.error).toMatch(/P1.*modified/i);
    expect(editFinished.rejectionReason).toMatch(/P1.*modified/i);
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);

    // Dismiss works on invalid proposals too.
    const dismissed = service.rejectProposal(workspaceId, 'sync-engine', editFinished.proposal!.id);
    expect(dismissed.status).toBe('rejected');

    await expect(
      service.acceptProposal(
        workspaceId,
        'sync-engine',
        editFinished.proposal!.id,
        readPlan(repo, 'sync-engine')!.revision
      )
    ).rejects.toMatchObject({ status: 409 });

    // Inserting before finished P1 is also rejected.
    fake.nextReply = `Insert P0.\n\n\`\`\`\`markdown\n${ILLEGAL_INSERT_BEFORE_P1_PLAN}\`\`\`\``;
    const insertBefore = await service.proposeUpdates(workspaceId, 'sync-engine', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code', model: null, effort: 'default' },
    });
    expect(insertBefore.hasChanges).toBe(false);
    expect(insertBefore.proposal?.status).toBe('invalid');
    expect(insertBefore.proposal?.error).toMatch(/P1.*inserted before|moved/i);
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);
  });

  it('re-validates on accept and rejects a crafted or newly-immutable proposal without touching the file', async () => {
    const live = readPlan(repo, 'sync-engine')!;
    // Simulate a tampered pending proposal in DB attempting to alter finished P1.
    db.saveProjectPlanProposal({
      id: 'pprop_tampered',
      workspaceId,
      slug: 'sync-engine',
      afterPhaseId: 'P1',
      runId: null,
      sessionId: null,
      status: 'pending',
      summary: 'Tampered proposal',
      baseRevision: live.revision,
      proposedContent: ILLEGAL_P1_EDIT_PLAN,
      diff: 'fake diff',
      changedPhaseIds: ['P1'],
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      decidedAt: null,
    });

    await expect(
      service.acceptProposal(workspaceId, 'sync-engine', 'pprop_tampered', live.revision)
    ).rejects.toMatchObject({ status: 409 });

    const afterAttempt = db.getProjectPlanProposal('pprop_tampered')!;
    expect(afterAttempt.status).toBe('invalid');
    expect(afterAttempt.error).toMatch(/P1.*modified/i);
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);

    // Also test a valid proposal for P2 that becomes invalid when P2 starts running before accept.
    fake.nextReply = `Update P2.\n\n\`\`\`\`markdown\n${UPDATED_P2_PLAN}\`\`\`\``;
    const { proposal } = await service.proposeUpdates(workspaceId, 'sync-engine', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code', model: null, effort: 'default' },
    });
    expect(proposal?.status).toBe('pending');

    // Now P2 has an active job chain!
    fake.chains.push({
      id: 'chain_p2',
      workspaceId,
      title: 'Sync engine · P2',
      status: 'running',
      planLink: { slug: 'sync-engine', phaseId: 'P2', planTitle: 'Sync engine' },
      jobs: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pauseReason: null,
      pauseMessage: null,
      resumeAt: null,
      autoResume: true,
      allowParallel: false,
      maxParallel: 1,
      allowAgentFallback: false,
      fallbackAgents: [],
      verifyCommand: null,
      maxVerifyRetries: 0,
      allowSensitiveEdits: false,
    } as unknown as JobChain);

    await expect(
      service.acceptProposal(workspaceId, 'sync-engine', proposal!.id, live.revision)
    ).rejects.toMatchObject({ status: 409 });

    expect(db.getProjectPlanProposal(proposal!.id)?.status).toBe('invalid');
    expect(await fs.readFile(planPathOnDisk(), 'utf8')).toBe(PLAN_WITH_P1_DONE);
  });
});
