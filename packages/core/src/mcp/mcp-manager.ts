import crypto from 'node:crypto';
import path from 'node:path';
import type { McpServerConfig, McpServerStatus, McpToolInfo } from '../types/index.js';
import type { AgentTool } from '../tools/types.js';
import { truncateToolOutput } from '../context/context-manager.js';
import { SandboxUnavailableError } from '../process/sandbox.js';
import {
  effectiveMcpSandboxMode,
  isMcpServerSandboxed,
  mcpConnectionKey,
  McpServerConnection,
  type McpConnectionContext,
} from './mcp-client.js';

export interface McpSchemaHashStore {
  get(serverId: string): string | null;
  set(serverId: string, hash: string): void;
  delete(serverId: string): void;
}

export interface McpManagerOptions {
  /** Persists last-accepted tool-schema SHA-256 hashes across restarts. Defaults to an in-memory map. */
  schemaHashStore?: McpSchemaHashStore;
}

interface ManagedConnection {
  key: string;
  serverId: string;
  workspaceId?: string;
  workspacePath?: string;
  sandboxed: boolean;
  conn: McpServerConnection;
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalizeJson(v);
  }
  return out;
}

/**
 * Computes a deterministic SHA-256 hex digest of an MCP server's normalized `tools/list`
 * (tool names, descriptions, and canonicalized input schemas) to detect unexpected changes.
 */
export function computeMcpSchemaHash(
  tools: ReadonlyArray<Pick<McpToolInfo, 'name' | 'description' | 'inputSchema'>>
): string {
  const normalized = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: canonicalizeJson(t.inputSchema ?? {}),
    }));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function createMemoryHashStore(): McpSchemaHashStore {
  const map = new Map<string, string>();
  return {
    get: (id) => map.get(id) ?? null,
    set: (id, hash) => {
      map.set(id, hash);
    },
    delete: (id) => {
      map.delete(id);
    },
  };
}

