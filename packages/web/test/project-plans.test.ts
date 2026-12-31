import { describe, expect, it } from 'vitest';
import type { ProjectPlanChangedEvent, ProjectPlanPhaseState, ProjectPlanSummary } from '../../core/src/plans/views';
import type { JobChain } from '../src/types';
import { getSelectedPlan, onOpenPlanRequest, onPlanSelected, requestOpenPlan, selectPlan } from '../src/utils/plan-nav';
import {
  applyPlanEvent,
  checkKindLabel,
  currentChain,
  gitNotice,
  isUncommitted,
  liveChains,
  phaseActions,
  phaseStart,
  planChainSignature,
  planProgress,
  statusDetail,
  refreshMessage,
} from '../src/utils/project-plans';

const summary = (slug: string, states: ProjectPlanPhaseState[] = []): ProjectPlanSummary => ({
  slug,
  path: `docs/plans/${slug}.md`,
  title: slug,
  revision: 'r1',
  errors: [],
  phases: states.map((state, i) => ({ id: `P${i + 1}`, title: `Phase ${i + 1}`, state })),
});

const chain = (id: string, status: JobChain['status'], slug = 'offline', workspaceId = 'w1'): JobChain =>
  ({ id, status, title: id, workspaceId, createdAt: 1, planLink: { slug, phaseId: 'P1', planTitle: 'Offline' } }) as JobChain;

const ref = (id: string, status: string) => ({ id, title: id, status, createdAt: 1 });

describe('phase actions', () => {
  it('offers Mark as done and Skip for an unfinished phase, Reopen for a finished one', () => {
    for (const state of ['open', 'drafting-jobs', 'jobs-ready', 'paused', 'to-check'] as const) {
      expect(phaseActions(state)).toEqual([{ action: 'done' }, { action: 'skip' }]);
    }
    expect(phaseActions('done')).toEqual([{ action: 'reopen' }]);
    expect(phaseActions('skipped')).toEqual([{ action: 'reopen' }]);
  });

  it('blocks them while a chain runs', () => {
    expect(phaseActions('running').every((a) => a.disabled)).toBe(true);
  });
});

describe('labels', () => {
  it('names check kinds', () => {
    expect(checkKindLabel({ kind: 'auto', blocking: false })).toBe('Auto');
    expect(checkKindLabel({ kind: 'review', blocking: false })).toBe('Review');
    expect(checkKindLabel({ kind: 'you', blocking: false })).toBe('You');
    expect(checkKindLabel({ kind: 'you', blocking: true })).toBe('You, blocking');
  });

  it('shows when a phase was finished', () => {
    expect(statusDetail({ state: 'open' })).toBe('');
    expect(statusDetail({ state: 'done', date: '2027-01-04', commit: '1a2b3c4' })).toBe('2027-01-04 · 1a2b3c4');
    expect(statusDetail({ state: 'skipped', date: '2027-01-05' })).toBe('2027-01-05');
  });

  it('sums up a plan by its finished and next phases', () => {
    expect(planProgress(summary('a'))).toBe('No phases');
    expect(planProgress(summary('a', ['open']))).toBe('0 of 1 phase finished · P1: Open');
    expect(planProgress(summary('a', ['done', 'open', 'running']))).toBe('1 of 3 phases finished · P3: Running');
    expect(planProgress(summary('a', ['done', 'skipped']))).toBe('2 of 2 phases finished');
  });
});

describe('chains of a phase', () => {
  it('takes status and title from the chains the app knows now', () => {
    const live = liveChains([ref('a', 'running'), ref('gone', 'done')], [{ ...chain('a', 'paused'), title: 'Renamed' }]);
    expect(live.map((c) => [c.title, c.status])).toEqual([
      ['Renamed', 'paused'],
      ['gone', 'done'],
    ]);
  });

  it('picks the chain still going, else the newest that was not cancelled', () => {
    expect(currentChain([])).toBeNull();
    expect(currentChain([ref('new', 'done'), ref('old', 'waiting')])?.id).toBe('old');
    expect(currentChain([ref('new', 'cancelled'), ref('old', 'done')])?.id).toBe('old');
    expect(currentChain([ref('only', 'cancelled')])).toBeNull();
  });

  it('changes signature only for chains of this plan', () => {
    const before = planChainSignature([chain('a', 'running')], 'w1', 'offline');
    expect(planChainSignature([chain('a', 'running'), chain('b', 'done', 'other'), chain('c', 'done', 'offline', 'w2')], 'w1', 'offline')).toBe(before);
    expect(planChainSignature([chain('a', 'done')], 'w1', 'offline')).not.toBe(before);
  });
});

