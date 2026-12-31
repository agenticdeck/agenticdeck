import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type {
  EnvHygieneOptions,
  OpenAIToolSchema,
  PlanItem,
  SandboxConfig,
  ToolExecutionResult,
  ToolRiskLevel,
} from '../types/index.js';
import type { GitService } from '../git/git-service.js';
import type { GitHubService } from '../github/github-service.js';
import type { ProcessManager } from '../process/process-manager.js';
import type { LspManager } from '../lsp/manager.js';
import type { SearchHit } from '../search/code-index.js';

export interface ToolContext {
  workspacePath: string;
  sessionId: string;
  turnId: string;
  overflowDir: string;
  signal?: AbortSignal;
  git: GitService;
  github?: GitHubService;
  processes?: ProcessManager;
  getGitHubToken?: () => Promise<string | null>;
  onPlanUpdated?: (plan: PlanItem[]) => void;
  diagnostics?: LspManager;
  /** Search by meaning in this folder; set only when its index is ready. */
  searchCode?: (query: string, signal?: AbortSignal) => Promise<SearchHit[]>;
  /** The folder's check command, run by the `diagnostics` tool. */
  getCheckCommand?: () => string | null;
  /** Runs a subagent for the `task` tool; not set inside a subagent (max depth 1). */
  runSubagent?: (args: Record<string, unknown>, toolCallId: string) => Promise<ToolExecutionResult>;
  /** Set by the loop once a `resolveShellCommand` command passed the rules and the approval gate. */
  approvedCommand?: string;
  /** Whether built-in baseline safety deny rules are active (default: true). */
  baselineSafety?: boolean;
  /** Child-process env secret stripping config (default: enabled for shell tool). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional OS-level sandbox config for shell command execution (default: mode 'off'). */
  sandbox?: SandboxConfig;
}

export interface AgentTool {
  name: string;
  riskLevel: ToolRiskLevel;
  schema: OpenAIToolSchema;
  describeAction: (args: Record<string, unknown>) => string;
  /**
   * For tools that sometimes run a shell command their arguments don't show: returning it gates the
   * call like `run_command` (risk, permission rules, checkpoint).
   */
  resolveShellCommand?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string | null>;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolContext,
    toolCallId: string
  ) => Promise<ToolExecutionResult>;
}

const realpathNativeSync = (target: string): string =>
  fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);

