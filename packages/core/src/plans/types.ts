/**
 * Types of the Plan file (`docs/plans/<slug>.md`, see `docs/PLANS.md`).
 * Named `ProjectPlan` because "plan" already means other things in the code.
 */

export type ProjectPlanContinueMode = 'always' | 'when-clean' | 'wait';

export type ProjectPlanCheckKind = 'auto' | 'review' | 'you';

/** What the file says about a phase. A phase without a status line is open. */
export type ProjectPlanStatus =
  | { state: 'open' }
  | { state: 'done'; date?: string; commit?: string }
  | { state: 'skipped'; date?: string };

export interface ProjectPlanCheck {
  id: string;
  kind: ProjectPlanCheckKind;
  /** Only for `you, blocking`: holds back the next phase. */
  blocking: boolean;
  text: string;
  /** Only for `auto` checks that name exactly one command in backticks. */
  command?: string;
  line: number;
}

export interface ProjectPlanPhase {
  id: string;
  title: string;
  /** 1-based line of the phase heading. */
  line: number;
  status: ProjectPlanStatus;
  statusLine?: number;
  continueMode: ProjectPlanContinueMode;
  continueLine?: number;
  goal: string;
  scope: string;
  checks: ProjectPlanCheck[];
  /** The whole phase as written, including text the parser doesn't know, for agents. */
  text: string;
}

export type ProjectPlanIssueCode =
  | 'no-phases'
  | 'duplicate-phase-id'
  | 'duplicate-check-id'
  | 'auto-without-command'
  | 'invalid-phase-heading'
  | 'invalid-check'
  | 'invalid-status'
  | 'invalid-continue'
  | 'duplicate-field'
  | 'unclosed-fence';

export interface ProjectPlanIssue {
  code: ProjectPlanIssueCode;
  /** 1-based. */
  line: number;
  message: string;
}

export interface ProjectPlan {
  title: string;
  intro: string;
  phases: ProjectPlanPhase[];
  /** Text outside the title, intro and phases, for agents. */
  notes: string;
  /** A plan with errors still opens, but none of its phases can start. */
  errors: ProjectPlanIssue[];
}
