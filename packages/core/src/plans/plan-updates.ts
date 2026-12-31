/**
 * Pure between-phases plan update validator for Phase 18c.
 * Ensures finished (`done` / `skipped`) and already-started phases remain strictly immutable:
 * no edits, deletions, reordering, or insertions before any immutable phase.
 */
import { projectPlanDiff } from './file.js';
import { parseProjectPlan } from './parse.js';
import type { ProjectPlanCheck, ProjectPlanPhase, ProjectPlanStatus } from './types.js';

export interface PlanUpdateValidationOptions {
  planPath: string;
  startedPhaseIds?: readonly string[];
}

export type PlanUpdateValidationResult =
  | { ok: true; hasChanges: false }
  | {
      ok: true;
      hasChanges: true;
      proposedContent: string;
      diff: string;
      changedPhaseIds: string[];
    }
  | {
      ok: false;
      reason: string;
      immutablePhaseIds: string[];
    };

function statusEqual(a: ProjectPlanStatus, b: ProjectPlanStatus): boolean {
  if (a.state !== b.state) return false;
  if (a.state === 'done' && b.state === 'done') {
    return a.date === b.date && a.commit === b.commit;
  }
  if (a.state === 'skipped' && b.state === 'skipped') {
    return a.date === b.date;
  }
  return true;
}

function checkEqual(a: ProjectPlanCheck, b: ProjectPlanCheck): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.blocking === b.blocking &&
    a.text === b.text &&
    a.command === b.command
  );
}

function describePhaseDifference(current: ProjectPlanPhase, proposed: ProjectPlanPhase): string | null {
  if (current.title !== proposed.title) return 'heading';
  if (!statusEqual(current.status, proposed.status)) return 'status';
  if (current.continueMode !== proposed.continueMode) return 'continue mode';
  if (current.goal !== proposed.goal) return 'goal';
  if (current.scope !== proposed.scope) return 'scope';
  if (
    current.checks.length !== proposed.checks.length ||
    current.checks.some((check, i) => !checkEqual(check, proposed.checks[i]!))
  ) {
    return 'checks';
  }
  if (current.text !== proposed.text) return 'text';
  return null;
}

/**
 * Validates a proposed edit to a plan file between phases.
 * Returns a unified diff when only unstarted phases change, or strictly rejects
 * parse errors, empty plans, or any mutation/reordering/insertion before an immutable phase.
 */
export function validatePlanUpdateProposal(
  currentContent: string,
  proposedContent: string,
  options: PlanUpdateValidationOptions,
): PlanUpdateValidationResult {
  const current = parseProjectPlan(currentContent);
  const proposed = parseProjectPlan(proposedContent);

  if (proposed.errors.length > 0) {
    const first = proposed.errors[0]!;
    return {
      ok: false,
      reason: `Proposed plan has parse errors (line ${first.line}: ${first.message}).`,
      immutablePhaseIds: [],
    };
  }
  if (proposed.phases.length === 0) {
    return {
      ok: false,
      reason: 'Proposed plan has no phases.',
      immutablePhaseIds: [],
    };
  }

  const startedSet = new Set(options.startedPhaseIds ?? []);
  const immutablePhases = current.phases.filter(
    (phase) => phase.status.state !== 'open' || startedSet.has(phase.id),
  );
  const immutableIds = immutablePhases.map((phase) => phase.id);

  const proposedById = new Map<string, { phase: ProjectPlanPhase; index: number }>();
  proposed.phases.forEach((phase, index) => {
    proposedById.set(phase.id, { phase, index });
  });

  const violations: string[] = [];
  const violatedIds = new Set<string>();

  current.phases.forEach((phase, currentIndex) => {
    if (!immutableIds.includes(phase.id)) return;
    const match = proposedById.get(phase.id);
    if (!match) {
      violatedIds.add(phase.id);
      violations.push(`${phase.id} was deleted`);
      return;
    }
    if (match.index !== currentIndex) {
      violatedIds.add(phase.id);
      violations.push(
        match.index > currentIndex
          ? `${phase.id} was moved or had a phase inserted before it`
          : `${phase.id} was reordered or had an earlier phase removed`,
      );
    }
    const diffField = describePhaseDifference(phase, match.phase);
    if (diffField) {
      violatedIds.add(phase.id);
      violations.push(`${phase.id} ${diffField} was modified`);
    }
  });

  if (violations.length > 0) {
    return {
      ok: false,
      reason: `Immutable phases cannot be changed: ${violations.join('; ')}.`,
      immutablePhaseIds: [...violatedIds],
    };
  }

  const diff = projectPlanDiff(options.planPath, currentContent, proposedContent);
  if (diff === null) {
    return { ok: true, hasChanges: false };
  }

  const changedPhaseIds: string[] = [];
  const currentById = new Map(current.phases.map((phase) => [phase.id, phase]));

  for (const phase of current.phases) {
    const match = proposedById.get(phase.id);
    if (!match || describePhaseDifference(phase, match.phase) !== null) {
      changedPhaseIds.push(phase.id);
    }
  }
  for (const phase of proposed.phases) {
    if (!currentById.has(phase.id)) {
      changedPhaseIds.push(phase.id);
    }
  }

  return {
    ok: true,
    hasChanges: true,
    proposedContent,
    diff,
    changedPhaseIds,
  };
}