describe('plan list updates', () => {
  const event = (slug: string, plan: ProjectPlanSummary | null): ProjectPlanChangedEvent => ({
    type: 'project_plan_changed',
    workspaceId: 'w1',
    slug,
    plan,
  });

  it('replaces, adds in order and removes', () => {
    const plans = [summary('b'), summary('d')];
    expect(applyPlanEvent(plans, event('a', summary('a'))).map((p) => p.slug)).toEqual(['a', 'b', 'd']);
    const changed = applyPlanEvent(plans, event('b', summary('b', ['done'])));
    expect(changed.map((p) => p.slug)).toEqual(['b', 'd']);
    expect(changed[0]!.phases).toHaveLength(1);
    expect(applyPlanEvent(plans, event('b', null)).map((p) => p.slug)).toEqual(['d']);
  });
});

describe('uncommitted plan file', () => {
  const path = 'docs/plans/offline.md';
  const dirty = (...paths: string[]) => isUncommitted(paths.map((p) => ({ path: p })), path);

  it('finds the file as git status lists it', () => {
    expect(dirty(path)).toBe(true);
    // Folder below the repository root
    expect(dirty(`app/${path}`)).toBe(true);
    // New folders are listed once
    expect(dirty('docs/')).toBe(true);
    expect(dirty('docs/plans/')).toBe(true);
    expect(dirty(`docs/old.md -> ${path}`)).toBe(true);
    expect(dirty(`"${path}"`)).toBe(true);
  });

  it('ignores other files', () => {
    expect(dirty()).toBe(false);
    expect(dirty('docs/plans/other.md', 'src/', 'olddocs/plans/offline.md')).toBe(false);
  });

  it('warns after a change that was not committed and pushed', () => {
    expect(gitNotice({ committed: true, pushed: true, message: 'ok' }).tone).toBe('success');
    expect(gitNotice({ committed: true, pushed: false, message: 'no' })).toEqual({ tone: 'warn', text: 'no' });
    expect(gitNotice({ committed: false, pushed: false, message: 'no' }).tone).toBe('warn');
  });
});

describe('opening a plan', () => {
  it('selects it and asks the app to show the tab; going back only selects', () => {
    let opened = 0;
    let selections = 0;
    const off = [onOpenPlanRequest(() => opened++), onPlanSelected(() => selections++)];
    requestOpenPlan({ workspaceId: 'w1', slug: 'offline', phaseId: 'P2' });
    expect(getSelectedPlan()).toEqual({ workspaceId: 'w1', slug: 'offline', phaseId: 'P2' });
    selectPlan(null);
    expect(getSelectedPlan()).toBeNull();
    expect([opened, selections]).toEqual([1, 2]);
    off.forEach((stop) => stop());
    requestOpenPlan({ workspaceId: 'w1', slug: 'offline' });
    expect([opened, selections]).toEqual([1, 2]);
    selectPlan(null);
  });
});

describe('phaseStart', () => {
  const plan = (...states: ProjectPlanPhaseState[]) => ({
    errors: [] as unknown[],
    phases: states.map((state, i) => ({ id: `P${i + 1}`, state, jobList: state === 'open' ? null : {} })),
  });

  it('offers Start phase, Review jobs or another chain by state, and nothing while busy or finished', () => {
    expect(phaseStart(plan('open'), 0)).toEqual({ start: { label: 'Start phase' } });
    expect(phaseStart(plan('jobs-ready'), 0)).toEqual({ start: { label: 'Write a new job list' }, review: {} });
    expect(phaseStart(plan('to-check'), 0)).toEqual({ start: { label: 'Start another chain' } });
    for (const state of ['drafting-jobs', 'running', 'paused', 'done', 'skipped'] as const) {
      expect(phaseStart(plan(state), 0)).toEqual({});
    }
  });

  it('says why a phase cannot start', () => {
    expect(phaseStart(plan('to-check', 'open'), 1).start?.disabled).toContain('P1 first');
    expect(phaseStart(plan('done', 'open'), 1).start?.disabled).toBeUndefined();
    const broken = { ...plan('jobs-ready'), errors: [{}] };
    expect(phaseStart(broken, 0).review?.disabled).toContain('errors');
    expect(phaseStart(broken, 0).start?.disabled).toContain('errors');
  });
});

describe('refreshMessage', () => {
  it('says whether anything changed, with the time', () => {
    const at = new Date(2026, 0, 1, 14, 32, 10);
    const time = at.toLocaleTimeString();
    expect(refreshMessage(false, at)).toBe(`Already up to date · ${time}`);
    expect(refreshMessage(true, at)).toBe(`Updated · ${time}`);
  });
});
