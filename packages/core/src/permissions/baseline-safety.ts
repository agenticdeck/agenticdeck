import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLocalCodeHome } from '../config/paths.js';
import type { PermissionRule } from '../types/index.js';

export interface BaselineSafetyOptions {
  /** When false, baseline safety rules are disabled. Defaults to true. */
  enabled?: boolean;
  /** Override user home directory (for tests). */
  homeDir?: string;
  /** Override LOCAL_CODE_HOME directory (for tests). */
  localCodeHome?: string;
  /** Override platform path comparison rules (for tests). */
  platform?: NodeJS.Platform;
}

export interface BaselineSafetyRuleInfo {
  id: string;
  kind: 'path' | 'command';
  pattern: string;
  reason: string;
}

export const BASELINE_SAFETY_RULES: readonly BaselineSafetyRuleInfo[] = [
  { id: 'baseline:path:ssh', kind: 'path', pattern: '~/.ssh/**', reason: 'SSH keys and config are protected by baseline safety.' },
  { id: 'baseline:path:aws', kind: 'path', pattern: '~/.aws/**', reason: 'AWS credentials and config are protected by baseline safety.' },
  { id: 'baseline:path:gnupg', kind: 'path', pattern: '~/.gnupg/**', reason: 'GnuPG keys are protected by baseline safety.' },
  { id: 'baseline:path:gh-config', kind: 'path', pattern: '~/.config/gh/**', reason: 'GitHub CLI credentials are protected by baseline safety.' },
  { id: 'baseline:path:local-code-home', kind: 'path', pattern: 'LOCAL_CODE_HOME/**', reason: 'AgenticDeck data directory outside the workspace is protected by baseline safety.' },
  { id: 'baseline:path:git-hooks', kind: 'path', pattern: '.git/hooks/**', reason: 'Repository git hooks are protected by baseline safety.' },
  { id: 'baseline:cmd:rm-root', kind: 'command', pattern: 'rm -rf /', reason: 'Recursive deletion of filesystem root is blocked by baseline safety.' },
  { id: 'baseline:cmd:rm-home', kind: 'command', pattern: 'rm -rf ~', reason: 'Recursive deletion of the user home directory is blocked by baseline safety.' },
  { id: 'baseline:cmd:git-force-push-main', kind: 'command', pattern: 'git push --force main/master', reason: 'Force-pushing to main or master is blocked by baseline safety.' },
  { id: 'baseline:cmd:pipe-to-shell', kind: 'command', pattern: 'curl/wget ... | sh', reason: 'Piping remote downloads directly into a shell is blocked by baseline safety.' },
  { id: 'baseline:cmd:raw-disk-write', kind: 'command', pattern: 'dd of=/dev/...', reason: 'Raw writes to device nodes are blocked by baseline safety.' },
] as const;

function makeRule(id: string, kind: 'path' | 'command', pattern: string): PermissionRule {
  return { id, kind, pattern, action: 'deny', createdAt: 0 };
}

function normalizeCompare(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const c = normalizeCompare(candidate, platform);
  const r = normalizeCompare(root, platform);
  if (c === r) return true;
  const prefix = r === '/' ? '/' : `${r}/`;
  return c.startsWith(prefix);
}

function expandTilde(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

const realpathNativeSync = (target: string): string =>
  fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);

