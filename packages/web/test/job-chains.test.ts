import { describe, expect, it } from 'vitest';
import type { ChainJob, JobChain, Session } from '../src/types';
import {
  applyProposalToDraft,
  canResumeFrom,
  chainMovedOnSinceNote,
  chainProgress,
  chainJobOfSession,
  draftSummaryLabel,
  groupSidebarSessions,
  hasAskJobs,
  hasParallelOpportunity,
  jobDraftsFrom,
  autoAllEnforcementWarning,
  autonomyWarnings,
  defaultAutonomousApproval,
  jobInputsFrom,
  moveDraft,
  noteChainId,
  parseCollapsedChains,
  primaryAttachedChain,
  reorderSidebarSessionIds,
  sidebarItemKey,
  sortSessionsForSidebar,
  toggleCollapsedChain,
  orderWarnings,
  defaultFallbackAgents,
  isResolvingConflict,
  heldBackJob,
  jobStatusLabel,
  chainsToStartAfter,
  releasedChainsWarning,
  findWebBrowsingMcpNames,
  autoAllWebBrowsingMcpNames,
  waitingChainJobForSession,
} from '../src/utils/job-chains';

const session = (id: string, extra: Partial<Session> = {}): Session =>
  ({
    id,
    workspaceId: 'ws1',
    title: id,
    backend: 'claude-code',
    modelId: null,
    claudeModel: 'opus',
    antigravityModel: null,
    thinkingMode: 'high',
    approvalMode: 'auto-all',
    enabledMcpServers: ['blender'],
    ...extra,
  }) as Session;

const job = (id: string, status: ChainJob['status'], sessionId: string | null = null): ChainJob => ({
  id,
  title: id,
  prompt: 'p',
  status,
  sessionId,
  turnId: null,
  commitSha: null,
  reason: null,
  message: null,
  startedAt: null,
  finishedAt: null,
  attempts: 0,
  backend: 'claude-code',
  modelId: null,
  claudeModel: null,
  antigravityModel: null,
  thinkingMode: 'default',
  approvalMode: 'auto-all',
  enabledMcpServers: [],
});

const chain = (id: string, status: JobChain['status'], jobs: ChainJob[]): JobChain => ({
  id,
  workspaceId: 'ws1',
  sourceSessionId: 'src',
  title: id,
  status,
  pauseReason: status === 'paused' ? 'usage_limit' : null,
  pauseMessage: null,
  resumeAt: null,
  autoResume: false,
  allowAgentFallback: false,
  fallbackAgents: [],
  pauseRequested: false,
  defaults: jobs[0]!,
  jobs,
  createdAt: 0,
  updatedAt: 0,
});

const parsed = [
  { number: 1, title: 'One', after: [], afterNote: null, prompt: 'a' },
  { number: 2, title: 'Two', after: [1], afterNote: 'after Job 1', prompt: 'b' },
  { number: 3, title: 'Three', after: [2], afterNote: 'after Job 2', prompt: ' ' },
];

describe('autonomous approval defaults and warnings', () => {
  const trusted = { trusted: true, allowAutonomousAutoAll: false };
  const optedIn = { trusted: true, allowAutonomousAutoAll: true };

  it('defaults to auto-all only in a trusted folder that opted in', () => {
    expect(jobDraftsFrom(parsed, null, undefined, optedIn)[0]!.approvalMode).toBe('auto-all');
    expect(jobDraftsFrom(parsed, null, undefined, trusted)[0]!.approvalMode).toBe('auto-edit');
    expect(defaultAutonomousApproval({ trusted: false, allowAutonomousAutoAll: true })).toBe('auto-edit');
    expect(defaultAutonomousApproval(null)).toBe('auto-edit');
  });

  it('warns about auto-all on backends that cannot enforce deny rules', () => {
    const warn = (backend: Session['backend'], transport: string, approvalMode: Session['approvalMode'] = 'auto-all') =>
      autoAllEnforcementWarning({ backend, approvalMode }, transport);
    expect(warn('antigravity', 'auto')).toMatch(/Antigravity/);
    expect(warn('codex', 'exec')).toMatch(/codex exec/);
    expect(warn('codex', 'auto')).toBeNull();
    expect(warn('claude-code', 'exec')).toBeNull();
    expect(warn('antigravity', 'auto', 'auto-edit')).toBeNull();
  });

  it('collects each warning once, including the ones the daemon would refuse', () => {
    const job = { backend: 'antigravity' as const, approvalMode: 'auto-all' as const };
    expect(autonomyWarnings([job, job], optedIn)).toHaveLength(1);
    expect(autonomyWarnings([job], trusted)[0]).toMatch(/Auto-All is off/);
    expect(autonomyWarnings([job], { trusted: false, allowAutonomousAutoAll: false })[0]).toMatch(/untrusted/);
    expect(autonomyWarnings([{ backend: 'claude-code', approvalMode: 'auto-edit' }], trusted)).toEqual([]);
  });
});

