import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMemoryCaptureMessages,
  clearProjectMemory,
  formatProjectMemoryBlock,
  mergeMemoryNotes,
  PROJECT_MEMORY_MAX_CHARS,
  PROJECT_MEMORY_MAX_LINES,
  projectMemoryPath,
  readProjectMemory,
  writeProjectMemory,
} from '../src/context/project-memory.js';
import { storedMessagesToLLM } from '../src/context/context-manager.js';
import { runAgentTurn } from '../src/agent/agent-loop.js';
import { GitService } from '../src/git/git-service.js';
import type { LMStudioClient } from '../src/llm/lmstudio-client.js';
import type { AgentEvent, LLMMessage, StoredMessage } from '../src/types/index.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-mem-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('project-memory storage', () => {
  it('returns empty non-existent result when .localcode/memory.md is absent', async () => {
    const dir = await makeTempDir();
    const res = await readProjectMemory(dir);
    expect(res).toEqual({
      content: '',
      chars: 0,
      lines: 0,
      truncated: false,
      exists: false,
    });
    expect(await clearProjectMemory(dir)).toBe(false);
  });

  it('writes UTF-8 LF, creates .localcode/, reads back, and clears', async () => {
    const dir = await makeTempDir();
    const written = await writeProjectMemory(dir, '- Always use pnpm\r\n- Node >= 22\r\n');
    expect(written.exists).toBe(true);
    expect(written.truncated).toBe(false);
    expect(written.content).toBe('- Always use pnpm\n- Node >= 22');
    expect(written.lines).toBe(2);
    expect(written.chars).toBe(written.content.length);

    const rawDisk = await fs.readFile(projectMemoryPath(dir), 'utf8');
    expect(rawDisk).not.toContain('\r');
    expect(rawDisk).toBe('- Always use pnpm\n- Node >= 22');

    const read = await readProjectMemory(dir);
    expect(read).toEqual(written);

    expect(await clearProjectMemory(dir)).toBe(true);
    expect(await clearProjectMemory(dir)).toBe(false);
    expect((await readProjectMemory(dir)).exists).toBe(false);
  });

  it('enforces line cap and char cap cleanly', async () => {
    const dir = await makeTempDir();

    // Line cap
    const manyLines = Array.from({ length: PROJECT_MEMORY_MAX_LINES + 25 }, (_, i) => `- Note ${i + 1}`).join('\n');
    const lineCapped = await writeProjectMemory(dir, manyLines);
    expect(lineCapped.truncated).toBe(true);
    expect(lineCapped.lines).toBe(PROJECT_MEMORY_MAX_LINES);
    expect(lineCapped.content).toContain(`- Note ${PROJECT_MEMORY_MAX_LINES}`);
    expect(lineCapped.content).not.toContain(`- Note ${PROJECT_MEMORY_MAX_LINES + 1}`);

    // Char cap at line boundary
    const longLines = Array.from({ length: 100 }, (_, i) => `- Line ${i}: ${'x'.repeat(120)}`).join('\n');
    const charCapped = await writeProjectMemory(dir, longLines);
    expect(charCapped.truncated).toBe(true);
    expect(charCapped.chars).toBeLessThanOrEqual(PROJECT_MEMORY_MAX_CHARS);
    expect(charCapped.content.endsWith('x'.repeat(120))).toBe(true);

    // Single oversized line falls back to hard char cut
    const singleLong = 'a'.repeat(PROJECT_MEMORY_MAX_CHARS + 500);
    const hardCapped = await writeProjectMemory(dir, singleLong);
    expect(hardCapped.truncated).toBe(true);
    expect(hardCapped.chars).toBe(PROJECT_MEMORY_MAX_CHARS);
    expect(hardCapped.lines).toBe(1);
  });
});

describe('formatProjectMemoryBlock', () => {
  it('returns empty string for blank inputs and wraps content otherwise', () => {
    expect(formatProjectMemoryBlock(undefined)).toBe('');
    expect(formatProjectMemoryBlock(null)).toBe('');
    expect(formatProjectMemoryBlock('   \n  ')).toBe('');
    expect(formatProjectMemoryBlock('- Use vitest')).toBe('[Project Memory]\n- Use vitest');
  });
});