function realPathOfExisting(target: string): string {
  const missing: string[] = [];
  let current = target;
  let links = 0;
  for (;;) {
    try {
      return path.join(realpathNativeSync(current), ...missing);
    } catch {
      let link: string | null = null;
      try {
        link = fs.readlinkSync(current);
      } catch {
        link = null;
      }
      if (link !== null) {
        if (++links > 40) return target;
        current = path.resolve(path.dirname(current), link);
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) return target;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isGitHooksPath(candidate: string, workspacePath: string, platform: NodeJS.Platform): boolean {
  const normalized = candidate.replace(/\\/g, '/');
  if (/(?:^|\/)\.git\/hooks(?:\/|$)/i.test(normalized)) {
    return true;
  }
  // Check worktree gitdir/commondir hooks if workspace `.git` is a gitdir pointer file
  const dotGit = path.join(workspacePath, '.git');
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (match?.[1]) {
        const gitDir = path.resolve(workspacePath, match[1].trim());
        if (isSameOrInside(candidate, path.join(gitDir, 'hooks'), platform)) return true;
        try {
          const commonRel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
          if (commonRel) {
            const commonDir = path.resolve(gitDir, commonRel);
            if (isSameOrInside(candidate, path.join(commonDir, 'hooks'), platform)) return true;
          }
        } catch {
          // No commondir file
        }
      }
    }
  } catch {
    // Workspace may not be a git repo
  }
  return false;
}

function getHostSecretDirs(homeDir: string): Array<{ id: string; pattern: string; dir: string }> {
  return [
    { id: 'baseline:path:ssh', pattern: '~/.ssh/**', dir: path.join(homeDir, '.ssh') },
    { id: 'baseline:path:aws', pattern: '~/.aws/**', dir: path.join(homeDir, '.aws') },
    { id: 'baseline:path:gnupg', pattern: '~/.gnupg/**', dir: path.join(homeDir, '.gnupg') },
    { id: 'baseline:path:gh-config', pattern: '~/.config/gh/**', dir: path.join(homeDir, '.config', 'gh') },
  ];
}

function getAppDataRoots(homeDir: string, localCodeHome: string, platform: NodeJS.Platform): string[] {
  const defaultDotLocalCode = path.join(homeDir, '.local_code');
  const roots = [localCodeHome];
  if (normalizeCompare(defaultDotLocalCode, platform) !== normalizeCompare(localCodeHome, platform)) {
    roots.push(defaultDotLocalCode);
  }
  return roots;
}

function isFilesystemRoot(p: string, platform: NodeJS.Platform): boolean {
  const normalized = normalizeCompare(p, platform);
  if (normalized === '/') return true;
  if (platform === 'win32' && /^[a-z]:$/.test(normalized)) return true;
  return false;
}

function isAbsoluteForPlatform(p: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? path.win32.isAbsolute(p) : path.isAbsolute(p);
}

/**
 * Checks whether `inputPath` targets a built-in sensitive host path or repo hook directory.
 * Returns the matching deny PermissionRule, or null if allowed by baseline safety.
 */
export function matchBaselinePathDeny(
  inputPath: string,
  workspacePath: string,
  options: BaselineSafetyOptions = {}
): PermissionRule | null {
  if (options.enabled === false) return null;
  const trimmed = inputPath.trim();
  if (!trimmed) return null;

  const platform = options.platform ?? process.platform;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const localCodeHome = path.resolve(options.localCodeHome ?? getLocalCodeHome());
  const resolvedWorkspace = path.resolve(workspacePath);
  const realWorkspace = realPathOfExisting(resolvedWorkspace);

  const expanded = expandTilde(trimmed, homeDir);
  const lexicalAbs = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(resolvedWorkspace, expanded);
  const realAbs = realPathOfExisting(lexicalAbs);

  const candidates = lexicalAbs === realAbs ? [lexicalAbs] : [lexicalAbs, realAbs];

  // 1. Sensitive repo hooks (.git/hooks/**) — denied anywhere, including inside the workspace
  for (const candidate of candidates) {
    if (isGitHooksPath(candidate, resolvedWorkspace, platform)) {
      return makeRule('baseline:path:git-hooks', 'path', '.git/hooks/**');
    }
  }

  // 2. Sensitive host credential directories (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh)
  const hostSecretDirs = getHostSecretDirs(homeDir);

  for (const secret of hostSecretDirs) {
    const realSecret = realPathOfExisting(secret.dir);
    for (const candidate of candidates) {
      if (isSameOrInside(candidate, secret.dir, platform) || isSameOrInside(candidate, realSecret, platform)) {
        return makeRule(secret.id, 'path', secret.pattern);
      }
    }
  }

  // 3. LOCAL_CODE_HOME/** (and ~/.local_code/**) outside the active workspace.
  // Worktree chats live under <LOCAL_CODE_HOME>/worktrees/<ws>/<sess>, so paths strictly inside
  // the active workspace are allowed while everything else in LOCAL_CODE_HOME is denied.
  const appDataRoots = getAppDataRoots(homeDir, localCodeHome, platform);
  for (const candidate of candidates) {
    const insideWorkspace =
      isSameOrInside(candidate, resolvedWorkspace, platform) ||
      isSameOrInside(candidate, realWorkspace, platform);
    if (insideWorkspace) continue;
    for (const dataRoot of appDataRoots) {
      const realDataRoot = realPathOfExisting(dataRoot);
      if (isSameOrInside(candidate, dataRoot, platform) || isSameOrInside(candidate, realDataRoot, platform)) {
        return makeRule('baseline:path:local-code-home', 'path', 'LOCAL_CODE_HOME/**');
      }
    }
  }

  return null;
}

/**
 * Validates a single read-only tool folder path for the OS sandbox.
 * Refuses relative paths, missing/non-directory paths, filesystem root, the home folder itself,
 * the app's data folder, and baseline-safety sensitive paths — including through symlinks and
 * when the chosen folder contains one of those protected locations.
 */
export function validateSandboxExtraReadOnlyPath(
  rawPath: string,
  options: Omit<BaselineSafetyOptions, 'enabled'> = {}
): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: 'Folder path cannot be empty.' };
  }

  const platform = options.platform ?? process.platform;
  if (!isAbsoluteForPlatform(trimmed, platform)) {
    return { ok: false, error: `Read-only tool folder "${trimmed}" must be an absolute path.` };
  }

  const resolved = path.resolve(trimmed);
  let realPath: string;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { ok: false, error: `Read-only tool folder "${trimmed}" is not a directory.` };
    }
    realPath = realpathNativeSync(resolved);
  } catch {
    return { ok: false, error: `Read-only tool folder "${trimmed}" does not exist or cannot be accessed.` };
  }

  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const realHomeDir = realPathOfExisting(homeDir);
  const localCodeHome = path.resolve(options.localCodeHome ?? getLocalCodeHome());
  const candidates = resolved === realPath ? [resolved] : [resolved, realPath];

  // 1. Filesystem root
  for (const candidate of candidates) {
    if (isFilesystemRoot(candidate, platform)) {
      return { ok: false, error: `Read-only tool folder "${trimmed}" cannot be the filesystem root.` };
    }
  }

  // 2. Home folder itself
  const normHome = normalizeCompare(homeDir, platform);
  const normRealHome = normalizeCompare(realHomeDir, platform);
  for (const candidate of candidates) {
    const norm = normalizeCompare(candidate, platform);
    if (norm === normHome || norm === normRealHome) {
      return {
        ok: false,
        error: `Read-only tool folder "${trimmed}" cannot be the home folder itself. Pick a specific tool subfolder instead.`,
      };
    }
  }

  // 3. App data folder (exact, inside, or contains)
  for (const dataRoot of getAppDataRoots(homeDir, localCodeHome, platform)) {
    const realDataRoot = realPathOfExisting(dataRoot);
    const dataTargets = dataRoot === realDataRoot ? [dataRoot] : [dataRoot, realDataRoot];
    for (const candidate of candidates) {
      for (const target of dataTargets) {
        if (isSameOrInside(candidate, target, platform)) {
          return {
            ok: false,
            error: `Read-only tool folder "${trimmed}" cannot be inside the AgenticDeck data folder.`,
          };
        }
        if (isSameOrInside(target, candidate, platform)) {
          return {
            ok: false,
            error: `Read-only tool folder "${trimmed}" cannot contain the AgenticDeck data folder.`,
          };
        }
      }
    }
  }

  // 4. Sensitive host directories from baseline safety (exact, inside, or contains)
  for (const secret of getHostSecretDirs(homeDir)) {
    const realSecret = realPathOfExisting(secret.dir);
    const secretTargets = secret.dir === realSecret ? [secret.dir] : [secret.dir, realSecret];
    for (const candidate of candidates) {
      for (const target of secretTargets) {
        if (isSameOrInside(candidate, target, platform)) {
          return {
            ok: false,
            error: `Read-only tool folder "${trimmed}" is protected by baseline safety (${secret.pattern}).`,
          };
        }
        if (isSameOrInside(target, candidate, platform)) {
          return {
            ok: false,
            error: `Read-only tool folder "${trimmed}" cannot contain the sensitive folder ${secret.pattern}.`,
          };
        }
      }
    }
  }

  // 5. Repository git hooks directory
  for (const candidate of candidates) {
    const normalized = candidate.replace(/\\/g, '/');
    if (/(?:^|\/)\.git\/hooks(?:\/|$)/i.test(normalized)) {
      return {
        ok: false,
        error: `Read-only tool folder "${trimmed}" is protected by baseline safety (.git/hooks/**).`,
      };
    }
  }

  return { ok: true, path: resolved };
}

