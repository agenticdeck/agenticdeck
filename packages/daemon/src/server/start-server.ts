import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { WebSocket, WebSocketServer } from 'ws';
import { connectGitHubLogin, type AgentEvent, type AppSettings, type CredentialStore, type GitHubService } from '@local-code/core';
import { LocalCodeDatabase } from '../db/database.js';
import { SessionManager } from '../runtime/session-manager.js';
import { PushNotificationService } from '../runtime/push-notifications.js';
import { createDaemonApp, pushTestHooks } from './app.js';
import { isAllowedOrigin, isLocalHost } from './request-guard.js';
import {
  generateLocalAuthToken,
  getLocalAuthFilePath,
  removeLocalAuthFile,
  verifyLocalAuthHeaders,
  writeLocalAuthFile,
} from './local-auth.js';
import { Hono } from 'hono';
import { pairPageHtml, parseCookie, REMOTE_COOKIE, RemoteAccess } from './remote-access.js';

export interface StartDaemonOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  webDistDir?: string;
  embeddedWebAssets?: Record<string, string>;
  github?: GitHubService;
  credentials?: CredentialStore;
  /** Look for new agent CLI versions at start and daily (off in tests). */
  cliUpdateChecks?: boolean;
  /** Use this computer's gh login and renew browser sign-ins. Off by default so tests never touch a real login. */
  githubLogin?: boolean;
  /** Optional explicit per-launch token (useful for deterministic tests). */
  localAuthToken?: string;
  /** Override where `daemon-auth.json` is written, or `false` to skip writing (e.g. smoke tests). */
  localAuthFilePath?: string | false;
  /** Called whenever settings are saved through the HTTP API. */
  onSettingsChanged?: (settings: AppSettings) => void;
}

export interface RunningDaemon {
  port: number;
  url: string;
  localAuthToken: string;
  db: LocalCodeDatabase;
  sessions: SessionManager;
  close: () => Promise<void>;
}

