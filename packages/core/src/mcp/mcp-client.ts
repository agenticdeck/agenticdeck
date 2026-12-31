import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { getAugmentedEnv } from '../config/env.js';
import { sanitizeChildEnv } from '../process/env-hygiene.js';
import {
  spawnIsolatedProcess,
  type IsolatedProcess,
  type TerminateOptions,
} from '../process/process-isolation.js';
import {
  cleanupSandboxCommand,
  DEFAULT_SANDBOX_CONTAINER_IMAGE,
  findBinaryOnPath,
  SandboxUnavailableError,
  wrapCommandForSandbox,
  type WrapSandboxOptions,
} from '../process/sandbox.js';
import type {
  EnvHygieneOptions,
  McpServerConfig,
  McpToolInfo,
  MessageImage,
  SandboxConfig,
  SandboxMode,
} from '../types/index.js';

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

/**
 * Per-folder runtime context for starting or looking up an MCP server connection.
 * Sandboxed stdio servers are isolated per folder + sandbox config and never share
 * connections with unsandboxed folders or other sandboxed folders.
 */
export interface McpConnectionContext {
  /** Host workspace or worktree directory mounted into the folder's sandbox. */
  workspacePath?: string;
  /** Optional workspace id used to close affected connections when sandbox settings change. */
  workspaceId?: string;
  /** Effective OS sandbox configuration for the folder. */
  sandbox?: SandboxConfig;
  /** Child environment hygiene options (always enforced when sandboxed). */
  envHygiene?: EnvHygieneOptions | boolean;
  /** Optional fail-closed availability check run before spawning inside the sandbox. */
  assertSandboxReady?: () => Promise<void>;
  /** Optional low-level overrides passed to `wrapCommandForSandbox` (primarily for tests). */
  sandboxOptions?: WrapSandboxOptions;
  /** Optional Linux systemd scope toggle (primarily for tests). */
  useSystemdScope?: boolean;
}

function sanitizeSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'mcp';
}

function normalizeKeyPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Returns true when this server should run inside the folder's OS sandbox for the given context. */
export function isMcpServerSandboxed(
  config: Pick<McpServerConfig, 'transport' | 'runsOutsideSandbox'>,
  context?: McpConnectionContext
): boolean {
  if (config.transport !== 'stdio') return false;
  if (config.runsOutsideSandbox === true) return false;
  return Boolean(context?.sandbox && context.sandbox.mode !== 'off');
}

/** Returns the effective sandbox mode for this server in the given context. */
export function effectiveMcpSandboxMode(
  config: Pick<McpServerConfig, 'transport' | 'runsOutsideSandbox'>,
  context?: McpConnectionContext
): SandboxMode {
  return isMcpServerSandboxed(config, context) ? context!.sandbox!.mode : 'off';
}

/**
 * Deterministic connection pool key for an MCP server.
 * - HTTP servers, host-exception stdio servers, and unsandboxed folders share `${id}::host`.
 * - Sandboxed stdio servers are keyed by server id + folder + effective sandbox config so a
 *   sandboxed folder never reuses a host connection or another folder's sandboxed connection.
 */
export function mcpConnectionKey(
  config: Pick<McpServerConfig, 'id' | 'transport' | 'runsOutsideSandbox'>,
  context?: McpConnectionContext
): string {
  if (!isMcpServerSandboxed(config, context)) {
    return `${config.id}::host`;
  }
  const sbx = context!.sandbox!;
  const platform = context?.sandboxOptions?.platform ?? process.platform;
  const folderKey = context?.workspacePath?.trim()
    ? normalizeKeyPath(context.workspacePath.trim(), platform)
    : '';
  const extraRo = [...(sbx.extraReadOnlyPaths ?? [])]
    .map((p) => normalizeKeyPath(p, platform))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fingerprint = JSON.stringify({
    mode: sbx.mode,
    allowNetwork: Boolean(sbx.allowNetwork),
    containerImage:
      sbx.mode === 'container' ? (sbx.containerImage?.trim() || DEFAULT_SANDBOX_CONTAINER_IMAGE) : '',
    containerRuntime: sbx.mode === 'container' ? (sbx.containerRuntime ?? '') : '',
    extraReadOnlyPaths: extraRo,
  });
  return `${config.id}::sbx::${folderKey}::${fingerprint}`;
}

/**
 * Appends actionable sandbox troubleshooting hints when a stdio MCP server fails inside a sandbox.
 * Preserves `SandboxUnavailableError` as-is so fail-closed callers can distinguish unavailable runtimes.
 */
