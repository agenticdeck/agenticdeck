import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import type { CliCompatStatus, CliCompatVersionState, UpdatableCli } from '../types/index.js';
import { stripAnsi } from './cli-auth-manager.js';
import { compareCliVersions, parseCliVersion } from './cli-updates.js';

/**
 * Last CLI version AgenticDeck was manually tested against, plus a non-blocking
 * `--help` check for the flags and subcommands AgenticDeck passes.
 *
 * Never sends a prompt or uses quota. Notices never block a chat.
 * See `docs/CLI_COMPAT.md` for how to update a tested version.
 */

const execFileAsync = promisify(execFile);

export const CLI_COMPAT_TIMEOUT_MS = 10_000;

/** Last verified version for each agent CLI (`null` means "not set yet"). */
export const CLI_TESTED_VERSIONS: Record<UpdatableCli, string | null> = {
  // Verified on Steam Deck (`claude --version` + `--help` check).
  'claude-code': '2.1.358',
  // Verified on Steam Deck (`agy --version` + `--help` check).
  antigravity: '1.6.6',
  // Not recorded yet in `docs/CODEX_LIVE_TEST.md` and not installed on Steam Deck.
  codex: null,
};

export interface CliFlagRequirement {
  /** Flag (e.g. `--model`, `-p`) or subcommand (e.g. `status`, `exec`). */
  arg: string;
  /** Whether to look for an option flag or a subcommand name. */
  kind: 'flag' | 'subcommand';
  /** Known to work even when hidden from `--help` (recorded as "not listed in help"). */
  hiddenFromHelp?: boolean;
}

export interface CliHelpGroup {
  /** Subcommand path before `--help` (e.g. `[]`, `['auth']`, `['exec']`). */
  subcommand: string[];
  requirements: CliFlagRequirement[];
}

/**
 * Single source of truth for flags and subcommands AgenticDeck passes to each CLI.
 * Covers `claude-code-runner.ts`, `antigravity-runner.ts`, `codex-runner.ts`,
 * `codex-app-server-client.ts`, `side-question.ts` and agent flags in `cli-terminal.ts`.
 */
export const CLI_REQUIRED_FLAGS: Record<UpdatableCli, CliHelpGroup[]> = {
  'claude-code': [
    {
      subcommand: [],
      requirements: [
        { arg: '-p', kind: 'flag' },
        { arg: '--input-format', kind: 'flag' },
        { arg: '--output-format', kind: 'flag' },
        { arg: '--verbose', kind: 'flag' },
        { arg: '--include-partial-messages', kind: 'flag' },
        { arg: '--resume', kind: 'flag' },
        { arg: '--model', kind: 'flag' },
        { arg: '--effort', kind: 'flag' },
        { arg: '--add-dir', kind: 'flag' },
        { arg: '--disallowedTools', kind: 'flag' },
        { arg: '--strict-mcp-config', kind: 'flag' },
        { arg: '--permission-mode', kind: 'flag' },
        // In Claude Code 2.1.358 `--permission-prompt-tool` is mentioned in `--permission-prompts`'s
        // description rather than listed as its own option line.
        { arg: '--permission-prompt-tool', kind: 'flag', hiddenFromHelp: true },
        { arg: '--dangerously-skip-permissions', kind: 'flag' },
        { arg: '--no-session-persistence', kind: 'flag' },
        { arg: '--tools', kind: 'flag' },
        { arg: '--disable-slash-commands', kind: 'flag' },
        { arg: '--fork-session', kind: 'flag' },
        { arg: '--session-id', kind: 'flag' },
      ],
    },
    {
      subcommand: ['auth'],
      requirements: [{ arg: 'status', kind: 'subcommand' }],
    },
    {
      subcommand: ['mcp'],
      requirements: [{ arg: 'list', kind: 'subcommand' }],
    },
  ],
  antigravity: [
    {
      subcommand: [],
      requirements: [
        { arg: '-p', kind: 'flag' },
        { arg: '--output-format', kind: 'flag' },
        { arg: '--conversation', kind: 'flag' },
        { arg: '--add-dir', kind: 'flag' },
        { arg: '--model', kind: 'flag' },
        { arg: '--effort', kind: 'flag' },
        { arg: '--mode', kind: 'flag' },
        { arg: '--sandbox', kind: 'flag' },
        { arg: '--dangerously-skip-permissions', kind: 'flag' },
        { arg: '--disable-slash-commands', kind: 'flag' },
      ],
    },
    {
      subcommand: ['login'],
      requirements: [{ arg: '--status', kind: 'flag' }],
    },
  ],
  codex: [
    {
      subcommand: [],
      requirements: [
        { arg: '-a', kind: 'flag' },
        { arg: '-s', kind: 'flag' },
        { arg: '-c', kind: 'flag' },
        { arg: 'exec', kind: 'subcommand' },
        { arg: 'login', kind: 'subcommand' },
        { arg: 'app-server', kind: 'subcommand' },
        { arg: 'resume', kind: 'subcommand' },
      ],
    },
    {
      subcommand: ['exec'],
      requirements: [
        { arg: '-i', kind: 'flag' },
        { arg: '-c', kind: 'flag' },
        { arg: '--json', kind: 'flag' },
        { arg: '--skip-git-repo-check', kind: 'flag' },
        { arg: '--model', kind: 'flag' },
        { arg: '--effort', kind: 'flag' },
        { arg: '--ephemeral', kind: 'flag' },
        { arg: '--dangerously-bypass-approvals-and-sandbox', kind: 'flag' },
        { arg: 'resume', kind: 'subcommand' },
      ],
    },
    {
      subcommand: ['login'],
      requirements: [{ arg: 'status', kind: 'subcommand' }],
    },
  ],
};

