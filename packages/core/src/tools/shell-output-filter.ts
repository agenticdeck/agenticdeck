import fs from 'node:fs/promises';
import path from 'node:path';

export interface ShellFilterOptions {
  command?: string;
  exitCode?: number | null;
}

export interface ShellFilterResult {
  text: string;
  rawLength: number;
  filteredLength: number;
  removedBytes: number;
  removedLines: number;
  significant: boolean;
}

// Match OSC (title/hyperlink), CSI (colors/cursor/erase), and single-char ESC sequences.
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

// Signals that a line carries diagnostic, failure, diff, location, or summary info and must never be dropped.
const PRESERVE_LINE_PATTERN =
  /\b(?:FAIL|FAILED|FAILURE|ERROR|ERR!|PANIC|EXCEPTION|TRACEBACK|ASSERTION|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Unhandled|FATAL|timed? out|killed|ABORTED|OOM|ERR_PNPM_)\b|^\s*(?:×|✗|✘|✖|>>|E\s{2,})|^\s*(?:at\s+\S+|Expected\b|Received\b|Caused by:|Traceback \(most recent call last\)|File ".+", line \d+|note:|help:|error\[E\d+\]|warning(?:\[|:)|-->\s+\S+:\d+)|^\s*(?:Exit code:|Test Files|Tests\s+\d|Test Suites:|test result:|Ran \d+ tests?|===\s+(?:FAILURES|ERRORS|short test summary info|\d+\s+(?:passed|failed)))|^(?:diff --git|index |--- (?!PASS:|FAIL:|SKIP:)|\+\+\+ |@@ )/i;

const FILE_LINE_REF_PATTERN =
  /(?:^|[\s("'`])[\w./\\-]+\.(?:[jt]sx?|mjs|cjs|py|rs|go|gd|cs|java|kt|c|cc|cpp|h|hpp|json|ya?ml|toml|md):\d+(?::\d+)?\b/;

const GIT_HINT_LINE_PATTERN = /^\s+\(use "git [^"]+" to [^)]+\)\s*$/;

const DIFF_HEADER_PATTERN = /^(?:diff --git |--- (?!PASS:|FAIL:|SKIP:)|\+\+\+ |@@ )/;

// Runner-specific collapsible line patterns
const VITEST_JEST_PASS_LINE = /^\s*(?:✓|✔|√)\s+\S|^\s*PASS\s+\S/;
const VITEST_JEST_BOILERPLATE = /^\s*(?:Waiting for file changes|press [a-z] to |DEV\s+v[\d.]+)/i;
const PYTEST_PASS_LINE = /^\S+::\S+.*\bPASSED(?:\s+\[\s*\d+%\])?\s*$|^\S+\.py\s+\.+(?:\s+\[\s*\d+%\])?\s*$/;
const CARGO_PASS_LINE = /^test\s+\S+\s+\.\.\.\s+ok\s*$/;
const CARGO_BUILD_LINE = /^(?:Compiling|Checking|Downloading|Downloaded|Fresh|Locking)\s+\S+/;
const GO_PASS_LINE = /^(?:\s*--- PASS:\s+\S+|ok\s+\S+\s+(?:[\d.]+s|\(cached\)))/;
const INSTALL_PROGRESS_LINE =
  /^(?:Progress:\s+resolved\s+\d+|Packages:\s+[+-]?\d+|Downloading\s+\S+|Reusing\b|Resolving\b|Fetching\b|Linking\b|npm (?:http|timing|verb|silly|notice)\b)/i;
const PNPM_ADDED_PKG_LINE = /^\+\s+[@a-zA-Z0-9._/-]+\s+\d+\.\d+/;

// Enter conservative mode once a failure section header appears until a clear summary/exit boundary.
const FAILURE_SECTION_START =
  /^(?:===+\s*(?:FAILURES|ERRORS|short test summary info)\s*===+|⎯+\s*Failed Tests\b|FAIL\s+\S|failures:\s*$|--- FAIL:\s+\S|Traceback \(most recent call last\)|AssertionError\b|thread '.+' panicked at)/i;

type CollapsibleKind =
  | 'js_pass'
  | 'js_boilerplate'
  | 'pytest_pass'
  | 'cargo_pass'
  | 'cargo_build'
  | 'go_pass'
  | 'install'
  | 'git_hint';

const COLLAPSE_MIN_RUN: Record<CollapsibleKind, number> = {
  js_pass: 3,
  js_boilerplate: 1,
  pytest_pass: 3,
  cargo_pass: 3,
  cargo_build: 4,
  go_pass: 3,
  install: 4,
  git_hint: 1,
};

const COLLAPSE_LABELS: Record<CollapsibleKind, string> = {
  js_pass: 'passing test lines',
  js_boilerplate: 'test runner status lines',
  pytest_pass: 'pytest PASSED lines',
  cargo_pass: 'cargo test ok lines',
  cargo_build: 'cargo build lines',
  go_pass: 'go test passing lines',
  install: 'package install log lines',
  git_hint: 'git status hint lines',
};

let rawOutputSeq = 0;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, '');
}

/**
 * Resolve terminal carriage-return progress updates by keeping the last
 * non-empty overwritten segment on each line.
 */
export function collapseCarriageReturns(input: string): string {
  const normalized = input.replace(/\r\n/g, '\n');
  if (!normalized.includes('\r')) return normalized;

  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r');
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].trim() !== '') return parts[i];
      }
      return '';
    })
    .join('\n');
}

