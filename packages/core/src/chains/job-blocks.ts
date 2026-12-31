import type { ThinkingMode } from '../types/index.js';

/**
 * Reads numbered job blocks out of an assistant reply, for the "Run as chain" button.
 *
 * A job block is a bold title line followed by a fenced code block (the shape the
 * "Several big jobs" rule in AGENTS.md / starter-prompts.ts asks for):
 *
 *     **Job 2: Build the UI (after Job 1; Model: Sonnet, Effort: medium)**
 *     ```text
 *     the prompt…
 *     ```
 *
 * The title must carry a number ("Job 2", "2.", "2)", "#2"). Keep this shape in the
 * rule text: the parser depends on it.
 *
 * Dependencies decide what may run in parallel, so anything unclear means "wait": a note
 * that can't be read, or a missing note in a list that has notes elsewhere, waits for
 * every earlier job.
 */
export interface ParsedJob {
  /** Number written in the title (falls back to the block's position). */
  number: number;
  /** Title without the "Job N:" prefix, the bold marks and the "(after Job N)" / model / effort notes. */
  title: string;
  /** Job numbers this one must wait for ("after Job 1 and 2", or all earlier jobs when unclear). */
  after: number[];
  /** The raw dependency note, e.g. "after Job 1" or "can run with Job 3". */
  afterNote: string | null;
  /** Proposed model name or tier from the reply (e.g. "Opus", "Gemini Pro"), or null. */
  proposedModel?: string | null;
  /** Proposed effort level from the reply, or null. */
  proposedEffort?: ThinkingMode | null;
  /** The code block's text: the job's prompt. */
  prompt: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const NUMBER_WORDS =
  /(?:after|wait(?:s|ing)?\s+for|once|depends\s+on|needs)\b(?:[^()\n]*?\b(?:jobs?|steps?|tasks?)\s*#?|\s+#?)(\d+(?:\s*(?:,\s*(?:and|&|or)|,|and|&|\/|\+|or)\s*(?:(?:jobs?|steps?|tasks?)\s*)?#?\d+)*)(?!\s*(?:ms|s|sec|secs|second|seconds|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|px|%|mb|gb|kb)\b)/i;
const NOTE_KEYWORDS = /\b(?:after|waits?|waiting|once|depends|needs|start|first|parallel|with|alone|now|any time|anytime|model|tier|effort|thinking)\b/i;
const DEP_KEYWORDS = /\b(?:after|waits?|waiting|once|depends|needs|start|first|parallel|with|alone|now|any time|anytime)\b/i;
const META_FIELD = /\b(?:model|tier|effort|thinking)\s*[:=]/i;
const CLI_FLAGS_META = /--(?:model|effort)\b(?:\s*=|\s+)/i;
const META_LINE =
  /^\s*(?:[-*•]\s*)?[*_`]*\s*(?:(?:(?:recommended|suggested)\s+)?(?:model|tier|effort|thinking)\s*[:=]|(?:(?:run(?:\s+with)?|start(?:\s+with)?|command|cli)\s*[:=]\s*)?[*_`]*\s*(?:(?:claude|agy)\b[^`\n]*?)?--(?:model|effort)\b)/i;

/** Normalizes an effort label from a reply into a ThinkingMode, or null when unrecognized. */
export function parseEffortValue(raw: string): ThinkingMode | null {
  const s = raw.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  switch (s) {
    case 'none':
    case 'off':
    case 'lowest':
    case 'minimal':
    case 'min':
      return 'none';
    case 'low':
      return 'low';
    case 'medium':
    case 'med':
    case 'mid':
    case 'normal':
    case 'standard':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
    case 'x high':
    case 'extra high':
    case 'very high':
      return 'xhigh';
    case 'max':
    case 'maximum':
      return 'max';
    case 'default':
      return 'default';
    default:
      return null;
  }
}

/** Extracts `Model:` / `Tier:` and `Effort:` proposals from a title note or metadata line. */
function extractModelEffort(text: string): { model: string | null; effort: ThinkingMode | null } {
  const plain = text.replace(/[*_`]/g, '').trim();
  if (!plain) return { model: null, effort: null };

  let model: string | null = null;
  let effort: ThinkingMode | null = null;

  const modelMatch =
    /\b(?:model|tier)\s*[:=]\s*((?:[^;,|\n()[\]]+|\([^()]*\))+?)(?=\s*(?:[,;|)\]]|\b(?:effort|thinking)\s*[:=]|$))/i.exec(
      plain
    );
  if (modelMatch) {
    const cleaned = modelMatch[1]!.trim().replace(/\.+$/, '').trim();
    if (cleaned) model = cleaned;
  }
  if (!model) {
    const flagModel = /--model(?:\s*=\s*|\s+)(?:"([^"]+)"|'([^']+)'|([^\s,;|)\]]+))/i.exec(plain);
    if (flagModel) {
      const cleaned = (flagModel[1] ?? flagModel[2] ?? flagModel[3] ?? '').trim();
      if (cleaned) model = cleaned;
    }
  }

  const effortMatch = /\b(?:effort|thinking)\s*[:=]\s*([a-z][a-z -]*?)(?=\s*(?:[,;|)\]]|\b(?:model|tier)\s*[:=]|$))/i.exec(plain);
  if (effortMatch) {
    effort = parseEffortValue(effortMatch[1]!);
  }
  if (!effort) {
    const flagEffort = /--effort(?:\s*=\s*|\s+)(?:"([^"]+)"|'([^']+)'|([^\s,;|)\]]+))/i.exec(plain);
    if (flagEffort) {
      effort = parseEffortValue(flagEffort[1] ?? flagEffort[2] ?? flagEffort[3] ?? '');
    }
  }
  if (!effort) {
    const inlineEffort = /\b(none|off|lowest|minimal|low|medium|med|mid|high|xhigh|x-high|extra[\s-]+high|very[\s-]+high|max|maximum)\s+effort\b/i.exec(plain);
    if (inlineEffort) effort = parseEffortValue(inlineEffort[1]!);
  }
  if (!effort && model) {
    const parenEffort = /\(([^()]+)\)\s*$/.exec(model);
    if (parenEffort) effort = parseEffortValue(parenEffort[1]!);
  }

  return { model, effort };
}

