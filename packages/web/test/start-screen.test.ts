import { describe, expect, it } from 'vitest';
import type { JobChain, JobChainStatus } from '../src/types';
import { parseJobBlocks } from '../src/utils/job-blocks';
import {
  PLAN_AND_RUN_MARKER,
  PLAN_AND_RUN_REQUEST,
  agentState,
  folderChains,
  planAndRunPrompt,
  type AgentStateInput,
} from '../src/utils/start-screen';

const chain = (id: string, status: JobChainStatus, updatedAt: number, workspaceId = 'w1') =>
  ({ id, status, updatedAt, workspaceId }) as JobChain;

const ids = (list: JobChain[]) => list.map((c) => c.id);

describe('folderChains', () => {
  it('groups this folder by state, newest first, with the last three finished', () => {
    const groups = folderChains(
      [
        chain('queued', 'queued', 1),
        chain('running', 'running', 3),
        chain('waiting', 'waiting', 2),
        chain('paused', 'paused', 4),
        chain('d1', 'done', 10),
        chain('d2', 'cancelled', 11),
        chain('d3', 'done', 12),
        chain('d4', 'done', 13),
        chain('other', 'running', 20, 'w2'),
      ],
      'w1'
    );
    expect(ids(groups.running)).toEqual(['running', 'waiting', 'queued']);
    expect(ids(groups.paused)).toEqual(['paused']);
    expect(ids(groups.finished)).toEqual(['d4', 'd3', 'd2']);
  });
});

describe('planAndRunPrompt', () => {
  it('keeps the draft as the goal and is not added twice', () => {
    expect(planAndRunPrompt('')).toBe(PLAN_AND_RUN_REQUEST);
    const filled = planAndRunPrompt('  add $& dark mode ');
    expect(filled.startsWith(`${PLAN_AND_RUN_MARKER}add $& dark mode\n`)).toBe(true);
    expect(planAndRunPrompt(filled)).toBe(filled);
  });

  it('shows a title the job chain parser can read', () => {
    const title = /\*\*Job 2:[^*]+\*\*/.exec(PLAN_AND_RUN_REQUEST)![0];
    const jobs = parseJobBlocks(`**Job 1: A (waits for: nothing)**\n\`\`\`\na\n\`\`\`\n\n${title}\n\`\`\`\nb\n\`\`\``);
    expect(jobs[1]).toMatchObject({ number: 2, after: [1] });
  });
});

describe('agentState', () => {
  const base: AgentStateInput = {
    backend: 'claude-code',
    claude: { available: true, authenticated: true, version: '2.0' },
    codex: { available: false },
    antigravity: { available: true, authenticated: false },
    codexTransport: 'auto',
    antigravityLockedText: null,
    local: {
      provider: 'lmstudio',
      connected: false,
      modelId: null,
      mcpCount: 0,
      error: null,
      openaiBaseUrl: 'http://o',
      lmStudioUrl: 'http://l',
    },
  };

  it('shows only the small agent line when ready', () => {
    expect(agentState(base)).toMatchObject({ line: 'Claude Code CLI · 2.0', notice: null, signIn: null });
    expect(agentState({ ...base, claude: { available: true, authenticated: null, version: null } })).toMatchObject({
      line: 'Claude Code CLI · detected',
      notice: null,
      signIn: null,
    });
    const local = { ...base.local, connected: true, modelId: 'qwen', mcpCount: 1, error: undefined };
    expect(agentState({ ...base, backend: 'lmstudio', local }).line).toBe('LM Studio · qwen · 1 MCP server active');
    expect(agentState({ ...base, backend: 'lmstudio', local: { ...local, provider: 'native', mcpCount: 0 } }).line).toBe(
      'Built-in engine · qwen'
    );
  });

  it('reports not installed, not signed in and locked sign-ins', () => {
    expect(agentState({ ...base, backend: 'codex' }).notice).toContain('not found on PATH');
    expect(agentState({ ...base, backend: 'codex', codex: { available: true, authenticated: false } }).signIn?.provider).toBe(
      'codex'
    );
    expect(agentState({ ...base, backend: 'claude-code', claude: { available: false } }).notice).toContain('not found on PATH');
    expect(agentState({ ...base, backend: 'claude-code', claude: { available: true, authenticated: false } }).signIn?.provider).toBe(
      'claude-code'
    );
    expect(agentState({ ...base, backend: 'antigravity' }).signIn?.provider).toBe('antigravity');
    const locked = agentState({ ...base, backend: 'antigravity', antigravityLockedText: 'locked' });
    expect(locked).toMatchObject({ notice: 'locked', signIn: null, line: null });
    expect(agentState({ ...base, backend: 'lmstudio' }).notice).toContain('http://l');
    expect(agentState({ ...base, backend: 'lmstudio', local: { ...base.local, provider: 'native' } }).notice).toContain(
      'built-in engine'
    );
    expect(
      agentState({ ...base, backend: 'lmstudio', local: { ...base.local, provider: 'openai', error: 'ECONNREFUSED' } }).notice
    ).toContain('ECONNREFUSED');
  });
});