/**
 * Validates and deduplicates an array of read-only tool folder paths for the OS sandbox.
 */
export function validateSandboxExtraReadOnlyPaths(
  rawPaths: unknown,
  options: Omit<BaselineSafetyOptions, 'enabled'> = {}
): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (!Array.isArray(rawPaths)) {
    return { ok: false, error: 'sandboxExtraReadOnlyPaths must be an array of folder paths.' };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawPaths) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'Each read-only tool folder must be a string path.' };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    const res = validateSandboxExtraReadOnlyPath(trimmed, options);
    if (!res.ok) return res;
    if (seen.has(res.path)) continue;
    seen.add(res.path);
    out.push(res.path);
  }
  return { ok: true, paths: out };
}

/**
 * Throws an actionable error if `inputPath` violates baseline sensitive-path protection.
 */
export function assertSafeWorkspacePath(
  inputPath: string,
  workspacePath: string,
  options: BaselineSafetyOptions = {}
): void {
  const denied = matchBaselinePathDeny(inputPath, workspacePath, options);
  if (denied) {
    throw new Error(
      `Blocked by baseline safety rule (${denied.id}: deny path "${denied.pattern}") for "${inputPath}".`
    );
  }
}

/** Splits a shell command into pipeline/statement segments on `;`, `&&`, `||`, or newlines outside quotes. */
function splitShellStatements(command: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (current.trim()) out.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Splits a single statement into pipeline stages on unquoted `|`. */
function splitPipeline(statement: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Simple shell tokenizer preserving quotes stripped for argument inspection. */
function tokenizeSimpleCommand(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Strips leading env assignments and wrapper prefixes (`sudo`, `env`, `command`, `nohup`, `nice`). */
function unwrapCommandTokens(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    // Leading VAR=value assignment
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    const base = path.posix.basename(tok);
    if (base === 'sudo' || base === 'env' || base === 'command' || base === 'nohup' || base === 'nice' || base === 'time') {
      i++;
      // Skip wrapper flags like `sudo -u root` or `sudo -E`
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i++;
        if (base === 'sudo' && (flag === '-u' || flag === '-g' || flag === '-C' || flag === '-p')) {
          i++;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function isProtectedMainRef(arg: string): boolean {
  const cleaned = arg.replace(/^\+/, '');
  if (cleaned === 'main' || cleaned === 'master') return true;
  if (cleaned === 'refs/heads/main' || cleaned === 'refs/heads/master') return true;
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx !== -1) {
    const dst = cleaned.slice(colonIdx + 1);
    if (dst === 'main' || dst === 'master' || dst === 'refs/heads/main' || dst === 'refs/heads/master') {
      return true;
    }
  }
  return false;
}

function checkRmCommand(tokens: string[]): PermissionRule | null {
  let recursive = false;
  let force = false;
  let pastDoubleDash = false;
  const targets: string[] = [];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!pastDoubleDash && tok === '--') {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && tok.startsWith('--')) {
      if (tok === '--recursive') recursive = true;
      else if (tok === '--force') force = true;
      continue;
    }
    if (!pastDoubleDash && tok.startsWith('-') && tok.length > 1) {
      const flags = tok.slice(1);
      if (flags.includes('r') || flags.includes('R')) recursive = true;
      if (flags.includes('f')) force = true;
      continue;
    }
    targets.push(tok);
  }

  if (!recursive || !force) return null;

  for (const target of targets) {
    const t = target.trim();
    if (t === '/' || t === '/*' || /^\/+$/.test(t) || /^\/+\*$/.test(t)) {
      return makeRule('baseline:cmd:rm-root', 'command', 'rm -rf /');
    }
    if (
      t === '~' ||
      t === '~/' ||
      t === '~/*' ||
      t === '$HOME' ||
      t === '$HOME/' ||
      t === '$HOME/*' ||
      t === '${HOME}' ||
      t === '${HOME}/' ||
      t === '${HOME}/*'
    ) {
      return makeRule('baseline:cmd:rm-home', 'command', 'rm -rf ~');
    }
  }
  return null;
}

function checkGitForcePushMain(tokens: string[]): PermissionRule | null {
  // Skip global git flags before subcommand
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith('-')) {
    const flag = tokens[i]!;
    i++;
    if (flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree') {
      i++;
    }
  }
  if (tokens[i] !== 'push') return null;

  let isForce = false;
  let targetsMain = false;
  const positional: string[] = [];

  for (let j = i + 1; j < tokens.length; j++) {
    const tok = tokens[j]!;
    if (tok === '--force' || tok === '--force-with-lease' || tok.startsWith('--force-with-lease=')) {
      isForce = true;
      continue;
    }
    if (tok.startsWith('-') && !tok.startsWith('--') && tok.slice(1).includes('f')) {
      isForce = true;
      continue;
    }
    if (tok.startsWith('-')) {
      // Flags that take a separate value
      if (tok === '-o' || tok === '--push-option' || tok === '--repo' || tok === '--receive-pack' || tok === '--exec') {
        j++;
      }
      continue;
    }
    positional.push(tok);
  }

  for (const arg of positional) {
    if (arg.startsWith('+') && isProtectedMainRef(arg)) {
      isForce = true;
      targetsMain = true;
    } else if (isProtectedMainRef(arg)) {
      targetsMain = true;
    }
  }

  if (isForce && targetsMain) {
    return makeRule('baseline:cmd:git-force-push-main', 'command', 'git push --force main/master');
  }
  return null;
}

const SAFE_DEV_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

function isUnsafeDevPath(devPath: string): boolean {
  if (!devPath.startsWith('/dev/')) return false;
  if (SAFE_DEV_TARGETS.has(devPath)) return false;
  if (devPath.startsWith('/dev/fd/')) return false;
  return true;
}

function checkRawDiskWrite(tokens: string[], rawSegment: string): PermissionRule | null {
  const cmd = path.posix.basename(tokens[0] ?? '');
  if (cmd === 'dd') {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.startsWith('of=')) {
        const target = tok.slice(3);
        if (isUnsafeDevPath(target)) {
          return makeRule('baseline:cmd:raw-disk-write', 'command', 'dd of=/dev/...');
        }
      }
    }
  }
  // Direct redirection to raw block devices (e.g. `> /dev/sda`, `> /dev/nvme0n1`, `> /dev/disk0`)
  if (/(?:^|[\s0-9])>>?\s*\/dev\/(?:sd[a-z]\d*|hd[a-z]\d*|vd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|mmcblk\d+(?:p\d+)?|disk\d+(?:s\d+)?|rdisk\d+(?:s\d+)?)\b/.test(rawSegment)) {
    return makeRule('baseline:cmd:raw-disk-write', 'command', 'dd of=/dev/...');
  }
  return null;
}