describe('mergeMemoryNotes', () => {
  it('deduplicates ignoring case, bullet symbol, and extra whitespace', () => {
    const existing = '- Always run pnpm typecheck\n- Tests use temp LOCAL_CODE_HOME';
    const modelReply = [
      'Here are the notes:',
      '*  always   run pnpm typecheck',
      '- tests use temp LOCAL_CODE_HOME',
      '- Linux builds produce AppImage',
      '• Keep files under 300 lines',
    ].join('\n');

    const merged = mergeMemoryNotes(existing, modelReply);
    expect(merged).toBe(
      [
        '- Always run pnpm typecheck',
        '- Tests use temp LOCAL_CODE_HOME',
        '- Linux builds produce AppImage',
        '- Keep files under 300 lines',
      ].join('\n')
    );
  });

  it('ignores NONE and supports string array input', () => {
    expect(mergeMemoryNotes('- Existing', 'NONE')).toBe('- Existing');
    expect(mergeMemoryNotes('- Existing', 'none.')).toBe('- Existing');
    expect(mergeMemoryNotes('- Existing', ['New note A', '- existing', 'NONE'])).toBe(
      '- Existing\n- New note A'
    );
  });

  it('stops appending before exceeding line or char caps', () => {
    const nearLineCap = Array.from({ length: PROJECT_MEMORY_MAX_LINES - 1 }, (_, i) => `- N${i}`).join('\n');
    const mergedLines = mergeMemoryNotes(nearLineCap, ['- Fits', '- Over']);
    expect(mergedLines.split('\n').length).toBe(PROJECT_MEMORY_MAX_LINES);
    expect(mergedLines).toContain('- Fits');
    expect(mergedLines).not.toContain('- Over');

    const nearCharCap = `- ${'x'.repeat(PROJECT_MEMORY_MAX_CHARS - 15)}`;
    const mergedChars = mergeMemoryNotes(nearCharCap, ['- Short', '- Way too long to fit here']);
    expect(mergedChars.length).toBeLessThanOrEqual(PROJECT_MEMORY_MAX_CHARS);
    expect(mergedChars).toContain('- Short');
    expect(mergedChars).not.toContain('- Way too long to fit here');
  });
});

describe('buildMemoryCaptureMessages', () => {
  it('builds a compact prompt with existing memory and stripped digest', () => {
    const msgs: StoredMessage[] = [
      { id: 'u1', sessionId: 's', turnId: 't1', role: 'user', content: 'Run tests', createdAt: 1 },
      {
        id: 'a1',
        sessionId: 's',
        turnId: 't1',
        role: 'assistant',
        content: '<think>secret reasoning</think>pnpm test needs LOCAL_CODE_HOME set.',
        createdAt: 2,
      },
      {
        id: 't1',
        sessionId: 's',
        turnId: 't1',
        role: 'tool',
        toolName: 'run_command',
        isError: true,
        content: 'ENOENT: missing config',
        createdAt: 3,
      },
    ];

    const prompt = buildMemoryCaptureMessages(msgs, '- Node 22 required');
    expect(prompt).toHaveLength(2);
    expect(prompt[0].role).toBe('system');
    expect(String(prompt[0].content)).toContain('NONE');
    expect(prompt[1].role).toBe('user');
    const userText = String(prompt[1].content);
    expect(userText).toContain('[Existing Memory]');
    expect(userText).toContain('- Node 22 required');
    expect(userText).toContain('pnpm test needs LOCAL_CODE_HOME set.');
    expect(userText).not.toContain('secret reasoning');
    expect(userText).toContain('Tool error (run_command): ENOENT: missing config');
  });
});

describe('storedMessagesToLLM preamble injection', () => {
  it('injects [Project Memory] after [Project Instructions] and before [Repo Map]', () => {
    const history: StoredMessage[] = [
      { id: 'u1', sessionId: 's', turnId: 't1', role: 'user', content: 'hi', createdAt: 1 },
    ];
    const llm = storedMessagesToLLM(history, {
      repoInstructions: 'Rule 1',
      projectMemory: '- Remember X',
      repoMap: 'src/index.ts',
    });

    const preamble = String(llm[1].content);
    const instrIdx = preamble.indexOf('[Project Instructions]');
    const memIdx = preamble.indexOf('[Project Memory]');
    const mapIdx = preamble.indexOf('[Repo Map]');
    expect(instrIdx).toBeGreaterThanOrEqual(0);
    expect(memIdx).toBeGreaterThan(instrIdx);
    expect(mapIdx).toBeGreaterThan(memIdx);
    expect(preamble).toContain('- Remember X');
  });

  it('omits [Project Memory] when blank', () => {
    const history: StoredMessage[] = [
      { id: 'u1', sessionId: 's', turnId: 't1', role: 'user', content: 'hi', createdAt: 1 },
    ];
    const llm = storedMessagesToLLM(history, {
      repoInstructions: 'Rule 1',
      projectMemory: '   ',
    });
    expect(String(llm[1].content)).not.toContain('[Project Memory]');
  });
});

