import { describe, expect, it } from 'vitest';
import {
  buildPhaseReviewPrompt,
  DEFAULT_NEEDS_YOU_THRESHOLD,
  DEFAULT_PLAN_MAX_JOBS,
  DEFAULT_PLAN_MAX_RUNNING_MINUTES,
  DEFAULT_PROJECT_PLAN_SETTINGS,
  evaluateNextPhaseGate,
  hashPlanCommand,
  isActivePhaseReviewStatus,
  isPhaseReviewClean,
  isRepeatedPhaseFailure,
  MAX_PHASE_REVIEW_ROUNDS,
  normalizeProjectPlanSettings,
  OVERBUILDING_PREFIX,
  parsePhaseReviewReply,
  pickReviewerAgent,
  type AutoCheckResult,
  type NeedsYouItem,
  type ProjectPlanCheck,
  type ProjectPlanPhase,
  type ReviewFinding,
  type TesterEvidence,
} from '../src/index.js';

const CHECKS: ProjectPlanCheck[] = [
  {
    id: 'P1-C1',
    kind: 'auto',
    blocking: false,
    text: '`pnpm test`',
    command: 'pnpm test',
    line: 10,
  },
  {
    id: 'P1-C2',
    kind: 'review',
    blocking: false,
    text: 'Every read path uses the cache.',
    line: 11,
  },
  {
    id: 'P1-C3',
    kind: 'review',
    blocking: false,
    text: 'No silent error swallowing.',
    line: 12,
  },
  {
    id: 'P1-C4',
    kind: 'you',
    blocking: true,
    text: 'Disconnect Wi-Fi and verify cached notes load.',
    line: 13,
  },
];

const PHASE: Pick<ProjectPlanPhase, 'id' | 'title' | 'goal' | 'scope' | 'checks' | 'text'> = {
  id: 'P1',
  title: 'Local cache',
  goal: 'Reads work offline.',
  scope: 'Cache layer only. Out of scope: writes.',
  checks: CHECKS,
  text: '### P1: Local cache\n...',
};

