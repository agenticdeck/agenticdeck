import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PrChecksStatus } from '@local-code/core';
import {
  askCliSideQuestion,
  CheckpointManager,
  CLAUDE_CODE_MODELS,
  cleanupAllScopes,
  cleanupScopesForPath,
  compactHistory,
  CliAuthManager,
  CredentialStore,
  detectAntigravityCli,
  detectAvailableSandboxes,
  detectClaudeCli,
  isCloudBackend,
  listProviderModels,
  SandboxUnavailableError,
  validateSandboxExtraReadOnlyPaths,
  type CliModelOption,
  type EnvHygieneOptions,
  type ModelInfo,
  type SandboxAvailability,
  type SandboxConfig,
  getLocalCodeHome,
  GitHubService,
  GitService,
  LMStudioClient,
  lspSymbolTools,
  McpManager,
  type McpConnectionContext,
  ProcessManager,
  readProjectMemory,
  runAgentTurn,
  runWorktreeSetup,
  type WorktreeSetupRunResult,
  searchCodeTool,
  LspManager,
  runAntigravityTurn,
  codexEffort,
  detectCodexCli,
  getAntigravityUsage,
  getCodexUsage,
  peekAntigravityUsage,
  resolveSystemPrompt,
  estimateMessagesTokens,
  sideQuestionPrompt,
  sanitizeTurnFailure,
  TurnFailedError,
  CliInstallService,
  CliUpdateService,
  stripThinkingBlocks,
  runClaudeCodeTurn,
  ToolRegistry,
  type AgentEvent,
  type TurnLiveState,
  type ToolCall,
  type LLMMessage,
  type SubagentRun,
  type ApprovalDecision,
  type ActivityEntry,
  type ApprovalRequest,
  type CodexExecTurn,
  type MessageAttachment,
  type MessageImage,
  type StoredMessage,
  mentionAttachments,
  agentCommandNote,
  mentionCliNote,
  resolveMentions,
  sanitizePermissionRules,
  type MentionContext,
  type PermissionRule,
  autoCommitMessage,
  commitAndPushAll,
  filePathKey,
  filesChangedSince,
  listDirtyFiles,
  planTurnCommit,
  TurnFileRegistry,
  type AutoSyncResult,
  type TurnCommitPlan,
  prepareWorkBranch,
  runGit,
  rejectChange,
  type CheckpointInfo,
  type RejectChangeTarget,
  type Session,
  type SessionBackend,
  type TerminalLaunch,
  type OpenCliTerminalOptions,
  type CliHistoryHomes,
  type ThinkingMode,
  type Workspace,
  buildGodotCheckPrompt,
  captureGodotFrames,
  GodotCheckError,
  isGodotProject,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { CodeSearchService } from './code-search-service.js';
import { NativeHelperService } from './native-helper-service.js';
import { NativeModelService } from './native-service.js';
import { SmallJobModels } from './small-job-model.js';
import { VoiceService } from './voice-service.js';
import { DraftStore } from './draft-store.js';
import { TurnQueue, mergeQueuedBatch, queuedBatch, type QueuedTurn } from './turn-queue.js';
import { repoWorkspaceIds } from './repo-group.js';
import { RunSampleRecorder, type UsageSnapshot } from './run-samples.js';
import { buildForecast, type ForecastRun } from './forecast.js';
import {
  CHAIN_WORKTREE_PREFIX,
  JobChainRunner,
  type CreateChainInput,
  type JobChain,
  type TurnSettled,
} from './job-chains.js';
import { planBadgeText } from './chain-plan-link.js';
import {
  ChainDeliveryError,
  pushChainBranch,
  upsertChainPr,
  type ChainPrInput,
  type ChainPrResult,
} from './job-chain-delivery.js';
import { branchAlreadyMerged, mergeWorktreeBranch, type JobMergeResult } from './job-worktree-merge.js';
import { ScheduleRunner } from './schedules.js';
import { runCodexChatTurn } from './codex-turn.js';
import { PendingApprovals } from './pending-approvals.js';
import { TerminalHandoffError, TerminalHandoffs } from './terminal-handoff.js';
import { AuditRecorder } from './audit-recorder.js';
import { ProjectPlanService } from './project-plans.js';
import { CodeReviewService } from './code-review-service.js';
import { ChatSyncService } from './chat-sync.js';
import { buildWorkspaceState } from './git-state.js';
import { APPROVE_PLAN_PROMPT, PLAN_FIRST_NOTE, PlanApprovalError } from './plan-first.js';
import { listAddedCommits } from './project-plan-commits.js';

const MAX_TEXT_PREVIEW_BYTES = 48 * 1024;
const TEXT_MIME_PREFIXES = ['text/', 'application/json', 'application/xml', 'application/javascript', 'application/typescript'];
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.env', '.log', '.csv',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.gd', '.tscn', '.tres', '.godot',
  '.gdshader', '.glsl', '.hlsl', '.shader', '.cs', '.cpp', '.c', '.h', '.hpp', '.rs', '.go',
  '.java', '.kt', '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.html', '.css',
  '.scss', '.svg', '.xml', '.sql', '.graphql', '.dockerfile',
]);