function isInstallContext(command: string | undefined, lines: string[]): boolean {
  if (command && /\b(?:pnpm|npm|yarn)\s+(?:i|install|add|up|update|ci|dedupe)\b/i.test(command)) {
    return true;
  }
  return lines.some((l) => /^(?:Progress:\s+resolved\s+\d+|Packages:\s+[+-]?\d+|added \d+ packages?)/i.test(l));
}

function isGitStatusContext(command: string | undefined, lines: string[]): boolean {
  if (command && /\bgit\s+status\b/i.test(command)) return true;
  return lines.some(
    (l) =>
      /^On branch /.test(l) ||
      /^Changes not staged for commit:/.test(l) ||
      /^Changes to be committed:/.test(l) ||
      /^Untracked files:/.test(l)
  );
}

function mustPreserveLine(line: string, inDiff: boolean): boolean {
  if (inDiff && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
    return true;
  }
  if (PRESERVE_LINE_PATTERN.test(line)) return true;
  if (FILE_LINE_REF_PATTERN.test(line)) return true;
  return false;
}

function classifyLine(
  line: string,
  installMode: boolean,
  gitStatusMode: boolean,
  inDiff: boolean
): CollapsibleKind | null {
  if (gitStatusMode && GIT_HINT_LINE_PATTERN.test(line)) return 'git_hint';
  if (mustPreserveLine(line, inDiff)) return null;

  if (VITEST_JEST_BOILERPLATE.test(line)) return 'js_boilerplate';
  if (VITEST_JEST_PASS_LINE.test(line) && !/\bfail(?:ed|ures?)?\b/i.test(line)) return 'js_pass';
  if (PYTEST_PASS_LINE.test(line)) return 'pytest_pass';
  if (CARGO_PASS_LINE.test(line)) return 'cargo_pass';
  if (CARGO_BUILD_LINE.test(line)) return 'cargo_build';
  if (GO_PASS_LINE.test(line)) return 'go_pass';
  if (installMode && (INSTALL_PROGRESS_LINE.test(line) || (!inDiff && PNPM_ADDED_PKG_LINE.test(line)))) {
    return 'install';
  }
  return null;
}

function shouldKeepGoRunHeader(lines: string[], idx: number): boolean {
  const match = /^=== RUN\s+(\S+)/.exec(lines[idx]);
  if (!match) return true;
  // Only collapse `=== RUN X` when its corresponding `--- PASS: X` appears before any failure or another test.
  const target = match[1];
  for (let j = idx + 1; j < Math.min(lines.length, idx + 8); j++) {
    const next = lines[j];
    const trimmed = next.trimStart();
    if (trimmed.startsWith(`--- PASS: ${target}`) && (trimmed.length === `--- PASS: ${target}`.length || /\s/.test(trimmed[`--- PASS: ${target}`.length]))) {
      return false;
    }
    if (/^--- FAIL:|^panic:|FAIL\b/i.test(trimmed) || /^=== RUN\s+/.test(trimmed)) return true;
  }
  return true;
}

function collapseDuplicateRuns(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      let end = i + 1;
      while (end < lines.length && lines[end].trim() === '') end++;
      const count = end - i;
      if (count >= 3) {
        out.push('');
      } else {
        for (let k = i; k < end; k++) out.push(lines[k]);
      }
      i = end;
      continue;
    }

    let end = i + 1;
    while (end < lines.length && lines[end] === line) end++;
    const count = end - i;
    if (count >= 4 && !PRESERVE_LINE_PATTERN.test(line)) {
      out.push(line);
      out.push(`[... repeated ${count - 1} more times ...]`);
    } else {
      for (let k = i; k < end; k++) out.push(lines[k]);
    }
    i = end;
  }

  return out;
}