function resolveDefaultWebDistDir(): string | undefined {
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      const dir = path.dirname(fileURLToPath(import.meta.url));
      return path.resolve(dir, '../../../web/dist');
    }
  } catch {
    // Running inside bundled CJS/SEA
  }
  return undefined;
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.LOCAL_CODE_PORT ?? 4111);

  const db = new LocalCodeDatabase(options.dbPath);
  const sessions = new SessionManager(db, {
    github: options.github,
    credentials: options.credentials,
  });
  if (options.githubLogin) connectGitHubLogin(sessions.credentials, sessions.github);

  const globalAssets = (
    globalThis as { __LOCAL_CODE_WEB_ASSETS__?: Record<string, string> }
  ).__LOCAL_CODE_WEB_ASSETS__;

  const remote = new RemoteAccess(db);
  const push = new PushNotificationService({
    getConfig: () => db.getPushNotificationsConfig(),
    getSubscriptions: () => db.listWebPushSubscriptions(),
    removeSubscription: (idOrEndpoint) => {
      db.removeWebPushSubscription(idOrEndpoint);
    },
    getVapidKeys: () => db.getVapidKeys(),
    fetchFn: (input, init) => (pushTestHooks.fetchFn ?? fetch)(input, init),
  });
  const chainLastPause = new Map<string, string>();
  push.attach({
    subscribe: (listener) => {
      const unsubSessions = sessions.subscribe((event) => {
        if (event.type === 'tool_approval_required') {
          const title = db.getSession(event.sessionId)?.title;
          listener({
            kind: 'approval',
            sessionId: event.sessionId,
            title: title ? `Approval needed: ${title}` : 'Approval needed',
            body: `${event.request.toolCall.name} is waiting for approval.`,
          });
        } else if (event.type === 'turn_error') {
          const title = db.getSession(event.sessionId)?.title;
          listener({
            kind: 'turn_error',
            sessionId: event.sessionId,
            title: title ? `Turn failed: ${title}` : 'Turn failed',
            body: event.error || 'An agent turn stopped with an error.',
          });
        }
      });
      const unsubChains = sessions.chains.subscribe((event) => {
        if (event.type === 'job_chain_deleted') {
          chainLastPause.delete(event.chainId);
          return;
        }
        const { chain } = event;
        if (chain.status !== 'paused') {
          chainLastPause.delete(chain.id);
          return;
        }
        const reason = chain.pauseReason ?? 'paused';
        if (reason === 'user') return;
        const sig = `${chain.status}:${reason}:${chain.pauseMessage ?? ''}`;
        if (chainLastPause.get(chain.id) === sig) return;
        chainLastPause.set(chain.id, sig);
        const pausedJob = chain.jobs.find((j) => j.status === 'paused');
        listener({
          kind: 'chain_pause',
          chainId: chain.id,
          reason,
          sessionId: pausedJob?.sessionId ?? chain.sourceSessionId ?? undefined,
          title:
            reason === 'merge_conflict'
              ? `Merge conflict: ${chain.title}`
              : reason === 'verify_failed'
                ? `Verification failed: ${chain.title}`
                : reason === 'sensitive_changes'
                  ? `Sensitive changes need review: ${chain.title}`
                  : reason === 'ci_failed'
                    ? `CI checks failed: ${chain.title}`
                  : `Job chain paused: ${chain.title}`,
          body: chain.pauseMessage || pausedJob?.message || `Job chain paused (${reason}).`,
        });
      });
      const unsubPlanAlerts = sessions.projectPlans.subscribeNotifications((event) => {
        listener(event);
      });
      return () => {
        unsubSessions();
        unsubChains();
        unsubPlanAlerts();
      };
    },
  });

  const localAuthToken =
    options.localAuthToken !== undefined ? options.localAuthToken : generateLocalAuthToken();
  if (!localAuthToken) {
    throw new Error('localAuthToken must not be empty.');
  }

  const app = createDaemonApp({
    db,
    sessions,
    remote,
    push,
    localHost: host,
    localAuthToken,
    webDistDir: options.webDistDir ?? resolveDefaultWebDistDir(),
    embeddedWebAssets: options.embeddedWebAssets ?? globalAssets,
    onSettingsChanged: options.onSettingsChanged,
  });

  const server = await new Promise<Server>((resolve, reject) => {
    const s = serve(
      {
        fetch: app.fetch,
        port,
        hostname: host,
      },
      () => {
        (s as unknown as Server).off('error', onStartupError);
        resolve(s as unknown as Server);
      }
    );

    const onStartupError = (err: Error) => {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      reject(err);
    };

    (s as unknown as Server).once('error', onStartupError);
  });

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    // Other websites must not read chat events or answer approvals; local clients must present the launch token
    verifyClient: (
      info: { origin?: string; req: import('node:http').IncomingMessage },
      callback: (res: boolean, code?: number, message?: string) => void
    ) => {
      if (!isLocalHost(info.req.headers.host, host) || !isAllowedOrigin(info.origin || undefined, info.req.headers.host)) {
        callback(false, 403, 'Forbidden');
        return;
      }
      if (!verifyLocalAuthHeaders(info.req.headers, localAuthToken)) {
        callback(false, 401, 'Unauthorized');
        return;
      }
      callback(true);
    },
  });
  wss.on('connection', (ws) => handleConnection(ws));

  interface ClientSub {
    ws: WebSocket;
    sessionId: string | null;
  }
  const clients = new Set<ClientSub>();

  function handleConnection(ws: WebSocket): void {
    const sub: ClientSub = { ws, sessionId: null };
    clients.add(sub);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          sessionId?: string;
          approvalId?: string;
          approved?: boolean;
          feedback?: string;
        };
        if (msg.type === 'subscribe') {
          sub.sessionId = msg.sessionId ?? null;
          // Restore the chat's live activity (phase, real start times, streamed text) in this window
          if (sub.sessionId && ws.readyState === ws.OPEN) {
            const live = sessions.liveState(sub.sessionId);
            const event: AgentEvent = { type: 'turn_live_state', sessionId: sub.sessionId, turnId: live.turnId ?? '', live };
            ws.send(JSON.stringify(event));
          }
        } else if (msg.type === 'approval' && msg.approvalId) {
          sessions.resolveApproval(msg.approvalId, {
            approved: Boolean(msg.approved),
            feedback: msg.feedback,
          });
        }
      } catch {
        // Ignore invalid WS frames
      }
    });

    ws.on('close', () => {
      clients.delete(sub);
    });
    // A broken frame is reported here; without a listener it would stop the whole app
    ws.on('error', () => ws.terminate());
  }

  // ---- Optional LAN listener for the phone remote: every request needs a paired device ----
  remote.listen = async (remotePort: number) => {
    const remoteApp = new Hono();
    const cookieOf = (token: string) =>
      `${REMOTE_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${60 * 60 * 24 * 365}`;
    remoteApp.use('/pair', async (c, next) => {
      await next();
      c.header('X-Frame-Options', 'DENY');
      c.header('Referrer-Policy', 'no-referrer');
    });
    remoteApp.get('/pair', (c) => c.html(pairPageHtml(undefined, c.req.query('code'))));
    remoteApp.post('/pair', async (c) => {
      const form = await c.req.parseBody();
      try {
        const token = remote.pair(String(form.code ?? ''), String(form.name ?? '') || (c.req.header('user-agent') ?? '').slice(0, 60));
        c.header('Set-Cookie', cookieOf(token));
        return c.redirect('/', 303);
      } catch (err) {
        return c.html(pairPageHtml((err as Error).message), 401);
      }
    });
    remoteApp.all('*', async (c) => {
      const token =
        parseCookie(c.req.header('cookie'), REMOTE_COOKIE) ?? c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
      if (!remote.verify(token)) {
        if (c.req.path.startsWith('/api/')) return c.json({ error: 'Not paired. Open /pair on this device.' }, 401);
        return c.redirect('/pair', 302);
      }
      // Pairing and device management stay on the PC only; Web Push registration is allowed for paired phones
      const allowedRemotePushPaths = new Set([
        '/api/remote/push/vapid-public-key',
        '/api/remote/push/subscribe',
        '/api/remote/push/unsubscribe',
      ]);
      if (c.req.path.startsWith('/api/remote') && !allowedRemotePushPaths.has(c.req.path)) {
        return c.json({ error: 'Manage remote access from the PC.' }, 403);
      }
      return app.fetch(c.req.raw, { viaPhoneRemote: true });
    });

    const lan = await new Promise<Server>((resolve, reject) => {
      const s = serve({ fetch: remoteApp.fetch, port: remotePort, hostname: '0.0.0.0' }, () => resolve(s as unknown as Server));
      (s as unknown as Server).once('error', reject);
    });
    const lanWss = new WebSocketServer({ noServer: true });
    const socketDevice = new Map<WebSocket, string>();
    remote.onRevoked = (deviceId) => {
      for (const [ws, id] of socketDevice) if (id === deviceId) ws.terminate();
    };
    lan.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      const device = remote.verify(parseCookie(req.headers.cookie, REMOTE_COOKIE));
      // Cookies are shared by every port of an address, so another server on this PC must be refused by Origin
      const sameSite = isAllowedOrigin(req.headers.origin, req.headers.host);
      if (!req.url?.startsWith('/ws') || !device || !sameSite) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      lanWss.handleUpgrade(req, socket, head, (ws) => {
        socketDevice.set(ws, device.id);
        ws.on('close', () => socketDevice.delete(ws));
        handleConnection(ws);
      });
    });
    return {
      close: async () => {
        for (const ws of lanWss.clients) ws.terminate();
        await new Promise<void>((r) => lanWss.close(() => r()));
        lan.closeAllConnections?.();
        await new Promise<void>((r) => lan.close(() => r()));
      },
    };
  };
  await remote.startIfEnabled();

  // Small events every open window needs for all chats (sidebar spinner, background push results);
  // streaming events stay limited to the chat a client has open.
  const broadcastToAll = new Set<AgentEvent['type']>([
    'session_status',
    'git_sync',
    'turn_file_conflict',
    'review_started',
    'plan_first_changed',
    'review_loop_updated',
  ]);
  const unsubscribe = sessions.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (client.sessionId && client.sessionId !== event.sessionId && !broadcastToAll.has(event.type)) continue;
      client.ws.send(payload);
    }
  });

  const unsubscribeProcs = sessions.processes.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });

  // Composer drafts follow the user between the PC and the phone
  const unsubscribeDrafts = sessions.drafts.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });

  // Queued messages: every window shows the sidebar badge and the message under its chat
  const unsubscribeQueue = sessions.queue.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });
  // Messages queued before a restart: their folders are free now
  sessions.scheduleQueueDrain();

  // Job chains: progress for every window; chains running before a restart continue
  const unsubscribeChains = sessions.chains.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });
  void sessions.chains.start();

  // Schedules: run while the daemon is up
  const unsubscribeSchedules = sessions.schedules.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });
  void sessions.schedules.start();

  // Plans: a plan file or the state of one of its phases changed
  const unsubscribePlans = sessions.projectPlans.subscribe((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });
  void sessions.projectPlans.start();

  // Agent CLI updates: every window reads the state again when it changes
  const unsubscribeCliUpdates = sessions.cliUpdates.subscribe(() => {
    const payload = JSON.stringify({ type: 'cli_updates_changed' });
    for (const client of clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      client.ws.send(payload);
    }
  });
  if (options.cliUpdateChecks) sessions.cliUpdates.start();

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${host}:${boundPort}`;

  const authFilePath =
    options.localAuthFilePath === false
      ? null
      : (options.localAuthFilePath ?? getLocalAuthFilePath());
  if (authFilePath) {
    writeLocalAuthFile(
      {
        token: localAuthToken,
        port: boundPort,
        pid: process.pid,
        createdAt: Date.now(),
      },
      authFilePath
    );
  }

  return {
    port: boundPort,
    url,
    localAuthToken,
    db,
    sessions,
    close: async () => {
      if (authFilePath) {
        removeLocalAuthFile(authFilePath, localAuthToken);
      }
      await sessions.stopAllTurns();
      unsubscribe();
      unsubscribeProcs();
      unsubscribeDrafts();
      unsubscribeQueue();
      unsubscribeChains();
      unsubscribeSchedules();
      unsubscribePlans();
      // A running update is left to finish: the app never kills it
      sessions.cliUpdates.stop();
      unsubscribeCliUpdates();
      push.dispose();
      sessions.processes.stopAll();
      await sessions.mcp.disconnectAllAsync();
      sessions.cliAuth.disposeAll();
      await remote.stop();
      await sessions.native.close();
      await sessions.voice.close();
      for (const client of clients) {
        client.ws.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