/** Extracts model/effort notes from the trailing parenthetical, dash note, or CLI flags on a title line. */
function titleModelEffort(whole: string): { model: string | null; effort: ThinkingMode | null } {
  const text = whole.replace(/[*_`]/g, '');
  let model: string | null = null;
  let effort: ThinkingMode | null = null;

  for (const m of text.matchAll(/[([]([^()[\]]*)[)\]]/g)) {
    const found = extractModelEffort(m[1]!);
    if (!model && found.model) model = found.model;
    if (!effort && found.effort) effort = found.effort;
  }
  const dash = /\s[—–-]\s*(.+)$/.exec(text);
  if (dash && (META_FIELD.test(dash[1]!) || /\beffort\b/i.test(dash[1]!))) {
    const found = extractModelEffort(dash[1]!);
    if (!model && found.model) model = found.model;
    if (!effort && found.effort) effort = found.effort;
  }
  if ((!model || !effort) && CLI_FLAGS_META.test(text)) {
    const found = extractModelEffort(text);
    if (!model && found.model) model = found.model;
    if (!effort && found.effort) effort = found.effort;
  }
  return { model, effort };
}

/** Strips `Model: ...` / `Effort: ...` segments from a combined note so only the dependency note remains. */
function stripModelEffortFromNote(note: string): string | null {
  const parts = note
    .split(/[;|]/)
    .flatMap((part) => (META_FIELD.test(part) ? part.split(/,(?=\s*(?:model|tier|effort|thinking)\s*[:=]|\s*\w+\s+effort\b)/i) : [part]))
    .map((p) => p.trim())
    .filter((p) => p && !META_FIELD.test(p) && !/^(?:none|off|lowest|minimal|low|medium|med|mid|high|xhigh|x-high|extra[\s-]+high|very[\s-]+high|max|maximum)\s+effort$/i.test(p));
  const joined = parts.join('; ').replace(/^[;,\s—–-]+|[;,\s—–-]+$/g, '').trim();
  return joined && DEP_KEYWORDS.test(joined) ? joined : null;
}

/** Bold (or heading) text of a title line, or null when the line isn't a title. */
function titleText(line: string): { bold: string; whole: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const bold = /\*\*(.+?)\*\*|__(.+?)__/.exec(trimmed);
  if (bold) return { bold: (bold[1] ?? bold[2] ?? '').trim(), whole: trimmed };
  const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
  if (heading) return { bold: heading[1]!.trim(), whole: trimmed };
  return null;
}

/** "Job 3", "3.", "3)", "#3" at the start of the title (a number in the "after Job N" note doesn't count). */
function jobNumber(whole: string, bold: string): number | null {
  const plain = (s: string) => s.replace(/[*_`#>]/g, ' ').trim();
  const texts = [plain(bold), plain(whole)];
  for (const text of texts) {
    const job = /^(?:job|step|task)\s*#?(\d+)\b/i.exec(text) ?? /^#?(\d+)\s*[.):\-—–]/.exec(text);
    if (job) return Number(job[1]);
  }
  for (const text of texts) {
    const note = dependencyNote(text);
    const job = /\bjob\s*#?(\d+)\b/i.exec(note ? text.replace(note, '') : text);
    if (job) return Number(job[1]);
  }
  return null;
}

function cleanTitle(bold: string, number: number): string {
  let t = bold
    .replace(/\s*`(?:(?:claude|agy)\s+)?[^`]*--(?:model|effort)\b[^`]*`\s*$/i, '')
    .replace(/`/g, '')
    .replace(/\s+(?:(?:claude|agy)\s+)?--(?:model|effort)\b.*$/i, '')
    .replace(/^\s*(?:job|step|task)\s*#?\d+\s*[:.)\-—–]*\s*/i, '')
    .replace(/^\s*#?\d+\s*[.):\-—–]+\s*/, '');

  // Strip trailing parenthetical/bracketed dependency or model/effort notes (possibly more than one)
  for (let pass = 0; pass < 3; pass++) {
    const next = t
      .replace(/\s*[([]([^()[\]]*)[)\]]\s*$/, (match, inner: string) => (NOTE_KEYWORDS.test(inner) ? '' : match))
      .replace(/\s+[—–-]\s*(?:(?:after|waits?\s+for|start|run)\b.*|(?:model|tier|effort|thinking)\s*[:=].*)$/i, '');
    if (next === t) break;
    t = next;
  }

  t = t.replace(/[\s:.—–-]+$/, '').trim();
  if (!t) t = `Job ${number}`;
  return t;
}

/** The dependency note in the title line, e.g. "after Job 1" (null when there is none). */
function dependencyNote(whole: string): string | null {
  const text = whole.replace(/[*_`]/g, '');
  for (const m of text.matchAll(/[([]([^()[\]]*)[)\]]/g)) {
    const cleaned = stripModelEffortFromNote(m[1]!);
    if (cleaned) return cleaned;
  }
  const dash = /\s[—–-]\s*((?:after|waits?\s+for|start|run)\b.*)$/i.exec(text);
  if (dash) {
    const cleaned = stripModelEffortFromNote(dash[1]!);
    if (cleaned) return cleaned;
  }
  const inline = NUMBER_WORDS.exec(text);
  return inline ? inline[0].trim() : null;
}

const ORDER_WORDS = /\b(?:after|waits?|waiting|once|depends|needs)\b/i;
const NO_PREREQUISITES =
  /\b(?:after|wait(?:s|ing)?(?:\s+for)?|depends\s+on|needs)\s*:?\s*(?:nothing|none|no\s+(?:other\s+)?jobs?)\b|\bno\s+(?:prerequisites|dependencies)\b/i;
const INDEPENDENT = /\b(?:parallel|can\s+(?:run|start)|any\s?time|now|first|right away|immediately)\b/i;
const ALL_EARLIER = /\b(?:all|every|everything|previous|prior|preceding|above|earlier|rest)\b/i;
const PREVIOUS_ONE = /\b(?:previous|prior|preceding|last)\s+(?:job|step|task)\b/i;
const RANGE = /(\d+)\s*(?:-|–|—|\bto\b|\bthrough\b|\bthru\b)\s*(?:(?:jobs?|steps?|tasks?)\s*)?#?(\d+)/gi;

/** Writes "1-3" / "1 to 3" out as "1, 2, 3". */
function expandRanges(note: string): string {
  return note.replace(RANGE, (match, from: string, to: string) => {
    const a = Number(from);
    const b = Number(to);
    if (b <= a || b - a > 50) return match;
    return Array.from({ length: b - a + 1 }, (_, i) => a + i).join(', ');
  });
}

/**
 * Job numbers a job waits for. `earlier` are the jobs listed before it, `all` every job
 * number in the list; `annotated` says whether any job in the list has a dependency note.
 */
function dependencies(note: string | null, earlier: number[], all: Set<number>, annotated: boolean): number[] {
  if (!note) return annotated ? earlier : [];
  if (NO_PREREQUISITES.test(note)) return [];
  const m = NUMBER_WORDS.exec(expandRanges(note).replace(/:/g, ' '));
  const named = m ? m[1]!.match(/\d+/g)!.map(Number) : [];
  const known = named.filter((n) => all.has(n));
  const ordered = ORDER_WORDS.test(note);
  if (ordered && PREVIOUS_ONE.test(note) && !/\b(?:all|every)\b/i.test(note)) {
    return [...new Set([...known, ...earlier.slice(-1)])];
  }
  if (ordered && ALL_EARLIER.test(note)) return [...new Set([...earlier, ...known])];
  if (known.length > 0 && known.length === named.length) return [...new Set(known)];
  if (!ordered && INDEPENDENT.test(note)) return [];
  return [...new Set([...earlier, ...known])];
}

/** Maximum number of jobs allowed in an auto-generated hands-off plan job list. */
export const MAX_GENERATED_PLAN_JOBS = 12;

export type JobListValidationErrorCode =
  | 'empty'
  | 'unclosed-fence'
  | 'duplicate-job-number'
  | 'unknown-dependency'
  | 'self-dependency'
  | 'circular-dependency'
  | 'too-many-jobs';

export interface JobListValidationError {
  code: JobListValidationErrorCode;
  message: string;
  jobNumber?: number;
  dependency?: number;
}

export type JobListValidationResult =
  | { ok: true; jobs: ParsedJob[] }
  | { ok: false; errors: JobListValidationError[] };

interface ScannedJobBlocks {
  jobs: ParsedJob[];
  unclosedJobFences: Array<{ number: number; title: string }>;
}

/** Extracts raw job numbers referenced in a dependency note (without filtering to known IDs). */
function extractReferencedJobNumbers(note: string | null): number[] {
  if (!note || NO_PREREQUISITES.test(note)) return [];
  const m = NUMBER_WORDS.exec(expandRanges(note).replace(/:/g, ' '));
  if (!m) return [];
  return [...new Set(m[1]!.match(/\d+/g)!.map(Number))];
}

function scanJobBlocks(text: string): ScannedJobBlocks {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const jobs: ParsedJob[] = [];
  const unclosedJobFences: Array<{ number: number; title: string }> = [];
  let lastText: string | null = null; // last non-blank line outside a code block
  let metaLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = FENCE.exec(line);
    if (!open) {
      if (line.trim()) {
        if (lastText && META_LINE.test(line)) {
          metaLines.push(line);
        } else {
          lastText = line;
          metaLines = [];
        }
      }
      continue;
    }
    const fence = open[1]!;
    // Backtick fences can't have backticks in their info string
    if (fence[0] === '`' && open[2]!.includes('`')) {
      lastText = line;
      metaLines = [];
      continue;
    }
    const indent = /^ */.exec(line)![0].length;
    const body: string[] = [];
    let closed = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]!);
      if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length) {
        closed = true;
        break;
      }
      body.push(indent > 0 ? lines[j]!.replace(new RegExp(`^ {0,${indent}}`), '') : lines[j]!);
    }
    const title = lastText ? titleText(lastText) : null;
    const number = title ? jobNumber(title.whole, title.bold) : null;
    const prompt = body.join('\n').trim();
    if (title && number !== null && !closed) {
      unclosedJobFences.push({ number, title: cleanTitle(title.bold, number) });
    }
    if (title && number !== null && prompt) {
      const note = dependencyNote(title.whole);
      const fromTitle = titleModelEffort(title.whole);
      let proposedModel = fromTitle.model;
      let proposedEffort = fromTitle.effort;
      for (const ml of metaLines) {
        const fromLine = extractModelEffort(ml);
        if (!proposedModel && fromLine.model) proposedModel = fromLine.model;
        if (!proposedEffort && fromLine.effort) proposedEffort = fromLine.effort;
      }
      jobs.push({
        number,
        title: cleanTitle(title.bold, number),
        after: [],
        afterNote: note,
        proposedModel,
        proposedEffort,
        prompt,
      });
    }
    i = j;
    lastText = null;
    metaLines = [];
  }
  const all = new Set(jobs.map((job) => job.number));
  const annotated = jobs.some((job) => job.afterNote);
  jobs.forEach((job, i) => {
    const earlier = [...new Set(jobs.slice(0, i).map((other) => other.number))].filter((n) => n !== job.number);
    job.after = dependencies(job.afterNote, earlier, all, annotated);
  });
  return { jobs, unclosedJobFences };
}