/**
 * Filter noisy ANSI codes, carriage-return progress updates, and repetitive
 * passing/boilerplate lines from shell output while preserving errors, diffs,
 * stack traces, file:line references, and summaries.
 */
export function filterShellOutput(raw: string, options: ShellFilterOptions = {}): ShellFilterResult {
  const rawLength = raw.length;
  if (!rawLength) {
    return {
      text: '',
      rawLength: 0,
      filteredLength: 0,
      removedBytes: 0,
      removedLines: 0,
      significant: false,
    };
  }

  const cleaned = collapseCarriageReturns(stripAnsi(raw));
  const rawLines = cleaned.split('\n');
  const originalLineCount = raw.split(/\r?\n/).length;

  const installMode = isInstallContext(options.command, rawLines);
  const gitStatusMode = isGitStatusContext(options.command, rawLines);

  const stageLines: string[] = [];
  let inFailureSection = false;
  let inDiff = false;
  let pendingKind: CollapsibleKind | null = null;
  let pendingLines: string[] = [];

  const flushPending = () => {
    if (!pendingKind || pendingLines.length === 0) {
      pendingKind = null;
      pendingLines = [];
      return;
    }
    const minRun = COLLAPSE_MIN_RUN[pendingKind];
    if (pendingLines.length >= minRun) {
      if (pendingKind === 'git_hint') {
        // Drop git hint boilerplate entirely (no placeholder needed).
      } else {
        stageLines.push(`[... ${pendingLines.length} ${COLLAPSE_LABELS[pendingKind]} collapsed ...]`);
      }
    } else {
      stageLines.push(...pendingLines);
    }
    pendingKind = null;
    pendingLines = [];
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];

    if (DIFF_HEADER_PATTERN.test(line)) {
      flushPending();
      inDiff = true;
      stageLines.push(line);
      continue;
    }

    if (inDiff && line.trim() === '' && i + 1 < rawLines.length && !/^[ +@-]/.test(rawLines[i + 1])) {
      inDiff = false;
    }

    if (FAILURE_SECTION_START.test(line)) {
      flushPending();
      inFailureSection = true;
      stageLines.push(line);
      continue;
    }

    if (inFailureSection) {
      // Exit failure section only after a clear summary boundary
      if (/^\s*(?:Test Files|Test Suites:|test result:|Exit code:)/i.test(line)) {
        inFailureSection = false;
      }
      stageLines.push(line);
      continue;
    }

    // Handle `=== RUN TestName` only when it belongs to a passing run
    if (/^=== RUN\s+\S+/.test(line) && !shouldKeepGoRunHeader(rawLines, i)) {
      if (pendingKind !== 'go_pass') {
        flushPending();
        pendingKind = 'go_pass';
      }
      pendingLines.push(line);
      continue;
    }

    const kind = classifyLine(line, installMode, gitStatusMode, inDiff);
    if (kind) {
      if (pendingKind !== kind) {
        flushPending();
        pendingKind = kind;
      }
      pendingLines.push(line);
      continue;
    }

    flushPending();
    stageLines.push(line);
  }
  flushPending();

  const deduped = collapseDuplicateRuns(stageLines);
  const text = deduped.join('\n').trim();
  const filteredLength = text.length;
  const removedBytes = Math.max(0, rawLength - filteredLength);
  const removedLines = Math.max(0, originalLineCount - (text ? deduped.length : 0));

  const significant =
    removedBytes >= 200 ||
    (rawLength >= 100 && removedBytes / rawLength >= 0.15) ||
    removedLines >= 5;

  return {
    text,
    rawLength,
    filteredLength,
    removedBytes,
    removedLines,
    significant,
  };
}

/**
 * Persist full raw shell output to overflowDir when filtering removed significant noise.
 * Returns the saved file path, or null if writing failed.
 */
export async function saveRawShellOutput(raw: string, overflowDir: string): Promise<string | null> {
  try {
    await fs.mkdir(overflowDir, { recursive: true });
    rawOutputSeq = (rawOutputSeq + 1) % 100_000;
    const filePath = path.join(overflowDir, `cmd_raw_${Date.now()}_${rawOutputSeq}.log`);
    await fs.writeFile(filePath, raw, 'utf8');
    return filePath;
  } catch {
    return null;
  }
}
