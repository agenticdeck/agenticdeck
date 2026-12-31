import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import {
  ChangeReviewConflictError,
  cleanupScopesForPath,
  CliUpdateError,
  UPDATABLE_CLIS,
  type UpdatableCli,
  getChangeReview,
  detectAntigravityCli,
  detectAvailableSandboxes,
  detectCodexCli,
  SandboxUnavailableError,
  validateSandboxExtraReadOnlyPaths,
  type SandboxMode,
  type WorkspaceSecuritySettings,
  getCodexUsage,
  listClaudeCliMcpServers,
  openClaudeTerminal,
  detectClaudeCli,
  readGhToken,
  isSafeConversationId,
  discoverAllCliSessions,
  COMMIT_MESSAGE_TOKENS,
  commitMessagePrompt,
  estimateMessagesTokens,
  generateCommitMessage,
  generatePrDraft,
  PR_DRAFT_TOKENS,
  prDraftPrompt,
  getLocalCodeHome,
  importClaudeMcpServers,
  setupBlenderMcp,
  setupGitHubCli,
  listProviderModels,
  isCloudBackend,
  builtinPromptPreset,
  commitAndPushAll,
  isValidBranchName,
  prepareWorkBranch,
  writeBranchWorkflowRules,
  getAntigravityUsage,
  type ThinkingMode,
  type UsageWindow,
  isProjectInstructionFile,
  readProjectInstructionFiles,
  buildProjectInstructions,
  writeProjectInstructionFile,
  type ApprovalDecision,
  type ApprovalMode,
  type AppSettings,
  type CliAuthProvider,
  type ExternalCliSessionMessagePreview,
  type BlenderMcpSetupStep,
  type McpServerConfig,
  type MessageAttachment,
  type SessionBackend,
  listHfGgufFiles,
  searchHfGgufModels,
  recommendStarterModel,
  splitArgs,
  setupGodotMcp,
  setupPlaywrightMcp,
  setupContext7Mcp,
  type SetupContext7McpOptions,
  loadWorktreeSetup,
  type WorktreeSetupRunResult,
  readProjectMemory,
  writeProjectMemory,
  clearProjectMemory,
  PROJECT_MEMORY_MAX_CHARS,
  PROJECT_MEMORY_MAX_LINES,
  listStarterSkills,
  installStarterSkill,
  detectRtkStatus,
  installRtkOss,
  configureRtkHook,
  removeRtkHook,
  type RtkDetectOptions,
  type RtkInstallOptions,
  type RtkHookOptions,
  type RtkHookProvider,
  type RtkStatus,
  type RtkInstallResult,
  type RtkHookStatus,
  mentionSuggestions,
  sanitizePermissionRules,
  listSkills,
  loadHooksFile,
  listAgentCommands,
  listSavedPrompts,
  saveSavedPrompt,
  deleteSavedPrompt,
  type NativeEngineVariant,
  type WhisperEngineVariant,
  GodotCheckError,
} from '@local-code/core';
import type { Context } from 'hono';
import {
  mcpLaunchCommandChanged,
  normalizeMcpServerConfig,
  type LocalCodeDatabase,
} from '../db/database.js';
import { WorkspaceTrustError, type SessionManager } from '../runtime/session-manager.js';
import { requestGuard } from './request-guard.js';
import {
  extractBearerToken,
  LOCAL_AUTH_BOOTSTRAP_PATH,
  localAuthCookieHeader,
  localAuthMiddleware,
  verifyLocalAuthHeaders,
  verifyLocalAuthToken,
} from './local-auth.js';
import { expireUsageWindows } from '../runtime/usage-windows.js';
import { MAX_VOICE_BYTES, VoiceError } from '../runtime/voice-service.js';
import { DraftError } from '../runtime/draft-store.js';
import { ChatSyncError } from '../runtime/chat-sync.js';
import { ChainError, type CreateChainInput, type JobInput } from '../runtime/job-chains.js';
import { ReviewError, type AutoReviewSettings, type StartReviewInput } from '../runtime/code-review-service.js';
import { planRelocation, relocateWorkspace, RelocateError } from '../runtime/workspace-relocate.js';
import { TerminalHandoffError } from '../runtime/terminal-handoff.js';
import { PlanApprovalError } from '../runtime/plan-first.js';
import { readLocalImage } from './local-image.js';
import { registerAuditRoutes } from './audit-routes.js';
import { registerProjectPlanRoutes } from './project-plan-routes.js';
import {
  applyRulesetForWorkspace,
  buildRulesetPlanResponse,
  type RulesetApplyRequestBody,
  type RulesetPlanRequestBody,
} from '../runtime/ruleset-sync.js';
import {
  PushNotificationService,
  validateNtfyUrl,
  type PushNotificationsConfig,
  type WebPushSubscriptionKeys,
} from '../runtime/push-notifications.js';

export interface CreateAppOptions {
  db: LocalCodeDatabase;
  sessions: SessionManager;
  webDistDir?: string;
  embeddedWebAssets?: Record<string, string>;
  /** Phone remote manager (pairing/devices); its routes are only exposed when provided */
  remote?: import('./remote-access.js').RemoteAccess;
  /** Optional push notification service (created on demand when omitted). */
  push?: PushNotificationService;
  /** Address the local listener was started on, when it isn't loopback */
  localHost?: string;
  /** Per-launch secret token required on local `/api/*` requests (always set by `startDaemon`). */
  localAuthToken?: string;
  /** Notified when settings are updated via PUT /api/settings (used by desktop app updater). */
  onSettingsChanged?: (settings: AppSettings) => void;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function parseCliAuthProvider(raw: string): CliAuthProvider | null {
  if (raw === 'claude-code' || raw === 'claude') return 'claude-code';
  if (raw === 'antigravity' || raw === 'agy') return 'antigravity';
  if (raw === 'codex') return 'codex';
  return null;
}

const CLI_DETECTORS = {
  'claude-code': () => detectClaudeCli(),
  antigravity: () => detectAntigravityCli(),
  codex: () => detectCodexCli(),
};

function detectProviderCli(provider: CliAuthProvider) {
  return CLI_DETECTORS[provider]();
}

/** Tests set `options` (temp home, fake installs) for `POST /api/mcp/setup/playwright`. */
export const playwrightSetupTestHooks: { options?: Parameters<typeof setupPlaywrightMcp>[0] } = {};

/** Tests set `options` (fake fetchFn) for `POST /api/mcp/setup/context7`. */
export const context7SetupTestHooks: { options?: SetupContext7McpOptions } = {};

/** Tests set `fetchFn` for `POST /api/workspaces/:id/starter-skills/install`. */
export const starterSkillsTestHooks: { fetchFn?: typeof fetch } = {};

/** Tests set `fetchFn` for push notification delivery (`POST /api/remote/push/test`). */
export const pushTestHooks: { fetchFn?: typeof fetch } = {};

/** Tests set overrides (temp home, fake binaries/installs) for `/api/rtk/*` routes. */
export const rtkSetupTestHooks: {
  detectOptions?: RtkDetectOptions;
  installOptions?: RtkInstallOptions;
  hookOptions?: RtkHookOptions;
  detectFn?: (options?: RtkDetectOptions) => Promise<RtkStatus>;
  installFn?: (options?: RtkInstallOptions) => Promise<RtkInstallResult>;
  configureHookFn?: (provider: RtkHookProvider, options?: RtkHookOptions) => Promise<RtkHookStatus>;
  removeHookFn?: (provider: RtkHookProvider, options?: RtkHookOptions) => Promise<RtkHookStatus>;
} = {};

const RTK_HOOK_PROVIDERS: readonly RtkHookProvider[] = ['claude', 'codex', 'antigravity'];
function parseRtkProvider(raw: unknown): RtkHookProvider | null {
  return typeof raw === 'string' && (RTK_HOOK_PROVIDERS as readonly string[]).includes(raw)
    ? (raw as RtkHookProvider)
    : null;
}

/** A change to any of these unloads the helper model (it loads again when needed). */
const HELPER_SETTINGS = ['localProvider', 'nativeHelperEnabled', 'nativeHelperModelId'] as const;

export function createDaemonApp({ db, sessions, webDistDir, embeddedWebAssets, remote, push, localHost, localAuthToken, onSettingsChanged }: CreateAppOptions): Hono {
  const app = new Hono();
  const fromPhone = (c: Context) => Boolean((c.env as { viaPhoneRemote?: boolean } | undefined)?.viaPhoneRemote);
  const pushService =
    push ??
    new PushNotificationService({
      getConfig: () => db.getPushNotificationsConfig(),
      getSubscriptions: () => db.listWebPushSubscriptions(),
      removeSubscription: (idOrEndpoint) => {
        db.removeWebPushSubscription(idOrEndpoint);
      },
      getVapidKeys: () => db.getVapidKeys(),
      fetchFn: (input, init) => (pushTestHooks.fetchFn ?? fetch)(input, init),
    });

  app.use('*', requestGuard({ localHost }));
  if (localAuthToken) {
    app.use('*', localAuthMiddleware(localAuthToken));
  }

  app.onError((err, c) => {
    if (err instanceof WorkspaceTrustError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof SandboxUnavailableError) {
      return c.json({ error: err.message, code: 'sandbox_unavailable' }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message }, 400);
  });

  // ---- Health & Local Auth Bootstrap ----

  app.get('/api/health', (c) => {
    const authed =
      !localAuthToken ||
      fromPhone(c) ||
      verifyLocalAuthHeaders(
        { authorization: c.req.header('authorization'), cookie: c.req.header('cookie') },
        localAuthToken
      );
    if (!authed) return c.json({ ok: true });
    return c.json({ ok: true, name: 'local_code', version: '0.5.1' });
  });

  if (localAuthToken) {
    app.get(LOCAL_AUTH_BOOTSTRAP_PATH, (c) => {
      if (fromPhone(c)) return c.json({ error: 'Not available on the phone remote.' }, 403);
      const token = c.req.query('token');
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      if (!verifyLocalAuthToken(token, localAuthToken)) {
        return c.json({ error: 'Invalid local authentication token.' }, 401);
      }
      c.header('Set-Cookie', localAuthCookieHeader(localAuthToken));
      return c.redirect('/', 303);
    });

    app.post(LOCAL_AUTH_BOOTSTRAP_PATH, async (c) => {
      if (fromPhone(c)) return c.json({ error: 'Not available on the phone remote.' }, 403);
      const bearer = extractBearerToken(c.req.header('authorization'));
      const body = bearer
        ? null
        : ((await c.req.json().catch(() => ({}))) as { token?: unknown });
      const candidate = bearer ?? (typeof body?.token === 'string' ? body.token : undefined);
      c.header('Cache-Control', 'no-store');
      if (!verifyLocalAuthToken(candidate, localAuthToken)) {
        return c.json({ error: 'Invalid local authentication token.' }, 401);
      }
      c.header('Set-Cookie', localAuthCookieHeader(localAuthToken));
      return c.json({ ok: true });
    });
  }

  // ---- Phone remote (pairing & devices) — reachable from the PC only ----
  if (remote) {
    app.get('/api/remote/status', (c) => c.json(remote.state()));
    app.post('/api/remote/enable', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { port?: number };
      try {
        return c.json(await remote.enable(body.port));
      } catch (err) {
        return c.json({ ...remote.state(), error: err instanceof Error ? err.message : String(err) }, 409);
      }
    });
    app.post('/api/remote/disable', async (c) => c.json(await remote.disable()));
    app.post('/api/remote/pairing', (c) => c.json({ pairing: remote.newPairingCode(), state: remote.state() }));
    app.delete('/api/remote/devices/:id', (c) => c.json({ revoked: remote.revoke(c.req.param('id')), state: remote.state() }));
  }

  // ---- Phone remote push notifications (opt-in ntfy + local VAPID Web Push) ----
  app.get('/api/remote/push/config', (c) => {
    if (fromPhone(c)) return c.json({ error: 'Manage push notifications from the PC.' }, 403);
    return c.json({
      config: db.getPushNotificationsConfig(),
      subscriptionCount: db.listWebPushSubscriptions().length,
      vapidPublicKey: db.getVapidKeys().publicKey,
    });
  });