/** Compares an installed CLI version against `testedVersion`. */
export function compareToTestedVersion(
  currentVersion: string | null,
  testedVersion: string | null
): CliCompatVersionState {
  if (!currentVersion || !testedVersion) return 'unknown';
  const parsedCurrent = parseCliVersion(currentVersion);
  const parsedTested = parseCliVersion(testedVersion);
  if (!parsedCurrent || !parsedTested) return 'unknown';
  const diff = compareCliVersions(parsedCurrent, parsedTested);
  if (diff > 0) return 'newer';
  if (diff < 0) return 'older';
  return 'tested';
}

/** Formats a flag or subcommand label for display (e.g. `auth status` or `--model`). */
export function formatRequirementLabel(subcommand: string[], arg: string): string {
  return subcommand.length > 0 ? `${subcommand.join(' ')} ${arg}` : arg;
}

/** Extracts option flags and subcommand names declared in a CLI `--help` output. */
export function parseCliHelp(raw: string): { flags: Set<string>; subcommands: Set<string> } {
  const flags = new Set<string>();
  const subcommands = new Set<string>();
  const text = stripAnsi(raw);
  let inSubcommands = false;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Track help section headers so we don't confuse prose words with subcommands.
    if (/^(?:available\s+)?(?:sub)?commands\s*:/i.test(trimmed)) {
      inSubcommands = true;
      continue;
    }
    if (/^[A-Za-z][A-Za-z0-9 -]*:\s*$/.test(trimmed)) {
      inSubcommands = false;
      continue;
    }

    // Option declaration line (e.g. "  -p, --print   ..." or "  --add-dir <dir>").
    // Requires small indentation (1-6 spaces) so wrapped continuation lines mentioning flags are ignored.
    const flagLine = /^\s{0,6}(-{1,2}[A-Za-z][A-Za-z0-9_-]*(?:\s*,\s*-{1,2}[A-Za-z][A-Za-z0-9_-]*)*)(?=\s|$|=|<|\[)/.exec(
      line
    );
    if (flagLine) {
      for (const part of flagLine[1]!.split(',')) {
        const token = part.trim();
        if (token) flags.add(token);
      }
      continue;
    }

    if (inSubcommands) {
      const cmdMatch = /^\s{1,8}([a-z][a-z0-9_-]*)(?:\s{2,}|\s+\[|\s+<|$)/.exec(line);
      if (cmdMatch) subcommands.add(cmdMatch[1]!);
    }
  }

  return { flags, subcommands };
}

export interface CliCompatCheckResult {
  missingFlags: string[];
  hiddenFlags: string[];
  checkFailed: boolean;
  checkedAt: number;
}

export interface CliCompatDeps {
  /** Runs `<file> ...args` (always ending with `--help`) with a timeout. */
  helpOutput: (file: string, args: string[]) => Promise<string>;
  now: () => number;
  timeoutMs?: number;
}

export async function defaultHelpOutput(file: string, args: string[], timeoutMs = CLI_COMPAT_TIMEOUT_MS): Promise<string> {
  const options = { env: getAugmentedEnv(), timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 };
  const result = /\.(cmd|bat)$/i.test(file)
    ? await execFileAsync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `""${file}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}"`],
        { ...options, windowsVerbatimArguments: true }
      )
    : await execFileAsync(file, args, options);
  return `${String(result.stdout ?? '')}\n${String(result.stderr ?? '')}`;
}

/**
 * Checks a CLI's `--help` output (including subcommand help) against `CLI_REQUIRED_FLAGS`.
 * Never throws: any error or timeout marks `checkFailed: true` and reports zero missing flags.
 */
