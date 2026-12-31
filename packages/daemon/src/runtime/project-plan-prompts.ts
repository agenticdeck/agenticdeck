/** What drafting, job-list and update-proposal chats are told, and how a drafted plan is read back from a reply. */
import { parseProjectPlan, type ProjectPlanFile, type ProjectPlanPhase } from '@local-code/core';
import { planPath } from './project-plan-files.js';

const READ_ONLY = 'This turn is read-only: do not write or edit files, run commands or commit. Reading files is fine.';

export const NO_PLAN_CHANGES_SENTINEL = 'NO PLAN CHANGES';

const PLAN_FORMAT = `The plan goes in one fenced block that starts with \`\`\`\`markdown and ends with \`\`\`\` (four backticks, so code inside it stays intact), in exactly this shape:

\`\`\`\`markdown
# Plan: <title>

<one or two sentences: what will exist at the end>

## Phases

### P1: <short title>

- Status: open
- Continue: when-clean

**Goal:** <what works after this phase>

**Scope:** <what is in, and what is not in this phase>

**Done when:**

- P1-C1 [auto]: \`<one command that exits with 0 when this holds>\`
- P1-C2 [review]: <something a reviewer can judge from the code>
- P1-C3 [you, blocking]: <what the user must see or try, step by step>
\`\`\`\`

- Phases run in file order, one at a time. Keep each one small enough for a handful of agent chats.
- Every phase needs checks someone else could run. \`auto\` takes exactly one command in backticks, \`review\` is judged from the code, \`you\` needs the user's eyes or hardware; add \`, blocking\` only when the next phase must wait for it.
- Phase ids (P1) and check ids (P1-C1) are permanent: never renumber or reuse one.
- Leave every Status line as it is, and use \`open\` for a new phase. Only the app changes them.
- Do not write the jobs of a phase: they are written when the phase starts.`;

/** Added to every turn of a drafting chat until its plan is saved. */
export const DRAFT_PLAN_NOTE = `[AgenticDeck: this chat drafts a plan]
${READ_ONLY}
Read what you need of the project first. If something important is unclear, ask up to 5 questions, each with the default answer you will use. Then reply with the whole plan. When the user answers or asks for a change, reply with the whole updated plan again.
${PLAN_FORMAT}
The user saves the plan with the "Save as plan" button. Do not implement anything.`;

/** Added after the plan is saved, when the chat's turns are no longer read-only. */
export function savedPlanNote(slug: string): string {
  return `[AgenticDeck: the plan of this chat is saved as ${planPath(slug)}. If the user asks to change the plan, read that file and reply with the whole updated plan in one fenced block of four backticks instead of editing the file, so they can compare and save it. Leave every Status line as it is.]`;
}

export function draftPrompt(goal: string, document: string | null): string {
  const lines = [goal || 'Turn the document below into a plan.'];
  if (document) lines.push(`Start from this document: ${/[\s@`"'<>]/.test(document) ? document : `@${document}`}`);
  return lines.join('\n\n');
}

export function jobListPrompt(planTitle: string, phase: ProjectPlanPhase): string {
  return `Write the job list for ${phase.id}${phase.title ? `: ${phase.title}` : ''} of the plan "${planTitle}".`;
}

/** An agent CLI may take its prompt as a command-line argument, which can't hold a very long phase. */
const MAX_PHASE_TEXT = 12_000;
const MAX_CONTEXT_TEXT = 4_000;

function capped(text: string, limit: number, slug: string): string {
  return text.length > limit ? `${text.slice(0, limit)}\n[cut off here: read ${planPath(slug)} for the rest]` : text;
}

/** Added to every turn of a job-list chat. The phase text is included because the file may not be committed. */
export function jobListNote(slug: string, file: ProjectPlanFile | null, phaseId: string): string {
  const phase = file?.plan.phases.find((p) => p.id === phaseId);
  const lines = [`[AgenticDeck: this chat writes the job list for one phase of a plan]`, READ_ONLY];
  if (!file || !phase) {
    lines.push(`Phase ${phaseId} is no longer in ${planPath(slug)}. Tell the user and do not write a job list.`);
    return lines.join('\n');
  }
  const { plan } = file;
  const context = [plan.intro, plan.notes].filter((t) => t.trim()).join('\n\n');
  lines.push(
    `Read the code as it is now, then split ${phaseId} into jobs that each run in a new chat. Use as few jobs as make sense; one is fine. Reply with them in the "Run as chain" format: for each job a bold title on its own line, right below it one fenced code block with the job's whole prompt, and nothing in between:`,
    '',
    '**Job 1: <title> (waits for: nothing; Model: <name>, Effort: <low, medium or high>)**',
    '````text',
    '<the whole prompt>',
    '````',
    '**Job 2: <title> (after Job 1; Model: <name>, Effort: <low, medium or high>)**',
    '',
    '- Every title states its prerequisites: `waits for: nothing`, `after Job 1` or `after Job 1 and 2`. Jobs run at the same time only when they change different files and neither needs the other\'s result.',
    `- Every prompt is self-contained: what to build, where to look, what is out of scope and which tests to add and run. Copy the goal, the scope and the checks it must meet into the prompt, because a job may run where ${planPath(slug)} is not visible.`,
    `- Together the jobs meet every check of ${phaseId}, and nothing outside its scope. No job edits the plan file.`,
    '- If something needs a decision by the user, ask it before the list.',
    '',
    `Plan: ${plan.title}`,
    ...(context ? [capped(context, MAX_CONTEXT_TEXT, slug)] : []),
    `Phases: ${plan.phases.map((p) => `${p.id} ${p.title} (${p.status.state})`).join('; ')}`,
    '',
    'The phase to split:',
    '',
    capped(phase.text, MAX_PHASE_TEXT, slug)
  );
  return lines.join('\n');
}

/** The last complete fenced block of a reply that holds a plan, or null. */
export function extractPlanBlock(reply: string): string | null {
  const lines = reply.replace(/\r\n?/g, '\n').split('\n');
  let found: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (!open || (open[2]![0] === '`' && open[3]!.includes('`'))) continue;
    const mark = open[2]!;
    const end = lines.findIndex((line, j) => {
      const close = j > i ? /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line) : null;
      return close !== null && close[1]!.startsWith(mark);
    });
    if (end < 0) break;
    const indent = new RegExp(`^ {0,${open[1]!.length}}`);
    const body = lines.slice(i + 1, end).map((line) => line.replace(indent, '')).join('\n');
    if (parseProjectPlan(body).phases.length > 0) found = body;
    i = end;
  }
  return found;
}

