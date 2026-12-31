import type { SpeculationMode } from '../native/speculation.js';

export type ApprovalMode = 'ask' | 'auto-edit' | 'auto-all';

export type SessionBackend = 'lmstudio' | 'claude-code' | 'antigravity' | 'codex';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export type ToolRiskLevel = 'read' | 'write' | 'shell' | 'network';

export interface MessageImage {
  mimeType: string;
  data: string; // base64
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'file';
  /** Path on disk where the daemon saved this attachment (outside the git repo) */
  savedPath?: string;
  /** Base64 file bytes (used in transport/multimodal input; stripped before persisting non-image metadata) */
  data?: string;
  /** Optional UTF-8 preview/body for small text/code files */
  textContent?: string;
  /** Added by an `@` mention (file, folder, `@diff`, `@process:<name>`); rebuilt on retry. */
  mention?: boolean;
}

export type LLMContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  parseError?: string;
}

export interface ToolExecutionResult {
  toolCallId: string;
  name: string;
  content: string;
  isError?: boolean;
  diff?: string;
  filePath?: string;
  images?: MessageImage[];
  metadata?: Record<string, unknown>;
}

export interface PlanItem {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: 'lmstudio' | 'openai-compatible' | 'native';
  state?: 'loaded' | 'not-loaded';
  contextLength: number;
  maxContextLength?: number;
  quantization?: string;
  architecture?: string;
  /** Whether the model reads images; unset when the server doesn't say */
  vision?: boolean;
}

/** Tokens one chat turn used. Input includes cached tokens; cost only when the agent reports it (Claude). */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  /** Part of inputTokens read from the prompt cache. */
  cachedInputTokens?: number;
  /** USD, as reported by the CLI (Claude's result event). */
  costUsd?: number;
  /** True when some counts are estimates (the server didn't report usage). */
  estimated?: boolean;
  /** Local models on llama-server only: measured speeds, in tokens per second. */
  promptTokensPerSecond?: number;
  outputTokensPerSecond?: number;
  /** Share (0–1) of speculative draft tokens that were accepted. */
  draftAcceptance?: number;
}

/** A turn's usage as stored by the daemon. */
export interface TurnUsageRecord extends TurnUsage {
  sessionId: string;
  turnId: string;
  createdAt: number;
}

/** Types of events recorded in the append-only local audit log. */
export type AuditEventType =
  | 'turn_start'
  | 'tool_call'
  | 'verify_gate'
  | 'git_commit'
  | 'chain_pause'
  | 'chain_done'
  | 'turn_end';

/** One row in the append-only local audit log (`audit_events`). */
export interface AuditEvent {
  id: number;
  ts: number;
  workspaceId: string | null;
  sessionId: string | null;
  chainId: string | null;
  turnId: string | null;
  eventType: AuditEventType;
  actor: string;
  details: Record<string, unknown>;
}

/** Integrity manifest embedded in an exported JSON audit bundle. */
export interface AuditBundleManifest {
  version: number;
  generatedAt: string;
  sha256: string;
  scope: { sessionId?: string; chainId?: string };
  eventCount: number;
}

/** Exportable audit bundle containing integrity manifest, raw events, and PR-ready Markdown summary. */
export interface AuditBundle {
  manifest: AuditBundleManifest;
  events: AuditEvent[];
  summaryMarkdown: string;
}

/** A chat on the activity board: running now, or waiting for an approval. */
export interface ActivityEntry {
  sessionId: string;
  title: string;
  backend: SessionBackend;
  workspaceId: string;
  workspaceName: string;
  /** Worktree branch for isolated chats, else the workspace's work branch (if set). */
  branch: string | null;
  turnId: string;
  startedAt: number;
  waitingForApproval: boolean;
  /** Short label of the first pending approval (tool name). */
  approvalTool?: string;
  /** Steps of the chat's plan, when it has one. */
  planProgress?: { done: number; total: number };
}

export interface ContextUsage {
  estimatedTokens: number;
  maxTokens: number;
  ratio: number;
  compactedCount: number;
}

export interface CheckpointInfo {
  id: string;
  sessionId: string;
  turnId: string;
  ref: string;
  commitSha: string;
  summary: string;
  createdAt: number;
}

