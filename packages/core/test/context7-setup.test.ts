import { describe, expect, it, vi } from 'vitest';
import {
  CONTEXT7_API_KEY_HEADER,
  CONTEXT7_MCP_NAME,
  CONTEXT7_MCP_URL,
  buildContext7McpConfig,
  setupContext7Mcp,
} from '../src/mcp/context7-setup.js';

describe('context7-setup', () => {
  it('builds a keyless Streamable HTTP MCP config without headers', () => {
    const config = buildContext7McpConfig();
    expect(config.name).toBe(CONTEXT7_MCP_NAME);
    expect(config.transport).toBe('http');
    expect(config.url).toBe(CONTEXT7_MCP_URL);
    expect(config.headers).toBeUndefined();
    expect(config.enabled).toBe(true);
    expect(config.id).toMatch(/^mcp_[0-9a-f]{10}$/);
  });

  it('adds CONTEXT7_API_KEY header when a non-empty key is provided', () => {
    const config = buildContext7McpConfig('  ctx7sk-test-123  ');
    expect(config.headers).toEqual({ [CONTEXT7_API_KEY_HEADER]: 'ctx7sk-test-123' });
  });

  it('omits headers when apiKey is blank whitespace', () => {
    const config = buildContext7McpConfig('   ');
    expect(config.headers).toBeUndefined();
  });

  it('returns clean config step without calling network when probe is false', async () => {
    const fetchFn = vi.fn();
    const res = await setupContext7Mcp({ fetchFn });
    expect(res.ok).toBe(true);
    expect(res.config.url).toBe(CONTEXT7_MCP_URL);
    expect(res.steps.map((s) => s.id)).toEqual(['config']);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('probes reachability with mocked fetchFn and succeeds on HTTP 200', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const res = await setupContext7Mcp({ apiKey: 'ctx7sk-abc', probe: true, fetchFn });
    expect(res.ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CONTEXT7_MCP_URL);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)[CONTEXT7_API_KEY_HEADER]).toBe('ctx7sk-abc');
    expect(res.steps.find((s) => s.id === 'probe')?.status).toBe('ok');
  });

  it('warns on HTTP 401/403 during probe', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const res = await setupContext7Mcp({ apiKey: 'bad', probe: true, fetchFn });
    expect(res.ok).toBe(true);
    expect(res.steps.find((s) => s.id === 'probe')?.status).toBe('warn');
  });

  it('fails on HTTP 500 or network error during probe', async () => {
    const serverErr = vi.fn().mockResolvedValue(new Response('Error', { status: 503 }));
    const res503 = await setupContext7Mcp({ probe: true, fetchFn: serverErr });
    expect(res503.ok).toBe(false);
    expect(res503.steps.find((s) => s.id === 'probe')?.status).toBe('error');

    const netErr = vi.fn().mockRejectedValue(new Error('offline'));
    const resNet = await setupContext7Mcp({ probe: true, fetchFn: netErr });
    expect(resNet.ok).toBe(false);
    expect(resNet.steps.find((s) => s.id === 'probe')?.detail).toContain('offline');
  });

  it('returns a clean warn step when registerClis is requested', async () => {
    const res = await setupContext7Mcp({ registerClis: true });
    expect(res.ok).toBe(true);
    const step = res.steps.find((s) => s.id === 'clients');
    expect(step?.status).toBe('warn');
    expect(step?.detail).toContain('stdio');
  });
});