describe('runAgentTurn pre-compaction memory capture', () => {
  function makeLargeHistory(count: number): StoredMessage[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `m_${i}`,
      sessionId: 's1',
      turnId: `t_${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message ${i}: ${'word '.repeat(260)}`,
      createdAt: i,
    }));
  }

  it('injects projectMemory, captures notes before compaction, and persists to .localcode/memory.md', async () => {
    const dir = await makeTempDir();
    await writeProjectMemory(dir, '- Existing gotcha');

    const calls: { messages: LLMMessage[]; hasTools: boolean }[] = [];
    const fakeLLM = {
      async streamChat(params: { messages: LLMMessage[]; tools?: unknown[] }) {
        calls.push({ messages: params.messages, hasTools: Boolean(params.tools && params.tools.length > 0) });
        if (!params.tools || params.tools.length === 0) {
          return {
            content: '- Existing gotcha\n- New durable gotcha',
            thinking: '',
            toolCalls: [],
            finishReason: 'stop',
          };
        }
        return {
          content: 'Done.',
          thinking: '',
          toolCalls: [],
          finishReason: 'stop',
        };
      },
    } as unknown as LMStudioClient;

    const events: AgentEvent[] = [];
    const result = await runAgentTurn({
      llm: fakeLLM,
      model: 'test-model',
      maxContextTokens: 4096,
      workspacePath: dir,
      sessionId: 's1',
      turnId: 'turn_new',
      history: makeLargeHistory(10),
      approvalMode: 'auto-all',
      includeProjectInstructions: false,
      projectMemory: '- Existing gotcha',
      captureMemoryBeforeCompact: true,
      git: new GitService(),
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
      requestApproval: async () => ({ approved: true }),
    });

    expect(result.status).toBe('completed');
    expect(events.some((e) => e.type === 'compaction')).toBe(true);
    // First call is non-tool memory capture, second is main agent turn
    expect(calls).toHaveLength(2);
    expect(calls[0].hasTools).toBe(false);
    expect(calls[1].hasTools).toBe(true);
    expect(String(calls[1].messages[1].content)).toContain('[Project Memory]\n- Existing gotcha');

    const saved = await readProjectMemory(dir);
    expect(saved.content).toBe('- Existing gotcha\n- New durable gotcha');
  });

  it('swallows memory capture errors so compaction and turn still succeed', async () => {
    const dir = await makeTempDir();
    const events: AgentEvent[] = [];

    const fakeLLM = {
      async streamChat(params: { tools?: unknown[] }) {
        if (!params.tools || params.tools.length === 0) {
          throw new Error('memory capture network failure');
        }
        return {
          content: 'Completed despite capture failure.',
          thinking: '',
          toolCalls: [],
          finishReason: 'stop',
        };
      },
    } as unknown as LMStudioClient;

    const result = await runAgentTurn({
      llm: fakeLLM,
      model: 'test-model',
      maxContextTokens: 4096,
      workspacePath: dir,
      sessionId: 's1',
      turnId: 'turn_new',
      history: makeLargeHistory(10),
      approvalMode: 'auto-all',
      includeProjectInstructions: false,
      captureMemoryBeforeCompact: true,
      git: new GitService(),
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
      requestApproval: async () => ({ approved: true }),
    });

    expect(result.status).toBe('completed');
    expect(events.some((e) => e.type === 'compaction')).toBe(true);
    expect((await readProjectMemory(dir)).exists).toBe(false);
  });

  it('does not call memory capture when captureMemoryBeforeCompact is omitted or false', async () => {
    const dir = await makeTempDir();
    let callCount = 0;
    const events: AgentEvent[] = [];

    const fakeLLM = {
      async streamChat() {
        callCount++;
        return { content: 'Done.', thinking: '', toolCalls: [], finishReason: 'stop' };
      },
    } as unknown as LMStudioClient;

    const result = await runAgentTurn({
      llm: fakeLLM,
      model: 'test-model',
      maxContextTokens: 4096,
      workspacePath: dir,
      sessionId: 's1',
      turnId: 'turn_new',
      history: makeLargeHistory(10),
      approvalMode: 'auto-all',
      includeProjectInstructions: false,
      captureMemoryBeforeCompact: false,
      git: new GitService(),
      onEvent: (e) => events.push(e),
      onMessagePersist: () => {},
      requestApproval: async () => ({ approved: true }),
    });

    expect(result.status).toBe('completed');
    expect(events.some((e) => e.type === 'compaction')).toBe(true);
    expect(callCount).toBe(1);
  });
});