function isShellInterpreter(binary: string): boolean {
  const base = path.posix.basename(binary);
  return base === 'sh' || base === 'bash' || base === 'zsh' || base === 'dash' || base === 'ksh' || base === 'ash';
}

function checkPipelineDownloadToShell(stages: string[]): PermissionRule | null {
  if (stages.length < 2) return null;
  let sawDownload = false;
  for (const stage of stages) {
    const tokens = unwrapCommandTokens(tokenizeSimpleCommand(stage));
    if (tokens.length === 0) continue;
    const base = path.posix.basename(tokens[0]!);
    if (base === 'curl' || base === 'wget') {
      sawDownload = true;
    } else if (sawDownload && isShellInterpreter(tokens[0]!)) {
      return makeRule('baseline:cmd:pipe-to-shell', 'command', 'curl/wget ... | sh');
    }
  }
  return null;
}

/**
 * Checks whether a shell command matches any built-in high-risk baseline deny pattern.
 * Returns the matching deny PermissionRule, or null if allowed by baseline safety.
 */
export function matchBaselineCommandDeny(
  command: string,
  options: BaselineSafetyOptions = {}
): PermissionRule | null {
  if (options.enabled === false) return null;
  const trimmed = command.trim();
  if (!trimmed) return null;

  for (const statement of splitShellStatements(trimmed)) {
    const stages = splitPipeline(statement);
    const pipeHit = checkPipelineDownloadToShell(stages);
    if (pipeHit) return pipeHit;

    for (const stage of stages) {
      const tokens = unwrapCommandTokens(tokenizeSimpleCommand(stage));
      if (tokens.length === 0) continue;
      const base = path.posix.basename(tokens[0]!);
      if (base === 'rm') {
        const hit = checkRmCommand(tokens);
        if (hit) return hit;
      } else if (base === 'git') {
        const hit = checkGitForcePushMain(tokens);
        if (hit) return hit;
      }
      const diskHit = checkRawDiskWrite(tokens, stage);
      if (diskHit) return diskHit;
    }
  }

  return null;
}