function isLikelyTextFile(name: string, mimeType: string, buf: Buffer): boolean {
  const lowerMime = (mimeType || '').toLowerCase();
  const ext = path.extname(name).toLowerCase();
  const matchesHint =
    TEXT_MIME_PREFIXES.some((p) => lowerMime.startsWith(p)) || TEXT_EXTENSIONS.has(ext);
  if (!matchesHint) return false;
  // Reject buffers containing NUL bytes
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

const CLI_HISTORY_MAX_CHARS = 24_000;
/** Longest `/btw` answer of a local model. */
const SIDE_ANSWER_TOKENS = 1500;

export const BACKEND_LABELS: Record<SessionBackend, string> = {
  lmstudio: 'Local model',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

/** Effort for backends that only know none/low/medium/high (xhigh and max are Claude-only). */
function cappedEffort(mode: ThinkingMode | undefined): 'none' | 'low' | 'medium' | 'high' | undefined {
  if (!mode || mode === 'default') return undefined;
  return mode === 'xhigh' || mode === 'max' ? 'high' : mode;
}


/**
 * Context for an agent taking over a chat from another one: which agent ran
 * before, and the current git state, so it can see half-finished work.
 */
export async function buildHandoffNote(from: SessionBackend, cwd: string): Promise<string> {
  const parts = [
    `[Handover] Earlier turns in this chat were handled by ${BACKEND_LABELS[from]}, and you are taking over now.`,
    'It may have stopped mid-task (for example at a usage limit), so its changes can be unfinished or uncommitted.',
    "Check the workspace state below (and `git diff` if needed) before changing anything; don't redo finished work.",
  ];
  const state = await buildWorkspaceState(cwd);
  if (state) parts.push(state);
  return parts.join('\n');
}


/**
 * When a CLI chat has local history but no native CLI session (e.g. after a
 * message was edited, retried or deleted), replay the transcript as context.
 * `commandNote` (see `agentCommandNote`) is only added when something precedes the prompt.
 */
export function withCliHistory(
  history: StoredMessage[],
  cliSessionId: string | null | undefined,
  prompt: string,
  handoffNote = '',
  commandNote = ''
): string {
  const noted = commandNote ? `${commandNote}\n\n${prompt}` : prompt;
  const withNote = handoffNote ? `${handoffNote}\n\n${noted}` : prompt;
  if (cliSessionId) return withNote;
  const lines: string[] = [];
  for (const m of history) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const text = m.content.trim();
    if (!text) continue;
    lines.push(`${m.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  if (lines.length === 0) return withNote;
  let transcript = lines.join('\n\n');
  if (transcript.length > CLI_HISTORY_MAX_CHARS) {
    transcript = '[earlier messages omitted]\n' + transcript.slice(-CLI_HISTORY_MAX_CHARS);
  }
  return [
    'Earlier conversation in this chat:',
    '<conversation>',
    transcript,
    '</conversation>',
    '',
    handoffNote ? withNote : noted,
  ].join('\n');
}

function sanitizeAttachmentFilename(name: string): string {
  const base = path.basename(name || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 80) || 'attachment';
}

interface ActiveRun {
  turnId: string;
  controller: AbortController;
  /** A code review or plan turn: nothing is written, so it takes no part in file tracking or auto-push. */
  readOnly?: boolean;
  /** A read-only turn because the chat's Plan first switch was on. */
  planTurn?: boolean;
  /** Model this turn was asked to use instead of the chat's (local model). */
  modelId?: string;
  /** Set by startRun. */
  startedAt?: number;
  /** What the turn is doing now, kept up to date from its events (restored when a window reopens the chat). */
  live?: LiveRunState;
  /** Last event of the turn, for the "No output for N min" notice. */
  lastOutputAt?: number;
  /** A reply with text was stored; a turn can't complete without one. */
  replied?: boolean;
  /** Its `turn_complete` / `turn_error` was sent; later ones are dropped. */
  ended?: boolean;
  /** It ended before the agent started, so there is nothing to commit or push. */
  skipSync?: boolean;
}

type TurnEndEvent = Extract<AgentEvent, { type: 'turn_complete' | 'turn_error' }>;

interface LiveRunState {
  phase: NonNullable<TurnLiveState['phase']>;
  loadingModel?: NonNullable<TurnLiveState['loadingModel']>;
  tools: Map<string, { toolCall: ToolCall; startedAt: number; subagent?: SubagentRun }>;
  text: string;
  thinking: string;
  outputTokens: number;
}

/** Longest a chat turn waits for the built-in engine to load its model (the engine itself gives up after 15 min). */
const MODEL_LOAD_TIMEOUT_MS = 16 * 60_000;

/** A chat turn in progress, whatever agent runs it. */
export interface RunningTurn {
  sessionId: string;
  title: string;
  backend: SessionBackend;
  /** Set when the entry is (or belongs to) a running job chain. */
  chainId?: string;
}

export type EventListener = (event: AgentEvent) => void;

export class WorkspaceTrustError extends Error {
  readonly status = 403 as const;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceTrustError';
  }
}

export class SessionManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  /** How long a turn waits for a model load before it fails with turn_error (tests lower it). */
  modelLoadTimeoutMs = MODEL_LOAD_TIMEOUT_MS;
  /** How long a stopped turn waits for its agent to wind down before it ends without it (tests lower it). */
  abortGraceMs = 15_000;
  private readonly pendingApprovals = new PendingApprovals();
  private readonly listeners = new Set<EventListener>();
  /** Approvals each running chat is waiting on (approvalId → tool name), from the approval events. */
  private readonly waitingApprovals = new Map<string, Map<string, string>>();
  /** Outcome recorded from turn_complete / turn_error so endRun can broadcast it on session_status. */
  private readonly turnOutcomes = new Map<string, 'completed' | 'aborted' | 'max_steps' | 'error'>();
  readonly git = new GitService();
  readonly checkpoints = new CheckpointManager();
  readonly processes = new ProcessManager();
  /** Language servers for the local loop's code diagnostics. */
  readonly lsp = new LspManager();
  readonly codeSearch: CodeSearchService;
  readonly mcp: McpManager;
  readonly cliAuth = new CliAuthManager();
  /** Update checks for the agent CLIs (started by the daemon). */
  readonly cliUpdates = new CliUpdateService({
    isEnabled: () => this.db.getSettings().cliUpdateChecks !== false,
    busyReason: (provider) => {
      const turn = this.runningTurns().find((t) => t.backend === provider);
      return turn ? `"${turn.title}" is running with this agent. Update it after it finishes.` : null;
    },
  });
  /** Installs a missing agent CLI when the user clicks Install. */
  readonly cliInstalls = new CliInstallService({ onInstalled: () => void this.cliUpdates.check(false) });
  readonly github: GitHubService;
  readonly credentials: CredentialStore;
  readonly native: NativeModelService;
  /** Optional small model next to the main one */
  readonly helper: NativeHelperService;
  /** Picks the helper or the main model for small jobs */
  readonly smallJobs: SmallJobModels;
  readonly voice: VoiceService;
  /** Composer drafts shared by every window and paired phone */
  readonly drafts: DraftStore;
  /** Messages waiting for their folder to be free (Turn file tracking) */
  readonly queue: TurnQueue;
  /** Job chains: job prompts run one after another, each in its own new chat */
  readonly chains: JobChainRunner;
  readonly schedules: ScheduleRunner;
  /** Plan files, their chats and phase states (docs/PLANS.md). */
  readonly projectPlans: ProjectPlanService;
  /** Duration and quota use of each turn, for the forecast. */
  readonly runSamples: RunSampleRecorder;
  /** Chats handed to a real terminal ("Continue in terminal"). */
  readonly terminals: TerminalHandoffs;
  /** Turns being started but not running yet: a chat can't be handed to a terminal meanwhile. */
  private readonly startingTurns = new Set<{ sessionId: string }>();
  /** Read-only review turns, their findings and the auto-review triggers. */
  readonly reviews: CodeReviewService;
  /** Chat sync between computers through the repo's localcode-chats branch */
  readonly chatSync: ChatSyncService;
  /** Detects available OS sandbox runtimes (bwrap, docker/podman). Replaceable in tests. */
  detectSandboxes: () => Promise<SandboxAvailability> = () => detectAvailableSandboxes();
  private readonly settleListeners = new Set<(s: TurnSettled) => void>();

  private readonly audit: AuditRecorder;

  constructor(
    private readonly db: LocalCodeDatabase,
    options?: {
      github?: GitHubService;
      credentials?: CredentialStore;
    }
  ) {
    this.db.failInterruptedTurns('AgenticDeck closed or crashed before this turn finished.');
    this.github = options?.github ?? new GitHubService();
    this.credentials = options?.credentials ?? new CredentialStore();
    this.native = new NativeModelService(this.db);
    this.helper = new NativeHelperService(this.db, this.native);
    this.smallJobs = new SmallJobModels(this.db, this.helper, this);
    this.voice = new VoiceService(this.db, this.native);
    this.codeSearch = new CodeSearchService(this.db, this.native);
    this.drafts = new DraftStore(this.db);
    this.queue = new TurnQueue(this.db);
    this.runSamples = new RunSampleRecorder(this.db, (backend) => this.readPlanUsage(backend));
    this.chains = new JobChainRunner(this.db, this);
    this.audit = new AuditRecorder(this.db, (sessionId) => this.chains.chainIdForSession(sessionId));
    // A finished chain frees queued messages; a sent or cancelled message frees queued chains
    this.chains.subscribe(() => this.scheduleQueueDrain());
    this.queue.subscribe(() => this.chains.schedule());
    this.reviews = new CodeReviewService(this.db, this);
    this.terminals = new TerminalHandoffs({
      db: this.db,
      isBusy: (id) => this.isRunning(id) || [...this.startingTurns].some((t) => t.sessionId === id),
      isUpdating: (backend) => this.cliUpdates.isUpdating(backend),
      emit: (event) => this.emit(event),
      onReturned: () => this.scheduleQueueDrain(),
      testHooks: () => this.sideQuestionTestHooks,
    });
    this.schedules = new ScheduleRunner(this.db, this);
    this.projectPlans = new ProjectPlanService(this.db, this);
    this.cliUpdates.subscribe(() => {
      if (this.queue.list().length > 0) this.scheduleQueueDrain();
    });
    this.chatSync = new ChatSyncService(this.db, this);
    this.mcp = new McpManager({
      schemaHashStore: {
        get: (id) => this.db.getMcpSchemaHash(id),
        set: (id, hash) => this.db.setMcpSchemaHash(id, hash),
        delete: (id) => this.db.deleteMcpSchemaHash(id),
      },
    });
    this.mcp.loadConfigs(this.db.getSettings().mcpServers ?? []);
  }

  /**
   * Called once per turn when it is fully over: after its turn-end commit/push (or right away
   * when there is none). `push` is the turn-end `git_sync` result, null when none was reported.
   */
  onTurnSettled(listener: (s: TurnSettled) => void): () => void {
    this.settleListeners.add(listener);
    return () => {
      this.settleListeners.delete(listener);
    };
  }

  /** True when `backend` is installed/authenticated (or has a local model ready) and can run a job. */
  async isBackendAvailable(backend: SessionBackend): Promise<boolean> {
    if (backend === 'claude-code') {
      const status = await detectClaudeCli().catch(() => null);
      return Boolean(status?.available && status.authenticated);
    }
    if (backend === 'antigravity') {
      const status = await detectAntigravityCli().catch(() => null);
      return Boolean(status?.available && status.authenticated);
    }
    if (backend === 'codex') {
      const status = await detectCodexCli().catch(() => null);
      return Boolean(status?.available && status.authenticated);
    }
    if (backend === 'lmstudio') {
      try {
        if (this.db.getSettings().localProvider === 'native') {
          const info = await this.native.listModelInfos();
          return info.connected && info.models.length > 0;
        }
        const llm = await this.createLLMClient();
        const info = await llm.listModels();
        return info.models.length > 0;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Lists available models for `backend` so the hands-off runner can resolve proposed job models.
   * Skips live network/CLI probes when `LOCAL_CODE_SKIP_USAGE_PROBE` or `LOCAL_CODE_SKIP_MODEL_FETCH` is set.
   */
  async listModelsForBackend(backend: SessionBackend): Promise<CliModelOption[] | ModelInfo[]> {
    if (backend === 'lmstudio') {
      try {
        if (this.db.getSettings().localProvider === 'native') {
          return (await this.native.listModelInfos()).models;
        }
        const llm = await this.createLLMClient();
        return (await llm.listModels()).models;
      } catch {
        return [];
      }
    }
    if (process.env.LOCAL_CODE_SKIP_MODEL_FETCH || process.env.LOCAL_CODE_SKIP_USAGE_PROBE) {
      return backend === 'claude-code' ? [...CLAUDE_CODE_MODELS] : [];
    }
    if (isCloudBackend(backend)) {
      try {
        const res = await listProviderModels(backend, false);
        return res.models;
      } catch {
        return backend === 'claude-code' ? [...CLAUDE_CODE_MODELS] : [];
      }
    }
    return [];
  }

  /** Current plan windows of an agent, from what the app already reads for the usage meter. */
  private async readPlanUsage(backend: SessionBackend): Promise<UsageSnapshot | null> {
    if (backend === 'claude-code') return this.db.getMeta<UsageSnapshot>('claudeUsage');
    // Tests must not read the user's own agent data
    if (process.env.LOCAL_CODE_SKIP_USAGE_PROBE) return null;
    if (backend === 'codex') return getCodexUsage();
    if (backend === 'antigravity') {
      const windows = await getAntigravityUsage(true);
      return windows ? { windows, updatedAt: Date.now() } : null;
    }
    return null;
  }

  /** Fallback availability for the forecast: checking it may start a CLI, so it is kept a minute. */
  private readonly forecastAvailability = new Map<SessionBackend, { at: number; ok: Promise<boolean> }>();

  private availableForForecast(backend: SessionBackend): Promise<boolean> {
    const known = this.forecastAvailability.get(backend);
    if (known && Date.now() - known.at < 60_000) return known.ok;
    const ok = this.chains.isBackendAvailable(backend).catch(() => false);
    this.forecastAvailability.set(backend, { at: Date.now(), ok });
    return ok;
  }

  /** Plan windows for the forecast: nothing is run to get them (`agy usage` only from its cache). */
  private async usageForForecast(backend: SessionBackend): Promise<UsageSnapshot | null> {
    if (backend === 'antigravity') return peekAntigravityUsage();
    return this.readPlanUsage(backend).catch(() => null);
  }

  /**
   * Planned work, when it should finish and whether it runs out of quota (`GET /api/forecast`).
   * Reads only; no model calls. `preview` is a chain that isn't started yet, planned after the others.
   */
  async forecast(preview?: JobChain) {
    const chains = [...this.chains.list(), ...(preview ? [preview] : [])];
    const candidates = new Set<SessionBackend>(
      chains
        .filter((c) => c.allowAgentFallback && c.status !== 'done' && c.status !== 'cancelled')
        .flatMap((c) =>
          c.fallbackAgents.length
            ? c.fallbackAgents.map((a) => a.backend)
            : (['claude-code', 'antigravity', 'codex', 'lmstudio'] as const)
        )
    );
    const cloud = ['claude-code', 'antigravity', 'codex'] as const;
    const [snapshots, available] = await Promise.all([
      Promise.all(cloud.map((b) => this.usageForForecast(b))),
      Promise.all([...candidates].map(async (b) => ((await this.availableForForecast(b)) ? b : null))),
    ]);
    const runs: ForecastRun[] = [...this.activeRuns].map(([sessionId, run]) => ({
      sessionId,
      turnId: run.turnId,
      startedAt: run.startedAt ?? Date.now(),
      waitedMs: this.runSamples.waitedMs(run.turnId),
      model: run.modelId ?? null,
      readOnly: run.readOnly === true,
      planTurn: run.planTurn === true,
      waitingApproval: this.isWaitingForApproval(sessionId),
    }));
    return buildForecast({
      db: this.db,
      runs,
      chains,
      queue: this.queue.list(),
      schedules: this.schedules.list(),
      blockedReason: (session) => this.terminals.blockedReason(session) || null,
      usage: Object.fromEntries(cloud.map((b, i) => [b, snapshots[i]])),
      available: available.filter((b): b is SessionBackend => b !== null),
      exhaustedBackends: (id) => this.chains.exhaustedBackends(id),
    });
  }

  /** The forecast with an unsaved chain in it (`POST /api/job-chains/preview`); nothing is stored. */
  async previewChain(input: CreateChainInput) {
    const chain = this.chains.preview(input);
    return { chainId: chain.id, forecast: await this.forecast(chain) };
  }

  private settled(sessionId: string, turnId: string, push: TurnSettled['push']): void {
    this.runSamples.finish(turnId);
    for (const listener of this.settleListeners) {
      try {
        listener({ sessionId, turnId, push });
      } catch {
        // Ignore broken listener
      }
    }
  }

  /** Chat sync deleted a chat here (deleted on another computer): same cleanup as deleting it by hand. */
  async onSyncDeletedChat(session: Session): Promise<void> {
    if (session.worktreePath) {
      await cleanupScopesForPath(session.worktreePath).catch(() => {});
      for (const proc of this.processes.list(session.worktreePath)) this.processes.stop(proc.id);
      this.lsp.stopWorkspace(session.worktreePath);
      await this.codeSearch.drop(session.worktreePath);
      const ws = this.db.getWorkspace(session.workspaceId);
      if (ws) await this.git.removeWorktree(ws.path, session.worktreePath).catch(() => {});
    }
    this.drafts.remove(session.id);
    this.queue.removeSession(session.id);
  }

  /** Runs trusted `.localcode/worktree.json` setup commands in a newly created worktree. */
  async runWorktreeSetupForWorkspace(
    workspaceId: string,
    repoRoot: string,
    worktreePath: string
  ): Promise<WorktreeSetupRunResult> {
    const trustedHash = this.db.getWorktreeSetupTrustHash(workspaceId);
    const workspace = this.db.getWorkspace(workspaceId);
    const runtimeSafety = workspace ? this.workspaceRuntimeSafety(workspace) : undefined;
    return runWorktreeSetup({
      repoRoot,
      worktreePath,
      trustedHash,
      sandbox: runtimeSafety?.sandbox,
      envHygiene: runtimeSafety?.sandbox ? runtimeSafety.envHygiene : undefined,
      assertSandboxReady: runtimeSafety?.sandbox
        ? () => this.assertSandboxReady(runtimeSafety.sandbox)
        : undefined,
    });
  }

  /** `ChainHost.openChainPullRequest`: pushes the chain's commits and creates or updates its PR. */
  async openChainPullRequest(workspaceId: string, input: ChainPrInput): Promise<ChainPrResult> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ChainDeliveryError('Workspace not found.');
    const token = await this.credentials.getGitHubToken().catch(() => null);
    if (!token) throw new ChainDeliveryError('Not connected to GitHub. Sign in under Settings, then Resume.');
    const remote = await this.git.getRemoteRepo(workspace.path);
    if (!remote) throw new ChainDeliveryError('No GitHub origin remote configured.');
    // Only the push needs the folder: a slow API call must not hold up the next turn
    const pushed = await this.withGitLock(workspace.path, () =>
      pushChainBranch(this.git, workspace.path, { chainId: input.chainId, base: input.base, token })
    );
    const pr = await upsertChainPr(this.github, token, remote, pushed, input);
    return { ...pr, headSha: pushed.headSha };
  }

  /** `ChainHost.getPrChecksStatus`. */
  async getPrChecksStatus(workspaceId: string, ref: string): Promise<PrChecksStatus> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ChainDeliveryError('Workspace not found.');
    const token = await this.credentials.getGitHubToken().catch(() => null);
    return this.github.getPrChecksStatus(workspace.path, ref, { token });
  }

  /** Creates an isolated git worktree for a parallel job chain task. Returns null when not a git repo with commits. */
  async createJobWorktree(
    workspaceId: string,
    sessionId: string,
    branchName: string
  ): Promise<{ path: string; branch: string } | null> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) return null;
    if (!(await this.git.isGitRepo(workspace.path))) return null;
    const hasHead = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: workspace.path })
      .then(() => true)
      .catch(() => false);
    if (!hasHead) return null;
    const wtDir = path.join(getLocalCodeHome(), 'worktrees', workspace.id, sessionId);
    const created = await this.withGitLock(workspace.path, () => this.git.createWorktree(workspace.path, branchName, wtDir));
    const setup = await this.runWorktreeSetupForWorkspace(workspace.id, workspace.path, created.path);
    if (!setup.ok && (setup.ran || setup.skippedReason === 'sandbox_unavailable')) {
      console.warn(`[worktree-setup] Setup failed in ${created.path}: ${setup.error ?? 'unknown error'}`);
    }
    return created;
  }

  /** Merges a finished parallel job's worktree branch into the main checkout and removes the worktree. */
  async mergeJobWorktree(
    workspaceId: string,
    worktreePath: string,
    branchName: string,
    jobTitle: string,
    options: { conflictFiles?: string[] } = {}
  ): Promise<JobMergeResult> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) return { ok: false, conflict: false, message: 'Workspace not found.' };

    const cleanupWorktree = async () => {
      await cleanupScopesForPath(worktreePath).catch(() => {});
      for (const proc of this.processes.list(worktreePath)) this.processes.stop(proc.id);
      this.lsp.stopWorkspace(worktreePath);
      await this.codeSearch.drop(worktreePath).catch(() => {});
      await this.git.removeWorktree(workspace.path, worktreePath).catch(() => {});
      await runGit(['branch', '-D', branchName], { cwd: workspace.path }).catch(() => {});
    };

    return this.withGitLock(workspace.path, async () => {
      const headBefore = await runGit(['rev-parse', 'HEAD'], { cwd: workspace.path })
        .then((r) => r.stdout.trim())
        .catch(() => '');
      const merged = await mergeWorktreeBranch(this.git, workspace.path, worktreePath, branchName, jobTitle, options.conflictFiles ?? []);
      if (!merged.ok) return merged;
      if (!merged.merged) {
        await cleanupWorktree();
        return { ok: true as const, commitSha: null };
      }

      let commitSha = await runGit(['rev-parse', 'HEAD'], { cwd: workspace.path })
        .then((r) => r.stdout.trim() || null)
        .catch(() => null);
      const changedFiles = headBefore && commitSha
        ? await runGit(['diff', '--name-only', headBefore, commitSha], { cwd: workspace.path })
            .then((r) => r.stdout.split('\n').filter(Boolean))
            .catch(() => [])
        : [];
      const commits = await listAddedCommits(workspace.path, headBefore, commitSha);
      await cleanupWorktree();

      if (workspace.autoPush && workspace.workBranch) {
        const token = await this.credentials.getGitHubToken().catch(() => null);
        const res = await commitAndPushAll(this.git, workspace.path, {
          message: `Merge chain job: ${jobTitle}`,
          workBranch: workspace.workBranch,
          protectBranch: await this.git.getDefaultBaseBranch(workspace.path).catch(() => 'main'),
          token,
          rebaseOnReject: true,
        });
        if (res.status === 'error') {
          return {
            ok: false as const,
            conflict: false,
            message: res.message,
            worktreeRemoved: true,
            commitSha,
            changedFiles,
            commits,
          };
        }
        commitSha = res.commitSha ?? commitSha;
      }

      return { ok: true as const, commitSha, changedFiles, commits };
    });
  }

  /** Whether a parallel job's branch is already in the main checkout (merged by hand, or removed). */
  async isJobBranchMerged(workspaceId: string, branchName: string): Promise<boolean> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) return false;
    return this.withGitLock(workspace.path, () => branchAlreadyMerged(workspace.path, branchName));
  }

  /** Removes a parallel job's worktree and temporary branch without merging. */
  async removeJobWorktree(workspaceId: string, worktreePath: string, branchName?: string | null): Promise<void> {
    await cleanupScopesForPath(worktreePath).catch(() => {});
    for (const proc of this.processes.list(worktreePath)) this.processes.stop(proc.id);
    this.lsp.stopWorkspace(worktreePath);
    await this.codeSearch.drop(worktreePath).catch(() => {});
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) return;
    await this.withGitLock(workspace.path, async () => {
      await this.git.removeWorktree(workspace.path, worktreePath).catch(() => {});
      if (branchName) await runGit(['branch', '-D', branchName], { cwd: workspace.path }).catch(() => {});
    });
  }

  /** True while the daemon shuts down (turns are being stopped). */
  get isStopping(): boolean {
    return this.stopping;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- "Always push" workflow (per-workspace auto commit & push) ----

  private readonly gitLocks = new Map<string, Promise<unknown>>();
  /** Turns that ended with an error, abort or step limit: their changes are not auto-pushed. */
  private readonly unfinishedTurns = new Set<string>();
  private readonly readOnlyTurns = new Set<string>();
  /**
   * Turn file tracking: files each turn changed, per folder, from the start of the turn until its
   * turn-end commit is done (so a turn still waiting to commit keeps its claim).
   */
  readonly turnFiles = new TurnFileRegistry();

  /** Serializes git operations per checkout so parallel chats don't race on the index. */
  withGitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.gitLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.gitLocks.set(key, next);
    return next;
  }

  private async prepareAutoSync(session: Session, workspace: Workspace): Promise<void> {
    // Isolated worktree chats keep their own branch; only the shared checkout uses the work branch
    if (!workspace.autoPush || !workspace.workBranch || session.worktreePath) return;
    const cwd = workspace.path;
    if (!(await this.git.isGitRepo(cwd))) return;
    const otherChatRunning = [...this.activeRuns].some(([id, run]) => {
      if (id === session.id || run.readOnly) return false;
      const other = this.db.getSession(id);
      return other?.workspaceId === workspace.id && !other.worktreePath;
    });
    const token = await this.credentials.getGitHubToken().catch(() => null);
    const result = await this.withGitLock(cwd, async () => {
      if (otherChatRunning) {
        const { stdout } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).catch(() => ({ stdout: '' }));
        if (stdout.trim() !== workspace.workBranch) {
          return {
            status: 'skipped' as const,
            branch: stdout.trim() || null,
            message: `Another chat is running here, so AgenticDeck didn't switch to ${workspace.workBranch}.`,
          };
        }
      }
      return prepareWorkBranch(this.git, cwd, workspace.workBranch!, { token, allowRebase: !otherChatRunning });
    });
    if (result.status !== 'nothing') {
      this.emit({ type: 'git_sync', sessionId: session.id, turnId: '', phase: 'prepare', ...result });
    }
  }

  /** Turn-end commits & pushes in progress. */
  private syncsRunning = 0;

  private async finishAutoSync(sessionId: string, turnId: string, prompt: string, backendLabel: string): Promise<void> {
    this.syncsRunning++;
    let push: TurnSettled['push'] = null;
    const report = (e: Extract<AgentEvent, { type: 'git_sync' }>) => {
      push = { status: e.status, commitSha: e.commitSha, message: e.message };
      this.emit(e);
    };
    try {
      const session = this.db.getSession(sessionId);
      const workspace = session ? this.db.getWorkspace(session.workspaceId) : null;
      const unfinished = this.unfinishedTurns.delete(turnId);
      if (this.readOnlyTurns.delete(turnId) || !session || !workspace?.autoPush) return;
      // Parallel chain worktrees are merged and pushed on the main checkout by JobChainRunner.
      if (session.worktreeBranch?.startsWith(CHAIN_WORKTREE_PREFIX)) return;
      const cwd = session.worktreePath || workspace.path;
      if (!(await this.git.isGitRepo(cwd))) return;
      if (unfinished) {
        // Don't publish half-done work; the next completed turn commits it
        report({
          type: 'git_sync',
          sessionId,
          turnId,
          phase: 'push',
          status: 'skipped',
          branch: null,
          message: "The turn didn't finish, so AgenticDeck left its changes uncommitted. They'll be pushed after the next completed turn.",
        });
        return;
      }
      const token = await this.credentials.getGitHubToken().catch(() => null);
      const result = await this.withGitLock(cwd, async () => {
        try {
          const plan = await this.planTurnCommit(cwd, turnId);
          const res = await commitAndPushAll(this.git, cwd, {
            message: autoCommitMessage(prompt, session.title, backendLabel),
            workBranch: session.worktreePath ? null : workspace.workBranch,
            protectBranch: session.worktreePath ? null : await this.git.getDefaultBaseBranch(cwd).catch(() => 'main'),
            token,
            paths: plan ? plan.paths : undefined,
            rebaseOnReject: !plan,
          });
          return withTurnCommitReport(res, plan, this.heldBackBy(cwd, turnId, plan));
        } finally {
          // Inside the lock, so the next turn waiting for it no longer sees this one as running
          this.endTracking(turnId);
        }
      });
      if (result.status !== 'nothing') {
        const sync = { type: 'git_sync' as const, sessionId, turnId, phase: 'push' as const, ...result };
        await this.audit.gitCommit(cwd, sync);
        report(sync);
      }
    } catch (err) {
      report({
        type: 'git_sync',
        sessionId,
        turnId,
        phase: 'push',
        status: 'error',
        branch: null,
        message: `Auto-push failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      this.endTracking(turnId);
      this.syncsRunning--;
      this.settled(sessionId, turnId, push);
    }
  }

  /**
   * Which files a finished turn commits. Null when no other turn is tracked in the folder:
   * then everything is committed, as before. Otherwise only this turn's own files, checked
   * against `git diff` from its checkpoint, minus files other running turns also changed.
   */
  private async planTurnCommit(cwd: string, turnId: string): Promise<TurnCommitPlan | null> {
    const others = this.turnFiles.others(turnId);
    if (others.length === 0) return null;
    const turn = this.turnFiles.get(turnId);
    const dirty = await listDirtyFiles(cwd);
    const changed = turn?.checkpointSha ? await filesChangedSince(cwd, turn.checkpointSha).catch(() => null) : null;
    return planTurnCommit({
      dirty,
      changed,
      mine: turn ? [...turn.files.values()] : [],
      others: others.flatMap((o) => [...o.files.values()]),
      otherTurnsRunning: true,
    });
  }

  /** For each held-back file, the other running chats that changed it too. */
  private heldBackBy(cwd: string, turnId: string | null, plan: TurnCommitPlan | null): HeldBackFile[] {
    if (!plan || plan.heldBack.length === 0) return [];
    const out: HeldBackFile[] = [];
    for (const file of plan.heldBack) {
      const key = filePathKey(file);
      for (const t of this.turnFiles.inFolder(cwd)) {
        if (t.turnId === turnId || !t.files.has(key)) continue;
        if (out.some((o) => o.path === file && o.otherSessionId === t.sessionId)) continue;
        out.push({ path: file, otherSessionId: t.sessionId, otherTitle: this.db.getSession(t.sessionId)?.title ?? 'Chat' });
      }
    }
    return out;
  }

  // ---- Turn queue: send when the folder is free ----

  private stopping = false;
  private drainScheduled = false;
  private draining: Promise<void> = Promise.resolve();

  /** Ends a turn's file tracking; its folder may now be free for a queued message. */
  private endTracking(turnId: string): void {
    const had = Boolean(this.turnFiles.get(turnId));
    this.turnFiles.end(turnId);
    if (had) {
      this.scheduleQueueDrain();
      this.chains.schedule();
    }
  }

  // ---- Workspace relocate: no turn starts while a group's folder is moved or relinked ----

  private readonly relocating = new Set<string>();

  isRelocating(workspaceId: string): boolean {
    return this.relocating.has(workspaceId);
  }

  /**
   * Chats of the workspace that are running or have queued messages (relocate refuses then).
   * Worktree chats count too: their records and folders may move with the group.
   */
  workspaceBusy(workspaceId: string): { running: string[]; queued: string[] } {
    const list = this.db.listSessions(workspaceId);
    const ids = new Set(list.map((s) => s.id));
    // Running, or finished but still tracked (waiting for its turn-end commit)
    const tracked = new Set(
      list.flatMap((s) => this.turnFiles.inFolder(this.folderOfSession(s) ?? '').map((t) => t.sessionId))
    );
    const running = [...ids].filter((id) => this.isRunning(id) || tracked.has(id));
    const queued = [...new Set(this.queue.list().filter((q) => ids.has(q.sessionId)).map((q) => q.sessionId))];
    return { running, queued };
  }

  /** Runs `fn` with the workspace held: new turns, queued messages and job chain jobs wait. */
  async withWorkspaceHold<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    if (this.relocating.has(workspaceId)) throw new Error('This group is already being moved.');
    this.relocating.add(workspaceId);
    try {
      return await fn();
    } finally {
      this.relocating.delete(workspaceId);
      this.scheduleQueueDrain();
      this.chains.schedule();
    }
  }

  private folderOfSession(session: Session): string | null {
    const workspace = this.db.getWorkspace(session.workspaceId);
    return workspace ? session.worktreePath || workspace.path : null;
  }

  /** True when any turn is starting, running, or finishing its post-turn sync in `folderPath`. */
  isFolderBusy(folderPath: string): boolean {
    if (this.turnFiles.inFolder(folderPath).length > 0) return true;
    const key = filePathKey(path.resolve(folderPath));
    const matches = (sessionId: string) => {
      const session = this.db.getSession(sessionId);
      const folder = session ? this.folderOfSession(session) : null;
      return Boolean(folder && filePathKey(path.resolve(folder)) === key);
    };
    for (const id of this.activeRuns.keys()) {
      if (matches(id)) return true;
    }
    for (const t of this.startingTurns) {
      if (matches(t.sessionId)) return true;
    }
    return false;
  }

  /** Turns tracked anywhere in these workspaces: main checkouts and worktrees. */
  private repoTurns(workspaceIds: ReadonlySet<string>) {
    return this.turnFiles.all().filter((t) => workspaceIds.has(this.db.getSession(t.sessionId)?.workspaceId ?? ''));
  }

  /**
   * What is still working in the repo of `target` (a chat or a workspace): other chats with a turn
   * tracked (running, or finished and still committing) with the files they changed, and job chains
   * with jobs left to run.
   */
  repoActivity(target: { sessionId?: string; workspaceId?: string }): RepoActivity {
    const workspaceId = target.sessionId ? this.db.getSession(target.sessionId)?.workspaceId : target.workspaceId;
    if (!workspaceId || !this.db.getWorkspace(workspaceId)) return { turns: [], chains: [] };
    const group = repoWorkspaceIds(this.db, workspaceId);
    const bySession = new Map<string, FolderTurn>();
    for (const t of this.repoTurns(group)) {
      if (t.sessionId === target.sessionId) continue;
      const entry = bySession.get(t.sessionId) ?? {
        sessionId: t.sessionId,
        title: this.db.getSession(t.sessionId)?.title ?? 'Chat',
        running: this.activeRuns.has(t.sessionId),
        files: [],
      };
      for (const f of t.files.values()) if (!entry.files.includes(f)) entry.files.push(f);
      bySession.set(t.sessionId, entry);
    }
    const chains = this.chains
      .blockingChains(group, target.sessionId ?? null)
      .map((c) => ({ id: c.id, title: c.title, status: c.status }));
    return { turns: [...bySession.values()], chains };
  }

  /** `ChainHost.repoBusy`: chats that aren't chain jobs, and messages ready to be sent, go first. */
  repoBusy(workspaceId: string): boolean {
    const group = repoWorkspaceIds(this.db, workspaceId);
    if (this.repoTurns(group).some((t) => !this.chains.isRunningJobChat(t.sessionId))) return true;
    return this.queue.list().some((item) => {
      const session = item.waitForRepo ? this.db.getSession(item.sessionId) : null;
      if (!session || !group.has(session.workspaceId) || this.terminals.blockedReason(session)) return false;
      return this.chains.blockingChains(group, session.id, item.afterChains).length === 0;
    });
  }

  /** Whether a `waitForRepo` message still has to wait. */
  private repoHolds(session: Session, item: QueuedTurn): boolean {
    const group = repoWorkspaceIds(this.db, session.workspaceId);
    const chains = this.chains.blockingChains(group, session.id, item.afterChains).map((c) => c.id);
    this.queue.waitAfter(item.id, chains);
    return chains.length > 0 || this.repoTurns(group).length > 0;
  }

  /**
   * Queues a message; it is sent as soon as no other turn is tracked in the chat's folder. With
   * `waitForRepo` it also waits for every turn and job chain of the repo.
   */
  queueTurn(
    sessionId: string,
    prompt: string,
    modelId?: string,
    attachments: MessageAttachment[] = [],
    waitForRepo = false
  ): QueuedTurn {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const repoWait = waitForRepo
      ? {
          afterChains: this.chains
            .blockingChains(repoWorkspaceIds(this.db, session.workspaceId), sessionId)
            .map((c) => c.id),
        }
      : undefined;
    const item = this.queue.add(sessionId, prompt, modelId, attachments, repoWait);
    this.scheduleQueueDrain();
    return item;
  }

  scheduleQueueDrain(): void {
    if (this.drainScheduled || this.stopping) return;
    this.drainScheduled = true;
    setTimeout(() => {
      this.drainScheduled = false;
      this.draining = this.draining.then(() => this.drainQueue()).catch(() => {});
    }, 0);
  }

  /** Starts queued messages whose folder is free, oldest first, one per folder. */
  async drainQueue(): Promise<void> {
    const busy = new Set<string>();
    /** Chats whose oldest message waits for the repo: later ones keep their order behind it. */
    const held = new Set<string>();
    for (const item of this.queue.list()) {
      if (this.stopping) return;
      const session = this.db.getSession(item.sessionId);
      const folder = session ? this.folderOfSession(session) : null;
      if (!session || !folder) {
        this.queue.remove(item.id);
        continue;
      }
      const key = process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(folder).toLowerCase() : path.resolve(folder);
      if (busy.has(key)) continue;
      // Stays queued until the chat returns from its terminal, without holding up the folder
      if (this.terminals.blockedReason(session) || held.has(session.id)) continue;
      // Waiting for the repo doesn't hold up other messages of the folder
      if (item.waitForRepo && this.repoHolds(session, item)) {
        held.add(session.id);
        continue;
      }
      busy.add(key);
      if (this.activeRuns.has(session.id) || this.turnFiles.inFolder(folder).length > 0) continue;
      if (this.relocating.has(session.workspaceId)) continue;
      // Stays queued until its agent's CLI update ends
      if (this.cliUpdates.isUpdating(session.backend)) continue;
      // Every message queued for this chat goes in one turn (see queuedBatch for the exceptions)
      const batch = queuedBatch(this.queue.list(), item);
      const merged = mergeQueuedBatch(batch);
      this.queue.removeMany(batch.map((i) => i.id));
      try {
        await this.startTurn(item.sessionId, merged.prompt, item.modelId, merged.attachments);
      } catch (err) {
        // Tell the windows so the text isn't lost (they put it back in the composer)
        this.queue.reportFailure({
          sessionId: item.sessionId,
          prompt: merged.prompt,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Change review: rejects a hunk or file from a turn's checkpoint. Runs under the git lock so it
   * can't race a turn-end auto-commit, and with "Always push" on it commits and pushes the revert
   * as a new commit (history is never rewritten).
   */
  async rejectReviewChange(
    session: Session,
    checkpoint: CheckpointInfo,
    target: RejectChangeTarget
  ): Promise<{ gitSync: Extract<AgentEvent, { type: 'git_sync' }> | null }> {
    if (this.isRunning(session.id)) throw new Error('Wait for the turn to finish before rejecting changes.');
    const workspace = this.db.getWorkspace(session.workspaceId);
    if (!workspace) throw new Error('Workspace not found.');
    const cwd = session.worktreePath || workspace.path;
    await this.withGitLock(cwd, () => rejectChange(cwd, checkpoint.commitSha, target));
    if (!workspace.autoPush) return { gitSync: null };
    const token = await this.credentials.getGitHubToken().catch(() => null);
    const what = target.hunkId ? `a change in ${target.path}` : target.path;
    const result = await this.withGitLock(cwd, async () => {
      // Other chats running in this folder: commit only the rejected file, and not even that
      // when one of them changed it too (its commit would carry their unfinished edits).
      const running = this.turnFiles.inFolder(cwd);
      let plan: TurnCommitPlan | null = null;
      if (running.length > 0) {
        const claimed = running.some((t) => t.files.has(filePathKey(target.path)));
        plan = { all: false, paths: claimed ? [] : [target.path], heldBack: claimed ? [target.path] : [], leftUncommitted: [], unchanged: [] };
      }
      const res = await commitAndPushAll(this.git, cwd, {
        message: `Reject ${what} from review`,
        workBranch: session.worktreePath ? null : workspace.workBranch,
        protectBranch: session.worktreePath ? null : await this.git.getDefaultBaseBranch(cwd).catch(() => 'main'),
        token,
        paths: plan ? plan.paths : undefined,
        rebaseOnReject: !plan,
      });
      return withTurnCommitReport(res, plan, this.heldBackBy(cwd, null, plan));
    }).catch((err) => ({
      status: 'error' as const,
      branch: null,
      message: `Auto-push failed: ${err instanceof Error ? err.message : String(err)}`,
    }));
    if (result.status === 'nothing') return { gitSync: null };
    const event = { type: 'git_sync' as const, sessionId: session.id, turnId: checkpoint.turnId, phase: 'push' as const, ...result };
    await this.audit.gitCommit(cwd, event);
    this.emit(event);
    return { gitSync: event };
  }

  /** Marks a chat as running and tells every client (sidebar spinner). */
  private startRun(sessionId: string, run: ActiveRun): void {
    this.activeRuns.set(sessionId, {
      ...run,
      startedAt: Date.now(),
      lastOutputAt: Date.now(),
      live: { phase: 'thinking', tools: new Map(), text: '', thinking: '', outputTokens: 0 },
    });
    const session = this.db.getSession(sessionId);
    const workspace = session ? this.db.getWorkspace(session.workspaceId) : null;
    if (run.readOnly) this.readOnlyTurns.add(run.turnId);
    else if (session && workspace) this.turnFiles.begin(session.worktreePath || workspace.path, sessionId, run.turnId);
    this.waitingApprovals.delete(sessionId);
    this.db.markTurnRunning(sessionId, run.turnId);
    if (session) {
      const model = {
        lmstudio: run.modelId ?? session.modelId,
        'claude-code': session.claudeModel,
        antigravity: session.antigravityModel,
        codex: session.codexModel,
      }[session.backend];
      this.runSamples.begin(run.turnId, { backend: session.backend, model: model ?? null, thinkingMode: session.thinkingMode });
    }
    this.emit({ type: 'session_status', sessionId, turnId: run.turnId, running: true });
  }

  /**
   * Runs a started turn's agent and guarantees that the turn ends with exactly one visible
   * outcome: `work` normally reports it itself, and whatever it leaves out (it threw, returned
   * silently, or never came back after Stop) is reported here.
   */
  private superviseTurn(
    turn: { sessionId: string; turnId: string; prompt: string; label: string },
    work: (run: ActiveRun) => Promise<unknown>
  ): void {
    const { sessionId, turnId, label } = turn;
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    const { signal } = run.controller;
    void (async () => {
      let cause: unknown = new Error(`${label} stopped without saying how the turn ended.`);
      let graceTimer: NodeJS.Timeout | undefined;
      const stuckAfterStop = new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => (graceTimer = setTimeout(resolve, this.abortGraceMs)), { once: true });
      });
      try {
        await Promise.race([work(run), stuckAfterStop]);
      } catch (err) {
        cause = err;
      }
      clearTimeout(graceTimer);
      try {
        if (!run.ended) {
          this.emit({
            type: 'turn_error',
            sessionId,
            turnId,
            error: cause instanceof Error ? cause.message : String(cause),
            details: (cause instanceof TurnFailedError && cause.details) || { reason: 'internal' },
          });
        }
      } finally {
        this.endRun(sessionId, turnId);
        this.pendingApprovals.clear(sessionId);
        if (run.skipSync) {
          this.endTracking(turnId);
          this.unfinishedTurns.delete(turnId);
          this.readOnlyTurns.delete(turnId);
          this.settled(sessionId, turnId, null);
        } else {
          void this.finishAutoSync(sessionId, turnId, turn.prompt, label);
        }
      }
    })();
  }

  /**
   * Checks a turn's final event before anyone sees it: only the first one counts, a stopped turn
   * is `aborted` whatever the agent says, and one without any reply is an error, not completed.
   * Text that was streamed but never stored is kept, and the outcome is saved for reloads.
   */
  private closeTurn(event: TurnEndEvent): TurnEndEvent | null {
    const { sessionId, turnId } = event;
    const run = this.activeRuns.get(sessionId);
    if (!run || run.turnId !== turnId || run.ended) return null;
    let final = event;
    if (event.type === 'turn_error' && run.controller.signal.aborted) {
      final = { type: 'turn_complete', sessionId, turnId, status: 'aborted' };
    }
    if (final.type === 'turn_error' || final.status !== 'aborted') this.keepPartialReply(sessionId, run);
    if (final.type === 'turn_complete' && final.status === 'completed' && !run.replied) {
      final = {
        type: 'turn_error',
        sessionId,
        turnId,
        error: 'The agent finished without a reply.',
        details: { reason: 'no_reply' },
      };
    }
    run.ended = true;
    if (final.type === 'turn_error') final = { ...final, ...sanitizeTurnFailure(final.error, final.details) };
    try {
      if (final.type === 'turn_error') {
        const { error, details } = final;
        this.db.saveTurnFailure({ sessionId, turnId, error, details, createdAt: Date.now() });
      } else if (final.status === 'max_steps') {
        this.db.saveTurnFailure({
          sessionId,
          turnId,
          error: 'The agent reached its step limit before finishing. Ask it to continue, or retry.',
          details: { reason: 'incomplete' },
          createdAt: Date.now(),
        });
      } else {
        this.db.clearTurnFailure(sessionId, turnId);
        if (run.planTurn && final.status === 'completed' && this.db.setPlanProposed(sessionId)) {
          this.emitPlanFirst(sessionId);
        }
      }
    } catch {
      // The chat was deleted meanwhile; the event below still ends the turn in every window
    }
    return final;
  }

  /** Stores the text streamed so far when the agent ended before it finished the message. */
  private keepPartialReply(sessionId: string, run: ActiveRun): void {
    const content = run.live?.text.trim();
    if (!content) return;
    const message: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId: run.turnId,
      role: 'assistant',
      content,
      thinking: run.live?.thinking.trim() || undefined,
      createdAt: Date.now(),
    };
    try {
      this.db.insertMessage(message);
    } catch {
      return;
    }
    this.emit({ type: 'assistant_message', sessionId, turnId: run.turnId, message });
  }

  /** Marks a chat as stopped. Emitted after the run list changes, so a refetch can no longer see it running. */
  private endRun(sessionId: string, turnId: string): void {
    this.activeRuns.delete(sessionId);
    this.waitingApprovals.delete(sessionId);
    const outcome = this.turnOutcomes.get(turnId);
    this.turnOutcomes.delete(turnId);
    this.runSamples.end(turnId, outcome ?? 'error');
    this.emit({ type: 'session_status', sessionId, turnId, running: false, ...(outcome ? { outcome } : {}) });
    // A message queued in this chat while it ran may start now
    if (this.queue.list().some((q) => q.sessionId === sessionId)) this.scheduleQueueDrain();
  }

  /** Keeps the running turn's live state (phase, load, tools, streamed text) in step with its events. */
  private trackLive(event: AgentEvent): void {
    if (!('turnId' in event) || !event.sessionId) return;
    const run = this.activeRuns.get(event.sessionId);
    const live = run?.live;
    if (!run || !live || run.turnId !== event.turnId) return;
    if (event.type !== 'session_status') run.lastOutputAt = Date.now();
    switch (event.type) {
      case 'model_loading':
        live.phase = 'loading_model';
        live.loadingModel = { modelId: event.modelId, modelName: event.modelName, reason: event.reason, startedAt: Date.now() };
        break;
      case 'model_ready':
        live.loadingModel = undefined;
        live.phase = 'thinking';
        break;
      case 'thinking_delta':
        live.phase = 'thinking';
        live.thinking += event.delta;
        break;
      case 'text_delta':
        live.phase = 'responding';
        live.text += event.delta;
        break;
      case 'stream_progress':
        if (typeof event.outputTokens === 'number') live.outputTokens = Math.max(live.outputTokens, event.outputTokens);
        if (event.phase && !live.loadingModel) live.phase = event.phase;
        break;
      case 'assistant_message':
        live.text = '';
        live.thinking = '';
        if (event.message.content.trim()) run.replied = true;
        break;
      case 'subagent_progress': {
        const tool = live.tools.get(event.toolCallId);
        if (tool) tool.subagent = event.run;
        break;
      }
      case 'tool_call_start': {
        if (event.parentToolCallId) break; // shown on the subagent's card
        live.phase = 'tool';
        const prev = live.tools.get(event.toolCall.id);
        live.tools.set(event.toolCall.id, { toolCall: event.toolCall, startedAt: prev?.startedAt ?? Date.now() });
        break;
      }
      case 'tool_result':
        if (event.message.toolCallId) live.tools.delete(event.message.toolCallId);
        if (live.tools.size === 0) live.phase = 'thinking';
        break;
    }
  }

  /** What the chat's turn is doing right now, for a window that opens or resubscribes to the chat. */
  liveState(sessionId: string): TurnLiveState {
    const run = this.activeRuns.get(sessionId);
    if (!run) return { running: false };
    const live = run.live;
    return {
      running: true,
      serverNow: Date.now(),
      turnId: run.turnId,
      startedAt: run.startedAt,
      lastOutputAt: run.lastOutputAt,
      phase: live?.phase ?? 'thinking',
      loadingModel: live?.loadingModel,
      activeTools: live ? [...live.tools.values()] : [],
      streamingText: live?.text ?? '',
      streamingThinking: live?.thinking ?? '',
      outputTokens: live?.outputTokens ?? 0,
    };
  }

  /** For services built on the manager (code review) to tell windows about their own events. */
  announce(event: AgentEvent): void {
    this.emit(event);
  }

  private emit(incoming: AgentEvent): void {
    const event =
      incoming.type === 'turn_complete' || incoming.type === 'turn_error' ? this.closeTurn(incoming) : incoming;
    if (!event) return;
    this.audit.observe(event);
    this.trackLive(event);
    if (this.activeRuns.has(event.sessionId)) {
      if (event.type === 'turn_complete') {
        this.turnOutcomes.set(event.turnId, event.status);
      } else if (event.type === 'turn_error') {
        this.turnOutcomes.set(event.turnId, 'error');
      }
    }
    if (event.type === 'turn_error' || (event.type === 'turn_complete' && event.status !== 'completed')) {
      this.unfinishedTurns.add(event.turnId);
    }
    if (event.type === 'checkpoint_created') this.turnFiles.setCheckpoint(event.turnId, event.checkpoint.commitSha);
    if (event.type === 'tool_call_start') {
      for (const c of this.turnFiles.recordToolCall(event.turnId, event.toolCall)) {
        // Tell both chats (each window only gets its own chat's events)
        this.emit({ type: 'turn_file_conflict', ...c });
        this.emit({
          type: 'turn_file_conflict',
          sessionId: c.otherSessionId,
          turnId: c.otherTurnId,
          path: c.path,
          folder: c.folder,
          otherSessionId: c.sessionId,
          otherTurnId: c.turnId,
        });
      }
    }
    if (event.type === 'turn_usage') {
      try {
        this.db.saveTurnUsage(event.sessionId, event.turnId, event.usage);
      } catch {
        // Usage is informational; never break a turn over it
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener
      }
    }
    // The activity board in every window shows which chats wait for an approval
    if (event.type === 'tool_approval_required' || event.type === 'tool_approval_resolved') {
      if (!this.activeRuns.has(event.sessionId)) return;
      const waiting = this.waitingApprovals.get(event.sessionId) ?? new Map<string, string>();
      if (event.type === 'tool_approval_required') waiting.set(event.request.approvalId, event.request.toolCall.name);
      else waiting.delete(event.approvalId);
      this.runSamples.waiting(event.turnId, waiting.size > 0);
      if (waiting.size > 0) this.waitingApprovals.set(event.sessionId, waiting);
      else this.waitingApprovals.delete(event.sessionId);
      this.emit({
        type: 'session_status',
        sessionId: event.sessionId,
        turnId: event.turnId,
        running: true,
        waitingForApproval: waiting.size > 0,
      });
    }
  }

  isWaitingForApproval(sessionId: string): boolean {
    return (this.waitingApprovals.get(sessionId)?.size ?? 0) > 0;
  }

  /** Every running chat across workspaces, for the activity board (waiting ones first, then newest). */
  activity(): ActivityEntry[] {
    const entries: ActivityEntry[] = [];
    for (const [sessionId, run] of this.activeRuns) {
      const session = this.db.getSession(sessionId);
      if (!session) continue;
      const workspace = this.db.getWorkspace(session.workspaceId);
      const waiting = this.waitingApprovals.get(sessionId);
      entries.push({
        sessionId,
        title: session.title,
        backend: session.backend,
        workspaceId: session.workspaceId,
        workspaceName: workspace?.displayName || workspace?.name || 'Workspace',
        branch: session.worktreeBranch ?? workspace?.workBranch ?? null,
        turnId: run.turnId,
        startedAt: run.startedAt ?? Date.now(),
        waitingForApproval: (waiting?.size ?? 0) > 0,
        approvalTool: waiting ? [...waiting.values()][0] : undefined,
        ...(session.plan.length > 0
          ? { planProgress: { done: session.plan.filter((p) => p.status === 'completed').length, total: session.plan.length } }
          : {}),
      });
    }
    return entries.sort(
      (a, b) => Number(b.waitingForApproval) - Number(a.waitingForApproval) || b.startedAt - a.startedAt
    );
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  /** Running chats, plus job chains that are running (also between two jobs), for the close warning. */
  runningTurns(): RunningTurn[] {
    const turns: RunningTurn[] = [...this.activeRuns.keys()].map((sessionId) => {
      const session = this.db.getSession(sessionId);
      return { sessionId, title: session?.title ?? 'Chat', backend: session?.backend ?? 'lmstudio' };
    });
    for (const c of this.chains.runningChains()) {
      const plan = c.planLink ? ` [${planBadgeText(c.planLink)}]` : '';
      const label = `Job chain "${c.title}"${plan} (job ${c.jobNumber} of ${c.jobCount})`;
      const own = c.sessionId ? turns.find((t) => t.sessionId === c.sessionId) : undefined;
      if (own) {
        own.title = `${own.title}: ${label}`;
        own.chainId = c.chainId;
      } else {
        turns.push({ sessionId: c.sessionId ?? '', title: label, backend: c.backend, chainId: c.chainId });
      }
    }
    return turns;
  }

  /**
   * Stops every turn (so no CLI agent keeps working after the app is gone) and waits
   * for them, and for commits/pushes in progress, to wind down.
   */
  async stopAllTurns(timeoutMs = 10_000): Promise<void> {
    // Shutting down: don't start queued messages as folders free up (they stay queued);
    // running job chains keep their state and continue after the restart
    this.stopping = true;
    this.chains.dispose();
    this.schedules.dispose();
    const plansDispose = this.projectPlans.dispose();
    for (const run of this.activeRuns.values()) run.controller.abort();
    for (const check of this.godotChecks.values()) check.abort();
    const deadline = Date.now() + timeoutMs;
    while ((this.activeRuns.size > 0 || this.syncsRunning > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await plansDispose.catch(() => {});
    await cleanupAllScopes({ graceMs: 1000 }).catch(() => {});
    // A slow usage reading must not hold up shutting down
    await Promise.race([this.runSamples.idle(), new Promise((r) => setTimeout(r, 2000).unref())]);
    this.lsp.dispose();
    await this.codeSearch.close();
  }

  getPendingApprovals(sessionId: string): ApprovalRequest[] {
    return this.pendingApprovals.forSession(sessionId);
  }

  async createLLMClient(): Promise<LMStudioClient> {
    const settings = this.db.getSettings();
    if (settings.localProvider === 'openai') {
      // Generic OpenAI-compatible endpoint (Ollama, OpenRouter, vLLM); key kept encrypted
      const apiKey = (await this.credentials.getOpenAICompatibleKey().catch(() => null)) ?? '';
      return new LMStudioClient({
        baseUrl: settings.openaiBaseUrl,
        apiKey,
        defaultContextLength: settings.defaultContextLength,
        openAICompatibleOnly: true,
      });
    }
    if (settings.localProvider === 'native') {
      // Built-in llama.cpp server (same OpenAI-compatible API on a private port)
      return new LMStudioClient({
        baseUrl: this.native.server.getState().baseUrl ?? 'http://127.0.0.1:9',
        apiKey: '',
        defaultContextLength: settings.nativeContextLength,
        templateThinkingToggle: true,
      });
    }
    return new LMStudioClient({
      baseUrl: settings.lmStudioUrl,
      apiKey: settings.apiKey,
      defaultContextLength: settings.defaultContextLength,
    });
  }

  async resolveModelAndContext(
    requestedModelId?: string | null,
    onNativeLoadStart?: (info: { modelId: string; modelName: string; reason: 'not_loaded' | 'switching' }) => void
  ): Promise<{
    modelId: string;
    maxContextTokens: number;
  }> {
    const settings = this.db.getSettings();
    if (settings.localProvider === 'native') {
      const state = await this.native.ensureLoaded(
        requestedModelId || settings.defaultModelId || null,
        onNativeLoadStart
          ? ({ model, reason }) => onNativeLoadStart({ modelId: model.id, modelName: model.name, reason })
          : undefined
      );
      if (!state.modelId || state.status !== 'loaded') {
        throw new Error(
          `The built-in engine could not get a model ready${state.error ? `: ${state.error}` : ` (status: ${state.status})`}. Try again or load the model in Settings → Local models.`
        );
      }
      return {
        modelId: state.modelId,
        maxContextTokens: state.contextLength ?? settings.nativeContextLength,
      };
    }
    const llm = await this.createLLMClient();
    const discovered = await llm.listModels();

    const candidate = requestedModelId || settings.defaultModelId;
    if (candidate) {
      const match = discovered.models.find((m) => m.id === candidate);
      return {
        modelId: candidate,
        maxContextTokens: match?.contextLength ?? settings.defaultContextLength,
      };
    }

    const loaded = discovered.models.find((m) => m.state === 'loaded') ?? discovered.models[0];
    if (!loaded) {
      throw new Error(
        settings.localProvider === 'openai'
          ? `No model selected and no models found at ${settings.openaiBaseUrl}${discovered.error ? ` (${discovered.error})` : ''}. Check the URL and API key in Settings → Local models, or switch this chat to Claude Code.`
          : `No model selected and no models found at ${settings.lmStudioUrl}. Load a model in LM Studio or switch this chat to Claude Code.`
      );
    }
    return {
      modelId: loaded.id,
      maxContextTokens: loaded.contextLength || settings.defaultContextLength,
    };
  }

  private async prepareTurnAttachments(
    sessionId: string,
    incoming: MessageAttachment[]
  ): Promise<{
    attachmentsDir: string | undefined;
    fullAttachments: MessageAttachment[];
    storedAttachments: MessageAttachment[];
    userImages: MessageImage[];
  }> {
    if (!incoming || incoming.length === 0) {
      return {
        attachmentsDir: undefined,
        fullAttachments: [],
        storedAttachments: [],
        userImages: [],
      };
    }

    const attachmentsDir = path.join(getLocalCodeHome(), 'attachments', sessionId);
    await fs.mkdir(attachmentsDir, { recursive: true });

    const fullAttachments: MessageAttachment[] = [];
    const storedAttachments: MessageAttachment[] = [];
    const userImages: MessageImage[] = [];

    for (const raw of incoming) {
      const id = raw.id || `att_${crypto.randomUUID().slice(0, 8)}`;
      const safeName = sanitizeAttachmentFilename(raw.name);
      const mimeType = raw.mimeType || 'application/octet-stream';
      const isImage = raw.kind === 'image' || mimeType.toLowerCase().startsWith('image/');
      const kind: 'image' | 'file' = isImage ? 'image' : 'file';

      let savedPath = raw.savedPath;
      let size = Number(raw.size) || 0;
      let textContent = raw.textContent;

      if (raw.data) {
        const buf = Buffer.from(raw.data, 'base64');
        size = buf.length;
        const diskName = `${Date.now()}_${id.slice(-4).replace(/\W/g, '')}_${safeName}`;
        savedPath = path.join(attachmentsDir, diskName);
        await fs.writeFile(savedPath, buf);

        if (!isImage && !textContent && buf.length <= MAX_TEXT_PREVIEW_BYTES && isLikelyTextFile(raw.name, mimeType, buf)) {
          textContent = buf.toString('utf8');
        }
      }

      if (isImage && raw.data) {
        userImages.push({ mimeType, data: raw.data });
      }

      fullAttachments.push({
        id,
        name: raw.name || safeName,
        mimeType,
        size,
        kind,
        savedPath,
        data: raw.data,
        textContent,
      });

      // Persist clean metadata in SQLite (images are persisted in images_json to avoid double storage)
      storedAttachments.push({
        id,
        name: raw.name || safeName,
        mimeType,
        size,
        kind,
        savedPath,
        textContent: kind === 'file' ? textContent : undefined,
      });
    }

    return { attachmentsDir, fullAttachments, storedAttachments, userImages };
  }

  /**
   * Deletes a message from a chat. Deleting a prompt removes its whole turn
   * (prompt + reply); deleting a reply removes the turn's assistant/tool output
   * but keeps the prompt. CLI chats lose their native session so the next turn
   * is rebuilt from the edited transcript.
   */
  deleteMessage(sessionId: string, messageId: string): { deleted: number } {
    if (this.activeRuns.has(sessionId)) {
      throw new Error('Stop the running turn before deleting messages.');
    }
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    this.assertNotInTerminal(session);
    const all = this.db.listMessages(sessionId, true);
    const target = all.find((m) => m.id === messageId);
    if (!target) throw new Error('Message not found.');
    const ids = all
      .filter((m) => m.turnId === target.turnId && (target.role === 'user' || m.role !== 'user'))
      .map((m) => m.id);
    const deleted = this.db.deleteMessages(ids);
    this.db.pruneTurnFailures(sessionId);
    this.detachCliSession(session);
    return { deleted };
  }

  /**
   * Re-runs a turn from a given message. For a prompt (edit), the prompt is
   * replaced by `newPrompt`; for a reply (retry), the turn's original prompt is
   * re-sent. Everything from that turn onward is removed first.
   */
  async rerunFrom(
    sessionId: string,
    messageId: string,
    newPrompt?: string
  ): Promise<{ turnId: string; userMessage: StoredMessage }> {
    if (this.activeRuns.has(sessionId)) {
      throw new Error('This session already has an active turn running.');
    }
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    this.assertNotInTerminal(session);
    const all = this.db.listMessages(sessionId, true);
    const target = all.find((m) => m.id === messageId);
    if (!target) throw new Error('Message not found.');
    const userMsg =
      target.role === 'user'
        ? target
        : all.find((m) => m.turnId === target.turnId && m.role === 'user');
    if (!userMsg) throw new Error('Could not find the prompt for this reply.');

    const startIdx = all.findIndex((m) => m.id === userMsg.id);
    const prompt = newPrompt !== undefined ? newPrompt : userMsg.content;
    const attachments = await this.rehydrateAttachments(userMsg);
    if (!prompt.trim() && attachments.length === 0) {
      throw new Error('The edited message is empty.');
    }
    this.db.deleteMessages(all.slice(startIdx).map((m) => m.id));
    this.db.pruneTurnFailures(sessionId);
    this.detachCliSession(session);
    return this.startTurn(sessionId, prompt, undefined, attachments);
  }

  /** Rebuilds re-sendable attachments from a stored prompt (images are read back from disk). */
  private async rehydrateAttachments(msg: StoredMessage): Promise<MessageAttachment[]> {
    const out: MessageAttachment[] = [];
    for (const att of msg.attachments ?? []) {
      if (att.mention) continue; // rebuilt from the prompt's @ mentions
      if (att.kind === 'image' && att.savedPath) {
        try {
          const buf = await fs.readFile(att.savedPath);
          out.push({ ...att, savedPath: undefined, data: buf.toString('base64') });
          continue;
        } catch {
          // fall through to metadata-only
        }
      }
      out.push({ ...att });
    }
    return out;
  }

  /** Drops the native CLI conversation so the next turn starts from our (edited) transcript. */
  private detachCliSession(session: Session): void {
    if (session.backend === 'claude-code' && session.claudeSessionId) {
      this.db.updateSession(session.id, { claudeSessionId: null });
    }
    if (session.backend === 'antigravity' && session.antigravityConversationId) {
      this.db.updateSession(session.id, { antigravityConversationId: null });
    }
    if (session.backend === 'codex' && session.codexThreadId) {
      this.db.updateSession(session.id, { codexThreadId: null });
    }
  }

  /** The app and a terminal never write to the same CLI conversation at once. */
  private assertNotInTerminal(session: Session): void {
    const reason = this.terminals.blockedReason(session);
    if (reason) throw new TerminalHandoffError(reason);
  }

  /** The chat's Plan first switch. Turning it either way forgets an earlier plan. */
  setPlanFirst(sessionId: string, planFirst: boolean): void {
    if (this.db.setPlanFirst(sessionId, planFirst)) this.emitPlanFirst(sessionId);
  }

  /** Turns Plan first off and starts a normal turn that implements the proposed plan, optionally handing over to another agent/model/effort. */
  async approvePlan(
    sessionId: string,
    modelIdOrOptions?: string | { backend?: SessionBackend; modelId?: string | null; effort?: ThinkingMode }
  ): Promise<{ turnId: string; userMessage: StoredMessage; session: Session }> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new PlanApprovalError('Session not found.', 404);
    if (this.activeRuns.has(sessionId)) throw new PlanApprovalError('Wait for the reply to finish, then approve the plan.', 409);
    if (this.projectPlans.turnRules(sessionId)?.readOnly) {
      throw new PlanApprovalError('This chat only writes a plan or a job list, so it stays read-only.', 409);
    }
    if (!session.planFirst || !session.planProposed) {
      throw new PlanApprovalError('There is no plan to approve in this chat yet.', 409);
    }

    const opts =
      typeof modelIdOrOptions === 'string' || modelIdOrOptions === undefined
        ? { modelId: modelIdOrOptions }
        : modelIdOrOptions;
    const validBackends: SessionBackend[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'];
    const validEfforts: ThinkingMode[] = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
    if (opts.backend !== undefined && !validBackends.includes(opts.backend)) {
      throw new PlanApprovalError(`Unsupported backend: ${String(opts.backend)}`, 400);
    }
    if (opts.effort !== undefined && !validEfforts.includes(opts.effort)) {
      throw new PlanApprovalError(`Unsupported effort: ${String(opts.effort)}`, 400);
    }

    const targetBackend = opts.backend ?? session.backend;
    const patch: Partial<{
      backend: SessionBackend;
      modelId: string | null;
      claudeModel: string | null;
      antigravityModel: string | null;
      codexModel: string | null;
      thinkingMode: ThinkingMode;
    }> = {};
    if (opts.backend !== undefined && opts.backend !== session.backend) {
      patch.backend = opts.backend;
    }
    if (opts.modelId !== undefined) {
      const normalized = opts.modelId || null;
      if (targetBackend === 'lmstudio' && normalized !== session.modelId) patch.modelId = normalized;
      else if (targetBackend === 'claude-code' && normalized !== (session.claudeModel ?? null)) patch.claudeModel = normalized;
      else if (targetBackend === 'antigravity' && normalized !== (session.antigravityModel ?? null)) patch.antigravityModel = normalized;
      else if (targetBackend === 'codex' && normalized !== (session.codexModel ?? null)) patch.codexModel = normalized;
    }
    if (opts.effort !== undefined && opts.effort !== (session.thinkingMode ?? 'default')) {
      patch.thinkingMode = opts.effort;
    }

    const hasPatch = Object.keys(patch).length > 0;
    const prevSnapshot = hasPatch
      ? {
          backend: session.backend,
          modelId: session.modelId,
          claudeModel: session.claudeModel ?? null,
          antigravityModel: session.antigravityModel ?? null,
          codexModel: session.codexModel ?? null,
          thinkingMode: session.thinkingMode ?? 'default',
        }
      : null;

    if (hasPatch) this.db.updateSession(sessionId, patch);
    this.setPlanFirst(sessionId, false);
    const localOverrideModelId =
      targetBackend === 'lmstudio' && opts.modelId ? opts.modelId : undefined;
    try {
      const result = await this.startTurn(sessionId, APPROVE_PLAN_PROMPT, localOverrideModelId);
      return { ...result, session: this.db.getSession(sessionId)! };
    } catch (err) {
      // Nothing started: restore the previous agent/model/effort and keep the plan waiting for approval
      if (prevSnapshot) this.db.updateSession(sessionId, prevSnapshot);
      if (this.db.setPlanFirst(sessionId, true, true)) this.emitPlanFirst(sessionId);
      throw err;
    }
  }

  /** Tells every window: a stale "off" switch would look like writes are allowed when they aren't, and the reverse. */
  private emitPlanFirst(sessionId: string): void {
    const session = this.db.getSession(sessionId);
    if (!session) return;
    this.emit({
      type: 'plan_first_changed',
      sessionId,
      planFirst: session.planFirst === true,
      planProposed: session.planProposed === true,
    });
  }

  async startTurn(...args: Parameters<SessionManager['launchTurn']>): Promise<{ turnId: string; userMessage: StoredMessage }> {
    const session = this.db.getSession(args[0]);
    if (session) this.assertNotInTerminal(session);
    const starting = { sessionId: args[0] };
    this.startingTurns.add(starting);
    try {
      return await this.launchTurn(...args);
    } finally {
      this.startingTurns.delete(starting);
    }
  }

  // ---- "Check game visually" (folders with a project.godot) ----

  private readonly godotChecks = new Map<string, AbortController>();

  async godotCheckInfo(sessionId: string): Promise<{ available: boolean; running: boolean }> {
    const session = this.db.getSession(sessionId);
    const folder = session && (session.worktreePath || this.db.getWorkspace(session.workspaceId)?.path);
    return {
      available: folder ? await isGodotProject(folder) : false,
      running: this.godotChecks.has(sessionId),
    };
  }

  cancelGodotCheck(sessionId: string): void {
    this.godotChecks.get(sessionId)?.abort();
  }

  /** Records a second of the game and starts a read-only turn with the frames and the log. */
  async startGodotCheck(
    sessionId: string,
    input: { scene?: string; criteria?: string; modelId?: string }
  ): Promise<{ turnId: string; userMessage: StoredMessage }> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const workspace = this.db.getWorkspace(session.workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${session.workspaceId}`);
    this.assertNotInTerminal(session);
    if (this.activeRuns.has(sessionId) || this.godotChecks.has(sessionId)) {
      throw new GodotCheckError('busy', 'Wait for this chat to finish, then run the check.');
    }
    const controller = new AbortController();
    this.godotChecks.set(sessionId, controller);
    try {
      // Before running the game: no point recording frames the model can't see
      if (session.backend === 'lmstudio') await this.assertModelReadsImages(input.modelId || session.modelId);
      const settings = this.db.getSettings();
      const capture = await captureGodotFrames({
        projectDir: session.worktreePath || workspace.path,
        scene: input.scene,
        fallbackGodotPath: (settings.mcpServers ?? []).find((s) => s.name.toLowerCase() === 'godot')?.env?.GODOT_PATH,
        signal: controller.signal,
      });
      const attach = (name: string, kind: 'image' | 'file', mimeType: string, data: string): MessageAttachment => ({
        id: `att_${crypto.randomUUID().slice(0, 8)}`,
        name,
        kind,
        mimeType,
        size: Buffer.from(data, 'base64').length,
        data,
      });
      return await this.startTurn(
        sessionId,
        buildGodotCheckPrompt(capture, input.criteria),
        input.modelId,
        [
          ...capture.frames.map((f) => attach(f.name, 'image', 'image/png', f.data)),
          attach('godot-log.txt', 'file', 'text/plain', Buffer.from(capture.log, 'utf8').toString('base64')),
        ],
        { readOnly: true }
      );
    } finally {
      this.godotChecks.delete(sessionId);
    }
  }

  private async assertModelReadsImages(modelId: string | null | undefined): Promise<void> {
    const settings = this.db.getSettings();
    const { models } =
      settings.localProvider === 'native'
        ? await this.native.listModelInfos()
        : await (await this.createLLMClient()).listModels();
    const wanted = modelId || settings.defaultModelId;
    const model = models.find((m) => m.id === wanted) ?? models.find((m) => m.state === 'loaded');
    if (model?.vision === false) {
      throw new GodotCheckError(
        'no_image_support',
        `The model "${model.name}" can't read images. Pick a vision model (for the built-in engine, with its vision projector downloaded and turned on), or use a Claude Code, Codex or Antigravity chat.`
      );
    }
  }

  private async launchTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    incomingAttachments: MessageAttachment[] = [],
    options: {
      /** Text the model sees after the prompt but that is not stored in the visible message (job chain footer). */
      modelNote?: string;
      /**
       * Writes are denied in every approval mode and nothing is committed (code review turns).
       * Left out, the chat's Plan first switch decides.
       */
      readOnly?: boolean;
      /** Folder to run in instead of the chat's own (a review of a worktree chat's work). */
      cwd?: string;
      /** Codex chats: run this turn with `codex exec`, which never waits for an approval (schedules). */
      codexExec?: boolean;
    } = {}
  ): Promise<{ turnId: string; userMessage: StoredMessage }> {
    if (this.activeRuns.has(sessionId)) {
      throw new Error('This session already has an active turn running.');
    }

    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const workspace = this.db.getWorkspace(session.workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${session.workspaceId}`);
    }
    if (this.relocating.has(workspace.id)) {
      throw new Error("This group's folder is being moved. Send again in a moment.");
    }
    if (this.cliUpdates.isUpdating(session.backend)) {
      throw new Error("This chat's agent is being updated. Send again when the update finishes.");
    }

    // Chats that draft a plan or a job list are read-only like Plan first, whatever their switch says
    const planChat = options.readOnly === true ? null : this.projectPlans.turnRules(sessionId);
    const planTurn = planChat?.readOnly === true || (options.readOnly === undefined && session.planFirst === true);
    const readOnly = options.readOnly === true || planTurn;

    if (!readOnly && !workspace.trusted && session.approvalMode === 'auto-all') {
      throw new WorkspaceTrustError(
        'This workspace is untrusted. Trust this workspace in Chat Settings → Security & Sandbox (or click "Trust this workspace" in the banner) before running in Auto-All mode.'
      );
    }

    const runtimeSafety = this.workspaceRuntimeSafety(workspace);
    await this.assertSandboxReady(runtimeSafety.sandbox);

    if (!readOnly) await this.prepareAutoSync(session, workspace);

    const effectiveWorkspacePath = options.cwd || session.worktreePath || workspace.path;
    const existingMessages = this.db.listMessages(sessionId, true);
    // Agent switched mid-chat: give the new agent the transcript and the current git state
    const lastBackendKey = `lastTurnBackend:${sessionId}`;
    const lastBackend = this.db.getMeta<SessionBackend>(lastBackendKey);
    const handoffFrom =
      lastBackend && lastBackend !== session.backend && existingMessages.length > 0 ? lastBackend : null;
    const handoffNote = handoffFrom ? await buildHandoffNote(handoffFrom, effectiveWorkspacePath) : '';
    if (lastBackend !== session.backend) this.db.setMeta(lastBackendKey, session.backend);
    // Chat sync: first turn here of a chat last written on another computer. The CLI session ids
    // were cleared on import; by default the agent gets a short app-built recap instead of the
    // whole transcript (chatSyncFullHistory = replay it, like a handover).
    const synced = await this.chatSync.takeTurnNote(session, existingMessages, effectiveWorkspacePath, Boolean(handoffNote));
    const turnNote = [synced.note, handoffNote].filter(Boolean).join('\n\n');
    // History the CLI replays when it has no session: none with the short recap
    const cliHistory = synced.replayHistory ? existingMessages : [];
    const effectivePrompt =
      prompt.trim() ||
      (incomingAttachments.length > 0
        ? `Please inspect the attached ${incomingAttachments.length === 1 ? 'file' : 'files'}.`
        : '');

    const { attachmentsDir, fullAttachments, storedAttachments, userImages } =
      await this.prepareTurnAttachments(sessionId, incomingAttachments);

    // @ mentions: the local loop gets the content as attachments; CLIs get paths + diff / logs
    // A review's prompt is app-built and may quote "@..." from the diff; a plan turn is the user's own message
    const mentions = options.readOnly
      ? []
      : await resolveMentions(effectivePrompt, this.mentionContext(effectiveWorkspacePath));
    const commandNote = await agentCommandNote(effectivePrompt, session.backend, effectiveWorkspacePath);
    if (session.backend === 'lmstudio') storedAttachments.push(...mentionAttachments(mentions));
    const manualChainFooter =
      !readOnly && !options.modelNote
        ? await this.chains.resumeJobForManualTurn(session, effectiveWorkspacePath)
        : null;
    const planNote = planTurn && !planChat?.readOnly ? PLAN_FIRST_NOTE : '';
    const notes = [options.modelNote?.trim(), manualChainFooter?.trim(), planNote, planChat?.note].filter(Boolean);
    const modelNote = notes.length > 0 ? `\n\n${notes.join('\n\n')}` : '';
    const cliPrompt =
      (mentions.length > 0 ? `${effectivePrompt}\n\n${mentionCliNote(mentions)}` : effectivePrompt) + modelNote;

    // ---- Claude Code CLI Backend ----
    if (session.backend === 'claude-code') {
      if (existingMessages.length === 0 && session.title === 'New Chat') {
        const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 56);
        this.db.updateSession(sessionId, { title: autoTitle || 'New Chat' });
      }

      const turnId = `turn_${crypto.randomUUID().slice(0, 10)}`;
      const userMessage: StoredMessage = {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        sessionId,
        turnId,
        role: 'user',
        content: effectivePrompt,
        images: userImages.length > 0 ? userImages : undefined,
        attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
        createdAt: Date.now(),
      };
      this.db.insertMessage(userMessage);

      const controller = new AbortController();
      this.startRun(sessionId, { turnId, controller, readOnly, planTurn });
      this.emit({ type: 'turn_start', sessionId, turnId, userMessage });

      this.superviseTurn({ sessionId, turnId, prompt: effectivePrompt, label: 'Claude Code' }, () => runClaudeCodeTurn({
        readOnly,
        // On a handover, start a fresh Claude session from the full transcript (its old one misses other agents' turns)
        prompt: withCliHistory(cliHistory, handoffFrom ? null : session.claudeSessionId, cliPrompt, turnNote, commandNote),
        attachments: fullAttachments,
        attachmentsDir,
        workspacePath: effectiveWorkspacePath,
        sessionId,
        turnId,
        approvalMode: readOnly ? 'ask' : session.approvalMode,
        claudeSessionId: handoffFrom ? null : session.claudeSessionId,
        model: session.claudeModel,
        // Claude can't fully disable thinking; 'Off' maps to its lowest effort
        effort:
          !session.thinkingMode || session.thinkingMode === 'default'
            ? null
            : session.thinkingMode === 'none'
              ? 'low'
              : session.thinkingMode,
        onUsage: (windows) => this.db.setMeta('claudeUsage', { windows, updatedAt: Date.now() }),
        checkpoints: this.checkpoints,
        signal: controller.signal,
        onEvent: (event) => this.emit(event),
        onMessagePersist: (msg) => this.db.insertMessage(msg),
        plan: session.plan,
        onPlanPersist: (plan) => this.db.updateSession(sessionId, { plan }),
        onClaudeSessionId: (cid) => {
          if (cid !== session.claudeSessionId) {
            this.db.updateSession(sessionId, { claudeSessionId: cid });
          }
        },
        onCheckpointPersist: (cp) => {
          this.db.insertCheckpoint(cp);
        },
        onApprovalModeChange: (mode) => {
          this.db.updateSession(sessionId, { approvalMode: mode });
        },
        getPermissionRules: () => this.db.getPermissionRules(session.workspaceId),
        baselineSafety: runtimeSafety.baselineSafety,
        envHygiene: runtimeSafety.envHygiene,
        sandbox: runtimeSafety.sandbox,
        disableRepoMcp: !workspace.trusted,
        requestApproval: this.pendingApprovals.asker(controller.signal),
      }));

      return { turnId, userMessage };
    }

    // ---- Google Antigravity CLI Backend (`agy`) ----
    if (session.backend === 'antigravity') {
      if (existingMessages.length === 0 && session.title === 'New Chat') {
        const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 56);
        this.db.updateSession(sessionId, { title: autoTitle || 'New Chat' });
      }

      const turnId = `turn_${crypto.randomUUID().slice(0, 10)}`;
      const userMessage: StoredMessage = {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        sessionId,
        turnId,
        role: 'user',
        content: effectivePrompt,
        images: userImages.length > 0 ? userImages : undefined,
        attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
        createdAt: Date.now(),
      };
      this.db.insertMessage(userMessage);

      const controller = new AbortController();
      this.startRun(sessionId, { turnId, controller, readOnly, planTurn });
      this.emit({ type: 'turn_start', sessionId, turnId, userMessage });

      this.superviseTurn({ sessionId, turnId, prompt: effectivePrompt, label: 'Antigravity' }, async () => {
        let agyAttachmentsDir = attachmentsDir;
        if (!agyAttachmentsDir) {
          const existingAttachmentsDir = path.join(getLocalCodeHome(), 'attachments', sessionId);
          if (await fs.access(existingAttachmentsDir).then(() => true, () => false)) {
            agyAttachmentsDir = existingAttachmentsDir;
          }
        }

        return runAntigravityTurn({
          readOnly,
          prompt: withCliHistory(
            cliHistory,
            handoffFrom ? null : session.antigravityConversationId,
            cliPrompt,
            turnNote,
            commandNote
          ),
          attachments: fullAttachments,
          attachmentsDir: agyAttachmentsDir,
          workspacePath: effectiveWorkspacePath,
          sessionId,
          turnId,
          approvalMode: readOnly ? 'ask' : session.approvalMode,
          antigravityConversationId: handoffFrom ? null : session.antigravityConversationId,
          model: session.antigravityModel,
          effort: cappedEffort(session.thinkingMode) ?? null,
          checkpoints: this.checkpoints,
          signal: controller.signal,
          onEvent: (event) => this.emit(event),
          onMessagePersist: (msg) => this.db.insertMessage(msg),
          onPlanPersist: (plan) => this.db.updateSession(sessionId, { plan }),
          onConversationId: (cid) => {
            if (cid !== session.antigravityConversationId) {
              this.db.updateSession(sessionId, { antigravityConversationId: cid });
            }
          },
          onCheckpointPersist: (cp) => {
            this.db.insertCheckpoint(cp);
          },
          envHygiene: runtimeSafety.envHygiene,
          sandbox: runtimeSafety.sandbox,
        });
      });

      return { turnId, userMessage };
    }

    // ---- OpenAI Codex CLI Backend (`codex app-server`, or `codex exec`) ----
    if (session.backend === 'codex') {
      if (existingMessages.length === 0 && session.title === 'New Chat') {
        const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 56);
        this.db.updateSession(sessionId, { title: autoTitle || 'New Chat' });
      }

      const turnId = `turn_${crypto.randomUUID().slice(0, 10)}`;
      const userMessage: StoredMessage = {
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        sessionId,
        turnId,
        role: 'user',
        content: effectivePrompt,
        images: userImages.length > 0 ? userImages : undefined,
        attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
        createdAt: Date.now(),
      };
      this.db.insertMessage(userMessage);

      const controller = new AbortController();
      this.startRun(sessionId, { turnId, controller, readOnly, planTurn });
      this.emit({ type: 'turn_start', sessionId, turnId, userMessage });

      const codexThreadId = handoffFrom ? null : session.codexThreadId;
      const noteExecTurn = (why: Pick<CodexExecTurn, 'reason' | 'detail'>) => {
        const detail = why.detail && sanitizeTurnFailure(why.detail).error;
        const execTurn: CodexExecTurn = { turnId, readOnly, reason: why.reason, ...(detail ? { detail } : {}) };
        this.db.saveCodexExecTurn(sessionId, execTurn);
        this.emit({ type: 'codex_exec_turn', sessionId, turnId, execTurn });
      };
      // Code reviews stay on `codex exec`, like the runs of a schedule
      const exec =
        options.codexExec === true || options.readOnly === true || this.db.getSettings().codexTransport === 'exec';
      if (options.codexExec) noteExecTurn({ reason: 'schedule' });
      this.superviseTurn({ sessionId, turnId, prompt: effectivePrompt, label: 'Codex' }, () => runCodexChatTurn({
        exec,
        onFallback: noteExecTurn,
        promptWithRecap: withCliHistory(existingMessages, null, cliPrompt, turnNote),
        options: {
          readOnly,
          prompt: withCliHistory(cliHistory, codexThreadId, cliPrompt, turnNote),
          attachments: fullAttachments,
          workspacePath: effectiveWorkspacePath,
          sessionId,
          turnId,
          approvalMode: readOnly ? 'ask' : session.approvalMode,
          codexThreadId,
          model: session.codexModel,
          effort: session.thinkingMode,
          checkpoints: this.checkpoints,
          signal: controller.signal,
          onEvent: (event) => this.emit(event),
          onMessagePersist: (msg) => this.db.insertMessage(msg),
          onPlanPersist: (plan) => this.db.updateSession(sessionId, { plan }),
          onThreadId: (id) => {
            if (id !== session.codexThreadId) this.db.updateSession(sessionId, { codexThreadId: id });
          },
          onCheckpointPersist: (cp) => {
            this.db.insertCheckpoint(cp);
          },
          onApprovalModeChange: (mode) => {
            this.db.updateSession(sessionId, { approvalMode: mode });
          },
          getPermissionRules: () => this.db.getPermissionRules(session.workspaceId),
          baselineSafety: runtimeSafety.baselineSafety,
          envHygiene: runtimeSafety.envHygiene,
          sandbox: runtimeSafety.sandbox,
          requestApproval: this.pendingApprovals.asker(controller.signal),
        },
      }));

      return { turnId, userMessage };
    }

    // ---- Local model backend: LM Studio or built-in engine (with per-session MCP tools) ----
    // The prompt is shown right away; resolving the model (which may load it) happens after turn_start.
    if (existingMessages.length === 0 && session.title === 'New Chat') {
      const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 56);
      this.db.updateSession(sessionId, { title: autoTitle || 'New Chat' });
    }

    const turnId = `turn_${crypto.randomUUID().slice(0, 10)}`;
    const userMessage: StoredMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      sessionId,
      turnId,
      role: 'user',
      content: effectivePrompt,
      images: userImages.length > 0 ? userImages : undefined,
      attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
      createdAt: Date.now(),
    };
    this.db.insertMessage(userMessage);

    let history = this.db.listMessages(sessionId, false);
    if (turnNote || modelNote) {
      // The model sees the handover / synced-chat note and the model note; the stored message stays as the user typed it
      history = history.map((m) =>
        m.id === userMessage.id ? { ...m, content: `${turnNote ? `${turnNote}\n\n` : ''}${m.content}${modelNote}` } : m
      );
    }
    const controller = new AbortController();
    this.startRun(sessionId, { turnId, controller, readOnly, planTurn, modelId: overrideModelId });

    this.emit({ type: 'turn_start', sessionId, turnId, userMessage });

    this.superviseTurn({ sessionId, turnId, prompt: effectivePrompt, label: 'Local model' }, (run) =>
      this.runLocalTurn({
        run,
        session,
        workspace,
        runtimeSafety,
        sessionId,
        turnId,
        overrideModelId,
        effectiveWorkspacePath,
        history,
        controller,
        readOnly,
      })
    );

    return { turnId, userMessage };
  }

  /** Second half of a local-model turn: resolve/load the model, then run the agent loop. */
  private async runLocalTurn(args: {
    run: ActiveRun;
    session: Session;
    workspace: Workspace;
    runtimeSafety: { baselineSafety: boolean; envHygiene: EnvHygieneOptions | boolean; sandbox?: SandboxConfig };
    sessionId: string;
    turnId: string;
    overrideModelId?: string;
    effectiveWorkspacePath: string;
    history: StoredMessage[];
    controller: AbortController;
    readOnly: boolean;
  }): Promise<void> {
    const { run, session, workspace, runtimeSafety, sessionId, turnId, effectiveWorkspacePath, history, controller } = args;
    // Until the agent starts nothing can have changed in the folder, however the turn ends
    run.skipSync = true;
    let loaded = false;
    let settled = false;
    // Stop must end the turn even while the model loads, and a load that never finishes ends with an error
    const resolved = await untilAbortOrTimeout(
      this.resolveModelAndContext(args.overrideModelId ?? session.modelId, (info) => {
        if (settled || controller.signal.aborted) return;
        loaded = true;
        this.emit({ type: 'model_loading', sessionId, turnId, ...info });
      }),
      controller.signal,
      this.modelLoadTimeoutMs,
      () =>
        `The local model did not finish loading within ${formatDuration(this.modelLoadTimeoutMs)}. ` +
        'Check the built-in engine in Settings → Local models (its log shows why), then try again.'
    ).finally(() => {
      settled = true;
    });
    if (!resolved || controller.signal.aborted) {
      this.emit({ type: 'turn_complete', sessionId, turnId, status: 'aborted' });
      return;
    }
    const { modelId, maxContextTokens } = resolved;
    if (loaded) this.emit({ type: 'model_ready', sessionId, turnId, modelId, contextLength: maxContextTokens });
    if (session.modelId !== modelId) this.db.updateSession(sessionId, { modelId });

    // Build enabled MCP server tools; runAgentTurn registers them directly when <=8 or defers behind `search_tools`.
    // In an untrusted workspace, block auto-starting repo-configured MCP servers.
    const registry = new ToolRegistry();
    const rawEnabledMcpIds = args.readOnly ? [] : (session.enabledMcpServers ?? []);
    const enabledMcpIds = workspace.trusted
      ? rawEnabledMcpIds
      : await this.filterUntrustedRepoMcpIds(rawEnabledMcpIds, workspace, effectiveWorkspacePath);
    const mcpContext: McpConnectionContext = {
      workspaceId: workspace.id,
      workspacePath: effectiveWorkspacePath,
      sandbox: runtimeSafety.sandbox,
      envHygiene: runtimeSafety.envHygiene,
      assertSandboxReady: runtimeSafety.sandbox
        ? () => this.assertSandboxReady(runtimeSafety.sandbox)
        : undefined,
    };
    const mcpTools =
      enabledMcpIds.length > 0 ? await this.mcp.buildAgentToolsForServers(enabledMcpIds, mcpContext) : [];

    // Search by meaning: offered only once this folder's index is ready
    const searchCode = await this.codeSearch.forTurn(session.workspaceId, effectiveWorkspacePath).catch(() => null);
    if (searchCode) registry.register(searchCodeTool);

    // Native LSP symbol navigation: offered only when at least one language server is available for this workspace
    if (await this.lsp.hasAvailableServer(effectiveWorkspacePath).catch(() => false)) {
      for (const t of lspSymbolTools) {
        registry.register(t);
      }
    }

    const settings = this.db.getSettings();
    const isNative = settings.localProvider === 'native';
    const projectMemoryResult = await readProjectMemory(effectiveWorkspacePath).catch(() => null);
    const llm = await this.createLLMClient();
    if (isNative) {
      if (args.readOnly) {
        this.native.markSlotDirty();
      } else {
        await this.native.prepareSlotForSession(sessionId);
      }
    }
    run.skipSync = false;
    try {
      await runAgentTurn({
      llm,
      model: modelId,
      maxContextTokens,
      workspacePath: effectiveWorkspacePath,
      sessionId,
      turnId,
      history,
      compactedSummary: session.compactedSummary,
      plan: session.plan,
      approvalMode: args.readOnly ? 'ask' : session.approvalMode,
      readOnly: args.readOnly,
      systemPrompt: resolveSystemPrompt(settings, session),
      includeProjectInstructions: session.includeProjectInstructions !== false,
      projectMemory: projectMemoryResult?.content || undefined,
      captureMemoryBeforeCompact: !args.readOnly && Boolean(settings.memoryAutoCapture),
      repoMapTokens: settings.repoMapTokens,
      acquireSubagentHelper: (request) => this.smallJobs.acquireHelper(request),
      reasoningEffort: cappedEffort(session.thinkingMode),
      tools: registry,
      mcpTools,
      git: this.git,
      checkpoints: this.checkpoints,
      github: this.github,
      processes: this.processes,
      getGitHubToken: () => this.credentials.getGitHubToken(),
      signal: controller.signal,
      onEvent: (event) => this.emit(event),
      onMessagePersist: (msg) => this.db.insertMessage(msg),
      onPlanPersist: (plan) => {
        this.db.updateSession(sessionId, { plan });
      },
      onCompactionPersist: (summary, droppedIds) => {
        this.db.markMessagesCompacted(droppedIds);
        this.db.updateSession(sessionId, { compactedSummary: summary });
      },
      onApprovalModeChange: (mode) => {
        this.db.updateSession(sessionId, { approvalMode: mode });
      },
      onCheckpointPersist: (cp) => {
        this.db.insertCheckpoint(cp);
      },
      getPermissionRules: () => this.db.getPermissionRules(session.workspaceId),
      baselineSafety: runtimeSafety.baselineSafety,
      envHygiene: runtimeSafety.envHygiene,
      sandbox: runtimeSafety.sandbox,
      assertSandboxReady: runtimeSafety.sandbox
        ? () => this.assertSandboxReady(runtimeSafety.sandbox)
        : undefined,
      trustedHooksHash: workspace.trusted ? this.db.getTrustedHooksHash(session.workspaceId) : null,
      diagnostics: this.lsp,
      searchCode: searchCode ?? undefined,
      getCheckCommand: () => this.db.getCheckCommand(session.workspaceId),
      requestApproval: this.pendingApprovals.asker(controller.signal),
    });
    } finally {
      if (isNative && !args.readOnly) {
        await this.native.saveActiveSlot(sessionId);
      }
    }
  }

  /**
   * `/btw`: answers a side question without storing anything in the chat or its CLI session.
   * Works while a turn runs, except on the built-in engine without a helper model: its main model
   * serves one request at a time.
   */
  async askSideQuestion(
    sessionId: string,
    question: string,
    signal?: AbortSignal
  ): Promise<{ answer: string; via: 'fork' | 'transcript' }> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('Session not found.');
    // Uses the agent's quota beside any run of it, so that run's quota delta can't be trusted
    this.runSamples.disturb(session.backend);
    const workspace = this.db.getWorkspace(session.workspaceId);
    if (!workspace) throw new Error('Workspace not found.');
    const runtimeSafety = this.workspaceRuntimeSafety(workspace);
    const cwd = session.worktreePath || workspace.path;
    const history = this.db.listMessages(sessionId, true);
    const framed = sideQuestionPrompt(question);

    if (session.backend === 'claude-code') {
      await this.assertSandboxReady(runtimeSafety.sandbox);
      const answer = await askCliSideQuestion({
        provider: 'claude-code',
        prompt: withCliHistory(history, session.claudeSessionId, framed),
        cwd,
        claudeSessionId: session.claudeSessionId,
        model: session.claudeModel,
        effort:
          !session.thinkingMode || session.thinkingMode === 'default'
            ? null
            : session.thinkingMode === 'none'
              ? 'low'
              : session.thinkingMode,
        signal,
        envHygiene: runtimeSafety.envHygiene,
        sandbox: runtimeSafety.sandbox,
        ...this.sideQuestionTestHooks,
      });
      return { answer, via: session.claudeSessionId ? 'fork' : 'transcript' };
    }

    if (session.backend === 'antigravity') {
      await this.assertSandboxReady(runtimeSafety.sandbox);
      // `agy` has no fork flag: send the recent transcript to a fresh call instead
      const answer = await askCliSideQuestion({
        provider: 'antigravity',
        prompt: withCliHistory(history, null, framed),
        cwd,
        model: session.antigravityModel,
        effort: cappedEffort(session.thinkingMode) ?? null,
        signal,
        envHygiene: runtimeSafety.envHygiene,
        sandbox: runtimeSafety.sandbox,
        ...this.sideQuestionTestHooks,
      });
      return { answer, via: 'transcript' };
    }

    if (session.backend === 'codex') {
      await this.assertSandboxReady(runtimeSafety.sandbox);
      // Forking would copy the session to disk: send the recent transcript to a fresh call instead
      const answer = await askCliSideQuestion({
        provider: 'codex',
        prompt: withCliHistory(history, null, framed),
        cwd,
        model: session.codexModel,
        effort: codexEffort(session.thinkingMode),
        signal,
        envHygiene: runtimeSafety.envHygiene,
        sandbox: runtimeSafety.sandbox,
        ...this.sideQuestionTestHooks,
      });
      return { answer, via: 'transcript' };
    }

    const messages: LLMMessage[] = [
      { role: 'system', content: 'You answer short side questions about an ongoing coding conversation.' },
      { role: 'user', content: withCliHistory(history, null, framed) },
    ];
    const isNative = this.db.getSettings().localProvider === 'native';
    const answer = await this.smallJobs.run(
      {
        mainModelId: session.modelId,
        promptTokens: estimateMessagesTokens(messages),
        replyTokens: SIDE_ANSWER_TOKENS,
        signal,
      },
      async ({ llm, modelId, isHelper }) => {
        if (isNative && !isHelper) this.native.markSlotDirty();
        const result = await llm.streamChat({
          model: modelId,
          messages,
          maxTokens: SIDE_ANSWER_TOKENS,
          reasoningEffort: cappedEffort(session.thinkingMode),
          signal,
        });
        const text = stripThinkingBlocks(result.content).trim();
        if (!text) throw new Error('The model returned an empty answer.');
        return text;
      },
      () => {
        const busy = isNative && [...this.activeRuns.keys()].some((id) => this.db.getSession(id)?.backend === 'lmstudio');
        if (busy) {
          throw new Error(
            'The built-in engine is busy with a turn (it runs one model at a time). Ask again when the turn finishes.'
          );
        }
      }
    );
    return { answer, via: 'transcript' };
  }

  /** Test hooks: fake CLI binaries for `/btw`, and a stand-in for opening a real terminal window. */
  sideQuestionTestHooks: {
    binaryOverride?: string;
    argsOverride?: string[];
    terminalLauncher?: (launch: TerminalLaunch, cwd: string) => void;
    findAgentBinary?: OpenCliTerminalOptions['findAgentBinary'];
    historyHomes?: CliHistoryHomes;
  } = {};

  /** `/compact` (local-model chats): folds older messages into the summary now, like the automatic 72% rule. */
  compactNow(sessionId: string): { droppedCount: number; summary: string | null } {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error('Session not found.');
    if (session.backend !== 'lmstudio') throw new Error('/compact here only applies to local-model chats.');
    if (this.isRunning(sessionId)) throw new Error('Wait for the turn to finish before compacting.');
    const history = this.db.listMessages(sessionId, false);
    const compacted = compactHistory(history, session.compactedSummary);
    if (!compacted) return { droppedCount: 0, summary: session.compactedSummary ?? null };
    this.db.markMessagesCompacted(compacted.dropped.map((m) => m.id));
    this.db.updateSession(sessionId, { compactedSummary: compacted.summary });
    this.emit({
      type: 'compaction',
      sessionId,
      turnId: 'manual',
      summary: compacted.summary,
      droppedCount: compacted.dropped.length,
    });
    return { droppedCount: compacted.dropped.length, summary: compacted.summary };
  }

  abortTurn(sessionId: string): boolean {
    const run = this.activeRuns.get(sessionId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  resolveApproval(approvalId: string, decision: ApprovalDecision): boolean {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return false;
    let effectiveDecision = decision;
    if (decision.upgradeMode === 'auto-all') {
      const session = this.db.getSession(pending.request.sessionId);
      const workspace = session ? this.db.getWorkspace(session.workspaceId) : null;
      if (workspace && !workspace.trusted) {
        effectiveDecision = { ...decision, upgradeMode: undefined };
      }
    }
    // "Always allow this" (not the Auto-All button, which changes the mode instead)
    const suggested = pending.request.suggestedRule;
    if (effectiveDecision.approved && effectiveDecision.rememberPermission && !decision.upgradeMode && suggested) {
      this.addPermissionRule(pending.request.sessionId, { ...suggested, action: 'allow' });
    }
    pending.resolve(effectiveDecision);
    return true;
  }

  workspaceRuntimeSafety(workspace: Workspace): {
    baselineSafety: boolean;
    envHygiene: EnvHygieneOptions | boolean;
    sandbox?: SandboxConfig;
  } {
    const baselineSafety = workspace.baselineSafetyEnabled !== false;
    const mode = workspace.sandboxMode ?? 'off';
    const extraReadOnlyPaths = workspace.sandboxExtraReadOnlyPaths ?? [];
    const sandbox: SandboxConfig | undefined =
      mode !== 'off'
        ? {
            mode,
            allowNetwork: Boolean(workspace.sandboxAllowNetwork),
            ...(workspace.sandboxContainerImage ? { containerImage: workspace.sandboxContainerImage } : {}),
            ...(extraReadOnlyPaths.length > 0 ? { extraReadOnlyPaths } : {}),
          }
        : undefined;
    return { baselineSafety, envHygiene: true, sandbox };
  }

  async assertSandboxReady(sandbox?: SandboxConfig): Promise<void> {
    if (!sandbox || sandbox.mode === 'off') return;
    const availability = await this.detectSandboxes();
    if (sandbox.mode === 'bwrap' && !availability.bwrap.available) {
      throw new SandboxUnavailableError(
        'bwrap',
        availability.bwrap.reason ||
          'Bubblewrap (bwrap) sandbox is configured for this workspace, but bwrap is unavailable on this machine.'
      );
    }
    if (sandbox.mode === 'container' && !availability.container.available) {
      throw new SandboxUnavailableError(
        'container',
        availability.container.reason ||
          'Container sandbox is configured for this workspace, but neither Docker nor Podman is available.'
      );
    }
    if (sandbox.extraReadOnlyPaths && sandbox.extraReadOnlyPaths.length > 0) {
      const check = validateSandboxExtraReadOnlyPaths(sandbox.extraReadOnlyPaths);
      if (!check.ok) {
        throw new SandboxUnavailableError(
          sandbox.mode,
          `${check.error} Remove or update it in Security & Sandbox settings.`
        );
      }
    }
  }

  /** Resolves the workspace's sandbox config and verifies it is available (fail-closed). */
  async getReadyWorkspaceSandbox(workspaceId: string): Promise<SandboxConfig | undefined> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) return undefined;
    const { sandbox } = this.workspaceRuntimeSafety(workspace);
    await this.assertSandboxReady(sandbox);
    return sandbox;
  }

  /**
   * Builds the per-folder MCP connection context (workspace path, sandbox, env hygiene,
   * and fail-closed readiness check) for a session or workspace. Returns `undefined` when
   * no folder is involved (Settings / host context).
   */
  mcpConnectionContext(
    workspaceId?: string | null,
    sessionId?: string | null
  ): McpConnectionContext | undefined {
    const session = sessionId ? this.db.getSession(sessionId) : null;
    const resolvedWorkspaceId = session?.workspaceId ?? workspaceId ?? null;
    if (!resolvedWorkspaceId) return undefined;
    const workspace = this.db.getWorkspace(resolvedWorkspaceId);
    if (!workspace) return undefined;
    const effectivePath = (session?.workspaceId === workspace.id && session.worktreePath) || workspace.path;
    const runtimeSafety = this.workspaceRuntimeSafety(workspace);
    return {
      workspaceId: workspace.id,
      workspacePath: effectivePath,
      sandbox: runtimeSafety.sandbox,
      envHygiene: runtimeSafety.envHygiene,
      assertSandboxReady: runtimeSafety.sandbox
        ? () => this.assertSandboxReady(runtimeSafety.sandbox)
        : undefined,
    };
  }

  /**
   * Filters out repo-configured MCP servers when running inside an untrusted workspace:
   * - servers imported from this workspace's repo config (`repoWorkspaceId === workspace.id`)
   * - servers matching names declared in `<workspace>/.mcp.json`
   * - stdio servers whose command path resolves inside the untrusted workspace folder
   */
  private async filterUntrustedRepoMcpIds(
    serverIds: string[],
    workspace: Workspace,
    effectiveWorkspacePath: string
  ): Promise<string[]> {
    if (serverIds.length === 0) return [];
    const repoServerNames = new Set<string>();
    for (const dir of new Set([workspace.path, effectiveWorkspacePath])) {
      try {
        const raw = await fs.readFile(path.join(dir, '.mcp.json'), 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const entries = (parsed.mcpServers ?? parsed) as Record<string, unknown>;
        if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
          for (const name of Object.keys(entries)) repoServerNames.add(name);
        }
      } catch {
        // No readable .mcp.json in this folder
      }
    }
    const normRoot = (p: string) => {
      const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    const roots = [normRoot(workspace.path), normRoot(effectiveWorkspacePath)];
    const isInsideUntrustedRepo = (cmd: string): boolean => {
      if (!cmd) return false;
      if (cmd.startsWith('./') || cmd.startsWith('.\\') || cmd.startsWith('../') || cmd.startsWith('..\\')) {
        return true;
      }
      if (!path.isAbsolute(cmd)) return false;
      const n = normRoot(cmd);
      return roots.some((root) => n === root || n.startsWith(`${root}/`));
    };

    return serverIds.filter((id) => {
      const cfg = this.mcp.getServerStatus(id)?.config;
      if (!cfg) return false;
      if (cfg.repoWorkspaceId === workspace.id) return false;
      if (repoServerNames.has(cfg.name)) return false;
      if (cfg.transport === 'stdio' && cfg.command && isInsideUntrustedRepo(cfg.command)) return false;
      return true;
    });
  }

  /** Adds an allow / deny rule to the chat's workspace (skips an identical one). */
  addPermissionRule(
    sessionId: string,
    rule: { kind: PermissionRule['kind']; pattern: string; action: PermissionRule['action'] }
  ): PermissionRule[] | null {
    const session = this.db.getSession(sessionId);
    if (!session) return null;
    const rules = this.db.getPermissionRules(session.workspaceId);
    if (rules.some((r) => r.kind === rule.kind && r.action === rule.action && r.pattern === rule.pattern)) {
      return rules;
    }
    const next = sanitizePermissionRules([
      ...rules,
      { ...rule, id: `rule_${crypto.randomUUID().slice(0, 8)}`, createdAt: Date.now() },
    ]);
    this.db.setPermissionRules(session.workspaceId, next);
    return next;
  }

  /** Where `@diff` / `@process` read from for a workspace (or worktree) folder. */
  mentionContext(workspacePath: string): MentionContext {
    return {
      workspacePath,
      getDiff: async () => {
        const [unstaged, staged] = await Promise.all([
          this.git.getDiff(workspacePath),
          this.git.getDiff(workspacePath, { staged: true }),
        ]);
        return [staged, unstaged].filter((d) => d.trim()).join('\n');
      },
      listProcesses: () =>
        this.processes
          .list(workspacePath)
          .map((p) => ({ id: p.id, name: p.name, command: p.command, status: p.status })),
      getProcessLogs: (id, lines) => this.processes.getLogs(id, lines),
    };
  }
}

/** Adds the held-back and left-uncommitted files of a scoped turn commit to its git_sync result. */
export interface HeldBackFile {
  path: string;
  otherSessionId: string;
  otherTitle: string;
}

export interface FolderTurn {
  sessionId: string;
  title: string;
  /** False while a finished turn is still committing */
  running: boolean;
  files: string[];
}

/** What a message would run alongside: see `SessionManager.repoActivity`. */
export interface RepoActivity {
  turns: FolderTurn[];
  chains: Array<{ id: string; title: string; status: string }>;
}

function withTurnCommitReport(result: AutoSyncResult, plan: TurnCommitPlan | null, heldBackBy: HeldBackFile[] = []): AutoSyncResult {
  if (!plan || (plan.heldBack.length === 0 && plan.leftUncommitted.length === 0)) return result;
  const list = (files: string[]) => files.slice(0, 5).join(', ') + (files.length > 5 ? ` and ${files.length - 5} more` : '');
  const notes: string[] = [];
  if (plan.heldBack.length > 0) {
    notes.push(`Held back ${list(plan.heldBack)}: another chat running here changed it too, so the last of them commits it.`);
  }
  if (plan.leftUncommitted.length > 0) {
    notes.push(`Left ${list(plan.leftUncommitted)} uncommitted: changed outside any chat's tools while another chat is running here.`);
  }
  const nothing = result.status === 'nothing';
  return {
    ...result,
    status: nothing ? 'skipped' : result.status,
    message: [nothing ? 'Nothing was committed.' : result.message, ...notes].join(' '),
    heldBack: plan.heldBack.length > 0 ? plan.heldBack : undefined,
    heldBackBy: heldBackBy.length > 0 ? heldBackBy : undefined,
    leftUncommitted: plan.leftUncommitted.length > 0 ? plan.leftUncommitted : undefined,
  };
}

/**
 * Resolves with the promise's value, with `null` when the signal aborts first,
 * or rejects with `timeoutMessage()` when it takes longer than `ms`.
 */
function untilAbortOrTimeout<T>(work: Promise<T>, signal: AbortSignal, ms: number, timeoutMessage: () => string): Promise<T | null> {
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      resolve(null);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(timeoutMessage()));
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        done();
        resolve(v);
      },
      (err) => {
        done();
        reject(err);
      }
    );
  });
}

function formatDuration(ms: number): string {
  if (ms >= 60_000) {
    const m = Math.round(ms / 60_000);
    return `${m} minute${m === 1 ? '' : 's'}`;
  }
  const sec = Math.max(1, Math.round(ms / 1000));
  return `${sec} second${sec === 1 ? '' : 's'}`;
}
