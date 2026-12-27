import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findCliHistoryFile, markCliHistory, readCliMessagesSince } from '../src/providers/cli-transcript.js';

const ID = '0f224dd7-fd61-4977-9c85-8acabbb4768f';
let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-transcript-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const lines = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const texts = (messages: Array<{ role: string; content: string }> | null) => messages?.map((m) => [m.role, m.content]);

async function write(file: string, entries: unknown[]) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, lines(entries));
}

describe('Claude Code history', () => {
  const file = () => path.join(dir, 'projects', 'E--repo', `${ID}.jsonl`);
  const homes = () => ({ claudeDir: dir });
  const said = (type: 'user' | 'assistant', content: unknown, extra: object = {}) => ({
    type,
    message: { role: type, content },
    timestamp: '2026-12-24T10:00:00Z',
    ...extra,
  });

  it('reads only what was added, without the entries the user never typed', async () => {
    await write(file(), [said('user', 'old prompt'), said('assistant', [{ type: 'text', text: 'old reply' }])]);
    const mark = await markCliHistory('claude-code', ID, homes());
    await write(file(), [
      said('user', 'Caveat', { isMeta: true }),
      said('user', '<command-name>/mcp</command-name>'),
      said('user', [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'new prompt' }]),
      said('assistant', [{ type: 'thinking', thinking: 'hm' }]),
      said('assistant', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]),
      said('user', [{ type: 'tool_result', tool_use_id: 't', content: 'out' }]),
      said('assistant', [{ type: 'text', text: 'subagent talk' }], { isSidechain: true }),
      said('user', 'a summary', { isCompactSummary: true }),
      said('assistant', [{ type: 'text', text: 'new reply' }]),
      said('user', '[Request interrupted by user]'),
    ]);
    expect(texts(await readCliMessagesSince('claude-code', ID, mark!, homes()))).toEqual([
      ['user', 'new prompt'],
      ['assistant', 'new reply'],
    ]);
  });

  it('cannot read a missing or rewritten history, or a format it does not know', async () => {
    expect(await markCliHistory('claude-code', ID, homes())).toBeNull();
    expect(await readCliMessagesSince('claude-code', ID, 0, homes())).toBeNull();
    await write(file(), [said('user', 'one')]);
    expect(await readCliMessagesSince('claude-code', ID, 100_000, homes())).toBeNull();
    await fs.writeFile(file(), 'binary junk');
    expect(await readCliMessagesSince('claude-code', ID, 0, homes())).toBeNull();
  });

  it('never builds a path from an unsafe id', async () => {
    expect(await findCliHistoryFile('antigravity', '../../x', { geminiDir: dir })).toBeNull();
  });
});

describe('Codex history', () => {
  it('reads the added prompts and replies once, whichever entry kind the version writes', async () => {
    const file = path.join(dir, 'sessions', '2026', '12', '24', `rollout-2026-12-24T10-00-00-${ID}.jsonl`);
    const item = (type: string, text: string) => ({
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } },
    });
    const legacy = (type: string, message: string) => ({ type: 'event_msg', payload: { type, message } });
    await write(file, [{ type: 'session_meta', payload: { id: ID } }, item('UserMessage', 'old')]);
    const homes = { codexHome: dir };
    let mark = (await markCliHistory('codex', ID, homes))!;
    await write(file, [item('UserMessage', 'hi'), legacy('user_message', 'hi'), item('AgentMessage', 'hello')]);
    expect(texts(await readCliMessagesSince('codex', ID, mark, homes))).toEqual([
      ['user', 'hi'],
      ['assistant', 'hello'],
    ]);
    mark = (await markCliHistory('codex', ID, homes))!;
    await write(file, [legacy('user_message', 'again'), legacy('agent_message', 'sure')]);
    expect(texts(await readCliMessagesSince('codex', ID, mark, homes))).toEqual([
      ['user', 'again'],
      ['assistant', 'sure'],
    ]);
  });
});

describe('Antigravity history', () => {
  it('reads the steps after the mark from the full transcript', async () => {
    const file = path.join(dir, 'antigravity-cli', 'brain', ID, '.system_generated', 'logs', 'transcript_full.jsonl');
    const step = (step_index: number, type: string, content?: string) => ({
      step_index,
      source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
      type,
      content,
      created_at: '2026-12-24T10:00:00Z',
    });
    await write(file, [step(0, 'USER_INPUT', '<USER_REQUEST>\nold\n</USER_REQUEST>')]);
    const homes = { geminiDir: dir };
    const mark = await markCliHistory('antigravity', ID, homes);
    expect(mark).toBe(0);
    await write(file, [
      step(1, 'USER_INPUT', '<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>'),
      step(2, 'PLANNER_RESPONSE'),
      step(3, 'GENERIC', 'tool output'),
      step(4, 'PLANNER_RESPONSE', 'Fixed.'),
    ]);
    expect(texts(await readCliMessagesSince('antigravity', ID, mark!, homes))).toEqual([
      ['user', 'fix it'],
      ['assistant', 'Fixed.'],
    ]);
  });
});
