import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { getAugmentedEnv } from '../config/env.js';
import type { McpServerConfig, McpToolInfo, MessageImage } from '../types/index.js';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface McpToolCallOutput {
  text: string;
  images: MessageImage[];
  isError: boolean;
}

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'mcp';
}

/**
 * Lightweight zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 client
 * supporting both `stdio` (e.g. `uvx blender-mcp`) and Streamable `http` servers.
 */
export class McpServerConnection {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrTail: string[] = [];
  private pending = new Map<number, PendingRpc>();
  private httpSessionId: string | null = null;
  private connectedFlag = false;
  private discoveredTools: McpToolInfo[] = [];

  constructor(readonly config: McpServerConfig) {}

  get connected(): boolean {
    return this.connectedFlag;
  }

  get tools(): McpToolInfo[] {
    return this.discoveredTools;
  }

  get recentStderr(): string {
    return this.stderrTail.slice(-15).join('\n').trim();
  }

  async connect(timeoutMs = 20_000): Promise<McpToolInfo[]> {
    if (this.connectedFlag) return this.discoveredTools;

    if (this.config.transport === 'stdio') {
      const command = this.config.command?.trim();
      if (!command) {
        throw new Error(`MCP server "${this.config.name}" is missing a command.`);
      }
      const args = this.config.args ?? [];
      const env = getAugmentedEnv(this.config.env);

      this.child = spawn(command, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        windowsHide: true,
      });

      this.child.stdout?.on('data', (buf: Buffer) => this.handleStdioData(buf.toString('utf8')));
      this.child.stderr?.on('data', (buf: Buffer) => {
        for (const line of buf.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) {
            this.stderrTail.push(line);
            if (this.stderrTail.length > 40) this.stderrTail.shift();
          }
        }
      });

      this.child.on('error', (err) => {
        this.failAllPending(new Error(`Failed to launch "${command}": ${err.message}`));
        this.connectedFlag = false;
      });

      this.child.on('close', (code) => {
        const stderrNote = this.recentStderr ? `\n${this.recentStderr}` : '';
        this.failAllPending(
          new Error(`MCP server "${this.config.name}" exited (code ${code ?? 'null'}).${stderrNote}`)
        );
        this.connectedFlag = false;
        this.child = null;
      });
    } else if (this.config.transport === 'http') {
      if (!this.config.url?.trim()) {
        throw new Error(`MCP HTTP server "${this.config.name}" is missing a URL.`);
      }
    }

    try {
      await this.rpc(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'local_code', version: '0.3.0' },
        },
        timeoutMs
      );

      await this.notify('notifications/initialized', {});

      const listRes = await this.rpc('tools/list', {}, timeoutMs);
      const rawTools = Array.isArray(listRes.tools) ? listRes.tools : [];
      const serverSlug = sanitizeSegment(this.config.name);

      this.discoveredTools = rawTools
        .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
        .map((t) => {
          const name = String(t.name ?? '');
          return {
            serverId: this.config.id,
            serverName: this.config.name,
            name,
            qualifiedName: `mcp__${serverSlug}__${sanitizeSegment(name)}`,
            description: String(t.description ?? `MCP tool ${name} from ${this.config.name}`),
            inputSchema:
              t.inputSchema && typeof t.inputSchema === 'object'
                ? (t.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} },
          };
        })
        .filter((t) => t.name.length > 0);

      this.connectedFlag = true;
      return this.discoveredTools;
    } catch (err) {
      this.disconnect();
      throw err;
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs = 120_000
  ): Promise<McpToolCallOutput> {
    if (!this.connectedFlag) {
      await this.connect();
    }

    const res = await this.rpc(
      'tools/call',
      {
        name: toolName,
        arguments: args,
      },
      timeoutMs
    );

    const contentArr = Array.isArray(res.content) ? res.content : [];
    const textParts: string[] = [];
    const images: MessageImage[] = [];

    for (const item of contentArr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        textParts.push(obj.text);
      } else if (obj.type === 'image' && typeof obj.data === 'string') {
        const mimeType = typeof obj.mimeType === 'string' ? obj.mimeType : 'image/png';
        images.push({ mimeType, data: obj.data });
        textParts.push(`[Image returned: ${mimeType}]`);
      } else if (obj.type === 'resource' && obj.resource && typeof obj.resource === 'object') {
        const r = obj.resource as Record<string, unknown>;
        if (typeof r.text === 'string') textParts.push(r.text);
      }
    }

    return {
      text: textParts.join('\n').trim() || JSON.stringify(res),
      images,
      isError: Boolean(res.isError),
    };
  }

  disconnect(): void {
    this.connectedFlag = false;
    this.discoveredTools = [];
    this.failAllPending(new Error(`MCP server "${this.config.name}" disconnected.`));

    if (this.child) {
      const c = this.child;
      this.child = null;
      try {
        if (process.platform === 'win32' && c.pid) {
          execFileSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          c.kill('SIGTERM');
          setTimeout(() => {
            try {
              if (!c.killed) c.kill('SIGKILL');
            } catch {
              // Already exited
            }
          }, 1500).unref();
        }
      } catch {
        // Ignore kill error
      }
    }
  }

  private handleStdioData(chunk: string): void {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (msg.id !== undefined && typeof msg.id === 'number') {
          const pending = this.pending.get(msg.id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              pending.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
            } else {
              pending.resolve(msg.result ?? {});
            }
          }
        }
      } catch {
        // Ignore non-JSON log lines printed to stdout by noisy servers
      }
    }
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };

    if (this.config.transport === 'http') {
      return this.rpcHttp(payload, timeoutMs);
    }

    if (!this.child?.stdin) {
      throw new Error(`MCP server "${this.config.name}" process is not running.`);
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(`${JSON.stringify(payload)}\n`, 'utf8');
    });
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const payload = { jsonrpc: '2.0', method, params };
    if (this.config.transport === 'http') {
      await this.rpcHttp(payload, 10_000, true).catch(() => {});
      return;
    }
    if (this.child?.stdin) {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
    }
  }

  private async rpcHttp(
    payload: Record<string, unknown>,
    timeoutMs: number,
    isNotification = false
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(this.config.headers ?? {}),
      };
      if (this.httpSessionId) {
        headers['Mcp-Session-Id'] = this.httpSessionId;
      }

      const res = await fetch(this.config.url!, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const sessionHeader = res.headers.get('mcp-session-id');
      if (sessionHeader) this.httpSessionId = sessionHeader;

      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`MCP HTTP ${res.status}: ${txt || res.statusText}`);
      }

      if (isNotification || res.status === 202 || res.status === 204) {
        return {};
      }

      const ct = res.headers.get('content-type') ?? '';
      const rawText = await res.text();
      if (ct.includes('text/event-stream')) {
        for (const line of rawText.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith('data:')) {
            const parsed = JSON.parse(trimmed.slice(5).trim()) as JsonRpcResponse;
            if (parsed.error) throw new Error(`MCP error: ${parsed.error.message}`);
            if (parsed.result) return parsed.result;
          }
        }
        return {};
      }

      const parsed = JSON.parse(rawText) as JsonRpcResponse;
      if (parsed.error) {
        throw new Error(`MCP error (${parsed.error.code}): ${parsed.error.message}`);
      }
      return parsed.result ?? {};
    } finally {
      clearTimeout(timer);
    }
  }

  private failAllPending(err: Error): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }
}