export function explainSandboxedMcpError(
  serverName: string,
  err: unknown,
  sandbox?: SandboxConfig
): Error {
  if (err instanceof SandboxUnavailableError) return err;
  const base = err instanceof Error ? err.message : String(err);
  if (!sandbox || sandbox.mode === 'off') {
    return err instanceof Error ? err : new Error(base);
  }
  if (base.includes('failed inside the') && base.includes('Likely causes:')) {
    return err instanceof Error ? err : new Error(base);
  }

  const causes: string[] = [];
  if (!sandbox.allowNetwork) {
    causes.push("network access is off in this folder's sandbox");
  }
  causes.push(
    sandbox.mode === 'container'
      ? 'the server binary or runtime is missing from the container image or mounted read-only tool folders'
      : 'a tool or runtime in your home folder is hidden (add its folder under Read-only tool folders in Security & Sandbox)'
  );
  causes.push(
    'the server needs direct access to the host (such as Godot, Blender, or a desktop browser — turn on "Runs outside the sandbox" for this server if so)'
  );

  return new Error(
    `${base}\nMCP server "${serverName}" failed inside the ${sandbox.mode} sandbox. Likely causes: ${causes.join('; ')}.`
  );
}

/**
 * Lightweight zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 client
 * supporting both `stdio` (e.g. `uvx blender-mcp`) and Streamable `http` servers.
 */
export class McpServerConnection {
  private isolated: IsolatedProcess | null = null;
  private child: ChildProcess | null = null;
  private terminationPromise: Promise<void> | null = null;
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrTail: string[] = [];
  private pending = new Map<number, PendingRpc>();
  private httpSessionId: string | null = null;
  private connectedFlag = false;
  private discoveredTools: McpToolInfo[] = [];
  private spawnError: Error | null = null;
  private closedError: Error | null = null;

  constructor(
    readonly config: McpServerConfig,
    readonly context?: McpConnectionContext
  ) {}

  get connected(): boolean {
    return this.connectedFlag;
  }

  get tools(): McpToolInfo[] {
    return this.discoveredTools;
  }

  get recentStderr(): string {
    return this.stderrTail.slice(-15).join('\n').trim();
  }