function normalizePathForMatch(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInsidePath(candidate: string, root: string): boolean {
  const c = normalizePathForMatch(candidate);
  const r = normalizePathForMatch(root);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return c.startsWith(prefix);
}

export class McpManager {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly connections = new Map<string, ManagedConnection>();
  private readonly lastErrors = new Map<string, string>();
  private readonly currentSchemaHashes = new Map<string, string>();
  private readonly schemaHashStore: McpSchemaHashStore;

  constructor(options: McpManagerOptions = {}) {
    this.schemaHashStore = options.schemaHashStore ?? createMemoryHashStore();
  }

  loadConfigs(servers: McpServerConfig[]): void {
    const incomingIds = new Set(servers.map((s) => s.id));
    for (const id of this.configs.keys()) {
      if (!incomingIds.has(id)) {
        this.removeServer(id);
      }
    }
    for (const s of servers) {
      this.configs.set(s.id, s);
    }
  }

  /**
   * Saves or updates a server config and closes every active connection for that server
   * (for example when its command, args, or `runsOutsideSandbox` exception changes).
   */
  upsertServer(config: McpServerConfig): void {
    this.disconnectServer(config.id);
    this.clearServerMetadata(config.id);
    this.configs.set(config.id, config);
  }

  removeServer(id: string): void {
    this.disconnectServer(id);
    this.clearServerMetadata(id);
    this.configs.delete(id);
    this.schemaHashStore.delete(id);
  }

  async connectServer(
    id: string,
    options?: { acceptSchemaChange?: boolean; context?: McpConnectionContext }
  ): Promise<McpServerStatus> {
    const cfg = this.configs.get(id);
    if (!cfg) {
      throw new Error(`MCP server not found: ${id}`);
    }

    const ctx = options?.context;
    const key = mcpConnectionKey(cfg, ctx);
    const existing = this.connections.get(key);
    if (existing?.conn.connected) {
      if (options?.acceptSchemaChange) {
        return this.acceptServerSchema(id, ctx) ?? this.getServerStatus(id, ctx)!;
      }
      return this.getServerStatus(id, ctx)!;
    }

    const sandboxed = isMcpServerSandboxed(cfg, ctx);
    const conn = new McpServerConnection(cfg, ctx);
    this.connections.set(key, {
      key,
      serverId: id,
      workspaceId: sandboxed ? ctx?.workspaceId : undefined,
      workspacePath: sandboxed ? ctx?.workspacePath : undefined,
      sandboxed,
      conn,
    });
    this.lastErrors.delete(key);

    try {
      await conn.connect();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrors.set(key, msg);
      this.connections.delete(key);
      this.currentSchemaHashes.delete(key);
      throw err;
    }

    const schemaHash = computeMcpSchemaHash(conn.tools);
    this.currentSchemaHashes.set(key, schemaHash);

    const acceptedHash = this.schemaHashStore.get(id);
    if (acceptedHash === null || options?.acceptSchemaChange) {
      this.schemaHashStore.set(id, schemaHash);
    } else if (acceptedHash !== schemaHash) {
      console.warn(
        `[MCP] Schema changed for server "${cfg.name}" (${id}): ` +
          `expected ${acceptedHash.slice(0, 12)}..., got ${schemaHash.slice(0, 12)}...`
      );
    }

    return this.getServerStatus(id, ctx)!;
  }

  /** Accepts the currently connected server's tool schema hash so the warning clears. */
  acceptServerSchema(id: string, context?: McpConnectionContext): McpServerStatus | null {
    const cfg = this.configs.get(id);
    if (!cfg) return null;
    const key = mcpConnectionKey(cfg, context);
    let currentHash = this.currentSchemaHashes.get(key);
    let entry = this.connections.get(key);
    if ((!entry?.conn.connected || !currentHash) && !context) {
      for (const candidate of this.connections.values()) {
        if (candidate.serverId === id && candidate.conn.connected) {
          const h = this.currentSchemaHashes.get(candidate.key);
          if (h) {
            entry = candidate;
            currentHash = h;
            break;
          }
        }
      }
    }
    if (entry?.conn.connected && currentHash) {
      this.schemaHashStore.set(id, currentHash);
    }
    return this.getServerStatus(id, context);
  }

  /**
   * Closes a server's connection for the given folder/sandbox context, or all connections
   * for that server when `context` is omitted.
   */
  disconnectServer(id: string, context?: McpConnectionContext): void {
    const cfg = this.configs.get(id);
    if (context && cfg) {
      const key = mcpConnectionKey(cfg, context);
      const entry = this.connections.get(key);
      if (entry) {
        entry.conn.disconnect();
        this.connections.delete(key);
      }
      this.currentSchemaHashes.delete(key);
      return;
    }

    for (const [key, entry] of Array.from(this.connections.entries())) {
      if (entry.serverId === id) {
        entry.conn.disconnect();
        this.connections.delete(key);
        this.currentSchemaHashes.delete(key);
      }
    }
  }

  /** Closes a server's connection(s) and waits until their process trees exit. */
  async disconnectServerAsync(id: string, context?: McpConnectionContext): Promise<void> {
    const targets: ManagedConnection[] = [];
    const cfg = this.configs.get(id);
    if (context && cfg) {
      const key = mcpConnectionKey(cfg, context);
      const entry = this.connections.get(key);
      if (entry) {
        this.connections.delete(key);
        this.currentSchemaHashes.delete(key);
        targets.push(entry);
      }
    } else {
      for (const [key, entry] of Array.from(this.connections.entries())) {
        if (entry.serverId === id) {
          this.connections.delete(key);
          this.currentSchemaHashes.delete(key);
          targets.push(entry);
        }
      }
    }
    await Promise.allSettled(targets.map((t) => t.conn.disconnectAndWait()));
  }

  /**
   * Closes every sandboxed connection belonging to the given workspace (including its worktrees)
   * and waits for their process trees to exit. Call when a folder's sandbox settings change.
   */
  async disconnectWorkspace(workspaceId: string, workspacePath?: string): Promise<number> {
    const targets: ManagedConnection[] = [];
    for (const [key, entry] of Array.from(this.connections.entries())) {
      if (!entry.sandboxed) continue;
      const matchesId = Boolean(workspaceId && entry.workspaceId === workspaceId);
      const matchesPath = Boolean(
        workspacePath && entry.workspacePath && isSameOrInsidePath(entry.workspacePath, workspacePath)
      );
      if (matchesId || matchesPath) {
        this.connections.delete(key);
        this.currentSchemaHashes.delete(key);
        this.lastErrors.delete(key);
        targets.push(entry);
      }
    }
    await Promise.allSettled(targets.map((t) => t.conn.disconnectAndWait()));
    return targets.length;
  }

  disconnectAll(): void {
    for (const [key, entry] of Array.from(this.connections.entries())) {
      entry.conn.disconnect();
      this.connections.delete(key);
      this.currentSchemaHashes.delete(key);
    }
  }

  async disconnectAllAsync(): Promise<void> {
    const entries = Array.from(this.connections.values());
    this.connections.clear();
    this.currentSchemaHashes.clear();
    await Promise.allSettled(entries.map((entry) => entry.conn.disconnectAndWait()));
  }

  /** Number of currently active connections (optionally filtered by server id), for diagnostics/tests. */
  activeConnectionCount(serverId?: string): number {
    let count = 0;
    for (const entry of this.connections.values()) {
      if (serverId && entry.serverId !== serverId) continue;
      if (entry.conn.connected) count++;
    }
    return count;
  }

  getServerStatus(id: string, context?: McpConnectionContext): McpServerStatus | null {
    const config = this.configs.get(id);
    if (!config) return null;
    const key = mcpConnectionKey(config, context);
    const entry = this.connections.get(key);
    const connected = Boolean(entry?.conn.connected);
    const schemaHash = connected ? this.currentSchemaHashes.get(key) : undefined;
    const acceptedSchemaHash = this.schemaHashStore.get(id) ?? undefined;
    const schemaChanged = Boolean(
      connected && schemaHash && acceptedSchemaHash && schemaHash !== acceptedSchemaHash
    );
    return {
      config,
      connected,
      tools: connected ? entry!.conn.tools : [],
      error: this.lastErrors.get(key),
      ...(schemaHash ? { schemaHash } : {}),
      ...(acceptedSchemaHash ? { acceptedSchemaHash } : {}),
      schemaChanged,
      sandboxMode: effectiveMcpSandboxMode(config, context),
    };
  }

  listStatuses(context?: McpConnectionContext): McpServerStatus[] {
    return Array.from(this.configs.keys())
      .map((id) => this.getServerStatus(id, context)!)
      .filter(Boolean);
  }

  /**
   * Builds dynamic `AgentTool` wrappers for all enabled MCP servers in a session.
   * Connects lazily inside the folder's sandbox context if not already connected for that exact key.
   * Fails closed (rethrows) when a required sandbox is unavailable.
   */
  async buildAgentToolsForServers(
    serverIds: string[],
    context?: McpConnectionContext
  ): Promise<AgentTool[]> {
    const agentTools: AgentTool[] = [];

    for (const id of serverIds) {
      const cfg = this.configs.get(id);
      if (!cfg || !cfg.enabled) continue;

      const key = mcpConnectionKey(cfg, context);
      let entry = this.connections.get(key);
      if (!entry || !entry.conn.connected) {
        try {
          await this.connectServer(id, { context });
          entry = this.connections.get(key);
        } catch (err) {
          if (err instanceof SandboxUnavailableError) throw err;
          continue;
        }
      }
      if (!entry || !entry.conn.connected) continue;

      for (const toolInfo of entry.conn.tools) {
        agentTools.push(this.wrapMcpTool(entry.conn, toolInfo));
      }
    }

    return agentTools;
  }

  private clearServerMetadata(id: string): void {
    const prefix = `${id}::`;
    for (const key of Array.from(this.lastErrors.keys())) {
      if (key.startsWith(prefix)) this.lastErrors.delete(key);
    }
    for (const key of Array.from(this.currentSchemaHashes.keys())) {
      if (key.startsWith(prefix)) this.currentSchemaHashes.delete(key);
    }
  }

  private wrapMcpTool(conn: McpServerConnection, info: McpToolInfo): AgentTool {
    const readLike = /^(get|list|read|describe|inspect|search|find|query|screenshot)/i.test(
      info.name
    );

    return {
      name: info.qualifiedName,
      riskLevel: readLike ? 'read' : 'write',
      schema: {
        type: 'function',
        function: {
          name: info.qualifiedName,
          description: `[MCP: ${info.serverName}] ${info.description}`,
          parameters: info.inputSchema,
        },
      },
      describeAction: (args) =>
        `MCP (${info.serverName}): ${info.name}(${Object.keys(args).slice(0, 3).join(', ')})`,
      async execute(args, ctx, toolCallId) {
        const res = await conn.callTool(info.name, args);
        const text = await truncateToolOutput(
          res.text || '(empty MCP result)',
          10_000,
          ctx.overflowDir,
          `mcp_${info.name}`
        );
        return {
          toolCallId,
          name: info.qualifiedName,
          content: text,
          isError: res.isError,
          images: res.images.length > 0 ? res.images : undefined,
        };
      },
    };
  }
}
