import type { AgentTool } from './types.js';
import type { ToolRegistry } from './registry.js';

export const SEARCH_TOOLS_TOOL_NAME = 'search_tools';
/** Up to this many MCP tools are registered directly; above it, tools load on demand via `search_tools`. */
export const DEFERRED_MCP_TOOL_THRESHOLD = 8;

const MAX_SEARCH_RESULTS = 5;
const MAX_CATALOG_CHARS = 4000;
const MAX_DESCRIPTION_CHARS = 160;

function oneLine(text: string, maxChars = MAX_DESCRIPTION_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function parameterText(tool: AgentTool): string {
  const params = tool.schema.function.parameters;
  if (!params || typeof params !== 'object') return '';
  const props = (params as { properties?: Record<string, unknown> }).properties;
  if (!props || typeof props !== 'object') return '';
  const parts: string[] = [];
  for (const [key, val] of Object.entries(props)) {
    parts.push(key);
    if (val && typeof val === 'object' && typeof (val as { description?: unknown }).description === 'string') {
      parts.push((val as { description: string }).description);
    }
  }
  return parts.join(' ').toLowerCase();
}

/**
 * Formats a compact, bounded `[MCP Tools]` catalog listing deferred MCP tools (server,
 * tool name, and short 1-line description) without dumping full JSON schemas on step 1.
 */
export function formatMcpToolsCatalog(tools: ReadonlyArray<AgentTool>): string | null {
  if (tools.length === 0) return null;
  const header =
    'MCP tools available on demand (schemas not loaded yet). ' +
    `Call \`${SEARCH_TOOLS_TOOL_NAME}\` with keywords or a tool name to inspect schemas and activate matching tools before calling them.`;
  const lines: string[] = [];
  let used = header.length + 1;

  for (const tool of tools) {
    const desc = oneLine(tool.schema.function.description || '');
    const line = desc ? `- ${tool.name}: ${desc}` : `- ${tool.name}`;
    if (used + line.length + 1 > MAX_CATALOG_CHARS) {
      lines.push(`- (${tools.length - lines.length} more MCP tools not listed; use \`${SEARCH_TOOLS_TOOL_NAME}\` to find them)`);
      break;
    }
    used += line.length + 1;
    lines.push(line);
  }

  return `${header}\n${lines.join('\n')}`;
}

/** Ranks deferred MCP tools against a keyword query and returns up to `limit` matches. */
export function searchDeferredMcpTools(
  deferredTools: ReadonlyArray<AgentTool>,
  query: string,
  limit = MAX_SEARCH_RESULTS
): AgentTool[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return deferredTools.slice(0, limit);
  }

  const tokens = tokenize(trimmed);
  const scored: Array<{ tool: AgentTool; score: number; index: number }> = [];

  for (let index = 0; index < deferredTools.length; index++) {
    const tool = deferredTools[index]!;
    const nameLower = tool.name.toLowerCase();
    const nameTokens = new Set(tokenize(tool.name));
    const descLower = (tool.schema.function.description ?? '').toLowerCase();
    const paramLower = parameterText(tool);

    let score = 0;
    if (nameLower === trimmed) score += 100;
    else if (nameLower.includes(trimmed)) score += 40;
    if (descLower.includes(trimmed)) score += 15;

    for (const tok of tokens) {
      if (nameTokens.has(tok)) score += 18;
      else if (nameLower.includes(tok)) score += 10;
      if (descLower.includes(tok)) score += 5;
      if (paramLower.includes(tok)) score += 2;
    }

    if (score > 0) {
      scored.push({ tool, score, index });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.tool);
}

/**
 * Creates the `search_tools` meta-tool for deferred MCP tool loading. Calling it returns
 * the top matching tool schemas and activates them in `registry` for subsequent steps.
 */
export function createMcpSearchTool(
  deferredTools: ReadonlyArray<AgentTool>,
  registry: ToolRegistry
): AgentTool {
  const pool = [...deferredTools];

  return {
    name: SEARCH_TOOLS_TOOL_NAME,
    riskLevel: 'read',
    schema: {
      type: 'function',
      function: {
        name: SEARCH_TOOLS_TOOL_NAME,
        description:
          'Search deferred MCP tools listed under [MCP Tools]. Returns up to 5 matching tool schemas and activates them so you can call them on subsequent steps.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Keywords, server name, or tool name to search for (e.g. "viewport screenshot", "blender", "click").',
            },
          },
          required: ['query'],
        },
      },
    },
    describeAction: (args) => `Search MCP tools: ${String(args.query ?? '')}`,
    execute: async (args, _ctx, toolCallId) => {
      const query = String(args.query ?? '').trim();
      const matches = searchDeferredMcpTools(pool, query, MAX_SEARCH_RESULTS);

      if (matches.length === 0) {
        const sample = pool
          .slice(0, 10)
          .map((t) => t.name)
          .join(', ');
        return {
          toolCallId,
          name: SEARCH_TOOLS_TOOL_NAME,
          isError: false,
          content: `No MCP tools matched "${query}". Try broader keywords. Available examples: ${sample || 'none'}.`,
        };
      }

      const blocks: string[] = [];
      const activatedNames: string[] = [];
      for (const tool of matches) {
        registry.register(tool);
        activatedNames.push(tool.name);
        blocks.push(
          `### ${tool.name}\n` +
            `Description: ${tool.schema.function.description}\n` +
            `Parameters: ${JSON.stringify(tool.schema.function.parameters)}`
        );
      }

      return {
        toolCallId,
        name: SEARCH_TOOLS_TOOL_NAME,
        isError: false,
        content:
          `Activated ${matches.length} MCP tool(s) for this turn (${activatedNames.join(', ')}). You can now call them directly:\n\n` +
          blocks.join('\n\n'),
        metadata: { activatedTools: activatedNames },
      };
    },
  };
}

/**
 * Registers MCP tools directly when there are at most `DEFERRED_MCP_TOOL_THRESHOLD` (8),
 * or defers them behind `search_tools` + a compact `[MCP Tools]` catalog when above the threshold.
 */
export function prepareMcpToolsForRegistry(
  mcpTools: ReadonlyArray<AgentTool>,
  registry: ToolRegistry,
  threshold = DEFERRED_MCP_TOOL_THRESHOLD
): { deferred: boolean; catalog: string | null } {
  if (mcpTools.length === 0) {
    return { deferred: false, catalog: null };
  }
  if (mcpTools.length <= threshold) {
    for (const tool of mcpTools) {
      registry.register(tool);
    }
    return { deferred: false, catalog: null };
  }
  registry.register(createMcpSearchTool(mcpTools, registry));
  return {
    deferred: true,
    catalog: formatMcpToolsCatalog(mcpTools),
  };
}
