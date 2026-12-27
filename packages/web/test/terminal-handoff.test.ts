import { describe, expect, it } from 'vitest';
import type { TerminalHandoff } from '../src/types';
import { terminalHandoffLines } from '../src/utils/terminal-handoff';

const handoff = (patch: Partial<TerminalHandoff> = {}): TerminalHandoff => ({
  sessionId: 's',
  backend: 'codex',
  conversationId: 'id',
  resumed: true,
  canImport: true,
  missesOtherAgents: false,
  createdAt: 0,
  ...patch,
});

describe('terminalHandoffLines', () => {
  it('says whether the conversation was resumed and whether messages come back', () => {
    const resumed = terminalHandoffLines(handoff()).join(' ');
    expect(resumed).toContain("resumes this chat's Codex conversation");
    expect(resumed).toContain('imported when you return');
    const fresh = terminalHandoffLines(handoff({ resumed: false, canImport: false, conversationId: null })).join(' ');
    expect(fresh).toContain('started a new one');
    expect(fresh).toContain('will not be imported');
  });

  it('warns when other agents wrote turns the conversation lacks', () => {
    expect(terminalHandoffLines(handoff({ missesOtherAgents: true })).join(' ')).toContain('other agents');
  });
});