describe('phase review constants & helpers', () => {
  it('exposes expected defaults and active status checks', () => {
    expect(MAX_PHASE_REVIEW_ROUNDS).toBe(3);
    expect(DEFAULT_NEEDS_YOU_THRESHOLD).toBe(5);
    expect(DEFAULT_PLAN_MAX_JOBS).toBe(40);
    expect(DEFAULT_PLAN_MAX_RUNNING_MINUTES).toBe(240);
    expect(DEFAULT_PROJECT_PLAN_SETTINGS).toEqual({
      testerEnabled: false,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });

    expect(isActivePhaseReviewStatus('awaiting_approval')).toBe(true);
    expect(isActivePhaseReviewStatus('auto_checks')).toBe(true);
    expect(isActivePhaseReviewStatus('tester')).toBe(true);
    expect(isActivePhaseReviewStatus('reviewing')).toBe(true);
    expect(isActivePhaseReviewStatus('fixing')).toBe(true);
    expect(isActivePhaseReviewStatus('clean')).toBe(false);
    expect(isActivePhaseReviewStatus('stopped')).toBe(false);
  });

  it('hashes exact command strings and normalizes settings safely', () => {
    expect(hashPlanCommand('pnpm test')).toBe(hashPlanCommand('pnpm test'));
    expect(hashPlanCommand('pnpm test')).not.toBe(hashPlanCommand('pnpm test '));
    expect(hashPlanCommand('pnpm test')).toMatch(/^[0-9a-f]{64}$/);

    expect(normalizeProjectPlanSettings(null)).toEqual({
      testerEnabled: false,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
    expect(
      normalizeProjectPlanSettings({
        testerEnabled: true,
        needsYouThreshold: 2.9,
        maxJobs: 15.8,
        maxRunningMinutes: 90.2,
        proposePlanUpdates: false,
      }),
    ).toEqual({
      testerEnabled: true,
      needsYouThreshold: 2,
      maxJobs: 15,
      maxRunningMinutes: 90,
      proposePlanUpdates: false,
    });
    expect(
      normalizeProjectPlanSettings({
        needsYouThreshold: -1,
        maxJobs: 0,
        maxRunningMinutes: -10,
      }),
    ).toEqual({
      testerEnabled: false,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
    expect(normalizeProjectPlanSettings({ needsYouThreshold: 0 })).toEqual({
      testerEnabled: false,
      needsYouThreshold: 0,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
  });
});

describe('pickReviewerAgent', () => {
  it('picks a different cloud CLI before lmstudio regardless of input order', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code'],
      availableBackends: ['lmstudio', 'codex', 'claude-code'],
    });
    expect(picked).toEqual({
      backend: 'codex',
      model: null,
      effort: null,
      sameAgentFallback: false,
      fallbackReason: null,
    });
  });

  it('picks antigravity over codex and lmstudio when claude-code authored the work', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code'],
      availableBackends: ['lmstudio', 'codex', 'antigravity', 'claude-code'],
    });
    expect(picked?.backend).toBe('antigravity');
    expect(picked?.sameAgentFallback).toBe(false);
  });

  it('honors a preferred agent when it is available and not an author', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code'],
      availableBackends: ['claude-code', 'antigravity', 'codex'],
      preferred: { backend: 'codex', model: 'gpt-5-codex', effort: 'high' },
    });
    expect(picked).toEqual({
      backend: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      sameAgentFallback: false,
      fallbackReason: null,
    });
  });

  it('still picks a different agent when preferred matches the author', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code'],
      availableBackends: ['claude-code', 'codex'],
      preferred: 'claude-code',
    });
    expect(picked?.backend).toBe('codex');
    expect(picked?.sameAgentFallback).toBe(false);
  });

  it('uses lmstudio as a cross-agent reviewer when no other cloud CLI is available', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code'],
      availableBackends: ['claude-code', 'lmstudio'],
    });
    expect(picked?.backend).toBe('lmstudio');
    expect(picked?.sameAgentFallback).toBe(false);
    expect(picked?.fallbackReason).toBeNull();
  });

  it('falls back to a fresh chat on the author backend with an explicit reason when no other agent exists', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code'],
      availableBackends: ['claude-code'],
    });
    expect(picked).toMatchObject({
      backend: 'claude-code',
      sameAgentFallback: true,
    });
    expect(picked?.fallbackReason).toMatch(/No other agent is available/i);
  });

  it('falls back clearly when multiple authors cover all available agents', () => {
    const picked = pickReviewerAgent({
      authorBackends: ['claude-code', 'codex'],
      availableBackends: ['codex', 'claude-code'],
      preferred: { backend: 'codex', model: 'o3', effort: 'medium' },
    });
    expect(picked).toMatchObject({
      backend: 'codex',
      model: 'o3',
      effort: 'medium',
      sameAgentFallback: true,
    });
    expect(picked?.fallbackReason).toMatch(/authored part of the work/i);
  });

  it('returns null when no backend is available', () => {
    expect(
      pickReviewerAgent({
        authorBackends: ['claude-code'],
        availableBackends: [],
      }),
    ).toBeNull();
  });
});

