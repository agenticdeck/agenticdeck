import type { JobChain, SessionBackend } from '../types';
import { CODEX_READY_HINT, type CodexTransport } from './codex-transport';

/** State logic of the empty chat ("What do you want done?"). */

export const RECENT_CHAIN_LIMIT = 3;

export interface FolderChains {
  running: JobChain[];
  paused: JobChain[];
  finished: JobChain[];
}

/** This folder's chains by state, newest first; only the last few finished ones. */
export function folderChains(chains: JobChain[], workspaceId: string): FolderChains {
  const mine = chains.filter((c) => c.workspaceId === workspaceId).sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    running: mine.filter((c) => c.status === 'queued' || c.status === 'running' || c.status === 'waiting'),
    paused: mine.filter((c) => c.status === 'paused'),
    finished: mine.filter((c) => c.status === 'done' || c.status === 'cancelled').slice(0, RECENT_CHAIN_LIMIT),
  };
}

export const PLAN_AND_RUN_MARKER = 'Goal: ';

/** Composer prefill of "Plan and run": asks for jobs in the shape `job-blocks.ts` reads. */
export const PLAN_AND_RUN_REQUEST = `${PLAN_AND_RUN_MARKER}

Plan this as a numbered list of jobs in the AGENTS.md job chain format, so I can start it with "Run as chain":
- Each job has a bold title on its own line, for example **Job 2: Build the UI (after Job 1; Model: Sonnet, Effort: medium)**, followed directly by one code block with the whole self-contained prompt.
- State each job's prerequisites (waits for: nothing, after Job 1, after Job 1 and 2) and propose a model and effort for it.
- Only let jobs run in parallel when they don't change the same files and don't need each other's result.`;

/** The request with the unsent draft (if any) as its goal. */
export function planAndRunPrompt(draft: string): string {
  if (draft.includes(PLAN_AND_RUN_REQUEST.slice(PLAN_AND_RUN_MARKER.length))) return draft;
  return PLAN_AND_RUN_REQUEST.replace(PLAN_AND_RUN_MARKER, () => PLAN_AND_RUN_MARKER + draft.trim());
}

export interface CliStatus {
  available: boolean;
  authenticated?: boolean | null;
  version?: string | null;
}

export interface AgentStateInput {
  backend: SessionBackend;
  claude: CliStatus;
  codex: CliStatus;
  antigravity: CliStatus;
  codexTransport: CodexTransport;
  /** The locked-login text when Antigravity's sign-in can't be read, else null. */
  antigravityLockedText: string | null;
  local: {
    provider: 'native' | 'openai' | 'lmstudio';
    connected: boolean;
    modelId: string | null;
    mcpCount: number;
    error?: string | null;
    openaiBaseUrl: string;
    lmStudioUrl: string;
  };
}

export interface AgentState {
  /** Small secondary line (agent name and version); null when there is a notice instead. */
  line: string | null;
  /** Tooltip of the line. */
  hint: string | null;
  /** Something the user has to fix first. */
  notice: string | null;
  signIn: { provider: 'claude-code' | 'codex' | 'antigravity'; label: string } | null;
}

const ready = (name: string, version: string | null | undefined, hint: string): AgentState => ({
  line: `${name} · ${version ?? 'detected'}`,
  hint,
  notice: null,
  signIn: null,
});

const blocked = (notice: string, signIn: AgentState['signIn'] = null): AgentState => ({
  line: null,
  hint: null,
  notice,
  signIn,
});

export function agentState(input: AgentStateInput): AgentState {
  const { backend, claude, codex, antigravity, local } = input;
  if (backend === 'codex') {
    if (!codex.available) return blocked('Codex CLI was not found on PATH. Click Setup in the top bar for install instructions.');
    if (codex.authenticated === false) {
      return blocked('Codex CLI is installed, but not signed in yet. Sign in directly inside AgenticDeck — no terminal needed.', {
        provider: 'codex',
        label: 'Sign in to Codex',
      });
    }
    return ready('Codex CLI', codex.version, `Automatic git checkpoints. ${CODEX_READY_HINT[input.codexTransport]}`);
  }
  if (backend === 'claude-code') {
    if (!claude.available) return blocked('Claude Code CLI was not found on PATH. Install Claude Code or switch backends in the top bar.');
    if (claude.authenticated === false) {
      return blocked('Claude Code CLI is installed, but not signed in yet. Sign in directly inside AgenticDeck — no terminal needed.', {
        provider: 'claude-code',
        label: 'Sign in to Claude Code',
      });
    }
    return ready(
      'Claude Code CLI',
      claude.version,
      'Automatic git checkpoints. Your Claude MCP servers (like Blender MCP) are available automatically.'
    );
  }
  if (backend === 'antigravity') {
    if (!antigravity.available) {
      return blocked('Antigravity CLI (agy) was not found on PATH. Click Setup in the top bar for 1-line install instructions.');
    }
    if (input.antigravityLockedText) return blocked(input.antigravityLockedText);
    if (antigravity.authenticated === false) {
      return blocked('Antigravity CLI (agy) is installed, but not signed in yet. Sign in directly inside AgenticDeck — no PowerShell or terminal needed.', {
        provider: 'antigravity',
        label: 'Sign in to Antigravity',
      });
    }
    return ready(
      'Antigravity CLI',
      antigravity.version,
      'Automatic git checkpoints. Ask mode is read-only; switch to Auto-Edit for file edits or Auto-All for commands.'
    );
  }
  if (local.connected) {
    const name =
      local.provider === 'native' ? 'Built-in engine' : local.provider === 'openai' ? 'OpenAI-compatible endpoint' : 'LM Studio';
    const mcp = local.mcpCount > 0 ? ` · ${local.mcpCount} MCP ${local.mcpCount === 1 ? 'server' : 'servers'} active` : '';
    return { line: `${name} · ${local.modelId || 'model ready'}${mcp}`, hint: null, notice: null, signIn: null };
  }
  if (local.provider === 'native') return blocked(local.error ?? 'The built-in engine is not ready. Open Settings → Local models.');
  if (local.provider === 'openai') {
    return blocked(
      `The OpenAI-compatible endpoint at ${local.openaiBaseUrl} didn't answer${local.error ? ` (${local.error})` : ''}. Check the URL and API key in Settings → Local models, or switch to Claude Code or Antigravity CLI.`
    );
  }
  return blocked(
    `LM Studio wasn't detected at ${local.lmStudioUrl}. Start the LM Studio local server, switch to Claude Code or Antigravity CLI, or update the endpoint in Settings.`
  );
}