const MAX_PROPOSAL_PLAN_TEXT = 24_000;
const MAX_PROPOSAL_SUMMARY_TEXT = 3_000;

export interface PlanUpdateProposalPromptInput {
  slug: string;
  planFile: ProjectPlanFile;
  afterPhaseId: string;
  startedPhaseIds?: readonly string[];
  changedSummary?: string | null;
  openFindingsSummary?: string | null;
  unverifiedSummary?: string | null;
}

export function planUpdateProposalPrompt(planTitle: string, afterPhaseId: string): string {
  return `Review whether unstarted phases of plan "${planTitle}" need updates after ${afterPhaseId}.`;
}

/** Read-only model note for between-phases plan update proposals (18c). */
export function planUpdateProposalNote(input: PlanUpdateProposalPromptInput): string {
  const { slug, planFile, afterPhaseId } = input;
  const startedSet = new Set(input.startedPhaseIds ?? []);
  const immutableIds = planFile.plan.phases
    .filter((p) => p.status.state !== 'open' || startedSet.has(p.id))
    .map((p) => p.id);
  const editableIds = planFile.plan.phases
    .filter((p) => p.status.state === 'open' && !startedSet.has(p.id))
    .map((p) => p.id);

  const lines: string[] = [
    '[AgenticDeck: between-phases plan update proposal]',
    READ_ONLY,
    `Phase ${afterPhaseId} just finished. Inspect what changed and decide whether any unstarted open phase (${editableIds.join(', ') || 'none'}) in ${planPath(slug)} needs scope, goal, or check adjustments before the next phase starts.`,
    '',
    'Strict rules:',
    `- ONLY suggest edits to unstarted open phases (${editableIds.join(', ') || 'none'}) if genuinely warranted.`,
    `- NEVER modify, delete, reorder, or insert any phase before finished or already-started phases (${immutableIds.join(', ') || 'none'}). Keep every immutable phase heading, Status line, Goal, Scope, checks, and text identical.`,
    '- Keep existing phase IDs and check IDs stable; leave every Status line unchanged.',
    `- If no edits to unstarted phases are needed, reply with ONLY: ${NO_PLAN_CHANGES_SENTINEL}`,
    '- Otherwise, start with one short sentence summarizing why edits are needed, followed by the FULL updated plan in ONE fenced block starting with ````markdown and ending with ```` (four backticks).',
  ];

  if (input.changedSummary?.trim()) {
    lines.push('', `What changed in ${afterPhaseId}:`, capped(input.changedSummary.trim(), MAX_PROPOSAL_SUMMARY_TEXT, slug));
  }
  if (input.openFindingsSummary?.trim()) {
    lines.push('', 'Open findings:', capped(input.openFindingsSummary.trim(), MAX_PROPOSAL_SUMMARY_TEXT, slug));
  }
  if (input.unverifiedSummary?.trim()) {
    lines.push('', 'Unverified items:', capped(input.unverifiedSummary.trim(), MAX_PROPOSAL_SUMMARY_TEXT, slug));
  }

  lines.push(
    '',
    `Current plan file (${planPath(slug)}):`,
    '',
    '````markdown',
    capped(planFile.content.trimEnd(), MAX_PROPOSAL_PLAN_TEXT, slug),
    '````'
  );
  return lines.join('\n');
}