describe('job drafts', () => {
  it('copies the source chat settings into every job and defaults approval mode to auto-edit', () => {
    const drafts = jobDraftsFrom(parsed, session('src', { approvalMode: 'ask' }));
    expect(drafts[1]).toMatchObject({
      selected: true,
      backend: 'claude-code',
      claudeModel: 'opus',
      thinkingMode: 'high',
      approvalMode: 'auto-edit',
      enabledMcpServers: ['blender'],
    });
    expect(drafts[0]!.enabledMcpServers).not.toBe(drafts[1]!.enabledMcpServers);
    expect(hasAskJobs(drafts)).toBe(false);
    expect(hasAskJobs(jobDraftsFrom(parsed, null))).toBe(false);
    expect(jobDraftsFrom(parsed, null)[0]!.approvalMode).toBe('auto-edit');
    expect(jobDraftsFrom(parsed, session('src', { approvalMode: 'auto-all' }))[0]!.approvalMode).toBe('auto-edit');
    drafts[0]!.approvalMode = 'ask';
    expect(hasAskJobs(drafts)).toBe(true);
  });

  it('sends only ticked jobs with a prompt, in order', () => {
    const drafts = jobDraftsFrom(parsed, session('src'));
    drafts[0]!.selected = false;
    const inputs = jobInputsFrom(moveDraft(drafts, 2, -1));
    expect(inputs.map((j) => j.title)).toEqual(['Two']);
    expect(inputs[0]).toMatchObject({ prompt: 'b', modelId: null, claudeModel: 'opus' });
  });

  it('moves drafts and ignores moves past the ends', () => {
    expect(moveDraft([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
    expect(moveDraft([1, 2, 3], 2, -1)).toEqual([1, 3, 2]);
    const list = [1, 2];
    expect(moveDraft(list, 0, -1)).toBe(list);
    expect(moveDraft(list, 1, 1)).toBe(list);
  });

  it('warns about jobs placed before what they wait for, or waiting for unticked jobs', () => {
    const drafts = jobDraftsFrom(parsed, session('src'));
    expect(orderWarnings(drafts)).toEqual([]);
    expect(orderWarnings(moveDraft(drafts, 0, 1))).toEqual(['Job 2 waits for Job 1, which now runs after it.']);
    drafts[0]!.selected = false;
    expect(orderWarnings(drafts)).toEqual(['Job 2 waits for Job 1, which is unticked.']);
  });

  it('applies proposed model and effort per job, mapping Claude proposals to Google models on Antigravity', () => {
    const agyModels = [
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
      { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
    ];
    const proposed = [
      { number: 1, title: 'Arch', after: [], afterNote: null, proposedModel: 'Opus', proposedEffort: 'high' as const, prompt: 'a' },
      { number: 2, title: 'Docs', after: [1], afterNote: 'after Job 1', proposedModel: 'Haiku', proposedEffort: 'low' as const, prompt: 'b' },
    ];
    const agySession = session('src', {
      backend: 'antigravity',
      claudeModel: null,
      antigravityModel: 'gemini-4-carbon-medium',
      thinkingMode: 'medium',
    });
    const drafts = jobDraftsFrom(proposed, agySession, { antigravityModels: agyModels });
    expect(drafts[0]).toMatchObject({
      backend: 'antigravity',
      antigravityModel: 'gemini-4-neon-high',
      thinkingMode: 'high',
    });
    expect(drafts[1]).toMatchObject({
      backend: 'antigravity',
      antigravityModel: 'gemini-4-hydrogen-low',
      thinkingMode: 'low',
    });
    expect(draftSummaryLabel(drafts[0]!, { antigravityModels: agyModels })).toBe(
      'Antigravity · Gemini Neon (High) · Auto-Edit'
    );

    // Switching a draft to Claude Code re-resolves the same proposal to Claude's model family
    const switched = applyProposalToDraft({ ...drafts[0]!, backend: 'claude-code' });
    expect(switched.claudeModel).toBe('opus');

    // Effort-only proposal on Antigravity switches the inherited model to the matching effort variant
    const effortOnly = [
      { number: 1, title: 'Quick doc', after: [], afterNote: null, proposedModel: null, proposedEffort: 'low' as const, prompt: 'c' },
    ];
    const neonHighSession = session('src2', {
      backend: 'antigravity',
      claudeModel: null,
      antigravityModel: 'gemini-4-neon-high',
      thinkingMode: 'default',
    });
    const effortDrafts = jobDraftsFrom(effortOnly, neonHighSession, {
      antigravityModels: [...agyModels, { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' }],
    });
    expect(effortDrafts[0]).toMatchObject({
      backend: 'antigravity',
      antigravityModel: 'gemini-4-neon-low',
      thinkingMode: 'low',
    });
  });
});

describe('chain progress', () => {
  it('shows current job / total while running and the state otherwise', () => {
    expect(chainProgress(chain('c', 'running', [job('a', 'done'), job('b', 'running'), job('c', 'pending')])).label).toBe('2/3');
    expect(chainProgress(chain('c', 'running', [job('a', 'done'), job('b', 'pending')])).label).toBe('2/2');
    expect(chainProgress(chain('c', 'waiting', [job('a', 'running'), job('b', 'pending')])).label).toBe('1/2 waiting');
    const paused = chainProgress(chain('c', 'paused', [job('a', 'done'), job('b', 'paused')]));
    expect(paused).toMatchObject({ label: 'paused', tone: 'paused' });
    expect(paused.title).toContain('usage limit');
    expect(chainProgress(chain('c', 'done', [job('a', 'done')])).label).toBe('done');
  });

  it('shows waiting tone (not running) when held back by another chat in the folder', () => {
    const waitingJob: ChainJob = { ...job('b', 'pending', 'sess_b'), continueInChat: true, reason: 'usage_limit' };
    const waitingChain: JobChain = {
      ...chain('c', 'running', [job('a', 'done', 'sess_a'), waitingJob, job('c', 'pending')]),
      waitingForChat: true,
    };
    const p = chainProgress(waitingChain);
    expect(p).toMatchObject({ label: '2/3 waiting', tone: 'waiting' });
    expect(p.title).toContain('waiting for another chat');
    expect(jobStatusLabel(waitingJob, true)).toBe('waiting for another chat');
    expect(jobStatusLabel(waitingJob, false)).toBe('pending');
    expect(heldBackJob(waitingChain)).toBe(waitingJob);

    // Match the resumed child chat waiting for the folder, not unrelated chats or actively running chains
    expect(waitingChainJobForSession([waitingChain], 'sess_b')).toMatchObject({
      chain: waitingChain,
      job: waitingJob,
      jobNumber: 2,
      total: 3,
    });
    expect(waitingChainJobForSession([waitingChain], 'sess_a')).toBeNull();
    expect(waitingChainJobForSession([{ ...waitingChain, waitingForChat: false }], 'sess_b')).toBeNull();

    // If a sibling job IS actively running, the chain pill stays running
    const runningSibling: JobChain = {
      ...chain('c', 'running', [job('a', 'running', 'sess_a'), waitingJob]),
      waitingForChat: true,
    };
    expect(chainProgress(runningSibling).tone).toBe('running');
    expect(waitingChainJobForSession([runningSibling], 'sess_b')).toBeNull();
  });

  it('names the held back job even before it has a chat', () => {
    const fresh = job('a', 'pending');
    const held: JobChain = { ...chain('c', 'running', [fresh]), waitingForChat: true };
    expect(chainProgress(held)).toMatchObject({ label: '1/1 waiting', tone: 'waiting' });
    expect(heldBackJob(held)).toBe(fresh);
    expect(jobStatusLabel(fresh, true)).toBe('waiting for another chat');

    expect(heldBackJob({ ...held, waitingForChat: false })).toBeNull();
    expect(heldBackJob({ ...held, status: 'paused' })).toBeNull();
    expect(heldBackJob({ ...held, jobs: [job('z', 'running'), fresh] })).toBeNull();

    // A job behind an unfinished dependency isn't the one waiting for the other chat
    const blocked: ChainJob = { ...job('b', 'pending'), dependsOn: ['p'] };
    expect(heldBackJob({ ...held, jobs: [job('p', 'paused'), blocked, fresh] })).toBe(fresh);
  });

  it('shows "resolving merge conflict" while a job\'s chat resolves a merge conflict', () => {
    const conflict = { files: ['a.ts'], branch: 'work' };
    const resolving = { ...job('b', 'running'), mergeConflict: conflict };
    const queued = { ...job('c', 'pending'), mergeConflict: conflict };
    const pausedJob = { ...job('d', 'paused'), reason: 'merge_conflict' as const, mergeConflict: conflict };
    expect(jobStatusLabel(resolving)).toBe('resolving merge conflict');
    expect(isResolvingConflict(queued)).toBe(true);
    expect(jobStatusLabel(pausedJob)).toBe('paused: merge conflict');
    expect(jobStatusLabel(job('e', 'running'))).toBe('running');
    const running = chainProgress(chain('c', 'running', [job('a', 'done'), resolving]));
    expect(running.label).toBe('2/2');
    expect(running.title).toContain('resolving a merge conflict');
    expect(chainProgress(chain('c', 'running', [job('a', 'running')])).title).not.toContain('merge conflict');
  });

  it('lets a paused chain resume from any unfinished job', () => {
    const c = chain('c', 'paused', [job('a', 'done'), job('b', 'paused'), job('c', 'pending')]);
    expect(c.jobs.map((j) => canResumeFrom(c, j))).toEqual([false, true, true]);
    const running = chain('c', 'running', [job('a', 'running')]);
    expect(canResumeFrom(running, running.jobs[0]!)).toBe(false);
  });
});

describe('summary notes', () => {
  it('reads the chain id from the note turn id', () => {
    expect(noteChainId({ role: 'system', turnId: 'note_chain_ab12cd34ef_m5x9k2' })).toBe('chain_ab12cd34ef');
    expect(noteChainId({ role: 'assistant', turnId: 'note_chain_x_1' })).toBeNull();
    expect(noteChainId({ role: 'system', turnId: 'turn_1' })).toBeNull();
  });
});

describe('chainJobOfSession', () => {
  it("names the chain and the chat's job number", () => {
    const c = chain('Fixes', 'running', [job('a', 'done', 'j1'), job('b', 'running', 'j2'), job('c', 'pending')]);
    expect(chainJobOfSession([c], 'j2')?.label).toBe('Fixes · job 2/3');
    expect(chainJobOfSession([c], 'other')).toBeNull();
  });
});

describe('groupSidebarSessions', () => {
  it('ties a chain directly to its source (main) chat even when child jobs appear earlier', () => {
    // Even if j2 is at the top of the list, the chain stays attached to `src`, not detached at the top
    const sessions = [session('j2'), session('s1'), session('src'), session('s2'), session('j1')];
    const c = chain('c1', 'running', [job('a', 'done', 'j1'), job('b', 'running', 'j2'), job('c', 'pending')]);
    const items = groupSidebarSessions(sessions, [c]);
    expect(
      items.map((i) =>
        i.kind === 'session'
          ? i.chains.length
            ? `${i.session.id}[${i.chains.map((ac) => `${ac.chain.id}:${ac.sessions.map((s) => s.id).join(',')}`).join('|')}]`
            : i.session.id
          : `chain:${i.chain.id}`
      )
    ).toEqual(['s1', 'src[c1:j1,j2]', 's2']);
  });

  it('attaches an active chain with no job chats yet to its source chat instead of jumping to the top', () => {
    const items = groupSidebarSessions(
      [session('s1'), session('src')],
      [chain('new', 'running', [job('a', 'pending')]), chain('old', 'done', [job('a', 'done', 'gone')])]
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'session', session: { id: 's1' }, chains: [] });
    expect(items[1]).toMatchObject({
      kind: 'session',
      session: { id: 'src' },
      chains: [{ chain: { id: 'new' }, sessions: [] }],
    });
  });

  it('falls back to a standalone chain group when the source chat is absent', () => {
    const sessions = [session('s1'), session('j2'), session('s2'), session('j1')];
    const c = chain('c1', 'running', [job('a', 'done', 'j1'), job('b', 'running', 'j2'), job('c', 'pending')]);
    const items = groupSidebarSessions(sessions, [c]);
    expect(items.map((i) => (i.kind === 'session' ? i.session.id : `chain:${i.sessions.map((s) => s.id).join(',')}`))).toEqual([
      's1',
      'chain:j1,j2',
      's2',
    ]);
  });

  it('puts a standalone active chain without chats on top and drops finished empty ones', () => {
    const items = groupSidebarSessions(
      [session('s1')],
      [chain('new', 'running', [job('a', 'pending')]), chain('old', 'done', [job('a', 'done', 'gone')])]
    );
    expect(items.map((i) => (i.kind === 'chain' ? i.chain.id : i.session.id))).toEqual(['new', 's1']);
  });

  it("does not show another group's chain", () => {
    const other = { ...chain('other', 'running', [job('a', 'pending')]), workspaceId: 'ws2' };
    const items = groupSidebarSessions([session('s1')], [other], 'ws1');
    expect(items.map((i) => (i.kind === 'chain' ? i.chain.id : i.session.id))).toEqual(['s1']);
  });

  it('picks the active attached chain as primary pill on the main chat, else the newest', () => {
    const doneChain = chain('c1', 'done', [job('a', 'done', 'j1')]);
    const activeChain = chain('c2', 'running', [job('b', 'running', 'j2')]);
    const doneChain2 = chain('c3', 'done', [job('c', 'done', 'j3')]);
    expect(
      primaryAttachedChain([
        { chain: activeChain, sessions: [] },
        { chain: doneChain, sessions: [] },
      ])?.id
    ).toBe('c2');
    expect(
      primaryAttachedChain([
        { chain: doneChain, sessions: [] },
        { chain: doneChain2, sessions: [] },
      ])?.id
    ).toBe('c3');
    expect(primaryAttachedChain([])).toBeNull();
  });
});

describe('fixed sidebar chat order and reordering', () => {
  it('sorts chats by sortOrder ascending, breaking ties by updatedAt descending', () => {
    const sorted = sortSessionsForSidebar([
      session('old-top', { sortOrder: 0, updatedAt: 100 }),
      session('recent-bottom', { sortOrder: 2, updatedAt: 9999 }),
      session('mid-b', { sortOrder: 1, updatedAt: 500 }),
      session('mid-a', { sortOrder: 1, updatedAt: 800 }),
    ]);
    expect(sorted.map((s) => s.id)).toEqual(['old-top', 'mid-a', 'mid-b', 'recent-bottom']);
  });

  it('reorders chats and keeps a main chat tied with its chain jobs as one unit', () => {
    const sessions = [session('s1'), session('src'), session('j1'), session('j2'), session('s2')];
    const c = chain('c1', 'running', [job('a', 'done', 'j1'), job('b', 'running', 'j2')]);
    const items = groupSidebarSessions(sessions, [c]);
    expect(items.map(sidebarItemKey)).toEqual(['s1', 'src', 's2']);

    // Move `src` (and its attached chain jobs j1, j2) above `s1`
    expect(reorderSidebarSessionIds(items, 'src', 's1', false)).toEqual(['src', 'j1', 'j2', 's1', 's2']);
    // Move `s2` above `src`
    expect(reorderSidebarSessionIds(items, 's2', 'src', false)).toEqual(['s1', 's2', 'src', 'j1', 'j2']);
    // Move `s1` after `src`
    expect(reorderSidebarSessionIds(items, 's1', 'src', true)).toEqual(['src', 'j1', 'j2', 's1', 's2']);
    // No-op / unknown
    expect(reorderSidebarSessionIds(items, 's1', 's1', false)).toBeNull();
    expect(reorderSidebarSessionIds(items, 'missing', 's1', false)).toBeNull();
  });
});

describe('collapsed chain groups', () => {
  it('toggles a chain between collapsed and expanded', () => {
    expect(toggleCollapsedChain([], 'c1')).toEqual(['c1']);
    expect(toggleCollapsedChain(['c1', 'c2'], 'c1')).toEqual(['c2']);
  });

  it('reads stored ids and ignores malformed data', () => {
    expect(parseCollapsedChains('["c1",2,"c2"]')).toEqual(['c1', 'c2']);
    expect(parseCollapsedChains('{"c1":true}')).toEqual([]);
    expect(parseCollapsedChains('not json')).toEqual([]);
    expect(parseCollapsedChains(null)).toEqual([]);
  });
});

describe('chainMovedOnSinceNote', () => {
  const at = (c: JobChain, updatedAt: number): JobChain => ({ ...c, updatedAt });
  it('is false for a chain still in the state the note recorded', () => {
    expect(chainMovedOnSinceNote(at(chain('c', 'paused', [job('a', 'paused')]), 1000), 1000)).toBe(false);
    expect(chainMovedOnSinceNote(at(chain('c', 'done', [job('a', 'done')]), 3000), 1000)).toBe(false);
  });
  it('is true once the chain runs again or changed later', () => {
    expect(chainMovedOnSinceNote(at(chain('c', 'running', [job('a', 'running')]), 1000), 1000)).toBe(true);
    expect(chainMovedOnSinceNote(at(chain('c', 'waiting', [job('a', 'running')]), 1000), 1000)).toBe(true);
    expect(chainMovedOnSinceNote(at(chain('c', 'paused', [job('a', 'paused')]), 60_000), 1000)).toBe(true);
  });
});

describe('defaultFallbackAgents', () => {
  it('picks two other cloud agents and the local model last', () => {
    expect(defaultFallbackAgents('claude-code').map((a) => a.backend)).toEqual(['antigravity', 'codex', 'lmstudio']);
    expect(defaultFallbackAgents('lmstudio').map((a) => a.backend)).toEqual(['claude-code', 'antigravity', 'lmstudio']);
  });
});

describe('parallel job chain helpers', () => {
  it('detects parallel opportunities only when dependency annotations allow concurrent jobs', () => {
    const diamond = jobDraftsFrom(
      [
        { number: 1, title: 'Core', after: [], afterNote: 'waits for: nothing', prompt: 'p1' },
        { number: 2, title: 'Desktop UI', after: [1], afterNote: 'after Job 1', prompt: 'p2' },
        { number: 3, title: 'Desktop polish', after: [2], afterNote: 'after Job 2', prompt: 'p3' },
        { number: 4, title: 'Media crate', after: [1], afterNote: 'after Job 1', prompt: 'p4' },
        { number: 5, title: 'Integration', after: [3, 4], afterNote: 'after Job 3 and 4', prompt: 'p5' },
      ],
      session('src')
    );
    expect(hasParallelOpportunity(diamond)).toBe(true);

    const inputs = jobInputsFrom(diamond);
    expect(inputs.map((i) => ({ id: i.id, dependsOn: i.dependsOn }))).toEqual([
      { id: 'draft_0', dependsOn: [] },
      { id: 'draft_1', dependsOn: ['draft_0'] },
      { id: 'draft_2', dependsOn: ['draft_1'] },
      { id: 'draft_3', dependsOn: ['draft_0'] },
      { id: 'draft_4', dependsOn: ['draft_2', 'draft_3'] },
    ]);

    const linear = jobDraftsFrom(
      [
        { number: 1, title: 'One', after: [], afterNote: 'start first', prompt: 'p1' },
        { number: 2, title: 'Two', after: [1], afterNote: 'after Job 1', prompt: 'p2' },
        { number: 3, title: 'Three', after: [2], afterNote: 'after Job 2', prompt: 'p3' },
      ],
      session('src')
    );
    expect(hasParallelOpportunity(linear)).toBe(false);

    const unannotated = jobDraftsFrom(
      [
        { number: 1, title: 'One', after: [], afterNote: null, prompt: 'p1' },
        { number: 2, title: 'Two', after: [], afterNote: null, prompt: 'p2' },
      ],
      session('src')
    );
    expect(hasParallelOpportunity(unannotated)).toBe(false);
  });

  it('checks cycles and unticked dependencies in parallel orderWarnings without flagging list order', () => {
    const outOfOrder = jobDraftsFrom(
      [
        { number: 2, title: 'Two', after: [1], afterNote: 'after Job 1', prompt: 'p2' },
        { number: 1, title: 'One', after: [], afterNote: 'waits for: nothing', prompt: 'p1' },
      ],
      session('src')
    );
    expect(orderWarnings(outOfOrder, false)).toEqual(['Job 2 waits for Job 1, which now runs after it.']);
    expect(orderWarnings(outOfOrder, true)).toEqual([]);

    const cyclic = jobDraftsFrom(
      [
        { number: 1, title: 'One', after: [2], afterNote: 'after Job 2', prompt: 'p1' },
        { number: 2, title: 'Two', after: [1], afterNote: 'after Job 1', prompt: 'p2' },
      ],
      session('src')
    );
    expect(orderWarnings(cyclic, true)).toContain('Job dependencies contain a cycle.');
  });

  it('formats parallel progress pill when multiple jobs run simultaneously', () => {
    const c = chain('c1', 'running', [
      job('a', 'done'),
      job('b', 'running'),
      job('c', 'running'),
      job('d', 'pending'),
    ]);
    expect(chainProgress(c)).toMatchObject({
      label: '2 parallel · 1/4',
      tone: 'running',
    });
  });
});

describe('queued chains', () => {
  const chain = (id: string, patch: Partial<JobChain> = {}) =>
    ({ id, title: id, workspaceId: 'w1', status: 'running', autoResume: false, resumeAt: null, createdAt: 0, jobs: [], ...patch }) as unknown as JobChain;
  const chains = [
    chain('a'),
    chain('b', { status: 'queued', startAfter: ['a'], createdAt: 1 }),
    chain('old', { status: 'paused', createdAt: 2 }),
    chain('limit', { status: 'paused', autoResume: true, resumeAt: 5, createdAt: 3 }),
    chain('over', { status: 'done' }),
    chain('elsewhere', { workspaceId: 'w2' }),
  ];

  it('offers the unfinished chains of the repo, ticking all but those paused for good', () => {
    expect(chainsToStartAfter(chains, [], 'w1').map((a) => [a.chain.id, a.ticked])).toEqual([
      ['a', true],
      ['b', true],
      ['old', false],
      ['limit', true],
    ]);
  });

  it('warns when cancelling a chain lets a queued one start', () => {
    expect(releasedChainsWarning(chains, chains[0]!)).toBe('This lets the queued chain "b" start.');
    expect(releasedChainsWarning(chains, chains[2]!)).toBeNull();
  });
});

describe('findWebBrowsingMcpNames', () => {
  const servers = [
    { id: 'pw', name: 'Playwright', command: 'npx', args: ['@playwright/mcp@latest'], enabled: true },
    { id: 'docs', name: 'Docs Helper', command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'], enabled: true },
    { id: 'pup', name: 'UI Runner', command: 'puppeteer-mcp', args: [], enabled: false },
    { id: 'browser', name: 'Browser Tools', url: 'http://127.0.0.1:9222/mcp', enabled: true },
    { id: 'blender', name: 'Blender', command: 'blender-mcp', args: [], enabled: true },
  ];

  it('detects enabled web-browsing MCPs by id, name, command, args, or URL', () => {
    expect(findWebBrowsingMcpNames(['pw', 'docs', 'pup', 'browser', 'blender'], servers)).toEqual([
      'Playwright',
      'Docs Helper',
      'Browser Tools',
    ]);
  });

  it('ignores unselected, disabled, and non-browsing servers and deduplicates labels', () => {
    expect(findWebBrowsingMcpNames(['blender', 'pup'], servers)).toEqual([]);
    expect(findWebBrowsingMcpNames([], servers)).toEqual([]);
    expect(findWebBrowsingMcpNames(['pw', 'pw'], servers)).toEqual(['Playwright']);
  });

  it('autoAllWebBrowsingMcpNames returns names only when a ticked job uses auto-all with a browsing MCP', () => {
    expect(
      autoAllWebBrowsingMcpNames(
        [
          { selected: true, approvalMode: 'ask', enabledMcpServers: ['pw'] },
          { selected: false, approvalMode: 'auto-all', enabledMcpServers: ['docs'] },
          { selected: true, approvalMode: 'auto-edit', enabledMcpServers: ['browser'] },
        ],
        servers
      )
    ).toEqual([]);

    expect(
      autoAllWebBrowsingMcpNames(
        [
          { selected: true, approvalMode: 'auto-all', enabledMcpServers: ['blender', 'pw'] },
          { selected: true, approvalMode: 'ask', enabledMcpServers: ['docs'] },
        ],
        servers
      )
    ).toEqual(['Playwright']);
  });
});