export async function checkCliFlags(
  provider: UpdatableCli,
  binaryPath: string,
  deps: Pick<CliCompatDeps, 'helpOutput' | 'now'>
): Promise<CliCompatCheckResult> {
  const groups = CLI_REQUIRED_FLAGS[provider];
  const missingFlags: string[] = [];
  const hiddenFlags: string[] = [];

  for (const group of groups) {
    let raw: string;
    try {
      raw = await deps.helpOutput(binaryPath, [...group.subcommand, '--help']);
    } catch {
      return {
        missingFlags: [],
        hiddenFlags: [],
        checkFailed: true,
        checkedAt: deps.now(),
      };
    }
    if (!raw.trim()) {
      return {
        missingFlags: [],
        hiddenFlags: [],
        checkFailed: true,
        checkedAt: deps.now(),
      };
    }
    const parsed = parseCliHelp(raw);
    for (const req of group.requirements) {
      const present = req.kind === 'flag' ? parsed.flags.has(req.arg) : parsed.subcommands.has(req.arg);
      if (present) continue;
      const label = formatRequirementLabel(group.subcommand, req.arg);
      if (req.hiddenFromHelp) hiddenFlags.push(label);
      else missingFlags.push(label);
    }
  }

  return {
    missingFlags,
    hiddenFlags,
    checkFailed: false,
    checkedAt: deps.now(),
  };
}

interface CachedCompatEntry {
  version: string;
  missingFlags: string[];
  hiddenFlags: string[];
  checkedAt: number;
}

type StoredCompatCache = Partial<Record<UpdatableCli, CachedCompatEntry>>;

/**
 * Caches flag-check results per CLI version in `<data>/cache/cli-compat.json`
 * and runs checks in the background without blocking callers.
 */
export class CliCompatCache {
  private cache: StoredCompatCache | null = null;
  private readonly inFlight = new Map<UpdatableCli, { version: string; promise: Promise<void> }>();
  private readonly lastFailed = new Map<UpdatableCli, string>();

  constructor(private readonly onChange: () => void = () => {}) {}

  reset(): void {
    this.cache = null;
    this.lastFailed.clear();
  }

  /** Builds the current status synchronously from cache (and version comparison). */
  status(provider: UpdatableCli, currentVersion: string | null): CliCompatStatus {
    const testedVersion = CLI_TESTED_VERSIONS[provider];
    const versionState = compareToTestedVersion(currentVersion, testedVersion);
    const parsedVersion = currentVersion ? parseCliVersion(currentVersion) : null;
    const cached = parsedVersion ? this.load()[provider] : undefined;
    const cacheMatches = Boolean(cached && parsedVersion && cached.version === parsedVersion);
    const checking = Boolean(parsedVersion && this.inFlight.get(provider)?.version === parsedVersion);
    const checkFailed = Boolean(parsedVersion && this.lastFailed.get(provider) === parsedVersion);

    return {
      testedVersion,
      versionState,
      missingFlags: cacheMatches ? [...cached!.missingFlags] : [],
      hiddenFlags: cacheMatches ? [...cached!.hiddenFlags] : [],
      checking,
      ...(checkFailed ? { checkFailed: true } : {}),
      ...(cacheMatches ? { checkedAt: cached!.checkedAt } : {}),
    };
  }

  /**
   * Starts a background check for `(provider, binaryPath, currentVersion)` if that
   * version has not been checked successfully yet and no check is already running.
   */
  scheduleCheck(
    provider: UpdatableCli,
    binaryPath: string,
    currentVersion: string | null,
    deps: Pick<CliCompatDeps, 'helpOutput' | 'now'>
  ): Promise<void> | null {
    const parsedVersion = currentVersion ? parseCliVersion(currentVersion) : null;
    if (!parsedVersion) return null;

    const cached = this.load()[provider];
    if (cached && cached.version === parsedVersion) return null;

    const running = this.inFlight.get(provider);
    if (running && running.version === parsedVersion) return running.promise;

    const promise = checkCliFlags(provider, binaryPath, deps)
      .then((result) => {
        if (result.checkFailed) {
          this.lastFailed.set(provider, parsedVersion);
          return;
        }
        this.lastFailed.delete(provider);
        this.load()[provider] = {
          version: parsedVersion,
          missingFlags: result.missingFlags,
          hiddenFlags: result.hiddenFlags,
          checkedAt: result.checkedAt,
        };
        this.save();
      })
      .finally(() => {
        if (this.inFlight.get(provider)?.promise === promise) {
          this.inFlight.delete(provider);
        }
        this.onChange();
      });

    this.inFlight.set(provider, { version: parsedVersion, promise });
    return promise;
  }

  private file(): string {
    return path.join(getLocalCodeHome(), 'cache', 'cli-compat.json');
  }

  private load(): StoredCompatCache {
    if (this.cache) return this.cache;
    try {
      const data = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as StoredCompatCache;
      if (data && typeof data === 'object') this.cache = data;
    } catch {
      // No cache yet
    }
    return (this.cache ??= {});
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file()), { recursive: true });
      fs.writeFileSync(this.file(), JSON.stringify(this.load()), 'utf8');
    } catch {
      // The in-memory copy still works
    }
  }
}
