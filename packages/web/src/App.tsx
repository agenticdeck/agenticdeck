import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Activity as ActivityIcon,
  Menu,
  AlertTriangle,
  Brain,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Folder,
  FolderPlus,
  GitBranch,
  GitFork,
  Github,
  History,
  LayoutDashboard,
  ListOrdered,
  Loader2,
  LogIn,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Settings2,
  Square,
  Terminal,
  Trash2,
  Undo2,
  Upload,
  UploadCloud,
  X,
  ChevronsDown,
  ChevronsUp,
  ListPlus,
} from 'lucide-react';
import { api, ChatSyncRequestError, connectDaemonEvents } from './api';
import {
  describeChatUndo,
  isEditableTarget,
  popChatUndo,
  pushChatUndo,
  type ChatUndoEntry,
} from './utils/chat-undo';
import {
  chatSyncAllToast,
  chatSyncResultToast,
  chatSyncStatusDot,
  describeChatSyncError,
  syncButtonHandlers,
  type ChatSyncToast,
} from './utils/chat-sync';
import { ChatMessage, CodeBlockActionsContext } from './components/ChatMessage';
import { ChatLinkContext } from './components/ChatLink';
import { LocalImageLightbox, type LocalImagePreview } from './components/LocalImageLightbox';
import { ActivityModal } from './components/ActivityModal';
import { SavePlanButton, usePlanChat } from './components/PlanChatActions';
import { SidebarMoreMenu } from './components/SidebarMoreMenu';
import type { ActivityTab } from './utils/sidebar-menu';
import { SidebarNavControls } from './components/SidebarNavControls';
import { useCliUpdates } from './components/CliUpdates';
import { useAppUpdate } from './components/AppUpdate';
import { CLI_UPDATES_CHANGED, cliUpdateNotices } from './utils/cli-updates';
import {
  EMPTY_CHAT_NAV,
  alertFromChainTransition,
  canGoBack,
  canGoForward,
  clearChatAlert,
  makeChatAlert,
  mergeLiveAlerts,
  peekBackChatNav,
  peekForwardChatNav,
  pruneChatAlerts,
  pruneChatNav,
  pushChatNav,
  stepChatNav,
  upsertChatAlert,
  type ChatAlert,
  type ChatNavHistory,
} from './utils/chat-nav';
import { sidebarSessionStatus, sumTurnUsage, upsertTurnUsage } from './utils/turn-usage';
import { needsSettingsPatch, newChatSettingsFrom } from './utils/new-chat-from';
import { buildBrowserTestPrompt, PLAYWRIGHT_SERVER_NAME } from './utils/browser-test';
import {
  parseEffortArg,
  parseSlashCommand,
  savedPromptText,
  slashSuggestions,
  type SlashCommandDef,
} from './utils/slash-commands';
import { CliHistoryModal } from './components/CliHistoryModal';
import { ChangeReviewModal } from './components/ChangeReviewModal';
import { AgentMenu } from './components/AgentMenu';
import { ApprovalModePicker } from './components/ApprovalModePicker';
import { CliModelPicker } from './components/CliModelPicker';
import { antigravityLocked, runAgentRefresh, type AgentRefreshTask } from './utils/agent-menu';
import { inGamingMode, lockedLoginText } from './utils/keychain-lock';
import { ChatSettingsModal } from './components/ChatSettingsModal';
import { SCHEDULES_CHANGED, scheduleRunText } from './utils/schedules';
import { ChatContextMeter } from './components/ChatContextMeter';
import { UsageMeter } from './components/UsageMeter';
import { GitPrDrawer } from './components/GitPrDrawer';
import { LiveActivityBar } from './components/LiveActivityBar';
import { activityStartedAt, liveViewFromState, type ModelLoadingView } from './utils/live-state';
import { HooksTrustBanner } from './components/SkillsHooksPanel';
import { PlanPanel } from './components/PlanPanel';
import { PlanFirstBar, PlanFirstToggle, type PlanApproveOverride } from './components/PlanFirstControls';
import { canApprovePlan } from './utils/plan-first';
import { MicButton } from './components/MicButton';
import { insertDictation } from './utils/wav';
import { copyTextToClipboard, isPointerMove } from './utils/clipboard';
import { copyAuditSummary, downloadAuditBundle } from './utils/audit-export';
import { McpModal } from './components/McpModal';
import { codexExecTurnText, codexTransportOf } from './utils/codex-transport';
import { ReviewFindingsPanel, ReviewLoopPanel, ReviewStartModal, type ReviewRequest } from './components/CodeReviewUi';
import { BtwStack, MentionMenu, SlashMenu, type BtwCardState } from './components/SlashCommandUi';
import { activeMentionQuery, applyMention, type MentionEntry } from './utils/mentions';
import { PreviewDrawer } from './components/PreviewDrawer';
import { OverflowToolbar } from './components/OverflowToolbar';
import { TopbarMoreMenu } from './components/TopbarMoreMenu';
import { GodotCheckDialog } from './components/GodotCheckDialog';
import { moreMenuButtonLabel, rulesetNeedsSync } from './utils/topbar-more';
import { ProviderAuthModal } from './components/ProviderAuthModal';
import { OnboardingCard } from './components/OnboardingCard';
import {
  ONBOARDING_DISMISSED_KEY,
  shouldShowOnboarding,
  summarizeOnboardingReady,
} from './utils/onboarding';
import { HandoverModal, withHandoffPrompt } from './components/Handover';
import { TurnFailureCard } from './components/TurnFailureCard';
import { TerminalHandoffBar } from './components/TerminalHandoffBar';
import { failuresByMessage } from './utils/turn-failure';
import { SettingsModal, type SettingsSection } from './components/SettingsModal';
import {
  AddWorkspaceModal,
  GitHubAuthModal,
  NewWorktreeChatModal,
} from './components/Modals';
import type {
  AgentEvent,
  AntigravityCliStatus,
  CodexCliStatus,
  ApprovalMode,
  ApprovalRequest,
  AppSettings,
  CheckpointInfo,
  ClaudeCliStatus,
  CliAuthProvider,
  OnboardingStatus,
  ContextUsage,
  GitStatusInfo,
  GitHubAuthState,
  McpServerStatus,
  MessageAttachment,
  ModelInfo,
  PlanItem,
  Session,
  SessionBackend,
  ThinkingMode,
  StoredMessage,
  SubagentRun,
  ToolCall,
  Workspace,
  AgentCommand,
  SavedPrompt,
  QueuedTurn,
  FolderTurn,
  RepoActivity,
  JobChain,
  TurnLiveState,
  ChatSyncStatusInfo,
} from './types';
import { filesToAttachments, formatFileSize } from './utils/attachments';
import { useResizableSidebar } from './utils/sidebar-width';
import {
  DRAFTS_STORAGE_KEY,
  DRAFTS_SYNCED_STORAGE_KEY,
  mergeServerDrafts,
  draftKey,
  parseStoredDrafts,
  removeDraftEntry,
  serializeDrafts,
  setDraftEntry,
} from './utils/composer-drafts';
import { STARTER_PROMPTS } from './starter-prompts';
import { StartScreen } from './components/StartScreen';
import { agentState, planAndRunPrompt } from './utils/start-screen';
import {
  addNotices,
  conflictNotice,
  dismissNotice,
  heldBackNotices,
  otherWorkInRepo,
  queuedBySession,
  type TurnNotice,
} from './utils/turn-queue';
import { chainsToStartAfter, releasedChainsWarning } from './utils/job-chains';
import { FolderBusyCard, QueuedMessages, TurnNotices } from './components/TurnQueueUi';
import { confirmDialog } from './utils/app-dialog';
import { RulesetSyncAllModal } from './components/RulesetSyncAllModal';
import { RulesetSetupModal } from './components/RulesetSetupModal';
import { rulesetStatusFromHealth, summarizeManagedPlanStatus } from './utils/ruleset-setup';
import type { RulesetPlanResponse } from './types';
import { ChainNoteCard, ChainPill, DeleteJobChainDialog, JobChainPanel, RunAsChainDialog } from './components/JobChainUi';
import { PlanBadge } from './components/PlanBadge';
import { notifyPlanChanged, onOpenPlanRequest } from './utils/plan-nav';
import { UntrustedWorkspaceBanner } from './components/UntrustedWorkspaceBanner';
import {
  COLLAPSED_CHAINS_STORAGE_KEY,
  chainJobOfSession,
  groupSidebarSessions,
  noteChainId,
  parseCollapsedChains,
  primaryAttachedChain,
  reorderSidebarSessionIds,
  sidebarItemKey,
  sortSessionsForSidebar,
  toggleCollapsedChain,
  heldBackJob,
  waitingChainJobForSession,
  type SidebarItem,
} from './utils/job-chains';
import { parseJobBlocks, type ParsedJob } from './utils/job-blocks';
import {
  BUILTIN_RULESET_ID,
  buildLegacyRulesCleanupPrompt,
  buildRulesetSyncPrompt,
  isManagedRuleset,
  listRulesets,
  rulesetForWorkspace,
  rulesetHash,
  rulesetMarker,
  rulesetSyncStatus,
  withWorkspaceRuleset,
  type RulesetSyncStatus,
} from './utils/rulesets';