  get sandboxMode(): SandboxMode {
    return effectiveMcpSandboxMode(this.config, this.context);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async connect(timeoutMs = 20_000): Promise<McpToolInfo[]> {
    if (this.connectedFlag) return this.discoveredTools;
    this.spawnError = null;
    this.closedError = null;
    this.stderrTail = [];
    this.stdoutBuffer = '';

    const sandboxed = isMcpServerSandboxed(this.config, this.context);

    if (this.config.transport === 'stdio') {
      const command = this.config.command?.trim();
      if (!command) {
        throw new Error(`MCP server "${this.config.name}" is missing a command.`);
      }
      const args = this.config.args ?? [];
      const baseHostEnv = getAugmentedEnv();
      const serverEnv = this.config.env;

      let spawnCmd = command;
      let spawnArgs = [...args];
      let spawnCwd = this.context?.workspacePath?.trim()
        ? path.resolve(this.context.workspacePath.trim())
        : process.cwd();
      let spawnEnv: NodeJS.ProcessEnv;
      let onTerminate: (() => Promise<void>) | undefined;

      if (sandboxed) {
        const sandbox = this.context!.sandbox!;
        if (this.context?.assertSandboxReady) {
          try {
            await this.context.assertSandboxReady();
          } catch (err) {
            if (err instanceof SandboxUnavailableError) {
              throw new SandboxUnavailableError(
                err.mode,
                `Cannot start MCP server "${this.config.name}" because the folder's ${err.mode} sandbox is unavailable: ${err.message}`
              );
            }
            throw err;
          }
        }
        const workspacePath = this.context?.workspacePath?.trim();
        if (!workspacePath) {
          throw new SandboxUnavailableError(
            sandbox.mode,
            `Cannot start MCP server "${this.config.name}" in the ${sandbox.mode} sandbox without a folder path.`
          );
        }

        const hygieneOpts: EnvHygieneOptions =
          typeof this.context?.envHygiene === 'object'
            ? { profile: 'shell', ...this.context.envHygiene, enabled: true }
            : { profile: 'shell', enabled: true };
        const sanitizedBase = sanitizeChildEnv(baseHostEnv, hygieneOpts);
        const mergedEnv: NodeJS.ProcessEnv = { ...sanitizedBase, ...(serverEnv ?? {}) };

        let wrapped;
        try {
          wrapped = wrapCommandForSandbox(command, args, workspacePath, sandbox, {
            ...this.context?.sandboxOptions,
            env: this.context?.sandboxOptions?.env ?? mergedEnv,
            ...(sandbox.mode === 'container' && serverEnv ? { forwardEnv: serverEnv } : {}),
          });
        } catch (err) {
          if (err instanceof SandboxUnavailableError) {
            throw new SandboxUnavailableError(
              err.mode,
              `Cannot start MCP server "${this.config.name}" because the folder's ${err.mode} sandbox is unavailable: ${err.message}`
            );
          }
          throw err;
        }

        spawnCmd = wrapped.command;
        spawnArgs = wrapped.args;
        spawnCwd = wrapped.cwd;
        spawnEnv = wrapped.envOverrides ? { ...mergedEnv, ...wrapped.envOverrides } : mergedEnv;
        if (wrapped.containerName) {
          onTerminate = () => cleanupSandboxCommand(wrapped);
        }
      } else {
        const applyHygiene =
          this.context?.envHygiene === true ||
          (typeof this.context?.envHygiene === 'object' && this.context.envHygiene.enabled !== false);
        if (applyHygiene) {
          const hygieneOpts: EnvHygieneOptions =
            typeof this.context?.envHygiene === 'object'
              ? { profile: 'shell', ...this.context.envHygiene }
              : { profile: 'shell' };
          spawnEnv = { ...sanitizeChildEnv(baseHostEnv, hygieneOpts), ...(serverEnv ?? {}) };
        } else {
          spawnEnv = getAugmentedEnv(serverEnv);
        }

        // On Windows, batch wrappers (such as npx.cmd) need cmd.exe when spawned with shell: false
        if (process.platform === 'win32') {
          const resolved = findBinaryOnPath(command, spawnEnv, 'win32') ?? command;
          if (/\.(cmd|bat)$/i.test(resolved)) {
            spawnCmd = process.env.COMSPEC || 'cmd.exe';
            spawnArgs = ['/d', '/s', '/c', resolved, ...args];
          }
        }
      }

      const isolated = await spawnIsolatedProcess(spawnCmd, spawnArgs, {
        cwd: spawnCwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        label: `AgenticDeck MCP (${this.config.name})`,
        scopePrefix: 'mcp',
        useSystemdScope: this.context?.useSystemdScope,
        onTerminate,
      });

      this.isolated = isolated;
      this.child = isolated.child;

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
        const wrappedErr = new Error(`Failed to launch "${command}": ${err.message}`);
        this.spawnError = wrappedErr;
        this.failAllPending(wrappedErr);
        this.connectedFlag = false;
      });

      this.child.on('close', (code) => {
        const stderrNote = this.recentStderr ? `\n${this.recentStderr}` : '';
        const closeErr = new Error(
          `MCP server "${this.config.name}" exited (code ${code ?? 'null'}).${stderrNote}`
        );
        this.closedError = closeErr;
        this.failAllPending(closeErr);
        this.connectedFlag = false;
        this.child = null;
        if (this.isolated === isolated) {
          this.isolated = null;
          void isolated.cleanupSurvivors({ graceMs: 1000 }).catch(() => {});
        }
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
      if (sandboxed) {
        throw explainSandboxedMcpError(this.config.name, err, this.context?.sandbox);
      }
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

  /** Disconnects and terminates the entire process tree (including sandbox containers). */
  disconnect(options?: TerminateOptions): void {
    this.connectedFlag = false;
    this.discoveredTools = [];
    this.failAllPending(new Error(`MCP server "${this.config.name}" disconnected.`));

    const isolated = this.isolated;
    const c = this.child;
    this.isolated = null;
    this.child = null;

    if (c?.stdin) {
      try {
        c.stdin.end();
      } catch {
        // Ignore stdin close error
      }
    }

    if (isolated) {
      const term = isolated.terminateTree(options ?? { graceMs: 1500 }).catch(() => {});
      this.terminationPromise = term;
    }
  }

  /** Disconnects and waits until the entire process tree has exited. */
  async disconnectAndWait(options?: TerminateOptions): Promise<void> {
    if (this.isolated || this.child) {
      this.disconnect(options);
    }
    if (this.terminationPromise) {
      await this.terminationPromise;
      this.terminationPromise = null;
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

    if (this.spawnError) throw this.spawnError;
    if (this.closedError) throw this.closedError;

    if (!this.child?.stdin) {
      throw new Error(`MCP server "${this.config.name}" process is not running.`);
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin!.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const payload = { jsonrpc: '2.0', method, params };
    if (this.config.transport === 'http') {
      await this.rpcHttp(payload, 10_000, true).catch(() => {});
      return;
    }
    if (this.child?.stdin) {
      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch {
        // Ignore broken pipe
      }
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
