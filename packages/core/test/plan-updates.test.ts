import { describe, expect, it } from 'vitest';
import { validatePlanUpdateProposal } from '../src/index.js';

const PLAN_BASE = `# Plan: Demo feature

Intro text.

## Phases

### P1: Core setup
- Status: done (2026-12-01, abc1234)
- Continue: when-clean

**Goal:** Add core types.
**Scope:** Core package only.
- P1-C1 [auto]: \`pnpm typecheck\`

### P2: Old phase
- Status: skipped (2026-12-02)
- Continue: wait

**Goal:** Obsolete step.
**Scope:** None.
- P2-C1 [review]: No dead code.

### P3: API layer
- Status: open
- Continue: when-clean

**Goal:** Build daemon routes.
**Scope:** Daemon only.
- P3-C1 [auto]: \`pnpm test\`

### P4: UI layer
- Status: open
- Continue: wait

**Goal:** Build React UI.
**Scope:** Web package only.
- P4-C1 [you]: Open the tab and verify.
`;

describe('validatePlanUpdateProposal', () => {
  it('returns hasChanges: false when proposed content matches current content', () => {
    expect(
      validatePlanUpdateProposal(PLAN_BASE, PLAN_BASE, { planPath: 'docs/plans/demo.md' }),
    ).toEqual({ ok: true, hasChanges: false });
  });

  it('accepts edits and additions to unstarted phases and produces a unified diff', () => {
    const proposed = PLAN_BASE.replace(
      '**Goal:** Build React UI.',
      '**Goal:** Build React UI with filters.',
    ).concat(`
### P5: Polish
- Status: open
- Continue: wait

**Goal:** Final polish.
**Scope:** UI copy.
- P5-C1 [review]: Copy matches conventions.
`);

    const result = validatePlanUpdateProposal(PLAN_BASE, proposed, {
      planPath: 'docs/plans/demo.md',
      startedPhaseIds: ['P3'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !result.hasChanges) return;
    expect(result.diff).toContain('--- docs/plans/demo.md');
    expect(result.diff).toContain('+**Goal:** Build React UI with filters.');
    expect(result.changedPhaseIds).toEqual(['P4', 'P5']);
  });

  it('rejects edits to done phases (title, status, continue, goal, scope, checks, or raw text)', () => {
    const mutations: Array<[string, string]> = [
      ['### P1: Core setup', '### P1: Core setup renamed'],
      ['- Status: done (2026-12-01, abc1234)', '- Status: open'],
      ['- Continue: when-clean\n\n**Goal:** Add core types.', '- Continue: always\n\n**Goal:** Add core types.'],
      ['**Goal:** Add core types.', '**Goal:** Rewrite core types.'],
      ['**Scope:** Core package only.', '**Scope:** Core and web.'],
      ['- P1-C1 [auto]: `pnpm typecheck`', '- P1-C1 [auto]: `pnpm lint`'],
      ['**Scope:** Core package only.\n- P1-C1', '**Scope:** Core package only.\nExtra note.\n- P1-C1'],
    ];

    for (const [from, to] of mutations) {
      const result = validatePlanUpdateProposal(PLAN_BASE, PLAN_BASE.replace(from, to), {
        planPath: 'docs/plans/demo.md',
      });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.immutablePhaseIds).toContain('P1');
    }
  });

  it('rejects edits to skipped phases and phases listed in startedPhaseIds', () => {
    const editSkipped = PLAN_BASE.replace('**Goal:** Obsolete step.', '**Goal:** Restored step.');
    const resSkipped = validatePlanUpdateProposal(PLAN_BASE, editSkipped, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resSkipped.ok).toBe(false);
    if (!resSkipped.ok) expect(resSkipped.immutablePhaseIds).toContain('P2');

    const editStarted = PLAN_BASE.replace('**Goal:** Build daemon routes.', '**Goal:** Changed routes.');
    const resStarted = validatePlanUpdateProposal(PLAN_BASE, editStarted, {
      planPath: 'docs/plans/demo.md',
      startedPhaseIds: ['P3'],
    });
    expect(resStarted.ok).toBe(false);
    if (!resStarted.ok) expect(resStarted.immutablePhaseIds).toContain('P3');
  });

  it('rejects deleting, reordering, or inserting a phase before an immutable phase', () => {
    const deletedP1 = PLAN_BASE.replace(/### P1:[\s\S]*?(?=### P2:)/, '');
    const resDel = validatePlanUpdateProposal(PLAN_BASE, deletedP1, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resDel.ok).toBe(false);
    if (!resDel.ok) expect(resDel.immutablePhaseIds).toContain('P1');

    const insertedBeforeP1 = PLAN_BASE.replace(
      '### P1: Core setup',
      '### P0: Prep\n- Status: open\n- Continue: wait\n\n**Goal:** Prep.\n\n### P1: Core setup',
    );
    const resInsBefore = validatePlanUpdateProposal(PLAN_BASE, insertedBeforeP1, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resInsBefore.ok).toBe(false);
    if (!resInsBefore.ok) expect(resInsBefore.immutablePhaseIds).toContain('P1');

    const insertedBeforeP2 = PLAN_BASE.replace(
      '### P2: Old phase',
      '### P10: Sneaky\n- Status: open\n- Continue: wait\n\n**Goal:** Sneaky.\n\n### P2: Old phase',
    );
    const resInsMid = validatePlanUpdateProposal(PLAN_BASE, insertedBeforeP2, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resInsMid.ok).toBe(false);
    if (!resInsMid.ok) expect(resInsMid.immutablePhaseIds).toContain('P2');

    // Swap P1 and P2
    const p1Block = PLAN_BASE.match(/### P1:[\s\S]*?(?=### P2:)/)![0];
    const p2Block = PLAN_BASE.match(/### P2:[\s\S]*?(?=### P3:)/)![0];
    const reordered = PLAN_BASE.replace(p1Block + p2Block, p2Block + p1Block);
    const resReorder = validatePlanUpdateProposal(PLAN_BASE, reordered, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resReorder.ok).toBe(false);
    if (!resReorder.ok) {
      expect(resReorder.immutablePhaseIds).toEqual(expect.arrayContaining(['P1', 'P2']));
    }
  });

  it('rejects proposed content with parse errors or zero phases', () => {
    const noPhases = '# Plan: Empty\n\nNothing here.\n';
    const resEmpty = validatePlanUpdateProposal(PLAN_BASE, noPhases, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resEmpty.ok).toBe(false);
    if (!resEmpty.ok) expect(resEmpty.reason).toMatch(/parse errors|no phases/i);

    const badStatus = PLAN_BASE.replace(
      '### P4: UI layer\n- Status: open',
      '### P4: UI layer\n- Status: banana',
    );
    const resBad = validatePlanUpdateProposal(PLAN_BASE, badStatus, {
      planPath: 'docs/plans/demo.md',
    });
    expect(resBad.ok).toBe(false);
    if (!resBad.ok) expect(resBad.reason).toMatch(/parse errors/i);
  });
});