const EMPTY_ATTACHMENTS: MessageAttachment[] = [];

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export const App: React.FC = () => {
  const [daemonOnline, setDaemonOnline] = useState(false);
  const [settings, setSettings] = useState<AppSettings>({
    lmStudioUrl: 'http://localhost:1234',
    apiKey: '',
    defaultModelId: '',
    defaultContextLength: 32768,
    githubClientId: '',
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
    nativeMoeOffload: 'auto',
    nativeUseMmproj: true,
    nativeExtraArgs: '',
    repoMapTokens: 1500,
    voiceEngineVariant: '',
    voiceModel: '',
    voiceLanguage: 'auto',
    voiceTranslate: false,
    voiceDevice: 'auto',
    chatSyncMachineName: '',
    cliUpdateChecks: true,
    appUpdateChecks: true,
  });
  const cliUpdates = useCliUpdates();
  const appUpdate = useAppUpdate();
  const isNative = settings.localProvider === 'native';
  const isOpenAICompatible = settings.localProvider === 'openai';
  /** Name of the local-model runner shown in the UI */
  const localLabel = isNative ? 'Built-in engine' : isOpenAICompatible ? 'OpenAI-compatible' : 'LM Studio';
  const [nativeLoading, setNativeLoading] = useState<string | null>(null);
  /** Phone layout: sidebar is a slide-in menu */
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  /** Desktop layout: the user drags the sidebar edge to resize it (kept per device) */
  const sidebarResize = useResizableSidebar();
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [lmConnected, setLmConnected] = useState(false);
  const [lmError, setLmError] = useState<string | undefined>();
  const [claudeStatus, setClaudeStatus] = useState<ClaudeCliStatus>({
    available: false,
    binaryPath: null,
    version: null,
  });
  const [antigravityStatus, setAntigravityStatus] = useState<AntigravityCliStatus>({
    available: false,
    binaryPath: null,
    version: null,
  });
  const [codexStatus, setCodexStatus] = useState<CodexCliStatus>({
    available: false,
    binaryPath: null,
    version: null,
  });
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // Phone layout: picking a chat closes the slide-in sidebar
  useEffect(() => {
    setMobileSidebarOpen(false);
    setHandoverTarget(null);
  }, [activeSessionId]);
  // Agent switching: confirm dialog
  const [handoverTarget, setHandoverTarget] = useState<SessionBackend | null>(null);
  // Failed turns of the open chat, shown under their prompts
  const [turnFailures, setTurnFailures] = useState<import('./types').TurnFailure[]>([]);
  const [terminalHandoff, setTerminalHandoff] = useState<import('./types').TerminalHandoff | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const failedTurnsRef = useRef(new Set<string>());

  const [messages, setMessages] = useState<StoredMessage[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  /** Tokens / cost per turn of the open chat. */
  const [codexExecTurns, setCodexExecTurns] = useState<import('./types').CodexExecTurn[]>([]);
  const [turnUsage, setTurnUsage] = useState<import('./types').TurnUsageRecord[]>([]);
  /** Open tab of the Activity / Dashboard window; null when it is closed. */
  const [activityTab, setActivityTab] = useState<ActivityTab | null>(null);
  /** Bumped on every chat start/stop/approval wait, so the activity board refetches. */
  const [activityTick, setActivityTick] = useState(0);
  const [plan, setPlan] = useState<PlanItem[]>([]);
  const [planCollapsed, setPlanCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('local_code.planCollapsed') === '1';
    } catch {
      return false;
    }
  });
  const [running, setRunning] = useState(false);
  /** Codex can ask several things at once: they are shown one after the other. */
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const pendingApproval = pendingApprovals[0] ?? null;
  const [rejectFeedback, setRejectFeedback] = useState('');

  // Live streaming buffers for the in-progress LLM / Claude step
  const [streamingText, setStreamingText] = useState('');
  const [streamingThinking, setStreamingThinking] = useState('');
  const [activeTools, setActiveTools] = useState<Array<{ toolCall: ToolCall; startedAt: number; subagent?: SubagentRun }>>([]);
  const [turnStartedAt, setTurnStartedAt] = useState<number>(() => Date.now());
  const [lastOutputAt, setLastOutputAt] = useState(() => Date.now());
  const [liveOutputTokens, setLiveOutputTokens] = useState(0);
  const [livePhase, setLivePhase] = useState<'thinking' | 'responding' | 'tool'>('thinking');
  /** Built-in engine is loading a model before the turn starts (shown in the activity bar) */
  const [modelLoadingInfo, setModelLoadingInfo] = useState<ModelLoadingView | null>(null);
  /** Chat whose live state already came from the WebSocket snapshot (ordered with its events, so it wins). */
  const liveRestoredForRef = useRef<string | null>(null);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [usageTick, setUsageTick] = useState(0);

  // Composer drafts are kept per chat (text is also saved to localStorage)
  const currentDraftKey = draftKey(activeSessionId, activeWorkspaceId);
  const currentDraftKeyRef = useRef(currentDraftKey);
  currentDraftKeyRef.current = currentDraftKey;
  const [draftsByKey, setDraftsByKey] = useState<Record<string, string>>(() => {
    try {
      return parseStoredDrafts(window.localStorage.getItem(DRAFTS_STORAGE_KEY));
    } catch {
      return {};
    }
  });
  const draftsRef = useRef(draftsByKey);
  draftsRef.current = draftsByKey;
  // Drafts are also kept by the daemon, so the PC and the phone remote see the same text.
  // Keys edited here and not sent yet; this window's id lets it skip its own echoes.
  const dirtyDraftKeysRef = useRef<Set<string>>(new Set());
  const draftClientIdRef = useRef(Math.random().toString(36).slice(2) + Date.now().toString(36));
  const flushDraftsToServer = useCallback(() => {
    const keys = [...dirtyDraftKeysRef.current];
    dirtyDraftKeysRef.current.clear();
    for (const key of keys) {
      void api.setDraft(key, draftsRef.current[key] ?? '', draftClientIdRef.current).catch(() => {
        // Daemon unreachable: keep it dirty so the next sync sends it
        dirtyDraftKeysRef.current.add(key);
      });
    }
  }, []);
  const syncDraftsFromServer = useCallback(async () => {
    try {
      const { drafts } = await api.getDrafts();
      let firstSync = false;
      try {
        firstSync = !window.localStorage.getItem(DRAFTS_SYNCED_STORAGE_KEY);
      } catch {
        // storage unavailable
      }
      if (firstSync) {
        // Upload drafts this browser kept before drafts were shared
        for (const key of Object.keys(draftsRef.current)) if (!(key in drafts)) dirtyDraftKeysRef.current.add(key);
      }
      const keep = new Set(dirtyDraftKeysRef.current);
      setDraftsByKey((prev) => mergeServerDrafts(prev, drafts, keep));
      try {
        window.localStorage.setItem(DRAFTS_SYNCED_STORAGE_KEY, '1');
      } catch {
        // storage unavailable
      }
      if (dirtyDraftKeysRef.current.size > 0) flushDraftsToServer();
    } catch {
      // Older daemon or offline: local drafts still work
    }
  }, [flushDraftsToServer]);
  useEffect(() => {
    const t = window.setTimeout(() => {
      try {
        window.localStorage.setItem(DRAFTS_STORAGE_KEY, serializeDrafts(draftsByKey));
      } catch {
        // storage full or unavailable: drafts still work in memory
      }
      if (dirtyDraftKeysRef.current.size > 0) flushDraftsToServer();
    }, 300);
    return () => window.clearTimeout(t);
  }, [draftsByKey, flushDraftsToServer]);
  const prompt = draftsByKey[currentDraftKey] ?? '';
  const setPromptFor = useCallback((key: string, value: string | ((prev: string) => string)) => {
    dirtyDraftKeysRef.current.add(key);
    setDraftsByKey((prev) => {
      const next = typeof value === 'function' ? value(prev[key] ?? '') : value;
      return setDraftEntry(prev, key, next, (v) => v.length === 0);
    });
  }, []);
  /** Sets the draft of the chat shown right now */
  const setPrompt = useCallback(
    (value: string | ((prev: string) => string)) => setPromptFor(currentDraftKeyRef.current, value),
    [setPromptFor]
  );
  const composerRef = useRef<HTMLTextAreaElement>(null);
  /** Chats whose message was sent but not accepted by the daemon yet (it updates the folder from GitHub first). */
  const [sendingIds, setSendingIds] = useState<readonly string[]>([]);

  // Grow the composer with its content (up to the CSS max-height, then scroll)
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [prompt]);
  const [attachmentsByKey, setAttachmentsByKey] = useState<Record<string, MessageAttachment[]>>({});
  const pendingAttachments = attachmentsByKey[currentDraftKey] ?? EMPTY_ATTACHMENTS;
  const setAttachmentsFor = useCallback(
    (key: string, value: MessageAttachment[] | ((prev: MessageAttachment[]) => MessageAttachment[])) => {
      setAttachmentsByKey((prev) => {
        const next = typeof value === 'function' ? value(prev[key] ?? EMPTY_ATTACHMENTS) : value;
        return setDraftEntry(prev, key, next, (v) => v.length === 0);
      });
    },
    []
  );
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [banner, setBanner] = useState<{ kind: 'error' | 'success' | 'warn'; text: string } | null>(null);
  const [localImagePreview, setLocalImagePreview] = useState<LocalImagePreview | null>(null);

  // Turn file tracking UI: queued messages, the "another chat is running here" card, per-chat warnings
  const [turnQueue, setTurnQueue] = useState<QueuedTurn[]>([]);
  const queuedByChat = useMemo(() => queuedBySession(turnQueue), [turnQueue]);
  const [turnNotices, setTurnNotices] = useState<Record<string, TurnNotice[]>>({});
  const [folderBusy, setFolderBusy] = useState<{
    turns: FolderTurn[];
    chains: RepoActivity['chains'];
    text: string;
    attachments: MessageAttachment[];
    sessionId: string | null;
    workspaceId: string;
    sourceKey: string;
  } | null>(null);
  /** Text moved into the next isolated worktree chat ("Open as worktree chat") */
  const worktreeCarryRef = useRef<{ text: string; attachments: MessageAttachment[]; sourceKey: string } | null>(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // Back/forward chat history and sidebar bell alerts (chats needing manual action or ended)
  const [navHistory, setNavHistory] = useState<ChatNavHistory>(EMPTY_CHAT_NAV);
  const navHistoryRef = useRef(navHistory);
  navHistoryRef.current = navHistory;
  const navStepTargetRef = useRef<string | null>(null);
  const [storedAlerts, setStoredAlerts] = useState<Record<string, ChatAlert>>({});
  const approvalSinceRef = useRef<Map<string, number>>(new Map());
  // Job chains: every chain (for the sidebar groups, the chain panel and summary note cards)
  const [jobChains, setJobChains] = useState<JobChain[]>([]);
  const jobChainsRef = useRef(jobChains);
  jobChainsRef.current = jobChains;
  const chainStatusRef = useRef<Map<string, string>>(new Map());
  const jobChainById = useMemo(() => new Map(jobChains.map((c) => [c.id, c])), [jobChains]);
  const [chainDialog, setChainDialog] = useState<{ jobs: ParsedJob[]; source: Session } | null>(null);
  const [chainPanelId, setChainPanelId] = useState<string | null>(null);
  const [deleteChainTarget, setDeleteChainTarget] = useState<{ chain: JobChain; childCount: number } | null>(null);
  const upsertJobChain = useCallback((chain: JobChain) => {
    setJobChains((prev) => {
      const i = prev.findIndex((c) => c.id === chain.id);
      if (i < 0) return [chain, ...prev];
      if (prev[i]!.updatedAt > chain.updatedAt) return prev;
      const next = [...prev];
      next[i] = chain;
      return next;
    });
  }, []);
  const removeJobChain = useCallback((chainId: string) => {
    setJobChains((prev) => prev.filter((c) => c.id !== chainId));
    chainStatusRef.current.delete(chainId);
    setChainPanelId((prev) => (prev === chainId ? null : prev));
    setDeleteChainTarget((prev) => (prev?.chain.id === chainId ? null : prev));
  }, []);
  /** Turn queue and job chains, reloaded together on (re)connect and focus. */
  const refreshTurnQueue = useCallback(async () => {
    try {
      const [{ queue }, { chains }] = await Promise.all([api.getTurnQueue(), api.listJobChains()]);
      setTurnQueue(queue);
      for (const c of chains) {
        if (!chainStatusRef.current.has(c.id)) chainStatusRef.current.set(c.id, c.status);
      }
      setJobChains(chains);
    } catch {
      // Daemon offline; reconnect refreshes it
    }
  }, []);
  // The card belongs to the chat it was opened for
  useEffect(() => setFolderBusy(null), [currentDraftKey]);

  // Git & GitHub state
  const [gitStatus, setGitStatus] = useState<GitStatusInfo | null>(null);
  const [githubAuth, setGithubAuth] = useState<GitHubAuthState>({
    connected: false,
    user: null,
    hasClientId: false,
  });
  const [rightPanel, setRightPanel] = useState<'none' | 'git' | 'preview'>('none');

  // Modals
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsSection | undefined>(undefined);
  const [showGitHubModal, setShowGitHubModal] = useState(false);
  const [showAddWorkspace, setShowAddWorkspace] = useState(false);
  const [showWorktreeModal, setShowWorktreeModal] = useState(false);
  const [showRulesetSyncAll, setShowRulesetSyncAll] = useState(false);
  const [showRulesetSetup, setShowRulesetSetup] = useState(false);
  const [rulesetPlan, setRulesetPlan] = useState<RulesetPlanResponse | null>(null);
  const [rulesetRefreshTick, setRulesetRefreshTick] = useState(0);
  const [showMcpModal, setShowMcpModal] = useState(false);
  // "Check game visually": the chat whose folder has a project.godot, and the chat the dialog is open for
  const [godotSessionId, setGodotSessionId] = useState<string | null>(null);
  const [godotDialog, setGodotDialog] = useState<{ sessionId: string; modelId?: string } | null>(null);
  // Slash commands: highlighted menu entry, the input the menu was dismissed for (Esc), /btw answers
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissedFor, setSlashDismissedFor] = useState<string | null>(null);
  // @ mentions: caret position, picker entries from the daemon, highlighted entry, Esc-dismissed text
  const [caretPos, setCaretPos] = useState(0);
  const [mentionEntries, setMentionEntries] = useState<MentionEntry[]>([]);
  // Saved prompts of the open folder (.localcode/prompts + .claude/commands), listed in the / menu
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>([]);
  // The CLI agent's own commands, with the folder + agent they were loaded for
  const [agentCommands, setAgentCommands] = useState<{ key: string; commands: AgentCommand[] }>({ key: '', commands: [] });
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissedFor, setMentionDismissedFor] = useState<string | null>(null);
  const [btwCards, setBtwCards] = useState<BtwCardState[]>([]);
  const [showCliHistory, setShowCliHistory] = useState(false);
  const [reviewCheckpoint, setReviewCheckpoint] = useState<CheckpointInfo | null>(null);
  const [authModalProvider, setAuthModalProvider] = useState<CliAuthProvider | null>(null);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [onboardingStatus, setOnboardingStatus] = useState<OnboardingStatus | null>(null);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingProgress, setOnboardingProgress] = useState<string | null>(null);
  const [reviewRequest, setReviewRequest] = useState<ReviewRequest | null>(null);
  const [reviewLoopTick, setReviewLoopTick] = useState(0);

  // Sidebar grouping by repo
  const [groupByRepo, setGroupByRepo] = useState(true);
  const [collapsedRepoGroups, setCollapsedRepoGroups] = useState<Record<string, boolean>>({});
  // Job chains whose chats are hidden under their sidebar title (kept across restarts)
  const [collapsedChains, setCollapsedChains] = useState<string[]>(() => {
    try {
      return parseCollapsedChains(localStorage.getItem(COLLAPSED_CHAINS_STORAGE_KEY));
    } catch {
      return [];
    }
  });
  const toggleChainCollapsed = (chainId: string) =>
    setCollapsedChains((prev) => {
      const next = toggleCollapsedChain(prev, chainId);
      try {
        localStorage.setItem(COLLAPSED_CHAINS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable: keep the in-memory state only
      }
      return next;
    });

  const wsRef = useRef<ReturnType<typeof connectDaemonEvents> | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const chatStreamRef = useRef<HTMLElement | null>(null);
  // Follow new output only while the user is at the bottom; scrolling up to read stops it
  const stickToBottomRef = useRef(true);
  const [scrollEdges, setScrollEdges] = useState({ atTop: true, atBottom: true });
  // Per-chat scroll position, restored when switching back to a chat (memory only)
  const scrollMemoryRef = useRef(new Map<string, { top: number; atBottom: boolean }>());
  const restoreScrollForRef = useRef<string | null>(null);
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  const loadedSessionIdRef = useRef<string | null>(null);
  loadedSessionIdRef.current = loadedSessionId;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const activeWorkspaceIdRef = useRef<string | null>(null);
  activeWorkspaceIdRef.current = activeWorkspaceId;

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId]
  );

  // Project ruleset for this repo (override or default) and whether its AGENTS.md is in sync.
  const allRulesets = useMemo(() => listRulesets(settings), [settings]);
  const workspaceRuleset = useMemo(
    () => rulesetForWorkspace(settings, activeWorkspaceId),
    [settings, activeWorkspaceId]
  );
  const defaultRuleset = useMemo(() => rulesetForWorkspace(settings, null).ruleset, [settings]);
  const [rulesetStatus, setRulesetStatus] = useState<RulesetSyncStatus | null>(null);
  const [rulesetMenuOpen, setRulesetMenuOpen] = useState(false);
  const workspaceRulesetIsManaged = useMemo(
    () => isManagedRuleset(workspaceRuleset.ruleset, allRulesets),
    [workspaceRuleset.ruleset, allRulesets]
  );
  const workspaceRulesetKey = `${workspaceRuleset.ruleset.id}@${rulesetHash(workspaceRuleset.ruleset.ruleset)}@${workspaceRulesetIsManaged ? 'm' : 'p'}`;
  useEffect(() => {
    // Re-checked when the repo, its ruleset, or managed sync changes and after each turn.
    if (!activeWorkspaceId || running) return;
    let cancelled = false;
    setRulesetStatus(null);
    setRulesetPlan(null);
    if (workspaceRulesetIsManaged) {
      api
        .planRulesetSync(activeWorkspaceId, {
          rulesetId: BUILTIN_RULESET_ID,
          isBuiltinEdited: false,
        })
        .then((plan) => {
          if (cancelled) return;
          setRulesetPlan(plan);
          setRulesetStatus(rulesetStatusFromHealth(plan));
        })
        .catch(() => {
          if (!cancelled) {
            setRulesetPlan(null);
            setRulesetStatus(null);
          }
        });
    } else {
      api
        .getProjectInstructions(activeWorkspaceId)
        .then(({ files }) => {
          if (cancelled) return;
          const agents = files.find((f) => f.name === 'AGENTS.md');
          setRulesetStatus(rulesetSyncStatus(agents?.exists ? agents.content : null, workspaceRuleset.ruleset));
        })
        .catch(() => {
          if (!cancelled) setRulesetStatus(null);
        });
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspaceId, workspaceRulesetKey, running, rulesetRefreshTick]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );
  const activeWaitingChainJob = useMemo(
    () => (activeSessionId ? waitingChainJobForSession(jobChains, activeSessionId) : null),
    [jobChains, activeSessionId]
  );

  // Looked up again after each turn: the agent may have just created project.godot
  useEffect(() => {
    if (!activeSessionId || running) return;
    let stale = false;
    api
      .godotCheckInfo(activeSessionId)
      .then(({ available }) => {
        if (!stale) setGodotSessionId(available ? activeSessionId : null);
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [activeSessionId, running, activeSession?.worktreePath, activeSession?.workspaceId]);

  /** Puts an updated folder (e.g. after a Security & Sandbox change) into the list. */
  const replaceWorkspace = useCallback((next: Workspace) => {
    setWorkspaces((prev) => prev.map((w) => (w.id === next.id ? { ...w, ...next } : w)));
  }, []);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const wsRes = await api.listWorkspaces();
      setWorkspaces(wsRes.workspaces);
      return wsRes.workspaces;
    } catch {
      return [];
    }
  }, []);

  const refreshModels = useCallback(async () => {
    try {
      const res = await api.listModels();
      setLmConnected(res.connected);
      setModels(res.models);
      setLmError(res.error);
    } catch (err) {
      setLmConnected(false);
      setLmError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshClaudeStatus = useCallback(async () => {
    try {
      const st = await api.getClaudeStatus();
      setClaudeStatus(st);
    } catch {
      setClaudeStatus({ available: false, binaryPath: null, version: null });
    }
  }, []);

  const refreshCodexStatus = useCallback(async () => {
    try {
      setCodexStatus(await api.getCodexStatus());
    } catch {
      setCodexStatus({ available: false, binaryPath: null, version: null });
    }
  }, []);

  const refreshAntigravityStatus = useCallback(async () => {
    try {
      const st = await api.getAntigravityStatus();
      setAntigravityStatus(st);
    } catch {
      setAntigravityStatus({ available: false, binaryPath: null, version: null });
    }
  }, []);

  const cliModelRefreshRef = useRef<(() => Promise<void>) | null>(null);

  const handleAgentRefresh = useCallback(async () => {
    const backend = activeSession?.backend ?? 'lmstudio';
    const tasks: AgentRefreshTask[] = [
      {
        id: 'claude',
        label: 'Claude Code',
        run: async () => {
          try {
            setClaudeStatus(await api.getClaudeStatus());
          } catch (err) {
            setClaudeStatus({ available: false, binaryPath: null, version: null });
            throw err;
          }
        },
      },
      {
        id: 'antigravity',
        label: 'Antigravity',
        run: async () => {
          try {
            setAntigravityStatus(await api.getAntigravityStatus());
          } catch (err) {
            setAntigravityStatus({ available: false, binaryPath: null, version: null });
            throw err;
          }
        },
      },
      {
        id: 'codex',
        label: 'Codex',
        run: async () => {
          try {
            setCodexStatus(await api.getCodexStatus());
          } catch (err) {
            setCodexStatus({ available: false, binaryPath: null, version: null });
            throw err;
          }
        },
      },
      {
        id: 'local-models',
        label: localLabel,
        run: async () => {
          let res: Awaited<ReturnType<typeof api.listModels>>;
          try {
            res = await api.listModels();
          } catch (err) {
            setLmConnected(false);
            setLmError(err instanceof Error ? err.message : String(err));
            throw err;
          }
          setLmConnected(res.connected);
          setModels(res.models);
          setLmError(res.error);
          if (backend === 'lmstudio' && !res.connected && res.error) {
            throw new Error(res.error);
          }
        },
      },
      {
        id: 'cli-updates',
        label: 'CLI updates',
        run: () => cliUpdates.checkNow(),
      },
    ];
    if (backend !== 'lmstudio' && cliModelRefreshRef.current) {
      const cliName = { 'claude-code': 'Claude Code', antigravity: 'Antigravity', codex: 'Codex' }[backend];
      const refreshCli = cliModelRefreshRef.current;
      tasks.splice(4, 0, {
        id: 'cli-models',
        label: `${cliName} models`,
        run: () => refreshCli(),
      });
    }
    return runAgentRefresh(tasks);
  }, [activeSession?.backend, cliUpdates, localLabel]);

  const refreshMcpServers = useCallback(async () => {
    try {
      const res = await api.listMcpServers({
        workspaceId: activeWorkspaceIdRef.current,
        sessionId: activeSessionIdRef.current,
      });
      setMcpServers(res.servers);
    } catch {
      // Ignore transient daemon disconnect
    }
  }, []);

  const activeWorkspaceSandboxKey = activeWorkspace
    ? `${activeWorkspace.id}:${activeWorkspace.sandboxMode ?? 'off'}:${activeWorkspace.sandboxAllowNetwork ? 1 : 0}:${activeWorkspace.sandboxContainerImage ?? ''}:${(activeWorkspace.sandboxExtraReadOnlyPaths ?? []).join('\0')}`
    : 'none';

  useEffect(() => {
    void refreshMcpServers();
  }, [activeWorkspaceSandboxKey, activeSessionId, refreshMcpServers]);

  const refreshGitHubAuth = useCallback(async () => {
    try {
      const auth = await api.getGitHubStatus();
      setGithubAuth(auth);
    } catch {
      setGithubAuth({ connected: false, user: null, hasClientId: false });
    }
  }, []);

  const refreshGitStatus = useCallback(async (workspaceId: string | null) => {
    if (!workspaceId) {
      setGitStatus(null);
      return;
    }
    try {
      const { status } = await api.getGitStatus(workspaceId);
      setGitStatus(status);
    } catch {
      setGitStatus(null);
    }
  }, []);

  const loadSessions = useCallback(
    async (preferredWorkspaceId?: string | null, selectSessionId?: string | null) => {
      const { sessions: list } = await api.listSessions();
      setSessions(list);
      if (selectSessionId && list.some((s) => s.id === selectSessionId)) {
        setActiveSessionId(selectSessionId);
        return;
      }
      const inWs = preferredWorkspaceId
        ? list.filter((s) => s.workspaceId === preferredWorkspaceId)
        : list;
      if (inWs.length > 0) {
        setActiveSessionId(inWs[0].id);
      } else {
        setActiveSessionId(null);
        setMessages([]);
        setCheckpoints([]);
        setTurnUsage([]);
        setPlan([]);
      }
    },
    []
  );

  /** Shows a chat's live activity from the daemon's snapshot (phase, real start times, streamed text so far). */
  const applyLiveState = useCallback((live: TurnLiveState | null | undefined) => {
    const view = liveViewFromState(live);
    setRunning(view.running);
    setTurnStartedAt(view.turnStartedAt);
    setLastOutputAt(view.lastOutputAt);
    setLivePhase(view.phase);
    setModelLoadingInfo(view.loadingModel);
    setActiveTools(view.activeTools);
    setStreamingText(view.streamingText);
    setStreamingThinking(view.streamingThinking);
    setLiveOutputTokens(view.outputTokens);
  }, []);

  const loadSessionDetail = useCallback(async (sessionId: string) => {
    const data = await api.getSessionMessages(sessionId);
    if (sessionId !== activeSessionIdRef.current) return;
    setMessages(data.messages);
    setLoadedSessionId(sessionId);
    setCheckpoints(data.checkpoints);
    setTurnUsage(data.turnUsage ?? []);
    setTurnFailures(data.turnFailures ?? []);
    setCodexExecTurns(data.codexExecTurns ?? []);
    setTerminalHandoff(data.terminalHandoff ?? null);
    setPlan(data.session.plan ?? []);
    setPendingApprovals(data.pendingApprovals);
    // The WebSocket snapshot is newer when it already arrived; an idle chat always clears the live state
    if (liveRestoredForRef.current !== sessionId || !data.running) {
      applyLiveState(data.live ?? { running: data.running });
    }
  }, [applyLiveState]);

  // Initial bootstrap
  useEffect(() => {
    const boot = async () => {
      try {
        const [s, wsRes] = await Promise.all([api.getSettings(), api.listWorkspaces()]);
        setSettings(s);
        setWorkspaces(wsRes.workspaces);
        if (wsRes.workspaces.length > 0) {
          const firstWs = wsRes.workspaces[0].id;
          setActiveWorkspaceId(firstWs);
          await loadSessions(firstWs);
          await refreshGitStatus(firstWs);
        } else {
          await loadSessions(null);
        }
      } catch (err) {
        setBanner({
          kind: 'error',
          text: `Could not connect to AgenticDeck daemon: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      void refreshModels();
      void refreshClaudeStatus();
      void refreshAntigravityStatus();
      void refreshCodexStatus();
      void refreshMcpServers();
      void refreshGitHubAuth();
    };
    void boot();
  }, [
    loadSessions,
    refreshAntigravityStatus,
    refreshCodexStatus,
    refreshClaudeStatus,
    refreshGitHubAuth,
    refreshGitStatus,
    refreshMcpServers,
    refreshModels,
  ]);

  // Refetch the chat list (incl. each chat's running flag); failures are harmless, the next event or focus retries
  const refreshSessionList = useCallback(async () => {
    try {
      const { sessions: list } = await api.listSessions();
      setSessions(list);
    } catch {
      // Daemon offline; reconnect triggers another refresh
    }
  }, []);

  // Safety net for the sidebar spinner: resync when the window regains focus
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        if (document.hasFocus() && activeSessionIdRef.current) {
          setStoredAlerts((prev) => clearChatAlert(prev, activeSessionIdRef.current!));
        }
        void refreshSessionList();
        void syncDraftsFromServer();
        void refreshTurnQueue();
      }
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshSessionList, syncDraftsFromServer, refreshTurnQueue]);

  // WebSocket live event stream
  useEffect(() => {
    const conn = connectDaemonEvents(
      (evt: AgentEvent) => {
        if (evt.type === 'cli_updates_changed') {
          window.dispatchEvent(new Event(CLI_UPDATES_CHANGED));
          return;
        }
        // A draft changed in another window or on the phone
        if (evt.type === 'draft_updated') {
          if (evt.clientId === draftClientIdRef.current || dirtyDraftKeysRef.current.has(evt.key)) return;
          setDraftsByKey((prev) => setDraftEntry(prev, evt.key, evt.text, (v) => v.length === 0));
          return;
        }
        // Sidebar spinner & bell alerts: the daemon sends this for every chat, after its run list changes
        if (evt.type === 'session_status') {
          setActivityTick((n) => n + 1);
          if (evt.running) {
            if (evt.waitingForApproval) {
              if (!approvalSinceRef.current.has(evt.sessionId)) {
                approvalSinceRef.current.set(evt.sessionId, Date.now());
              }
            } else {
              approvalSinceRef.current.delete(evt.sessionId);
            }
            setStoredAlerts((prev) => clearChatAlert(prev, evt.sessionId));
          } else {
            approvalSinceRef.current.delete(evt.sessionId);
            if (evt.outcome === 'error') failedTurnsRef.current.add(evt.turnId);
            const watching = evt.sessionId === activeSessionIdRef.current && document.hasFocus();
            if (!watching && evt.outcome && evt.outcome !== 'aborted') {
              if (evt.outcome === 'error') {
                setStoredAlerts((prev) => upsertChatAlert(prev, makeChatAlert(evt.sessionId, 'error', 'Turn failed')));
              } else if (evt.outcome === 'max_steps') {
                setStoredAlerts((prev) =>
                  upsertChatAlert(prev, makeChatAlert(evt.sessionId, 'max_steps', 'Hit step limit'))
                );
              } else if (evt.outcome === 'completed') {
                const chainJob = chainJobOfSession(jobChainsRef.current, evt.sessionId);
                if (!chainJob || chainJob.chain.status !== 'running') {
                  setStoredAlerts((prev) =>
                    upsertChatAlert(prev, makeChatAlert(evt.sessionId, 'ended', 'Turn completed'))
                  );
                }
              }
            }
          }
          setSessions((prev) => {
            if (!prev.some((s) => s.id === evt.sessionId)) {
              // A chat this window hasn't listed yet (e.g. started from the phone)
              void refreshSessionList();
              return prev;
            }
            return prev.map((s) =>
              s.id === evt.sessionId
                ? { ...s, running: evt.running, waitingForApproval: evt.running && Boolean(evt.waitingForApproval) }
                : s
            );
          });
          return;
        }
        // Queued messages (every window): sidebar badge, the message under its chat
        if (evt.type === 'turn_queue_updated') {
          setTurnQueue(evt.queue);
          const failed = evt.failed;
          if (failed) {
            setBanner({ kind: 'error', text: `The queued message couldn't be sent: ${failed.error}` });
            // Give the text back to its chat unless something new was typed there
            setPromptFor(failed.sessionId, (prev) => (prev.trim() ? prev : failed.prompt));
          }
          return;
        }
        // Job chains (every window): progress for the sidebar pill and the chain panel; a job
        // started in a new chat, or a summary note was added to the source chat.
        if (evt.type === 'job_chain_updated') {
          const prevStatus = chainStatusRef.current.get(evt.chain.id);
          chainStatusRef.current.set(evt.chain.id, evt.chain.status);
          const chainAlert = alertFromChainTransition(prevStatus, evt.chain);
          if (chainAlert && (chainAlert.sessionId !== activeSessionIdRef.current || !document.hasFocus())) {
            setStoredAlerts((prev) => upsertChatAlert(prev, chainAlert));
          }
          upsertJobChain(evt.chain);
          const note = evt.note;
          if (note && note.sessionId === activeSessionIdRef.current) {
            setMessages((prev) => (prev.some((m) => m.id === note.id) ? prev : [...prev, note]));
          }
          void refreshSessionList();
          return;
        }
        if (evt.type === 'project_plan_changed') {
          notifyPlanChanged(evt);
          return;
        }
        if (evt.type === 'job_chain_deleted') {
          removeJobChain(evt.chainId);
          void refreshSessionList();
          return;
        }
        if (evt.type === 'schedule_updated') {
          window.dispatchEvent(new Event(SCHEDULES_CHANGED));
          const run = evt.schedule?.lastRun;
          if (evt.ended && evt.schedule && run && run.status !== 'running') {
            const text = scheduleRunText(evt.schedule.name, run);
            setBanner({ kind: run.status === 'done' ? 'success' : 'error', text });
            if (!document.hasFocus() && 'Notification' in window && Notification.permission === 'granted') {
              new Notification('AgenticDeck', { body: text });
            }
          }
          void refreshSessionList();
          return;
        }
        if (evt.type === 'review_started') {
          void refreshSessionList();
          return;
        }
        if (evt.type === 'plan_first_changed') {
          const { sessionId, planFirst, planProposed } = evt;
          setSessions((prev) => prev.map((s) => (s.id === sessionId ? { ...s, planFirst, planProposed } : s)));
          return;
        }
        if (evt.type === 'review_loop_updated') {
          setReviewLoopTick((n) => n + 1);
          // The loop may have created the chat for its fixes
          void refreshSessionList();
          return;
        }
        // Two chats running in one folder changed the same file: warn in both (sent to every window)
        if (evt.type === 'turn_file_conflict') {
          setTurnNotices((prev) => addNotices(prev, evt.sessionId, [conflictNotice(evt, sessionsRef.current)]));
          if (evt.sessionId !== activeSessionIdRef.current || !document.hasFocus()) {
            setStoredAlerts((prev) =>
              upsertChatAlert(prev, makeChatAlert(evt.sessionId, 'file_conflict', 'File conflict with another chat'))
            );
          }
          return;
        }
        // Auto-push results matter for every chat (a background chat's failed push must not go unseen)
        if (evt.type === 'git_sync') {
          const held = heldBackNotices(evt, sessionsRef.current);
          if (held.length > 0) setTurnNotices((prev) => addNotices(prev, evt.sessionId, held));
          if (evt.status === 'error' && evt.sessionId && (evt.sessionId !== activeSessionIdRef.current || !document.hasFocus())) {
            setStoredAlerts((prev) =>
              upsertChatAlert(prev, makeChatAlert(evt.sessionId, 'git_sync_error', 'Auto-push failed'))
            );
          }
          if (evt.status === 'error') {
            setBanner({ kind: 'error', text: `Auto-push: ${evt.message}` });
          } else if (evt.status === 'skipped') {
            // A failed turn's card already says that its changes stay uncommitted
            if (failedTurnsRef.current.has(evt.turnId)) return;
            setBanner((prev) =>
              prev?.kind === 'error' ? prev : { kind: 'error', text: `Auto-push: ${evt.message}` }
            );
          } else if (evt.status === 'pushed' || evt.status === 'switched' || evt.status === 'updated') {
            setBanner({ kind: 'success', text: `Auto-push: ${evt.message}` });
          }
          void refreshWorkspaces();
          if (activeWorkspaceIdRef.current) void refreshGitStatus(activeWorkspaceIdRef.current);
          return;
        }
        if (evt.sessionId !== activeSessionIdRef.current) return;
        if (evt.type !== 'turn_live_state') setLastOutputAt(Date.now());

        switch (evt.type) {
          case 'turn_start':
            setModelLoadingInfo(null);
            setRunning(true);
            setTurnStartedAt(Date.now());
            setLiveOutputTokens(0);
            setLivePhase('thinking');
            setStreamingText('');
            setStreamingThinking('');
            setActiveTools([]);
            setBanner(null);
            setMessages((prev) =>
              prev.some((m) => m.id === evt.userMessage.id) ? prev : [...prev, evt.userMessage]
            );
            break;

          case 'thinking_delta':
            setLivePhase('thinking');
            setStreamingThinking((prev) => prev + evt.delta);
            break;

          case 'text_delta':
            setLivePhase('responding');
            setStreamingText((prev) => prev + evt.delta);
            break;

          case 'stream_progress':
            if (typeof evt.outputTokens === 'number') {
              setLiveOutputTokens((prev) => Math.max(prev, evt.outputTokens!));
            }
            if (evt.phase) {
              setLivePhase(evt.phase);
            }
            break;

          case 'assistant_message':
            setStreamingText('');
            setStreamingThinking('');
            setMessages((prev) =>
              prev.some((m) => m.id === evt.message.id) ? prev : [...prev, evt.message]
            );
            break;

          case 'subagent_progress':
            setActiveTools((prev) =>
              prev.map((t) => (t.toolCall.id === evt.toolCallId ? { ...t, subagent: evt.run } : t))
            );
            break;

          case 'tool_call_start':
            if (evt.parentToolCallId) break; // shown on the subagent's card
            setLivePhase('tool');
            setActiveTools((prev) =>
              prev.some((t) => t.toolCall.id === evt.toolCall.id)
                ? prev.map((t) =>
                    t.toolCall.id === evt.toolCall.id ? { ...t, toolCall: evt.toolCall } : t
                  )
                : [...prev, { toolCall: evt.toolCall, startedAt: Date.now() }]
            );
            break;

          case 'tool_approval_required':
            setPendingApprovals((prev) =>
              prev.some((a) => a.approvalId === evt.request.approvalId) ? prev : [...prev, evt.request]
            );
            setRejectFeedback('');
            break;

          case 'tool_approval_resolved':
            setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== evt.approvalId));
            break;

          case 'tool_result':
            setActiveTools((prev) => {
              const next = prev.filter((t) => t.toolCall.id !== evt.message.toolCallId);
              if (next.length === 0) {
                setLivePhase('thinking');
              }
              return next;
            });
            setMessages((prev) =>
              prev.some((m) => m.id === evt.message.id) ? prev : [...prev, evt.message]
            );
            if (evt.message.filePath && activeWorkspaceId) {
              void refreshGitStatus(activeWorkspaceId);
            }
            break;

          case 'plan_updated':
            setPlan(evt.plan);
            break;

          case 'context_usage':
            setContextUsage(evt.usage);
            break;

          case 'checkpoint_created':
            setCheckpoints((prev) => [evt.checkpoint, ...prev]);
            break;

          case 'turn_usage':
            setTurnUsage((prev) =>
              upsertTurnUsage(prev, { ...evt.usage, sessionId: evt.sessionId, turnId: evt.turnId, createdAt: Date.now() })
            );
            break;

          case 'turn_complete':
            setModelLoadingInfo(null);
            setUsageTick((t) => t + 1);
            setRunning(false);
            setActiveTools([]);
            setPendingApprovals([]);
            setStreamingText('');
            setStreamingThinking('');
            // The step limit is stored like a failure, so the chat says why the agent stopped
            if (evt.status === 'max_steps') void loadSessionDetail(evt.sessionId).catch(() => {});
            void api.listSessions().then(({ sessions: s }) => setSessions(s));
            if (activeWorkspaceId) {
              void refreshGitStatus(activeWorkspaceId);
            }
            break;

          case 'model_loading':
            setModelLoadingInfo({ name: evt.modelName, reason: evt.reason, startedAt: Date.now() });
            break;

          case 'turn_live_state':
            liveRestoredForRef.current = evt.sessionId;
            applyLiveState(evt.live);
            break;

          case 'model_ready':
            setModelLoadingInfo(null);
            void refreshModels();
            break;

          case 'instructions_truncated': {
            const ctx =
              typeof evt.maxContextTokens === 'number' && evt.maxContextTokens > 0
                ? ` (${evt.maxContextTokens.toLocaleString('en-US')} token window)`
                : '';
            const details: string[] = [];
            if (evt.partialSection) details.push(`partial: ${evt.partialSection}`);
            if (evt.omittedSections.length > 0) {
              details.push(`omitted: ${evt.omittedSections.join(', ')}`);
            }
            const suffix = details.length > 0 ? ` — ${details.join('; ')}.` : '.';
            setBanner({
              kind: 'warn',
              text: `Project instructions were truncated to ${evt.limitChars.toLocaleString('en-US')} of ${evt.originalChars.toLocaleString('en-US')} chars${ctx}${suffix}`,
            });
            break;
          }

          case 'terminal_handoff':
            setTerminalHandoff(evt.handoff);
            // Returned (maybe from another window): show the imported messages
            if (!evt.handoff) void loadSessionDetail(evt.sessionId).catch(() => {});
            break;

          case 'codex_exec_turn':
            setCodexExecTurns((prev) => [...prev.filter((t) => t.turnId !== evt.turnId), evt.execTurn]);
            break;

          case 'turn_error':
            setModelLoadingInfo(null);
            setUsageTick((t) => t + 1);
            setRunning(false);
            setActiveTools([]);
            setPendingApprovals([]);
            setStreamingText('');
            setStreamingThinking('');
            setTurnFailures((prev) => [
              ...prev.filter((f) => f.turnId !== evt.turnId),
              { sessionId: evt.sessionId, turnId: evt.turnId, error: evt.error, details: evt.details, createdAt: Date.now() },
            ]);
            void refreshSessionList();
            break;
        }
      },
      (connected) => {
        setDaemonOnline(connected);
        // Status events may have been missed while disconnected
        if (connected) {
          void refreshSessionList();
          if (activeSessionIdRef.current) void loadSessionDetail(activeSessionIdRef.current).catch(() => {});
          void syncDraftsFromServer();
          void refreshTurnQueue();
        }
      }
    );
    wsRef.current = conn;
    return () => conn.close();
  }, [activeWorkspaceId, refreshGitStatus, refreshSessionList, syncDraftsFromServer, refreshTurnQueue, setPromptFor, upsertJobChain, removeJobChain, applyLiveState, loadSessionDetail]);

  // Load session detail & subscribe WS when active session changes
  useEffect(() => {
    // Drop the previous chat's live activity right away; the daemon's snapshot restores this chat's
    liveRestoredForRef.current = null;
    applyLiveState(null);
    wsRef.current?.subscribeSession(activeSessionId);
    setContextUsage(null);
    if (activeSessionId) {
      void loadSessionDetail(activeSessionId);
    }
  }, [activeSessionId, loadSessionDetail, applyLiveState]);

  const updateScrollEdges = useCallback(() => {
    const el = chatStreamRef.current;
    if (!el) return;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = fromBottom < 80;
    const next = { atTop: el.scrollTop < 40, atBottom: fromBottom < 40 };
    setScrollEdges((prev) => (prev.atTop === next.atTop && prev.atBottom === next.atBottom ? prev : next));
  }, []);

  const scrollChatTo = (where: 'top' | 'bottom', smooth = true) => {
    const el = chatStreamRef.current;
    if (!el) return;
    stickToBottomRef.current = where === 'bottom';
    el.scrollTo({ top: where === 'top' ? 0 : el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };

  const handleChatScroll = useCallback(() => {
    updateScrollEdges();
    const el = chatStreamRef.current;
    const id = activeSessionIdRef.current;
    // Only record once the shown messages belong to the active chat
    if (!el || !id || loadedSessionIdRef.current !== id) return;
    scrollMemoryRef.current.set(id, { top: el.scrollTop, atBottom: stickToBottomRef.current });
  }, [updateScrollEdges]);

  // Opening another chat returns to where it was left, or to its latest message
  useLayoutEffect(() => {
    stickToBottomRef.current = true;
    restoreScrollForRef.current = activeSessionId;
  }, [activeSessionId]);

  useLayoutEffect(() => {
    const id = activeSessionId;
    const el = chatStreamRef.current;
    if (!el || !id || loadedSessionId !== id || restoreScrollForRef.current !== id) return;
    restoreScrollForRef.current = null;
    const saved = scrollMemoryRef.current.get(id);
    if (messages.length === 0 && !running) {
      stickToBottomRef.current = true;
      el.scrollTop = 0;
    } else if (saved && !saved.atBottom) {
      stickToBottomRef.current = false;
      el.scrollTop = saved.top;
    } else {
      stickToBottomRef.current = true;
      el.scrollTop = el.scrollHeight;
    }
    updateScrollEdges();
  }, [activeSessionId, loadedSessionId, messages, running, updateScrollEdges]);

  // New output keeps the view at the bottom only if the user is already there
  useEffect(() => {
    const el = chatStreamRef.current;
    if (el) {
      if (messages.length === 0 && !running) el.scrollTop = 0;
      else if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    }
    updateScrollEdges();
  }, [messages.length, running, streamingText, streamingThinking, pendingApproval, updateScrollEdges]);

  const handleSelectSession = useCallback(async (sess: Session) => {
    setActiveSessionId(sess.id);
    if (sess.workspaceId !== activeWorkspaceIdRef.current) {
      setActiveWorkspaceId(sess.workspaceId);
      await refreshGitStatus(sess.workspaceId);
    }
  }, [refreshGitStatus]);

  // Record chat visits in back/forward history and clear non-persistent alerts once opened
  useEffect(() => {
    if (!activeSessionId) return;
    setStoredAlerts((prev) => clearChatAlert(prev, activeSessionId));
    if (navStepTargetRef.current === activeSessionId) {
      navStepTargetRef.current = null;
      return;
    }
    navStepTargetRef.current = null;
    setNavHistory((prev) => pushChatNav(prev, activeSessionId));
  }, [activeSessionId]);

  // Keep navigation history, stored alerts, and live approval timestamps in sync with existing chats
  useEffect(() => {
    if (sessions.length === 0) return;
    const ids = new Set(sessions.map((s) => s.id));
    setNavHistory((prev) => pruneChatNav(prev, ids));
    setStoredAlerts((prev) => pruneChatAlerts(prev, ids));
    const now = Date.now();
    for (const s of sessions) {
      if (s.running && s.waitingForApproval) {
        if (!approvalSinceRef.current.has(s.id)) approvalSinceRef.current.set(s.id, now);
      } else {
        approvalSinceRef.current.delete(s.id);
      }
    }
    for (const id of approvalSinceRef.current.keys()) {
      if (!ids.has(id)) approvalSinceRef.current.delete(id);
    }
  }, [sessions]);

  const handleNavStep = useCallback(
    (delta: -1 | 1) => {
      const { history, sessionId } = stepChatNav(navHistoryRef.current, delta);
      if (!sessionId) return;
      const target = sessionsRef.current.find((s) => s.id === sessionId);
      if (!target) return;
      navStepTargetRef.current = target.id;
      setNavHistory(history);
      setMobileSidebarOpen(false);
      void handleSelectSession(target);
    },
    [handleSelectSession]
  );

  // Alt+Left / Alt+Right switches back and forward between chats (skipped inside text inputs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) {
        return;
      }
      e.preventDefault();
      handleNavStep(e.key === 'ArrowLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNavStep]);

  const bellAlerts = useMemo(
    () => mergeLiveAlerts(storedAlerts, sessions, approvalSinceRef.current),
    [storedAlerts, sessions]
  );
  const canNavBack = canGoBack(navHistory);
  const canNavForward = canGoForward(navHistory);
  const navBackTargetId = peekBackChatNav(navHistory);
  const navForwardTargetId = peekForwardChatNav(navHistory);
  const navBackTitle = navBackTargetId ? (sessions.find((s) => s.id === navBackTargetId)?.title ?? null) : null;
  const navForwardTitle = navForwardTargetId ? (sessions.find((s) => s.id === navForwardTargetId)?.title ?? null) : null;

  const handleOpenAlertChat = (alert: ChatAlert) => {
    if (!alert.persistent) {
      setStoredAlerts((prev) => clearChatAlert(prev, alert.sessionId));
    }
    setMobileSidebarOpen(false);
    if (alert.sessionId === activeSessionId) {
      scrollChatTo('bottom');
      return;
    }
    const target = sessions.find((s) => s.id === alert.sessionId);
    if (target) void handleSelectSession(target);
  };

  const handleAddWorkspace = async (folderPath: string, name?: string) => {
    const { workspace } = await api.createWorkspace(folderPath, name);
    await refreshWorkspaces();
    setActiveWorkspaceId(workspace.id);
    const { sessions: all } = await api.listSessions();
    const existing = all.filter((s) => s.workspaceId === workspace.id);
    if (existing.length === 0) {
      const { session } = await api.createSession({ workspaceId: workspace.id });
      setSessions([session, ...all]);
      setActiveSessionId(session.id);
    } else {
      setSessions(all);
      setActiveSessionId(existing[0].id);
    }
    await refreshGitStatus(workspace.id);
  };

  const handleWorkspaceActivated = async (workspace: Workspace, session?: Session) => {
    await refreshWorkspaces();
    setActiveWorkspaceId(workspace.id);
    await loadSessions(workspace.id, session?.id ?? null);
    await refreshGitStatus(workspace.id);
  };

  const handleCliHistoryImported = async (session: Session, workspace: Workspace | null) => {
    await refreshWorkspaces();
    const targetWsId = workspace?.id ?? session.workspaceId;
    setActiveWorkspaceId(targetWsId);
    await loadSessions(targetWsId, session.id);
    await refreshGitStatus(targetWsId);
    setBanner({
      kind: 'success',
      text: `Resumed ${{ 'claude-code': 'Claude Code', antigravity: 'Antigravity', codex: 'Codex', lmstudio: '' }[session.backend]} session "${session.title}".`,
    });
  };

  /** New chat in a specific group, or (no target) in the app's default local folder. */
  const handleNewChat = async (targetWorkspaceId?: string) => {
    let wsId = targetWorkspaceId ?? null;
    if (!wsId) {
      try {
        const { workspace } = await api.openDefaultWorkspace();
        wsId = workspace.id;
        if (!workspaces.some((w) => w.id === workspace.id)) await refreshWorkspaces();
      } catch (err) {
        setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    if (wsId !== activeWorkspaceId) {
      setActiveWorkspaceId(wsId);
      void refreshGitStatus(wsId);
    }
    const defaultModel =
      activeSession?.modelId ??
      models.find((m) => m.state === 'loaded')?.id ??
      models[0]?.id ??
      null;
    const { session } = await api.createSession({
      workspaceId: wsId,
      backend: activeSession?.backend ?? 'lmstudio',
      modelId: defaultModel,
      approvalMode: activeSession?.approvalMode ?? 'ask',
      enabledMcpServers: activeSession?.enabledMcpServers ?? [],
    });
    setSessions((prev) => [session, ...prev]);
    setActiveSessionId(session.id);
  };

  /**
   * Code block "New chat" button: opens a chat in the same folder with the same agent, model,
   * effort, approval mode and MCP servers, with the block's text in the composer (not sent).
   */
  const handleNewChatWithText = async (text: string) => {
    const source = activeSession;
    const wsId = source?.workspaceId ?? activeWorkspaceId;
    if (!wsId) return;
    try {
      const settings = newChatSettingsFrom(source);
      let { session } = await api.createSession({ workspaceId: wsId, ...settings.create });
      if (source && needsSettingsPatch(session, settings.patch)) {
        ({ session } = await api.updateSession(session.id, settings.patch));
      }
      if (wsId !== activeWorkspaceId) {
        setActiveWorkspaceId(wsId);
        void refreshGitStatus(wsId);
      }
      setPromptFor(draftKey(session.id, wsId), text);
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
      requestAnimationFrame(() => {
        const el = composerRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };
  /** "Run as chain" under a reply: opens the dialog with the reply's parsed jobs. */
  const activeSessionForChainRef = useRef(activeSession);
  activeSessionForChainRef.current = activeSession;
  const openRunAsChain = useCallback((jobs: ParsedJob[]) => {
    const source = activeSessionForChainRef.current;
    if (source) setChainDialog({ jobs, source });
  }, []);
  // Stable context value, so code blocks don't re-render on every App render
  const handleNewChatWithTextRef = useRef(handleNewChatWithText);
  handleNewChatWithTextRef.current = handleNewChatWithText;
  const codeBlockActions = useMemo(
    () => ({ onNewChatWithText: (text: string) => void handleNewChatWithTextRef.current(text) }),
    []
  );

  const revealLocalFile = useCallback(async (filePath: string) => {
    const showInFolder = (
      window as unknown as { localCodeDesktop?: { showItemInFolder?: (p: string) => Promise<boolean> } }
    ).localCodeDesktop?.showItemInFolder;
    if (showInFolder) {
      const found = await showInFolder(filePath).catch(() => false);
      if (found) return;
      await copyTextToClipboard(filePath);
      setBanner({ kind: 'warn', text: `File not found on disk — copied path: ${filePath}` });
      return;
    }
    await copyTextToClipboard(filePath);
    setBanner({ kind: 'success', text: `Copied path: ${filePath}` });
  }, []);

  const chatLinkWorkspacePath = activeSession?.worktreePath ?? activeWorkspace?.path ?? null;
  const chatLinkActions = useMemo(
    () => ({
      workspacePath: chatLinkWorkspacePath,
      onPreviewLocalImage: (filePath: string, label?: string) =>
        setLocalImagePreview({ filePath, label }),
      onOpenLocalFile: (filePath: string) => void revealLocalFile(filePath),
    }),
    [chatLinkWorkspacePath, revealLocalFile]
  );

  const handleRemoveWorkspace =async (workspace: Workspace, label: string, chatCount: number) => {
    if (
      chatCount > 0 &&
      !(await confirmDialog(
        `Remove "${label}" from AgenticDeck?\n\nIts ${chatCount} chat${chatCount === 1 ? '' : 's'} will be deleted. ` +
          `The folder on disk (${workspace.path}) is NOT deleted.`,
        { confirmLabel: 'Remove', danger: true }
      ))
    ) {
      return;
    }
    try {
      await api.deleteWorkspace(workspace.id);
      const remaining = await refreshWorkspaces();
      const nextWsId =
        workspace.id === activeWorkspaceId ? (remaining[0]?.id ?? null) : activeWorkspaceId;
      if (nextWsId !== activeWorkspaceId) setActiveWorkspaceId(nextWsId);
      const keepSession =
        activeSessionId && sessions.find((s) => s.id === activeSessionId)?.workspaceId !== workspace.id
          ? activeSessionId
          : null;
      await loadSessions(nextWsId, keepSession);
      if (nextWsId && nextWsId !== activeWorkspaceId) await refreshGitStatus(nextWsId);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDeleteSession = async (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation();
    const existing = sessions.find((s) => s.id === sessionId);
    const wasActive = activeSessionId === sessionId;
    const res = await api.deleteSession(sessionId, { soft: true });
    if (res.undoable && existing) {
      setChatUndoStack((prev) =>
        pushChatUndo(prev, {
          type: 'delete_session',
          sessionId,
          title: existing.title,
          workspaceId: existing.workspaceId,
          wasActive,
        })
      );
    }
    setDraftsByKey((prev) => removeDraftEntry(prev, sessionId));
    setAttachmentsByKey((prev) => removeDraftEntry(prev, sessionId));
    await loadSessions(activeWorkspaceId, wasActive ? null : activeSessionId);
  };

  const handleConfirmDeleteChain = async (deleteChats: boolean) => {
    if (!deleteChainTarget) return;
    const { chain } = deleteChainTarget;
    const { deletedSessionIds } = await api.deleteJobChain(chain.id, { deleteChats });
    if (deletedSessionIds.length > 0) {
      setDraftsByKey((prev) => deletedSessionIds.reduce((acc, id) => removeDraftEntry(acc, id), prev));
      setAttachmentsByKey((prev) => deletedSessionIds.reduce((acc, id) => removeDraftEntry(acc, id), prev));
    }
    removeJobChain(chain.id);
    setDeleteChainTarget(null);
    const activeDeleted = activeSessionId !== null && deletedSessionIds.includes(activeSessionId);
    await loadSessions(activeWorkspaceId, activeDeleted ? null : activeSessionId);
  };

  const handleAddFiles = useCallback(async (files: FileList | File[]) => {
    if (!files || files.length === 0) return;
    // Files go to the chat they were added in, even if the user switches while they load
    const key = currentDraftKeyRef.current;
    const { attachments, errors } = await filesToAttachments(files);
    if (attachments.length > 0) {
      setAttachmentsFor(key, (prev) => [...prev, ...attachments]);
    }
    if (errors.length > 0) {
      setBanner({ kind: 'error', text: errors.join(' ') });
    }
  }, [setAttachmentsFor]);

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachmentsFor(currentDraftKeyRef.current, (prev) => prev.filter((a) => a.id !== id));
  }, [setAttachmentsFor]);

  const handleComposerPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void handleAddFiles(files);
      }
    },
    [handleAddFiles]
  );

  // Full-window drag-and-drop for screenshots and files (from Dolphin, Explorer, etc.)
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes('Files');

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current += 1;
      setIsDraggingFiles(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) {
        setIsDraggingFiles(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragCounterRef.current = 0;
      setIsDraggingFiles(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void handleAddFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleAddFiles]);

  /** `/btw`: side answer card; nothing is stored in the chat. Works while a turn runs. */
  const askBtw = async (sessionId: string, question: string) => {
    const id = `btw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    setBtwCards((prev) => [...prev, { id, sessionId, question }]);
    try {
      const { answer, via } = await api.askSideQuestion(sessionId, question);
      setBtwCards((prev) => prev.map((c) => (c.id === id ? { ...c, answer, via } : c)));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      setBtwCards((prev) => prev.map((c) => (c.id === id ? { ...c, error } : c)));
    }
  };

  /**
   * Runs a AgenticDeck slash command. Returns false when the composer text should stay
   * (wrong usage, or the command can't run right now).
   */
  const runSlashCommand = async (command: SlashCommandDef, args: string): Promise<boolean> => {
    const fail = (text: string) => {
      setBanner({ kind: 'error', text });
      return false;
    };
    if (running && !command.whileRunning) return fail(`/${command.name} can't run while a turn is in progress.`);
    const session = activeSession;
    const backend = activeBackend;
    switch (command.name) {
      case 'btw':
        if (!args) return fail('Usage: /btw <question>');
        if (!session) return fail('Open a chat first: /btw asks about the current chat.');
        void askBtw(session.id, args);
        return true;
      case 'mcp':
        setShowMcpModal(true);
        return true;
      case 'model': {
        if (!session) return fail('Open a chat first.');
        if (!args) {
          const el = document.getElementById(backend === 'lmstudio' ? 'model-select' : 'cli-model-select');
          if (el instanceof HTMLSelectElement) {
            el.focus();
            try {
              el.showPicker?.();
            } catch {
              // showPicker needs a user gesture in some browsers; focus is enough
            }
          }
          return true;
        }
        if (backend === 'lmstudio') {
          const lower = args.toLowerCase();
          const exact = models.find((m) => m.id.toLowerCase() === lower);
          const partial = models.filter((m) => m.id.toLowerCase().includes(lower));
          const pick = exact ?? (partial.length === 1 ? partial[0] : undefined);
          if (!pick) {
            return fail(
              partial.length > 1
                ? `"${args}" matches several models: ${partial.map((m) => m.id).join(', ')}`
                : `No local model matches "${args}".`
            );
          }
          await handleModelChange(pick.id);
          setBanner({ kind: 'success', text: `Model: ${pick.id}` });
          return true;
        }
        await handleCliModelChange(args === 'default' ? null : args);
        setBanner({ kind: 'success', text: `Model: ${args === 'default' ? 'CLI default' : args}` });
        return true;
      }
      case 'effort': {
        if (!session) return fail('Open a chat first.');
        if (!args) {
          return fail(
            `Effort is "${session.thinkingMode ?? 'default'}". Usage: /effort default|off|low|medium|high|xhigh|max`
          );
        }
        const mode = parseEffortArg(args);
        if (!mode) return fail(`Unknown effort "${args}". Use default, off, low, medium, high, xhigh or max.`);
        await handleSaveChatSettingsFor(session.id, { thinkingMode: mode });
        setBanner({
          kind: 'success',
          text:
            backend !== 'claude-code' && backend !== 'codex' && (mode === 'xhigh' || mode === 'max')
              ? `Effort: ${mode} (this agent uses high at most)`
              : `Effort: ${mode}`,
        });
        return true;
      }
      case 'compact': {
        if (!session) return fail('Open a chat first.');
        try {
          const { droppedCount } = await api.compactChat(session.id);
          setBanner({
            kind: 'success',
            text:
              droppedCount > 0
                ? `Compacted ${droppedCount} older messages into a summary.`
                : 'Nothing to compact yet: the chat is still short.',
          });
          return true;
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      }
      case 'clear':
        await handleNewChatWithText('');
        return true;
      case 'save': {
        const ws = activeWorkspace;
        if (!ws) return fail('Open a folder first: saved prompts belong to a folder.');
        const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args);
        if (!m) return fail('Usage: /save <name> [prompt text]. Without text, your last message is saved.');
        const lastUser = [...messages].reverse().find((msg) => msg.role === 'user' && msg.content.trim());
        const body = (m[2] ?? '').trim() || lastUser?.content.trim() || '';
        if (!body) return fail('Nothing to save: add the prompt text after the name.');
        try {
          const { prompt: saved } = await api.saveSavedPrompt(ws.id, m[1], body);
          setSavedPrompts((prev) => [...prev.filter((p) => p.name !== saved.name), saved].sort((a, b) => a.name.localeCompare(b.name)));
          setBanner({ kind: 'success', text: `Saved /${saved.name} in ${saved.file}.` });
          return true;
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      }
      case 'unsave': {
        const ws = activeWorkspace;
        if (!ws) return fail('Open a folder first.');
        if (!args) return fail('Usage: /unsave <name>');
        try {
          await api.deleteSavedPrompt(ws.id, args.replace(/^\//, ''));
          const { prompts } = await api.listSavedPrompts(ws.id);
          setSavedPrompts(prompts);
          return true;
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
      }
      case 'undo': {
        const last = checkpoints[0];
        if (!session || !last) return fail('No checkpoint to undo in this chat.');
        const ok = await confirmDialog('Undo the last turn? Its file changes will be restored from the checkpoint.', {
          confirmLabel: 'Undo turn',
        });
        if (!ok) return false;
        await handleRestoreCheckpoint(last);
        return true;
      }
      default:
        return false;
    }
  };

  const handleSendPrompt = async (overrideText?: string, opts?: { skipFolderCheck?: boolean }) => {
    let text = (overrideText ?? prompt).trim();
    const attachmentsToSend = overrideText !== undefined ? [] : pendingAttachments;
    // AgenticDeck's own /commands; unknown ones fall through and reach the agent as text
    const slash = overrideText === undefined ? parseSlashCommand(text, activeBackend, savedPrompts) : null;
    if (slash?.command.prompt) {
      // Saved prompt: send its filled-in text (Claude Code runs its own .claude/commands itself)
      text = savedPromptText(slash.command.prompt, slash.args, activeBackend);
    } else if (slash) {
      const key = currentDraftKey;
      if (await runSlashCommand(slash.command, slash.args)) setPromptFor(key, '');
      return;
    }
    if (!text && attachmentsToSend.length === 0) return;
    if (running) {
      // This chat is still working: queue the message; the daemon sends it when the turn ends
      if (overrideText !== undefined || !activeSessionId) return;
      const key = currentDraftKey;
      try {
        const { queued } = await api.queueTurn(activeSessionId, text, activeSession?.modelId ?? undefined, attachmentsToSend);
        setTurnQueue((prev) => (prev.some((q) => q.id === queued.id) ? prev : [...prev, queued]));
        setPromptFor(key, '');
        setAttachmentsFor(key, []);
      } catch (err) {
        setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (!activeWorkspaceId) {
      setShowAddWorkspace(true);
      return;
    }

    const sourceKey = currentDraftKey;
    // Chats or job chains are working in this repo: ask first (Send when done / Send anyway / Open as worktree chat)
    if (
      overrideText === undefined &&
      !opts?.skipFolderCheck &&
      otherWorkInRepo(sessions, workspaces, jobChains, { sessionId: activeSessionId, workspaceId: activeWorkspaceId })
    ) {
      try {
        const { turns, chains } = activeSessionId
          ? await api.repoActivityForSession(activeSessionId)
          : await api.repoActivityForWorkspace(activeWorkspaceId);
        if (turns.length > 0 || chains.length > 0) {
          setFolderBusy({
            turns,
            chains,
            text,
            attachments: attachmentsToSend,
            sessionId: activeSessionId,
            workspaceId: activeWorkspaceId,
            sourceKey,
          });
          return;
        }
      } catch {
        // Daemon unreachable: send as usual (that reports the error)
      }
    }
    setFolderBusy(null);
    let targetSessionId = activeSessionId;
    if (!targetSessionId) {
      const { session } = await api.createSession({ workspaceId: activeWorkspaceId });
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
      targetSessionId = session.id;
    }

    if (overrideText === undefined) setPromptFor(sourceKey, '');
    stickToBottomRef.current = true; // sending a message shows it
    if (attachmentsToSend.length > 0) {
      setAttachmentsFor(sourceKey, []);
    }
    setBanner(null);
    const sendingId = targetSessionId;
    setSendingIds((prev) => [...prev, sendingId]);
    try {
      await api.sendTurn(
        targetSessionId,
        text,
        activeSession?.modelId ?? undefined,
        attachmentsToSend
      );
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      // Give the unsent message back to the chat it was meant for
      setPromptFor(targetSessionId, text);
      if (attachmentsToSend.length > 0) {
        setAttachmentsFor(targetSessionId, attachmentsToSend);
      }
    } finally {
      setSendingIds((prev) => {
        const i = prev.indexOf(sendingId);
        return i < 0 ? prev : prev.filter((_, n) => n !== i);
      });
    }
  };

  /** Busy card: queue the message; the daemon sends it when the repo's chats and chains are done. */
  const handleQueueBusy = async () => {
    const card = folderBusy;
    if (!card) return;
    setFolderBusy(null);
    try {
      let sessionId = card.sessionId;
      if (!sessionId) {
        const { session } = await api.createSession({ workspaceId: card.workspaceId });
        setSessions((prev) => [session, ...prev]);
        setActiveSessionId(session.id);
        sessionId = session.id;
      }
      const { queued } = await api.queueTurn(sessionId, card.text, activeSession?.modelId ?? undefined, card.attachments, true);
      setTurnQueue((prev) => (prev.some((q) => q.id === queued.id) ? prev : [...prev, queued]));
      setPromptFor(card.sourceKey, '');
      setAttachmentsFor(card.sourceKey, []);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Busy-folder card: create an isolated worktree chat with this text in its composer. */
  const handleOpenBusyAsWorktree = () => {
    const card = folderBusy;
    if (!card) return;
    worktreeCarryRef.current = { text: card.text, attachments: card.attachments, sourceKey: card.sourceKey };
    setFolderBusy(null);
    setShowWorktreeModal(true);
  };

  const handleCancelQueued = async (item: QueuedTurn) => {
    try {
      const { removed } = await api.cancelQueuedTurn(item.id);
      setTurnQueue((prev) => prev.filter((q) => q.id !== item.id));
      // Give the text back unless something new was typed
      if (removed) setPromptFor(item.sessionId, (prev) => (prev.trim() ? prev : item.prompt));
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleAbort = async () => {
    if (!activeSessionId) return;
    const sessionId = activeSessionId;
    const { aborted } = await api.abortTurn(sessionId).catch(() => ({ aborted: false }));
    // Nothing runs there any more (stale UI): clear the live state instead of waiting for events
    if (!aborted && sessionId === activeSessionIdRef.current) applyLiveState(null);
  };

  const handleApproval = async (
    approved: boolean,
    upgradeMode?: ApprovalMode,
    rememberPermission?: boolean
  ) => {
    if (!activeSessionId || !pendingApproval) return;
    await api.resolveApproval(activeSessionId, pendingApproval.approvalId, {
      approved,
      feedback: !approved && rejectFeedback.trim() ? rejectFeedback.trim() : undefined,
      upgradeMode,
      rememberPermission,
    });
    if (upgradeMode) {
      setSessions((prev) =>
        prev.map((s) => (s.id === activeSessionId ? { ...s, approvalMode: upgradeMode } : s))
      );
    }
  };

  const handlePlanFirstChange = async (planFirst: boolean) => {
    if (activeSessionId) await handleSaveChatSettingsFor(activeSessionId, { planFirst });
  };

  /** "Plan and run" on the start screen: Plan first on, plus a request for a numbered job list. */
  const handlePlanAndRun = async () => {
    const workspaceId = activeWorkspaceId;
    if (!workspaceId) return;
    const draft = prompt;
    const draftAttachments = pendingAttachments;
    try {
      let sessionId = activeSessionId;
      if (!sessionId) {
        const { session } = await api.createSession({ workspaceId });
        setSessions((prev) => [session, ...prev]);
        setActiveSessionId(session.id);
        sessionId = session.id;
        setPromptFor(draftKey(null, workspaceId), '');
        if (draftAttachments.length > 0) {
          setAttachmentsFor(draftKey(sessionId, workspaceId), draftAttachments);
          setAttachmentsFor(draftKey(null, workspaceId), []);
        }
      }
      const text = planAndRunPrompt(draft);
      setPromptFor(draftKey(sessionId, workspaceId), text);
      await handleSaveChatSettingsFor(sessionId, { planFirst: true });
      requestAnimationFrame(() => {
        const el = composerRef.current;
        if (!el) return;
        el.focus();
        const at = text.indexOf('\n');
        const pos = at >= 0 ? at : text.length;
        el.setSelectionRange(pos, pos);
        el.scrollTop = 0;
      });
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** "Approve plan": the daemon turns the switch off and starts the implementing turn (optionally handing over). */
  const handleApprovePlan = async (override?: PlanApproveOverride) => {
    const sessionId = activeSessionId;
    if (!sessionId) return;
    stickToBottomRef.current = true;
    setBanner(null);
    setSendingIds((prev) => [...prev, sessionId]);
    try {
      const res = await api.approvePlan(
        sessionId,
        override ?? (activeSession?.modelId ?? undefined)
      );
      if (res.session) {
        setSessions((prev) => prev.map((s) => (s.id === res.session!.id ? res.session! : s)));
      }
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSendingIds((prev) => {
        const i = prev.indexOf(sessionId);
        return i < 0 ? prev : prev.filter((_, n) => n !== i);
      });
    }
  };

  const handleModeChange = async (mode: ApprovalMode) => {
    if (!activeSessionId) return;
    const { session } = await api.updateSession(activeSessionId, { approvalMode: mode });
    setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
  };

  const handleModelChange = async (modelId: string) => {
    if (!activeSessionId) return;
    const { session } = await api.updateSession(activeSessionId, { modelId: modelId || null });
    setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
    // Built-in engine: start loading right away (like LM Studio's JIT load) so the first message is quick
    const picked = models.find((m) => m.id === modelId);
    if (isNative && picked && picked.state !== 'loaded') {
      setNativeLoading(modelId);
      try {
        await api.nativeLoad(modelId);
        await refreshModels();
      } catch (err) {
        setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      } finally {
        setNativeLoading(null);
      }
    }
  };

  const handleCliModelChange = async (model: string | null) => {
    if (!activeSessionId || !activeSession) return;
    const patch =
      activeSession.backend === 'antigravity'
        ? { antigravityModel: model }
        : activeSession.backend === 'codex'
          ? { codexModel: model }
          : { claudeModel: model };
    const { session } = await api.updateSession(activeSessionId, patch);
    setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
  };

  const [chatSettingsSessionId, setChatSettingsSessionId] = useState<string | null>(null);
  const chatSettingsSession = sessions.find((s) => s.id === chatSettingsSessionId) ?? null;

  const handleSaveChatSettings = async (patch: Parameters<typeof api.updateSession>[1]) => {
    if (!chatSettingsSessionId) return;
    await handleSaveChatSettingsFor(chatSettingsSessionId, patch);
  };

  const handleSaveChatSettingsFor = async (sessionId: string, patch: Parameters<typeof api.updateSession>[1]) => {
    try {
      const { session } = await api.updateSession(sessionId, patch);
      setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, ...session } : s)));
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [chatUndoStack, setChatUndoStack] = useState<ChatUndoEntry[]>([]);
  const [chatUndoBusy, setChatUndoBusy] = useState(false);

  const startRenameSession = (sess: Session) => {
    setEditingSessionId(sess.id);
    setEditingTitle(sess.title);
  };

  const commitRenameSession = async () => {
    const id = editingSessionId;
    const title = editingTitle.trim();
    setEditingSessionId(null);
    const previousTitle = sessions.find((s) => s.id === id)?.title;
    if (!id || !title || title === previousTitle) return;
    try {
      const { session } = await api.updateSession(id, { title });
      setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, ...session } : s)));
      if (previousTitle !== undefined) {
        setChatUndoStack((prev) =>
          pushChatUndo(prev, { type: 'rename_session', sessionId: id, previousTitle, newTitle: title })
        );
      }
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');

  /** An empty name goes back to the repo/folder name. */
  const commitRenameGroup = async (currentLabel: string) => {
    const id = editingGroupId;
    const name = editingGroupName.trim();
    setEditingGroupId(null);
    if (!id || name === currentLabel) return;
    const previousDisplayName = workspaces.find((w) => w.id === id)?.displayName ?? null;
    try {
      const { workspace } = await api.renameWorkspace(id, name || null);
      setWorkspaces((prev) =>
        prev.map((w) => (w.id === id ? { ...w, displayName: workspace.displayName } : w))
      );
      setChatUndoStack((prev) =>
        pushChatUndo(prev, {
          type: 'rename_workspace',
          workspaceId: id,
          previousDisplayName,
          newDisplayName: workspace.displayName ?? null,
        })
      );
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleBackendChange = async (backend: SessionBackend) => {
    if (running) return;
    // A chat already worked on by another agent: ask before switching (avoids accidental clicks)
    if (activeSession && backend !== activeSession.backend && messages.length > 0) {
      setHandoverTarget(backend);
      return;
    }
    await switchBackend(backend);
  };

  /** Switches the chat to another agent and puts the handover prompt in the composer for review. */
  const handOverTo = async (backend: SessionBackend) => {
    setHandoverTarget(null);
    try {
      await switchBackend(backend);
      setPrompt((prev) => withHandoffPrompt(prev));
      requestAnimationFrame(() => {
        const el = composerRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleContinueInTerminal = async () => {
    if (!activeSessionId || running || handoffBusy) return;
    setHandoffBusy(true);
    try {
      const { handoff } = await api.continueInTerminal(activeSessionId);
      if (activeSessionIdRef.current === handoff.sessionId) setTerminalHandoff(handoff);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setHandoffBusy(false);
    }
  };

  const handleAuditExport = async (action: () => Promise<void>, done?: string) => {
    try {
      await action();
      if (done) setBanner({ kind: 'success', text: done });
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleReturnToChat = async () => {
    if (!activeSessionId || handoffBusy) return;
    const sessionId = activeSessionId;
    setHandoffBusy(true);
    try {
      const { note } = await api.returnFromTerminal(sessionId);
      setBanner({ kind: 'success', text: note });
      if (activeSessionIdRef.current === sessionId) {
        setTerminalHandoff(null);
        await loadSessionDetail(sessionId);
      }
      void refreshSessionList();
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setHandoffBusy(false);
    }
  };

  const switchBackend = async (backend: SessionBackend) => {
    if (!activeSessionId) {
      if (!activeWorkspaceId) return;
      const { session } = await api.createSession({ workspaceId: activeWorkspaceId, backend });
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
      if (backend === 'claude-code') void refreshClaudeStatus();
      else if (backend === 'antigravity') void refreshAntigravityStatus();
      else if (backend === 'codex') void refreshCodexStatus();
      return;
    }
    const { session } = await api.updateSession(activeSessionId, { backend });
    setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
    if (backend === 'claude-code') {
      void refreshClaudeStatus();
    } else if (backend === 'antigravity') {
      void refreshAntigravityStatus();
    } else if (backend === 'codex') {
      void refreshCodexStatus();
        }
  };

  const handleToggleSessionMcp = async (serverId: string, enabled: boolean) => {
    if (!activeSessionId || !activeSession) return;
    const current = new Set(activeSession.enabledMcpServers ?? []);
    if (enabled) current.add(serverId);
    else current.delete(serverId);
    const { session } = await api.updateSession(activeSessionId, {
      enabledMcpServers: Array.from(current),
    });
    setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
  };

  // "Test in browser" (preview drawer): turn on Playwright MCP for this chat, then start the testing turn
  const handleTestInBrowser = async (target: { url: string; command: string }) => {
    const server = mcpServers.find((s) => s.config.name.toLowerCase() === PLAYWRIGHT_SERVER_NAME);
    const text = buildBrowserTestPrompt({ ...target, hasPlaywright: Boolean(server) });
    if (running || !activeSessionId) {
      setPrompt(text);
      return;
    }
    if (server && !(activeSession?.enabledMcpServers ?? []).includes(server.config.id)) {
      try {
        await handleToggleSessionMcp(server.config.id, true);
      } catch {
        // The CLI agents load it from their own config anyway
      }
    }
    await handleSendPrompt(text);
  };

  // ---- Message actions (copy is handled inside ChatMessage) ----
  const handleDeleteMessage = async (msg: StoredMessage) => {
    if (!activeSessionId || running) return;
    const what = msg.role === 'user' ? 'this message and its response' : 'this response';
    if (!(await confirmDialog(`Delete ${what}?`, { confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api.deleteMessage(activeSessionId, msg.id);
      setMessages((prev) =>
        prev.filter(
          (m) => !(m.turnId === msg.turnId && (msg.role === 'user' || m.role !== 'user'))
        )
      );
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Edit (user message, with new text) or retry (assistant message): history from that turn is replaced. */
  const handleRerunMessage = async (msg: StoredMessage, editedPrompt?: string) => {
    if (!activeSessionId || running) return;
    const turnUser =
      msg.role === 'user' ? msg : messages.find((m) => m.turnId === msg.turnId && m.role === 'user');
    try {
      const cutIdx = turnUser ? messages.findIndex((m) => m.id === turnUser.id) : -1;
      if (cutIdx >= 0) setMessages((prev) => prev.slice(0, cutIdx));
      await api.rerunFromMessage(activeSessionId, msg.id, editedPrompt);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      if (activeSessionId) {
        const data = await api.getSessionMessages(activeSessionId).catch(() => null);
        if (data) setMessages(data.messages);
      }
    }
  };

  const handleRestoreCheckpoint = async (cp: CheckpointInfo) => {
    if (!activeSessionId) return;
    try {
      const res = await api.restoreCheckpoint(activeSessionId, cp.id);
      setBanner({
        kind: 'success',
        text: `Restored checkpoint (${res.restoredFiles} files restored, ${res.removedFiles} removed).`,
      });
      if (activeWorkspaceId) await refreshGitStatus(activeWorkspaceId);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveSettings = async (patch: Partial<AppSettings>) => {
    const updated = await api.updateSettings(patch);
    setSettings(updated);
    await refreshModels();
    await refreshGitHubAuth();
  };

  const handlePickRuleset = async (rulesetId: string | null) => {
    if (!activeWorkspaceId) return;
    try {
      const updated = await api.updateSettings({
        workspaceRulesetIds: withWorkspaceRuleset(settings.workspaceRulesetIds, activeWorkspaceId, rulesetId),
      });
      setSettings(updated);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Dictated text goes in at the cursor; it is never sent automatically. */
  const insertDictatedText = (dictated: string) => {
    const el = composerRef.current;
    const caret = el && document.activeElement === el ? el.selectionStart ?? caretPos : caretPos;
    const next = insertDictation(prompt, caret, dictated);
    setPrompt(next.text);
    setCaretPos(next.caret);
    requestAnimationFrame(() => {
      const box = composerRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(next.caret, next.caret);
    });
  };

  const insertIntoComposer = (text: string, cursorMarker?: string) => {
    setPrompt((prev) => (prev.trim() ? `${text}\n\n${prev}` : text));
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      const idx = cursorMarker ? text.indexOf(cursorMarker) : -1;
      const pos = idx >= 0 ? idx + (cursorMarker?.length ?? 0) : 0;
      el.setSelectionRange(pos, pos);
      el.scrollTop = 0;
    });
  };

  const handleCreateWorktreeChat = async (branchName: string, title?: string) => {
    if (!activeWorkspaceId) return;
    const defaultModel =
      activeSession?.modelId ??
      models.find((m) => m.state === 'loaded')?.id ??
      models[0]?.id ??
      null;
    const { session } = await api.createSession({
      workspaceId: activeWorkspaceId,
      title,
      backend: activeSession?.backend ?? 'lmstudio',
      modelId: defaultModel,
      approvalMode: activeSession?.approvalMode ?? 'ask',
      enabledMcpServers: activeSession?.enabledMcpServers ?? [],
      isolatedWorktree: true,
      branchName: branchName || undefined,
    });
    setSessions((prev) => [session, ...prev]);
    setActiveSessionId(session.id);
    // Opened from the busy-folder card: move the unsent text into the new chat
    const carry = worktreeCarryRef.current;
    worktreeCarryRef.current = null;
    if (carry) {
      setPromptFor(session.id, carry.text);
      if (carry.attachments.length > 0) setAttachmentsFor(session.id, carry.attachments);
      setPromptFor(carry.sourceKey, '');
      setAttachmentsFor(carry.sourceKey, []);
    }
  };

  // Map turnId -> checkpoint so the last assistant message of a turn can offer "Undo turn"
  const checkpointByTurn = useMemo(() => {
    const map = new Map<string, CheckpointInfo>();
    for (const cp of checkpoints) {
      if (!map.has(cp.turnId)) map.set(cp.turnId, cp);
    }
    return map;
  }, [checkpoints]);

  // Plan chats: "Save as plan" under the reply with the plan, "Review jobs" under a job list
  const planChat = usePlanChat(activeSession?.id, running, messages.length);
  const planReplyTurnId = planChat?.draft ? messages.find((m) => m.id === planChat.draft!.messageId)?.turnId : undefined;
  const handleReviewJobs = async (jobList: { sessionId: string; messageId: string }) => {
    const source = sessions.find((s) => s.id === jobList.sessionId);
    if (!source) throw new Error('The job-list chat is not available any more.');
    const data = await api.getSessionMessages(source.id);
    const turnId = data.messages.find((m) => m.id === jobList.messageId)?.turnId;
    // The same text "Run as chain" under the reply reads
    const text = data.messages
      .filter((m) => m.turnId === turnId && m.role === 'assistant' && m.content.trim())
      .map((m) => m.content.trim())
      .join('\n\n');
    const jobs = parseJobBlocks(text);
    if (jobs.length === 0) throw new Error('That reply has no readable job list any more.');
    setChainDialog({ jobs, source });
  };
  const usageByTurn = useMemo(() => new Map(turnUsage.map((u) => [u.turnId, u])), [turnUsage]);
  const chatUsageTotal = useMemo(() => (turnUsage.length > 0 ? sumTurnUsage(turnUsage) : null), [turnUsage]);
  const lastTurnUsage = turnUsage.length > 0 ? turnUsage[turnUsage.length - 1] : null;
  const openActivityWindow = (tab: ActivityTab) => {
    // The phone's slide-in sidebar would cover the window
    setMobileSidebarOpen(false);
    setActivityTab(tab);
  };
  // A plan badge was clicked somewhere
  useEffect(() => onOpenPlanRequest(() => openActivityWindow('plans')), []);
  const runningChatCount = sessions.filter((s) => s.running).length;
  const waitingChatCount = sessions.filter((s) => s.running && s.waitingForApproval).length;

  const lastAssistantIdByTurn = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of messages) {
      if (m.role === 'assistant') map.set(m.turnId, m.id);
    }
    return map;
  }, [messages]);

  const failureByMessage = useMemo(() => failuresByMessage(messages, turnFailures), [messages, turnFailures]);

  // Copy text for a reply = all assistant text produced in that turn
  const assistantTextByTurn = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const m of messages) {
      if (m.role === 'assistant' && m.content.trim()) {
        const arr = map.get(m.turnId) ?? [];
        arr.push(m.content.trim());
        map.set(m.turnId, arr);
      }
    }
    return map;
  }, [messages]);

  const toolCallById = useMemo(() => {
    const map = new Map<string, ToolCall>();
    for (const m of messages) {
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          map.set(tc.id, tc);
        }
      }
    }
    return map;
  }, [messages]);

  const selectedModelId =
    activeSession?.modelId ??
    models.find((m) => m.state === 'loaded')?.id ??
    models[0]?.id ??
    '';

  const activeBackend: SessionBackend = activeSession?.backend ?? 'lmstudio';

  // Slash-command menu: shown while a command name is typed, hidden after Esc until the text changes
  const agentCommandsKey = `${activeWorkspace?.id ?? ''}:${activeBackend}`;
  const slashMenuItems =
    slashDismissedFor === prompt
      ? []
      : slashSuggestions(
          prompt,
          activeBackend,
          savedPrompts,
          agentCommands.key === agentCommandsKey ? agentCommands.commands : []
        );
  const activeBtwCards = btwCards.filter((c) => c.sessionId === activeSessionId);
  // @ mention picker: shown while an `@query` ends at the caret (and no / menu is open)
  const mentionQuery =
    slashMenuItems.length === 0 && mentionDismissedFor !== prompt ? activeMentionQuery(prompt, caretPos) : null;
  const mentionWorkspaceId = activeWorkspace?.id ?? null;
  // Reload saved prompts when the folder changes and each time a / command starts being typed
  const slashStarted = prompt.startsWith('/') && !/\s/.test(prompt);
  useEffect(() => {
    if (!mentionWorkspaceId) {
      setSavedPrompts([]);
      return;
    }
    if (prompt !== '' && !slashStarted) return;
    let cancelled = false;
    api
      .listSavedPrompts(mentionWorkspaceId)
      .then((r) => !cancelled && setSavedPrompts(r.prompts))
      .catch(() => !cancelled && setSavedPrompts([]));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionWorkspaceId, slashStarted]);
  // Same for the selected agent's own commands, also when the agent changes
  useEffect(() => {
    if (!mentionWorkspaceId || !slashStarted) return;
    let cancelled = false;
    api
      .listAgentCommands(mentionWorkspaceId, activeBackend)
      .then((r) => !cancelled && setAgentCommands({ key: agentCommandsKey, commands: r.commands }))
      .catch(() => !cancelled && setAgentCommands({ key: agentCommandsKey, commands: [] }));
    return () => {
      cancelled = true;
    };
  }, [mentionWorkspaceId, activeBackend, agentCommandsKey, slashStarted]);
  useEffect(() => {
    if (!mentionQuery || !mentionWorkspaceId) {
      setMentionEntries([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .mentionSuggestions(mentionWorkspaceId, mentionQuery.query, activeSessionId)
        .then((r) => !cancelled && setMentionEntries(r.entries))
        .catch(() => !cancelled && setMentionEntries([]));
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionQuery?.query, mentionQuery?.start, mentionWorkspaceId, activeSessionId]);
  const mentionMenuItems = mentionQuery ? mentionEntries : [];
  const pickMention = (entry: MentionEntry) => {
    if (!mentionQuery) return;
    const next = applyMention(prompt, mentionQuery.start, caretPos, entry.value);
    setPrompt(next.text);
    setCaretPos(next.caret);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };
  const pickSlashCommand = (cmd: SlashCommandDef) => {
    setSlashIndex(0);
    if (cmd.args || cmd.prompt || cmd.agent) {
      // Takes an argument: complete the name and let the user type it (Enter with none still runs it)
      setPrompt(`/${cmd.name} `);
      composerRef.current?.focus();
      return;
    }
    const key = currentDraftKey;
    void runSlashCommand(cmd, '').then((done) => {
      if (done) setPromptFor(key, '');
    });
  };
  const activeMcpCount = (activeSession?.enabledMcpServers ?? []).length;
  const connectedMcpCount = mcpServers.filter((s) => s.connected).length;

  const currentWorkspaceSessions = useMemo(
    () =>
      sortSessionsForSidebar(
        activeWorkspaceId ? sessions.filter((s) => s.workspaceId === activeWorkspaceId) : sessions
      ),
    [sessions, activeWorkspaceId]
  );

  const repoSessionGroups = useMemo(() => {
    const byWsId = new Map<string, Session[]>();
    for (const sess of sessions) {
      const list = byWsId.get(sess.workspaceId) ?? [];
      list.push(sess);
      byWsId.set(sess.workspaceId, list);
    }
    return workspaces
      .map((ws) => ({
        workspace: ws,
        label: ws.displayName || ws.repoFullName || ws.name,
        isGitRepo: Boolean(ws.repoFullName || ws.gitBranch),
        sessions: sortSessionsForSidebar(byWsId.get(ws.id) ?? []),
      }))
      .sort((a, b) => (a.workspace.sortOrder ?? 0) - (b.workspace.sortOrder ?? 0));
  }, [workspaces, sessions]);

  // Sidebar groups keep their place; the user drags a group header to move it
  const [draggedGroupId, setDraggedGroupId] = useState<string | null>(null);
  const [groupDrop, setGroupDrop] = useState<{ id: string; after: boolean } | null>(null);

  const endGroupDrag = () => {
    setDraggedGroupId(null);
    setGroupDrop(null);
  };

  const dropGroup = async (targetId: string, after: boolean) => {
    const moved = draggedGroupId;
    endGroupDrag();
    if (!moved || moved === targetId) return;
    const previousOrder = repoSessionGroups.map((g) => g.workspace.id);
    const ids = previousOrder.filter((id) => id !== moved);
    ids.splice(ids.indexOf(targetId) + (after ? 1 : 0), 0, moved);
    setWorkspaces((prev) => prev.map((w) => ({ ...w, sortOrder: ids.indexOf(w.id) })));
    try {
      await api.reorderWorkspaces(ids);
      setChatUndoStack((prev) => pushChatUndo(prev, { type: 'reorder_workspaces', previousOrder }));
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      await refreshWorkspaces();
    }
  };

  // Chats inside a group stay fixed too; drag a chat (or main chat + its attached chain) to move it
  const [draggedChat, setDraggedChat] = useState<{ key: string; workspaceId: string } | null>(null);
  const [chatDrop, setChatDrop] = useState<{ key: string; workspaceId: string; after: boolean } | null>(null);

  const endChatDrag = () => {
    setDraggedChat(null);
    setChatDrop(null);
  };

  const dropChat = async (
    items: SidebarItem[],
    workspaceId: string,
    targetKey: string,
    after: boolean
  ) => {
    const moved = draggedChat;
    endChatDrag();
    if (!moved || moved.workspaceId !== workspaceId) return;
    const previousOrder = sessions
      .filter((s) => s.workspaceId === workspaceId)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
      .map((s) => s.id);
    const orderedIds = reorderSidebarSessionIds(items, moved.key, targetKey, after);
    if (!orderedIds || orderedIds.length === 0) return;
    const orderMap = new Map(orderedIds.map((id, i) => [id, i]));
    setSessions((prev) =>
      prev.map((s) => (orderMap.has(s.id) ? { ...s, sortOrder: orderMap.get(s.id)! } : s))
    );
    try {
      await api.reorderSessions(orderedIds);
      setChatUndoStack((prev) =>
        pushChatUndo(prev, { type: 'reorder_sessions', workspaceId, previousOrder })
      );
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      await refreshSessionList();
    }
  };

  const handleUndoChatAction = useCallback(async () => {
    if (chatUndoBusy) return;
    const { entry, rest } = popChatUndo(chatUndoStack);
    if (!entry) return;
    setChatUndoStack(rest);
    setChatUndoBusy(true);
    try {
      switch (entry.type) {
        case 'rename_session': {
          const { session } = await api.updateSession(entry.sessionId, { title: entry.previousTitle });
          setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, ...session } : s)));
          break;
        }
        case 'delete_session': {
          const { session } = await api.restoreSession(entry.sessionId);
          await loadSessions(activeWorkspaceId, entry.wasActive ? session.id : activeSessionId);
          break;
        }
        case 'rename_workspace': {
          const { workspace } = await api.renameWorkspace(entry.workspaceId, entry.previousDisplayName);
          setWorkspaces((prev) =>
            prev.map((w) => (w.id === entry.workspaceId ? { ...w, displayName: workspace.displayName } : w))
          );
          break;
        }
        case 'reorder_sessions': {
          const orderMap = new Map(entry.previousOrder.map((id, i) => [id, i]));
          setSessions((prev) =>
            prev.map((s) => (orderMap.has(s.id) ? { ...s, sortOrder: orderMap.get(s.id)! } : s))
          );
          await api.reorderSessions(entry.previousOrder);
          break;
        }
        case 'reorder_workspaces': {
          setWorkspaces((prev) =>
            prev.map((w) => {
              const idx = entry.previousOrder.indexOf(w.id);
              return idx >= 0 ? { ...w, sortOrder: idx } : w;
            })
          );
          await api.reorderWorkspaces(entry.previousOrder);
          break;
        }
      }
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
      await refreshSessionList();
      await refreshWorkspaces();
    } finally {
      setChatUndoBusy(false);
    }
  }, [activeSessionId, activeWorkspaceId, chatUndoBusy, chatUndoStack, loadSessions, refreshSessionList, refreshWorkspaces]);

  // Ctrl+Z / Cmd+Z undoes the last sidebar chat action (skipped inside text inputs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== 'z') return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (chatUndoStack.length === 0 || chatUndoBusy) return;
      e.preventDefault();
      void handleUndoChatAction();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chatUndoBusy, chatUndoStack.length, handleUndoChatAction]);

  const isAfterMiddle = (e: React.DragEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY > rect.top + rect.height / 2;
  };

  // Clicking a group's name copies its folder path ("Path copied" toast); a drag doesn't
  const groupNamePointer = useRef<{ x: number; y: number } | null>(null);
  const [copyToast, setCopyToast] = useState<string | null>(null);
  const copyToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGroupPath = async (folder: string) => {
    const ok = await copyTextToClipboard(folder);
    setCopyToast(ok ? 'Path copied' : "Couldn't copy the path");
    if (copyToastTimer.current) clearTimeout(copyToastTimer.current);
    copyToastTimer.current = setTimeout(() => setCopyToast(null), 1600);
  };

  // Chat sync (dev-docs/CHAT_SYNC.md): per-group status dot, sync buttons and a result toast
  const [chatSyncStatuses, setChatSyncStatuses] = useState<Record<string, ChatSyncStatusInfo | null>>({});
  const [chatSyncBusy, setChatSyncBusy] = useState<Record<string, boolean>>({});
  const chatSyncBusyRef = useRef<Record<string, boolean>>({});
  const [chatSyncToast, setChatSyncToast] = useState<ChatSyncToast | null>(null);
  const chatSyncToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspaceIdsKey = workspaces.map((w) => w.id).join(',');

  const refreshChatSyncStatuses = useCallback(async (ids: string[]) => {
    const entries = await Promise.all(
      ids.map(async (id) => [id, await api.chatSyncStatus(id).catch(() => null)] as const)
    );
    setChatSyncStatuses((prev) => {
      const next = { ...prev };
      for (const [id, info] of entries) next[id] = info;
      return next;
    });
  }, []);

  useEffect(() => {
    if (!workspaceIdsKey) return;
    void refreshChatSyncStatuses(workspaceIdsKey.split(','));
    // Chats change while you work: refresh the dots when the window comes back
    const onFocus = () => void refreshChatSyncStatuses(workspaceIdsKey.split(','));
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [workspaceIdsKey, refreshChatSyncStatuses]);

  const showChatSyncToast = (toast: ChatSyncToast) => {
    setChatSyncToast(toast);
    if (chatSyncToastTimer.current) clearTimeout(chatSyncToastTimer.current);
    chatSyncToastTimer.current = setTimeout(() => setChatSyncToast(null), toast.error ? 9000 : 4500);
  };

  const setSyncBusy = (key: string, busy: boolean) => {
    chatSyncBusyRef.current = { ...chatSyncBusyRef.current, [key]: busy };
    setChatSyncBusy(chatSyncBusyRef.current);
  };

  const afterChatSync = async (changedChatIds: string[]) => {
    await refreshSessionList();
    const active = activeSessionIdRef.current;
    if (active && changedChatIds.includes(active)) await loadSessionDetail(active).catch(() => {});
    void refreshChatSyncStatuses(workspaces.map((w) => w.id));
  };

  const handleSyncGroup = async (workspaceId: string) => {
    if (chatSyncBusyRef.current[workspaceId] || chatSyncBusyRef.current.all) return;
    setSyncBusy(workspaceId, true);
    try {
      const result = await api.chatSyncWorkspace(workspaceId);
      showChatSyncToast(chatSyncResultToast(result));
      await afterChatSync(result.changedChatIds);
    } catch (err) {
      const code = err instanceof ChatSyncRequestError ? err.code : 'failed';
      showChatSyncToast({ text: describeChatSyncError(code, err instanceof Error ? err.message : String(err)), error: true });
      void refreshChatSyncStatuses([workspaceId]);
    } finally {
      setSyncBusy(workspaceId, false);
    }
  };

  const handleSyncAll = async () => {
    if (chatSyncBusyRef.current.all) return;
    setSyncBusy('all', true);
    try {
      const result = await api.chatSyncAll();
      showChatSyncToast(chatSyncAllToast(result));
      await afterChatSync(result.results.flatMap((r) => r.changedChatIds));
    } catch (err) {
      const code = err instanceof ChatSyncRequestError ? err.code : 'failed';
      showChatSyncToast({ text: describeChatSyncError(code, err instanceof Error ? err.message : String(err)), error: true });
    } finally {
      setSyncBusy('all', false);
    }
  };

  const toggleRepoGroup = (wsId: string) => {
    setCollapsedRepoGroups((prev) => ({ ...prev, [wsId]: !prev[wsId] }));
  };

  const renderSessionRow = (
    sess: Session,
    options?: {
      chainPill?: JobChain | null;
      dragProps?: React.HTMLAttributes<HTMLDivElement>;
      extraClass?: string;
    }
  ) => (
    <div
      key={sess.id}
      role="button"
      tabIndex={0}
      className={`session-item${sess.id === activeSessionId ? ' active' : ''}${options?.extraClass ?? ''}`}
      onClick={() => void handleSelectSession(sess)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') void handleSelectSession(sess);
      }}
      {...options?.dragProps}
    >
      {sess.worktreeBranch && (
        <span title={`Isolated worktree: ${sess.worktreeBranch}`} className="icon-wrap">
          <GitFork size={12} />
        </span>
      )}
      {sess.backend === 'claude-code' && (
        <span className="session-backend-tag" title="Claude Code CLI session">
          CC
        </span>
      )}
      {sess.backend === 'antigravity' && (
        <span className="session-backend-tag agy" title="Antigravity CLI session">
          AG
        </span>
      )}
      {sess.backend === 'codex' && (
        <span className="session-backend-tag cx" title="Codex CLI session">
          CX
        </span>
      )}
      {editingSessionId === sess.id ? (
        <input
          autoFocus
          className="session-rename-input"
          value={editingTitle}
          maxLength={200}
          aria-label="Chat name"
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setEditingTitle(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => void commitRenameSession()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') void commitRenameSession();
            if (e.key === 'Escape') setEditingSessionId(null);
          }}
        />
      ) : (
        <span className="session-item-title" title={sess.title}>
          {sess.title}
        </span>
      )}
      {sess.originMachine && (
        <span className="chat-sync-origin" title={`Synced from ${sess.originMachine}`}>
          from {sess.originMachine}
        </span>
      )}
      {sidebarSessionStatus(sess) === 'action-required' ? (
        <span
          className="session-action-required-badge"
          title="Waiting for your permission to continue"
        >
          Action required
        </span>
      ) : sidebarSessionStatus(sess) === 'running' ? (
        <Loader2 size={13} className="session-running-spinner" />
      ) : null}
      {queuedByChat.has(sess.id) ? (
        <span
          className="session-queued-badge"
          title="A message is queued: it is sent when no other chat is running in this folder"
        >
          Queued
        </span>
      ) : sidebarSessionStatus(sess) === null && waitingChainJobForSession(jobChains, sess.id) ? (
        <span
          className="session-waiting-badge"
          title="Waiting for another chat in this folder to finish before resuming automatically"
        >
          Waiting
        </span>
      ) : null}
      <span className="session-item-actions">
        {editingSessionId !== sess.id && (
          <button
            type="button"
            className={`session-settings-btn${
              sess.systemPromptOverride ||
              sess.systemPromptPresetId ||
              sess.includeProjectInstructions === false ||
              (sess.thinkingMode && sess.thinkingMode !== 'default')
                ? ' customized'
                : ''
            }`}
            title={
              sess.systemPromptOverride ||
              sess.systemPromptPresetId ||
              sess.includeProjectInstructions === false ||
              (sess.thinkingMode && sess.thinkingMode !== 'default')
                ? 'Chat settings (customized)'
                : 'Chat settings'
            }
            aria-label="Chat settings"
            onClick={(e) => {
              e.stopPropagation();
              setChatSettingsSessionId(sess.id);
            }}
          >
            <Settings2 size={12} />
          </button>
        )}
        {editingSessionId !== sess.id && (
          <button
            type="button"
            className="session-rename-btn"
            title="Rename chat"
            aria-label="Rename chat"
            onClick={(e) => {
              e.stopPropagation();
              startRenameSession(sess);
            }}
          >
            <Pencil size={12} />
          </button>
        )}
        <button
          type="button"
          className="session-delete-btn"
          title="Delete session"
          aria-label="Delete session"
          onClick={(e) => void handleDeleteSession(e, sess.id)}
        >
          <Trash2 size={13} />
        </button>
      </span>
      {options?.chainPill && (
        <ChainPill chain={options.chainPill} onClick={() => setChainPanelId(options.chainPill!.id)} />
      )}
    </div>
  );

  /**
   * Sidebar rows of one group: each job chain is tied directly under its main chat inside a single
   * vertical-bar block, with the progress pill on the right of the main chat. Top-level chats (and
   * main-chat+chain units) stay fixed and can be dragged to reorder within their group.
   */
  const renderSessionItems = (list: Session[], workspaceId: string | null) => {
    const items = groupSidebarSessions(list, jobChains, workspaceId);

    const makeDragProps = (key: string, wsId: string, label: string, canDrag: boolean): React.HTMLAttributes<HTMLDivElement> => ({
      draggable: canDrag,
      onDragStart: (e) => {
        if (!canDrag) return;
        e.stopPropagation();
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', label);
        setDraggedChat({ key, workspaceId: wsId });
      },
      onDragEnd: (e) => {
        e.stopPropagation();
        endChatDrag();
      },
      onDragOver: (e) => {
        if (!draggedChat || draggedChat.workspaceId !== wsId) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        const after = isAfterMiddle(e);
        if (chatDrop?.key !== key || chatDrop.workspaceId !== wsId || chatDrop.after !== after) {
          setChatDrop({ key, workspaceId: wsId, after });
        }
      },
      onDrop: (e) => {
        if (!draggedChat || draggedChat.workspaceId !== wsId) return;
        e.preventDefault();
        e.stopPropagation();
        void dropChat(items, wsId, key, isAfterMiddle(e));
      },
    });

    const dropClass = (key: string, wsId: string) =>
      `${draggedChat?.key === key && draggedChat.workspaceId === wsId ? ' dragging' : ''}${
        chatDrop?.key === key && chatDrop.workspaceId === wsId && draggedChat?.key !== key
          ? chatDrop.after
            ? ' drop-after'
            : ' drop-before'
          : ''
      }`;

    const renderChainBranch = (chain: JobChain, childSessions: Session[], showHeadPill: boolean) => {
      const chainCollapsed = collapsedChains.includes(chain.id);
      const heldBack = heldBackJob(chain);
      // Its chat is only created when it starts; a resumed job's own row already shows the wait
      const chatlessJob = heldBack && !childSessions.some((s) => s.id === heldBack.sessionId) ? heldBack : null;
      return (
        <div key={chain.id} className={`chain-branch${chainCollapsed ? ' collapsed' : ''}`}>
          <div
            className="chain-group-head"
            role="button"
            tabIndex={0}
            aria-expanded={!chainCollapsed}
            title={`Job chain: ${chain.title} (click to ${chainCollapsed ? 'show' : 'hide'} its chats)`}
            onClick={() => toggleChainCollapsed(chain.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleChainCollapsed(chain.id);
              }
            }}
          >
            {chainCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            <ListOrdered size={12} />
            <span className="chain-group-name">
              <span className="chain-group-title">{chain.title}</span>
              <PlanBadge link={chain.planLink} workspaceId={chain.workspaceId} />
            </span>
            {chainCollapsed && childSessions.length > 0 && (
              <span className="chain-group-count" title={`${childSessions.length} hidden chats`}>
                {childSessions.length}
              </span>
            )}
            <button
              type="button"
              className="chain-delete-btn"
              title="Delete job chain"
              aria-label="Delete job chain"
              onClick={(e) => {
                e.stopPropagation();
                setDeleteChainTarget({ chain, childCount: childSessions.length });
              }}
            >
              <Trash2 size={12} />
            </button>
            {showHeadPill && <ChainPill chain={chain} onClick={() => setChainPanelId(chain.id)} />}
          </div>
          {!chainCollapsed && (childSessions.length > 0 || chatlessJob) && (
            <div className="chain-group-items">
              {childSessions.map((s) => renderSessionRow(s))}
              {chatlessJob && (
                <button
                  type="button"
                  className="chain-held-job"
                  title={`"${chatlessJob.title}" has no chat yet: it starts when the other chat working in this folder finishes (open the chain panel)`}
                  onClick={() => setChainPanelId(chain.id)}
                >
                  <Clock size={12} aria-hidden="true" />
                  <span>Starts when another chat finishes</span>
                </button>
              )}
            </div>
          )}
        </div>
      );
    };

    return items.map((item) => {
      const key = sidebarItemKey(item);
      if (item.kind === 'session') {
        const wsId = item.session.workspaceId;
        if (item.chains.length === 0) {
          return renderSessionRow(item.session, {
            dragProps: makeDragProps(key, wsId, item.session.title, editingSessionId !== item.session.id),
            extraClass: dropClass(key, wsId),
          });
        }
        const editingInside =
          editingSessionId === item.session.id ||
          item.chains.some((c) => c.sessions.some((s) => s.id === editingSessionId));
        return (
          <div
            key={item.session.id}
            className={`chain-group${dropClass(key, wsId)}`}
            {...makeDragProps(key, wsId, item.session.title, !editingInside)}
          >
            {renderSessionRow(item.session, { chainPill: primaryAttachedChain(item.chains) })}
            {item.chains.map((attached) =>
              renderChainBranch(attached.chain, attached.sessions, item.chains.length > 1)
            )}
          </div>
        );
      }
      // Fallback for a standalone chain whose source chat was deleted or absent
      const wsId = item.chain.workspaceId;
      const editingInside = item.sessions.some((s) => s.id === editingSessionId);
      const canDrag = item.sessions.length > 0 && !editingInside;
      return (
        <div
          key={item.chain.id}
          className={`chain-group${dropClass(key, wsId)}`}
          {...makeDragProps(key, wsId, item.chain.title, canDrag)}
        >
          {renderChainBranch(item.chain, item.sessions, true)}
        </div>
      );
    });
  };

  const showOnboarding = shouldShowOnboarding({
    dismissed: onboardingDismissed,
    workspaceCount: workspaces.length,
    sessionCount: sessions.length,
    hasActiveSessionMessages: messages.length > 0,
  });

  useEffect(() => {
    if (!showOnboarding || onboardingStatus) return;
    let cancelled = false;
    void api
      .getOnboardingStatus()
      .then((status) => {
        if (!cancelled) setOnboardingStatus(status);
      })
      .catch(() => {
        // Leave existing empty-state visible if status endpoint fails.
      });
    return () => {
      cancelled = true;
    };
  }, [showOnboarding, onboardingStatus]);

  const handleDismissOnboarding = () => {
    setOnboardingDismissed(true);
    try {
      localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage errors (private mode / quota).
    }
  };

  const handleOnboardingSelectCloud = async (provider: CliAuthProvider) => {
    if (activeSession) {
      await handleBackendChange(provider);
      return;
    }
    try {
      const { workspace } = await api.openDefaultWorkspace();
      if (!workspaces.some((w) => w.id === workspace.id)) await refreshWorkspaces();
      setActiveWorkspaceId(workspace.id);
      void refreshGitStatus(workspace.id);
      const { session } = await api.createSession({
        workspaceId: workspace.id,
        backend: provider,
        modelId: null,
        approvalMode: 'ask',
        enabledMcpServers: [],
      });
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
    } catch (err) {
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const waitForNativeJob = async (jobId: string, label: string) => {
    for (;;) {
      const status = await api.nativeStatus();
      const job = status.jobs.find((j) => j.id === jobId);
      if (!job) throw new Error(`${label} job disappeared.`);
      if (job.status === 'done') return;
      if (job.status === 'error') throw new Error(job.error || `${label} failed.`);
      if (job.status === 'cancelled') throw new Error(`${label} was cancelled.`);
      const pct =
        job.total && job.total > 0 && typeof job.received === 'number'
          ? ` (${Math.min(100, Math.round((job.received / job.total) * 100))}%)`
          : '';
      setOnboardingProgress(`${job.message || label}${pct}`);
      await new Promise((r) => setTimeout(r, 700));
    }
  };

  const handleSetupLocalStarter = async () => {
    if (onboardingBusy || !onboardingStatus) return;
    setOnboardingBusy(true);
    setOnboardingProgress('Preparing local setup…');
    try {
      if (onboardingStatus.native.engines.length === 0) {
        const variant = onboardingStatus.native.recommendedVariant;
        setOnboardingProgress(`Installing built-in engine (${variant})…`);
        const { job } = await api.nativeInstallEngine(variant);
        await waitForNativeJob(job.id, 'Engine install');
      }

      const rec = onboardingStatus.recommendation.model;
      setOnboardingProgress(`Downloading ${rec.label}…`);
      const { job: dlJob } = await api.hfDownload(rec.repo, rec.filename);
      await waitForNativeJob(dlJob.id, `Downloading ${rec.label}`);

      if (settings.localProvider !== 'native') {
        await api.updateSettings({ localProvider: 'native' });
      }
      const [nextStatus, listed] = await Promise.all([
        api.getOnboardingStatus(),
        api.listModels().catch(() => ({ connected: false, models: [] as ModelInfo[] })),
      ]);
      setOnboardingStatus(nextStatus);
      setModels(listed.models);
      setLmConnected(listed.connected);

      const starterModel =
        listed.models.find((m) => m.id.toLowerCase().includes(rec.id.split('-')[0].toLowerCase())) ??
        listed.models[0];
      if (!activeSession) {
        const { workspace } = await api.openDefaultWorkspace();
        if (!workspaces.some((w) => w.id === workspace.id)) await refreshWorkspaces();
        setActiveWorkspaceId(workspace.id);
        void refreshGitStatus(workspace.id);
        const { session } = await api.createSession({
          workspaceId: workspace.id,
          backend: 'lmstudio',
          modelId: starterModel?.id ?? null,
          approvalMode: 'ask',
          enabledMcpServers: [],
        });
        setSessions((prev) => [session, ...prev]);
        setActiveSessionId(session.id);
      } else if (activeSession.backend !== 'lmstudio') {
        await handleBackendChange('lmstudio');
      }
      setOnboardingProgress(`${rec.label} is ready.`);
    } catch (err) {
      setOnboardingProgress(null);
      setBanner({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setOnboardingBusy(false);
    }
  };

  const onboardingCard =
    showOnboarding && onboardingStatus ? (
      <OnboardingCard
        summary={summarizeOnboardingReady({
          claude: onboardingStatus.providers.claude,
          antigravity: onboardingStatus.providers.antigravity,
          codex: onboardingStatus.providers.codex,
          native: { engines: onboardingStatus.native.engines },
          nativeModelCount: onboardingStatus.native.localModelCount,
        })}
        recommendation={{
          label: onboardingStatus.recommendation.model.label,
          approxBytes: onboardingStatus.recommendation.model.approxBytes,
          fit: onboardingStatus.recommendation.fit,
          reason: onboardingStatus.recommendation.reason,
        }}
        progressText={onboardingProgress}
        busy={onboardingBusy}
        onDismiss={handleDismissOnboarding}
        onOpenFolder={() => setShowAddWorkspace(true)}
        onStartDefault={() => void handleNewChat()}
        onSelectCloudCli={(provider) => void handleOnboardingSelectCloud(provider)}
        onOpenCliAuth={(provider) => setAuthModalProvider(provider)}
        onSetupLocalStarter={() => void handleSetupLocalStarter()}
      />
    ) : null;

  return (
    <div
      className={`app-shell${mobileSidebarOpen ? ' mobile-sidebar-open' : ''}`}
      style={{ '--sidebar-width': `${sidebarResize.width}px` } as React.CSSProperties}
    >
      {/* Phone layout: tap outside the slide-in sidebar to close it */}
      <div className="mobile-backdrop" onClick={() => setMobileSidebarOpen(false)} />
      {/* Left Rail */}
      <aside className="sidebar" aria-label="Workspaces and chat sessions">
        <div
          className={`sidebar-resize-handle${sidebarResize.dragging ? ' dragging' : ''}`}
          {...sidebarResize.handleProps}
        />
        <div className="sidebar-brand">
          <div className="brand-mark">
            <span className="brand-icon">
              <Terminal size={14} />
            </span>
            <span className="brand-name">AgenticDeck</span>
            <span
              className={`status-dot ${daemonOnline ? 'online' : 'error'}`}
              title={daemonOnline ? 'Daemon connected' : 'Daemon disconnected'}
            />
          </div>
          <SidebarNavControls
            canBack={canNavBack}
            canForward={canNavForward}
            backTitle={navBackTitle}
            forwardTitle={navForwardTitle}
            onBack={() => handleNavStep(-1)}
            onForward={() => handleNavStep(1)}
            alerts={bellAlerts}
            sessions={sessions}
            workspaces={workspaces}
            activeSessionId={activeSessionId}
            onSelectAlert={handleOpenAlertChat}
            onDismissAlert={(id) => setStoredAlerts((prev) => clearChatAlert(prev, id))}
            onClearAlerts={() => setStoredAlerts({})}
            updates={cliUpdateNotices(cliUpdates.state)}
            updateErrors={cliUpdates.errors}
            onUpdateAction={(provider, action) => void cliUpdates.act(provider, action)}
            appUpdateState={appUpdate.state}
            onAppUpdateInstall={() => void appUpdate.install()}
            onAppUpdateCancel={() => void appUpdate.cancel()}
            onAppUpdateDismiss={() => void appUpdate.dismiss()}
            onAppUpdateSkip={(version) => void appUpdate.skip(version)}
            onOpenAppUpdateDetails={() => {
              setSettingsTab('about');
              setShowSettings(true);
            }}
          />
        </div>

        <div className="new-chat-row">
          <div className="new-chat-split">
            <button
              type="button"
              id="btn-new-chat"
              className="new-chat-btn"
              title="New chat in the default local folder (use + on a group for a chat in that project)"
              onClick={() => void handleNewChat()}
            >
              <MessageSquarePlus size={15} />
              New Chat
            </button>
            <button
              type="button"
              id="btn-add-workspace"
              className="new-chat-btn new-chat-split-side"
              title="Open local folder"
              aria-label="Open local folder"
              onClick={() => setShowAddWorkspace(true)}
            >
              <FolderPlus size={15} />
            </button>
          </div>
          <div className="sidebar-row-actions">
            <button
              type="button"
              id="btn-activity-board"
              className={`btn-icon activity-btn${waitingChatCount > 0 ? ' waiting' : ''}`}
              title={
                runningChatCount === 0
                  ? 'Activity: no chat is running'
                  : `Activity: ${runningChatCount} running${waitingChatCount > 0 ? `, ${waitingChatCount} waiting for approval` : ''}`
              }
              aria-label="Activity"
              onClick={() => openActivityWindow('activity')}
            >
              <ActivityIcon size={15} />
              {runningChatCount > 0 && <span className="activity-badge">{runningChatCount}</span>}
            </button>
            <button
              type="button"
              id="btn-dashboard"
              className="btn-icon"
              title="Dashboard"
              aria-label="Dashboard"
              onClick={() => openActivityWindow('dashboard')}
            >
              <LayoutDashboard size={15} />
            </button>
            <SidebarMoreMenu
              items={[
                {
                  id: 'btn-import-cli-history',
                  label: 'Import & resume CLI chats',
                  title: 'Import & resume local Claude Code / Antigravity / Codex CLI chats',
                  icon: <History size={14} />,
                  onSelect: () => {
                    setMobileSidebarOpen(false);
                    setShowCliHistory(true);
                  },
                },
              ]}
            />
          </div>
        </div>

        <div className="sessions-pane">

          <div className="sidebar-sessions-header">
            <span className="sidebar-chats-heading">
              <span className="sidebar-label m-0">
                Chats ({groupByRepo ? sessions.length : currentWorkspaceSessions.length})
              </span>
              <button
                type="button"
                id="btn-chat-sync-all"
                className="chat-sync-btn"
                disabled={Boolean(chatSyncBusy.all)}
                title={
                  chatSyncBusy.all
                    ? 'Syncing chats…'
                    : "Sync all: sync every group's chats with its GitHub repo (encrypted, localcode-chats branch)"
                }
                aria-label="Sync all chats"
                onClick={() => void handleSyncAll()}
              >
                {chatSyncBusy.all ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
              </button>
              <button
                type="button"
                id="btn-chat-undo"
                className="chat-sync-btn"
                disabled={chatUndoBusy || chatUndoStack.length === 0}
                title={describeChatUndo(chatUndoStack[chatUndoStack.length - 1])}
                aria-label="Undo last chat action"
                onClick={() => void handleUndoChatAction()}
              >
                {chatUndoBusy ? <Loader2 size={12} className="spin" /> : <Undo2 size={12} />}
              </button>
            </span>
            <div className="sidebar-group-toggle" role="group" aria-label="Chat grouping">
              <button
                type="button"
                id="btn-group-by-repo"
                className={groupByRepo ? 'active' : ''}
                title="Group chats by repository / workspace"
                onClick={() => setGroupByRepo(true)}
              >
                By Repo
              </button>
              <button
                type="button"
                id="btn-group-current"
                className={!groupByRepo ? 'active' : ''}
                title="Show chats for current workspace only"
                onClick={() => setGroupByRepo(false)}
              >
                Current
              </button>
            </div>
          </div>

          {workspaces.length === 0 ? (
            <p className="field-help field-help-pad">
              Open a local folder or click the Git icon to pick a GitHub repository.
            </p>
          ) : groupByRepo ? (
            repoSessionGroups.map((group) => {
              const collapsed = Boolean(collapsedRepoGroups[group.workspace.id]);
              const isActiveGroup = group.workspace.id === activeWorkspaceId;
              const isEditingGroup = group.workspace.id === editingGroupId;
              return (
                <div
                  key={group.workspace.id}
                  className={`repo-group${draggedGroupId === group.workspace.id ? ' dragging' : ''}${
                    groupDrop?.id === group.workspace.id && draggedGroupId !== group.workspace.id
                      ? groupDrop.after
                        ? ' drop-after'
                        : ' drop-before'
                      : ''
                  }`}
                  onDragOver={(e) => {
                    if (!draggedGroupId) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    const after = isAfterMiddle(e);
                    if (groupDrop?.id !== group.workspace.id || groupDrop.after !== after) {
                      setGroupDrop({ id: group.workspace.id, after });
                    }
                  }}
                  onDrop={(e) => {
                    if (!draggedGroupId) return;
                    e.preventDefault();
                    void dropGroup(group.workspace.id, isAfterMiddle(e));
                  }}
                >
                  <div
                    className={`repo-group-header${isActiveGroup ? ' active' : ''}`}
                    draggable={!isEditingGroup}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', group.label);
                      setDraggedGroupId(group.workspace.id);
                    }}
                    onDragEnd={endGroupDrag}
                  >
                    {isEditingGroup ? (
                      <input
                        autoFocus
                        className="session-rename-input"
                        value={editingGroupName}
                        maxLength={200}
                        aria-label="Group name"
                        placeholder={group.workspace.repoFullName || group.workspace.name}
                        onChange={(e) => setEditingGroupName(e.target.value)}
                        onFocus={(e) => e.currentTarget.select()}
                        onBlur={() => void commitRenameGroup(group.label)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitRenameGroup(group.label);
                          if (e.key === 'Escape') setEditingGroupId(null);
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="repo-group-toggle-btn"
                        onClick={() => toggleRepoGroup(group.workspace.id)}
                        title={`${group.label} (${group.workspace.path})\nDrag to move this group`}
                      >
                        {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        {group.isGitRepo ? <GitBranch size={12} /> : <Folder size={12} />}
                        <span
                          className="repo-group-name"
                          title={`${group.workspace.path}\nClick to copy the folder path, drag to move this group`}
                          onPointerDown={(e) => {
                            groupNamePointer.current = { x: e.clientX, y: e.clientY };
                          }}
                          onClick={(e) => {
                            // The name copies the path; the chevron and icon still fold the group
                            e.stopPropagation();
                            const start = groupNamePointer.current;
                            groupNamePointer.current = null;
                            if (draggedGroupId || (start && isPointerMove(start, e))) return;
                            void copyGroupPath(group.workspace.path);
                          }}
                        >
                          {group.label}
                        </span>
                      </button>
                    )}
                    {group.workspace.gitBranch && (
                      <span className="repo-group-branch" title={`Branch: ${group.workspace.gitBranch}`}>
                        {group.workspace.gitBranch}
                      </span>
                    )}
                    {(() => {
                      const dot = chatSyncStatusDot(chatSyncStatuses[group.workspace.id] ?? null);
                      if (!(group.workspace.id in chatSyncStatuses)) return null;
                      const busy = Boolean(chatSyncBusy[group.workspace.id] || chatSyncBusy.all);
                      const handlers = syncButtonHandlers(
                        () => void handleSyncGroup(group.workspace.id),
                        () => busy
                      );
                      return (
                        <>
                          <span
                            className={`chat-sync-dot ${dot.tone}`}
                            title={dot.label}
                            aria-label={dot.label}
                            role="img"
                          />
                          {dot.canSync && (
                            <button
                              type="button"
                              className={`chat-sync-btn repo-group-sync${busy ? ' busy' : ''}`}
                              disabled={busy}
                              title={busy ? 'Syncing chats…' : `Sync this group's chats (${dot.label})`}
                              aria-label={`Sync chats of ${group.label}`}
                              {...handlers}
                            >
                              {busy ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                            </button>
                          )}
                        </>
                      );
                    })()}
                    <span className="repo-group-count">{group.sessions.length}</span>
                    <button
                      type="button"
                      className="repo-group-add"
                      title={`New chat in ${group.label}`}
                      aria-label={`New chat in ${group.label}`}
                      onClick={() => void handleNewChat(group.workspace.id)}
                    >
                      <Plus size={12} />
                    </button>
                    {!isEditingGroup && (
                      <button
                        type="button"
                        className="repo-group-rename"
                        title="Rename group (leave empty for the original name)"
                        aria-label={`Rename group ${group.label}`}
                        onClick={() => {
                          setEditingGroupId(group.workspace.id);
                          setEditingGroupName(group.label);
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="repo-group-remove"
                      disabled={group.sessions.some((s) => s.running)}
                      title={
                        group.sessions.some((s) => s.running)
                          ? 'Stop the running chat before removing this group'
                          : group.sessions.length === 0
                            ? `Remove ${group.label} from the sidebar (folder on disk is kept)`
                            : `Remove ${group.label} and its ${group.sessions.length} chats (folder on disk is kept)`
                      }
                      aria-label={`Remove ${group.label} from sidebar`}
                      onClick={() =>
                        void handleRemoveWorkspace(group.workspace, group.label, group.sessions.length)
                      }
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                  {!collapsed && (
                    <div className="repo-group-items">
                      {group.sessions.length === 0 ? (
                        <div className="field-help field-help-xs">
                          No chats yet
                        </div>
                      ) : (
                        renderSessionItems(group.sessions, group.workspace.id)
                      )}
                    </div>
                  )}
                </div>
              );
            })
          ) : currentWorkspaceSessions.length === 0 ? (
            <p className="field-help field-help-pad">
              Start a new chat in this workspace.
            </p>
          ) : (
            renderSessionItems(currentWorkspaceSessions, activeWorkspaceId)
          )}
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            id="btn-github-auth"
            className="footer-btn footer-btn-account"
            title={
              githubAuth.connected && githubAuth.user
                ? `GitHub account: @${githubAuth.user.login}`
                : githubAuth.locked
                  ? lockedLoginText('GitHub', inGamingMode()).detail
                  : 'Connect GitHub account'
            }
            onClick={() => setShowGitHubModal(true)}
          >
            <span className="footer-btn-left">
              {githubAuth.connected && githubAuth.user?.avatarUrl ? (
                <img src={githubAuth.user.avatarUrl} alt="" className="avatar-xs" />
              ) : (
                <Github size={14} />
              )}
              <span className="truncate">
                {githubAuth.connected && githubAuth.user
                  ? `@${githubAuth.user.login}`
                  : githubAuth.locked
                    ? 'GitHub (locked)'
                    : 'Connect GitHub'}
              </span>
            </span>
            <span className={`status-dot ${githubAuth.connected ? 'online' : ''}`} />
          </button>

          <button
            type="button"
            id="btn-open-settings"
            className="footer-btn footer-btn-gear"
            title="Settings"
            aria-label="Settings"
            onClick={() => setShowSettings(true)}
          >
            <Settings size={15} aria-hidden="true" />
          </button>
        </div>
      </aside>

      {/* Main Center Workspace */}
      <main className="main-workspace">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="btn-icon mobile-menu-btn"
              title="Chats"
              aria-label="Chats"
              onClick={() => setMobileSidebarOpen((v) => !v)}
            >
              <Menu size={18} />
            </button>
            <h1 className="session-heading">{activeSession?.title ?? 'AgenticDeck'}</h1>
            {activeSession?.originMachine && (
              <span className="chat-sync-origin header" title={`Synced from ${activeSession.originMachine}`}>
                from {activeSession.originMachine}
              </span>
            )}
            {activeWorkspace && (
              <button
                type="button"
                id="btn-toggle-git-drawer"
                className={`branch-pill${rightPanel === 'git' ? ' active' : ''}`}
                onClick={() => setRightPanel((p) => (p === 'git' ? 'none' : 'git'))}
                title="Git, GitHub & Pull Requests"
              >
                {gitStatus?.isRepo ? <GitBranch size={12} /> : <Github size={12} />}
                <span className="branch-name">{gitStatus?.isRepo ? (activeSession?.worktreeBranch ?? gitStatus.branch ?? 'HEAD') : 'Git'}</span>
                {gitStatus?.isRepo && !gitStatus.clean && <span className="badge amber">{gitStatus.files.length}</span>}
                {activeWorkspace.autoPush && (
                  <span title="Always push is on" className="icon-wrap">
                    <UploadCloud size={11} />
                  </span>
                )}
              </button>
            )}
            {activeWorkspace && gitStatus?.isRepo && (
              <button
                type="button"
                id="btn-new-worktree-chat"
                className="btn-icon branch-worktree-btn"
                title="New worktree chat (isolated parallel branch)"
                aria-label="New worktree chat (isolated parallel branch)"
                onClick={() => setShowWorktreeModal(true)}
              >
                <GitFork size={13} />
              </button>
            )}
          </div>

          {/* Controls that don't fit share the single "more" menu at the right end */}
          <OverflowToolbar
            showWarningDot={Boolean(activeWorkspace) && rulesetNeedsSync(rulesetStatus)}
            moreLabel={moreMenuButtonLabel(
              Boolean(activeWorkspace) && rulesetNeedsSync(rulesetStatus)
            )}
            onMenuClose={() => setRulesetMenuOpen(false)}
            menuContent={
              <TopbarMoreMenu
                ruleset={
                  activeWorkspace
                    ? {
                        rulesets: allRulesets,
                        defaultRuleset,
                        overrideId: workspaceRuleset.overridden ? workspaceRuleset.ruleset.id : null,
                        effective: workspaceRuleset.ruleset,
                        status: rulesetStatus,
                        managed: workspaceRulesetIsManaged,
                        statusText:
                          workspaceRulesetIsManaged && rulesetPlan
                            ? summarizeManagedPlanStatus(rulesetPlan)
                            : undefined,
                        health: workspaceRulesetIsManaged ? rulesetPlan?.health : null,
                        expanded: rulesetMenuOpen,
                        onToggleExpanded: () => setRulesetMenuOpen((v) => !v),
                        onPick: (id) => void handlePickRuleset(id),
                        onSetup: () => setShowRulesetSetup(true),
                        legacyCleanup:
                          workspaceRulesetIsManaged &&
                          rulesetPlan &&
                          (rulesetPlan.legacyDuplicateRules.hasDuplicates ||
                            (rulesetPlan.legacyDuplicateRules.hasLegacyMarker && rulesetPlan.hasConfigFile))
                            ? {
                                onClick: () =>
                                  insertIntoComposer(
                                    buildLegacyRulesCleanupPrompt(
                                      rulesetPlan.legacyDuplicateRules.headings,
                                      rulesetPlan.legacyDuplicateRules.hasLegacyMarker
                                    )
                                  ),
                              }
                            : undefined,
                        onSync: () =>
                          insertIntoComposer(buildRulesetSyncPrompt(workspaceRuleset.ruleset)),
                        onSyncAll: () => setShowRulesetSyncAll(true),
                      }
                    : undefined
                }
                mcp={{
                  connectedCount: connectedMcpCount,
                  totalCount: mcpServers.length,
                  onOpen: () => setShowMcpModal(true),
                }}
                devServer={
                  activeWorkspace
                    ? {
                        open: rightPanel === 'preview',
                        onToggle: () => setRightPanel((p) => (p === 'preview' ? 'none' : 'preview')),
                      }
                    : undefined
                }
                godotCheck={
                  activeSessionId && godotSessionId === activeSessionId
                    ? {
                        disabled: running || terminalHandoff?.sessionId === activeSessionId,
                        onClick: () => {
                          stickToBottomRef.current = true;
                          setGodotDialog({ sessionId: activeSessionId, modelId: activeSession?.modelId ?? undefined });
                        },
                      }
                    : undefined
                }
                continueTerminal={
                  activeSession && activeSession.backend !== 'lmstudio'
                    ? {
                        disabled:
                          running || handoffBusy || terminalHandoff?.sessionId === activeSession.id,
                        title: running
                          ? 'Continue in terminal (stop the turn first)'
                          : 'Continue in terminal',
                        onClick: () => void handleContinueInTerminal(),
                      }
                    : undefined
                }
                audit={
                  activeSessionId
                    ? {
                        onDownload: () => void handleAuditExport(() => downloadAuditBundle({ sessionId: activeSessionId })),
                        onCopySummary: () =>
                          void handleAuditExport(
                            () => copyAuditSummary({ sessionId: activeSessionId }),
                            'Audit summary copied.'
                          ),
                      }
                    : undefined
                }
              />
            }
          >
            <AgentMenu
              activeBackend={activeBackend}
              status={{
                local: {
                  provider: settings.localProvider,
                  connected: lmConnected,
                  error: lmError,
                  loadingModel: nativeLoading,
                  openaiBaseUrl: settings.openaiBaseUrl,
                },
                claude: claudeStatus,
                antigravity: antigravityStatus,
                codex: codexStatus,
                gamingMode: inGamingMode(),
              }}
              switchingDisabled={running}
              onSelectBackend={handleBackendChange}
              onOpenAuth={(provider) => setAuthModalProvider(provider)}
              onRefresh={handleAgentRefresh}
            />

            {activeBackend === 'lmstudio' && (
              <div className="model-picker-wrap">
                <select
                  id="model-select"
                  className="select-control model-select"
                  value={selectedModelId}
                  onChange={(e) => void handleModelChange(e.target.value)}
                  title={
                    isNative
                      ? 'Select a model (loads automatically)'
                      : isOpenAICompatible
                        ? 'Select a model from the OpenAI-compatible endpoint'
                        : 'Select LM Studio model'
                  }
                  disabled={Boolean(nativeLoading)}
                >
                  {models.length === 0 ? (
                    <option value="">
                      {isNative ? 'No models: open Settings' : isOpenAICompatible ? 'Endpoint offline' : 'LM Studio offline'}
                    </option>
                  ) : (
                    models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.state === 'loaded' ? '● ' : '○ '}
                        {m.id} ({formatTokens(m.contextLength)})
                      </option>
                    ))
                  )}
                </select>
              </div>
            )}

            {activeSession && activeBackend !== 'lmstudio' && (
              <CliModelPicker
                key={activeBackend}
                provider={activeBackend}
                value={
                  activeBackend === 'antigravity'
                    ? (activeSession.antigravityModel ?? null)
                    : activeBackend === 'codex'
                      ? (activeSession.codexModel ?? null)
                      : (activeSession.claudeModel ?? null)
                }
                disabled={running}
                onChange={handleCliModelChange}
                refreshRef={cliModelRefreshRef}
              />
            )}
            {activeSession && (activeBackend === 'claude-code' || activeBackend === 'codex') && (
              <select
                id="claude-effort-select"
                className="select-control model-select w-auto"
                value={activeSession.thinkingMode ?? 'default'}
                disabled={running}
                title="Thinking effort for this chat (--effort)"
                onChange={(e) =>
                  void handleSaveChatSettingsFor(activeSession.id, { thinkingMode: e.target.value as ThinkingMode })
                }
              >
                <option value="default">Effort: default</option>
                <option value="none">Effort: lowest</option>
                <option value="low">Effort: low</option>
                <option value="medium">Effort: medium</option>
                <option value="high">Effort: high</option>
                <option value="xhigh">Effort: extra high</option>
                <option value="max">Effort: max</option>
              </select>
            )}
          </OverflowToolbar>
        </header>

        {/* Chat Stream */}
        <div className="chat-stream-wrap">
        <section className="chat-stream" aria-label="Conversation" ref={chatStreamRef} onScroll={handleChatScroll}>
          <ChatLinkContext.Provider value={chatLinkActions}>
          <CodeBlockActionsContext.Provider value={codeBlockActions}>
          <div className="chat-column">
            {banner && (
              <div className={`toast-banner ${banner.kind}`}>
                <span>{banner.text}</span>
                <div className="row-gap-8 shrink-0">
                  {banner.kind === 'error' &&
                    activeBackend !== 'lmstudio' &&
                    /sign in|not signed in|not logged in|\/login|authenticate|auth/i.test(
                      banner.text
                    ) && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => setAuthModalProvider(activeBackend)}
                      >
                        <LogIn size={12} />
                        Sign in
                      </button>
                    )}
                  <button type="button" onClick={() => setBanner(null)}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {activeWorkspace && (
              <UntrustedWorkspaceBanner workspace={activeWorkspace} onTrusted={replaceWorkspace} />
            )}

            {!activeWorkspace || (messages.length === 0 && !running) ? (
              <StartScreen
                onboardingCard={onboardingCard}
                onOpenFolder={() => setShowAddWorkspace(true)}
                folder={
                  activeWorkspace
                    ? {
                        id: activeWorkspace.id,
                        name: activeWorkspace.displayName || activeWorkspace.name,
                        agent: agentState({
                          backend: activeBackend,
                          claude: claudeStatus,
                          codex: codexStatus,
                          antigravity: antigravityStatus,
                          codexTransport: codexTransportOf(settings),
                          antigravityLockedText: antigravityLocked(antigravityStatus, inGamingMode())
                            ? lockedLoginText('Antigravity', true).detail
                            : null,
                          local: {
                            provider: isNative ? 'native' : isOpenAICompatible ? 'openai' : 'lmstudio',
                            connected: lmConnected,
                            modelId: selectedModelId || null,
                            mcpCount: activeMcpCount,
                            error: lmError,
                            openaiBaseUrl: settings.openaiBaseUrl,
                            lmStudioUrl: settings.lmStudioUrl,
                          },
                        }),
                        chains: jobChains,
                        starters: STARTER_PROMPTS.map((item) => ({
                          title: item.title,
                          desc: item.desc,
                          onClick: () => {
                            // The new-project card uses this repo's ruleset (override or default).
                            const { ruleset } = workspaceRuleset;
                            const text = item.usesRuleset
                              ? `${ruleset.ruleset}\n\nWhen you create \`AGENTS.md\`, put this marker on its first line: \`${rulesetMarker(ruleset)}\``
                              : item.prompt;
                            insertIntoComposer(text, '- Name: ');
                          },
                        })),
                        onSignIn: setAuthModalProvider,
                        onChat: () => composerRef.current?.focus(),
                        onPlanAndRun: () => void handlePlanAndRun(),
                        onSchedule: () => openActivityWindow('schedules'),
                        onOpenChain: setChainPanelId,
                      }
                    : null
                }
              />
            ) : (
              <>
                {messages.map((msg) => {
                  const noteChain = noteChainId(msg);
                  if (noteChain) {
                    return (
                      <ChainNoteCard
                        key={msg.id}
                        message={msg}
                        chainId={noteChain}
                        chain={jobChainById.get(noteChain)}
                        onOpenChain={setChainPanelId}
                      />
                    );
                  }
                  const showUndo =
                    msg.role === 'assistant' &&
                    lastAssistantIdByTurn.get(msg.turnId) === msg.id &&
                    checkpointByTurn.has(msg.turnId);
                  const matchedToolCall =
                    msg.role === 'tool' && msg.toolCallId
                      ? toolCallById.get(msg.toolCallId)
                      : undefined;
                  const failure = failureByMessage.get(msg.id);
                  const execTurn = msg.role === 'user' ? codexExecTurns.find((t) => t.turnId === msg.turnId) : undefined;
                  return (
                    <React.Fragment key={msg.id}>
                      <ChatMessage
                        message={msg}
                        toolCall={matchedToolCall}
                        checkpoint={showUndo ? checkpointByTurn.get(msg.turnId) : undefined}
                        onRestoreCheckpoint={handleRestoreCheckpoint}
                        onReviewCheckpoint={setReviewCheckpoint}
                        onCodeReview={(cp) => {
                          if (!activeSession) return;
                          setReviewRequest({
                            workspaceId: activeSession.workspaceId,
                            target: { kind: 'turn', sessionId: activeSession.id, checkpointId: cp.id },
                            label: "this turn's changes",
                          });
                        }}
                        showActions={
                          msg.role === 'user' ||
                          (msg.role === 'assistant' && lastAssistantIdByTurn.get(msg.turnId) === msg.id)
                        }
                        actionsDisabled={running}
                        copyText={
                          msg.role === 'assistant'
                            ? (assistantTextByTurn.get(msg.turnId) ?? [msg.content]).join('\n\n')
                            : undefined
                        }
                        onDelete={handleDeleteMessage}
                        onRerun={handleRerunMessage}
                        onRunAsChain={msg.role === 'assistant' ? openRunAsChain : undefined}
                        planJobList={planChat?.kind === 'jobs'}
                        extraActions={
                          planChat &&
                          msg.role === 'assistant' &&
                          msg.turnId === planReplyTurnId &&
                          lastAssistantIdByTurn.get(msg.turnId) === msg.id ? (
                            <SavePlanButton
                              chat={planChat}
                              disabled={running}
                              onNotice={(kind, text) => setBanner({ kind, text })}
                            />
                          ) : undefined
                        }
                        turnUsage={
                          msg.role === 'assistant' && lastAssistantIdByTurn.get(msg.turnId) === msg.id
                            ? usageByTurn.get(msg.turnId)
                            : undefined
                        }
                      />
                      {execTurn && (
                        <div className="turn-notice turn-notice-heldBack" title={execTurn.detail}>
                          <AlertTriangle size={13} />
                          <span>{codexExecTurnText(execTurn)}</span>
                        </div>
                      )}
                      {failure && activeSession && (
                        <TurnFailureCard
                          failure={failure}
                          isLast={messages[messages.length - 1]?.turnId === msg.turnId}
                          backend={activeSession.backend}
                          disabled={running || terminalHandoff?.sessionId === activeSession.id}
                          onRetry={() => void handleRerunMessage(msg)}
                          onHandover={(b) => void handOverTo(b)}
                          onContinueInTerminal={() => void handleContinueInTerminal()}
                        />
                      )}
                    </React.Fragment>
                  );
                })}

                {/* Live Streaming Output & Claude-Style Activity Status */}
                {running && (
                  <div className="msg-assistant">
                    {streamingThinking && (
                      <div className="thinking-box">
                        <div className="thinking-toggle streaming-pulse">
                          <Brain size={14} />
                          <span>Thinking...</span>
                        </div>
                        <div className="thinking-body">{streamingThinking}</div>
                      </div>
                    )}

                    {streamingText && (
                      <div className="markdown-body pre-wrap">
                        {streamingText}
                      </div>
                    )}

                    {!pendingApproval && (
                      <LiveActivityBar
                        key={activeSessionId}
                        startedAt={activityStartedAt({ turnStartedAt, loadingModel: modelLoadingInfo })}
                        lastOutputAt={lastOutputAt}
                        onStop={() => void handleAbort()}
                        activeTools={activeTools}
                        outputTokens={liveOutputTokens}
                        phase={livePhase}
                        backend={activeBackend}
                        modelLabel={selectedModelId || undefined}
                        loadingModel={modelLoadingInfo ?? undefined}
                      />
                    )}
                  </div>
                )}

                {/* Pending Tool Approval Banner */}
                {pendingApproval && (
                  <div className="approval-card" role="alert">
                    <div className="approval-header">
                      <span className="approval-title">
                        <AlertTriangle size={15} />
                        Permission Required: {pendingApproval.description}
                      </span>
                      <span className="badge amber">{pendingApproval.riskLevel}</span>
                    </div>
                    {pendingApproval.reason && (
                      <div className="field-help field-help-secondary">
                        {pendingApproval.reason}
                      </div>
                    )}
                    {pendingApproval.blockedPath && (
                      <div className="field-help">
                        Requested path: <code>{pendingApproval.blockedPath}</code>
                      </div>
                    )}
                    {pendingApproval.suggestedRule && (
                      <div className="field-help">
                        &quot;Always allow&quot; adds the rule: allow {pendingApproval.suggestedRule.kind}{' '}
                        <code>{pendingApproval.suggestedRule.pattern}</code>
                      </div>
                    )}
                    <pre className="approval-args">
                      {JSON.stringify(pendingApproval.toolCall.arguments, null, 2)}
                    </pre>
                    <input
                      className="input-control"
                      placeholder="Optional feedback if rejecting (e.g., edit src/utils.ts instead)..."
                      value={rejectFeedback}
                      onChange={(e) => setRejectFeedback(e.target.value)}
                    />
                    <div className="approval-actions">
                      <button
                        type="button"
                        id="btn-approve-tool"
                        className="btn btn-primary"
                        onClick={() => void handleApproval(true)}
                      >
                        Approve Once
                      </button>
                      {pendingApproval.canAlwaysAllow && (
                        <button
                          type="button"
                          id="btn-approve-always"
                          className="btn btn-secondary"
                          title={
                            pendingApproval.suggestedRule
                              ? `Adds an allow rule for this folder (Chat settings → Permission rules)`
                              : undefined
                          }
                          onClick={() => void handleApproval(true, undefined, true)}
                        >
                          {pendingApproval.suggestedRule
                            ? `Always allow this ${pendingApproval.suggestedRule.kind}`
                            : 'Approve & Always Allow'}
                        </button>
                      )}
                      {pendingApproval.riskLevel === 'write' && activeSession?.approvalMode === 'ask' && (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => void handleApproval(true, 'auto-edit')}
                        >
                          Approve &amp; Auto-Edit
                        </button>
                      )}
                      {activeSession?.approvalMode !== 'auto-all' && (
                        <button
                          type="button"
                          id="btn-approve-auto-all"
                          className="btn btn-secondary"
                          onClick={() => void handleApproval(true, 'auto-all', true)}
                        >
                          Allow All (Auto-All)
                        </button>
                      )}
                      <button
                        type="button"
                        id="btn-reject-tool"
                        className="btn btn-danger"
                        onClick={() => void handleApproval(false)}
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {activeSessionId && queuedByChat.has(activeSessionId) && (
              <QueuedMessages
                items={queuedByChat.get(activeSessionId)!}
                onCancel={(item) => void handleCancelQueued(item)}
              />
            )}

            <div ref={streamEndRef} />
          </div>
          </CodeBlockActionsContext.Provider>
          </ChatLinkContext.Provider>
        </section>
        <div className="chat-jump-buttons">
          {!scrollEdges.atTop && (
            <button type="button" className="chat-jump-btn" title="Scroll to the top" onClick={() => scrollChatTo('top')}>
              <ChevronsUp size={16} />
            </button>
          )}
          {!scrollEdges.atBottom && (
            <button
              type="button"
              className="chat-jump-btn"
              title="Scroll to the latest message"
              onClick={() => scrollChatTo('bottom')}
            >
              <ChevronsDown size={16} />
            </button>
          )}
        </div>
        </div>

        {/* Composer */}
        <footer className="composer-wrap">
          {terminalHandoff && terminalHandoff.sessionId === activeSessionId && (
            <TerminalHandoffBar handoff={terminalHandoff} busy={handoffBusy} onReturn={() => void handleReturnToChat()} />
          )}
          {activeSessionId && turnNotices[activeSessionId] && (
            <TurnNotices
              notices={turnNotices[activeSessionId]!}
              onDismiss={(id) => setTurnNotices((prev) => dismissNotice(prev, activeSessionId, id))}
            />
          )}
          {activeWaitingChainJob && (
            <div className="chain-warning chain-waiting-banner" role="status">
              <Clock size={13} />
              <span>
                Job {activeWaitingChainJob.jobNumber} of {activeWaitingChainJob.total} of{' '}
                <strong>{activeWaitingChainJob.chain.title}</strong> is waiting for another chat in this folder to
                finish, and will resume here automatically.
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => setChainPanelId(activeWaitingChainJob.chain.id)}
              >
                Open chain
              </button>
            </div>
          )}
          {folderBusy && (
            <FolderBusyCard
              turns={folderBusy.turns}
              chains={folderBusy.chains}
              onQueue={() => void handleQueueBusy()}
              onSendAnyway={() => void handleSendPrompt(undefined, { skipFolderCheck: true })}
              onOpenAsWorktree={handleOpenBusyAsWorktree}
              onClose={() => setFolderBusy(null)}
              onOpenChat={(id) => setActiveSessionId(id)}
            />
          )}
          {activeSession?.backend === 'lmstudio' && (
            <HooksTrustBanner
              key={activeSession.id}
              workspaceId={activeSession.workspaceId}
              sessionId={activeSession.id}
              refreshKey={running}
            />
          )}
          {activeSessionId && (
            <ReviewLoopPanel
              key={`loop-${activeSessionId}`}
              sessionId={activeSessionId}
              running={running}
              refreshKey={reviewLoopTick}
              onOpenChat={setActiveSessionId}
            />
          )}
          {activeSessionId && (
            <ReviewFindingsPanel
              key={activeSessionId}
              sessionId={activeSessionId}
              running={running}
              onFixStarted={(id) => {
                if (id !== activeSessionIdRef.current) setActiveSessionId(id);
              }}
            />
          )}
          <PlanPanel
            plan={plan}
            collapsed={planCollapsed}
            onToggle={() =>
              setPlanCollapsed((c) => {
                try {
                  localStorage.setItem('local_code.planCollapsed', c ? '0' : '1');
                } catch {
                  /* storage unavailable */
                }
                return !c;
              })
            }
          />
          {activeSession?.planFirst && (
            <PlanFirstBar
              backend={activeBackend}
              currentModelId={
                activeBackend === 'antigravity'
                  ? (activeSession.antigravityModel ?? null)
                  : activeBackend === 'codex'
                    ? (activeSession.codexModel ?? null)
                    : activeBackend === 'claude-code'
                      ? (activeSession.claudeModel ?? null)
                      : (activeSession.modelId ?? null)
              }
              currentEffort={activeSession.thinkingMode ?? 'default'}
              localModels={models}
              canApprove={canApprovePlan(activeSession, running || sendingIds.includes(activeSession.id))}
              onApprove={handleApprovePlan}
            />
          )}
          <BtwStack
            cards={activeBtwCards}
            onClose={(id) => setBtwCards((prev) => prev.filter((c) => c.id !== id))}
            onCloseAll={() => setBtwCards((prev) => prev.filter((c) => c.sessionId !== activeSessionId))}
          />
          <div className="composer-box">
            {slashMenuItems.length > 0 && (
              <SlashMenu
                items={slashMenuItems}
                activeIndex={Math.min(slashIndex, slashMenuItems.length - 1)}
                onPick={pickSlashCommand}
                onHover={setSlashIndex}
              />
            )}
            {mentionMenuItems.length > 0 && (
              <MentionMenu
                items={mentionMenuItems}
                activeIndex={Math.min(mentionIndex, mentionMenuItems.length - 1)}
                onPick={pickMention}
                onHover={setMentionIndex}
                localModel={activeBackend === 'lmstudio'}
              />
            )}
            {pendingAttachments.length > 0 && (
              <div className="composer-attachments" aria-label="Attached files">
                {pendingAttachments.map((att) =>
                  att.kind === 'image' && att.data ? (
                    <div key={att.id} className="composer-att-thumb" title={`${att.name} (${formatFileSize(att.size)})`}>
                      <img src={`data:${att.mimeType};base64,${att.data}`} alt={att.name} />
                      <button
                        type="button"
                        className="composer-att-remove"
                        onClick={() => handleRemoveAttachment(att.id)}
                        title="Remove image"
                        aria-label={`Remove image ${att.name}`}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ) : (
                    <div key={att.id} className="composer-att-chip" title={att.name}>
                      <FileText size={13} />
                      <span className="composer-att-chip-name">{att.name}</span>
                      <span className="composer-att-chip-size">{formatFileSize(att.size)}</span>
                      <button
                        type="button"
                        className="composer-att-chip-x"
                        onClick={() => handleRemoveAttachment(att.id)}
                        title="Remove file"
                        aria-label={`Remove file ${att.name}`}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )
                )}
              </div>
            )}

            <textarea
              id="chat-composer"
              className="composer-textarea"
              title="Drop or paste screenshots/files · Enter to send · Shift+Enter for newline"
              placeholder={
                activeWorkspace
                  ? 'Describe what to build, or drop / paste screenshots and files here...'
                  : 'Open a workspace folder first to start coding...'
              }
              ref={composerRef}
              rows={2}
              value={prompt}
              onChange={(e) => {
                setPrompt(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
                setSlashIndex(0);
                setMentionIndex(0);
              }}
              onSelect={(e) => setCaretPos(e.currentTarget.selectionStart ?? 0)}
              onPaste={handleComposerPaste}
              onKeyDown={(e) => {
                if (slashMenuItems.length > 0) {
                  const n = slashMenuItems.length;
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlashDismissedFor(prompt);
                    return;
                  }
                  const picked = slashMenuItems[Math.min(slashIndex, n - 1)];
                  // Tab completes; Enter completes too, unless the name is already typed in full
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && prompt.slice(1).toLowerCase() !== picked.name)) {
                    e.preventDefault();
                    pickSlashCommand(picked);
                    return;
                  }
                }
                if (mentionMenuItems.length > 0) {
                  const n = mentionMenuItems.length;
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    setMentionIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMentionDismissedFor(prompt);
                    return;
                  }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                    e.preventDefault();
                    pickMention(mentionMenuItems[Math.min(mentionIndex, n - 1)]);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendPrompt();
                }
              }}
              disabled={!activeWorkspace}
            />
            <div className="composer-footer">
              <div className="composer-footer-left">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden-file-input"
                  onChange={(e) => {
                    if (e.target.files) {
                      void handleAddFiles(e.target.files);
                    }
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  id="btn-attach-files"
                  className="btn-icon"
                  disabled={!activeWorkspace || running}
                  title="Attach, drop or paste screenshots/files · Enter to send · Shift+Enter for newline"
                  aria-label="Attach files or screenshots"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip size={15} />
                </button>
                <MicButton
                  disabled={!activeWorkspace}
                  onText={insertDictatedText}
                  onError={(text) => setBanner({ kind: 'error', text })}
                  onSetup={() => {
                    setSettingsTab('voice');
                    setShowSettings(true);
                  }}
                />
                {activeSession && (
                  <ApprovalModePicker
                    value={activeSession.approvalMode}
                    backend={activeBackend}
                    codexTransport={codexTransportOf(settings)}
                    onChange={handleModeChange}
                  />
                )}
                {activeSession && (
                  <PlanFirstToggle
                    on={activeSession.planFirst === true}
                    disabled={running}
                    onChange={handlePlanFirstChange}
                  />
                )}
              </div>
              <div className="composer-footer-right">
              <ChatContextMeter
                contextUsage={activeBackend === 'lmstudio' ? contextUsage : null}
                chatTotal={chatUsageTotal}
                lastTurnUsage={lastTurnUsage}
              />
              <UsageMeter
                backend={activeBackend}
                antigravityModel={activeSession?.antigravityModel ?? null}
                refreshKey={usageTick}
              />
              {running && (prompt.trim() || pendingAttachments.length > 0) && (
                <button
                  type="button"
                  id="btn-queue-turn"
                  className="btn btn-primary"
                  title="Send this when the current reply ends (Enter)"
                  onClick={() => void handleSendPrompt()}
                >
                  <ListPlus size={13} />
                  Queue
                </button>
              )}
              {running ? (
                <button
                  type="button"
                  id="btn-stop-turn"
                  className="btn btn-danger"
                  onClick={() => void handleAbort()}
                >
                  <Square size={13} />
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  id="btn-send-turn"
                  className="btn btn-primary"
                  disabled={!activeWorkspace || (!prompt.trim() && pendingAttachments.length === 0)}
                  onClick={() => void handleSendPrompt()}
                >
                  <Send size={13} />
                  {activeSessionId && sendingIds.includes(activeSessionId) ? 'Sending…' : 'Send'}
                </button>
              )}
              </div>
            </div>
          </div>
        </footer>
      </main>

      {/* Full-Window Drag-and-Drop Overlay */}
      {isDraggingFiles && (
        <div className="drop-overlay" aria-live="polite">
          <div className="drop-overlay-card">
            <Upload size={28} />
            <h3>Drop screenshots or files to attach</h3>
            <p>
              Images and files are sent to{' '}
              {activeBackend === 'claude-code'
                ? 'Claude Code'
                : activeBackend === 'antigravity'
                  ? 'Antigravity CLI'
                  : activeBackend === 'codex'
                    ? 'Codex CLI'
                    : 'your local model'}
              ; saved cleanly outside your Git repo.
            </p>
          </div>
        </div>
      )}

      {chatSyncToast && (
        <div
          className={`copy-toast chat-sync-toast${chatSyncToast.error ? ' error' : ''}`}
          role={chatSyncToast.error ? 'alert' : 'status'}
          onClick={() => setChatSyncToast(null)}
        >
          {chatSyncToast.text}
        </div>
      )}

      {copyToast && (
        <div className="copy-toast" role="status">
          {copyToast}
        </div>
      )}

      {/* Right Drawers: Git & Pull Requests OR Live Preview */}
      {rightPanel === 'git' && (
        <GitPrDrawer
          workspaceId={activeWorkspace?.id ?? null}
          workspaces={workspaces}
          sessionId={activeSessionId}
          modelId={selectedModelId || null}
          initialStatus={gitStatus}
          githubAuth={githubAuth}
          onOpenGitHubAuth={() => setShowGitHubModal(true)}
          onWorkspaceActivated={handleWorkspaceActivated}
          onInjectPrompt={(text) => {
            setPrompt(text);
          }}
          onCodeReview={(target, label) => {
            if (!activeWorkspace) return;
            setReviewRequest({
              workspaceId: activeWorkspace.id,
              target,
              label,
              // A worktree chat's branch is reviewed (and fixed) in its own folder
              sourceSessionId: activeSession?.worktreePath ? activeSession.id : null,
            });
          }}
          onClose={() => setRightPanel('none')}
          onGitUpdated={() => {
            void refreshWorkspaces();
            if (activeWorkspace) void refreshGitStatus(activeWorkspace.id);
          }}
        />
      )}

      {rightPanel === 'preview' && activeWorkspace && (
        <PreviewDrawer
          workspaceId={activeWorkspace.id}
          sessionId={activeSessionId}
          onSendLogsToAgent={(text) => {
            setPrompt(text);
          }}
          onTestInBrowser={(target) => void handleTestInBrowser(target)}
          onClose={() => setRightPanel('none')}
        />
      )}

      {/* Modals */}
      {handoverTarget && activeSession && (
        <HandoverModal
          from={activeSession.backend}
          to={handoverTarget}
          onHandover={() => void handOverTo(handoverTarget)}
          onJustSwitch={() => {
            const target = handoverTarget;
            setHandoverTarget(null);
            void switchBackend(target);
          }}
          onClose={() => setHandoverTarget(null)}
        />
      )}

      {chatSettingsSession && (
        <ChatSettingsModal
          key={chatSettingsSession.id}
          session={chatSettingsSession}
          settings={settings}
          onSave={handleSaveChatSettings}
          onWorkspaceChanged={replaceWorkspace}
          onClose={() => setChatSettingsSessionId(null)}
        />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          initialTab={settingsTab}
          workspaceId={activeSession?.workspaceId ?? activeWorkspaceId ?? undefined}
          agentStatuses={{ claude: claudeStatus, antigravity: antigravityStatus, codex: codexStatus }}
          appUpdate={appUpdate}
          onOpenAuth={(provider) => setAuthModalProvider(provider)}
          onSave={handleSaveSettings}
          onClose={() => {
            setShowSettings(false);
            setSettingsTab(undefined);
          }}
        />
      )}

      {showGitHubModal && (
        <GitHubAuthModal
          auth={githubAuth}
          initialClientId={settings.githubClientId}
          onSaveClientId={(githubClientId) => handleSaveSettings({ githubClientId })}
          onAuthChanged={refreshGitHubAuth}
          onClose={() => setShowGitHubModal(false)}
        />
      )}

      {chainDialog && (
        <RunAsChainDialog
          jobs={chainDialog.jobs}
          source={chainDialog.source}
          ahead={chainsToStartAfter(jobChains, workspaces, chainDialog.source.workspaceId)}
          alwaysPush={Boolean(workspaces.find((w) => w.id === chainDialog.source.workspaceId)?.autoPush)}
          workspace={workspaces.find((w) => w.id === chainDialog.source.workspaceId) ?? null}
          codexTransport={codexTransportOf(settings)}
          localModels={models}
          onClose={() => setChainDialog(null)}
          onCreated={(chain) => {
            upsertJobChain(chain);
            setChainDialog(null);
            setChainPanelId(chain.id);
            const what = chain.status === 'queued' ? 'queued' : 'started';
            setBanner({ kind: 'success', text: `Job chain ${what}: ${chain.title}` });
            void refreshSessionList();
          }}
        />
      )}

      {chainPanelId && jobChainById.get(chainPanelId) && (
        <JobChainPanel
          chain={jobChainById.get(chainPanelId)!}
          chains={jobChains}
          alwaysPush={Boolean(workspaces.find((w) => w.id === jobChainById.get(chainPanelId)!.workspaceId)?.autoPush)}
          sessions={sessions}
          localModels={models}
          onClose={() => setChainPanelId(null)}
          onChanged={upsertJobChain}
          onOpenChat={(sessionId) => {
            const target = sessions.find((s) => s.id === sessionId);
            if (!target) return;
            setChainPanelId(null);
            setMobileSidebarOpen(false);
            void handleSelectSession(target);
          }}
        />
      )}

      {deleteChainTarget && (
        <DeleteJobChainDialog
          chain={deleteChainTarget.chain}
          childChatCount={deleteChainTarget.childCount}
          releaseWarning={releasedChainsWarning(jobChains, deleteChainTarget.chain)}
          onClose={() => setDeleteChainTarget(null)}
          onConfirm={handleConfirmDeleteChain}
        />
      )}

      {showAddWorkspace && (
        <AddWorkspaceModal
          onAdd={handleAddWorkspace}
          onClose={() => setShowAddWorkspace(false)}
        />
      )}

      {godotDialog && (
        <GodotCheckDialog {...godotDialog} onClose={() => setGodotDialog(null)} />
      )}

      {showRulesetSetup && activeWorkspace && (
        <RulesetSetupModal
          workspace={activeWorkspace}
          onApplied={() => setRulesetRefreshTick((n) => n + 1)}
          onInsertPrompt={insertIntoComposer}
          onClose={() => setShowRulesetSetup(false)}
        />
      )}

      {showRulesetSyncAll && (
        <RulesetSyncAllModal
          workspaces={workspaces}
          settings={settings}
          source={activeSession ?? null}
          onChatCreated={(session) =>
            setSessions((prev) => [session, ...prev.filter((s) => s.id !== session.id)])
          }
          onApplied={() => setRulesetRefreshTick((n) => n + 1)}
          onClose={() => setShowRulesetSyncAll(false)}
        />
      )}

      {showWorktreeModal && (
        <NewWorktreeChatModal
          onCreate={handleCreateWorktreeChat}
          onClose={() => {
            worktreeCarryRef.current = null;
            setShowWorktreeModal(false);
          }}
        />
      )}

      {showMcpModal && (
        <McpModal
          servers={mcpServers}
          activeWorkspaceId={activeWorkspaceId}
          activeWorkspace={activeWorkspace}
          activeSession={activeSession}
          onServersChanged={setMcpServers}
          onToggleSessionServer={handleToggleSessionMcp}
          onClose={() => setShowMcpModal(false)}
        />
      )}

      {reviewCheckpoint && activeSessionId === reviewCheckpoint.sessionId && (
        <ChangeReviewModal
          sessionId={activeSessionId}
          checkpoint={reviewCheckpoint}
          running={running}
          onChanged={() => {
            if (activeWorkspaceId) void refreshGitStatus(activeWorkspaceId);
          }}
          onClose={() => setReviewCheckpoint(null)}
        />
      )}

      {reviewRequest && (
        <ReviewStartModal
          codexTransport={codexTransportOf(settings)}
          request={reviewRequest}
          onClose={() => setReviewRequest(null)}
          onStarted={(id) => {
            setReviewRequest(null);
            void refreshSessionList().then(() => setActiveSessionId(id));
          }}
        />
      )}

      {activityTab && (
        <ActivityModal
          tab={activityTab}
          onTabChange={setActivityTab}
          refreshKey={activityTick}
          activeSessionId={activeSessionId}
          jobChains={jobChains}
          workspaces={workspaces}
          schedules={{
            workspaces,
            source: activeSession ?? null,
            localModels: models,
            codexTransport: codexTransportOf(settings),
          }}
          defaultWorkspaceId={activeSession?.workspaceId ?? activeWorkspaceId ?? undefined}
          sessionIds={new Set(sessions.map((s) => s.id))}
          onChainChanged={upsertJobChain}
          onOpenChat={(id) => {
            const sess = sessions.find((x) => x.id === id);
            if (sess) void handleSelectSession(sess);
          }}
          onClose={() => setActivityTab(null)}
          onOpenChain={setChainPanelId}
          onPlanChatStarted={(session) => {
            // The turn already started: take the chat with its running state from the daemon
            void refreshSessionList().then(() => handleSelectSession(session));
          }}
          onReviewJobs={handleReviewJobs}
        />
      )}

      {showCliHistory && (
        <CliHistoryModal
          activeWorkspaceId={activeWorkspaceId}
          onSessionImported={handleCliHistoryImported}
          onClose={() => setShowCliHistory(false)}
        />
      )}

      {authModalProvider && (
        <ProviderAuthModal
          provider={authModalProvider}
          status={{ 'claude-code': claudeStatus, antigravity: antigravityStatus, codex: codexStatus }[authModalProvider]}
          approvalMode={activeSession?.approvalMode ?? 'ask'}
          onApprovalModeChange={activeSession ? handleModeChange : undefined}
          codexTransport={codexTransportOf(settings)}
          onCodexTransportChange={async (codexTransport) => setSettings(await api.updateSettings({ codexTransport }))}
          onStatusChanged={
            {
              'claude-code': refreshClaudeStatus,
              antigravity: refreshAntigravityStatus,
              codex: refreshCodexStatus,
            }[authModalProvider]
          }
          onClose={() => setAuthModalProvider(null)}
        />
      )}
      {localImagePreview && (
        <LocalImageLightbox
          preview={localImagePreview}
          onClose={() => setLocalImagePreview(null)}
          onRevealInFolder={
            (window as unknown as { localCodeDesktop?: { showItemInFolder?: unknown } })
              .localCodeDesktop?.showItemInFolder
              ? (filePath) => void revealLocalFile(filePath)
              : undefined
          }
        />
      )}
    </div>
  );
};
