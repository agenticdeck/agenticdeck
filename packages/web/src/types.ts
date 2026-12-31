export type ApprovalMode = 'ask' | 'auto-edit' | 'auto-all';
export type SessionBackend = 'lmstudio' | 'claude-code' | 'antigravity' | 'codex';
export type ToolRiskLevel = 'read' | 'write' | 'shell' | 'network';

export interface MessageImage {
  mimeType: string;
  data: string;
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'file';
  savedPath?: string;
  data?: string;
  textContent?: string;
  /** Added by an `@` mention (file, folder, `@diff`, `@process:<name>`); rebuilt on retry. */
  mention?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  parseError?: string;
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

/** Change review (mirrors core/src/git/change-review.ts). */
export interface ReviewHunk {
  id: string;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

export interface ReviewFile {
  path: string;
  status: 'added' | 'deleted' | 'modified';
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: ReviewHunk[];
}

export interface ChangeReviewResult {
  checkpoint: CheckpointInfo;
  files: ReviewFile[];
  truncated: boolean;
  /** Set after a reject when "Always push" committed (and pushed) the revert. */
  gitSync?: { status: string; branch: string | null; message: string } | null;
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
  trusted: boolean;
  allowAutonomousAutoAll: boolean;
  baselineSafetyEnabled: boolean;
  sandboxMode: SandboxMode;
  sandboxAllowNetwork: boolean;
  sandboxContainerImage: string | null;
  sandboxExtraReadOnlyPaths: string[];
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  repoFullName?: string | null;
  gitBranch?: string | null;
  autoPush?: boolean;
  workBranch?: string | null;
  /** Sidebar group name chosen by the user (null = repo/folder name). */
  displayName?: string | null;
  /** Sidebar position, lowest on top. */
  sortOrder?: number;
  trusted?: boolean;
  allowAutonomousAutoAll?: boolean;
  baselineSafetyEnabled?: boolean;
  sandboxMode?: SandboxMode;
  sandboxAllowNetwork?: boolean;
  sandboxContainerImage?: string | null;
  sandboxExtraReadOnlyPaths?: string[];
  createdAt: number;
  lastOpenedAt: number;
}

/** Change folder (Git panel). Same shape as `RelocatePlan` in daemon `runtime/workspace-relocate.ts`. */
export type RelocateMode = 'move' | 'link';

export interface RelocatePlan {
  mode: RelocateMode;
  from: string;
  to: string;
  chats: number;
  worktrees: Array<{ sessionId: string; title: string; from: string; to: string; inside: boolean }>;
  processes: number;
  currentRemote: string | null;
  targetRemote: string | null;
  remoteDiffers: boolean;
  steps: string[];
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
  claudeModel?: string | null;
  antigravityModel?: string | null;
  codexModel?: string | null;
  systemPromptPresetId?: string | null;
  systemPromptOverride?: string | null;
  includeProjectInstructions?: boolean;
  thinkingMode?: ThinkingMode;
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
  running?: boolean;
  /** Running and waiting for a tool approval (activity board, sidebar). */
  waitingForApproval?: boolean;
}

export type ThinkingMode = 'default' | 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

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

export interface UsageResponse {
  claude: { windows: UsageWindow[]; updatedAt: number } | null;
  antigravity: { windows: UsageWindow[]; updatedAt: number } | null;
  antigravityError?: string;
  codex?: { windows: UsageWindow[]; updatedAt: number } | null;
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
  repoWorkspaceId?: string;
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
  /** Effective sandbox mode for this server in the requested folder context. */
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

export interface StoredMessage {
  id: string;
  sessionId: string;
  turnId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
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
  /** What a `task` call's subagent did, for its card in the chat. */
  subagent?: SubagentRun;
  createdAt: number;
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

export interface EnvHygieneOptions {
  enabled?: boolean;
  profile?: EnvHygieneProfile;
  allowlist?: string[];
  extraStrip?: string[];
}

export type SandboxMode = 'off' | 'bwrap' | 'container';

export type ContainerRuntime = 'docker' | 'podman';

export interface SandboxConfig {
  mode: SandboxMode;
  allowNetwork?: boolean;
  containerImage?: string;
  extraReadOnlyPaths?: string[];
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

export interface BlenderMcpSetupResponse {
  ok: boolean;
  uvxPath: string;
  addonPaths: string[];
  registeredClients: string[];
  steps: BlenderMcpSetupStep[];
  server: McpServerStatus;
  servers: McpServerStatus[];
  connectError?: string;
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

/** A chat whose CLI conversation is open in a real terminal. Mirrors core's `TerminalHandoff`. */
export interface TerminalHandoff {
  sessionId: string;
  backend: SessionBackend;
  conversationId: string | null;
  resumed: boolean;
  canImport: boolean;
  missesOtherAgents: boolean;
  createdAt: number;
}

export type AgentEvent =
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
  | { type: 'tool_result'; sessionId: string; turnId: string; message: StoredMessage }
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
  /** Agent CLI update state changed (sent to every window): read it again. */
  | { type: 'cli_updates_changed'; sessionId?: undefined }
  /** A composer draft changed in some window or on the phone (sent to every client; no chat stream). */
  | { type: 'draft_updated'; sessionId?: undefined; key: string; text: string; updatedAt: number; clientId?: string }
  | {
      /** The turn queue changed (sent to every window); `failed` when a queued message couldn't start */
      type: 'turn_queue_updated';
      sessionId?: undefined;
      queue: QueuedTurn[];
      failed?: { sessionId: string; prompt: string; error: string };
    }
  /** A job chain changed (sent to every window); `note` when a summary note was added to the source chat. */
  | { type: 'job_chain_updated'; sessionId?: undefined; chain: JobChain; note?: StoredMessage }
  | { type: 'job_chain_deleted'; sessionId?: undefined; chainId: string }
  /** A plan file or the state of one of its phases changed (every window). */
  | (import('../../core/src/plans/views').ProjectPlanChangedEvent & { sessionId?: undefined })
  /** A schedule changed or was deleted (every window); `ended` when a run finished, paused or was skipped. */
  | { type: 'schedule_updated'; sessionId?: undefined; id: string; schedule: Schedule | null; ended?: boolean }
  /** Tokens (and cost, when the agent reports it) used by one turn; sent just before the turn ends. */
  | { type: 'turn_usage'; sessionId: string; turnId: string; usage: TurnUsage }
  | {
      type: 'model_loading';
      sessionId: string;
      turnId: string;
      modelId: string;
      modelName: string;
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

export interface AppSettings {
  /** `exec` runs Codex chats with `codex exec` (no approval cards, no permission rules); `auto` prefers `codex app-server`. */
  codexTransport?: 'auto' | 'exec';
  lmStudioUrl: string;
  apiKey: string;
  defaultModelId: string;
  defaultContextLength: number;
  githubClientId: string;
  mcpServers?: McpServerConfig[];
  systemPromptPresets: SystemPromptPreset[];
  activeSystemPromptPresetId: string;
  rulesetPresets: RulesetPreset[];
  defaultRulesetPresetId: string;
  workspaceRulesetIds: Record<string, string>;
  localProvider: 'lmstudio' | 'native' | 'openai';
  /**
   * Base URL of a generic OpenAI-compatible server (Ollama, OpenRouter, vLLM, ...), used when
   * `localProvider` is 'openai'. Its API key is kept encrypted in the credential store, not here.
   */
  openaiBaseUrl: string;
  nativeEngineVariant: '' | NativeEngineVariant;
  nativeModelDirs: string[];
  nativeContextLength: number;
  nativeModelContext: Record<string, number>;
  nativeModelSpeculation: Record<string, SpeculationMode>;
  nativeGpuLayers: number;
  nativeFlashAttention: 'auto' | 'on' | 'off';
  kvCacheQuant?: 'auto' | 'f16' | 'q8_0';
  nativeMoeOffload: 'auto' | 'on' | 'off';
  /** Small second model for commit messages, side questions and read-only subagents */
  nativeHelperEnabled?: boolean;
  nativeHelperModelId?: string | null;
  nativeUseMmproj: boolean;
  nativeExtraArgs: string;
  /** Token budget of the repo map given to local models (0 = off). */
  repoMapTokens: number;
  voiceEngineVariant: '' | VoiceEngineVariant;
  voiceModel: string;
  voiceLanguage: string;
  voiceTranslate: boolean;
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
  version: string;
  tagName: string;
  releaseUrl: string;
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
  canSelfUpdate: boolean;
  selfUpdateReason?: string;
  progress: AppUpdateProgress | null;
  error: string | null;
  skippedVersion: string | null;
  dismissedForSession: boolean;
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

/** Installing a missing agent CLI (mirrors core `CliInstallState`). */
export interface CliInstallState {
  provider: UpdatableCli;
  command: string;
  run?: {
    state: 'running' | 'done' | 'failed';
    output: string;
    error?: string;
  };
  canInstallHere?: boolean;
}

/** Apache-2.0 `rtk-oss` binary and Cloud CLI hook status (mirrors core `rtk-setup`). */
export type RtkHookProvider = 'claude' | 'codex' | 'antigravity';

export interface RtkHookStatus {
  supported: boolean;
  enabled: boolean;
  detail: string;
}

export interface RtkStatus {
  installed: boolean;
  source: 'managed' | 'path' | null;
  binaryPath: string | null;
  version: string | null;
  license: 'Apache-2.0';
  hooks: Record<RtkHookProvider, RtkHookStatus>;
  /** False for the phone remote, which may view status but not install or modify hooks. */
  canInstallHere?: boolean;
}

export interface RtkInstallResult {
  binaryPath: string;
  version: string;
  assetName: string;
}

export interface RtkInstallResponse {
  install: RtkInstallResult;
  status: RtkStatus;
}

export interface RtkHookResponse {
  hook: RtkHookStatus;
  status: RtkStatus;
}

/** Reusable prompt from `.localcode/prompts` or `.claude/commands` (mirrors core `SavedPrompt`). */
/** A skill or custom command the chat's CLI agent runs itself (core `AgentCommand`). */
export interface AgentCommand {
  name: string;
  description: string;
  argumentHint?: string;
  file: string;
}

export interface SavedPrompt {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  source: 'localcode' | 'claude';
  file: string;
}

// ---- Native models (built-in llama.cpp engine) ----

export type NativeEngineVariant = 'cuda' | 'vulkan' | 'cpu' | 'metal';

export interface NativeInstalledEngine {
  variant: NativeEngineVariant;
  tag: string;
  serverPath: string;
  installedAt: number;
}

export interface NativeJob {
  id: string;
  kind: 'engine' | 'download' | 'compare';
  /** `compare` jobs: the model measured and the results so far */
  modelId?: string;
  results?: SpeedResult[];
  label: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  message: string;
  received?: number;
  total?: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface NativeServerState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  modelId?: string;
  modelName?: string;
  engineVariant?: string;
  engineTag?: string;
  baseUrl?: string;
  contextLength?: number;
  options?: { contextLength: number; gpuLayers: number; flashAttention: string; useMmproj: boolean };
  error?: string;
  note?: string;
  startedAt?: number;
  loadedAt?: number;
}

export interface NativeStatus {
  platform: string;
  gpu: { vendor: 'nvidia' | 'amd' | 'other' | 'none'; name?: string; vramMiB?: number; integrated?: boolean; sharedMiB?: number };
  /** Memory a model can use (RAM shared with an integrated GPU is counted once) */
  memory: { gpuBytes?: number; totalBytes: number };
  supportedVariants: NativeEngineVariant[];
  recommendedVariant: NativeEngineVariant;
  selectedVariant: NativeEngineVariant;
  engines: NativeInstalledEngine[];
  server: NativeServerState;
  jobs: NativeJob[];
  /** The installed engine knows `--spec-type` */
  speculationSupported?: boolean;
  modelDirs: string[];
}

export interface NativeHelperStatus {
  enabled: boolean;
  modelId: string | null;
  state: 'idle' | 'loading' | 'loaded';
  busy: boolean;
  memoryBytes: number;
  /** Why it could not be used right now */
  reason: string | null;
  /** Neither the main model nor embedding models; smallest first */
  candidates: Array<{ id: string; name: string; sizeBytes: number }>;
}

export type ModelFit = 'gpu' | 'moe-ram' | 'dense-ram' | 'disk';

export interface StarterModelEntry {
  id: string;
  label: string;
  repo: string;
  filename: string;
  approxBytes: number;
  minVramOrRamBytes: number;
  summary: string;
  moe?: boolean;
}

export interface StarterModelRecommendation {
  model: StarterModelEntry;
  fit: ModelFit;
  reason: string;
}

export interface OnboardingStatus {
  native: {
    engines: NativeInstalledEngine[];
    memory: { gpuBytes?: number; totalBytes: number };
    gpu: NativeStatus['gpu'];
    recommendedVariant: NativeEngineVariant;
    selectedVariant: NativeEngineVariant;
    localModelCount: number;
    server: NativeServerState;
    jobs: NativeJob[];
  };
  recommendation: StarterModelRecommendation;
  providers: {
    claude: ClaudeCliStatus;
    antigravity: AntigravityCliStatus;
    codex: CodexCliStatus;
  };
  workspaceCount: number;
  sessionCount: number;
}

export type SpeculationMode = 'off' | 'ngram' | 'mtp';

/** One option of "Compare speed". */
export interface SpeedResult {
  mode: SpeculationMode;
  tokensPerSecond?: number;
  draftTokens?: number;
  draftAcceptedTokens?: number;
  error?: string;
}

export interface NativeModelFile {
  id: string;
  name: string;
  path: string;
  sizeBytes: number;
  root: string;
  mmprojPath?: string;
  architecture?: string;
  quantization?: string;
  sizeLabel?: string;
  maxContextLength?: number;
  blockCount?: number;
  /** Above 0 = Mixture of Experts, otherwise dense */
  expertCount?: number;
  /** The model's GGUF has built-in Multi-Token Prediction heads */
  mtpHeads?: boolean;
  /** Where the model would run on this machine */
  fit?: ModelFit;
  /** Context used unless the user picks one; fitted to the memory free right now */
  defaultContextLength?: number;
  /** Even a small context doesn't fit in the memory shared with the GPU right now */
  memoryShort?: { neededBytes: number; freeBytes: number };
  supportsThinkingToggle?: boolean;
}

export interface HfModelResult {
  id: string;
  downloads: number;
  likes: number;
  lastModified?: string;
}

export interface HfGgufFile {
  path: string;
  size: number;
  parts: string[];
  isProjector: boolean;
  quantization?: string;
}

export interface SystemPromptPreset {
  id: string;
  name: string;
  prompt: string;
}

/** Duplicated from core `RulesetPreset`. */
export interface RulesetPreset {
  id: string;
  name: string;
  ruleset: string;
}

export type RulesetBlockChoice = 'keep' | 'replace';
export type RulesetBlockChoices = Partial<Record<import('../../core/src/context/ruleset-sections').RulesetSectionId, RulesetBlockChoice>>;

export interface RulesetFileSnapshot {
  path: string;
  exists: boolean;
  sha256: string | null;
}

export interface RulesetFilePreview {
  path: string;
  action: 'create' | 'update' | 'unchanged' | 'conflict';
  exists: boolean;
  diff: string | null;
  conflictReason?: string;
}

export interface RulesetBlockPreview {
  id: import('../../core/src/context/ruleset-sections').RulesetSectionId;
  title: string;
  state: 'missing' | 'current' | 'outdated' | 'edited-locally';
  action: 'insert' | 'update' | 'keep' | 'skip-local-edit';
  expectedHash: string;
  storedHash: string | null;
  actualHash: string | null;
  diff: string | null;
  existingBlock: string | null;
  renderedBlock: string;
}

export interface LegacyDuplicateRulesReport {
  hasDuplicates: boolean;
  headings: string[];
  hasLegacyMarker: boolean;
}

export type RulesetHealthStatus = 'pass' | 'warn' | 'fail';

export type RulesetHealthCheckId =
  | 'managed-blocks'
  | 'claude-import'
  | 'claude-settings'
  | 'glossary'
  | 'git-branch-remote'
  | 'instruction-budget';

export interface RulesetHealthCheck {
  id: RulesetHealthCheckId;
  label: string;
  status: RulesetHealthStatus;
  detail: string;
  fixable: boolean;
}

export interface RulesetHealthReport {
  status: RulesetHealthStatus;
  checks: RulesetHealthCheck[];
  counts: {
    pass: number;
    warn: number;
    fail: number;
  };
  instructionChars: number;
  instructionLimit: number;
}

export interface RulesetPlanResponse {
  workspaceId: string;
  cwd: string;
  mode: 'managed' | 'prompt';
  rulesetId: string;
  hasConfigFile: boolean;
  isEmptyRepo: boolean;
  isGitRepo: boolean;
  turnRunning: boolean;
  config: import('../../core/src/context/ruleset-sections').ResolvedRepoRulesetConfig;
  legacyMarker: { id: string; hash: string; raw: string } | null;
  legacySyncStatus?: 'synced' | 'outdated' | 'never';
  legacyDuplicateRules: LegacyDuplicateRulesReport;
  blocks: RulesetBlockPreview[];
  extraBlockIds: string[];
  files: RulesetFilePreview[];
  snapshots: RulesetFileSnapshot[];
  hasChanges: boolean;
  hasConflicts: boolean;
  summary: {
    blocks: {
      missing: number;
      current: number;
      outdated: number;
      editedLocally: number;
    };
    files: {
      create: number;
      update: number;
      unchanged: number;
      conflict: number;
    };
  };
  health?: RulesetHealthReport;
}

export interface RulesetApplyResponse {
  ok: boolean;
  reason?: 'files-changed' | 'conflicts';
  postReason?: 'turn-running' | 'files-changed' | 'conflicts';
  error?: string;
  changedFiles: string[];
  writtenFiles: string[];
  unchangedFiles: string[];
  skippedBlocks: import('../../core/src/context/ruleset-sections').RulesetSectionId[];
  conflicts: Array<{ path: string; reason: string }>;
  isEmptyRepo?: boolean;
  legacyDuplicateRules?: LegacyDuplicateRulesReport;
}

export interface ProjectInstructionFileInfo {
  name: string;
  exists: boolean;
  content: string;
}

export interface ProjectInstructionsTruncation {
  truncated: boolean;
  originalChars: number;
  limitChars: number;
  maxContextTokens?: number;
  omittedSections: string[];
  partialSection?: string;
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
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
}

export interface GitHubAuthState {
  connected: boolean;
  user: GitHubUser | null;
  hasClientId: boolean;
  ghCliAvailable?: boolean;
  /** Uses gh's own login instead of a token stored by AgenticDeck. */
  viaGh?: boolean;
  /** The saved login can't be read here, because the system keychain isn't available. */
  locked?: boolean;
}

export interface GitHubCliSetupResponse {
  ok: boolean;
  ghPath: string | null;
  steps: BlenderMcpSetupStep[];
  connected: boolean;
  user: GitHubUser | null;
}

export interface GitHubDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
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

// ---- Voice input (whisper.cpp) — mirrors core `whisper.ts` ----

export type VoiceEngineVariant = 'cuda' | 'cpu';

export interface VoiceModelEntry {
  id: string;
  label: string;
  size: number;
  speed: 'fastest' | 'fast' | 'medium' | 'slow' | 'unknown';
  note: string;
  installed: boolean;
}

export interface VoiceStatus {
  platform: string;
  supported: boolean;
  unsupportedReason?: string;
  supportedVariants: VoiceEngineVariant[];
  recommendedVariant: VoiceEngineVariant | null;
  selectedVariant: VoiceEngineVariant | null;
  engines: Array<{ variant: VoiceEngineVariant; tag: string; serverPath: string; installedAt: number }>;
  models: VoiceModelEntry[];
  languages: Record<string, string>;
  server: {
    status: 'idle' | 'starting' | 'ready' | 'error';
    modelId?: string;
    variant?: VoiceEngineVariant;
    gpu?: boolean;
    error?: string;
  };
  jobs: NativeJob[];
  /** An external whisper-server set with LOCAL_CODE_WHISPER_URL */
  externalUrl?: string;
  /** Ready to transcribe: engine + model installed (or an external server) */
  ready: boolean;
}

export interface VoiceTranscribeResult {
  text: string;
  language: string;
  model: string;
  durationSec: number;
}

/** A message waiting for its folder to be free (Turn file tracking; daemon `turn-queue.ts`). */
export interface QueuedTurn {
  id: string;
  sessionId: string;
  prompt: string;
  modelId?: string;
  attachments?: MessageAttachment[];
  createdAt: number;
  /** Waits for every chat and job chain of the repo, not only the folder. */
  waitForRepo?: boolean;
  afterChains?: string[];
}

/** Job chains (daemon `runtime/job-chains.ts`; keep in sync). */
export type JobChainStatus = 'queued' | 'running' | 'waiting' | 'paused' | 'done' | 'cancelled';
export type ChainJobStatus = 'pending' | 'running' | 'done' | 'paused' | 'skipped' | 'cancelled';
export type ChainPauseReason =
  | 'blocked'
  | 'error'
  | 'stopped'
  | 'step_limit'
  | 'push_conflict'
  | 'merge_conflict'
  | 'verify_failed'
  | 'sensitive_changes'
  | 'ci_failed'
  | 'usage_limit'
  | 'missing_marker'
  | 'user';

export interface ChainJobSettings {
  backend: SessionBackend;
  modelId: string | null;
  claudeModel: string | null;
  antigravityModel: string | null;
  codexModel: string | null;
  thinkingMode: ThinkingMode;
  approvalMode: ApprovalMode;
  enabledMcpServers: string[];
}

export interface ChainJob extends ChainJobSettings {
  id: string;
  title: string;
  prompt: string;
  status: ChainJobStatus;
  sessionId: string | null;
  turnId: string | null;
  commitSha: string | null;
  reason: ChainPauseReason | null;
  message: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  attempts: number;
  dependsOn?: string[];
  worktreeBranch?: string | null;
  continueInChat?: boolean;
  /** Set while the job's own chat resolves a merge conflict with the main checkout's branch. */
  mergeConflict?: ChainMergeConflict | null;
  /** Automatic conflict-resolution turns used since the last Resume. */
  mergeAttempts?: number;
  /** Automatic verification-gate retry turns used since the last Resume. */
  verifyAttempts?: number;
  /** Sensitive files modified by this job when paused with `sensitive_changes`. */
  sensitiveFiles?: string[];
}

export interface ChainMergeConflict {
  files: string[];
  branch: string | null;
  unresolved?: string | null;
}

export interface ChainFallbackAgent {
  backend: SessionBackend;
  /** null: keep the job's model for that agent. */
  model: string | null;
}

/** Mirrors the daemon's `ChainPlanLink`. */
export interface ChainPlanLink {
  slug: string;
  phaseId: string;
  planTitle: string;
}

export interface JobChain {
  /** The user is editing unstarted jobs: no new job starts until they finish. */
  editingJobs?: boolean;
  id: string;
  workspaceId: string;
  sourceSessionId: string | null;
  title: string;
  /** The plan phase the chain was started from; absent for ordinary chains. */
  planLink?: ChainPlanLink;
  status: JobChainStatus;
  pauseReason: ChainPauseReason | null;
  pauseMessage: string | null;
  resumeAt: number | null;
  autoResume: boolean;
  allowAgentFallback: boolean;
  /** Who takes over, in priority order. Empty: any available agent, local model last. */
  fallbackAgents: ChainFallbackAgent[];
  /** Run independent jobs concurrently in isolated git worktrees and merge them back when each finishes. */
  allowParallel?: boolean;
  /** Maximum concurrent jobs when `allowParallel` is true. */
  maxParallel?: number;
  /** Optional shell command run in the job's working directory before merging/advancing. */
  verifyCommand?: string | null;
  /** Max retry turns after a failed verification command (0..2). */
  maxVerifyRetries?: number;
  /** Allow edits to sensitive files (workflows, hooks, package.json scripts) without pausing. */
  allowSensitiveEdits?: boolean;
  /** `pr`: once every job is done, the work goes into a Pull Request. */
  deliveryMode?: 'branch' | 'pr';
  prBaseBranch?: string;
  prDraft?: boolean;
  /** The chain is `done` only once the Pull Request's CI checks pass. */
  waitForCiChecks?: boolean;
  prUrl?: string;
  prNumber?: number;
  ciStatus?: 'pending' | 'passed' | 'failed';
  pauseRequested: boolean;
  /** The next job waits until another chat stops working in the folder. */
  waitingForChat?: boolean;
  /** While `queued`: chains of the same repo that must finish before this one starts. */
  startAfter?: string[];
  defaults: ChainJobSettings;
  jobs: ChainJob[];
  createdAt: number;
  updatedAt: number;
}

/** Another chat with a turn tracked in a folder, and the files it changed so far. */
export interface FolderTurn {
  sessionId: string;
  title: string;
  running: boolean;
  files: string[];
}

/** What a message would run alongside in the repo. */
export interface RepoActivity {
  turns: FolderTurn[];
  chains: Array<{ id: string; title: string; status: JobChainStatus }>;
}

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

/** A language server the local loop can use for code diagnostics. */
export interface LanguageServerStatus {
  id: string;
  label: string;
  found: boolean;
  location: string | null;
  installHint: string;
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

/** A skill of the folder (local models load it with `load_skill`). */
export interface SkillSummary {
  name: string;
  description: string;
  file: string;
}

/** `.localcode/hooks.json` of the folder and whether this version of it is trusted. */
export interface HooksStatus {
  exists: boolean;
  hash: string | null;
  trusted: boolean;
  hooks: Array<{ event: 'PreToolUse' | 'PostToolUse' | 'Stop'; matcher: string; command: string }>;
  error: string | null;
}

/** `.localcode/worktree.json` status and whether this version of it is trusted. */
export interface WorktreeSetupTrustStatus {
  exists: boolean;
  commands: string[];
  timeoutSeconds: number;
  hash: string | null;
  trusted: boolean;
  error: string | null;
}

export interface WorktreeSetupRunResult {
  ran: boolean;
  ok: boolean;
  skippedReason?: 'missing' | 'invalid' | 'no_commands' | 'untrusted' | 'aborted' | 'sandbox_unavailable';
  output?: string;
  error?: string;
}

/** Per-workspace `.localcode/memory.md` state (Phase 14c). */
export interface ProjectMemoryStatus {
  content: string;
  chars: number;
  lines: number;
  truncated: boolean;
  exists: boolean;
  maxChars: number;
  maxLines: number;
}

/** Curated MIT-licensed starter skill from `obra/superpowers` (Phase 14d). */
export interface StarterSkillStatus {
  id: string;
  name: string;
  description: string;
  sourceRepo: string;
  license: 'MIT';
  sourceUrl: string;
  skillPath: string;
  installed: boolean;
}

export interface InstallStarterSkillResponse {
  ok: boolean;
  skill?: Omit<StarterSkillStatus, 'installed'>;
  skillFile?: string;
  licenseFile?: string;
  error?: string;
  skills: StarterSkillStatus[];
}

export type Context7McpSetupResponse = BlenderMcpSetupResponse;

/** Opt-in Phone Remote push notifications (Phase 14b). */
export interface PushNotificationsConfig {
  enabled: boolean;
  ntfyUrl: string;
  ntfyToken?: string;
  webPushEnabled: boolean;
  onApproval: boolean;
  onChainPause: boolean;
  onTurnError: boolean;
  onPlanAlert?: boolean;
}

export interface PushDispatchResult {
  channel: 'ntfy' | 'web_push';
  ok: boolean;
  status?: number;
  error?: string;
  expired?: boolean;
  endpoint?: string;
  subscriptionId?: string;
}

export interface PushConfigResponse {
  config: PushNotificationsConfig;
  subscriptionCount: number;
  vapidPublicKey: string;
}

export interface PushTestResponse {
  ok: boolean;
  results: PushDispatchResult[];
}

export interface VapidPublicKeyResponse {
  publicKey: string;
  enabled: boolean;
}

export interface WebPushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
}

export interface WebPushSubscriptionRecord {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
  createdAt: number;
}

export interface WebPushSubscribeResponse {
  ok: boolean;
  subscription: WebPushSubscriptionRecord;
  subscriptionCount: number;
}

export interface WebPushUnsubscribeResponse {
  ok: boolean;
  removed: boolean;
  subscriptionCount: number;
}

// ---- Code review (mirrors core `review/code-review.ts` and the daemon's review service) ----

export interface ReviewFinding {
  file: string;
  line: number | null;
  severity: 'critical' | 'major' | 'minor' | 'nit';
  summary: string;
}

export type ReviewTarget =
  | { kind: 'branch'; branch?: string; base?: string }
  | { kind: 'pr'; number: number }
  | { kind: 'turn'; sessionId: string; checkpointId: string };

export interface ReviewAgent {
  backend: SessionBackend;
  model?: string | null;
}

export interface AutoReviewSettings extends ReviewAgent {
  onPr: boolean;
  onChain: boolean;
}

export interface ReviewResult {
  sessionId: string;
  target: ReviewTarget;
  label: string;
  diff: string;
  running: boolean;
  findings: ReviewFinding[];
  error: string | null;
  postedAt?: number;
  loopId?: string;
}

export interface StartReviewInput extends ReviewAgent {
  target: ReviewTarget;
  sourceSessionId?: string | null;
  /** What was asked for (branch and PR reviews; a turn review uses the turn's own message). */
  requirements?: string | null;
  /** Fix critical and major findings and review again (uses more quota). */
  fixLoop?: boolean;
  /** Approval mode of the chat created for the fixes. */
  fixApprovalMode?: ApprovalMode;
}

/** Why a "Fix and re-review" loop ended. Only `clean` is a pass. */
export type ReviewLoopEnd =
  | 'clean'
  | 'max_rounds'
  | 'repeated'
  | 'no_changes'
  | 'invalid_findings'
  | 'usage_limit'
  | 'error'
  | 'stopped'
  | 'interrupted';

export interface ReviewLoop {
  id: string;
  workspaceId: string;
  label: string;
  status: 'reviewing' | 'fixing' | 'done';
  round: number;
  maxRounds: number;
  reviewSessionIds: string[];
  fixSessionId: string | null;
  endReason: ReviewLoopEnd | null;
  message: string | null;
  /** Findings of the last review that could be read, and the chat they are from. */
  unresolved: ReviewFinding[];
  findingsSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

// ---- Schedules (mirrors daemon `runtime/schedules.ts`) ----

export type ScheduleRule =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'hours'; every: number };

export type ScheduleTarget =
  | { kind: 'prompt'; prompt: string }
  | { kind: 'chain'; jobs: Array<{ title: string; prompt: string }> };

export interface Schedule {
  id: string;
  workspaceId: string;
  name: string;
  enabled: boolean;
  rule: ScheduleRule;
  target: ScheduleTarget;
  settings: ChainJobSettings;
  catchUp: boolean;
  nextRunAt: number | null;
  lastRun: {
    at: number;
    status: 'running' | 'done' | 'failed' | 'paused' | 'skipped';
    note: string | null;
    sessionId: string | null;
    chainId: string | null;
  } | null;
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