export interface WorkspaceSecuritySettings {
  /** Whether the user explicitly trusted this workspace folder. */
  trusted: boolean;
  /** Explicit per-workspace opt-in to default/run autonomous chains & schedules in auto-all. */
  allowAutonomousAutoAll: boolean;
  /** Whether built-in baseline safety deny rules are active (default: true). */
  baselineSafetyEnabled: boolean;
  /** OS-level sandbox mode for local tools and CLI runners ('off' | 'bwrap' | 'container'). */
  sandboxMode: SandboxMode;
  /** Whether network access is permitted inside the OS sandbox (default: false). */
  sandboxAllowNetwork: boolean;
  /** Optional container image override when sandboxMode === 'container'. */
  sandboxContainerImage: string | null;
  /** Extra host folders mounted read-only inside the OS sandbox (e.g. Node/pnpm/cargo in $HOME). */
  sandboxExtraReadOnlyPaths: string[];
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  repoFullName?: string | null;
  gitBranch?: string | null;
  /** Commit & push every chat turn's changes to GitHub automatically. */
  autoPush?: boolean;
  /** Shared branch all chats work on when autoPush is on (main stays for merges). */
  workBranch?: string | null;
  /** Sidebar group name chosen by the user (null = repo/folder name). */
  displayName?: string | null;
  /** Sidebar position, lowest on top. */
  sortOrder?: number;
  /** Whether the user explicitly trusted this workspace folder. */
  trusted?: boolean;
  /** Explicit per-workspace opt-in to default/run autonomous chains & schedules in auto-all. */
  allowAutonomousAutoAll?: boolean;
  /** Whether built-in baseline safety deny rules are active (default: true). */
  baselineSafetyEnabled?: boolean;
  /** OS-level sandbox mode for local tools and CLI runners ('off' | 'bwrap' | 'container'). */
  sandboxMode?: SandboxMode;
  /** Whether network access is permitted inside the OS sandbox (default: false). */
  sandboxAllowNetwork?: boolean;
  /** Optional container image override when sandboxMode === 'container'. */
  sandboxContainerImage?: string | null;
  /** Extra host folders mounted read-only inside the OS sandbox (e.g. Node/pnpm/cargo in $HOME). */
  sandboxExtraReadOnlyPaths?: string[];
  createdAt: number;
  lastOpenedAt: number;
}

export interface Session {
  id: string;
  workspaceId: string;
  title: string;
  backend: SessionBackend;
  modelId: string | null;
  approvalMode: ApprovalMode;
  plan: PlanItem[];
  compactedSummary: string | null;
  enabledMcpServers?: string[];
  claudeSessionId?: string | null;
  antigravityConversationId?: string | null;
  codexThreadId?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  /** Local-model system prompt preset for this chat (null = global default preset). */
  systemPromptPresetId?: string | null;
  /** Custom local-model system prompt for this chat; overrides any preset when non-empty. */
  systemPromptOverride?: string | null;
  /** Whether AGENTS.md / CLAUDE.md / LOCAL_CODE.md are sent to the local model (default true). */
  includeProjectInstructions?: boolean;
  /** Thinking control (LM Studio reasoning_effort, CLI --effort). */
  thinkingMode?: ThinkingMode;
  /** Model passed as --model to the Claude Code CLI (null = CLI default). */
  claudeModel?: string | null;
  /** Model passed as --model to the Antigravity CLI (null = CLI default). */
  antigravityModel?: string | null;
  codexModel?: string | null;
  /** Chat sync: machine that last wrote this chat before it was imported here (null = made here). */
  originMachine?: string | null;
  /** Chat sync: when this chat was last synced from this machine (null = never). */
  syncedAt?: number | null;
  /** Chat sync: give the agent the full synced transcript instead of the short recap after a sync. */
  chatSyncFullHistory?: boolean;
  /** "Plan first" is on: turns are read-only and ask for a plan (per computer, not synced). */
  planFirst?: boolean;
  /** A plan turn completed since the switch was turned on, so the plan can be approved. */
  planProposed?: boolean;
  /** Sidebar position within its workspace, lowest on top. */
  sortOrder?: number;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  /** Set when imported from a repository's `.mcp.json` / project config; blocked from auto-start while that workspace is untrusted. */
  repoWorkspaceId?: string;
  /**
   * User opt-in allowing a stdio MCP server started by AgenticDeck to run outside a folder's OS sandbox
   * (e.g. Godot, Blender, Playwright). Always false by default; ignored for HTTP servers; reset when command or args change.
   */
  runsOutsideSandbox?: boolean;
}

export interface McpToolInfo {
  serverId: string;
  serverName: string;
  name: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
  config: McpServerConfig;
  connected: boolean;
  connecting?: boolean;
  tools: McpToolInfo[];
  error?: string;
  /** Deterministic SHA-256 hash of the connected server's normalized `tools/list`. */
  schemaHash?: string;
  /** Last user-accepted (or first-connect) schema hash for this server. */
  acceptedSchemaHash?: string;
  /** True when the server reconnected with tool definitions differing from `acceptedSchemaHash`. */
  schemaChanged?: boolean;
  /** Effective sandbox mode for this server in the requested folder context ('off' for HTTP, host exception, or unsandboxed folders). */
  sandboxMode?: SandboxMode;
}

export type CliAuthProvider = 'claude-code' | 'antigravity' | 'codex';

export interface ClaudeCliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  authenticated?: boolean | null;
  accountInfo?: string | null;
}

export interface CodexCliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  authenticated?: boolean | null;
  accountInfo?: string | null;
}


export interface AntigravityCliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  authenticated?: boolean | null;
  accountInfo?: string | null;
  /** Not signed in as far as `agy` can tell, but it couldn't reach the system keychain, where it keeps its login. */
  keychainUnavailable?: boolean;
}

export interface CliLoginSessionState {
  provider: CliAuthProvider;
  status: 'idle' | 'running' | 'success' | 'error';
  authUrl: string | null;
  needsCodeInput: boolean;
  output: string;
  error?: string | null;
  startedAt?: number;
}

export interface ManagedProcessInfo {
  id: string;
  workspacePath: string;
  name: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: 'running' | 'exited' | 'stopped';
  detectedUrl: string | null;
  exitCode: number | null;
  startedAt: number;
  /** Short note when the sandbox prevents host access (network off or unpublished container ports). */
  sandboxNote?: string | null;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  head: string | null;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  turnId: string;
  role: MessageRole;
  content: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  diff?: string;
  filePath?: string;
  images?: MessageImage[];
  attachments?: MessageAttachment[];
  /** What a `task` call's subagent did, for its card in the chat (never sent to the model). */
  subagent?: SubagentRun;
  createdAt: number;
}

