import type {
  ProjectPlan,
  ProjectPlanCheck,
  ProjectPlanCheckKind,
  ProjectPlanContinueMode,
  ProjectPlanIssue,
  ProjectPlanIssueCode,
  ProjectPlanPhase,
  ProjectPlanStatus,
} from './types.js';

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PHASE_HEADING = /^###[ \t]+(P\d+)(?:[ \t]*:(.*))?$/;
/** A list item that starts with a check id, well formed or not. */
const CHECK_ATTEMPT = /^ {0,3}[-*+][ \t]+(?:\*\*)?P\d+-C\d+(?:\*\*)?[ \t]*[[:]/;
const CHECK = /^ {0,3}[-*+][ \t]+(P\d+-C\d+)[ \t]*\[([^\]]*)\][ \t]*:?(.*)$/;
const FIELD = /^[-*+][ \t]+(Status|Continue):(.*)$/i;
const LABEL = /^\*\*([^*]+?):\*\*(.*)$/;
const STATUS = /^(open|done|skipped)(?:[ \t]*\(([^,()]*)(?:,([^()]*))?\))?$/i;
const COMMAND = /^(`+)((?:(?!\1).)+)\1$/;
const CONTINUE_MODES: readonly ProjectPlanContinueMode[] = ['always', 'when-clean', 'wait'];

type Report = (code: ProjectPlanIssueCode, line: number, message: string) => void;

function parseCheckKind(tag: string): { kind: ProjectPlanCheckKind; blocking: boolean } | null {
  const [kind, flag, ...rest] = tag.split(',').map((part) => part.trim().toLowerCase());
  if (rest.length) return null;
  if (kind === 'you' && flag === 'blocking') return { kind, blocking: true };
  if (flag !== undefined) return null;
  return kind === 'auto' || kind === 'review' || kind === 'you' ? { kind, blocking: false } : null;
}

function parseStatus(value: string): ProjectPlanStatus | null {
  const match = STATUS.exec(value);
  if (!match) return null;
  const state = match[1]!.toLowerCase() as ProjectPlanStatus['state'];
  const date = match[2]?.trim() || undefined;
  const commit = match[3]?.trim() || undefined;
  if (state === 'done') return { state, ...(date && { date }), ...(commit && { commit }) };
  if (state === 'skipped') return { state, ...(date && { date }) };
  return { state };
}

/** Marks the lines that belong to a fenced code block, which never carry structure. */
function findFencedLines(lines: string[], report: Report): boolean[] {
  let open: { mark: string; line: number } | null = null;
  const fenced = lines.map((line, index) => {
    const match = FENCE.exec(line);
    if (!open) {
      // A backtick fence can't have backticks in its info string (that is inline code).
      if (!match || (match[1]![0] === '`' && match[2]!.includes('`'))) return false;
      open = { mark: match[1]!, line: index + 1 };
    } else if (match && match[1]!.startsWith(open.mark) && !match[2]!.trim()) {
      open = null;
    }
    return true;
  });
  const unclosed = open as { line: number } | null;
  if (unclosed) report('unclosed-fence', unclosed.line, 'This code block is never closed.');
  return fenced;
}

function parsePhase(
  lines: string[],
  fenced: boolean[],
  start: number,
  end: number,
  heading: RegExpExecArray,
  report: Report,
): ProjectPlanPhase {
  const phase: ProjectPlanPhase = {
    id: heading[1]!,
    title: (heading[2] ?? '').trim(),
    line: start + 1,
    status: { state: 'open' },
    continueMode: 'when-clean',
    goal: '',
    scope: '',
    checks: [],
    text: lines.slice(start, end).join('\n').trimEnd(),
  };
  const sections: Record<'goal' | 'scope', string[]> = { goal: [], scope: [] };
  let section: string[] | null = null;
  let check: ProjectPlanCheck | null = null;

  for (let index = start + 1; index < end; index++) {
    const line = lines[index]!;
    const number = index + 1;
    if (fenced[index]) {
      check = null;
      section?.push(line);
      continue;
    }

    const field = FIELD.exec(line);
    if (field) {
      section = null;
      check = null;
      const name = field[1]!.toLowerCase();
      const value = field[2]!.trim();
      if ((name === 'status' ? phase.statusLine : phase.continueLine) !== undefined) {
        report('duplicate-field', number, `${phase.id} has more than one ${field[1]} line.`);
      } else if (name === 'status') {
        phase.statusLine = number;
        const status = parseStatus(value);
        if (status) phase.status = status;
        else report('invalid-status', number, `Unknown status "${value}".`);
      } else {
        phase.continueLine = number;
        const mode = CONTINUE_MODES.find((candidate) => candidate === value.toLowerCase());
        if (mode) phase.continueMode = mode;
        else report('invalid-continue', number, `Unknown continue mode "${value}".`);
      }
      continue;
    }

    if (CHECK_ATTEMPT.test(line)) {
      section = null;
      check = null;
      const match = CHECK.exec(line);
      const kind = match && parseCheckKind(match[2]!);
      if (!match || !kind) {
        report('invalid-check', number, 'Expected "- P1-C1 [auto|review|you|you, blocking]: text".');
        continue;
      }
      check = { id: match[1]!, ...kind, text: match[3]!.trim(), line: number };
      phase.checks.push(check);
      continue;
    }

    const label = LABEL.exec(line);
    if (label) {
      check = null;
      const name = label[1]!.trim().toLowerCase();
      section = name === 'goal' || name === 'scope' ? sections[name] : null;
      section?.push(label[2]!.trim());
      continue;
    }

    if (/^#{1,6}[ \t]/.test(line)) {
      section = null;
      check = null;
    } else if (check && /^[ \t]+\S/.test(line)) {
      check.text = `${check.text}\n${line.trim()}`.trim();
    } else {
      check = null;
      section?.push(line);
    }
  }

  phase.goal = sections.goal.join('\n').trim();
  phase.scope = sections.scope.join('\n').trim();
  for (const item of phase.checks) {
    if (item.kind !== 'auto') continue;
    const command = COMMAND.exec(item.text)?.[2]?.trim();
    if (command) item.command = command;
    else report('auto-without-command', item.line, `${item.id} needs one command in backticks.`);
  }
  return phase;
}

function reportDuplicates(phases: ProjectPlanPhase[], report: Report): void {
  const phaseLines = new Map<string, number>();
  const checkLines = new Map<string, number>();
  for (const phase of phases) {
    const first = phaseLines.get(phase.id);
    if (first === undefined) phaseLines.set(phase.id, phase.line);
    else report('duplicate-phase-id', phase.line, `${phase.id} is already used on line ${first}.`);
    for (const check of phase.checks) {
      const used = checkLines.get(check.id);
      if (used === undefined) checkLines.set(check.id, check.line);
      else report('duplicate-check-id', check.line, `${check.id} is already used on line ${used}.`);
    }
  }
}

/** Parses a plan file. Never throws: problems are listed in `errors` with their line. */
export function parseProjectPlan(content: string): ProjectPlan {
  const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const errors: ProjectPlanIssue[] = [];
  const report: Report = (code, line, message) => errors.push({ code, line, message });
  const fenced = findFencedLines(lines, report);

  let title: string | null = null;
  const intro: string[] = [];
  const notes: string[] = [];
  const phases: ProjectPlanPhase[] = [];
  let area: 'intro' | 'phases' | 'other' = 'intro';
  let phasesLine = 1;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const heading = fenced[index] ? null : /^(#{1,3})[ \t]+(.*)$/.exec(line);
    if (heading?.[1] === '#' && title === null && area === 'intro') {
      title = heading[2]!.replace(/^Plan:/i, '').trim();
      continue;
    }
    if (heading?.[1] === '##') {
      area = /^phases[ \t]*$/i.test(heading[2]!) ? 'phases' : 'other';
      if (area === 'phases') {
        phasesLine = index + 1;
        continue;
      }
    }
    if (area === 'phases' && heading?.[1] === '###') {
      const phaseHeading = PHASE_HEADING.exec(line);
      if (phaseHeading) {
        let end = index + 1;
        while (end < lines.length && (fenced[end] || !/^#{1,3}[ \t]/.test(lines[end]!))) end++;
        phases.push(parsePhase(lines, fenced, index, end, phaseHeading, report));
        index = end - 1;
        continue;
      }
      if (/^P\d/i.test(heading[2]!)) {
        report('invalid-phase-heading', index + 1, 'Expected "### P1: Title".');
      }
    }
    (area === 'intro' ? intro : notes).push(line);
  }

  if (!phases.length) report('no-phases', phasesLine, 'The plan has no phases.');
  reportDuplicates(phases, report);
  errors.sort((a, b) => a.line - b.line);

  return {
    title: title ?? '',
    intro: intro.join('\n').trim(),
    phases,
    notes: notes.join('\n').trim(),
    errors,
  };
}
