import crypto from 'node:crypto';
import type { BlenderMcpSetupStep, McpServerConfig } from '../types/index.js';

/** Context7 hosted Streamable HTTP MCP server (online documentation lookup). */
export const CONTEXT7_MCP_NAME = 'context7';
export const CONTEXT7_MCP_URL = 'https://mcp.context7.com/mcp';
export const CONTEXT7_API_KEY_HEADER = 'CONTEXT7_API_KEY';

export interface Context7McpSetupResult {
  ok: boolean;
  config: McpServerConfig;
  steps: BlenderMcpSetupStep[];
}

export interface SetupContext7McpOptions {
  /** Optional Context7 API key (higher rate limits / private repos). Keyless mode works without it. */
  apiKey?: string;
  /** When true, attempts a lightweight HTTP reachability check against the Context7 endpoint. */
  probe?: boolean;
  /** When true, reports CLI registration status (external CLI helper currently supports stdio only). */
  registerClis?: boolean;
  /** Injectable fetch function for reachability probing (unit tests). */
  fetchFn?: typeof fetch;
}

/**
 * Builds the `McpServerConfig` for Context7's keyless hosted Streamable HTTP MCP server.
 * Adds the `CONTEXT7_API_KEY` header only when a non-empty API key is supplied.
 */
export function buildContext7McpConfig(apiKey?: string): McpServerConfig {
  const trimmedKey = apiKey?.trim();
  const config: McpServerConfig = {
    id: `mcp_${crypto.createHash('sha1').update('context7:http-mcp').digest('hex').slice(0, 10)}`,
    name: CONTEXT7_MCP_NAME,
    transport: 'http',
    url: CONTEXT7_MCP_URL,
    enabled: true,
    runsOutsideSandbox: false,
  };
  if (trimmedKey) {
    config.headers = { [CONTEXT7_API_KEY_HEADER]: trimmedKey };
  }
  return config;
}

async function probeContext7Endpoint(
  config: McpServerConfig,
  fetchFn: typeof fetch
): Promise<BlenderMcpSetupStep> {
  try {
    const res = await fetchFn(CONTEXT7_MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(config.headers ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'local_code', version: '0.3.0' },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (res.ok) {
      return {
        id: 'probe',
        label: 'Context7 endpoint reachable',
        status: 'ok',
        detail: `Verified ${CONTEXT7_MCP_URL} (HTTP ${res.status}).`,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        id: 'probe',
        label: 'Context7 authentication rejected',
        status: 'warn',
        detail: `Endpoint responded with HTTP ${res.status}. Check your CONTEXT7_API_KEY or leave it blank for keyless mode.`,
      };
    }
    if (res.status >= 500) {
      return {
        id: 'probe',
        label: 'Context7 endpoint error',
        status: 'error',
        detail: `Endpoint responded with HTTP ${res.status}.`,
      };
    }
    // 400/405/406 still confirms the remote MCP endpoint is online and answering HTTP requests.
    return {
      id: 'probe',
      label: 'Context7 endpoint reachable',
      status: 'ok',
      detail: `Endpoint responded with HTTP ${res.status} at ${CONTEXT7_MCP_URL}.`,
    };
  } catch (err) {
    return {
      id: 'probe',
      label: 'Context7 endpoint unreachable',
      status: 'error',
      detail: `Could not reach ${CONTEXT7_MCP_URL}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * One-click setup for Context7's hosted Streamable HTTP MCP server.
 * No local npm package or binary installation is required.
 */
export async function setupContext7Mcp(
  options: SetupContext7McpOptions = {}
): Promise<Context7McpSetupResult> {
  const config = buildContext7McpConfig(options.apiKey);
  const steps: BlenderMcpSetupStep[] = [
    {
      id: 'config',
      label: 'Context7 MCP config ready',
      status: 'ok',
      detail: config.headers
        ? `Configured hosted Streamable HTTP server at ${CONTEXT7_MCP_URL} with CONTEXT7_API_KEY header (fetches docs online).`
        : `Configured keyless hosted Streamable HTTP server at ${CONTEXT7_MCP_URL} (fetches docs online).`,
    },
  ];

  if (options.probe) {
    steps.push(await probeContext7Endpoint(config, options.fetchFn ?? fetch));
  }

  if (options.registerClis) {
    steps.push({
      id: 'clients',
      label: 'External CLI registration skipped',
      status: 'warn',
      detail:
        'External CLI MCP registration (registerMcpServerInClis) currently supports stdio servers only. Context7 is ready inside AgenticDeck via Streamable HTTP.',
    });
  }

  return {
    ok: steps.every((s) => s.status !== 'error'),
    config,
    steps,
  };
}