/** A child agent loop started by the local model's `task` tool. */
export interface SubagentRun {
  description: string;
  prompt: string;
  /** Tools the child was given. */
  tools: string[];
  status: 'running' | 'completed' | 'turn_limit' | 'error' | 'aborted';
  /** Model calls made. */
  steps: number;
  calls: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    status: 'running' | 'ok' | 'error';
    error?: string;
  }>;
  inputTokens: number;
  outputTokens: number;
}

export interface ApprovalRequest {
  approvalId: string;
  sessionId: string;
  turnId: string;
  toolCall: ToolCall;
  riskLevel: ToolRiskLevel;
  description: string;
  reason?: string;
  blockedPath?: string;
  canAlwaysAllow?: boolean;
  /** AgenticDeck permission rule that "Always allow" would write for this call. */
  suggestedRule?: { kind: PermissionRuleKind; pattern: string };
}

export type PermissionRuleKind = 'command' | 'path';

/** Per-workspace allow / deny rule on top of the approval modes (see core `permissions/permission-rules.ts`). */
export interface PermissionRule {
  id: string;
  kind: PermissionRuleKind;
  pattern: string;
  action: 'allow' | 'deny';
  createdAt: number;
}

export type EnvHygieneProfile = 'shell' | 'claude' | 'codex' | 'antigravity' | 'generic';

/** Child-process environment secret stripping configuration. */
export interface EnvHygieneOptions {
  /** When false, returns a shallow copy of baseEnv without stripping. Defaults to true. */
  enabled?: boolean;
  /** Optional CLI profile that automatically allowlists that CLI's own auth variables. */
  profile?: EnvHygieneProfile;
  /** Explicit env var names or wildcard patterns (e.g. 'GH_TOKEN', 'AWS_*') to keep. */
  allowlist?: string[];
  /** Additional env var names or wildcard patterns to strip. */
  extraStrip?: string[];
}

export type SandboxMode = 'off' | 'bwrap' | 'container';

export type ContainerRuntime = 'docker' | 'podman';

/** Optional OS-level sandbox configuration for child processes and shell tools. */
export interface SandboxConfig {
  mode: SandboxMode;
  /** Whether network access is permitted inside the sandbox (default: false). */
  allowNetwork?: boolean;
  /** Container image for `container` mode (default: 'node:22-slim'). */
  containerImage?: string;
  /** Additional host paths mounted read-only into the sandbox. */
  extraReadOnlyPaths?: string[];
  /** Optional container runtime override ('docker' | 'podman'); auto-detected when omitted. */
  containerRuntime?: ContainerRuntime;
}

export interface SandboxAvailability {
  bwrap: { available: boolean; path?: string; reason?: string };
  container: { available: boolean; runtime?: ContainerRuntime; path?: string; reason?: string };
}

export interface ApprovalDecision {
  approved: boolean;
  feedback?: string;
  upgradeMode?: ApprovalMode;
  rememberPermission?: boolean;
}