describe('buildPhaseReviewPrompt', () => {
  it('includes read-only instructions, phase checks, bounded auto/tester output, rules, impact, and diff', () => {
    const autoResults: AutoCheckResult[] = [
      {
        checkId: 'P1-C1',
        command: 'pnpm test',
        commandHash: hashPlanCommand('pnpm test'),
        ok: true,
        exitCode: 0,
        output: 'A'.repeat(200),
        timedOut: false,
        deniedByRule: false,
        durationMs: 420,
        finishedAt: 1000,
      },
    ];
    const tester: TesterEvidence = {
      ok: true,
      summary: 'Loaded app in throwaway worktree; cache served offline.',
      output: 'B'.repeat(200),
      timedOut: false,
      durationMs: 1200,
      error: null,
    };

    const prompt = buildPhaseReviewPrompt({
      planTitle: 'Offline mode',
      phase: PHASE,
      diff: 'diff --git a/src/cache.ts b/src/cache.ts\n+export const cached = true;\n',
      autoResults,
      tester,
      rules: 'Never swallow errors.',
      impact: 'src/consumer.ts imports src/cache.ts',
      autoOutputLimit: 50,
      testerOutputLimit: 60,
    });

    expect(prompt).toContain('This turn is read-only');
    expect(prompt).toContain('Plan "Offline mode"'.replace('Plan', 'plan'));
    expect(prompt).toContain('Goal: Reads work offline.');
    expect(prompt).toContain('Scope: Cache layer only.');
    expect(prompt).toContain('- P1-C1 [auto]: `pnpm test`');
    expect(prompt).toContain('- P1-C2 [review]: Every read path uses the cache.');
    expect(prompt).toContain('- P1-C4 [you, blocking]: Disconnect Wi-Fi');
    expect(prompt).toContain('P1-C2, P1-C3');
    expect(prompt).toContain('### P1-C1: PASS (exit code: 0, 420ms)');
    expect(prompt).toContain('[output cut after 50 characters]');
    expect(prompt).toContain('Tester evidence (throwaway worktree):');
    expect(prompt).toContain('[output cut after 60 characters]');
    expect(prompt).toContain('Project rules (AGENTS.md / CLAUDE.md):\nNever swallow errors.');
    expect(prompt).toContain('src/consumer.ts imports src/cache.ts');
    expect(prompt).toContain(OVERBUILDING_PREFIX);
    expect(prompt).toContain('Whole-phase diff:');
    expect(prompt).toContain('+export const cached = true;');
  });

  it('references attached review.diff when diffAttached is true', () => {
    const prompt = buildPhaseReviewPrompt({
      planTitle: 'Offline mode',
      phase: PHASE,
      diff: 'diff --git a/x b/x',
      diffAttached: true,
    });
    expect(prompt).toContain('The diff is in the attached file review.diff.');
    expect(prompt).not.toContain('diff --git a/x b/x');
  });
});