/** The real path, following links; for a path that doesn't exist yet, its nearest existing parent is followed. */
function realPathOfExisting(target: string): string {
  const missing: string[] = [];
  let current = target;
  let links = 0;
  for (;;) {
    try {
      return path.join(realpathNativeSync(current), ...missing);
    } catch {
      // A link to something missing would be created outside by a write
      const link = readLink(current);
      if (link !== null) {
        if (++links > 40) throw new Error(`Too many links in "${target}".`);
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

function readLink(target: string): string | null {
  try {
    return fs.readlinkSync(target);
  } catch {
    return null;
  }
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** True when the tool context has an OS sandbox enabled (`bwrap` or `container`). */
export function isSandboxActive(sandbox?: SandboxConfig): boolean {
  return Boolean(sandbox && sandbox.mode !== 'off');
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolves a relative or absolute path strictly within `workspacePath` so local
 * models cannot accidentally read or mutate files outside the active repository.
 */
export function resolveWorkspacePath(workspacePath: string, inputPath: string): {
  absPath: string;
  relPath: string;
  realPath: string;
} {
  const root = path.resolve(workspacePath);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);

  const realRoot = realPathOfExisting(root);
  const insideLexicalRoot = isInsideRoot(root, candidate);
  if (!insideLexicalRoot && !isInsideRoot(realRoot, candidate)) {
    throw new Error(`Path "${inputPath}" escapes the active workspace boundary (${root}).`);
  }
  // A link inside the folder (a cloned repository can bring one) must not lead out of it
  const realPath = realPathOfExisting(candidate);
  if (!isInsideRoot(realRoot, realPath)) {
    throw new Error(`Path "${inputPath}" is a link that leaves the active workspace boundary (${root}).`);
  }
  const rel = insideLexicalRoot ? path.relative(root, candidate) : path.relative(realRoot, candidate);
  return {
    absPath: candidate,
    relPath: rel || '.',
    realPath,
  };
}

/** Returns true when `inputPath` resolves inside `workspacePath` (including through symlinks). */
export function isPathInsideWorkspace(workspacePath: string, inputPath: string): boolean {
  try {
    resolveWorkspacePath(workspacePath, inputPath);
    return true;
  } catch {
    return false;
  }
}

async function verifyOpenHandleInsideRoot(
  handle: fsPromises.FileHandle,
  realRoot: string,
  targetPath: string,
  inputPath: string
): Promise<void> {
  if (process.platform === 'linux') {
    // /proc/self/fd/<fd> gives the exact kernel-resolved path of the opened fd,
    // catching even parent-directory symlink swaps that raced past resolution.
    const fdReal = await fsPromises.realpath(`/proc/self/fd/${handle.fd}`);
    if (!isInsideRoot(realRoot, fdReal)) {
      throw new Error(`Path "${inputPath}" resolves outside the active workspace boundary (${realRoot}).`);
    }
    return;
  }
  // Non-Linux fallback: re-resolve the path and confirm it matches the opened inode.
  const currentReal = await fsPromises.realpath(targetPath);
  if (!isInsideRoot(realRoot, currentReal)) {
    throw new Error(`Path "${inputPath}" resolves outside the active workspace boundary (${realRoot}).`);
  }
  const [handleStat, pathStat] = await Promise.all([handle.stat(), fsPromises.lstat(currentReal)]);
  if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
    throw new Error(`Path "${inputPath}" changed while opening.`);
  }
}

/**
 * Ensures `inputPath` (a directory inside `workspacePath`) exists, creating one
 * segment at a time from the real workspace root so swapped symlinks cannot create
 * folders outside the workspace.
 */
export async function ensureWorkspaceDir(workspacePath: string, inputPath: string): Promise<string> {
  const { realPath } = resolveWorkspacePath(workspacePath, inputPath);
  const realRoot = realPathOfExisting(path.resolve(workspacePath));
  const rel = path.relative(realRoot, realPath);
  if (!rel || rel === '.') return realRoot;
  let current = realRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, seg);
    try {
      await fsPromises.mkdir(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const segReal = await fsPromises.realpath(current);
    if (!isInsideRoot(realRoot, segReal)) {
      throw new Error(`Path "${inputPath}" resolves outside the active workspace boundary (${realRoot}).`);
    }
    const stat = await fsPromises.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Path "${inputPath}" traversed a symlink or non-directory while creating folders.`);
    }
  }
  return current;
}

/**
 * Opens a regular file strictly inside `workspacePath` for reading using `O_NOFOLLOW`
 * on the resolved real path and post-open handle verification against symlink swaps.
 */
export async function openWorkspaceFileRead(
  workspacePath: string,
  inputPath: string
): Promise<{
  handle: fsPromises.FileHandle;
  absPath: string;
  relPath: string;
  realPath: string;
  stat: fs.Stats;
}> {
  const resolved = resolveWorkspacePath(workspacePath, inputPath);
  const realRoot = realPathOfExisting(path.resolve(workspacePath));
  let handle: fsPromises.FileHandle;
  try {
    handle = await fsPromises.open(resolved.realPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`Path "${inputPath}" is a symlink that leaves or changed outside the workspace boundary (${realRoot}).`);
    }
    throw err;
  }
  try {
    await verifyOpenHandleInsideRoot(handle, realRoot, resolved.realPath, inputPath);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Path "${inputPath}" is not a regular file.`);
    }
    return { handle, ...resolved, stat };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/** Reads a text file strictly inside `workspacePath`, protected against symlink swaps. */
export async function readWorkspaceFile(
  workspacePath: string,
  inputPath: string,
  encoding: BufferEncoding = 'utf8'
): Promise<{ content: string; absPath: string; relPath: string; realPath: string }> {
  const opened = await openWorkspaceFileRead(workspacePath, inputPath);
  try {
    const content = await opened.handle.readFile(encoding);
    return { content, absPath: opened.absPath, relPath: opened.relPath, realPath: opened.realPath };
  } finally {
    await opened.handle.close();
  }
}

/**
 * Writes a text file strictly inside `workspacePath`, creating parent folders safely
 * and opening with `O_NOFOLLOW` (truncating only after verifying the opened fd).
 */
export async function writeWorkspaceFile(
  workspacePath: string,
  inputPath: string,
  content: string,
  encoding: BufferEncoding = 'utf8'
): Promise<{ absPath: string; relPath: string; realPath: string }> {
  const resolved = resolveWorkspacePath(workspacePath, inputPath);
  const realRoot = realPathOfExisting(path.resolve(workspacePath));
  await ensureWorkspaceDir(workspacePath, path.dirname(resolved.realPath));
  // Omit O_TRUNC so a raced parent-dir swap is caught before any existing data is cleared.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW;
  let handle: fsPromises.FileHandle;
  try {
    handle = await fsPromises.open(resolved.realPath, flags, 0o666);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`Path "${inputPath}" is a symlink that leaves or changed outside the workspace boundary (${realRoot}).`);
    }
    throw err;
  }
  try {
    await verifyOpenHandleInsideRoot(handle, realRoot, resolved.realPath, inputPath);
    await handle.truncate(0);
    await handle.writeFile(content, encoding);
    return resolved;
  } finally {
    await handle.close();
  }
}