export interface BlenderMcpSetupStep {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface BlenderMcpSetupResult {
  ok: boolean;
  uvxPath: string;
  addonPaths: string[];
  registeredClients: string[];
  config: McpServerConfig;
  steps: BlenderMcpSetupStep[];
}

/** Per-chat thinking control: 'default' leaves the model/CLI default, 'none' turns thinking off. */
export type ThinkingMode = 'default' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** One plan/quota window, e.g. Claude "5-hour limit" at 58% used. */
export interface UsageWindow {
  group: string;
  label: string;
  usedPercent: number;
  /** Unrounded percentage, only when the source gives one (run samples; the meter uses `usedPercent`). */
  usedPercentExact?: number;
  resetsAt: string | null;
  status?: string;
  /** The reset time has passed and no fresh data came yet: shown as 0% used. */
  reset?: boolean;
}

export type ModelTier = 'high' | 'medium' | 'low';

export interface CliModelOption {
  id: string;
  label: string;
  /** Capability tier verified from the provider's live docs/catalog. */
  tier?: ModelTier;
  /** Preferred default within its tier when multiple models share a tier. */
  preferred?: boolean;
}

export type GitHubCliSetupStep = BlenderMcpSetupStep;

export interface GitHubCliSetupResult {
  ok: boolean;
  ghPath: string | null;
  /** gh's own token, when gh was already signed in and AgenticDeck was not. */
  importedToken: string | null;
  steps: GitHubCliSetupStep[];
}

/** Why a turn failed, for the expandable details under the prompt. Secrets are redacted. */
export interface TurnFailureDetails {
  reason:
    | 'spawn'
    | 'exit_code'
    | 'no_reply'
    | 'incomplete'
    | 'malformed_output'
    | 'denied'
    | 'agent_error'
    | 'interrupted'
    | 'internal';
  exitCode?: number | null;
  signal?: string;
  /** The end of what the agent printed to stderr. */
  stderr?: string;
}

/** A Codex turn that ran with `codex exec`: no approval cards, no permission rules, only Codex's sandbox. */
export interface CodexExecTurn {
  turnId: string;
  readOnly: boolean;
  /** `unsupported`: the installed Codex has no usable app-server. `schedule`: a scheduled run. */
  reason: 'unsupported' | 'schedule';
  /** What the app-server said. */
  detail?: string;
}

/** A failed turn as stored by the daemon, shown under its prompt. */
export interface TurnFailure {
  sessionId: string;
  turnId: string;
  error: string;
  details?: TurnFailureDetails;
  createdAt: number;
}

/** What a running chat turn is doing right now; sent when a window opens or (re)subscribes to that chat. */
export interface TurnLiveState {
  running: boolean;
  /** Daemon clock when the snapshot was taken, so a client with another clock (phone remote) can shift the start times. */
  serverNow?: number;
  turnId?: string;
  /** When the turn started (ms since epoch). */
  startedAt?: number;
  /** Last sign of life from the agent (daemon clock), for the "No output for N min" notice. */
  lastOutputAt?: number;
  phase?: 'loading_model' | 'thinking' | 'responding' | 'tool';
  /** Set while the built-in engine loads the model; `startedAt` is when the load began. */
  loadingModel?: { modelId: string; modelName: string; reason: 'not_loaded' | 'switching'; startedAt: number };
  activeTools?: Array<{ toolCall: ToolCall; startedAt: number; subagent?: SubagentRun }>;
  /** Text and reasoning streamed so far in the current step. */
  streamingText?: string;
  streamingThinking?: string;
  outputTokens?: number;
}

/** A chat whose CLI conversation is open in a real terminal ("Continue in terminal"). */
export interface TerminalHandoff {
  sessionId: string;
  backend: SessionBackend;
  /** Null when the CLI starts a conversation whose id can't be known (Antigravity, Codex). */
  conversationId: string | null;
  /** False: there was no saved conversation, so the terminal started a new one. */
  resumed: boolean;
  /** Whether messages typed in the terminal can be imported on return. */
  canImport: boolean;
  /** Another agent wrote turns the resumed conversation doesn't have. */
  missesOtherAgents: boolean;
  createdAt: number;
}

export type AgentEvent =
  /** A chat was handed to a terminal, or returned (`handoff: null`). */
  | { type: 'terminal_handoff'; sessionId: string; handoff: TerminalHandoff | null }
  | { type: 'turn_start'; sessionId: string; turnId: string; userMessage: StoredMessage }
  | {
      /** A chat's Plan first switch or proposed-plan state changed (sent to every window). */
      type: 'plan_first_changed';
      sessionId: string;
      planFirst: boolean;
      planProposed: boolean;
    }
  | {
      /** A code review chat was started (also by auto-review): the chat list is stale. */
      type: 'review_started';
      sessionId: string;
      turnId: string;
      workspaceId: string;
    }
  | {
      /** A "Fix and re-review" loop moved on or ended: windows showing one of its chats read it again. */
      type: 'review_loop_updated';
      sessionId: string;
      turnId: string;
      workspaceId: string;
      loopId: string;
    }
  | {
      type: 'git_sync';
      sessionId: string;
      turnId: string;
      phase: 'prepare' | 'push';
      status: 'pushed' | 'committed' | 'switched' | 'updated' | 'nothing' | 'skipped' | 'error';
      branch: string | null;
      commitSha?: string;
      message: string;
      /** Files also changed by another running turn in the same folder: held back; the last of those turns commits them. */
      heldBack?: string[];
      /** Which other running chat changed each held-back file. */
      heldBackBy?: Array<{ path: string; otherSessionId: string; otherTitle: string }>;
      /** Files changed outside any tracked turn while other turns run here: left uncommitted for a later turn. */
      leftUncommitted?: string[];
    }
  | {
      /** Two running turns in the same folder changed the same file (Turn file tracking). */
      type: 'turn_file_conflict';
      sessionId: string;
      turnId: string;
      path: string;
      folder: string;
      otherSessionId: string;
      otherTurnId: string;
    }
  | { type: 'thinking_delta'; sessionId: string; turnId: string; delta: string }
  | { type: 'text_delta'; sessionId: string; turnId: string; delta: string }
  | { type: 'stream_progress'; sessionId: string; turnId: string; outputTokens?: number; phase?: 'thinking' | 'responding' | 'tool' }
  | { type: 'assistant_message'; sessionId: string; turnId: string; message: StoredMessage }
  /** `parentToolCallId` marks a subagent's call: it has no `tool_result`, its card follows `subagent_progress`. */
  | {
      type: 'tool_call_start';
      sessionId: string;
      turnId: string;
      toolCall: ToolCall;
      riskLevel: ToolRiskLevel;
      parentToolCallId?: string;
    }
  | { type: 'subagent_progress'; sessionId: string; turnId: string; toolCallId: string; run: SubagentRun }
  | { type: 'tool_approval_required'; sessionId: string; turnId: string; request: ApprovalRequest }
  | { type: 'tool_approval_resolved'; sessionId: string; turnId: string; approvalId: string; decision: ApprovalDecision }
  | { type: 'tool_result'; sessionId: string; turnId: string; message: StoredMessage; result: ToolExecutionResult }
  | { type: 'plan_updated'; sessionId: string; turnId: string; plan: PlanItem[] }
  | { type: 'context_usage'; sessionId: string; turnId: string; usage: ContextUsage }
  | { type: 'checkpoint_created'; sessionId: string; turnId: string; checkpoint: CheckpointInfo }
  | { type: 'compaction'; sessionId: string; turnId: string; summary: string; droppedCount: number }
  | { type: 'turn_complete'; sessionId: string; turnId: string; status: 'completed' | 'aborted' | 'max_steps' }
  | { type: 'turn_error'; sessionId: string; turnId: string; error: string; details?: TurnFailureDetails }
  | { type: 'codex_exec_turn'; sessionId: string; turnId: string; execTurn: CodexExecTurn }
  /** A chat started or stopped running. Sent after the daemon updates its run list, to every client (drives the sidebar spinner & notifications). */
  | {
      type: 'session_status';
      sessionId: string;
      turnId: string;
      running: boolean;
      waitingForApproval?: boolean;
      outcome?: 'completed' | 'aborted' | 'max_steps' | 'error';
    }
  /** Tokens (and cost, when the agent reports it) used by one turn; sent just before the turn ends. */
  | { type: 'turn_usage'; sessionId: string; turnId: string; usage: TurnUsage }
  /** Built-in engine had to (re)load a model before the turn could start */
  | {
      type: 'model_loading';
      sessionId: string;
      turnId: string;
      modelId: string;
      modelName: string;
      /** 'not_loaded' = nothing was loaded; 'switching' = another model was loaded */
      reason: 'not_loaded' | 'switching';
    }
  | { type: 'model_ready'; sessionId: string; turnId: string; modelId: string; contextLength: number }
  /** Project instruction files were cut to fit the model's context window. */
  | {
      type: 'instructions_truncated';
      sessionId: string;
      turnId: string;
      originalChars: number;
      limitChars: number;
      maxContextTokens?: number;
      omittedSections: string[];
      partialSection?: string;
    }
  /** Live state of the chat's turn, sent only to the window that just subscribed to it (empty turnId when idle). */
  | { type: 'turn_live_state'; sessionId: string; turnId: string; live: TurnLiveState };

export interface OpenAIToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LLMMessage {
  role: MessageRole;
  content: string | LLMContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface LLMUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** llama-server's `timings` for one model call. Other servers may send none. */
export interface LLMTimings {
  /** Prompt tokens actually processed (cached ones excluded) and the time that took. */
  promptTokens?: number;
  promptMs?: number;
  predictedTokens?: number;
  predictedMs?: number;
  /** Speculative decoding: tokens drafted and how many were kept. */
  draftTokens?: number;
  draftAcceptedTokens?: number;
}

export interface LLMStreamResult {
  content: string;
  thinking: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  usage?: LLMUsage;
  timings?: LLMTimings;
}

export interface GitFileStatus {
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  staged: boolean;
  untracked: boolean;
}

export interface GitStatusInfo {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  remoteOwner: string | null;
  remoteRepo: string | null;
  files: GitFileStatus[];
  clean: boolean;
}

export interface GitBranchInfo {
  name: string;
  current: boolean;
  remote?: boolean;
}

export interface GitHubRepoInfo {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  cloneUrl: string;
  htmlUrl: string;
  description: string | null;
  updatedAt: string;
}

export interface ExternalCliSessionMessagePreview {
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
}

export interface ExternalCliSessionInfo {
  provider: CliAuthProvider;
  externalId: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  messageCount: number;
  previewMessages?: ExternalCliSessionMessagePreview[];
}

export interface GitHubUser {
  id?: number;
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
}

export interface GitHubDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface GitHubAuthState {
  connected: boolean;
  user: GitHubUser | null;
  hasClientId: boolean;
  ghCliAvailable?: boolean;
  /** The saved login can't be read here, because the system keychain isn't available. */
  locked?: boolean;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  draft: boolean;
  htmlUrl: string;
  headRef: string;
  baseRef: string;
  author: string;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestComment {
  id: number;
  kind: 'issue' | 'review';
  author: string;
  body: string;
  path?: string;
  line?: number | null;
  createdAt: string;
  htmlUrl: string;
}

export interface CreatePullRequestInput {
  title: string;
  body: string;
  head: string;
  base: string;
  draft?: boolean;
}

export interface SystemPromptPreset {
  id: string;
  name: string;
  prompt: string;
}

/** A project ruleset: the agent rules new and existing repos are set up / synced with. */
export interface RulesetPreset {
  id: string;
  name: string;
  ruleset: string;
}

export interface AppSettings {
  /** `exec` runs Codex chats with `codex exec` (no approval cards, no permission rules); `auto` prefers `codex app-server`. */
  codexTransport: 'auto' | 'exec';
  lmStudioUrl: string;
  apiKey: string;
  defaultModelId: string;
  defaultContextLength: number;
  githubClientId: string;
  mcpServers: McpServerConfig[];
  /** Local-model system prompt presets (the built-in "AgenticDeck" preset is always present). */
  systemPromptPresets: SystemPromptPreset[];
  /** Preset used by chats that don't pick their own. */
  activeSystemPromptPresetId: string;
  /**
   * User project rulesets. The built-in "AgenticDeck" ruleset (id `localcode`) lives in the web app
   * and is only stored here when the user has edited it.
   */
  rulesetPresets: RulesetPreset[];
  /** Ruleset used by every repo that doesn't pick its own. */
  defaultRulesetPresetId: string;
  /** Per-repo ruleset override (workspace id → ruleset id). */
  workspaceRulesetIds: Record<string, string>;
  /** Who runs local models: LM Studio, AgenticDeck's built-in llama.cpp engine, or any OpenAI-compatible URL */
  localProvider: 'lmstudio' | 'native' | 'openai';
  /**
   * Base URL of a generic OpenAI-compatible server (Ollama, OpenRouter, vLLM, ...), used when
   * `localProvider` is 'openai'. Its API key is kept encrypted in the credential store, not here.
   */
  openaiBaseUrl: string;
  /** llama.cpp build to use ('' = recommended for this machine) */
  nativeEngineVariant: '' | 'cuda' | 'vulkan' | 'cpu' | 'metal';
  /** Extra folders scanned for .gguf models (AgenticDeck + LM Studio folders are always scanned) */
  nativeModelDirs: string[];
  /** Context window to load native models with (tokens) */
  nativeContextLength: number;
  /** Per-model context length chosen with the slider (model id → tokens) */
  nativeModelContext: Record<string, number>;
  /** Per model id: speculative decoding without a draft model (missing = off) */
  nativeModelSpeculation: Record<string, SpeculationMode>;
  /** Layers offloaded to the GPU; -1 = automatic fit */
  nativeGpuLayers: number;
  nativeFlashAttention: 'auto' | 'on' | 'off';
  /** KV-cache quantization for llama-server ('auto' uses q8_0 when supported and flash attention is not off) */
  kvCacheQuant?: 'auto' | 'f16' | 'q8_0';
  /** Automatic MoE offloading (`--moe-cache-fit`); 'auto' = on for CUDA only */
  nativeMoeOffload: 'auto' | 'on' | 'off';
  /** Load the vision projector (mmproj) when a model has one */
  nativeUseMmproj: boolean;
  /** Extra llama-server arguments (advanced) */
  nativeExtraArgs: string;
  /** Keep a small helper model loaded next to the main built-in model, when memory allows */
  nativeHelperEnabled: boolean;
  /** Built-in model id of the helper (null = none chosen) */
  nativeHelperModelId: string | null;
  /** Token budget of the repo map given to local models (0 = off). */
  repoMapTokens: number;
  /** whisper.cpp build for voice input ('' = recommended for this machine) */
  voiceEngineVariant: '' | 'cuda' | 'cpu';
  /** Speech model file in `<data>/models/whisper` ('' = first installed) */
  voiceModel: string;
  /** Spoken language: 'auto' (detect) or a whisper language code such as 'pt' or 'en' */
  voiceLanguage: string;
  /** Translate speech to English instead of transcribing it */
  voiceTranslate: boolean;
  /** Where whisper runs: 'auto' = CPU while a built-in chat model is loaded on a small GPU */
  voiceDevice: 'auto' | 'gpu' | 'cpu';
  /** Name of this computer in synced chats ('' = the hostname). */
  chatSyncMachineName: string;
  /** Check the installed agent CLIs for new versions once a day. */
  cliUpdateChecks: boolean;
  /** Check GitHub releases for new AgenticDeck desktop versions automatically. */
  appUpdateChecks: boolean;
  /** Automatically extract durable repo notes into `.localcode/memory.md` before local-model compaction. */
  memoryAutoCapture?: boolean;
}

// ---- Desktop app self-update (duplicated in core/src/types/index.ts and web/src/types.ts) ----

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'error';

export interface AppUpdateRelease {
  /** Semver string without leading 'v' (e.g. "0.14.0"). */
  version: string;
  /** GitHub release tag (e.g. "v0.14.0"). */
  tagName: string;
  /** Public GitHub release page URL. */
  releaseUrl: string;
  /** Release notes (trimmed "What's changed" section). */
  notes: string;
  publishedAt: string | null;
  assetName: string | null;
  assetSize: number | null;
}

export interface AppUpdateProgress {
  received: number;
  total: number | null;
}

export interface AppUpdateState {
  currentVersion: string;
  phase: AppUpdatePhase;
  checkedAt: number | null;
  available: AppUpdateRelease | null;
  /** True when this build can replace itself in place (portable .exe or AppImage in a writable folder). */
  canSelfUpdate: boolean;
  /** Explains why in-place self-update is unavailable (e.g. dev mode, read-only folder). */
  selfUpdateReason?: string;
  progress: AppUpdateProgress | null;
  error: string | null;
  /** Version the user chose to skip from the notifications bell. */
  skippedVersion: string | null;
  /** Dismissed from the bell for the current app session ("Later"). */
  dismissedForSession: boolean;
  /** True when the notifications bell should surface this update. */
  notify: boolean;
}

// ---- Agent CLI update checks (duplicated in core/src/types/index.ts and web/src/types.ts) ----

export type UpdatableCli = 'claude-code' | 'antigravity' | 'codex';

/** How a CLI was installed, which decides how it updates. */
export type CliInstallMethod = 'native' | 'npm' | 'pnpm' | 'bun' | 'homebrew' | 'winget' | 'system' | 'unknown';

export interface CliUpdateRun {
  state: 'running' | 'done' | 'failed';
  /** The command and the end of what it printed. */
  output: string;
  error?: string;
  fromVersion: string | null;
  toVersion?: string;
}

export type CliCompatVersionState = 'tested' | 'older' | 'newer' | 'unknown';

export interface CliCompatStatus {
  /** Last version AgenticDeck was manually tested against, or null ("not set yet"). */
  testedVersion: string | null;
  /** Installed version compared against `testedVersion`. */
  versionState: CliCompatVersionState;
  /** Flags/subcommands checked and missing from `--help` (excluding known hidden flags). */
  missingFlags: string[];
  /** Flags known to work even though the CLI hides them from `--help`. */
  hiddenFlags: string[];
  /** True while the background `--help` check is running for this version. */
  checking: boolean;
  /** True when the help check failed or timed out (stays quiet; never treated as missing flags). */
  checkFailed?: boolean;
  /** Timestamp (ms) when the help check last completed for this version. */
  checkedAt?: number;
}

export interface CliUpdateStatus {
  provider: UpdatableCli;
  label: string;
  method: CliInstallMethod;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** False when the user has to run `command` themselves. */
  canUpdate: boolean;
  command?: string;
  note?: string;
  checkError?: string;
  /** The version source seems to have moved: shown to the user, who updates by hand. */
  warning?: string;
  /** "Skip this version" was clicked for `latestVersion`. */
  skipped: boolean;
  /** Show it in the notifications bell. */
  notify: boolean;
  /** Why it can't be updated right now (a turn is running). */
  blocked?: string;
  run?: CliUpdateRun;
  /** Compatibility against the last tested CLI version and `--help` flag check. */
  compat?: CliCompatStatus;
}

export interface CliUpdatesState {
  /** Automatic checks are on. */
  enabled: boolean;
  checkedAt: number | null;
  checking: boolean;
  /** Installed CLIs only. */
  clis: CliUpdateStatus[];
  /** False for the phone remote, which may not install anything. */
  canInstallHere?: boolean;
}

/** Installing a missing agent CLI with its vendor's installer. */
export interface CliInstallState {
  provider: UpdatableCli;
  /** The installer for this computer's OS: what Install runs, or what to paste in a terminal. */
  command: string;
  run?: {
    state: 'running' | 'done' | 'failed';
    /** The end of what the installer printed. */
    output: string;
    error?: string;
  };
  /** False for the phone remote, which may not install anything. */
  canInstallHere?: boolean;
}

export const BUILTIN_GITHUB_CLIENT_ID =
  (globalThis as { __LOCAL_CODE_GITHUB_CLIENT_ID__?: string }).__LOCAL_CODE_GITHUB_CLIENT_ID__ ?? '';

export const DEFAULT_SETTINGS: AppSettings = {
  codexTransport: 'auto',
  lmStudioUrl: 'http://localhost:1234',
  apiKey: '',
  defaultModelId: '',
  defaultContextLength: 32768,
  githubClientId: BUILTIN_GITHUB_CLIENT_ID,
  mcpServers: [],
  systemPromptPresets: [],
  activeSystemPromptPresetId: 'local_code',
  rulesetPresets: [],
  defaultRulesetPresetId: 'localcode',
  workspaceRulesetIds: {},
  localProvider: 'native',
  openaiBaseUrl: 'http://localhost:11434/v1',
  nativeEngineVariant: '',
  nativeModelDirs: [],
  nativeContextLength: 16384,
  nativeModelContext: {},
  nativeModelSpeculation: {},
  nativeGpuLayers: -1,
  nativeFlashAttention: 'auto',
  kvCacheQuant: 'auto',
  nativeMoeOffload: 'auto',
  nativeUseMmproj: true,
  nativeExtraArgs: '',
  nativeHelperEnabled: false,
  nativeHelperModelId: null,
  repoMapTokens: 1500,
  voiceEngineVariant: '',
  voiceModel: '',
  voiceLanguage: 'auto',
  voiceTranslate: false,
  voiceDevice: 'auto',
  chatSyncMachineName: '',
  cliUpdateChecks: true,
  appUpdateChecks: true,
  memoryAutoCapture: false,
};

// ---- Chat sync API (dev-docs/CHAT_SYNC.md; duplicated in core/src/types/index.ts and web/src/types.ts) ----

export type ChatSyncStatus = 'in-sync' | 'local-changes' | 'never-synced' | 'no-remote' | 'no-passphrase';

export interface ChatSyncStatusInfo {
  status: ChatSyncStatus;
  repoKey: string | null;
  lastSyncedAt: number | null;
  machine: string;
}

export type ChatSyncErrorCode = 'no-remote' | 'no-passphrase' | 'wrong-passphrase' | 'not-found' | 'failed';

export interface ChatSyncCounts {
  uploaded: number;
  imported: number;
  updated: number;
  keptBoth: number;
  deleted: number;
  skipped: number;
}

export interface ChatSyncResult extends ChatSyncCounts {
  workspaceId: string;
  repoKey: string;
  /** The branch was rewritten as one commit (squash). */
  squashed: boolean;
  /** Push attempts (1 = no rejection). */
  attempts: number;
  /** Ids of chats created or replaced on this machine. */
  changedChatIds: string[];
}

export interface ChatSyncAllResult {
  results: ChatSyncResult[];
  errors: Array<{ workspaceId: string; repoKey: string | null; error: string; code: ChatSyncErrorCode }>;
}

/** Search by meaning in one folder, for the settings panels. */
export interface CodeSearchStatus {
  enabled: boolean;
  engineInstalled: boolean;
  modelInstalled: boolean;
  modelName: string;
  modelSizeBytes: number;
  download: { status: string; received?: number; total?: number; error?: string } | null;
  /** Files done / total while the index is being updated */
  indexing: { done: number; total: number } | null;
  /** Last completed update; null = not ready */
  indexedAt: number | null;
  files: number;
  chunks: number;
  error: string | null;
}

// ---- Forecast (planned work and finish times; GET /api/forecast, no model calls) ----

export type ForecastConfidence = 'none' | 'low' | 'medium' | 'high';

export type ForecastKind = 'turn' | 'chain_job' | 'queued' | 'schedule';

/** Why a piece of planned work has no finish time. */
export type ForecastBlockReason = 'approval' | 'paused' | 'terminal' | 'waiting' | 'limit';

/** Times in epoch ms: `earliest` assumes median durations, `latest` P80 ones. */
export interface ForecastRange {
  earliest: number;
  latest: number;
}

export interface ForecastDuration {
  medianMs: number;
  p80Ms: number;
}

interface ForecastWork {
  id: string;
  kind: ForecastKind;
  title: string;
  backend: SessionBackend;
  workspaceId: string;
  sessionId: string | null;
  chainId: string | null;
  jobId: string | null;
  scheduleId: string | null;
}

export interface ForecastItem extends ForecastWork {
  model: string | null;
  effort: ThinkingMode;
  laneId: string;
  state: 'running' | 'planned';
  startAt: ForecastRange;
  endAt: ForecastRange;
  /** Expected working time still to do (the rest of it for a running turn). */
  remaining: ForecastDuration;
  /** Past runs the estimate comes from (0 = built-in default). */
  sampleCount: number;
  confidence: ForecastConfidence;
  /** Set when a usage limit is predicted to move it away from this agent (`backend` is the new one). */
  movedFrom?: SessionBackend;
}

export interface ForecastBlockedItem extends ForecastWork {
  reason: ForecastBlockReason;
  message: string;
}

/** One folder (shared checkout or worktree): its items run one after another. */
export interface ForecastLane {
  id: string;
  label: string;
  workspaceId: string;
  worktree: boolean;
  itemIds: string[];
}

export interface ForecastAgentLoad {
  backend: SessionBackend;
  running: number;
  planned: number;
  blocked: number;
  /** Working time left across its running and planned items. */
  remaining: ForecastDuration;
  /** When its last planned item ends; null when it only has blocked work. */
  finishAt: ForecastRange | null;
}

/** `safe` below 80%, `tight` 80-99% (or only P80 reaches 100%), `likely` when median costs reach 100%. */
export type ForecastRisk = 'safe' | 'tight' | 'likely' | 'unknown';

/** Used % of a window with median and with P80 cost per run. */
export interface ForecastPercent {
  median: number;
  p80: number;
}

/** One plan window that the planned work uses. */
export interface ForecastQuotaWindow {
  backend: SessionBackend;
  group: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  /** Where the current window ends up with the planned work (capped at 100); null while learning. */
  projected: ForecastPercent | null;
  /** `unknown`: not enough data. Later windows (after a reset) count too. */
  risk: ForecastRisk;
  /** Usable past runs behind the cost per run; below `neededSamples` it is still learning. */
  samples: number;
  neededSamples: number;
  confidence: ForecastConfidence;
  /** The usage numbers are old: use outside AgenticDeck may be missing. */
  stale: boolean;
  /** The next reset isn't known: a new window is assumed to start at the next use. */
  assumedReset: boolean;
}

/** What happens to the work that reaches a limit. */
export type ForecastLimitAction = 'moves' | 'waits' | 'blocked' | 'skipped';

/** A piece of planned work that is predicted to reach a usage limit. */
export interface ForecastLimit {
  backend: SessionBackend;
  group: string;
  label: string;
  workId: string;
  kind: ForecastKind;
  title: string;
  chainId: string | null;
  chainTitle: string | null;
  /** 1-based position of the job in its chain. */
  jobNumber: number | null;
  sessionId: string | null;
  at: ForecastRange;
  /** False when only the slower (P80) run reaches it. */
  likely: boolean;
  action: ForecastLimitAction;
  toBackend: SessionBackend | null;
  /** When the work goes on again (`waits`). */
  resumeAt: number | null;
  assumedReset: boolean;
  confidence: ForecastConfidence;
}

export interface ForecastQuota {
  windows: ForecastQuotaWindow[];
  /** Earliest first. */
  limits: ForecastLimit[];
}

export interface Forecast {
  generatedAt: number;
  /** When all work that can finish is done; null when there is none. Blocked work is not included. */
  finish: ForecastRange | null;
  confidence: ForecastConfidence;
  items: ForecastItem[];
  lanes: ForecastLane[];
  blocked: ForecastBlockedItem[];
  agents: ForecastAgentLoad[];
  /** Predicted plan usage; finish times above already include waits and agent moves. */
  quota: ForecastQuota;
}

/** One CI check of a commit: a GitHub Actions check run or a legacy commit status. */
export interface PrCheck {
  name: string;
  /** `queued`, `in_progress` or `completed` (commit statuses are mapped to these). */
  status: string;
  /** Set once completed: `success`, `failure`, `cancelled`, `skipped`, … */
  conclusion: string | null;
  url: string | null;
}

export type PrChecksState = 'pending' | 'passed' | 'failed';

/** Combined CI state of a Pull Request or branch. No checks at all counts as `pending`. */
export interface PrChecksStatus {
  state: PrChecksState;
  checks: PrCheck[];
}
