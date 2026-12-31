import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPlanCommand } from '@local-code/core';
import { pushTestHooks, startDaemon, type RunningDaemon } from '@local-code/daemon';

const cli = {
  reply: 'NO PLAN CHANGES',
  gate: null as Promise<void> | null,
};

vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: {
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    const content = cli.reply;
    await cli.gate;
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

const TWO_PHASE_PLAN = `# Plan: Hands-off demo

End-to-end hands-off plan.

## Phases

### P1: Core module

- Status: open
- Continue: when-clean

**Goal:** Build the core module.

**Done when:**

- P1-C1 [auto]: \`echo core-ok\`

### P2: CLI wiring

- Status: open
- Continue: wait

**Goal:** Wire the CLI entry point.

**Done when:**

- P2-C1 [auto]: \`echo cli-ok\`
`;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('Phase 18 daemon routes, views, attention & push alerts', () => {
  let tmp: string;
  let repo: string;
  let daemon: RunningDaemon;
  let workspaceId: string;
  let base: string;
  const previousHome = process.env.LOCAL_CODE_HOME;

  beforeEach(async () => {
    cli.reply = 'NO PLAN CHANGES';
    cli.gate = null;
    pushTestHooks.fetchFn = undefined;

    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-p18-routes-')));
    process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
    repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    git(repo, 'init', '-b', 'work');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test User');
    await fs.writeFile(path.join(repo, 'README.md'), 'init\n', 'utf8');
    await fs.writeFile(path.join(repo, 'docs', 'plans', 'demo.md'), TWO_PHASE_PLAN, 'utf8');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'Initial commit');

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    workspaceId = daemon.db.createOrOpenWorkspace(repo).id;
    daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: true });
    base = `/api/workspaces/${workspaceId}/project-plans`;
  });

  afterEach(async () => {
    pushTestHooks.fetchFn = undefined;
    await daemon.close();
    if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
    else process.env.LOCAL_CODE_HOME = previousHome;
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const request = async (url: string, method = 'GET', body?: object) => {
    const res = await fetch(`${daemon.url}${url}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.localAuthToken}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  /** A finished phase chain that recorded one commit, as the job runner stores it. */
  const seedChain = (phaseId: string, sha: string) => {
    const id = `chain_${phaseId.toLowerCase()}`;
    (daemon.sessions.chains as any).chains.set(id, {
      id,
      workspaceId,
      sourceSessionId: null,
      title: phaseId,
      planLink: { slug: 'demo', phaseId, planTitle: 'Demo' },
      status: 'done',
      defaults: { enabledMcpServers: [] },
      jobs: [
        { id: 'j1', title: phaseId, status: 'done', sessionId: null, turnId: null, commitSha: sha, commits: [sha], dependsOn: [], enabledMcpServers: [] },
      ],
      createdAt: 1000,
      updatedAt: 2000,
    });
  };

  it('validates and persists Phase 18 plan settings (maxJobs, maxRunningMinutes, proposePlanUpdates)', async () => {
    const badJobs = await request(`${base}/demo/settings`, 'PUT', { maxJobs: 0 });
    expect(badJobs.status).toBe(400);

    const badMinutes = await request(`${base}/demo/settings`, 'PUT', { maxRunningMinutes: -10 });
    expect(badMinutes.status).toBe(400);

    const badPropose = await request(`${base}/demo/settings`, 'PUT', { proposePlanUpdates: 'yes' });
    expect(badPropose.status).toBe(400);

    const updated = await request(`${base}/demo/settings`, 'PUT', {
      maxJobs: 15,
      maxRunningMinutes: 90,
      proposePlanUpdates: false,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.settings).toMatchObject({
      maxJobs: 15,
      maxRunningMinutes: 90,
      proposePlanUpdates: false,
    });
    expect(updated.body.plan.settings).toMatchObject({
      maxJobs: 15,
      maxRunningMinutes: 90,
      proposePlanUpdates: false,
    });
  });

  it('starts and stops hands-off runs via HTTP routes and dispatches plan_needs_you push alerts', async () => {
    const pushRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    pushTestHooks.fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      pushRequests.push({
        url: String(input),
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    // Verify PUT /api/remote/push/config preserves onPlanAlert when omitted in a subsequent save.
    const cfg1 = await request('/api/remote/push/config', 'PUT', {
      enabled: true,
      ntfyUrl: 'https://ntfy.sh/agenticdeck-test-p18',
      onPlanAlert: false,
    });
    expect(cfg1.status).toBe(200);
    expect(cfg1.body.config.onPlanAlert).toBe(false);

    const cfg2 = await request('/api/remote/push/config', 'PUT', {
      onApproval: false,
    });
    expect(cfg2.status).toBe(200);
    expect(cfg2.body.config.onPlanAlert).toBe(false);

    const cfg3 = await request('/api/remote/push/config', 'PUT', {
      onPlanAlert: true,
    });
    expect(cfg3.status).toBe(200);
    expect(cfg3.body.config.onPlanAlert).toBe(true);

    // Starting hands-off when P1 has an unapproved `auto` command stops immediately with
    // `unapproved_commands`, surfaces in /api/project-plans/attention, and dispatches a push alert.
    const started = await request(`${base}/demo/hands-off/start`, 'POST', {
      agent: { backend: 'claude-code' },
    });
    expect(started.status).toBe(202);
    expect(started.body.run.slug).toBe('demo');

    await vi.waitFor(async () => {
      const detail = await request(`${base}/demo`);
      expect(detail.body.plan.run?.status).toBe('stopped');
      expect(detail.body.plan.run?.stopReason).toBe('unapproved_commands');
    }, { timeout: 5_000 });

    await vi.waitFor(() => {
      expect(pushRequests.length).toBeGreaterThanOrEqual(1);
    }, { timeout: 5_000 });
    expect(pushRequests[0]!.url).toBe('https://ntfy.sh/agenticdeck-test-p18');
    expect(pushRequests[0]!.body).toContain('P1-C1');

    const attention = await request('/api/project-plans/attention');
    expect(attention.status).toBe(200);
    const entry = attention.body.attention.find((a: { slug: string }) => a.slug === 'demo');
    expect(entry).toBeTruthy();
    expect(entry.handsOffStoppedReason).toBe('unapproved_commands');

    // Approve P1's command, hold the job-list turn, start hands-off, and stop it manually.
    await request(`${base}/demo/phases/P1/review/approve-commands`, 'POST', {
      commands: ['echo core-ok'],
    });
    let release!: () => void;
    cli.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started2 = await request(`${base}/demo/hands-off/start`, 'POST', {
      backend: 'claude-code',
    });
    expect(started2.status).toBe(202);
    expect(started2.body.run.status).toBe('running');

    const stopped = await request(`${base}/demo/hands-off/stop`, 'POST', { reason: 'Pause for now' });
    expect(stopped.status).toBe(200);
    expect(stopped.body.run.status).toBe('stopped');
    expect(stopped.body.run.stopReason).toBe('user');
    expect(stopped.body.run.stopMessage).toBe('Pause for now');
    release();

    // Verify `plan_finished` push alert dispatches through start-server.ts -> PushNotificationService.
    const beforeFinishCount = pushRequests.length;
    const revNow = (await request(`${base}/demo`)).body.plan.revision as string;
    const p1Done = await request(`${base}/demo/phases/P1/status`, 'POST', { action: 'done', revision: revNow });
    await request(`${base}/demo/phases/P2/status`, 'POST', { action: 'done', revision: p1Done.body.plan.revision });

    // Simulate a running hands-off run whose remaining phases are now done, then trigger recovery.
    daemon.db.saveProjectPlanRun({
      id: 'prun_finish_test',
      workspaceId,
      slug: 'demo',
      status: 'running',
      stage: 'drafting_jobs',
      currentPhaseId: 'P2',
      currentSessionId: null,
      currentChainId: null,
      currentReviewId: null,
      agent: { backend: 'claude-code' },
      jobsUsed: 1,
      runningMs: 1000,
      maxJobs: 40,
      maxRunningMinutes: 240,
      stopReason: null,
      stopMessage: null,
      activeSince: Date.now(),
      startedAt: Date.now() - 1000,
      updatedAt: Date.now(),
      finishedAt: null,
    });
    daemon.sessions.projectPlans.autoRunner.onPlanActivity(workspaceId, 'demo');

    await vi.waitFor(() => {
      expect(pushRequests.length).toBeGreaterThan(beforeFinishCount);
    }, { timeout: 5_000 });
    const finishedAlert = pushRequests.at(-1)!;
    expect(finishedAlert.headers.title ?? '').toContain('Plan finished');
  });

  it('proposes, rejects, accepts, and rejects invalid between-phases plan updates via HTTP routes', async () => {
    // Mark P1 done first.
    const initial = await request(`${base}/demo`);
    const rev0 = initial.body.plan.revision as string;
    const marked = await request(`${base}/demo/phases/P1/status`, 'POST', {
      action: 'done',
      revision: rev0,
    });
    expect(marked.status).toBe(200);
    const doneContent = marked.body.plan.content as string;
    const doneRev = marked.body.plan.revision as string;

    // 1. Valid edit to unstarted P2.
    const updatedContent = doneContent.replace(
      '**Goal:** Wire the CLI entry point.',
      '**Goal:** Wire the CLI entry point with flag parsing.'
    );
    cli.reply = `Add flag parsing to P2.\n\n\`\`\`\`markdown\n${updatedContent}\`\`\`\``;

    const proposed = await request(`${base}/demo/proposals`, 'POST', {
      afterPhaseId: 'P1',
      backend: 'claude-code',
    });
    expect(proposed.status).toBe(200);
    expect(proposed.body.hasChanges).toBe(true);
    expect(proposed.body.proposal.status).toBe('pending');
    expect(proposed.body.proposal.changedPhaseIds).toEqual(['P2']);
    expect(proposed.body.plan.proposals).toHaveLength(1);
    // File on disk untouched until accepted.
    expect(await fs.readFile(path.join(repo, 'docs', 'plans', 'demo.md'), 'utf8')).toBe(doneContent);

    // Pending proposal surfaces in Activity attention.
    const att = await request('/api/project-plans/attention');
    expect(att.body.attention.find((a: { slug: string }) => a.slug === 'demo')?.pendingProposalCount).toBe(1);

    // Reject first proposal.
    const rejected = await request(
      `${base}/demo/proposals/${proposed.body.proposal.id}/reject`,
      'POST'
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body.proposal.status).toBe('rejected');
    expect(await fs.readFile(path.join(repo, 'docs', 'plans', 'demo.md'), 'utf8')).toBe(doneContent);

    // 2. Propose again and accept with current revision.
    const proposed2 = await request(`${base}/demo/proposals`, 'POST', {
      afterPhaseId: 'P1',
      agent: { backend: 'claude-code' },
    });
    expect(proposed2.status).toBe(200);
    const accepted = await request(
      `${base}/demo/proposals/${proposed2.body.proposal.id}/accept`,
      'POST',
      { revision: doneRev }
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.proposal.status).toBe('accepted');
    expect(accepted.body.plan.content).toContain('flag parsing');
    expect(await fs.readFile(path.join(repo, 'docs', 'plans', 'demo.md'), 'utf8')).toContain('flag parsing');

    // 3. Agent tries to modify finished P1 -> invalid proposal, cannot be accepted.
    const latestContent = accepted.body.plan.content as string;
    const latestRev = accepted.body.plan.revision as string;
    const illegalContent = latestContent.replace(
      '**Goal:** Build the core module.',
      '**Goal:** Tamper with finished P1.'
    );
    cli.reply = `Tamper P1.\n\n\`\`\`\`markdown\n${illegalContent}\`\`\`\``;
    const invalidRes = await request(`${base}/demo/proposals`, 'POST', {
      afterPhaseId: 'P1',
      backend: 'claude-code',
    });
    expect(invalidRes.status).toBe(200);
    expect(invalidRes.body.hasChanges).toBe(false);
    expect(invalidRes.body.proposal.status).toBe('invalid');

    const badAccept = await request(
      `${base}/demo/proposals/${invalidRes.body.proposal.id}/accept`,
      'POST',
      { revision: latestRev }
    );
    expect(badAccept.status).toBe(409);
    expect(await fs.readFile(path.join(repo, 'docs', 'plans', 'demo.md'), 'utf8')).toBe(latestContent);
  });

  it('serves phase reports and safely undoes only the latest finished phase via new revert commits', async () => {
    const baseShaP1 = git(repo, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'core.ts'), 'export const core = 1;\n', 'utf8');
    git(repo, 'add', 'core.ts');
    git(repo, 'commit', '-m', 'Implement P1 core');
    const p1Sha = git(repo, 'rev-parse', 'HEAD');
    seedChain('P1', p1Sha);

    // Record P1 review & mark P1 done.
    daemon.db.saveProjectPlanReview({
      id: 'rev_p1',
      workspaceId,
      slug: 'demo',
      phaseId: 'P1',
      triggerChainId: 'chain_p1',
      baseSha: baseShaP1,
      round: 1,
      maxRounds: 3,
      status: 'clean',
      stopReason: null,
      stopMessage: null,
      clean: true,
      rounds: [
        {
          round: 1,
          autoResults: [
            {
              checkId: 'P1-C1',
              command: 'echo core-ok',
              commandHash: hashPlanCommand('echo core-ok'),
              ok: true,
              exitCode: 0,
              output: 'core-ok',
              timedOut: false,
              deniedByRule: false,
              durationMs: 25,
              finishedAt: Date.now(),
            },
          ],
          tester: null,
          reviewer: null,
          reviewSessionId: null,
          checks: [],
          findings: [],
          parseError: null,
          invalidFindings: 0,
          clean: true,
          diffHash: 'h1',
          fixChainId: null,
          startedAt: Date.now() - 100,
          finishedAt: Date.now(),
        },
      ],
      fixChainIds: [],
      seenFindingKeys: [],
      seenBlockers: [],
      lastDiffHash: 'h1',
      createdAt: Date.now() - 100,
      updatedAt: Date.now(),
    });

    const rev0 = (await request(`${base}/demo`)).body.plan.revision as string;
    await request(`${base}/demo/phases/P1/status`, 'POST', { action: 'done', revision: rev0 });
    git(repo, 'add', 'docs/plans/demo.md');
    git(repo, 'commit', '-m', 'Mark P1 done');

    // Implement P2 and mark P2 done.
    const baseShaP2 = git(repo, 'rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'cli.ts'), 'export const cli = 2;\n', 'utf8');
    git(repo, 'add', 'cli.ts');
    git(repo, 'commit', '-m', 'Implement P2 cli');
    const p2Sha = git(repo, 'rev-parse', 'HEAD');
    seedChain('P2', p2Sha);

    daemon.db.saveProjectPlanReview({
      id: 'rev_p2',
      workspaceId,
      slug: 'demo',
      phaseId: 'P2',
      triggerChainId: 'chain_p2',
      baseSha: baseShaP2,
      round: 1,
      maxRounds: 3,
      status: 'clean',
      stopReason: null,
      stopMessage: null,
      clean: true,
      rounds: [
        {
          round: 1,
          autoResults: [
            {
              checkId: 'P2-C1',
              command: 'echo cli-ok',
              commandHash: hashPlanCommand('echo cli-ok'),
              ok: true,
              exitCode: 0,
              output: 'cli-ok',
              timedOut: false,
              deniedByRule: false,
              durationMs: 30,
              finishedAt: Date.now(),
            },
          ],
          tester: null,
          reviewer: null,
          reviewSessionId: null,
          checks: [],
          findings: [],
          parseError: null,
          invalidFindings: 0,
          clean: true,
          diffHash: 'h2',
          fixChainId: null,
          startedAt: Date.now() - 100,
          finishedAt: Date.now(),
        },
      ],
      fixChainIds: [],
      seenFindingKeys: [],
      seenBlockers: [],
      lastDiffHash: 'h2',
      createdAt: Date.now() - 100,
      updatedAt: Date.now(),
    });

    const rev1 = (await request(`${base}/demo`)).body.plan.revision as string;
    await request(`${base}/demo/phases/P2/status`, 'POST', { action: 'done', revision: rev1 });
    git(repo, 'add', 'docs/plans/demo.md');
    git(repo, 'commit', '-m', 'Mark P2 done');

    // Detail view marks ONLY P2 as latestDonePhaseId / canUndo.
    const detail = await request(`${base}/demo`);
    expect(detail.status).toBe(200);
    expect(detail.body.plan.latestDonePhaseId).toBe('P2');
    const p1View = detail.body.plan.phases.find((p: { id: string }) => p.id === 'P1');
    const p2View = detail.body.plan.phases.find((p: { id: string }) => p.id === 'P2');
    expect(p1View.canUndo).toBe(false);
    expect(p2View.canUndo).toBe(true);

    // Phase report for P2 returns git commits, files, and check evidence.
    const reportRes = await request(`${base}/demo/phases/P2/report`);
    expect(reportRes.status).toBe(200);
    expect(reportRes.body.report.phaseId).toBe('P2');
    expect(reportRes.body.report.commits.map((c: { sha: string }) => c.sha)).toContain(p2Sha);
    expect(reportRes.body.report.files.map((f: { path: string }) => f.path)).toContain('cli.ts');
    expect(reportRes.body.report.checks[0]).toMatchObject({ id: 'P2-C1', status: 'pass' });

    // Undoing P1 is refused because P2 is the latest finished phase.
    const rev2 = detail.body.plan.revision as string;
    const badUndo = await request(`${base}/demo/phases/P1/undo`, 'POST', { revision: rev2 });
    expect(badUndo.status).toBe(409);

    // Undoing P2 succeeds via new revert commit (history preserved, cli.ts removed, P2 reopened).
    const commitCountBefore = Number(git(repo, 'rev-list', '--count', 'HEAD'));
    const undoRes = await request(`${base}/demo/phases/P2/undo`, 'POST', { revision: rev2 });
    expect(undoRes.status).toBe(200);
    expect(undoRes.body.result.ok).toBe(true);
    expect(undoRes.body.result.revertedCommits).toContain(p2Sha);
    expect(undoRes.body.result.revertCommitShas.length).toBeGreaterThanOrEqual(1);
    expect(Number(git(repo, 'rev-list', '--count', 'HEAD'))).toBeGreaterThan(commitCountBefore);
    // P1 commit is still an ancestor of HEAD (history was never rewritten).
    expect(() => git(repo, 'merge-base', '--is-ancestor', p1Sha, 'HEAD')).not.toThrow();
    await expect(fs.stat(path.join(repo, 'cli.ts'))).rejects.toThrow();

    // P2 is now open and P1 becomes latestDonePhaseId with canUndo: true.
    expect(undoRes.body.plan.latestDonePhaseId).toBe('P1');
    const p1After = undoRes.body.plan.phases.find((p: { id: string }) => p.id === 'P1');
    const p2After = undoRes.body.plan.phases.find((p: { id: string }) => p.id === 'P2');
    expect(p1After.canUndo).toBe(true);
    expect(p2After.status.state).toBe('open');
    expect(p2After.canUndo).toBe(false);
  });
});