/**
 * Returns Claude Code `--disallowedTools` specs for expressible baseline safety deny rules.
 */
export function claudeBaselineDisallowedTools(options: BaselineSafetyOptions = {}): string[] {
  if (options.enabled === false) return [];
  const specs: string[] = [
    // Repo hooks
    'Read(./.git/hooks/**)',
    'Edit(./.git/hooks/**)',
    'Write(./.git/hooks/**)',
    // Sensitive host paths
    'Read(~/.ssh/**)',
    'Edit(~/.ssh/**)',
    'Write(~/.ssh/**)',
    'Read(~/.aws/**)',
    'Edit(~/.aws/**)',
    'Write(~/.aws/**)',
    'Read(~/.gnupg/**)',
    'Edit(~/.gnupg/**)',
    'Write(~/.gnupg/**)',
    'Read(~/.config/gh/**)',
    'Edit(~/.config/gh/**)',
    'Write(~/.config/gh/**)',
    // Expressible destructive commands
    'Bash(rm -rf /:*)',
    'Bash(rm -rf /)',
    'Bash(rm -fr /:*)',
    'Bash(rm -fr /)',
    'Bash(rm -rf ~:*)',
    'Bash(rm -rf ~)',
    'Bash(rm -fr ~:*)',
    'Bash(rm -fr ~)',
    'Bash(git push --force origin main:*)',
    'Bash(git push --force origin main)',
    'Bash(git push -f origin main:*)',
    'Bash(git push -f origin main)',
    'Bash(git push --force origin master:*)',
    'Bash(git push --force origin master)',
    'Bash(git push -f origin master:*)',
    'Bash(git push -f origin master)',
    'Bash(dd of=/dev/:*)',
  ];
  return specs;
}
