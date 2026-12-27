import type { McpServerConfig, McpServerStatus, McpToolInfo } from '../types/index.js';
import type { AgentTool } from '../tools/types.js';
import { truncateToolOutput } from '../context/context-manager.js';
import { McpServerConnection } from './mcp-client.js';

export class McpManager {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly connections = new Map<string, McpServerConnection>();
  private readonly lastErrors = new Map<string, string>();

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
    this.lastErrors.delete(config.id);
    this.configs.set(config.id, config);
  }

  removeServer(id: string): void {
    this.disconnectServer(id);
    this.configs.delete(id);
    this.lastErrors.delete(id);
  }

  async connectServer(id: string): Promise<McpServerStatus> {
    const cfg = this.configs.get(id);
    if (!cfg) {
      throw new Error(`MCP server not found: ${id}`);
    }

    const existing = this.connections.get(id);
    if (existing?.connected) {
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
      throw err;
    }
    return this.getServerStatus(id)!;
  }

  disconnectServer(id: string): void {
    const conn = this.connections.get(id);
    if (conn) {
      conn.disconnect();
      this.connections.delete(id);
    }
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
    return {
      config,
      connected: Boolean(conn?.connected),
      tools: conn?.connected ? conn.tools : [],
      error: this.lastErrors.get(id),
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
