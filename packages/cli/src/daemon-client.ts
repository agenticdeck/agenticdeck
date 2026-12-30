import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalMode,
  CheckpointInfo,
  GitHubAuthState,
  GitHubDeviceCode,
  GitHubUser,
  GitStatusInfo,
  ModelInfo,
  Session,
  StoredMessage,
  Workspace,
} from '@local-code/core';
import { readLocalAuthFile, startDaemon, type RunningDaemon } from '@local-code/daemon';
import { WebSocket } from 'ws';

export interface DaemonConnection {
  baseUrl: string;
  authToken: string | null;
  embeddedDaemon: RunningDaemon | null;
}

function readTokenForPort(port: number): string | null {
  const record = readLocalAuthFile();
  if (!record) return null;
  return record.port === port ? record.token : null;
}

export async function ensureDaemon(port = Number(process.env.LOCAL_CODE_PORT ?? 4111)): Promise<DaemonConnection> {
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${baseUrl}/api/health`);
    if (res.ok) {
      return { baseUrl, authToken: readTokenForPort(port), embeddedDaemon: null };
    }
  } catch {
    // Daemon not running yet — start embedded daemon cleanly
  }

  const daemon = await startDaemon({ port, host: '127.0.0.1', githubLogin: true });
  return { baseUrl: daemon.url, authToken: daemon.localAuthToken, embeddedDaemon: daemon };
}

export class DaemonHttpClient {
  constructor(
    readonly baseUrl: string,
    readonly authToken?: string | null
  ) {}

  private resolveAuthToken(): string | null {
    if (this.authToken !== undefined) return this.authToken;
    try {
      const u = new URL(this.baseUrl);
      const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      return readTokenForPort(port);
    } catch {
      return readLocalAuthFile()?.token ?? null;
    }
  }

  private async req<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (!headers.has('Authorization')) {
      const token = this.resolveAuthToken();
      if (token) headers.set('Authorization', `Bearer ${token}`);
    }
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(String(data.error ?? `HTTP ${res.status}`));
    }
    return data as T;
  }

  health() {
    return this.req<{ ok: boolean; name: string; version: string }>('/api/health');
  }

  listModels() {
    return this.req<{ connected: boolean; models: ModelInfo[]; error?: string }>('/api/models');
  }

  openWorkspace(dirPath: string) {
    return this.req<{ workspace: Workspace }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath }),
    });
  }

  listSessions(workspaceId: string) {
    return this.req<{ sessions: Session[] }>(`/api/sessions?workspaceId=${encodeURIComponent(workspaceId)}`);
  }

  createSession(input: {
    workspaceId: string;
    title?: string;
    modelId?: string | null;
    approvalMode?: ApprovalMode;
    isolatedWorktree?: boolean;
    branchName?: string;
  }) {
    return this.req<{ session: Session }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateSession(id: string, patch: Partial<{ title: string; modelId: string | null; approvalMode: ApprovalMode }>) {
    return this.req<{ session: Session }>(`/api/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  getMessages(sessionId: string) {
    return this.req<{
      session: Session;
      running: boolean;
      messages: StoredMessage[];
      checkpoints: CheckpointInfo[];
    }>(`/api/sessions/${sessionId}/messages`);
  }

  sendTurn(sessionId: string, prompt: string, modelId?: string) {
    return this.req<{ turnId: string; userMessage: StoredMessage }>(`/api/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({ prompt, modelId }),
    });
  }

  abortTurn(sessionId: string) {
    return this.req<{ aborted: boolean }>(`/api/sessions/${sessionId}/abort`, { method: 'POST' });
  }

  resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision) {
    return this.req<{ resolved: boolean }>(`/api/sessions/${sessionId}/approvals/${approvalId}`, {
      method: 'POST',
      body: JSON.stringify(decision),
    });
  }

  restoreCheckpoint(sessionId: string, checkpointId: string) {
    return this.req<{ restored: boolean; restoredFiles: number; removedFiles: number }>(
      `/api/sessions/${sessionId}/checkpoints/${checkpointId}/restore`,
      { method: 'POST' }
    );
  }

  gitStatus(workspaceId: string) {
    return this.req<{ status: GitStatusInfo }>(`/api/workspaces/${workspaceId}/git/status`);
  }

  githubStatus() {
    return this.req<GitHubAuthState>('/api/auth/github/status');
  }

  connectGitHubToken(token: string) {
    return this.req<{ connected: boolean; user: GitHubUser }>('/api/auth/github/token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  importGitHubFromGh() {
    return this.req<{ connected: boolean; user: GitHubUser }>('/api/auth/github/import-gh', {
      method: 'POST',
    });
  }

  startGitHubDevice(clientId?: string) {
    return this.req<GitHubDeviceCode>('/api/auth/github/device/start', {
      method: 'POST',
      body: JSON.stringify({ clientId }),
    });
  }

  pollGitHubDevice(deviceCode: string, clientId?: string) {
    return this.req<
      | { status: 'authorized'; user: GitHubUser }
      | { status: 'pending'; interval?: number }
      | { status: 'expired' | 'denied'; error: string }
    >('/api/auth/github/device/poll', {
      method: 'POST',
      body: JSON.stringify({ deviceCode, clientId }),
    });
  }

  connectEvents(sessionId: string, onEvent: (evt: AgentEvent) => void): () => void {
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + '/ws';
    const token = this.resolveAuthToken();
    const ws = new WebSocket(wsUrl, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
    });
    ws.on('message', (raw) => {
      try {
        const evt = JSON.parse(raw.toString('utf8')) as AgentEvent;
        if (evt.sessionId === sessionId) {
          onEvent(evt);
        }
      } catch {
        // Ignore non-agent events
      }
    });
    return () => {
      ws.close();
    };
  }
}
