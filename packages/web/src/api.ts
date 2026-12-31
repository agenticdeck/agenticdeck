import type { MentionEntry } from './utils/mentions';
import type {
  AgentEvent,
  PermissionRule,
  LanguageServerStatus,
  AgentCommand,
  SavedPrompt,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  AppSettings,
  CheckpointInfo,
  ClaudeCliStatus,
  GitBranchInfo,
  GitHubAuthState,
  GitHubDeviceCode,
  GitHubUser,
  GitStatusInfo,
  ManagedProcessInfo,
  McpServerConfig,
  McpServerStatus,
  ModelInfo,
  PullRequestComment,
  PullRequestInfo,
  Session,
  SessionBackend,
  StoredMessage,
  Workspace,
  RelocateMode,
  RelocatePlan,
  ChangeReviewResult,
  ChatSyncAllResult,
  ChatSyncErrorCode,
  ChatSyncResult,
  ChatSyncStatusInfo,
} from './types';

interface DesktopAuthBridge {
  getLocalAuthToken?: () => Promise<string | null>;
}

let cachedLocalAuthTokenPromise: Promise<string | null> | null = null;
let localAuthCookieReady: Promise<void> | null = null;

function getLocalAuthToken(): Promise<string | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  const bridge = (window as unknown as { localCodeDesktop?: DesktopAuthBridge }).localCodeDesktop;
  if (!bridge?.getLocalAuthToken) return Promise.resolve(null);
  if (!cachedLocalAuthTokenPromise) {
    cachedLocalAuthTokenPromise = Promise.resolve(bridge.getLocalAuthToken()).catch(() => null);
  }
  return cachedLocalAuthTokenPromise;
}

async function buildApiHeaders(extra?: HeadersInit, contentType?: string): Promise<Headers> {
  const headers = new Headers(extra);
  if (contentType && !headers.has('Content-Type')) {
    headers.set('Content-Type', contentType);
  }
  if (!headers.has('Authorization')) {
    const token = await getLocalAuthToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

async function ensureLocalAuthCookie(): Promise<void> {
  const token = await getLocalAuthToken();
  if (!token) return;
  if (!localAuthCookieReady) {
    localAuthCookieReady = fetch('/api/auth/local/bootstrap', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: '{}',
    })
      .then((res) => {
        if (!res.ok) localAuthCookieReady = null;
      })
      .catch(() => {
        localAuthCookieReady = null;
      });
  }
  await localAuthCookieReady;
}

export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = await buildApiHeaders(init?.headers, 'application/json');
  const res = await fetch(url, {
    ...init,
    headers,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error ?? `Request failed (${res.status})`));
  }
  return data as T;
}

/** A chat sync request failed; `code` comes from the daemon (`no-passphrase`, `wrong-passphrase`, ...). */
export class ChatSyncRequestError extends Error {
  constructor(
    message: string,
    readonly code: ChatSyncErrorCode
  ) {
    super(message);
    this.name = 'ChatSyncRequestError';
  }
}

async function chatSyncRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = await buildApiHeaders(init?.headers, 'application/json');
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers });
  } catch (err) {
    throw new ChatSyncRequestError(err instanceof Error ? err.message : String(err), 'failed');
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ChatSyncRequestError(
      String(data.error ?? `Request failed (${res.status})`),
      (typeof data.code === 'string' ? data.code : 'failed') as ChatSyncErrorCode
    );
  }
  return data as T;
}

