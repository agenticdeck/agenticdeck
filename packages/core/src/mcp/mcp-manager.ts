import crypto from 'node:crypto';
import type { McpServerConfig, McpServerStatus, McpToolInfo } from '../types/index.js';
import type { AgentTool } from '../tools/types.js';
import { truncateToolOutput } from '../context/context-manager.js';
import { McpServerConnection } from './mcp-client.js';

export interface McpSchemaHashStore {
  get(serverId: string): string | null;
  set(serverId: string, hash: string): void;
  delete(serverId: string): void;
}

export interface McpManagerOptions {
  /** Persists last-accepted tool-schema SHA-256 hashes across restarts. Defaults to an in-memory map. */
  schemaHashStore?: McpSchemaHashStore;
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

export class McpManager {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly connections = new Map<string, McpServerConnection>();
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

  upsertServer(config: McpServerConfig): void {
    const existing = this.connections.get(config.id);
    if (existing) {
      existing.disconnect();
      this.connections.delete(config.id);
    }
    this.currentSchemaHashes.delete(config.id);
    this.lastErrors.delete(config.id);
    this.configs.set(config.id, config);
  }

  removeServer(id: string): void {
    this.disconnectServer(id);
    this.configs.delete(id);
    this.lastErrors.delete(id);
    this.schemaHashStore.delete(id);
  }

  async connectServer(
    id: string,
    options?: { acceptSchemaChange?: boolean }
  ): Promise<McpServerStatus> {
    const cfg = this.configs.get(id);
    if (!cfg) {
      throw new Error(`MCP server not found: ${id}`);
    }

    const existing = this.connections.get(id);
    if (existing?.connected) {
      if (options?.acceptSchemaChange) {
        return this.acceptServerSchema(id) ?? this.getServerStatus(id)!;
      }
      return this.getServerStatus(id)!;
    }

    const conn = new McpServerConnection(cfg);
    this.connections.set(id, conn);
    this.lastErrors.delete(id);

    try {
      await conn.connect();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrors.set(id, msg);
      this.connections.delete(id);
      this.currentSchemaHashes.delete(id);
      throw err;
    }

    const schemaHash = computeMcpSchemaHash(conn.tools);
    this.currentSchemaHashes.set(id, schemaHash);

    const acceptedHash = this.schemaHashStore.get(id);
    if (acceptedHash === null || options?.acceptSchemaChange) {
      this.schemaHashStore.set(id, schemaHash);
    } else if (acceptedHash !== schemaHash) {
      console.warn(
        `[MCP] Schema changed for server "${cfg.name}" (${id}): ` +
          `expected ${acceptedHash.slice(0, 12)}..., got ${schemaHash.slice(0, 12)}...`
      );
    }

    return this.getServerStatus(id)!;
  }

  /** Accepts the currently connected server's tool schema hash so the warning clears. */
  acceptServerSchema(id: string): McpServerStatus | null {
    if (!this.configs.has(id)) return null;
    const currentHash = this.currentSchemaHashes.get(id);
    const conn = this.connections.get(id);
    if (conn?.connected && currentHash) {
      this.schemaHashStore.set(id, currentHash);
    }
    return this.getServerStatus(id);
  }

  disconnectServer(id: string): void {
    const conn = this.connections.get(id);
    if (conn) {
      conn.disconnect();
      this.connections.delete(id);
    }
    this.currentSchemaHashes.delete(id);
  }

  disconnectAll(): void {
    for (const id of Array.from(this.connections.keys())) {
      this.disconnectServer(id);
    }
  }

  getServerStatus(id: string): McpServerStatus | null {
    const config = this.configs.get(id);
    if (!config) return null;
    const conn = this.connections.get(id);
    const connected = Boolean(conn?.connected);
    const schemaHash = connected ? this.currentSchemaHashes.get(id) : undefined;
    const acceptedSchemaHash = this.schemaHashStore.get(id) ?? undefined;
    const schemaChanged = Boolean(
      connected && schemaHash && acceptedSchemaHash && schemaHash !== acceptedSchemaHash
    );
    return {
      config,
      connected,
      tools: connected ? conn!.tools : [],
      error: this.lastErrors.get(id),
      ...(schemaHash ? { schemaHash } : {}),
      ...(acceptedSchemaHash ? { acceptedSchemaHash } : {}),
      schemaChanged,
    };
  }

  listStatuses(): McpServerStatus[] {
    return Array.from(this.configs.keys())
      .map((id) => this.getServerStatus(id)!)
      .filter(Boolean);
  }

  /**
   * Builds dynamic `AgentTool` wrappers for all enabled MCP servers in a session.
   * Connects lazily if an enabled server isn't already connected.
   */
  async buildAgentToolsForServers(serverIds: string[]): Promise<AgentTool[]> {
    const agentTools: AgentTool[] = [];

    for (const id of serverIds) {
      const cfg = this.configs.get(id);
      if (!cfg || !cfg.enabled) continue;

      let conn = this.connections.get(id);
      if (!conn || !conn.connected) {
        try {
          await this.connectServer(id);
          conn = this.connections.get(id);
        } catch {
          continue;
        }
      }
      if (!conn || !conn.connected) continue;

      for (const toolInfo of conn.tools) {
        agentTools.push(this.wrapMcpTool(conn, toolInfo));
      }
    }

    return agentTools;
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