/** Every numbered job block in `text`, in order. Fewer than two means "no job list". */
export function parseJobBlocks(text: string): ParsedJob[] {
  return scanJobBlocks(text).jobs;
}

/**
 * Strictly validates an auto-generated job list for hands-off plan execution.
 * Rejects unreadable/empty lists, unclosed job fences, duplicate job numbers,
 * unknown or self dependencies, dependency cycles, and lists exceeding `maxJobs`.
 */
export function validateGeneratedJobList(
  text: string,
  options?: { maxJobs?: number }
): JobListValidationResult {
  const maxJobs =
    typeof options?.maxJobs === 'number' && Number.isFinite(options.maxJobs) && options.maxJobs >= 1
      ? Math.floor(options.maxJobs)
      : MAX_GENERATED_PLAN_JOBS;

  const { jobs, unclosedJobFences } = scanJobBlocks(text);
  const errors: JobListValidationError[] = [];

  for (const unclosed of unclosedJobFences) {
    errors.push({
      code: 'unclosed-fence',
      jobNumber: unclosed.number,
      message: `Job ${unclosed.number} ("${unclosed.title}") has an unclosed code block fence.`,
    });
  }

  if (jobs.length === 0) {
    if (errors.length === 0) {
      errors.push({
        code: 'empty',
        message: 'No readable job blocks were found in the generated reply.',
      });
    }
    return { ok: false, errors };
  }

  if (jobs.length > maxJobs) {
    errors.push({
      code: 'too-many-jobs',
      message: `Generated job list has ${jobs.length} jobs, exceeding the limit of ${maxJobs}.`,
    });
  }

  const seenNumbers = new Set<number>();
  const duplicateNumbers = new Set<number>();
  for (const job of jobs) {
    if (seenNumbers.has(job.number)) {
      if (!duplicateNumbers.has(job.number)) {
        duplicateNumbers.add(job.number);
        errors.push({
          code: 'duplicate-job-number',
          jobNumber: job.number,
          message: `Duplicate job number: Job ${job.number}.`,
        });
      }
    } else {
      seenNumbers.add(job.number);
    }
  }

  // Validate raw dependency references so unknown IDs (e.g. "after Job 99") are never silently rewritten
  const knownNumbers = seenNumbers;
  for (const job of jobs) {
    const rawRefs = extractReferencedJobNumbers(job.afterNote);
    for (const dep of rawRefs) {
      if (dep === job.number) {
        errors.push({
          code: 'self-dependency',
          jobNumber: job.number,
          dependency: dep,
          message: `Job ${job.number} depends on itself.`,
        });
      } else if (!knownNumbers.has(dep)) {
        errors.push({
          code: 'unknown-dependency',
          jobNumber: job.number,
          dependency: dep,
          message: `Job ${job.number} depends on unknown Job ${dep}.`,
        });
      }
    }
  }

  // DFS cycle detection across known, non-self dependencies
  const depsByNumber = new Map<number, number[]>();
  for (const job of jobs) {
    if (depsByNumber.has(job.number)) continue;
    const rawRefs = extractReferencedJobNumbers(job.afterNote);
    const merged = rawRefs.length > 0 ? rawRefs : job.after;
    depsByNumber.set(
      job.number,
      merged.filter((dep) => dep !== job.number && knownNumbers.has(dep))
    );
  }

  const state = new Map<number, 1 | 2>(); // 1 = visiting, 2 = visited
  const stack: number[] = [];
  const reportedCycles = new Set<string>();

  const visit = (num: number): void => {
    state.set(num, 1);
    stack.push(num);
    for (const dep of depsByNumber.get(num) ?? []) {
      const depState = state.get(dep);
      if (depState === 1) {
        const start = stack.indexOf(dep);
        const cycle = [...stack.slice(start), dep];
        const key = [...new Set(cycle)].sort((a, b) => a - b).join(',');
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          errors.push({
            code: 'circular-dependency',
            jobNumber: num,
            dependency: dep,
            message: `Circular dependency detected: ${cycle.map((n) => `Job ${n}`).join(' -> ')}.`,
          });
        }
      } else if (!depState) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(num, 2);
  };

  for (const num of depsByNumber.keys()) {
    if (!state.get(num)) visit(num);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, jobs };
}

/** True when the reply holds a job list worth a "Run as chain" button. */
export function hasJobList(text: string): boolean {
  return parseJobBlocks(text).length >= 2;
}
