import fs from 'node:fs';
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

/** The real path, following links; for a path that doesn't exist yet, its nearest existing parent is followed. */
function realPathOfExisting(target: string): string {
  const missing: string[] = [];
  let current = target;
  let links = 0;
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing);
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

/**
 * Resolves a relative or absolute path strictly within `workspacePath` so local
 * models cannot accidentally read or mutate files outside the active repository.
 */
export function resolveWorkspacePath(workspacePath: string, inputPath: string): {
  absPath: string;
  relPath: string;
} {
  const root = path.resolve(workspacePath);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);

  const rel = path.relative(root, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${inputPath}" escapes the active workspace boundary (${root}).`);
  }
  // A link inside the folder (a cloned repository can bring one) must not lead out of it
  const realRel = path.relative(realPathOfExisting(root), realPathOfExisting(candidate));
  if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error(`Path "${inputPath}" is a link that leaves the active workspace boundary (${root}).`);
  }
  return {
    absPath: candidate,
    relPath: rel || '.',
  };
}