  app.put('/api/remote/push/config', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Manage push notifications from the PC.' }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Partial<PushNotificationsConfig>;
    if (typeof body.ntfyUrl === 'string' && body.ntfyUrl.trim().length > 0) {
      const check = validateNtfyUrl(body.ntfyUrl);
      if (!check.ok) return c.json({ error: check.error }, 400);
      body.ntfyUrl = check.url;
    }
    const patch: Partial<PushNotificationsConfig> = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (typeof body.ntfyUrl === 'string') patch.ntfyUrl = body.ntfyUrl;
    if (body.ntfyToken !== undefined) patch.ntfyToken = body.ntfyToken;
    if (typeof body.webPushEnabled === 'boolean') patch.webPushEnabled = body.webPushEnabled;
    if (typeof body.onApproval === 'boolean') patch.onApproval = body.onApproval;
    if (typeof body.onChainPause === 'boolean') patch.onChainPause = body.onChainPause;
    if (typeof body.onTurnError === 'boolean') patch.onTurnError = body.onTurnError;
    if (typeof body.onPlanAlert === 'boolean') patch.onPlanAlert = body.onPlanAlert;
    const config = db.setPushNotificationsConfig(patch);
    return c.json({
      config,
      subscriptionCount: db.listWebPushSubscriptions().length,
      vapidPublicKey: db.getVapidKeys().publicKey,
    });
  });

  app.post('/api/remote/push/test', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Manage push notifications from the PC.' }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { channel?: unknown };
    const channel =
      body.channel === 'ntfy' || body.channel === 'web_push' || body.channel === 'all' ? body.channel : 'all';
    const results = await pushService.sendTest(channel);
    return c.json({ ok: results.length > 0 && results.every((r) => r.ok), results });
  });

  // Allowed on paired phone remote so the browser can register a Web Push subscription
  app.get('/api/remote/push/vapid-public-key', (c) => {
    const config = db.getPushNotificationsConfig();
    return c.json({
      publicKey: db.getVapidKeys().publicKey,
      enabled: config.enabled && config.webPushEnabled,
    });
  });

  app.post('/api/remote/push/subscribe', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      endpoint?: unknown;
      keys?: Partial<WebPushSubscriptionKeys>;
      userAgent?: unknown;
    };
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
    try {
      const parsed = new URL(endpoint);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return c.json({ error: 'Push endpoint must use http:// or https://.' }, 400);
      }
    } catch {
      return c.json({ error: 'A valid Web Push endpoint URL is required.' }, 400);
    }
    const p256dh = typeof body.keys?.p256dh === 'string' ? body.keys.p256dh.trim() : '';
    const auth = typeof body.keys?.auth === 'string' ? body.keys.auth.trim() : '';
    if (!p256dh || !auth) {
      return c.json({ error: 'Push subscription keys (p256dh, auth) are required.' }, 400);
    }
    const userAgent =
      typeof body.userAgent === 'string' ? body.userAgent : c.req.header('user-agent') || undefined;
    const subscription = db.upsertWebPushSubscription({
      endpoint,
      keys: { p256dh, auth },
      userAgent,
    });
    return c.json({
      ok: true,
      subscription,
      subscriptionCount: db.listWebPushSubscriptions().length,
    });
  });

  app.post('/api/remote/push/unsubscribe', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown; id?: unknown };
    const target =
      (typeof body.id === 'string' && body.id.trim()) ||
      (typeof body.endpoint === 'string' && body.endpoint.trim()) ||
      '';
    if (!target) {
      return c.json({ error: 'Either id or endpoint is required.' }, 400);
    }
    const removed = db.removeWebPushSubscription(target);
    return c.json({
      ok: true,
      removed,
      subscriptionCount: db.listWebPushSubscriptions().length,
    });
  });

  app.get('/api/settings', (c) => {
    return c.json(db.getSettings());
  });

  app.put('/api/settings', async (c) => {
    const body = (await c.req.json()) as Partial<AppSettings>;
    const before = db.getSettings();
    const updated = db.updateSettings(body);
    if (HELPER_SETTINGS.some((key) => before[key] !== updated[key])) void sessions.helper.unload().catch(() => {});
    if (body.mcpServers) {
      sessions.mcp.loadConfigs(updated.mcpServers ?? []);
    }
    if (body.cliUpdateChecks !== undefined) sessions.cliUpdates.settingsChanged();
    onSettingsChanged?.(updated);
    return c.json(updated);
  });

  // ---- How saved tokens are protected (never the tokens themselves) ----
  app.get('/api/credentials/protection', async (c) => c.json(await sessions.credentials.getProtection()));
  app.put('/api/credentials/protection', async (c) => {
    if ((c.env as { viaPhoneRemote?: boolean } | undefined)?.viaPhoneRemote) {
      return c.json({ error: 'Change this on the PC.' }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { portable?: unknown };
    if (typeof body.portable !== 'boolean') return c.json({ error: 'portable must be true or false.' }, 400);
    await sessions.credentials.setPortable(body.portable);
    return c.json(await sessions.credentials.getProtection());
  });

  // ---- Agent CLI update checks ----
  // Nothing from the request reaches a command: it only picks one of the known CLIs.
  const cliUpdatesState = (c: Context) => ({ ...sessions.cliUpdates.state(), canInstallHere: !fromPhone(c) });
  const updatableCli = (raw: string) => UPDATABLE_CLIS.find((p) => p === raw) as UpdatableCli | undefined;

  const cliInstallState = (c: Context, provider: UpdatableCli) => ({
    ...sessions.cliInstalls.state(provider),
    canInstallHere: !fromPhone(c),
  });

  app.get('/api/cli-install/:provider', (c) => {
    const provider = updatableCli(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown agent CLI.' }, 404);
    return c.json(cliInstallState(c, provider));
  });

  app.post('/api/cli-install/:provider', async (c) => {
    const provider = updatableCli(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown agent CLI.' }, 404);
    if (fromPhone(c)) return c.json({ error: 'Install it from the PC.' }, 403);
    try {
      await sessions.cliInstalls.start(provider);
    } catch (err) {
      if (err instanceof CliUpdateError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    return c.json(cliInstallState(c, provider), 202);
  });

  app.get('/api/cli-updates', (c) => c.json(cliUpdatesState(c)));

  app.post('/api/cli-updates/check', async (c) => {
    await sessions.cliUpdates.check(true);
    return c.json(cliUpdatesState(c));
  });

  app.post('/api/cli-updates/:provider/:action', async (c) => {
    const provider = updatableCli(c.req.param('provider'));
    const action = c.req.param('action');
    if (!provider) return c.json({ error: 'Unknown agent CLI.' }, 404);
    if (action === 'later') sessions.cliUpdates.later(provider);
    else if (action === 'skip') sessions.cliUpdates.skip(provider);
    else if (action === 'update') {
      if (fromPhone(c)) return c.json({ error: 'Install updates from the PC.' }, 403);
      try {
        await sessions.cliUpdates.startUpdate(provider);
      } catch (err) {
        if (err instanceof CliUpdateError) return c.json({ error: err.message }, err.status);
        throw err;
      }
      return c.json(cliUpdatesState(c), 202);
    } else return c.json({ error: 'Unknown action.' }, 404);
    return c.json(cliUpdatesState(c));
  });

  // ---- rtk-oss (Apache-2.0) installer and Cloud CLI hooks ----
  const getRtkStatus = async (c: Context) => {
    const detect = rtkSetupTestHooks.detectFn ?? detectRtkStatus;
    const status = await detect(rtkSetupTestHooks.detectOptions);
    return { ...status, canInstallHere: !fromPhone(c) };
  };

  app.get('/api/rtk/status', async (c) => {
    return c.json(await getRtkStatus(c));
  });

  app.post('/api/rtk/install', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Install rtk-oss from the PC.' }, 403);
    const install = rtkSetupTestHooks.installFn ?? installRtkOss;
    const result = await install(rtkSetupTestHooks.installOptions);
    return c.json({ install: result, status: await getRtkStatus(c) });
  });

  app.post('/api/rtk/hooks', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Configure rtk-oss hooks from the PC.' }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { provider?: unknown };
    const provider = parseRtkProvider(body.provider);
    if (!provider) {
      return c.json({ error: 'provider must be claude, codex, or antigravity.' }, 400);
    }
    const configure = rtkSetupTestHooks.configureHookFn ?? configureRtkHook;
    const hook = await configure(provider, rtkSetupTestHooks.hookOptions);
    return c.json({ hook, status: await getRtkStatus(c) });
  });

  app.delete('/api/rtk/hooks/:provider', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Configure rtk-oss hooks from the PC.' }, 403);
    const provider = parseRtkProvider(c.req.param('provider'));
    if (!provider) {
      return c.json({ error: 'provider must be claude, codex, or antigravity.' }, 400);
    }
    const remove = rtkSetupTestHooks.removeHookFn ?? removeRtkHook;
    const hook = await remove(provider, rtkSetupTestHooks.hookOptions);
    return c.json({ hook, status: await getRtkStatus(c) });
  });

  // Plan / quota usage for the bottom-right meter: Claude (from its last rate_limit_event)
  // Antigravity (`agy usage`) and Codex (its session files); a window past its reset time is sent as reset (0%). LM Studio context usage is tracked per chat in the UI.
  app.get('/api/usage', async (c) => {
    const now = Date.now();
    const stored = db.getMeta<{ windows: UsageWindow[]; updatedAt: number }>('claudeUsage');
    // Windows whose reset time has passed show as reset (0%) until fresh data arrives
    const claude = stored ? { ...stored, windows: expireUsageWindows(stored.windows ?? [], now) } : null;
    let antigravity: { windows: UsageWindow[]; updatedAt: number } | null = null;
    let antigravityError: string | undefined;
    if (c.req.query('antigravity') !== '0') {
      try {
        const windows = await getAntigravityUsage(c.req.query('refresh') === '1');
        if (windows) antigravity = { windows: expireUsageWindows(windows, now), updatedAt: Date.now() };
      } catch (err) {
        antigravityError = err instanceof Error ? err.message : String(err);
      }
    }
    const codexStored = await getCodexUsage().catch(() => null);
    const codex = codexStored
      ? { ...codexStored, windows: expireUsageWindows(codexStored.windows, now) }
      : null;
    return c.json({ claude, antigravity, antigravityError, codex });
  });

  // ---- Chat sync (encrypted chats on the repo's localcode-chats branch, dev-docs/CHAT_SYNC.md) ----

  const chatSyncError = (err: unknown) => {
    const code = err instanceof ChatSyncError ? err.code : 'failed';
    const status = code === 'not-found' ? 404 : code === 'failed' ? 500 : 400;
    return { body: { error: err instanceof Error ? err.message : String(err), code }, status: status as 400 | 404 | 500 };
  };

  app.get('/api/chat-sync/passphrase', async (c) => {
    return c.json({ set: Boolean(await sessions.credentials.getChatSyncPassphrase().catch(() => null)) });
  });

  app.put('/api/chat-sync/passphrase', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { passphrase?: string | null };
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    if (!passphrase) {
      await sessions.credentials.clearChatSyncPassphrase();
      return c.json({ set: false });
    }
    if (passphrase.length < 8) return c.json({ error: 'Use a passphrase of at least 8 characters.' }, 400);
    await sessions.credentials.setChatSyncPassphrase(passphrase);
    return c.json({ set: true });
  });

  app.get('/api/workspaces/:id/chat-sync/status', async (c) => {
    try {
      return c.json(await sessions.chatSync.status(c.req.param('id')));
    } catch (err) {
      const e = chatSyncError(err);
      return c.json(e.body, e.status);
    }
  });

  app.post('/api/workspaces/:id/chat-sync', async (c) => {
    try {
      return c.json(await sessions.chatSync.syncWorkspace(c.req.param('id')));
    } catch (err) {
      const e = chatSyncError(err);
      return c.json(e.body, e.status);
    }
  });

  app.post('/api/chat-sync/all', async (c) => {
    return c.json(await sessions.chatSync.syncAll());
  });

  // ---- "Always push" workflow settings per workspace ----

  app.put('/api/workspaces/:id/git-sync', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json()) as { autoPush?: boolean; workBranch?: string | null; writeRules?: boolean };
    const workBranch = body.workBranch?.trim() || null;
    if (workBranch && !isValidBranchName(workBranch)) {
      return c.json({ error: `"${workBranch}" is not a valid branch name.` }, 400);
    }
    if (body.autoPush && !(await sessions.git.isGitRepo(ws.path))) {
      return c.json({ error: 'This folder is not a git repository.' }, 400);
    }
    const mainBranch = await sessions.git.getDefaultBaseBranch(ws.path).catch(() => 'main');
    if (body.autoPush && workBranch && workBranch === mainBranch) {
      return c.json({ error: `Pick a work branch other than ${mainBranch}; ${mainBranch} is kept for merges.` }, 400);
    }
    const updated = db.updateWorkspaceGitSync(ws.id, { autoPush: body.autoPush, workBranch });
    const steps: string[] = [];

    // Apply right away: switch to the work branch, write the rules, push (so it's on GitHub now)
    if (updated?.autoPush) {
      const running = db.listSessions(ws.id).some((s) => sessions.isRunning(s.id) && !s.worktreePath);
      if (running) {
        steps.push('A chat is running here; the work branch will be applied on the next turn.');
      } else {
        const token = await sessions.credentials.getGitHubToken().catch(() => null);
        if (workBranch) {
          const prep = await prepareWorkBranch(sessions.git, ws.path, workBranch, { token });
          if (prep.status === 'error') return c.json({ error: prep.message, workspace: updated }, 409);
          steps.push(prep.message);
        }
        if (body.writeRules && workBranch) {
          const files = await writeBranchWorkflowRules(ws.path, workBranch, mainBranch);
          steps.push(files.length ? `Updated ${files.join(' & ')}` : 'Branch rules already up to date');
        }
        const push = await commitAndPushAll(sessions.git, ws.path, {
          message: `AgenticDeck: enable auto-push${workBranch ? ` on ${workBranch}` : ''}`,
          workBranch,
          protectBranch: workBranch ? mainBranch : null,
          token,
        });
        steps.push(push.message);
        if (push.status === 'error') return c.json({ error: push.message, workspace: updated, steps }, 409);
      }
    }
    return c.json({ workspace: updated, mainBranch, steps });
  });

  // Built-in AgenticDeck system prompt, for "Reset to default" in Settings
  app.get('/api/system-prompt/default', (c) => c.json(builtinPromptPreset()));

  // ---- Project instruction files (AGENTS.md / CLAUDE.md / LOCAL_CODE.md) ----

  app.get('/api/workspaces/:id/instructions', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const files = await readProjectInstructionFiles(ws.path);
    const rawCtx = Number(c.req.query('maxContextTokens'));
    const maxContextTokens = Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : undefined;
    const { text: _text, ...truncation } = buildProjectInstructions(files, maxContextTokens ? { maxContextTokens } : undefined);
    return c.json({ files, truncation });
  });

  app.put('/api/workspaces/:id/instructions', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json()) as { file?: string; content?: string };
    if (!body.file || !isProjectInstructionFile(body.file)) {
      return c.json({ error: 'Unsupported instruction file.' }, 400);
    }
    await writeProjectInstructionFile(ws.path, body.file, String(body.content ?? ''));
    const files = await readProjectInstructionFiles(ws.path);
    const { text: _text, ...truncation } = buildProjectInstructions(files);
    return c.json({ files, truncation });
  });

  // ---- Managed project ruleset engine (plan & apply) ----

  app.post('/api/workspaces/:id/ruleset/plan', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as RulesetPlanRequestBody;
    const plan = await buildRulesetPlanResponse(db, sessions, c.req.param('id'), body);
    if (!plan) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json(plan);
  });

  app.post('/api/workspaces/:id/ruleset/apply', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as RulesetApplyRequestBody;
    const result = await applyRulesetForWorkspace(db, sessions, c.req.param('id'), body);
    if (!result) return c.json({ error: 'Workspace not found.' }, 404);
    const { status, ...payload } = result;
    return c.json(payload, status as 200 | 400 | 409);
  });

  // ---- LM Studio Model Discovery, Claude Code CLI & Antigravity CLI Providers ----

  // ---- Voice input (whisper.cpp speech-to-text) ----

  const voiceError = (c: Context, err: unknown) =>
    c.json(
      { error: err instanceof Error ? err.message : String(err) },
      err instanceof VoiceError ? err.status : 500
    );

  app.get('/api/voice/status', async (c) => c.json(await sessions.voice.status()));

  app.post('/api/voice/engine/install', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { variant?: WhisperEngineVariant };
      const variant = body.variant || (await sessions.voice.selectedVariant());
      if (!variant) throw new VoiceError(`Voice input is not available on ${process.platform}/${process.arch}.`, 400);
      return c.json({ job: sessions.voice.installEngine(variant) }, 202);
    } catch (err) {
      return voiceError(c, err);
    }
  });

  app.delete('/api/voice/engine/:variant', async (c) => {
    await sessions.voice.removeEngine(c.req.param('variant') as WhisperEngineVariant);
    return c.json({ removed: true });
  });

  app.post('/api/voice/models/download', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { id?: string };
      return c.json({ job: sessions.voice.downloadModel(String(body.id ?? '')) }, 202);
    } catch (err) {
      return voiceError(c, err);
    }
  });

  app.delete('/api/voice/models/:id', async (c) => {
    await sessions.voice.removeModel(c.req.param('id'));
    return c.json({ removed: true });
  });

  app.post('/api/voice/jobs/:id/cancel', (c) => c.json({ cancelled: sessions.voice.cancelJob(c.req.param('id')) }));

  /** Body: a 16 kHz mono PCM WAV (`audio/wav`). Query: optional `language`, `translate=1`. */
  app.post('/api/voice/transcribe', async (c) => {
    try {
      const declared = Number(c.req.header('content-length') ?? 0);
      if (declared > MAX_VOICE_BYTES) throw new VoiceError('The recording is too long.', 413);
      const wav = new Uint8Array(await c.req.arrayBuffer());
      const language = c.req.query('language');
      const translate = c.req.query('translate');
      return c.json(
        await sessions.voice.transcribe(wav, {
          language: language || undefined,
          translate: translate === undefined ? undefined : translate === '1' || translate === 'true',
        })
      );
    } catch (err) {
      return voiceError(c, err);
    }
  });

  // ---- Native models (built-in llama.cpp engine: "lightweight LM Studio") ----

  const nativeError = (c: Context, err: unknown, status: 400 | 409 | 500 | 502 = 500) =>
    c.json({ error: err instanceof Error ? err.message : String(err) }, status);

  app.get('/api/native/status', async (c) => c.json(await sessions.native.status()));

  app.get('/api/onboarding/status', async (c) => {
    const [nativeStatus, nativeModels, claude, antigravity, codex] = await Promise.all([
      sessions.native.status(),
      sessions.native.listModels().catch(() => []),
      detectClaudeCli(),
      detectAntigravityCli(),
      detectCodexCli(),
    ]);
    const recommendation = recommendStarterModel({
      ...nativeStatus.memory,
      shared: Boolean(nativeStatus.gpu.integrated),
    });
    const workspaceCount = db.listWorkspaces().length;
    const sessionCount = db.listSessions().length;
    return c.json({
      native: {
        engines: nativeStatus.engines,
        memory: nativeStatus.memory,
        gpu: nativeStatus.gpu,
        recommendedVariant: nativeStatus.recommendedVariant,
        selectedVariant: nativeStatus.selectedVariant,
        localModelCount: nativeModels.length,
        server: nativeStatus.server,
        jobs: nativeStatus.jobs,
      },
      recommendation,
      providers: {
        claude,
        antigravity,
        codex,
      },
      workspaceCount,
      sessionCount,
    });
  });

  app.get('/api/native/models', async (c) => {
    try {
      return c.json({ models: await sessions.native.listModelsWithFit(), server: sessions.native.server.getState() });
    } catch (err) {
      return nativeError(c, err);
    }
  });

  /** Read-only: the helper is turned on and chosen in Settings. */
  app.get('/api/native/helper', async (c) => {
    try {
      return c.json(await sessions.helper.describe());
    } catch (err) {
      return nativeError(c, err);
    }
  });

  app.get('/api/native/logs', (c) => c.json({ lines: sessions.native.getLogs() }));

  app.post('/api/native/engine/install', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { variant?: string };
    try {
      const variant = (body.variant || (await sessions.native.selectedVariant())) as NativeEngineVariant;
      return c.json({ job: sessions.native.installEngine(variant) }, 202);
    } catch (err) {
      return nativeError(c, err, 409);
    }
  });

  app.delete('/api/native/engine/:variant', async (c) => {
    try {
      await sessions.native.removeEngine(c.req.param('variant') as NativeEngineVariant);
      return c.json({ removed: true });
    } catch (err) {
      return nativeError(c, err);
    }
  });

  app.post('/api/native/load', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      modelId?: string;
      contextLength?: number;
      gpuLayers?: number;
      flashAttention?: 'auto' | 'on' | 'off';
      kvCacheQuant?: 'auto' | 'f16' | 'q8_0';
      moeOffload?: 'auto' | 'on' | 'off';
      useMmproj?: boolean;
      extraArgs?: string;
      allowLowMemory?: boolean;
    };
    if (!body.modelId) return c.json({ error: 'modelId is required.' }, 400);
    try {
      const state = await sessions.native.load(body.modelId, {
        contextLength: typeof body.contextLength === 'number' ? body.contextLength : undefined,
        gpuLayers: typeof body.gpuLayers === 'number' ? body.gpuLayers : undefined,
        flashAttention: body.flashAttention,
        kvCacheQuant: body.kvCacheQuant,
        moeOffload: body.moeOffload,
        useMmproj: typeof body.useMmproj === 'boolean' ? body.useMmproj : undefined,
        extraArgs: typeof body.extraArgs === 'string' ? splitArgs(body.extraArgs) : undefined,
        allowLowMemory: body.allowLowMemory === true,
      });
      return c.json({ server: state });
    } catch (err) {
      return nativeError(c, err, 502);
    }
  });

  app.post('/api/native/compare-speed', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { modelId?: string };
    if (!body.modelId) return c.json({ error: 'modelId is required.' }, 400);
    try {
      const job = await sessions.native.compareSpeed(body.modelId, () =>
        sessions.runningTurns().some((t) => t.backend === 'lmstudio')
      );
      return c.json({ job }, 202);
    } catch (err) {
      return nativeError(c, err, 409);
    }
  });

  app.post('/api/native/unload', async (c) => {
    await sessions.native.unload();
    return c.json({ server: sessions.native.server.getState() });
  });

  app.get('/api/native/hf/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (!q) return c.json({ results: [] });
    try {
      return c.json({ results: await searchHfGgufModels(q) });
    } catch (err) {
      return nativeError(c, err, 502);
    }
  });

  app.get('/api/native/hf/files', async (c) => {
    try {
      return c.json({ files: await listHfGgufFiles(c.req.query('repo') ?? '') });
    } catch (err) {
      return nativeError(c, err, 502);
    }
  });

  app.post('/api/native/hf/download', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { repo?: string; file?: string };
    if (!body.repo || !body.file) return c.json({ error: 'repo and file are required.' }, 400);
    return c.json({ job: sessions.native.downloadFromHf(body.repo, body.file) }, 202);
  });

  app.post('/api/native/jobs/:id/cancel', (c) => c.json({ cancelled: sessions.native.cancelJob(c.req.param('id')) }));

  app.get('/api/models', async (c) => {
    if (db.getSettings().localProvider === 'native') {
      return c.json(await sessions.native.listModelInfos());
    }
    const llm = await sessions.createLLMClient();
    const result = await llm.listModels();
    return c.json(result);
  });

  // Generic OpenAI-compatible endpoint: the API key is stored encrypted and never sent back
  app.get('/api/providers/openai/key', async (c) => {
    const key = await sessions.credentials.getOpenAICompatibleKey().catch(() => null);
    return c.json({ hasKey: Boolean(key) });
  });

  app.put('/api/providers/openai/key', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { apiKey?: unknown };
    if (typeof body.apiKey !== 'string') return c.json({ error: 'apiKey is required.' }, 400);
    const key = body.apiKey.trim();
    if (key) await sessions.credentials.setOpenAICompatibleKey(key);
    else await sessions.credentials.clearOpenAICompatibleKey();
    return c.json({ hasKey: Boolean(key) });
  });

  app.delete('/api/providers/openai/key', async (c) => {
    await sessions.credentials.clearOpenAICompatibleKey();
    return c.json({ hasKey: false });
  });

  app.get('/api/providers/claude', async (c) => {
    const status = await detectClaudeCli();
    return c.json(status);
  });

  app.get('/api/providers/antigravity', async (c) => {
    const status = await detectAntigravityCli();
    return c.json(status);
  });

  app.get('/api/providers/codex', async (c) => c.json(await detectCodexCli()));

  // Model choices for the CLI backends' per-chat model picker
  app.get('/api/providers/:provider/models', async (c) => {
    const provider = c.req.param('provider');
    const id = provider === 'claude' ? 'claude-code' : provider;
    if (!isCloudBackend(id)) return c.json({ error: `Unknown provider: ${provider}` }, 404);
    return c.json(await listProviderModels(id, c.req.query('refresh') === '1'));
  });

  app.post('/api/providers/:provider/login/start', async (c) => {
    const provider = parseCliAuthProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown provider. Expected claude-code, antigravity or codex.' }, 400);
    const body = (await c.req.json().catch(() => ({}))) as {
      noBrowser?: boolean;
      console?: boolean;
    };
    const login = sessions.cliAuth.startLogin(provider, {
      noBrowser: Boolean(body.noBrowser),
      console: Boolean(body.console),
    });
    return c.json({ login });
  });

  app.get('/api/providers/:provider/login/status', async (c) => {
    const provider = parseCliAuthProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown provider. Expected claude-code, antigravity or codex.' }, 400);
    const login = sessions.cliAuth.getState(provider);
    const forceRefresh = c.req.query('refresh') === 'true';
    const cli =
      forceRefresh || login.status !== 'running'
        ? await detectProviderCli(provider)
        : null;
    return c.json({ login, cli });
  });

  app.post('/api/providers/:provider/login/code', async (c) => {
    const provider = parseCliAuthProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown provider. Expected claude-code, antigravity or codex.' }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { code?: string };
    const login = sessions.cliAuth.submitCode(provider, typeof body.code === 'string' ? body.code : '');
    return c.json({ login });
  });

  app.post('/api/providers/:provider/login/cancel', (c) => {
    const provider = parseCliAuthProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown provider. Expected claude-code, antigravity or codex.' }, 400);
    const login = sessions.cliAuth.cancelLogin(provider);
    return c.json({ login });
  });

  app.post('/api/providers/:provider/logout', async (c) => {
    const provider = parseCliAuthProvider(c.req.param('provider'));
    if (!provider) return c.json({ error: 'Unknown provider. Expected claude-code, antigravity or codex.' }, 400);
    const result = await sessions.cliAuth.logout(provider);
    const cli = await detectProviderCli(provider);
    return c.json({ ...result, cli });
  });

  app.get('/api/providers/history', async (c) => {
    const limit = Math.min(100, Math.max(5, Number(c.req.query('limit') ?? 50) || 50));
    const discovered = await discoverAllCliSessions(limit);
    return c.json({ sessions: discovered });
  });

  app.post('/api/providers/history/import', async (c) => {
    const body = (await c.req.json()) as {
      provider?: string;
      externalId?: string;
      title?: string;
      workspaceId?: string;
      cwd?: string | null;
      previewMessages?: ExternalCliSessionMessagePreview[];
    };
    const provider = parseCliAuthProvider(body.provider ?? '');
    if (!provider) {
      return c.json({ error: 'provider must be claude-code, antigravity or codex.' }, 400);
    }
    const rawId = (body.externalId ?? '').trim();
    if (!rawId) {
      return c.json({ error: 'externalId (session/conversation ID) is required.' }, 400);
    }

    // If the user pasted a claude.ai/code/<id> URL, extract the trailing session ID cleanly
    const externalId = rawId.replace(/^https?:\/\/[^/]+\/code\//i, '').split(/[?#]/)[0].trim();
    // It is later a CLI argument (`--resume <id>`)
    if (!isSafeConversationId(externalId)) return c.json({ error: 'That is not a valid session ID.' }, 400);

    // Reuse existing session if already imported
    const existing = db.findSessionByExternalId(provider, externalId);
    if (existing) {
      const ws = db.getWorkspace(existing.workspaceId);
      return c.json({ session: existing, workspace: ws, alreadyImported: true });
    }

    // Resolve target workspace: prefer matching cwd if it exists on disk, else provided workspaceId
    let workspace = body.workspaceId ? db.getWorkspace(body.workspaceId) : null;
    if (body.cwd && body.cwd.trim()) {
      const resolvedCwd = path.resolve(body.cwd.trim());
      if (fs.existsSync(resolvedCwd) && fs.statSync(resolvedCwd).isDirectory()) {
        workspace = db.createOrOpenWorkspace(resolvedCwd);
      }
    }
    if (!workspace) {
      const allWs = db.listWorkspaces();
      workspace = allWs[0] ?? null;
    }
    if (!workspace) {
      return c.json(
        { error: 'Open or clone a workspace folder first so this session has a working directory.' },
        400
      );
    }

    const session = db.createSession({
      workspaceId: workspace.id,
      title:
        body.title?.trim() ||
        `${{ 'claude-code': 'Claude', antigravity: 'Antigravity', codex: 'Codex' }[provider]} ${externalId.slice(0, 8)}`,
      backend: provider,
      claudeSessionId: provider === 'claude-code' ? externalId : null,
      antigravityConversationId: provider === 'antigravity' ? externalId : null,
      codexThreadId: provider === 'codex' ? externalId : null,
    });

    // Populate imported transcript preview messages into SQLite so history is visible right away
    const previews = Array.isArray(body.previewMessages) ? body.previewMessages : [];
    const baseTime = Date.now() - previews.length * 1000;
    for (let i = 0; i < previews.length; i++) {
      const m = previews[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || !m.content?.trim()) continue;
      db.insertMessage({
        id: `msg_${crypto.randomUUID().slice(0, 12)}`,
        sessionId: session.id,
        turnId: `import_${i}`,
        role: m.role,
        content: m.content,
        createdAt: m.createdAt ?? baseTime + i * 1000,
      });
    }

    return c.json({ session, workspace, alreadyImported: false }, 201);
  });

  // ---- MCP Servers (Blender MCP, Claude Config Import, Connect/Disconnect) ----

  const mcpContextFor = (workspaceId?: string | null, sessionId?: string | null) =>
    sessions.mcpConnectionContext(workspaceId, sessionId);

  app.get('/api/mcp/servers', (c) => {
    const ctx = mcpContextFor(c.req.query('workspaceId'), c.req.query('sessionId'));
    return c.json({ servers: sessions.mcp.listStatuses(ctx) });
  });

  app.post('/api/mcp/servers', async (c) => {
    const body = (await c.req.json()) as Partial<McpServerConfig> & {
      autoConnect?: boolean;
      workspaceId?: string;
      sessionId?: string;
    };
    const name = body.name?.trim();
    if (!name) return c.json({ error: 'MCP server name is required.' }, 400);
    const transport = body.transport === 'http' ? 'http' : 'stdio';
    if (transport === 'stdio' && !body.command?.trim()) {
      return c.json({ error: 'Command is required for stdio MCP servers.' }, 400);
    }
    if (transport === 'http' && !body.url?.trim()) {
      return c.json({ error: 'URL is required for HTTP MCP servers.' }, 400);
    }
    if (transport === 'http' && body.runsOutsideSandbox === true) {
      return c.json({ error: 'HTTP MCP servers are not sandboxed.' }, 400);
    }

    const id = body.id?.trim() || `mcp_${crypto.randomUUID().slice(0, 10)}`;
    const settings = db.getSettings();
    const prev = (settings.mcpServers ?? []).find((s) => s.id === id);

    const draft: McpServerConfig = {
      id,
      name,
      transport,
      command: transport === 'stdio' ? body.command?.trim() : undefined,
      args: transport === 'stdio' ? (body.args ?? []) : undefined,
      env: transport === 'stdio' ? body.env : undefined,
      url: transport === 'http' ? body.url?.trim() : undefined,
      headers: transport === 'http' ? body.headers : undefined,
      enabled: body.enabled !== false,
      ...(prev?.repoWorkspaceId ? { repoWorkspaceId: prev.repoWorkspaceId } : {}),
      runsOutsideSandbox:
        transport === 'stdio'
          ? typeof body.runsOutsideSandbox === 'boolean'
            ? body.runsOutsideSandbox
            : Boolean(prev?.runsOutsideSandbox)
          : false,
    };

    const config = normalizeMcpServerConfig(draft, prev);
    const existing = (settings.mcpServers ?? []).filter((s) => s.id !== config.id);
    const updatedSettings = db.updateSettings({ mcpServers: [...existing, config] });
    const saved = (updatedSettings.mcpServers ?? []).find((s) => s.id === config.id) ?? config;
    sessions.mcp.upsertServer(saved);

    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    if (body.autoConnect) {
      try {
        const status = await sessions.mcp.connectServer(saved.id, { context: ctx });
        return c.json({ server: status }, 201);
      } catch (err) {
        return c.json(
          {
            server: sessions.mcp.getServerStatus(saved.id, ctx),
            error: err instanceof Error ? err.message : String(err),
          },
          201
        );
      }
    }

    return c.json({ server: sessions.mcp.getServerStatus(saved.id, ctx) }, 201);
  });

  app.patch('/api/mcp/servers/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Partial<McpServerConfig> & {
      workspaceId?: string;
      sessionId?: string;
    };
    const settings = db.getSettings();
    const prev = (settings.mcpServers ?? []).find((s) => s.id === id);
    if (!prev) return c.json({ error: 'MCP server not found.' }, 404);

    const transport =
      body.transport === 'http' || body.transport === 'stdio' ? body.transport : prev.transport;
    if (transport === 'http' && body.runsOutsideSandbox === true) {
      return c.json({ error: 'HTTP MCP servers are not sandboxed.' }, 400);
    }

    const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : prev.name;
    const nextCommand =
      transport === 'stdio'
        ? typeof body.command === 'string'
          ? body.command.trim()
          : prev.command
        : undefined;
    const nextArgs =
      transport === 'stdio' ? (Array.isArray(body.args) ? body.args.map(String) : prev.args ?? []) : undefined;
    const nextUrl =
      transport === 'http' ? (typeof body.url === 'string' ? body.url.trim() : prev.url) : undefined;

    if (transport === 'stdio' && !nextCommand) {
      return c.json({ error: 'Command is required for stdio MCP servers.' }, 400);
    }
    if (transport === 'http' && !nextUrl) {
      return c.json({ error: 'URL is required for HTTP MCP servers.' }, 400);
    }

    const draft: McpServerConfig = {
      ...prev,
      id,
      name: nextName,
      transport,
      command: nextCommand,
      args: nextArgs,
      env: transport === 'stdio' ? (body.env !== undefined ? body.env : prev.env) : undefined,
      url: nextUrl,
      headers: transport === 'http' ? (body.headers !== undefined ? body.headers : prev.headers) : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : prev.enabled,
      runsOutsideSandbox:
        transport === 'stdio'
          ? typeof body.runsOutsideSandbox === 'boolean'
            ? body.runsOutsideSandbox
            : Boolean(prev.runsOutsideSandbox)
          : false,
    };

    const config = normalizeMcpServerConfig(draft, prev);
    const others = (settings.mcpServers ?? []).filter((s) => s.id !== id);
    const updatedSettings = db.updateSettings({ mcpServers: [...others, config] });
    const saved = (updatedSettings.mcpServers ?? []).find((s) => s.id === id) ?? config;
    // Closing affected connections whenever server config or its sandbox exception changes.
    sessions.mcp.upsertServer(saved);

    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    return c.json({
      server: sessions.mcp.getServerStatus(id, ctx),
      servers: sessions.mcp.listStatuses(ctx),
    });
  });

  app.delete('/api/mcp/servers/:id', async (c) => {
    const id = c.req.param('id');
    await sessions.mcp.disconnectServerAsync(id);
    sessions.mcp.removeServer(id);
    const settings = db.getSettings();
    const next = (settings.mcpServers ?? []).filter((s) => s.id !== id);
    db.updateSettings({ mcpServers: next });
    return c.json({ deleted: true });
  });

  app.post('/api/mcp/servers/:id/connect', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      acceptSchemaChange?: boolean;
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    const status = await sessions.mcp.connectServer(c.req.param('id'), {
      acceptSchemaChange: Boolean(body.acceptSchemaChange),
      context: ctx,
    });
    return c.json({ server: status });
  });

  app.post('/api/mcp/servers/:id/accept-schema', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    const status = sessions.mcp.acceptServerSchema(c.req.param('id'), ctx);
    if (!status) return c.json({ error: 'MCP server not found.' }, 404);
    return c.json({ server: status });
  });

  app.post('/api/mcp/servers/:id/disconnect', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    await sessions.mcp.disconnectServerAsync(id, ctx);
    return c.json({ server: sessions.mcp.getServerStatus(id, ctx) });
  });

  app.post('/api/mcp/import-claude', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceId?: string;
      sessionId?: string;
    };
    const ws = body.workspaceId ? db.getWorkspace(body.workspaceId) : null;
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    // Never import repo-local `.mcp.json` or project-scoped MCP entries from an untrusted workspace.
    const repoTrusted = Boolean(ws?.trusted);
    const found = await importClaudeMcpServers(repoTrusted ? ws?.path : undefined);

    if (found.length === 0) {
      return c.json({
        imported: [],
        servers: sessions.mcp.listStatuses(ctx),
        ...(ws && !repoTrusted ? { skippedUntrustedRepo: true } : {}),
      });
    }

    const settings = db.getSettings();
    const merged = new Map<string, McpServerConfig>();
    for (const s of settings.mcpServers ?? []) {
      merged.set(s.name, s);
    }
    const importedNames: string[] = [];
    for (const item of found) {
      const prev = merged.get(item.config.name);
      const isRepoConfig = Boolean(
        ws && (item.source === '.mcp.json' || item.source.startsWith('~/.claude.json ('))
      );
      // An import or `.mcp.json` can NEVER turn `runsOutsideSandbox` on; if command/args changed, it resets to false.
      const keepExistingException =
        prev &&
        prev.runsOutsideSandbox === true &&
        item.config.transport === 'stdio' &&
        !mcpLaunchCommandChanged(prev, item.config);
      const cfg = normalizeMcpServerConfig(
        {
          ...item.config,
          ...(prev ? { id: prev.id } : {}),
          ...(isRepoConfig && ws ? { repoWorkspaceId: ws.id } : {}),
          runsOutsideSandbox: Boolean(keepExistingException),
        },
        prev
      );
      merged.set(cfg.name, cfg);
      sessions.mcp.upsertServer(cfg);
      importedNames.push(`${cfg.name} (${item.source})`);
    }
    db.updateSettings({ mcpServers: Array.from(merged.values()) });

    return c.json({
      imported: importedNames,
      servers: sessions.mcp.listStatuses(ctx),
      ...(ws && !repoTrusted ? { skippedUntrustedRepo: true } : {}),
    });
  });

  /** Saves a one-click setup's server in settings (keeping its old id, never silently enabling runsOutsideSandbox) and connects it. */
  const saveAndConnectSetupServer = async (
    setup: { config: McpServerConfig; steps: BlenderMcpSetupStep[] },
    label: string,
    ctx?: ReturnType<typeof mcpContextFor>,
    customWarnDetail?: string
  ) => {
    const settings = db.getSettings();
    const name = setup.config.name.toLowerCase();
    const prev = (settings.mcpServers ?? []).find(
      (s) => s.name.toLowerCase() === name || s.id === setup.config.id
    );
    const keepExistingException =
      prev &&
      prev.runsOutsideSandbox === true &&
      setup.config.transport === 'stdio' &&
      !mcpLaunchCommandChanged(prev, setup.config);
    const draft: McpServerConfig = {
      ...setup.config,
      ...(prev ? { id: prev.id } : {}),
      runsOutsideSandbox: Boolean(keepExistingException),
    };
    const config = normalizeMcpServerConfig(draft, prev);
    const updatedSettings = db.updateSettings({
      mcpServers: [...(settings.mcpServers ?? []).filter((s) => s.id !== config.id), config],
    });
    const saved = (updatedSettings.mcpServers ?? []).find((s) => s.id === config.id) ?? config;
    sessions.mcp.upsertServer(saved);
    let connectError: string | undefined;
    try {
      const status = await sessions.mcp.connectServer(saved.id, {
        acceptSchemaChange: true,
        context: ctx,
      });
      setup.steps.push({
        id: 'connect',
        label: `Connected to ${label}`,
        status: 'ok',
        detail: `${status.tools.length} tools ready.`,
      });
    } catch (err) {
      connectError = err instanceof Error ? err.message : String(err);
      setup.steps.push({
        id: 'connect',
        label: `${label} connection`,
        status: 'warn',
        detail: customWarnDetail ? `${customWarnDetail} (${connectError})` : connectError,
      });
    }
    return {
      server: sessions.mcp.getServerStatus(saved.id, ctx),
      servers: sessions.mcp.listStatuses(ctx),
      connectError,
    };
  };

  // One-click Godot MCP: finds Godot, ensures Node.js, installs the server, connects it
  app.post('/api/mcp/setup/godot', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      godotPath?: string;
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    const setup = await setupGodotMcp({ godotPath: body.godotPath });
    if (!setup.config.command) return c.json({ ...setup, servers: sessions.mcp.listStatuses(ctx) });
    return c.json({ ...setup, ...(await saveAndConnectSetupServer(setup, 'Godot MCP', ctx)) });
  });

  // One-click Playwright MCP (browser testing): Node.js, @playwright/mcp, a browser, registered everywhere
  app.post('/api/mcp/setup/playwright', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    const setup = await setupPlaywrightMcp(playwrightSetupTestHooks.options);
    if (!setup.config.command) return c.json({ ...setup, servers: sessions.mcp.listStatuses(ctx) });
    return c.json({ ...setup, ...(await saveAndConnectSetupServer(setup, 'Playwright MCP', ctx)) });
  });

  // One-click Context7 MCP (online docs via Streamable HTTP, PC only)
  app.post('/api/mcp/setup/context7', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Set up MCP servers on the PC.' }, 403);
    const body = (await c.req.json().catch(() => ({}))) as {
      apiKey?: string;
      probe?: boolean;
      registerClis?: boolean;
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    const setup = await setupContext7Mcp({
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      probe: Boolean(body.probe),
      registerClis: Boolean(body.registerClis),
      ...context7SetupTestHooks.options,
    });
    return c.json({ ...setup, ...(await saveAndConnectSetupServer(setup, 'Context7 MCP', ctx)) });
  });

  app.post('/api/mcp/setup/blender', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspaceId?: string;
      sessionId?: string;
    };
    const ctx = mcpContextFor(body.workspaceId, body.sessionId);
    const setup = await setupBlenderMcp();
    const res = await saveAndConnectSetupServer(
      setup,
      'Blender MCP',
      ctx,
      'Saved & configured! Open Blender, enable "Interface: Blender MCP" in Add-ons, press N → BlenderMCP → Start MCP Server, then click Connect.'
    );
    return c.json({ ...setup, ...res });
  });

  // ---- Workspaces ----

  const enrichWorkspace = async (ws: ReturnType<LocalCodeDatabase['listWorkspaces']>[number]) => {
    try {
      const st = await sessions.git.getStatus(ws.path);
      return {
        ...ws,
        repoFullName:
          st.isRepo && st.remoteOwner && st.remoteRepo
            ? `${st.remoteOwner}/${st.remoteRepo}`
            : null,
        gitBranch: st.isRepo ? st.branch : null,
      };
    } catch {
      return { ...ws, repoFullName: null, gitBranch: null };
    }
  };

  app.get('/api/workspaces', async (c) => {
    const raw = db.listWorkspaces();
    const workspaces = await Promise.all(raw.map((w) => enrichWorkspace(w)));
    return c.json({ workspaces });
  });

  app.post('/api/workspaces', async (c) => {
    const body = (await c.req.json()) as { path?: string; name?: string };
    const inputPath = body.path?.trim();
    if (!inputPath) {
      return c.json({ error: 'Workspace path is required.' }, 400);
    }
    const resolved = path.resolve(inputPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return c.json({ error: `Directory does not exist: ${resolved}` }, 400);
    }
    const workspace = await enrichWorkspace(db.createOrOpenWorkspace(resolved, body.name));
    return c.json({ workspace }, 201);
  });

  // Change folder (Git panel): `move` moves the folder's contents to a new empty folder, `link`
  // points the group at an existing folder. `?preview=1` only checks and lists what will happen.
  app.post('/api/workspaces/:id/relocate', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { path?: unknown; mode?: unknown };
    try {
      if (c.req.query('preview') === '1') {
        const plan = await planRelocation(db, sessions, c.req.param('id'), body);
        return c.json({ plan });
      }
      const result = await relocateWorkspace(db, sessions, c.req.param('id'), body);
      return c.json({ ...result, workspace: await enrichWorkspace(result.workspace) });
    } catch (err) {
      if (err instanceof RelocateError) return c.json({ error: err.message, code: err.code }, err.status);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Removes a workspace (sidebar group) from AgenticDeck. The folder on disk is never touched;
  // its chats are deleted the same way as single chats (runs aborted, app-made worktrees removed).
  // Default folder for chats that aren't about a specific project (the "New Chat" button)
  app.post('/api/workspaces/default', async (c) => {
    const dir = path.join(getLocalCodeHome(), 'default-workspace');
    fs.mkdirSync(dir, { recursive: true });
    const workspace = db.createOrOpenWorkspace(dir, 'Default folder');
    return c.json({ workspace });
  });

  // Sidebar order of the groups (ids from top to bottom)
  app.put('/api/workspaces/order', async (c) => {
    const { ids } = (await c.req.json()) as { ids?: unknown };
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      return c.json({ error: 'ids must be a list of workspace ids.' }, 400);
    }
    db.reorderWorkspaces(ids);
    return c.json({ ok: true });
  });

  // Sidebar group name; an empty name goes back to the repo/folder name
  app.patch('/api/workspaces/:id', async (c) => {
    const { displayName } = (await c.req.json()) as { displayName?: unknown };
    if (displayName !== null && typeof displayName !== 'string') {
      return c.json({ error: 'displayName must be text or null.' }, 400);
    }
    const ws = db.renameWorkspace(c.req.param('id'), displayName?.trim().slice(0, 200) || null);
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json({ workspace: ws });
  });

  app.delete('/api/workspaces/:id', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ deleted: false });
    const wsSessions = db.listSessions(ws.id);
    if (wsSessions.some((s) => sessions.isRunning(s.id)) && c.req.query('force') !== '1') {
      return c.json({ error: 'A chat in this workspace is still running. Stop it first.' }, 409);
    }
    for (const s of wsSessions) {
      sessions.abortTurn(s.id);
      if (s.worktreePath) {
        await cleanupScopesForPath(s.worktreePath).catch(() => {});
        for (const proc of sessions.processes.list(s.worktreePath)) sessions.processes.stop(proc.id);
        sessions.lsp.stopWorkspace(s.worktreePath);
        await sessions.codeSearch.drop(s.worktreePath);
        await sessions.git.removeWorktree(ws.path, s.worktreePath).catch(() => {});
      }
    }
    await cleanupScopesForPath(ws.path).catch(() => {});
    for (const proc of sessions.processes.list(ws.path)) sessions.processes.stop(proc.id);
    sessions.lsp.stopWorkspace(ws.path);
    await sessions.codeSearch.drop(ws.path);
    const ok = db.deleteWorkspace(ws.id);
    return c.json({ deleted: ok, removedChats: wsSessions.length });
  });

  // ---- Sessions & Turns ----

  app.get('/api/sessions', (c) => {
    const workspaceId = c.req.query('workspaceId');
    const list = db.listSessions(workspaceId || undefined).map((s) => ({
      ...s,
      running: sessions.isRunning(s.id),
      waitingForApproval: sessions.isWaitingForApproval(s.id),
    }));
    return c.json({ sessions: list });
  });

  // Sidebar order of chats within a group (ids from top to bottom)
  app.put('/api/sessions/order', async (c) => {
    const { ids } = (await c.req.json()) as { ids?: unknown };
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      return c.json({ error: 'ids must be a list of session ids.' }, 400);
    }
    db.reorderSessions(ids);
    return c.json({ ok: true });
  });

  // Activity board: every running chat across workspaces, with approval waits
  app.get('/api/activity', (c) => c.json({ entries: sessions.activity() }));

  registerAuditRoutes(app, db);
  registerProjectPlanRoutes(app, sessions.projectPlans);

  // Planned work, finish times and predicted quota use (no model calls)
  app.get('/api/forecast', async (c) => c.json(await sessions.forecast()));

  app.post('/api/sessions', async (c) => {
    const body = (await c.req.json()) as {
      workspaceId?: string;
      title?: string;
      backend?: SessionBackend;
      modelId?: string | null;
      approvalMode?: ApprovalMode;
      enabledMcpServers?: string[];
      isolatedWorktree?: boolean;
      branchName?: string;
    };
    if (!body.workspaceId) {
      return c.json({ error: 'workspaceId is required.' }, 400);
    }
    const workspace = db.getWorkspace(body.workspaceId);
    if (!workspace) {
      return c.json({ error: 'Workspace not found.' }, 404);
    }

    const sessionId = `sess_${crypto.randomUUID().slice(0, 10)}`;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;
    let worktreeSetup: WorktreeSetupRunResult | undefined;

    if (body.isolatedWorktree) {
      const isRepo = await sessions.git.isGitRepo(workspace.path);
      if (!isRepo) {
        return c.json(
          { error: 'Isolated git worktrees require the workspace to be a git repository with at least one commit.' },
          400
        );
      }
      const branch =
        body.branchName?.trim() || `local-code/${sessionId.replace(/^sess_/, '')}`;
      const wtDir = path.join(getLocalCodeHome(), 'worktrees', workspace.id, sessionId);
      const created = await sessions.git.createWorktree(workspace.path, branch, wtDir);
      worktreePath = created.path;
      worktreeBranch = created.branch;
      worktreeSetup = await sessions.runWorktreeSetupForWorkspace(workspace.id, workspace.path, created.path);
    }

    const session = db.createSession({
      id: sessionId,
      workspaceId: body.workspaceId,
      title: body.title || (worktreeBranch ? `Branch: ${worktreeBranch}` : undefined),
      backend: body.backend ?? 'lmstudio',
      modelId: body.modelId,
      approvalMode: body.approvalMode,
      enabledMcpServers: body.enabledMcpServers ?? [],
      worktreePath,
      worktreeBranch,
    });
    return c.json({ session, ...(worktreeSetup ? { worktreeSetup } : {}) }, 201);
  });

  app.patch('/api/sessions/:id', async (c) => {
    const body = (await c.req.json()) as Partial<{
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
      thinkingMode: ThinkingMode;
      chatSyncFullHistory: boolean;
      planFirst: boolean;
    }>;
    if (body.title !== undefined) {
      const title = String(body.title).trim().slice(0, 200);
      if (!title) return c.json({ error: 'Title cannot be empty.' }, 400);
      body.title = title;
    }
    // The recap and Plan first switches are per machine and not chat content: don't touch updated_at for them alone
    const { chatSyncFullHistory, planFirst, ...contentPatch } = body;
    const saveSwitches = (id: string) => {
      if (chatSyncFullHistory !== undefined) db.setChatSyncFullHistory(id, Boolean(chatSyncFullHistory));
      if (planFirst !== undefined) sessions.setPlanFirst(id, Boolean(planFirst));
      return c.json({ session: db.getSession(id) });
    };
    if (
      (chatSyncFullHistory !== undefined || planFirst !== undefined) &&
      Object.values(contentPatch).every((v) => v === undefined)
    ) {
      if (!db.getSession(c.req.param('id'))) return c.json({ error: 'Session not found.' }, 404);
      return saveSwitches(c.req.param('id'));
    }
    const updated = db.updateSession(c.req.param('id'), {
      title: body.title,
      backend: body.backend,
      modelId: body.modelId,
      approvalMode: body.approvalMode,
      enabledMcpServers: body.enabledMcpServers,
      claudeModel: body.claudeModel,
      antigravityModel: body.antigravityModel,
      codexModel: body.codexModel,
      systemPromptPresetId: body.systemPromptPresetId,
      systemPromptOverride: body.systemPromptOverride,
      includeProjectInstructions: body.includeProjectInstructions,
      thinkingMode: body.thinkingMode,
    });
    if (!updated) return c.json({ error: 'Session not found.' }, 404);
    return saveSwitches(updated.id);
  });

  const deleteSessionById = async (id: string): Promise<boolean> => {
    const existing = db.getSession(id);
    sessions.abortTurn(id);
    if (existing?.worktreePath) {
      await cleanupScopesForPath(existing.worktreePath).catch(() => {});
      for (const proc of sessions.processes.list(existing.worktreePath)) {
        sessions.processes.stop(proc.id);
      }
      sessions.lsp.stopWorkspace(existing.worktreePath);
      await sessions.codeSearch.drop(existing.worktreePath);
      const ws = db.getWorkspace(existing.workspaceId);
      if (ws) {
        await sessions.git.removeWorktree(ws.path, existing.worktreePath);
      }
    }
    const ok = db.deleteSession(id);
    sessions.drafts.remove(id);
    sessions.queue.removeSession(id);
    await sessions.native.deleteSessionSlots(id).catch(() => {});
    return ok;
  };

  app.delete('/api/sessions/:id', async (c) => {
    const id = c.req.param('id');
    const softParam = c.req.query('soft');
    const soft = softParam === '1' || softParam === 'true';
    if (soft) {
      const existing = db.getSession(id);
      if (existing && !existing.worktreePath) {
        sessions.abortTurn(id);
        const ok = db.softDeleteSession(id);
        sessions.drafts.remove(id);
        sessions.queue.removeSession(id);
        await sessions.native.deleteSessionSlots(id).catch(() => {});
        sessions.chains.onSessionDeleted(id);
        sessions.projectPlans.refreshKnown();
        return c.json({ deleted: ok, undoable: ok });
      }
    }
    const ok = await deleteSessionById(id);
    sessions.chains.onSessionDeleted(id);
    sessions.projectPlans.refreshKnown();
    return c.json({ deleted: ok, undoable: false });
  });

  app.post('/api/sessions/:id/restore', (c) => {
    const id = c.req.param('id');
    const session = db.restoreSession(id);
    if (!session) return c.json({ error: 'Session not found or not deleted' }, 404);
    sessions.projectPlans.refreshKnown();
    return c.json({ session });
  });

  // ---- Composer drafts (shared by every window and the phone remote) ----
  app.get('/api/drafts', (c) => c.json({ drafts: sessions.drafts.list() }));

  app.put('/api/drafts/:key', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; clientId?: unknown };
    try {
      const event = sessions.drafts.set(
        c.req.param('key'),
        typeof body.text === 'string' ? body.text : '',
        typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : undefined
      );
      return c.json({ key: event.key, updatedAt: event.updatedAt });
    } catch (err) {
      if (err instanceof DraftError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  app.get('/api/sessions/:id/messages', (c) => {
    const id = c.req.param('id');
    const session = db.getSession(id);
    if (!session) return c.json({ error: 'Session not found.' }, 404);
    return c.json({
      session,
      running: sessions.isRunning(id),
      live: sessions.liveState(id),
      messages: db.listMessages(id, true),
      checkpoints: db.listCheckpoints(id),
      pendingApprovals: sessions.getPendingApprovals(id),
      turnUsage: db.listTurnUsage(id),
      turnFailures: db.listTurnFailures(id),
      codexExecTurns: db.listCodexExecTurns(id),
      terminalHandoff: sessions.terminals.get(id),
    });
  });

  app.post('/api/sessions/:id/turns', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as {
      prompt?: string;
      modelId?: string;
      attachments?: MessageAttachment[];
    };
    const prompt = body.prompt?.trim() ?? '';
    const attachments = Array.isArray(body.attachments) ? body.attachments : [];
    if (!prompt && attachments.length === 0) {
      return c.json({ error: 'prompt or at least one attachment is required.' }, 400);
    }
    try {
      const started = await sessions.startTurn(id, prompt, body.modelId, attachments);
      return c.json(started, 202);
    } catch (err) {
      if (err instanceof TerminalHandoffError) return c.json({ error: err.message }, err.status);
      if (err instanceof WorkspaceTrustError) return c.json({ error: err.message }, err.status);
      if (err instanceof SandboxUnavailableError) {
        return c.json({ error: err.message, code: 'sandbox_unavailable' }, 400);
      }
      throw err;
    }
  });

  // ---- "Check game visually" (folders with a project.godot) ----
  app.get('/api/sessions/:id/godot-check', async (c) => c.json(await sessions.godotCheckInfo(c.req.param('id'))));

  app.post('/api/sessions/:id/godot-check', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { scene?: unknown; criteria?: unknown; modelId?: unknown };
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
    try {
      const input = { scene: text(body.scene), criteria: text(body.criteria), modelId: text(body.modelId) };
      return c.json(await sessions.startGodotCheck(c.req.param('id'), input), 202);
    } catch (err) {
      if (err instanceof GodotCheckError) {
        return c.json({ error: err.message, code: err.code }, err.code === 'busy' || err.code === 'cancelled' ? 409 : 400);
      }
      if (err instanceof TerminalHandoffError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  app.delete('/api/sessions/:id/godot-check', (c) => {
    sessions.cancelGodotCheck(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.post('/api/sessions/:id/plan/approve', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      backend?: SessionBackend;
      modelId?: string | null;
      effort?: ThinkingMode;
    };
    const hasOverride = body.backend !== undefined || body.effort !== undefined;
    try {
      const result = await sessions.approvePlan(
        c.req.param('id'),
        hasOverride ? { backend: body.backend, modelId: body.modelId, effort: body.effort } : body.modelId ?? undefined
      );
      return c.json(result, 202);
    } catch (err) {
      if (err instanceof PlanApprovalError || err instanceof TerminalHandoffError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  // ---- Turn queue: send when no other chat is running in the folder ----
  app.get('/api/sessions/:id/repo-activity', (c) => c.json(sessions.repoActivity({ sessionId: c.req.param('id') })));
  app.get('/api/workspaces/:id/repo-activity', (c) => c.json(sessions.repoActivity({ workspaceId: c.req.param('id') })));
  app.get('/api/turn-queue', (c) => c.json({ queue: sessions.queue.list() }));

  app.post('/api/sessions/:id/turn-queue', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { prompt?: unknown; modelId?: unknown; attachments?: unknown; waitForRepo?: unknown };
    try {
      const item = sessions.queueTurn(
        c.req.param('id'),
        typeof body.prompt === 'string' ? body.prompt : '',
        typeof body.modelId === 'string' ? body.modelId : undefined,
        Array.isArray(body.attachments) ? (body.attachments as MessageAttachment[]) : [],
        body.waitForRepo === true
      );
      return c.json({ queued: item }, 201);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.delete('/api/turn-queue/:id', (c) => {
    const removed = sessions.queue.remove(c.req.param('id'));
    return c.json({ removed });
  });

  // ---- Job chains: job prompts run one after another, each in its own new chat ----
  const chainRoute = async (c: Context, fn: () => unknown, status: 200 | 201 = 200) => {
    try {
      return c.json({ chain: await fn() }, status);
    } catch (err) {
      const code = err instanceof ChainError ? err.status : 400;
      return c.json({ error: (err as Error).message }, code);
    }
  };
  app.get('/api/job-chains', (c) => c.json({ chains: sessions.chains.list(c.req.query('workspaceId') || undefined) }));
  const chainInput = async (c: Context): Promise<CreateChainInput> => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined,
      sourceSessionId: typeof body.sourceSessionId === 'string' ? body.sourceSessionId : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      autoResume: body.autoResume === true,
      allowAgentFallback: body.allowAgentFallback === true,
      fallbackAgents: body.fallbackAgents,
      allowParallel: body.allowParallel === true,
      maxParallel: body.maxParallel,
      verifyCommand: body.verifyCommand,
      maxVerifyRetries: body.maxVerifyRetries,
      allowSensitiveEdits: body.allowSensitiveEdits === true,
      deliveryMode: body.deliveryMode,
      planLink: body.planLink,
      prBaseBranch: body.prBaseBranch,
      prDraft: body.prDraft,
      waitForCiChecks: body.waitForCiChecks,
      startAfter: body.startAfter,
      jobs: Array.isArray(body.jobs) ? (body.jobs as JobInput[]) : [],
    };
  };
  app.post('/api/job-chains', async (c) => {
    const input = await chainInput(c);
    // A chain made from a phase's job-list chat belongs to that phase
    input.planLink ??= sessions.projectPlans.chainLink(input.sourceSessionId);
    return chainRoute(c, () => sessions.chains.create(input), 201);
  });
  // Read-only: the forecast if this unsaved chain started now (no model calls, nothing stored)
  app.post('/api/job-chains/preview', async (c) => {
    try {
      return c.json(await sessions.previewChain(await chainInput(c)));
    } catch (err) {
      return c.json({ error: (err as Error).message }, err instanceof ChainError ? err.status : 400);
    }
  });
  app.get('/api/job-chains/:id', (c) => {
    const chain = sessions.chains.get(c.req.param('id'));
    return chain ? c.json({ chain }) : c.json({ error: 'Job chain not found' }, 404);
  });
  app.patch('/api/job-chains/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return chainRoute(c, () => sessions.chains.update(c.req.param('id'), body));
  });
  app.post('/api/job-chains/:id/pause', (c) => chainRoute(c, () => sessions.chains.pause(c.req.param('id'))));
  app.post('/api/job-chains/:id/resume', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return chainRoute(c, () =>
      sessions.chains.resume(c.req.param('id'), {
        fromJobId: typeof body.fromJobId === 'string' ? body.fromJobId : undefined,
        fresh: body.fresh === true,
      })
    );
  });
  app.post('/api/job-chains/:id/cancel', (c) => chainRoute(c, () => sessions.chains.cancel(c.req.param('id'))));
  app.delete('/api/job-chains/:id', async (c) => {
    const queryFlag = c.req.query('deleteChats');
    const body = (await c.req.json().catch(() => ({}))) as { deleteChats?: unknown };
    const deleteChats = queryFlag === '1' || queryFlag === 'true' || body.deleteChats === true;
    let chain;
    try {
      chain = sessions.chains.delete(c.req.param('id'));
    } catch (err) {
      const code = err instanceof ChainError ? err.status : 400;
      return c.json({ error: (err as Error).message }, code);
    }
    const deletedSessionIds: string[] = [];
    if (deleteChats) {
      const seen = new Set<string>();
      for (const job of chain.jobs) {
        if (!job.sessionId || job.sessionId === chain.sourceSessionId || seen.has(job.sessionId)) continue;
        seen.add(job.sessionId);
        if (await deleteSessionById(job.sessionId)) deletedSessionIds.push(job.sessionId);
      }
    }
    return c.json({ deleted: true, deletedSessionIds });
  });
  app.post('/api/job-chains/:id/job-edit', (c) => chainRoute(c, () => sessions.chains.startJobEdit(c.req.param('id'))));
  app.put('/api/job-chains/:id/job-edit', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { jobs?: unknown };
    return chainRoute(c, () => sessions.chains.finishJobEdit(c.req.param('id'), body.jobs as JobInput[]));
  });
  app.put('/api/job-chains/:id/pending-jobs', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { jobs?: unknown };
    return chainRoute(c, () => sessions.chains.editPendingJobs(c.req.param('id'), body.jobs as JobInput[]));
  });

  app.delete('/api/sessions/:id/messages/:messageId', (c) => {
    try {
      const result = sessions.deleteMessage(c.req.param('id'), c.req.param('messageId'));
      return c.json(result);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  app.post('/api/sessions/:id/messages/:messageId/rerun', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { prompt?: string };
    try {
      const started = await sessions.rerunFrom(
        c.req.param('id'),
        c.req.param('messageId'),
        typeof body.prompt === 'string' ? body.prompt : undefined
      );
      return c.json(started, 202);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  app.post('/api/sessions/:id/abort', (c) => {
    const aborted = sessions.abortTurn(c.req.param('id'));
    return c.json({ aborted });
  });

  // `/btw`: side question, never stored in the chat or its CLI session
  app.post('/api/sessions/:id/btw', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { question?: string };
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) return c.json({ error: 'question is required.' }, 400);
    if (!db.getSession(c.req.param('id'))) return c.json({ error: 'Session not found.' }, 404);
    try {
      return c.json(await sessions.askSideQuestion(c.req.param('id'), question, c.req.raw.signal));
    } catch (err) {
      if (err instanceof SandboxUnavailableError) {
        return c.json({ error: err.message, code: 'sandbox_unavailable' }, 400);
      }
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  // `/compact` for local-model chats
  app.post('/api/sessions/:id/compact', (c) => {
    try {
      return c.json(sessions.compactNow(c.req.param('id')));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 409);
    }
  });

  // `/mcp` in a Claude Code chat: the servers the CLI itself loads (`claude mcp list` in the chat's folder)
  app.get('/api/sessions/:id/cli-mcp', async (c) => {
    const session = db.getSession(c.req.param('id'));
    if (!session) return c.json({ error: 'Session not found.' }, 404);
    const workspace = db.getWorkspace(session.workspaceId);
    if (!workspace) return c.json({ error: 'Workspace not found.' }, 404);
    try {
      const runtimeSafety = sessions.workspaceRuntimeSafety(workspace);
      await sessions.assertSandboxReady(runtimeSafety.sandbox);
      const output = await listClaudeCliMcpServers(
        session.worktreePath || workspace.path,
        sessions.sideQuestionTestHooks.binaryOverride,
        {
          envHygiene: runtimeSafety.envHygiene,
          sandbox: runtimeSafety.sandbox,
        }
      );
      return c.json({ output });
    } catch (err) {
      if (err instanceof SandboxUnavailableError) {
        return c.json({ error: err.message, code: 'sandbox_unavailable' }, 400);
      }
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  // `{ continue: true }`: "Continue in terminal" (the chat's saved conversation, any of the three CLIs).
  // Without it, the MCP panel's button: Claude Code's own `/mcp` menu is interactive and can't run in
  // print mode, so a new `claude` opens in the chat's folder for the user to type `/mcp` there
  app.post('/api/sessions/:id/cli-terminal', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { continue?: boolean };
    if (body.continue) {
      try {
        return c.json({ opened: true, ...(await sessions.terminals.continueInTerminal(c.req.param('id'))) });
      } catch (err) {
        const status = err instanceof TerminalHandoffError ? err.status : 502;
        return c.json({ error: (err as Error).message }, status);
      }
    }
    const session = db.getSession(c.req.param('id'));
    if (!session) return c.json({ error: 'Session not found.' }, 404);
    if (session.backend !== 'claude-code') return c.json({ error: 'Only Claude Code chats can open a Claude Code terminal.' }, 400);
    const workspace = db.getWorkspace(session.workspaceId);
    if (!workspace) return c.json({ error: 'Workspace not found.' }, 404);
    const cwd = session.worktreePath || workspace.path;
    try {
      await openClaudeTerminal(cwd, { launcher: sessions.sideQuestionTestHooks.terminalLauncher });
      return c.json({ opened: true, cwd });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502);
    }
  });

  app.post('/api/sessions/:id/cli-terminal/return', async (c) => {
    try {
      return c.json(await sessions.terminals.returnToChat(c.req.param('id')));
    } catch (err) {
      const status = err instanceof TerminalHandoffError ? err.status : 500;
      return c.json({ error: (err as Error).message }, status);
    }
  });

  app.post('/api/sessions/:id/approvals/:approvalId', async (c) => {
    const approvalId = c.req.param('approvalId');
    const body = (await c.req.json()) as ApprovalDecision;
    const ok = sessions.resolveApproval(approvalId, {
      approved: Boolean(body.approved),
      feedback: body.feedback,
      upgradeMode: body.upgradeMode,
      rememberPermission: Boolean(body.rememberPermission),
    });
    if (!ok) {
      return c.json({ error: 'Pending approval not found or already resolved.' }, 404);
    }
    return c.json({ resolved: true });
  });

  app.get('/api/sessions/:id/checkpoints', (c) => {
    return c.json({ checkpoints: db.listCheckpoints(c.req.param('id')) });
  });

  app.post('/api/sessions/:id/checkpoints/:checkpointId/restore', async (c) => {
    const session = db.getSession(c.req.param('id'));
    if (!session) return c.json({ error: 'Session not found.' }, 404);
    const workspace = db.getWorkspace(session.workspaceId);
    if (!workspace) return c.json({ error: 'Workspace not found.' }, 404);
    const cp = db.getCheckpoint(c.req.param('checkpointId'));
    if (!cp || cp.sessionId !== session.id) {
      return c.json({ error: 'Checkpoint not found.' }, 404);
    }
    const targetDir = session.worktreePath || workspace.path;
    const result = await sessions.checkpoints.restoreCheckpoint(targetDir, cp.commitSha);
    return c.json({ restored: true, checkpoint: cp, ...result });
  });

  // ---- Change review (per-hunk Accept / Reject on a turn's checkpoint) ----

  const reviewContext = (sessionId: string, checkpointId: string) => {
    const session = db.getSession(sessionId);
    if (!session) return { error: 'Session not found.' } as const;
    const workspace = db.getWorkspace(session.workspaceId);
    if (!workspace) return { error: 'Workspace not found.' } as const;
    const cp = db.getCheckpoint(checkpointId);
    if (!cp || cp.sessionId !== session.id) return { error: 'Checkpoint not found.' } as const;
    return { session, cp, cwd: session.worktreePath || workspace.path } as const;
  };

  app.get('/api/sessions/:id/checkpoints/:checkpointId/review', async (c) => {
    const ctx = reviewContext(c.req.param('id'), c.req.param('checkpointId'));
    if ('error' in ctx) return c.json({ error: ctx.error }, 404);
    try {
      const review = await getChangeReview(ctx.cwd, ctx.cp.commitSha);
      return c.json({ checkpoint: ctx.cp, ...review });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/sessions/:id/checkpoints/:checkpointId/review/reject', async (c) => {
    const ctx = reviewContext(c.req.param('id'), c.req.param('checkpointId'));
    if ('error' in ctx) return c.json({ error: ctx.error }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { path?: string; hunkId?: string };
    if (!body.path) return c.json({ error: 'path is required.' }, 400);
    try {
      const { gitSync } = await sessions.rejectReviewChange(ctx.session, ctx.cp, {
        path: body.path,
        hunkId: body.hunkId || undefined,
      });
      const review = await getChangeReview(ctx.cwd, ctx.cp.commitSha);
      return c.json({ rejected: true, gitSync, checkpoint: ctx.cp, ...review });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof ChangeReviewConflictError || /Wait for the turn/.test(message) ? 409 : 400;
      return c.json({ error: message }, status);
    }
  });

  // ---- Git Operations ----

  app.get('/api/workspaces/:id/git/status', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const [status, branches, defaultBase] = await Promise.all([
      sessions.git.getStatus(ws.path),
      sessions.git.listBranches(ws.path),
      sessions.git.getDefaultBaseBranch(ws.path),
    ]);
    return c.json({ status, branches, defaultBase });
  });

  app.get('/api/workspaces/:id/git/diff', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const staged = c.req.query('staged') === 'true';
    const base = c.req.query('base') || undefined;
    const filePath = c.req.query('file') || undefined;
    const diff = await sessions.git.getDiff(ws.path, { staged, base, filePath });
    return c.json({ diff });
  });

  app.post('/api/workspaces/:id/git/branch', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json()) as { name?: string; create?: boolean };
    const name = body.name?.trim();
    if (!name) return c.json({ error: 'Branch name is required.' }, 400);
    if (body.create) {
      await sessions.git.createBranch(ws.path, name, true);
    } else {
      await sessions.git.checkoutBranch(ws.path, name);
    }
    const status = await sessions.git.getStatus(ws.path);
    return c.json({ status });
  });

  app.post('/api/workspaces/:id/git/commit', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json()) as { message?: string; files?: string[] };
    const result = await sessions.git.stageAndCommit(ws.path, body.message ?? '', body.files);
    return c.json(result);
  });

  app.post('/api/workspaces/:id/git/commit-message', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      modelId?: string;
      mainModelId?: string;
    };
    const status = await sessions.git.getStatus(ws.path);
    const diff = await sessions.git.getDiff(ws.path);
    const summary = status.files.map((f) => `${f.indexStatus}${f.workTreeStatus} ${f.path}`).join('\n');
    const message = await sessions.smallJobs.run(
      {
        modelId: body.modelId,
        mainModelId: body.mainModelId,
        promptTokens: estimateMessagesTokens(commitMessagePrompt(diff, summary)),
        replyTokens: COMMIT_MESSAGE_TOKENS,
      },
      // A small model's thinking would use up the short reply
      ({ llm, modelId, isHelper }) => generateCommitMessage(llm, modelId, diff, summary, isHelper ? 'none' : undefined)
    );
    return c.json({ message });
  });

  app.post('/api/workspaces/:id/git/init', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      remoteUrl?: string;
      defaultBranch?: string;
    };
    await sessions.git.initRepo(ws.path, {
      remoteUrl: body.remoteUrl,
      defaultBranch: body.defaultBranch,
    });
    if (body.remoteUrl?.trim()) {
      const token = await sessions.credentials.getGitHubToken();
      await sessions.git.fetchOrigin(ws.path, { token: token ?? undefined }).catch(() => undefined);
    }
    const [status, branches, defaultBase] = await Promise.all([
      sessions.git.getStatus(ws.path),
      sessions.git.listBranches(ws.path),
      sessions.git.getDefaultBaseBranch(ws.path),
    ]);
    return c.json({ status, branches, defaultBase });
  });

  app.post('/api/workspaces/:id/git/remote', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json()) as { remoteUrl?: string; fetch?: boolean };
    const remoteUrl = body.remoteUrl?.trim();
    if (!remoteUrl) return c.json({ error: 'remoteUrl is required.' }, 400);
    await sessions.git.setRemoteOrigin(ws.path, remoteUrl);
    if (body.fetch !== false) {
      const token = await sessions.credentials.getGitHubToken();
      await sessions.git.fetchOrigin(ws.path, { token: token ?? undefined }).catch(() => undefined);
    }
    const [status, branches, defaultBase] = await Promise.all([
      sessions.git.getStatus(ws.path),
      sessions.git.listBranches(ws.path),
      sessions.git.getDefaultBaseBranch(ws.path),
    ]);
    return c.json({ status, branches, defaultBase });
  });

  app.post('/api/workspaces/:id/git/fetch', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const token = await sessions.credentials.getGitHubToken();
    await sessions.git.fetchOrigin(ws.path, { token: token ?? undefined });
    const [status, branches, defaultBase] = await Promise.all([
      sessions.git.getStatus(ws.path),
      sessions.git.listBranches(ws.path),
      sessions.git.getDefaultBaseBranch(ws.path),
    ]);
    return c.json({ status, branches, defaultBase });
  });

  // ---- GitHub Repositories & Clone ----

  app.get('/api/github/repos', async (c) => {
    const token = await sessions.credentials.getGitHubToken();
    if (!token) return c.json({ error: 'Not connected to GitHub.' }, 401);
    const repos = await sessions.github.listRepos(token);
    const defaultCloneRoot = path.join(os.homedir(), 'local_code_repos');
    return c.json({ repos, defaultCloneRoot });
  });

  app.get('/api/github/repos/:owner/:repo/branches', async (c) => {
    const token = await sessions.credentials.getGitHubToken();
    if (!token) return c.json({ error: 'Not connected to GitHub.' }, 401);
    const branches = await sessions.github.listRepoBranches(
      token,
      c.req.param('owner'),
      c.req.param('repo')
    );
    return c.json({ branches });
  });

  app.post('/api/github/repos/clone', async (c) => {
    const body = (await c.req.json()) as {
      cloneUrl?: string;
      repoName?: string;
      branch?: string;
      targetDir?: string;
    };
    const cloneUrl = body.cloneUrl?.trim();
    if (!cloneUrl) return c.json({ error: 'cloneUrl is required.' }, 400);

    const safeName =
      (body.repoName?.trim() || path.basename(cloneUrl, '.git')).replace(/[^a-zA-Z0-9._-]/g, '_') ||
      'repo';
    const targetDir = path.resolve(
      body.targetDir?.trim() || path.join(os.homedir(), 'local_code_repos', safeName)
    );

    const token = await sessions.credentials.getGitHubToken();

    // If the target directory already exists and is a git repo, just open/switch its branch cleanly
    if (fs.existsSync(targetDir)) {
      const isExistingRepo = await sessions.git.isGitRepo(targetDir);
      if (!isExistingRepo) {
        return c.json(
          { error: `Folder already exists and is not a git repo: ${targetDir}. Choose a different target folder.` },
          400
        );
      }
      await sessions.git.fetchOrigin(targetDir, { token: token ?? undefined }).catch(() => undefined);
      if (body.branch?.trim()) {
        await sessions.git.checkoutBranch(targetDir, body.branch.trim());
      }
    } else {
      await sessions.git.cloneRepo(cloneUrl, targetDir, {
        branch: body.branch?.trim() || undefined,
        token: token ?? undefined,
      });
    }

    const workspace = await enrichWorkspace(db.createOrOpenWorkspace(targetDir, safeName));
    const existingSessions = db.listSessions(workspace.id);
    const session =
      existingSessions[0] ?? db.createSession({ workspaceId: workspace.id, title: 'New Chat' });
    return c.json({ workspace, session, clonedPath: targetDir }, 201);
  });

  // ---- GitHub Auth (PAT, gh CLI auto-detect, and OAuth Device Flow) ----

  app.get('/api/auth/github/status', async (c) => {
    const hasClientId = Boolean(db.getSettings().githubClientId);
    const connected = async (token: string) => {
      const user = await sessions.github.getViewer(token);
      const { legacy } = await sessions.credentials.getGitHubLogin();
      if (legacy && (await readGhToken()) === token) await sessions.credentials.useGhLogin(token);
      const { viaGh } = await sessions.credentials.getGitHubLogin();
      return c.json({ connected: true, user, hasClientId, ghCliAvailable: false, viaGh });
    };
    const token = await sessions.credentials.getGitHubToken();
    let rejected = false;
    if (token) {
      try {
        return await connected(token);
      } catch (err) {
        rejected = err instanceof Error && err.message.includes('(401)');
      }
    }
    const ghToken = await readGhToken();
    // Older versions stored a copy of gh's token, which dies when gh renews it: use gh itself
    if (rejected && ghToken && ghToken !== token && (await sessions.credentials.getGitHubLogin()).legacy) {
      try {
        await sessions.github.getViewer(ghToken);
        await sessions.credentials.useGhLogin(ghToken);
        return await connected(ghToken);
      } catch {
        // Fall through to "not connected"
      }
    }
    const { locked } = await sessions.credentials.getProtection();
    return c.json({ connected: false, user: null, hasClientId, ghCliAvailable: Boolean(ghToken), locked });
  });

  app.post('/api/auth/github/token', async (c) => {
    const body = (await c.req.json()) as { token?: string };
    const token = body.token?.trim();
    if (!token) {
      return c.json({ error: 'GitHub Personal Access Token is required.' }, 400);
    }
    await sessions.credentials.assertUnlocked();
    const user = await sessions.github.getViewer(token);
    await sessions.credentials.setGitHubToken(token);
    return c.json({ connected: true, user });
  });

  app.post('/api/auth/github/import-gh', async (c) => {
    await sessions.credentials.assertUnlocked();
    const ghToken = await readGhToken();
    if (!ghToken) {
      return c.json(
        { error: 'No active GitHub CLI (`gh`) login found on this machine.' },
        400
      );
    }
    const user = await sessions.github.getViewer(ghToken);
    await sessions.credentials.useGhLogin(ghToken);
    return c.json({ connected: true, user });
  });

  app.post('/api/auth/github/device/start', async (c) => {
    await sessions.credentials.assertUnlocked();
    const body = (await c.req.json().catch(() => ({}))) as { clientId?: string };
    const settings = db.getSettings();
    const clientId = body.clientId?.trim() || settings.githubClientId;
    if (body.clientId?.trim() && body.clientId.trim() !== settings.githubClientId) {
      db.updateSettings({ githubClientId: body.clientId.trim() });
    }
    const device = await sessions.github.startDeviceFlow(clientId);
    return c.json(device);
  });

  app.post('/api/auth/github/device/poll', async (c) => {
    const body = (await c.req.json()) as { deviceCode?: string; clientId?: string };
    if (!body.deviceCode) {
      return c.json({ error: 'deviceCode is required.' }, 400);
    }
    const settings = db.getSettings();
    const clientId = body.clientId?.trim() || settings.githubClientId;
    const poll = await sessions.github.pollDeviceFlow(clientId, body.deviceCode);

    if (poll.status === 'authorized') {
      await sessions.credentials.setGitHubToken(poll.accessToken, poll.renewal);
      const user = await sessions.github.getViewer(poll.accessToken);
      return c.json({ status: 'authorized', user });
    }
    return c.json(poll);
  });

  // 1-click GitHub tooling: installs gh, signs it in, wires git credentials & identity
  app.post('/api/auth/github/setup-cli', async (c) => {
    let token = await sessions.credentials.getGitHubToken();
    let user = token ? await sessions.github.getViewer(token).catch(() => null) : null;
    if (!user) token = null;

    const { renews: tokenRenews } = await sessions.credentials.getGitHubLogin();
    let setup = await setupGitHubCli({ token, tokenRenews, user });
    if (setup.importedToken) {
      // gh was already signed in but AgenticDeck was not: adopt gh's login, then finish setup with it
      const imported = setup.importedToken;
      const importedUser = await sessions.github.getViewer(imported).catch(() => null);
      if (importedUser) {
        await sessions.credentials.useGhLogin(imported);
        token = imported;
        user = importedUser;
        setup = await setupGitHubCli({ token, user });
      }
    }

    const { importedToken: _omit, ...result } = setup;
    return c.json({ ...result, connected: Boolean(user), user });
  });

  app.post('/api/auth/github/logout', async (c) => {
    await sessions.credentials.clearGitHubToken();
    return c.json({ loggedOut: true });
  });

  // ---- GitHub Pull Requests ----

  app.get('/api/workspaces/:id/github/prs', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const token = await sessions.credentials.getGitHubToken();
    if (!token) return c.json({ error: 'Not connected to GitHub.' }, 401);
    const remote = await sessions.git.getRemoteRepo(ws.path);
    if (!remote) return c.json({ error: 'No GitHub origin remote configured.' }, 400);

    const state = (c.req.query('state') as 'open' | 'closed' | 'all') || 'open';
    const prs = await sessions.github.listPullRequests(token, remote.owner, remote.repo, state);
    return c.json({ owner: remote.owner, repo: remote.repo, prs });
  });

  app.post('/api/workspaces/:id/github/prs/draft', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      base?: string;
      /** Chosen for this request; `mainModelId` is only the main model to use without the helper */
      modelId?: string;
      mainModelId?: string;
      sessionId?: string;
    };
    const status = await sessions.git.getStatus(ws.path);
    if (!status.branch) return c.json({ error: 'Detached HEAD.' }, 400);
    const base = body.base || (await sessions.git.getDefaultBaseBranch(ws.path));
    const commits = await sessions.git.getLogSummary(ws.path, base);
    const diff =
      (await sessions.git.getDiff(ws.path, { base }).catch(() => '')) ||
      (await sessions.git.getDiff(ws.path));

    let contextHint: string | undefined;
    if (body.sessionId) {
      const sess = db.getSession(body.sessionId);
      if (sess) contextHint = sess.title;
    }

    const params = { branch: status.branch, base, commits, diff, contextHint };
    const draft = await sessions.smallJobs.run(
      {
        modelId: body.modelId,
        mainModelId: body.mainModelId,
        promptTokens: estimateMessagesTokens(prDraftPrompt(params)),
        replyTokens: PR_DRAFT_TOKENS,
      },
      ({ llm, modelId, isHelper }) => generatePrDraft(llm, modelId, params, isHelper ? 'none' : undefined)
    );
    return c.json({ ...draft, head: status.branch, base });
  });

  app.post('/api/workspaces/:id/github/prs', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const token = await sessions.credentials.getGitHubToken();
    if (!token) return c.json({ error: 'Not connected to GitHub.' }, 401);
    const remote = await sessions.git.getRemoteRepo(ws.path);
    if (!remote) return c.json({ error: 'No GitHub origin remote configured.' }, 400);

    const body = (await c.req.json()) as {
      title?: string;
      body?: string;
      head?: string;
      base?: string;
      draft?: boolean;
      push?: boolean;
    };

    const status = await sessions.git.getStatus(ws.path);
    const head = body.head?.trim() || status.branch;
    if (!head) return c.json({ error: 'No active branch to create a PR from.' }, 400);
    const base = body.base?.trim() || (await sessions.git.getDefaultBaseBranch(ws.path));
    const title = body.title?.trim();
    if (!title) return c.json({ error: 'PR title is required.' }, 400);

    if (body.push !== false) {
      await sessions.git.pushBranch(ws.path, head, { token, setUpstream: true });
    }

    const pr = await sessions.github.createPullRequest(token, remote.owner, remote.repo, {
      title,
      body: body.body ?? '',
      head,
      base,
      draft: Boolean(body.draft),
    });
    return c.json({ pr }, 201);
  });

  app.get('/api/workspaces/:id/github/prs/:number/comments', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const token = await sessions.credentials.getGitHubToken();
    if (!token) return c.json({ error: 'Not connected to GitHub.' }, 401);
    const remote = await sessions.git.getRemoteRepo(ws.path);
    if (!remote) return c.json({ error: 'No GitHub origin remote configured.' }, 400);

    const prNumber = Number(c.req.param('number'));
    const comments = await sessions.github.getPullRequestComments(
      token,
      remote.owner,
      remote.repo,
      prNumber
    );
    return c.json({ comments });
  });

  // ---- Managed Background Processes (Dev Servers & Live Preview) ----

  app.get('/api/workspaces/:id/processes', (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const sessionId = c.req.query('sessionId');
    const sess = sessionId ? db.getSession(sessionId) : null;
    const effectivePath = sess?.worktreePath || ws.path;
    const list = sessions.processes.list().filter(
      (p) => p.workspacePath === effectivePath || p.workspacePath === ws.path
    );
    return c.json({ processes: list });
  });

  app.post('/api/workspaces/:id/processes', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json()) as {
      command?: string;
      name?: string;
      sessionId?: string;
    };
    const command = body.command?.trim();
    if (!command) return c.json({ error: 'command is required.' }, 400);
    const sess = body.sessionId ? db.getSession(body.sessionId) : null;
    const effectivePath = sess && sess.workspaceId === ws.id && sess.worktreePath ? sess.worktreePath : ws.path;
    const runtimeSafety = sessions.workspaceRuntimeSafety(ws);
    await sessions.assertSandboxReady(runtimeSafety.sandbox);
    const proc = sessions.processes.start({
      workspacePath: effectivePath,
      command,
      name: body.name,
      sandbox: runtimeSafety.sandbox,
      envHygiene: runtimeSafety.sandbox ? runtimeSafety.envHygiene : undefined,
    });
    return c.json({ process: proc }, 201);
  });

  app.delete('/api/workspaces/:id/processes/:procId', (c) => {
    const ok = sessions.processes.stop(c.req.param('procId'));
    if (!ok) return c.json({ error: 'Process not found.' }, 404);
    return c.json({ stopped: true });
  });

  app.get('/api/workspaces/:id/processes/:procId/logs', (c) => {
    const procId = c.req.param('procId');
    const proc = sessions.processes.get(procId);
    if (!proc) return c.json({ error: 'Process not found.' }, 404);
    const tail = Number(c.req.query('tail') ?? 120) || 120;
    return c.json({ process: proc, logs: sessions.processes.getLogs(procId, tail) });
  });

  // ---- @ mentions (composer picker) ----
  app.get('/api/workspaces/:id/mentions', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const sessionId = c.req.query('sessionId');
    const sess = sessionId ? db.getSession(sessionId) : null;
    const effectivePath = sess?.worktreePath || ws.path;
    const entries = await mentionSuggestions(sessions.mentionContext(effectivePath), c.req.query('q') ?? '', 30);
    return c.json({ entries });
  });

  // ---- Schedules: prompts or job lists that start by themselves ----
  const scheduleRoute = async (c: Context, fn: () => unknown, status: 200 | 201 = 200) => {
    try {
      return c.json({ schedule: await fn() }, status);
    } catch (err) {
      return c.json({ error: (err as Error).message }, err instanceof ChainError ? err.status : 400);
    }
  };
  const scheduleBody = async (c: Context) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  app.get('/api/schedules', (c) => c.json({ schedules: sessions.schedules.list() }));
  app.post('/api/schedules', async (c) => {
    const body = await scheduleBody(c);
    return scheduleRoute(c, () => sessions.schedules.create(body), 201);
  });
  app.patch('/api/schedules/:id', async (c) => {
    const body = await scheduleBody(c);
    return scheduleRoute(c, () => sessions.schedules.update(c.req.param('id')!, body));
  });
  app.delete('/api/schedules/:id', (c) =>
    scheduleRoute(c, () => {
      sessions.schedules.remove(c.req.param('id'));
      return null;
    })
  );
  app.post('/api/schedules/:id/run', (c) => scheduleRoute(c, () => sessions.schedules.runNow(c.req.param('id'))));

  // ---- Saved prompts (per workspace: .localcode/prompts + .claude/commands) ----
  app.get('/api/workspaces/:id/prompts', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json({ prompts: await listSavedPrompts(ws.path) });
  });

  // Skills and custom commands the chat's CLI agent runs itself (empty for the other backends)
  app.get('/api/workspaces/:id/agent-commands', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json({ commands: await listAgentCommands(c.req.query('backend') ?? '', ws.path) });
  });

  app.put('/api/workspaces/:id/prompts/:name', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { body?: unknown; description?: unknown };
    try {
      const prompt = await saveSavedPrompt(
        ws.path,
        c.req.param('name'),
        typeof body.body === 'string' ? body.body : '',
        typeof body.description === 'string' ? body.description : undefined
      );
      return c.json({ prompt });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete('/api/workspaces/:id/prompts/:name', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const deleted = await deleteSavedPrompt(ws.path, c.req.param('name'));
    return deleted ? c.json({ ok: true }) : c.json({ error: 'No saved prompt with that name.' }, 404);
  });

  // ---- Code review ----
  const reviewRoute = async (c: Context, run: () => unknown) => {
    try {
      return c.json((await run()) as object);
    } catch (err) {
      const status = err instanceof ReviewError ? err.status : 400;
      return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  };

  app.post('/api/workspaces/:id/reviews', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as StartReviewInput;
    if (!body.target || !body.backend) return c.json({ error: 'target and backend are required.' }, 400);
    return reviewRoute(c, async () => ({ session: await sessions.reviews.start(c.req.param('id'), body) }));
  });

  app.get('/api/sessions/:id/review', (c) => reviewRoute(c, () => sessions.reviews.get(c.req.param('id'))));

  app.post('/api/sessions/:id/review/post', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { indexes?: number[] };
    return reviewRoute(c, () => sessions.reviews.post(c.req.param('id'), body.indexes));
  });

  app.post('/api/sessions/:id/review/fix', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { indexes?: number[] };
    return reviewRoute(c, () => sessions.reviews.fix(c.req.param('id'), body.indexes));
  });

  // "Fix and re-review" loop of a review chat or of the chat its fixes run in (null when none)
  app.get('/api/sessions/:id/review-loop', (c) =>
    reviewRoute(c, () => ({ loop: sessions.reviews.loopOf(c.req.param('id')) }))
  );

  app.post('/api/review-loops/:id/stop', (c) =>
    reviewRoute(c, () => ({ loop: sessions.reviews.stopLoop(c.req.param('id')) }))
  );

  app.get('/api/workspaces/:id/auto-review', (c) => {
    if (!db.getWorkspace(c.req.param('id'))) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json({ settings: sessions.reviews.getAutoReview(c.req.param('id')) });
  });

  app.put('/api/workspaces/:id/auto-review', async (c) => {
    if (!db.getWorkspace(c.req.param('id'))) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Partial<AutoReviewSettings>;
    return c.json({ settings: sessions.reviews.setAutoReview(c.req.param('id'), body) });
  });

  // ---- Workspace security & sandbox ----
  app.get('/api/sandbox/availability', async (c) => {
    const availability = await sessions.detectSandboxes();
    return c.json(availability);
  });

  app.get('/api/workspaces/:id/security', (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const security = db.getWorkspaceSecurity(ws.id)!;
    return c.json({ security, workspace: ws });
  });

  app.put('/api/workspaces/:id/security', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const validSandboxModes: SandboxMode[] = ['off', 'bwrap', 'container'];
    if (body.sandboxMode !== undefined && !validSandboxModes.includes(body.sandboxMode as SandboxMode)) {
      return c.json({ error: 'sandboxMode must be "off", "bwrap", or "container".' }, 400);
    }
    const patch: Partial<WorkspaceSecuritySettings> = {};
    if (typeof body.trusted === 'boolean') patch.trusted = body.trusted;
    if (typeof body.allowAutonomousAutoAll === 'boolean') patch.allowAutonomousAutoAll = body.allowAutonomousAutoAll;
    if (typeof body.baselineSafetyEnabled === 'boolean') patch.baselineSafetyEnabled = body.baselineSafetyEnabled;
    if (body.sandboxMode !== undefined) patch.sandboxMode = body.sandboxMode as SandboxMode;
    if (typeof body.sandboxAllowNetwork === 'boolean') patch.sandboxAllowNetwork = body.sandboxAllowNetwork;
    if (body.sandboxContainerImage === null || typeof body.sandboxContainerImage === 'string') {
      patch.sandboxContainerImage = body.sandboxContainerImage;
    }
    if (body.sandboxExtraReadOnlyPaths !== undefined) {
      const checked = validateSandboxExtraReadOnlyPaths(body.sandboxExtraReadOnlyPaths);
      if (!checked.ok) return c.json({ error: checked.error }, 400);
      patch.sandboxExtraReadOnlyPaths = checked.paths;
    }
    const prevSecurity = db.getWorkspaceSecurity(ws.id)!;
    const updated = db.updateWorkspaceSecurity(ws.id, patch);
    if (!updated) return c.json({ error: 'Workspace not found.' }, 404);
    const security = db.getWorkspaceSecurity(ws.id)!;
    const sandboxChanged =
      prevSecurity.sandboxMode !== security.sandboxMode ||
      prevSecurity.sandboxAllowNetwork !== security.sandboxAllowNetwork ||
      (prevSecurity.sandboxContainerImage ?? null) !== (security.sandboxContainerImage ?? null) ||
      JSON.stringify(prevSecurity.sandboxExtraReadOnlyPaths ?? []) !==
        JSON.stringify(security.sandboxExtraReadOnlyPaths ?? []);
    if (sandboxChanged) {
      await sessions.mcp.disconnectWorkspace(ws.id, ws.path);
    }
    return c.json({ security, workspace: updated });
  });

  // ---- Permission rules (per workspace) ----
  app.get('/api/workspaces/:id/permission-rules', (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json({ rules: db.getPermissionRules(ws.id) });
  });

  app.put('/api/workspaces/:id/permission-rules', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { rules?: unknown };
    const rules = sanitizePermissionRules(body.rules);
    db.setPermissionRules(ws.id, rules);
    return c.json({ rules });
  });

  // ---- Skills and hooks (local models) ----
  /** A worktree chat reads the files of its worktree. */
  const skillsAndHooksFolder = (workspaceId: string, sessionId?: string) => {
    const ws = db.getWorkspace(workspaceId);
    if (!ws) return null;
    const session = sessionId ? db.getSession(sessionId) : null;
    return { ws, path: (session?.workspaceId === ws.id && session.worktreePath) || ws.path };
  };
  const hooksStatus = async (workspaceId: string, folder: string, workspaceTrusted: boolean) => {
    if (!workspaceTrusted) {
      return {
        exists: false,
        hash: null,
        trusted: false,
        hooks: [],
        error: null,
      };
    }
    const file = await loadHooksFile(folder);
    return {
      exists: Boolean(file),
      hash: file?.hash ?? null,
      trusted: Boolean(file) && db.getTrustedHooksHash(workspaceId) === file?.hash,
      hooks: (file?.hooks ?? []).map(({ event, matcher, command }) => ({ event, matcher, command })),
      error: file?.error ?? null,
    };
  };

  app.get('/api/workspaces/:id/skills', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const skills = await listSkills(target.path);
    return c.json({ skills: skills.map(({ name, description, file }) => ({ name, description, file })) });
  });

  app.get('/api/workspaces/:id/hooks', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json(await hooksStatus(target.ws.id, target.path, Boolean(target.ws.trusted)));
  });

  app.put('/api/workspaces/:id/hooks/trust', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { hash?: unknown };
    if (typeof body.hash !== 'string' || !body.hash) {
      db.setTrustedHooksHash(target.ws.id, null);
    } else {
      if (!target.ws.trusted) {
        return c.json({ error: 'This workspace is untrusted. Trust the workspace before trusting its hooks.' }, 403);
      }
      // Only what the user has seen can be trusted
      const file = await loadHooksFile(target.path);
      if (file?.hash !== body.hash) {
        return c.json({ error: 'The hooks file changed. Review it again before trusting it.' }, 409);
      }
      db.setTrustedHooksHash(target.ws.id, file.hash);
    }
    return c.json(await hooksStatus(target.ws.id, target.path, Boolean(target.ws.trusted)));
  });

  // ---- Worktree setup trust (.localcode/worktree.json) ----
  const worktreeSetupStatus = async (workspaceId: string, repoRoot: string) => {
    const status = await loadWorktreeSetup(repoRoot);
    const trustedHash = db.getWorktreeSetupTrustHash(workspaceId);
    return {
      exists: status.exists,
      commands: status.commands,
      timeoutSeconds: status.timeoutSeconds,
      hash: status.hash,
      trusted: Boolean(status.hash && trustedHash && status.hash === trustedHash),
      error: status.error ?? null,
    };
  };

  app.get('/api/workspaces/:id/worktree-setup', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json(await worktreeSetupStatus(ws.id, ws.path));
  });

  app.put('/api/workspaces/:id/worktree-setup/trust', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Manage worktree setup trust on the PC.' }, 403);
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { hash?: unknown };
    if (typeof body.hash !== 'string' || !body.hash) {
      db.setWorktreeSetupTrustHash(ws.id, null);
    } else {
      const status = await loadWorktreeSetup(ws.path);
      if (!status.exists || status.error || status.hash !== body.hash) {
        return c.json({ error: 'The worktree setup file changed. Review it again before trusting it.' }, 409);
      }
      db.setWorktreeSetupTrustHash(ws.id, status.hash);
    }
    return c.json(await worktreeSetupStatus(ws.id, ws.path));
  });

  // ---- Project memory (.localcode/memory.md) ----
  app.get('/api/workspaces/:id/memory', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const result = await readProjectMemory(target.path);
    return c.json({ ...result, maxChars: PROJECT_MEMORY_MAX_CHARS, maxLines: PROJECT_MEMORY_MAX_LINES });
  });

  app.put('/api/workspaces/:id/memory', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { content?: unknown };
    if (typeof body.content !== 'string') {
      return c.json({ error: 'content must be a string.' }, 400);
    }
    const result = await writeProjectMemory(target.path, body.content);
    return c.json({ ...result, maxChars: PROJECT_MEMORY_MAX_CHARS, maxLines: PROJECT_MEMORY_MAX_LINES });
  });

  app.delete('/api/workspaces/:id/memory', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const deleted = await clearProjectMemory(target.path);
    return c.json({ ok: true, deleted });
  });

  // ---- Curated starter skills (obra/superpowers MIT) ----
  app.get('/api/workspaces/:id/starter-skills', async (c) => {
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const skills = await listStarterSkills(target.path);
    return c.json({ skills });
  });

  app.post('/api/workspaces/:id/starter-skills/install', async (c) => {
    if (fromPhone(c)) return c.json({ error: 'Install starter skills on the PC.' }, 403);
    const target = skillsAndHooksFolder(c.req.param('id'), c.req.query('sessionId'));
    if (!target) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { skillId?: unknown; overwrite?: unknown };
    const skillId = typeof body.skillId === 'string' ? body.skillId.trim() : '';
    if (!skillId) return c.json({ error: 'skillId is required.' }, 400);
    const result = await installStarterSkill(target.path, skillId, {
      overwrite: Boolean(body.overwrite),
      fetchFn: starterSkillsTestHooks.fetchFn,
    });
    const skills = await listStarterSkills(target.path);
    return c.json({ ...result, skills }, result.ok ? 200 : 400);
  });

  // ---- Code diagnostics (local models) ----
  app.get('/api/language-servers', async (c) => {
    const ws = db.getWorkspace(c.req.query('workspaceId') ?? '');
    return c.json({ servers: await sessions.lsp.detect(ws?.path) });
  });

  app.get('/api/workspaces/:id/check-command', (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json({ command: db.getCheckCommand(ws.id) });
  });

  app.put('/api/workspaces/:id/check-command', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { command?: unknown };
    db.setCheckCommand(ws.id, typeof body.command === 'string' ? body.command : null);
    return c.json({ command: db.getCheckCommand(ws.id) });
  });

  // ---- Search by meaning (local models) ----
  app.get('/api/workspaces/:id/code-search', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    return c.json(await sessions.codeSearch.status(ws.id, ws.path));
  });

  app.put('/api/workspaces/:id/code-search', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown };
    await sessions.codeSearch.setEnabled(ws.id, ws.path, body.enabled === true);
    return c.json(await sessions.codeSearch.status(ws.id, ws.path));
  });

  app.post('/api/workspaces/:id/code-search/rebuild', async (c) => {
    const ws = db.getWorkspace(c.req.param('id'));
    if (!ws) return c.json({ error: 'Workspace not found.' }, 404);
    await sessions.codeSearch.rebuild(ws.id, ws.path);
    return c.json(await sessions.codeSearch.status(ws.id, ws.path));
  });

  app.post('/api/code-search/model', (c) => c.json({ job: sessions.codeSearch.downloadModel() }, 202));

  // ---- Local image preview for clicked chat file:// links ----
  app.get('/api/local-image', async (c) => {
    const rawPath = c.req.query('path') ?? '';
    const result = await readLocalImage(rawPath);
    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }
    return new Response(new Uint8Array(result.data), {
      status: 200,
      headers: {
        'Content-Type': result.mimeType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  // ---- Optional Static Web UI Serving (Embedded SEA assets or disk dist) ----

  if (embeddedWebAssets && Object.keys(embeddedWebAssets).length > 0) {
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const key = reqPath in embeddedWebAssets ? reqPath : '/index.html';
      const b64 = embeddedWebAssets[key];
      if (!b64) return c.notFound();
      const ext = path.extname(key);
      const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
      const buf = Buffer.from(b64, 'base64');
      return new Response(buf, { headers: { 'Content-Type': mime } });
    });
  } else if (webDistDir && fs.existsSync(webDistDir)) {
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const safeRel = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
      let target = path.join(webDistDir, safeRel);
      const inside = path.relative(webDistDir, target);
      if (inside.startsWith('..') || path.isAbsolute(inside) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        target = path.join(webDistDir, 'index.html');
      }
      const ext = path.extname(target);
      const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
      const data = fs.readFileSync(target);
      return new Response(data, { headers: { 'Content-Type': mime } });
    });
  }

  return app;
}