describe('parsePhaseReviewReply', () => {
  it('parses a valid fenced JSON reply with checks and findings', () => {
    const reply = [
      'Checked the diff and code.',
      '```json',
      JSON.stringify({
        checks: [
          { id: 'P1-C2', verdict: 'pass', evidence: 'src/store.ts:18 routes reads through cache.' },
          { id: 'P1-C3', verdict: 'fail', evidence: 'src/store.ts:44 catches and ignores IOError.' },
        ],
        findings: [
          { file: './src\\store.ts', line: 44, severity: 'HIGH', summary: 'Swallows IOError silently.' },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parsePhaseReviewReply(reply, CHECKS);
    expect(parsed.error).toBeNull();
    expect(parsed.invalidFindings).toBe(0);
    expect(parsed.checks).toEqual([
      { id: 'P1-C2', verdict: 'pass', evidence: 'src/store.ts:18 routes reads through cache.' },
      { id: 'P1-C3', verdict: 'fail', evidence: 'src/store.ts:44 catches and ignores IOError.' },
    ]);
    expect(parsed.findings).toEqual([
      { file: 'src/store.ts', line: 44, severity: 'major', summary: 'Swallows IOError silently.' },
    ]);
  });

  it('maps missing review check IDs, unknown verdicts, and empty pass evidence to unverified', () => {
    const reply = [
      '```json',
      JSON.stringify({
        checks: [
          { id: 'P1-C2', verdict: 'pass', evidence: '   ' },
          { id: 'P1-C3', verdict: 'maybe', evidence: 'Not sure' },
        ],
        findings: [],
      }),
      '```',
    ].join('\n');

    const parsed = parsePhaseReviewReply(reply, ['P1-C2', 'P1-C3', 'P1-C9']);
    expect(parsed.error).toBeNull();
    expect(parsed.checks).toEqual([
      {
        id: 'P1-C2',
        verdict: 'unverified',
        evidence: expect.stringMatching(/without providing evidence/i),
      },
      {
        id: 'P1-C3',
        verdict: 'unverified',
        evidence: expect.stringMatching(/Unknown reviewer verdict "maybe"/i),
      },
      {
        id: 'P1-C9',
        verdict: 'unverified',
        evidence: expect.stringMatching(/did not report a verdict/i),
      },
    ]);
  });

  it('maps all expected review checks to unverified when JSON is missing or broken', () => {
    const missing = parsePhaseReviewReply('Looks fine to me!', CHECKS);
    expect(missing.error).toMatch(/no phase review JSON block/i);
    expect(missing.checks.map((c) => [c.id, c.verdict])).toEqual([
      ['P1-C2', 'unverified'],
      ['P1-C3', 'unverified'],
    ]);

    const broken = parsePhaseReviewReply('```json\n{"checks":[{"id":"P1-C2",}],"findings":[]}\n```', CHECKS);
    expect(broken.error).toMatch(/not valid JSON/i);
    expect(broken.checks.map((c) => [c.id, c.verdict])).toEqual([
      ['P1-C2', 'unverified'],
      ['P1-C3', 'unverified'],
    ]);
  });

  it('never falls back to an earlier draft block when the final block is broken or cut off', () => {
    const draft =
      'Draft:\n```json\n{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"ok"}],"findings":[]}\n```\n';

    const brokenClosed = `${draft}Final:\n\`\`\`json\n{"checks":[{"id":"P1-C2","verdict":"fail",}],"findings":[]}\n\`\`\``;
    const res1 = parsePhaseReviewReply(brokenClosed, ['P1-C2']);
    expect(res1.error).toMatch(/not valid JSON/i);
    expect(res1.checks[0]?.verdict).toBe('unverified');

    const truncated = `${draft}Final:\n\`\`\`json\n{"checks":[{"id":"P1-C2","verdict":"fail"`;
    const res2 = parsePhaseReviewReply(truncated, ['P1-C2']);
    expect(res2.error).toMatch(/not valid JSON/i);
    expect(res2.checks[0]?.verdict).toBe('unverified');
  });

  it('caps Over-building findings at minor and tracks invalid finding entries', () => {
    const reply = [
      '```json',
      JSON.stringify({
        checks: [{ id: 'P1-C2', verdict: 'pass', evidence: 'Verified in src/cache.ts:10.' }],
        findings: [
          {
            file: 'src/util.ts',
            line: 5,
            severity: 'critical',
            summary: `${OVERBUILDING_PREFIX} duplicates existing helper`,
          },
          { file: '', summary: 'missing file should be invalid' },
          { file: 'src/a.ts', severity: 'bogus', summary: 'unclear severity' },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parsePhaseReviewReply(reply, ['P1-C2']);
    expect(parsed.error).toBeNull();
    expect(parsed.invalidFindings).toBe(2);
    expect(parsed.findings).toEqual([
      {
        file: 'src/util.ts',
        line: 5,
        severity: 'minor',
        summary: `${OVERBUILDING_PREFIX} duplicates existing helper`,
      },
      {
        file: 'src/a.ts',
        line: null,
        severity: 'minor',
        summary: 'unclear severity',
      },
    ]);
  });

  it('reports an error when findings array has only unusable entries', () => {
    const reply = '```json\n{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"ok"}],"findings":[123,{"file":""}]}\n```';
    const parsed = parsePhaseReviewReply(reply, ['P1-C2']);
    expect(parsed.error).toMatch(/no usable entries/i);
    expect(parsed.invalidFindings).toBe(2);
  });

  it('marks conflicting duplicate check verdicts as unverified', () => {
    const reply = [
      '```json',
      JSON.stringify({
        checks: [
          { id: 'P1-C2', verdict: 'fail', evidence: 'broken' },
          { id: 'P1-C2', verdict: 'pass', evidence: 'fixed?' },
        ],
        findings: [],
      }),
      '```',
    ].join('\n');
    const parsed = parsePhaseReviewReply(reply, ['P1-C2']);
    expect(parsed.checks).toEqual([
      {
        id: 'P1-C2',
        verdict: 'unverified',
        evidence: expect.stringMatching(/conflicting verdicts/i),
      },
    ]);
  });
});

describe('isPhaseReviewClean', () => {
  const cleanInput = () => ({
    phaseChecks: CHECKS,
    autoResults: [{ checkId: 'P1-C1', ok: true }],
    checkVerdicts: [
      { id: 'P1-C2', verdict: 'pass' as const },
      { id: 'P1-C3', verdict: 'pass' as const },
    ],
    findings: [] as ReviewFinding[],
    parseError: null as string | null,
    invalidFindings: 0,
  });

  it('is clean when all auto checks pass, all review checks pass, and only minor/nit findings exist', () => {
    expect(isPhaseReviewClean(cleanInput())).toBe(true);
    expect(
      isPhaseReviewClean({
        ...cleanInput(),
        findings: [
          { file: 'src/a.ts', line: 1, severity: 'minor', summary: 'Small naming issue' },
          { file: 'src/b.ts', line: null, severity: 'nit', summary: 'Nitpick' },
        ],
      }),
    ).toBe(true);
  });

  it('is NOT clean on auto check failure or missing auto result', () => {
    expect(isPhaseReviewClean({ ...cleanInput(), autoResults: [{ checkId: 'P1-C1', ok: false }] })).toBe(false);
    expect(isPhaseReviewClean({ ...cleanInput(), autoResults: [] })).toBe(false);
  });

  it('is NOT clean when any review check is unverified, failed, or missing', () => {
    expect(
      isPhaseReviewClean({
        ...cleanInput(),
        checkVerdicts: [
          { id: 'P1-C2', verdict: 'pass' },
          { id: 'P1-C3', verdict: 'unverified' },
        ],
      }),
    ).toBe(false);
    expect(
      isPhaseReviewClean({
        ...cleanInput(),
        checkVerdicts: [
          { id: 'P1-C2', verdict: 'pass' },
          { id: 'P1-C3', verdict: 'fail' },
        ],
      }),
    ).toBe(false);
    expect(
      isPhaseReviewClean({
        ...cleanInput(),
        checkVerdicts: [{ id: 'P1-C2', verdict: 'pass' }],
      }),
    ).toBe(false);
  });

  it('is NOT clean on major/critical finding, parse error, or invalid findings', () => {
    expect(
      isPhaseReviewClean({
        ...cleanInput(),
        findings: [{ file: 'src/a.ts', line: 10, severity: 'major', summary: 'Race condition' }],
      }),
    ).toBe(false);
    expect(
      isPhaseReviewClean({
        ...cleanInput(),
        findings: [{ file: 'src/a.ts', line: 10, severity: 'critical', summary: 'Auth bypass' }],
      }),
    ).toBe(false);
    expect(isPhaseReviewClean({ ...cleanInput(), parseError: 'Bad JSON' })).toBe(false);
    expect(isPhaseReviewClean({ ...cleanInput(), invalidFindings: 1 })).toBe(false);
  });
});

describe('isRepeatedPhaseFailure', () => {
  const prevFinding: ReviewFinding = {
    file: 'src/cache.ts',
    line: 20,
    severity: 'major',
    summary: 'Cache lookup bypasses workspace scoping check',
  };

  it('returns true when all failed checks and blocking findings match earlier rounds', () => {
    expect(
      isRepeatedPhaseFailure(
        {
          failedCheckIds: ['P1-C1'],
          findings: [
            {
              file: 'src/cache.ts',
              line: 25,
              severity: 'major',
              summary: 'Cache lookup still bypasses workspace scoping check',
            },
            {
              file: 'src/new.ts',
              line: 1,
              severity: 'minor',
              summary: 'Completely new minor finding is ignored',
            },
          ],
        },
        {
          failedCheckIds: ['P1-C1', 'P1-C2'],
          blockingFindings: [prevFinding],
        },
      ),
    ).toBe(true);
  });

  it('returns false when a new failed check or new blocking finding appears', () => {
    expect(
      isRepeatedPhaseFailure(
        { failedCheckIds: ['P1-C1', 'P1-C3'], findings: [prevFinding] },
        { failedCheckIds: ['P1-C1'], blockingFindings: [prevFinding] },
      ),
    ).toBe(false);

    expect(
      isRepeatedPhaseFailure(
        {
          failedCheckIds: ['P1-C1'],
          findings: [
            prevFinding,
            { file: 'src/other.ts', line: 3, severity: 'critical', summary: 'Memory leak on disconnect' },
          ],
        },
        { failedCheckIds: ['P1-C1'], blockingFindings: [prevFinding] },
      ),
    ).toBe(false);
  });

  it('returns false when there are no current failed checks or blocking findings', () => {
    expect(
      isRepeatedPhaseFailure(
        { failedCheckIds: [], findings: [{ file: 'src/a.ts', line: 1, severity: 'minor', summary: 'nit' }] },
        { failedCheckIds: ['P1-C1'], blockingFindings: [prevFinding] },
      ),
    ).toBe(false);
  });
});

describe('evaluateNextPhaseGate', () => {
  const item = (
    status: NeedsYouItem['status'],
    blocking = false,
  ): Pick<NeedsYouItem, 'blocking' | 'status'> => ({ status, blocking });

  it('allows next phase up to threshold (default 5) when nothing is blocking', () => {
    const fiveWaiting = [
      item('waiting'),
      item('waiting'),
      item('later'),
      item('failed'),
      item('waiting'),
      item('passed', true), // passed blocking item does not block
    ];
    expect(evaluateNextPhaseGate(fiveWaiting)).toEqual({
      blocked: false,
      reasons: [],
      blockingCount: 0,
      waitingCount: 5,
      threshold: 5,
    });
  });

  it('blocks when waiting items exceed threshold (6 > 5) or custom threshold', () => {
    const sixWaiting = Array.from({ length: 6 }, () => item('waiting'));
    const gate = evaluateNextPhaseGate(sixWaiting);
    expect(gate.blocked).toBe(true);
    expect(gate.waitingCount).toBe(6);
    expect(gate.blockingCount).toBe(0);
    expect(gate.reasons).toHaveLength(1);
    expect(gate.reasons[0]).toMatch(/exceed the limit of 5/i);

    const custom = evaluateNextPhaseGate([item('later')], 0);
    expect(custom.blocked).toBe(true);
    expect(custom.threshold).toBe(0);
  });

  it('blocks when any blocking item is unresolved (waiting, later, or failed)', () => {
    for (const status of ['waiting', 'later', 'failed'] as const) {
      const gate = evaluateNextPhaseGate([item(status, true)]);
      expect(gate.blocked).toBe(true);
      expect(gate.blockingCount).toBe(1);
      expect(gate.waitingCount).toBe(1);
      expect(gate.reasons[0]).toMatch(/blocking/i);
    }
  });

  it('reports both blocking and threshold reasons when both trigger', () => {
    const items = [item('waiting', true), ...Array.from({ length: 5 }, () => item('later', false))];
    const gate = evaluateNextPhaseGate(items, 5);
    expect(gate.blocked).toBe(true);
    expect(gate.blockingCount).toBe(1);
    expect(gate.waitingCount).toBe(6);
    expect(gate.reasons).toHaveLength(2);
  });
});
