import { describe, expect, it } from 'vitest';
import {
  buildAntigravitySideQuestionArgs,
  buildClaudeSideQuestionArgs,
  compactHistory,
  parseClaudeJsonResult,
  sideQuestionPrompt,
  type StoredMessage,
} from '@local-code/core';

const msg = (i: number, role: StoredMessage['role'], content = `m${i}`): StoredMessage => ({
  id: `m${i}`,
  sessionId: 's',
  turnId: 't',
  role,
  content,
  createdAt: i,
});

describe('/btw side questions', () => {
  it('forks the Claude session without saving it, with no tools or MCP servers', () => {
    const args = buildClaudeSideQuestionArgs({
      prompt: 'Q',
      claudeSessionId: 'sess-1',
      model: 'opus',
      effort: 'high',
    });
    expect(args.slice(0, 2)).toEqual(['-p', 'Q']);
    expect(args).toContain('--no-session-persistence');
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--resume') + 1]).toBe('sess-1');
    expect(args).toContain('--fork-session');
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
  });

  it('without a Claude session it neither resumes nor forks', () => {
    const args = buildClaudeSideQuestionArgs({ prompt: 'Q' });
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--fork-session');
    expect(args).toContain('--no-session-persistence');
  });

  it('Antigravity gets a fresh call (no --conversation) and never auto-approves tools', () => {
    const args = buildAntigravitySideQuestionArgs({ prompt: 'Q', model: 'gemini-x', effort: 'low' });
    expect(args).not.toContain('--conversation');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-x');
  });

  it('frames the question as a side question', () => {
    const p = sideQuestionPrompt('  why X?  ');
    expect(p).toContain("Don't use tools");
    expect(p.endsWith('why X?')).toBe(true);
  });

  it('reads the answer from Claude JSON output and surfaces errors', () => {
    expect(parseClaudeJsonResult('noise\n{"type":"result","result":" 42 ","is_error":false}\n')).toBe('42');
    expect(() => parseClaudeJsonResult('{"type":"result","result":"No conversation found","is_error":true}')).toThrow(
      'No conversation found'
    );
    expect(() => parseClaudeJsonResult('')).toThrow('no answer');
  });
});

describe('compactHistory', () => {
  it('keeps the last messages and never starts the kept part with a tool result', () => {
    const history = [
      msg(1, 'user'),
      msg(2, 'assistant'),
      msg(3, 'user'),
      msg(4, 'assistant'),
      msg(5, 'tool'),
      msg(6, 'tool'),
      msg(7, 'assistant'),
      msg(8, 'user'),
      msg(9, 'assistant'),
    ];
    const result = compactHistory(history, null, 5);
    expect(result).not.toBeNull();
    // Split would land on m5 (a tool result), so it moves past the tool messages
    expect(result!.kept[0].id).toBe('m7');
    expect(result!.dropped.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    expect(result!.summary).toContain('User: m1');
  });

  it('returns null when there is nothing to fold', () => {
    expect(compactHistory([msg(1, 'user'), msg(2, 'assistant')], null)).toBeNull();
  });
});