export const api = {
  health: () => request<{ ok: boolean; name: string; version: string }>('/api/health'),

  getSettings: () => request<AppSettings>('/api/settings'),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<AppSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),

  // ---- Agent CLI updates ----
  getCliInstall: (provider: import('./types').UpdatableCli) =>
    request<import('./types').CliInstallState>(`/api/cli-install/${provider}`),
  startCliInstall: (provider: import('./types').UpdatableCli) =>
    request<import('./types').CliInstallState>(`/api/cli-install/${provider}`, { method: 'POST' }),
  getCliUpdates: () => request<import('./types').CliUpdatesState>('/api/cli-updates'),
  checkCliUpdates: () => request<import('./types').CliUpdatesState>('/api/cli-updates/check', { method: 'POST' }),
  cliUpdateAction: (provider: import('./types').UpdatableCli, action: 'update' | 'later' | 'skip') =>
    request<import('./types').CliUpdatesState>(`/api/cli-updates/${provider}/${action}`, { method: 'POST' }),

  // ---- rtk-oss (Apache-2.0) installer & Cloud CLI hooks ----
  getRtkStatus: () => request<import('./types').RtkStatus>('/api/rtk/status'),
  installRtk: () => request<import('./types').RtkInstallResponse>('/api/rtk/install', { method: 'POST' }),
  enableRtkHook: (provider: import('./types').RtkHookProvider) =>
    request<import('./types').RtkHookResponse>('/api/rtk/hooks', {
      method: 'POST',
      body: JSON.stringify({ provider }),
    }),
  disableRtkHook: (provider: import('./types').RtkHookProvider) =>
    request<import('./types').RtkHookResponse>(`/api/rtk/hooks/${provider}`, { method: 'DELETE' }),

  // ---- Voice input (whisper.cpp) ----
  voiceStatus: () => request<import('./types').VoiceStatus>('/api/voice/status'),
  voiceInstallEngine: (variant?: string) =>
    request<{ job: import('./types').NativeJob }>('/api/voice/engine/install', {
      method: 'POST',
      body: JSON.stringify({ variant }),
    }),
  voiceRemoveEngine: (variant: string) =>
    request<{ removed: boolean }>(`/api/voice/engine/${variant}`, { method: 'DELETE' }),
  voiceDownloadModel: (id: string) =>
    request<{ job: import('./types').NativeJob }>('/api/voice/models/download', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  voiceRemoveModel: (id: string) =>
    request<{ removed: boolean }>(`/api/voice/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  voiceCancelJob: (id: string) => request<{ cancelled: boolean }>(`/api/voice/jobs/${id}/cancel`, { method: 'POST' }),
  /** Sends a 16 kHz mono WAV; language/translate come from Settings. */
  voiceTranscribe: (wav: Blob) =>
    request<import('./types').VoiceTranscribeResult>('/api/voice/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wav,
    }),

  // ---- Native models (built-in llama.cpp engine) ----
  getOnboardingStatus: () => request<import('./types').OnboardingStatus>('/api/onboarding/status'),
  nativeHelper: () => request<import('./types').NativeHelperStatus>('/api/native/helper'),
  nativeStatus: () => request<import('./types').NativeStatus>('/api/native/status'),
  nativeModels: () =>
    request<{ models: import('./types').NativeModelFile[]; server: import('./types').NativeServerState }>(
      '/api/native/models'
    ),
  nativeLogs: () => request<{ lines: string[] }>('/api/native/logs'),
  nativeInstallEngine: (variant?: string) =>
    request<{ job: import('./types').NativeJob }>('/api/native/engine/install', {
      method: 'POST',
      body: JSON.stringify({ variant }),
    }),
  nativeRemoveEngine: (variant: string) =>
    request<{ removed: boolean }>(`/api/native/engine/${variant}`, { method: 'DELETE' }),
  nativeLoad: (
    modelId: string,
    opts: { contextLength?: number; gpuLayers?: number; flashAttention?: 'auto' | 'on' | 'off'; kvCacheQuant?: 'auto' | 'f16' | 'q8_0'; moeOffload?: 'auto' | 'on' | 'off'; useMmproj?: boolean; extraArgs?: string; allowLowMemory?: boolean } = {}
  ) =>
    request<{ server: import('./types').NativeServerState }>('/api/native/load', {
      method: 'POST',
      body: JSON.stringify({ modelId, ...opts }),
    }),
  nativeCompareSpeed: (modelId: string) =>
    request<{ job: import('./types').NativeJob }>('/api/native/compare-speed', {
      method: 'POST',
      body: JSON.stringify({ modelId }),
    }),
  nativeUnload: () =>
    request<{ server: import('./types').NativeServerState }>('/api/native/unload', { method: 'POST' }),
  hfSearch: (q: string) =>
    request<{ results: import('./types').HfModelResult[] }>(`/api/native/hf/search?q=${encodeURIComponent(q)}`),
  hfFiles: (repo: string) =>
    request<{ files: import('./types').HfGgufFile[] }>(`/api/native/hf/files?repo=${encodeURIComponent(repo)}`),
  hfDownload: (repo: string, file: string) =>
    request<{ job: import('./types').NativeJob }>('/api/native/hf/download', {
      method: 'POST',
      body: JSON.stringify({ repo, file }),
    }),
  cancelNativeJob: (id: string) =>
    request<{ cancelled: boolean }>(`/api/native/jobs/${id}/cancel`, { method: 'POST' }),

  listModels: () =>
    request<{ connected: boolean; models: ModelInfo[]; error?: string }>('/api/models'),

  getClaudeStatus: () => request<ClaudeCliStatus>('/api/providers/claude'),
  getCodexStatus: () => request<import('./types').CodexCliStatus>('/api/providers/codex'),
  getAntigravityStatus: () =>
    request<import('./types').AntigravityCliStatus>('/api/providers/antigravity'),
  startProviderLogin: (
    provider: import('./types').CliAuthProvider,
    opts?: { noBrowser?: boolean; console?: boolean }
  ) =>
    request<{ login: import('./types').CliLoginSessionState }>(
      `/api/providers/${provider}/login/start`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? {}),
      }
    ),
  getProviderLoginStatus: (provider: import('./types').CliAuthProvider, refresh = false) =>
    request<{
      login: import('./types').CliLoginSessionState;
      cli: ClaudeCliStatus | import('./types').AntigravityCliStatus | null;
    }>(`/api/providers/${provider}/login/status${refresh ? '?refresh=true' : ''}`),
  submitProviderLoginCode: (provider: import('./types').CliAuthProvider, code: string) =>
    request<{ login: import('./types').CliLoginSessionState }>(
      `/api/providers/${provider}/login/code`,
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      }
    ),
  cancelProviderLogin: (provider: import('./types').CliAuthProvider) =>
    request<{ login: import('./types').CliLoginSessionState }>(
      `/api/providers/${provider}/login/cancel`,
      { method: 'POST' }
    ),
  logoutProvider: (provider: import('./types').CliAuthProvider) =>
    request<{
      ok: boolean;
      output: string;
      cli: ClaudeCliStatus | import('./types').AntigravityCliStatus;
    }>(`/api/providers/${provider}/logout`, { method: 'POST' }),

  // MCP Servers
  listMcpServers: (ctx?: { workspaceId?: string | null; sessionId?: string | null }) => {
    const qs = new URLSearchParams();
    if (ctx?.workspaceId) qs.set('workspaceId', ctx.workspaceId);
    if (ctx?.sessionId) qs.set('sessionId', ctx.sessionId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ servers: McpServerStatus[] }>(`/api/mcp/servers${suffix}`);
  },
  saveMcpServer: (
    input: Partial<McpServerConfig> & {
      autoConnect?: boolean;
      workspaceId?: string | null;
      sessionId?: string | null;
    }
  ) =>
    request<{ server: McpServerStatus; error?: string }>('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        workspaceId: input.workspaceId ?? undefined,
        sessionId: input.sessionId ?? undefined,
      }),
    }),
  updateMcpServer: (
    id: string,
    patch: Partial<McpServerConfig> & {
      workspaceId?: string | null;
      sessionId?: string | null;
    }
  ) =>
    request<{ server: McpServerStatus; servers: McpServerStatus[] }>(
      `/api/mcp/servers/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          ...patch,
          workspaceId: patch.workspaceId ?? undefined,
          sessionId: patch.sessionId ?? undefined,
        }),
      }
    ),
  deleteMcpServer: (id: string) =>
    request<{ deleted: boolean }>(`/api/mcp/servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  connectMcpServer: (
    id: string,
    options?: { acceptSchemaChange?: boolean; workspaceId?: string | null; sessionId?: string | null }
  ) =>
    request<{ server: McpServerStatus }>(`/api/mcp/servers/${encodeURIComponent(id)}/connect`, {
      method: 'POST',
      body: options
        ? JSON.stringify({
            acceptSchemaChange: options.acceptSchemaChange,
            workspaceId: options.workspaceId ?? undefined,
            sessionId: options.sessionId ?? undefined,
          })
        : undefined,
    }),
  acceptMcpServerSchema: (id: string, ctx?: { workspaceId?: string | null; sessionId?: string | null }) =>
    request<{ server: McpServerStatus }>(`/api/mcp/servers/${encodeURIComponent(id)}/accept-schema`, {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: ctx?.workspaceId ?? undefined,
        sessionId: ctx?.sessionId ?? undefined,
      }),
    }),
  disconnectMcpServer: (id: string, ctx?: { workspaceId?: string | null; sessionId?: string | null }) =>
    request<{ server: McpServerStatus }>(`/api/mcp/servers/${encodeURIComponent(id)}/disconnect`, {
      method: 'POST',
      body: ctx
        ? JSON.stringify({
            workspaceId: ctx.workspaceId ?? undefined,
            sessionId: ctx.sessionId ?? undefined,
          })
        : undefined,
    }),
  importClaudeMcp: (workspaceId?: string | null, sessionId?: string | null) =>
    request<{ imported: string[]; servers: McpServerStatus[] }>('/api/mcp/import-claude', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: workspaceId ?? undefined,
        sessionId: sessionId ?? undefined,
      }),
    }),
  setupGodotMcp: (godotPath?: string, ctx?: { workspaceId?: string | null; sessionId?: string | null }) =>
    request<import('./types').BlenderMcpSetupResponse & { godotPath: string | null }>('/api/mcp/setup/godot', {
      method: 'POST',
      body: JSON.stringify({
        godotPath,
        workspaceId: ctx?.workspaceId ?? undefined,
        sessionId: ctx?.sessionId ?? undefined,
      }),
    }),
  setupPlaywrightMcp: (ctx?: { workspaceId?: string | null; sessionId?: string | null }) =>
    request<
      import('./types').BlenderMcpSetupResponse & {
        browser: { kind: 'msedge' | 'chrome' | 'chromium'; label: string; executablePath: string | null } | null;
      }
    >('/api/mcp/setup/playwright', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: ctx?.workspaceId ?? undefined,
        sessionId: ctx?.sessionId ?? undefined,
      }),
    }),
  setupBlenderMcp: (ctx?: { workspaceId?: string | null; sessionId?: string | null }) =>
    request<import('./types').BlenderMcpSetupResponse>('/api/mcp/setup/blender', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: ctx?.workspaceId ?? undefined,
        sessionId: ctx?.sessionId ?? undefined,
      }),
    }),
  setupContext7Mcp: (opts?: {
    apiKey?: string;
    probe?: boolean;
    registerClis?: boolean;
    workspaceId?: string | null;
    sessionId?: string | null;
  }) =>
    request<import('./types').Context7McpSetupResponse>('/api/mcp/setup/context7', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),

  listWorkspaces: () => request<{ workspaces: Workspace[] }>('/api/workspaces'),
  createWorkspace: (path: string, name?: string) =>
    request<{ workspace: Workspace }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path, name }),
    }),
  openDefaultWorkspace: () => request<{ workspace: Workspace }>('/api/workspaces/default', { method: 'POST' }),
  // ---- Chat sync (dev-docs/CHAT_SYNC.md) ----
  chatSyncStatus: (workspaceId: string) =>
    chatSyncRequest<ChatSyncStatusInfo>(`/api/workspaces/${workspaceId}/chat-sync/status`),
  chatSyncWorkspace: (workspaceId: string) =>
    chatSyncRequest<ChatSyncResult>(`/api/workspaces/${workspaceId}/chat-sync`, { method: 'POST' }),
  chatSyncAll: () => chatSyncRequest<ChatSyncAllResult>('/api/chat-sync/all', { method: 'POST' }),
  chatSyncPassphraseState: () => request<{ set: boolean }>('/api/chat-sync/passphrase'),
  setChatSyncPassphrase: (passphrase: string | null) =>
    request<{ set: boolean }>('/api/chat-sync/passphrase', {
      method: 'PUT',
      body: JSON.stringify({ passphrase }),
    }),
  renameWorkspace: (id: string, displayName: string | null) =>
    request<{ workspace: Workspace }>(`/api/workspaces/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ displayName }),
    }),
  reorderWorkspaces: (ids: string[]) =>
    request<{ ok: boolean }>('/api/workspaces/order', { method: 'PUT', body: JSON.stringify({ ids }) }),

  reorderSessions: (ids: string[]) =>
    request<{ ok: boolean }>('/api/sessions/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  /** Change folder (Git panel): `preview` only checks and lists the steps. */
  relocateWorkspace: (id: string, body: { path: string; mode: RelocateMode }, preview = false) =>
    request<{ plan: RelocatePlan; workspace?: Workspace; warnings?: string[] }>(
      `/api/workspaces/${id}/relocate${preview ? '?preview=1' : ''}`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  deleteWorkspace: (id: string) =>
    request<{ deleted: boolean; removedChats?: number }>(`/api/workspaces/${id}`, { method: 'DELETE' }),

  listSessions: (workspaceId?: string) =>
    request<{ sessions: Session[] }>(
      workspaceId ? `/api/sessions?workspaceId=${encodeURIComponent(workspaceId)}` : '/api/sessions'
    ),
  createSession: (input: {
    workspaceId: string;
    title?: string;
    backend?: SessionBackend;
    modelId?: string | null;
    approvalMode?: ApprovalMode;
    enabledMcpServers?: string[];
    isolatedWorktree?: boolean;
    branchName?: string;
  }) =>
    request<{ session: Session; worktreeSetup?: import('./types').WorktreeSetupRunResult }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateSession: (
    id: string,
    patch: Partial<{
      title: string;
      backend: SessionBackend;
      modelId: string | null;
      approvalMode: ApprovalMode;
      enabledMcpServers: string[];
      claudeModel: string | null;
      antigravityModel: string | null;
      codexModel: string | null;
      systemPromptPresetId: string | null;
      systemPromptOverride: string | null;
      includeProjectInstructions: boolean;
      thinkingMode: import('./types').ThinkingMode;
      chatSyncFullHistory: boolean;
      planFirst: boolean;
    }>
  ) =>
    request<{ session: Session }>(`/api/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  updateGitSync: (workspaceId: string, body: { autoPush: boolean; workBranch: string | null; writeRules: boolean }) =>
    request<{ workspace: Workspace; mainBranch: string; steps: string[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/git-sync`,
      { method: 'PUT', body: JSON.stringify(body) }
    ),
  getUsage: (opts: { antigravity?: boolean; refresh?: boolean } = {}) =>
    request<import('./types').UsageResponse>(
      `/api/usage?antigravity=${opts.antigravity === false ? '0' : '1'}${opts.refresh ? '&refresh=1' : ''}`
    ),
  getOpenAICompatibleKeyStatus: () => request<{ hasKey: boolean }>('/api/providers/openai/key'),
  setOpenAICompatibleKey: (apiKey: string) =>
    request<{ hasKey: boolean }>('/api/providers/openai/key', { method: 'PUT', body: JSON.stringify({ apiKey }) }),
  clearOpenAICompatibleKey: () =>
    request<{ hasKey: boolean }>('/api/providers/openai/key', { method: 'DELETE' }),
  getDefaultSystemPrompt: () =>
    request<import('./types').SystemPromptPreset>('/api/system-prompt/default'),
  getProjectInstructions: (workspaceId: string, maxContextTokens?: number) => {
    const qs =
      typeof maxContextTokens === 'number' && maxContextTokens > 0
        ? `?maxContextTokens=${encodeURIComponent(String(Math.floor(maxContextTokens)))}`
        : '';
    return request<{
      files: import('./types').ProjectInstructionFileInfo[];
      truncation?: import('./types').ProjectInstructionsTruncation;
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/instructions${qs}`);
  },
  saveProjectInstruction: (workspaceId: string, file: string, content: string) =>
    request<{
      files: import('./types').ProjectInstructionFileInfo[];
      truncation?: import('./types').ProjectInstructionsTruncation;
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/instructions`, {
      method: 'PUT',
      body: JSON.stringify({ file, content }),
    }),
  planRulesetSync: (
    workspaceId: string,
    body: {
      rulesetId?: string;
      config?: Partial<import('../../core/src/context/ruleset-sections').RepoRulesetConfig>;
      isBuiltinEdited?: boolean;
      customRulesetText?: string;
      blockChoices?: import('./types').RulesetBlockChoices;
    } = {}
  ) =>
    request<import('./types').RulesetPlanResponse>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/ruleset/plan`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  applyRulesetSync: async (
    workspaceId: string,
    body: {
      rulesetId?: string;
      config?: Partial<import('../../core/src/context/ruleset-sections').RepoRulesetConfig>;
      isBuiltinEdited?: boolean;
      customRulesetText?: string;
      blockChoices?: import('./types').RulesetBlockChoices;
      snapshots?: import('./types').RulesetFileSnapshot[];
    } = {}
  ): Promise<import('./types').RulesetApplyResponse> => {
    const headers = await buildApiHeaders(undefined, 'application/json');
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/ruleset/apply`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<import('./types').RulesetApplyResponse>;
    if (res.ok || res.status === 409) {
      return {
        ok: Boolean(data.ok),
        reason: data.reason,
        postReason: data.postReason,
        error: data.error,
        changedFiles: data.changedFiles ?? [],
        writtenFiles: data.writtenFiles ?? [],
        unchangedFiles: data.unchangedFiles ?? [],
        skippedBlocks: data.skippedBlocks ?? [],
        conflicts: data.conflicts ?? [],
        isEmptyRepo: data.isEmptyRepo,
        legacyDuplicateRules: data.legacyDuplicateRules,
      };
    }
    throw new Error(String(data.error ?? `Request failed (${res.status})`));
  },
  listCliModels: (provider: 'claude-code' | 'antigravity' | 'codex', refresh = false) =>
    request<{ models: import('./types').CliModelOption[]; error?: string }>(
      `/api/providers/${provider}/models${refresh ? '?refresh=1' : ''}`
    ),
  deleteSession: (id: string, options?: { soft?: boolean }) =>
    request<{ deleted: boolean; undoable?: boolean }>(
      `/api/sessions/${id}${options?.soft ? '?soft=1' : ''}`,
      { method: 'DELETE' }
    ),
  restoreSession: (id: string) =>
    request<{ session: Session }>(`/api/sessions/${id}/restore`, { method: 'POST' }),

  getSessionMessages: (id: string) =>
    request<{
      session: Session;
      running: boolean;
      /** What the running turn is doing now (missing on older daemons). */
      live?: import('./types').TurnLiveState;
      messages: StoredMessage[];
      checkpoints: CheckpointInfo[];
      pendingApprovals: ApprovalRequest[];
      turnUsage?: import('./types').TurnUsageRecord[];
      /** Failed turns (missing on older daemons). */
      turnFailures?: import('./types').TurnFailure[];
      codexExecTurns?: import('./types').CodexExecTurn[];
      /** Set while the chat is continued in a terminal. */
      terminalHandoff?: import('./types').TerminalHandoff | null;
    }>(`/api/sessions/${id}/messages`),

  /** Activity board: running / waiting chats across every workspace. */
  getActivity: () => request<{ entries: import('./types').ActivityEntry[] }>('/api/activity'),

  godotCheckInfo: (sessionId: string) =>
    request<{ available: boolean; running: boolean }>(`/api/sessions/${sessionId}/godot-check`),
  runGodotCheck: (sessionId: string, input: { scene?: string; criteria?: string; modelId?: string }) =>
    request<{ turnId: string }>(`/api/sessions/${sessionId}/godot-check`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  cancelGodotCheck: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${sessionId}/godot-check`, { method: 'DELETE' }),

  approvePlan: (
    sessionId: string,
    options?: string | { backend?: import('./types').SessionBackend; modelId?: string | null; effort?: import('./types').ThinkingMode }
  ) =>
    request<{ turnId: string; session?: Session }>(`/api/sessions/${sessionId}/plan/approve`, {
      method: 'POST',
      body: JSON.stringify(typeof options === 'string' || options === undefined ? { modelId: options } : options),
    }),
  sendTurn: (
    sessionId: string,
    prompt: string,
    modelId?: string,
    attachments?: import('./types').MessageAttachment[]
  ) =>
    request<{ turnId: string; userMessage: StoredMessage }>(`/api/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        prompt,
        modelId,
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
      }),
    }),

  deleteMessage: (sessionId: string, messageId: string) =>
    request<{ deleted: number }>(`/api/sessions/${sessionId}/messages/${messageId}`, {
      method: 'DELETE',
    }),

  rerunFromMessage: (sessionId: string, messageId: string, prompt?: string) =>
    request<{ turnId: string; userMessage: StoredMessage }>(
      `/api/sessions/${sessionId}/messages/${messageId}/rerun`,
      { method: 'POST', body: JSON.stringify(prompt !== undefined ? { prompt } : {}) }
    ),

  abortTurn: (sessionId: string) =>
    request<{ aborted: boolean }>(`/api/sessions/${sessionId}/abort`, { method: 'POST' }),

  resolveApproval: (sessionId: string, approvalId: string, decision: ApprovalDecision) =>
    request<{ resolved: boolean }>(`/api/sessions/${sessionId}/approvals/${approvalId}`, {
      method: 'POST',
      body: JSON.stringify(decision),
    }),

  restoreCheckpoint: (sessionId: string, checkpointId: string) =>
    request<{ restored: boolean; restoredFiles: number; removedFiles: number }>(
      `/api/sessions/${sessionId}/checkpoints/${checkpointId}/restore`,
      { method: 'POST' }
    ),

  getChangeReview: (sessionId: string, checkpointId: string) =>
    request<ChangeReviewResult>(`/api/sessions/${sessionId}/checkpoints/${checkpointId}/review`),

  rejectReviewChange: (sessionId: string, checkpointId: string, target: { path: string; hunkId?: string }) =>
    request<ChangeReviewResult>(`/api/sessions/${sessionId}/checkpoints/${checkpointId}/review/reject`, {
      method: 'POST',
      body: JSON.stringify(target),
    }),

  // Slash commands
  askSideQuestion: (sessionId: string, question: string, signal?: AbortSignal) =>
    request<{ answer: string; via: 'fork' | 'transcript' }>(`/api/sessions/${sessionId}/btw`, {
      method: 'POST',
      body: JSON.stringify({ question }),
      signal,
    }),

  compactChat: (sessionId: string) =>
    request<{ droppedCount: number; summary: string | null }>(`/api/sessions/${sessionId}/compact`, {
      method: 'POST',
    }),

  getCliMcpServers: (sessionId: string) =>
    request<{ output: string }>(`/api/sessions/${sessionId}/cli-mcp`),

  openCliTerminal: (sessionId: string) =>
    request<{ opened: boolean; cwd: string }>(`/api/sessions/${sessionId}/cli-terminal`, { method: 'POST' }),

  /** "Continue in terminal": resumes the chat's saved CLI conversation in a real terminal. */
  continueInTerminal: (sessionId: string) =>
    request<{ opened: boolean; cwd: string; handoff: import('./types').TerminalHandoff }>(
      `/api/sessions/${sessionId}/cli-terminal`,
      { method: 'POST', body: JSON.stringify({ continue: true }) }
    ),

  returnFromTerminal: (sessionId: string) =>
    request<{ imported: number; note: string }>(`/api/sessions/${sessionId}/cli-terminal/return`, { method: 'POST' }),

  // Git
  getGitStatus: (workspaceId: string) =>
    request<{ status: GitStatusInfo; branches: GitBranchInfo[]; defaultBase: string }>(
      `/api/workspaces/${workspaceId}/git/status`
    ),
  getGitDiff: (workspaceId: string, opts?: { staged?: boolean; file?: string; base?: string }) => {
    const params = new URLSearchParams();
    if (opts?.staged) params.set('staged', 'true');
    if (opts?.file) params.set('file', opts.file);
    if (opts?.base) params.set('base', opts.base);
    const qs = params.toString();
    return request<{ diff: string }>(`/api/workspaces/${workspaceId}/git/diff${qs ? `?${qs}` : ''}`);
  },
  switchOrCreateBranch: (workspaceId: string, name: string, create: boolean) =>
    request<{ status: GitStatusInfo }>(`/api/workspaces/${workspaceId}/git/branch`, {
      method: 'POST',
      body: JSON.stringify({ name, create }),
    }),
  initGitRepo: (workspaceId: string, opts?: { remoteUrl?: string; defaultBranch?: string }) =>
    request<{ status: GitStatusInfo; branches: GitBranchInfo[]; defaultBase: string }>(
      `/api/workspaces/${workspaceId}/git/init`,
      { method: 'POST', body: JSON.stringify(opts ?? {}) }
    ),
  setGitRemote: (workspaceId: string, remoteUrl: string) =>
    request<{ status: GitStatusInfo; branches: GitBranchInfo[]; defaultBase: string }>(
      `/api/workspaces/${workspaceId}/git/remote`,
      { method: 'POST', body: JSON.stringify({ remoteUrl }) }
    ),
  fetchGitOrigin: (workspaceId: string) =>
    request<{ status: GitStatusInfo; branches: GitBranchInfo[]; defaultBase: string }>(
      `/api/workspaces/${workspaceId}/git/fetch`,
      { method: 'POST' }
    ),
  commitChanges: (workspaceId: string, message: string, files?: string[]) =>
    request<{ commitSha: string; summary: string }>(`/api/workspaces/${workspaceId}/git/commit`, {
      method: 'POST',
      body: JSON.stringify({ message, files }),
    }),
  /** `mainModelId`: used when the helper model can't do it; it is not an explicit choice. */
  draftCommitMessage: (workspaceId: string, mainModelId?: string) =>
    request<{ message: string }>(`/api/workspaces/${workspaceId}/git/commit-message`, {
      method: 'POST',
      body: JSON.stringify({ mainModelId }),
    }),

  // GitHub Repositories & Clone
  listGitHubRepos: () =>
    request<{ repos: import('./types').GitHubRepoInfo[]; defaultCloneRoot: string }>(
      '/api/github/repos'
    ),
  listGitHubRepoBranches: (owner: string, repo: string) =>
    request<{ branches: Array<{ name: string; protected: boolean }> }>(
      `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`
    ),
  cloneGitHubRepo: (input: {
    cloneUrl: string;
    repoName?: string;
    branch?: string;
    targetDir?: string;
  }) =>
    request<{ workspace: Workspace; session: Session; clonedPath: string }>(
      '/api/github/repos/clone',
      { method: 'POST', body: JSON.stringify(input) }
    ),

  // External CLI History (Claude Code CLI & Antigravity CLI)
  listCliHistory: (limit = 50) =>
    request<{ sessions: import('./types').ExternalCliSessionInfo[] }>(
      `/api/providers/history?limit=${limit}`
    ),
  importCliHistorySession: (input: {
    provider: import('./types').CliAuthProvider;
    externalId: string;
    title?: string;
    workspaceId?: string | null;
    cwd?: string | null;
    previewMessages?: import('./types').ExternalCliSessionMessagePreview[];
  }) =>
    request<{ session: Session; workspace: Workspace | null; alreadyImported: boolean }>(
      '/api/providers/history/import',
      { method: 'POST', body: JSON.stringify(input) }
    ),

  // GitHub Auth & PRs
  getGitHubStatus: () => request<GitHubAuthState>('/api/auth/github/status'),
  connectGitHubToken: (token: string) =>
    request<{ connected: boolean; user: GitHubUser }>('/api/auth/github/token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  importGitHubFromGh: () =>
    request<{ connected: boolean; user: GitHubUser }>('/api/auth/github/import-gh', {
      method: 'POST',
    }),
  setupGitHubCli: () =>
    request<import('./types').GitHubCliSetupResponse>('/api/auth/github/setup-cli', {
      method: 'POST',
    }),
  startGitHubDeviceFlow: (clientId?: string) =>
    request<GitHubDeviceCode>('/api/auth/github/device/start', {
      method: 'POST',
      body: JSON.stringify({ clientId }),
    }),
  pollGitHubDeviceFlow: (deviceCode: string, clientId?: string) =>
    request<
      | { status: 'authorized'; user: GitHubUser }
      | { status: 'pending'; interval?: number }
      | { status: 'expired' | 'denied'; error: string }
    >('/api/auth/github/device/poll', {
      method: 'POST',
      body: JSON.stringify({ deviceCode, clientId }),
    }),
  logoutGitHub: () => request<{ loggedOut: boolean }>('/api/auth/github/logout', { method: 'POST' }),

  listPullRequests: (workspaceId: string, state: 'open' | 'closed' | 'all' = 'open') =>
    request<{ owner: string; repo: string; prs: PullRequestInfo[] }>(
      `/api/workspaces/${workspaceId}/github/prs?state=${state}`
    ),
  draftPullRequest: (workspaceId: string, opts?: { base?: string; mainModelId?: string; sessionId?: string }) =>
    request<{ title: string; body: string; head: string; base: string }>(
      `/api/workspaces/${workspaceId}/github/prs/draft`,
      { method: 'POST', body: JSON.stringify(opts ?? {}) }
    ),
  createPullRequest: (
    workspaceId: string,
    input: { title: string; body: string; head?: string; base?: string; draft?: boolean; push?: boolean }
  ) =>
    request<{ pr: PullRequestInfo }>(`/api/workspaces/${workspaceId}/github/prs`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  // Code review
  startReview: (workspaceId: string, input: import('./types').StartReviewInput) =>
    request<{ session: Session }>(`/api/workspaces/${workspaceId}/reviews`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getReview: (sessionId: string) => request<import('./types').ReviewResult>(`/api/sessions/${sessionId}/review`),
  postReview: (sessionId: string) =>
    request<{ number: number; url: string | null; comments: number }>(`/api/sessions/${sessionId}/review/post`, {
      method: 'POST',
    }),
  fixReview: (sessionId: string) =>
    request<{ sessionId: string }>(`/api/sessions/${sessionId}/review/fix`, { method: 'POST' }),
  getReviewLoop: (sessionId: string) =>
    request<{ loop: import('./types').ReviewLoop | null }>(`/api/sessions/${sessionId}/review-loop`),
  stopReviewLoop: (loopId: string) =>
    request<{ loop: import('./types').ReviewLoop }>(`/api/review-loops/${loopId}/stop`, { method: 'POST' }),
  getAutoReview: (workspaceId: string) =>
    request<{ settings: import('./types').AutoReviewSettings }>(`/api/workspaces/${workspaceId}/auto-review`),
  setAutoReview: (workspaceId: string, settings: Partial<import('./types').AutoReviewSettings>) =>
    request<{ settings: import('./types').AutoReviewSettings }>(`/api/workspaces/${workspaceId}/auto-review`, {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  getPullRequestComments: (workspaceId: string, prNumber: number) =>
    request<{ comments: PullRequestComment[] }>(
      `/api/workspaces/${workspaceId}/github/prs/${prNumber}/comments`
    ),

  // Managed Dev Servers / Processes
  listProcesses: (workspaceId: string, sessionId?: string | null) => {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return request<{ processes: ManagedProcessInfo[] }>(
      `/api/workspaces/${workspaceId}/processes${qs}`
    );
  },
  startProcess: (workspaceId: string, command: string, name?: string, sessionId?: string | null) =>
    request<{ process: ManagedProcessInfo }>(`/api/workspaces/${workspaceId}/processes`, {
      method: 'POST',
      body: JSON.stringify({ command, name, sessionId: sessionId ?? undefined }),
    }),
  stopProcess: (workspaceId: string, procId: string) =>
    request<{ stopped: boolean }>(`/api/workspaces/${workspaceId}/processes/${procId}`, {
      method: 'DELETE',
    }),
  mentionSuggestions: (workspaceId: string, query: string, sessionId?: string | null) => {
    const qs = new URLSearchParams({ q: query });
    if (sessionId) qs.set('sessionId', sessionId);
    return request<{ entries: MentionEntry[] }>(`/api/workspaces/${workspaceId}/mentions?${qs.toString()}`);
  },
  listSavedPrompts: (workspaceId: string) =>
    request<{ prompts: SavedPrompt[] }>(`/api/workspaces/${workspaceId}/prompts`),
  listAgentCommands: (workspaceId: string, backend: SessionBackend) =>
    request<{ commands: AgentCommand[] }>(`/api/workspaces/${workspaceId}/agent-commands?backend=${backend}`),
  saveSavedPrompt: (workspaceId: string, name: string, body: string, description?: string) =>
    request<{ prompt: SavedPrompt }>(`/api/workspaces/${workspaceId}/prompts/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ body, description }),
    }),
  deleteSavedPrompt: (workspaceId: string, name: string) =>
    request<{ ok: true }>(`/api/workspaces/${workspaceId}/prompts/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  getPermissionRules: (workspaceId: string) =>
    request<{ rules: PermissionRule[] }>(`/api/workspaces/${workspaceId}/permission-rules`),
  setPermissionRules: (workspaceId: string, rules: PermissionRule[]) =>
    request<{ rules: PermissionRule[] }>(`/api/workspaces/${workspaceId}/permission-rules`, {
      method: 'PUT',
      body: JSON.stringify({ rules }),
    }),
  // Workspace Trust & OS sandbox
  getWorkspaceSecurity: (workspaceId: string) =>
    request<{ security: import('./types').WorkspaceSecuritySettings; workspace: Workspace }>(
      `/api/workspaces/${workspaceId}/security`
    ),
  updateWorkspaceSecurity: (workspaceId: string, patch: Partial<import('./types').WorkspaceSecuritySettings>) =>
    request<{ security: import('./types').WorkspaceSecuritySettings; workspace: Workspace }>(
      `/api/workspaces/${workspaceId}/security`,
      { method: 'PUT', body: JSON.stringify(patch) }
    ),
  sandboxAvailability: () => request<import('./types').SandboxAvailability>('/api/sandbox/availability'),
  // Code diagnostics for local models
  languageServers: (workspaceId?: string) =>
    request<{ servers: LanguageServerStatus[] }>(
      `/api/language-servers${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`
    ),
  codeSearchStatus: (workspaceId: string) =>
    request<import('./types').CodeSearchStatus>(`/api/workspaces/${workspaceId}/code-search`),
  setCodeSearch: (workspaceId: string, enabled: boolean) =>
    request<import('./types').CodeSearchStatus>(`/api/workspaces/${workspaceId}/code-search`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  rebuildCodeIndex: (workspaceId: string) =>
    request<import('./types').CodeSearchStatus>(`/api/workspaces/${workspaceId}/code-search/rebuild`, { method: 'POST' }),
  downloadEmbeddingModel: () =>
    request<{ job: import('./types').NativeJob }>('/api/code-search/model', { method: 'POST' }),
  getSkills: (workspaceId: string, sessionId?: string) =>
    request<{ skills: import('./types').SkillSummary[] }>(
      `/api/workspaces/${workspaceId}/skills${sessionId ? `?sessionId=${sessionId}` : ''}`
    ),
  getHooks: (workspaceId: string, sessionId?: string) =>
    request<import('./types').HooksStatus>(
      `/api/workspaces/${workspaceId}/hooks${sessionId ? `?sessionId=${sessionId}` : ''}`
    ),
  /** `hash` of the file the user reviewed; null revokes the trust. */
  setHooksTrust: (workspaceId: string, hash: string | null, sessionId?: string) =>
    request<import('./types').HooksStatus>(
      `/api/workspaces/${workspaceId}/hooks/trust${sessionId ? `?sessionId=${sessionId}` : ''}`,
      { method: 'PUT', body: JSON.stringify({ hash }) }
    ),
  getWorktreeSetup: (workspaceId: string) =>
    request<import('./types').WorktreeSetupTrustStatus>(`/api/workspaces/${encodeURIComponent(workspaceId)}/worktree-setup`),
  /** `hash` of `.localcode/worktree.json` the user reviewed; null revokes trust. */
  setWorktreeSetupTrust: (workspaceId: string, hash: string | null) =>
    request<import('./types').WorktreeSetupTrustStatus>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/worktree-setup/trust`,
      { method: 'PUT', body: JSON.stringify({ hash }) }
    ),
  getProjectMemory: (workspaceId: string, sessionId?: string) =>
    request<import('./types').ProjectMemoryStatus>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/memory${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`
    ),
  saveProjectMemory: (workspaceId: string, content: string, sessionId?: string) =>
    request<import('./types').ProjectMemoryStatus>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/memory${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
      { method: 'PUT', body: JSON.stringify({ content }) }
    ),
  clearProjectMemory: (workspaceId: string, sessionId?: string) =>
    request<{ ok: boolean; deleted: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/memory${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
      { method: 'DELETE' }
    ),
  getStarterSkills: (workspaceId: string, sessionId?: string) =>
    request<{ skills: import('./types').StarterSkillStatus[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/starter-skills${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`
    ),
  installStarterSkill: (workspaceId: string, skillId: string, opts?: { overwrite?: boolean; sessionId?: string }) =>
    request<import('./types').InstallStarterSkillResponse>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/starter-skills/install${opts?.sessionId ? `?sessionId=${encodeURIComponent(opts.sessionId)}` : ''}`,
      { method: 'POST', body: JSON.stringify({ skillId, overwrite: opts?.overwrite }) }
    ),
  // Phone remote push notifications (opt-in ntfy + local VAPID Web Push)
  getPushConfig: () => request<import('./types').PushConfigResponse>('/api/remote/push/config'),
  updatePushConfig: (patch: Partial<import('./types').PushNotificationsConfig>) =>
    request<import('./types').PushConfigResponse>('/api/remote/push/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  sendPushTest: (channel?: 'ntfy' | 'web_push' | 'all') =>
    request<import('./types').PushTestResponse>('/api/remote/push/test', {
      method: 'POST',
      body: JSON.stringify(channel ? { channel } : {}),
    }),
  getPushVapidPublicKey: () =>
    request<import('./types').VapidPublicKeyResponse>('/api/remote/push/vapid-public-key'),
  subscribeWebPush: (subscription: import('./types').WebPushSubscriptionInput) =>
    request<import('./types').WebPushSubscribeResponse>('/api/remote/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(subscription),
    }),
  unsubscribeWebPush: (target: { id?: string; endpoint?: string }) =>
    request<import('./types').WebPushUnsubscribeResponse>('/api/remote/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify(target),
    }),
  getCheckCommand: (workspaceId: string) =>
    request<{ command: string | null }>(`/api/workspaces/${workspaceId}/check-command`),
  setCheckCommand: (workspaceId: string, command: string) =>
    request<{ command: string | null }>(`/api/workspaces/${workspaceId}/check-command`, {
      method: 'PUT',
      body: JSON.stringify({ command }),
    }),
  // Planned work and when it should finish (no model calls)
  getForecast: () => request<import('./types').Forecast>('/api/forecast'),
  exportAuditBundle: (scope: { sessionId?: string; chainId?: string }) => {
    const query = new URLSearchParams({ format: 'json' });
    if (scope.sessionId) query.set('sessionId', scope.sessionId);
    if (scope.chainId) query.set('chainId', scope.chainId);
    return request<import('./types').AuditBundle>(`/api/audit/export?${query}`);
  },
  // Turn queue (send when no other chat is running in the folder)
  repoActivityForSession: (sessionId: string) =>
    request<import('./types').RepoActivity>(`/api/sessions/${sessionId}/repo-activity`),
  repoActivityForWorkspace: (workspaceId: string) =>
    request<import('./types').RepoActivity>(`/api/workspaces/${workspaceId}/repo-activity`),
  getTurnQueue: () => request<{ queue: import('./types').QueuedTurn[] }>('/api/turn-queue'),
  queueTurn: (
    sessionId: string,
    prompt: string,
    modelId?: string,
    attachments?: import('./types').MessageAttachment[],
    waitForRepo?: boolean
  ) =>
    request<{ queued: import('./types').QueuedTurn }>(`/api/sessions/${sessionId}/turn-queue`, {
      method: 'POST',
      body: JSON.stringify({
        prompt,
        modelId,
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
        waitForRepo,
      }),
    }),
  cancelQueuedTurn: (id: string) =>
    request<{ removed: import('./types').QueuedTurn | null }>(`/api/turn-queue/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Job chains (job prompts run one after another, each in a new chat)
  listSchedules: () => request<{ schedules: import('./types').Schedule[] }>('/api/schedules'),
  saveSchedule: (
    id: string | null,
    body: Partial<Pick<import('./types').Schedule, 'workspaceId' | 'name' | 'enabled' | 'rule' | 'target' | 'settings' | 'catchUp'>>
  ) =>
    request<{ schedule: import('./types').Schedule }>(id ? `/api/schedules/${encodeURIComponent(id)}` : '/api/schedules', {
      method: id ? 'PATCH' : 'POST',
      body: JSON.stringify(body),
    }),
  deleteSchedule: (id: string) => request<unknown>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runSchedule: (id: string) => request<unknown>(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  listJobChains: () => request<{ chains: import('./types').JobChain[] }>('/api/job-chains'),
  createJobChain: (body: {
    sourceSessionId?: string;
    workspaceId?: string;
    title?: string;
    autoResume?: boolean;
    allowAgentFallback?: boolean;
    fallbackAgents?: import('./types').ChainFallbackAgent[];
    allowParallel?: boolean;
    maxParallel?: number;
    verifyCommand?: string;
    maxVerifyRetries?: number;
    /** Opt-out of the sensitive-path circuit breaker. */
    allowSensitiveEdits?: boolean;
    deliveryMode?: 'branch' | 'pr';
    /** Pull Request target; omitted means the repo's default branch. */
    prBaseBranch?: string;
    prDraft?: boolean;
    waitForCiChecks?: boolean;
    /** Chain ids to wait for; the chain stays `queued` until then. */
    startAfter?: string[];
    planLink?: import('./types').ChainPlanLink;
    jobs: Array<
      Partial<import('./types').ChainJobSettings> & {
        id?: string;
        title: string;
        prompt: string;
        dependsOn?: string[];
      }
    >;
  }) =>
    request<{ chain: import('./types').JobChain }>('/api/job-chains', { method: 'POST', body: JSON.stringify(body) }),
  previewJobChain: (
    body: {
      sourceSessionId?: string;
      workspaceId?: string;
      title?: string;
      autoResume?: boolean;
      allowAgentFallback?: boolean;
      fallbackAgents?: import('./types').ChainFallbackAgent[];
      allowParallel?: boolean;
      maxParallel?: number;
      startAfter?: string[];
      jobs: Array<
        Partial<import('./types').ChainJobSettings> & {
          id?: string;
          title: string;
          prompt?: string;
          dependsOn?: string[];
        }
      >;
    },
    signal?: AbortSignal
  ) =>
    request<{ chainId: string; forecast: import('./types').Forecast }>('/api/job-chains/preview', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    }),
  updateJobChain: (
    id: string,
    patch: {
      title?: string;
      autoResume?: boolean;
      allowAgentFallback?: boolean;
      fallbackAgents?: import('./types').ChainFallbackAgent[];
      allowParallel?: boolean;
      maxParallel?: number;
      verifyCommand?: string | null;
      maxVerifyRetries?: number;
      allowSensitiveEdits?: boolean;
      startAfter?: string[];
    }
  ) =>
    request<{ chain: import('./types').JobChain }>(`/api/job-chains/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  startChainJobEdit: (id: string) =>
    request<{ chain: import('./types').JobChain }>(`/api/job-chains/${encodeURIComponent(id)}/job-edit`, { method: 'POST' }),
  finishChainJobEdit: (id: string, jobs: ({ id: string } & Partial<import('./types').ChainJobSettings>)[]) =>
    request<{ chain: import('./types').JobChain }>(`/api/job-chains/${encodeURIComponent(id)}/job-edit`, {
      method: 'PUT',
      body: JSON.stringify({ jobs }),
    }),
  pauseJobChain: (id: string) =>
    request<{ chain: import('./types').JobChain }>(`/api/job-chains/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeJobChain: (id: string, options: { fromJobId?: string; fresh?: boolean } = {}) =>
    request<{ chain: import('./types').JobChain }>(`/api/job-chains/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  cancelJobChain: (id: string) =>
    request<{ chain: import('./types').JobChain }>(`/api/job-chains/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  deleteJobChain: (id: string, options: { deleteChats?: boolean } = {}) =>
    request<{ deleted: boolean; deletedSessionIds: string[] }>(
      `/api/job-chains/${encodeURIComponent(id)}${options.deleteChats ? '?deleteChats=1' : ''}`,
      {
        method: 'DELETE',
        body: JSON.stringify({ deleteChats: Boolean(options.deleteChats) }),
      }
    ),
  getDrafts: () => request<{ drafts: Record<string, { text: string; updatedAt: number }> }>('/api/drafts'),
  setDraft: (key: string, text: string, clientId: string) =>
    request<{ key: string; updatedAt: number }>(`/api/drafts/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ text, clientId }),
    }),
  getProcessLogs: (workspaceId: string, procId: string, tail = 120) =>
    request<{ process: ManagedProcessInfo; logs: string[] }>(
      `/api/workspaces/${workspaceId}/processes/${procId}/logs?tail=${tail}`
    ),
};

export function connectDaemonEvents(
  onEvent: (event: AgentEvent) => void,
  onStatusChange?: (connected: boolean) => void
): { subscribeSession: (sessionId: string | null) => void; close: () => void } {
  let ws: WebSocket | null = null;
  let closed = false;
  let currentSessionId: string | null = null;
  let reconnectTimer: number | null = null;

  const connect = () => {
    if (closed) return;
    void ensureLocalAuthCookie().then(() => {
      if (closed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        onStatusChange?.(true);
        ws?.send(JSON.stringify({ type: 'subscribe', sessionId: currentSessionId }));
      };

      ws.onmessage = (e) => {
        try {
          const parsed = JSON.parse(String(e.data)) as AgentEvent;
          onEvent(parsed);
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        onStatusChange?.(false);
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };
    });
  };

  connect();

  return {
    subscribeSession(sessionId: string | null) {
      currentSessionId = sessionId;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      }
    },
    close() {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    },
  };
}
