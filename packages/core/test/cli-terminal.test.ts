import { describe, expect, it } from 'vitest';
import {
  buildTerminalLaunch,
  isSafeConversationId,
  openClaudeTerminal,
  openCliTerminal,
  terminalCliCommand,
  type TerminalAgent,
  type TerminalLaunch,
} from '../src/providers/cli-terminal.js';

describe('buildTerminalLaunch', () => {
  it('Windows: a new console via start, kept open with cmd /k', () => {
    const launch = buildTerminalLaunch('win32', 'C:\\a b\\repo');
    expect(launch.command).toBe('cmd.exe');
    expect(launch.verbatim).toBe(true);
    expect(launch.args.join(' ')).toBe('/d /c start "Claude Code (AgenticDeck)" cmd.exe /k claude');
  });

  it('macOS: Terminal.app with the folder shell-quoted', () => {
    const launch = buildTerminalLaunch('darwin', "/Users/x/it's here");
    expect(launch.command).toBe('osascript');
    expect(launch.args[1]).toContain(`cd '/Users/x/it'\\\\''s here' && claude`);
  });

  it('Linux: first terminal found wins, with its own working-folder flag', () => {
    const only = (names: string[]) => (name: string) => names.includes(name);
    expect(buildTerminalLaunch('linux', '/home/user/project', 'claude', only(['konsole', 'xterm']))).toEqual({
      command: 'konsole',
      args: ['--workdir', '/home/user/project', '-e', 'claude'],
    });
    expect(buildTerminalLaunch('linux', '/p', 'claude', only(['gnome-terminal'])).args).toEqual([
      '--working-directory=/p',
      '--',
      'claude',
    ]);
    expect(() => buildTerminalLaunch('linux', '/p', 'claude', only([]))).toThrow(/No terminal program/);
  });
});

describe('openClaudeTerminal', () => {
  it('hands the launch to the injected launcher instead of opening a window', async () => {
    const calls: Array<[TerminalLaunch, string]> = [];
    await openClaudeTerminal(process.cwd(), { launcher: (l, cwd) => calls.push([l, cwd]) });
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe(process.cwd());
  });
});

const ID = '0f224dd7-fd61-4977-9c85-8acabbb4768f';

/** What each agent's terminal runs to resume a conversation, and to start one without a saved id. */
const AGENT_COMMANDS: Array<[TerminalAgent, string[], string, string]> = [
  ['claude-code', ['claude', '--resume'], 'claude', 'Claude Code'],
  ['antigravity', ['agy', '--conversation'], 'agy', 'Antigravity'],
  ['codex', ['codex', 'resume'], 'codex', 'Codex'],
];

async function launched(agent: TerminalAgent, platform: NodeJS.Platform, resumeId: string | null): Promise<TerminalLaunch> {
  return openCliTerminal(process.cwd(), { agent, resumeId, platform, launcher: () => {} });
}

describe.each(AGENT_COMMANDS)('%s terminal command', (agent, resume, fresh, title) => {
  it('Windows: resumes the saved id, quoted', async () => {
    const launch = await launched(agent, 'win32', ID);
    expect(launch.args[2]).toBe(`start "${title} (AgenticDeck)" cmd.exe /k ${resume.join(' ')} "${ID}"`);
  });

  it('Windows: without an id, starts a new conversation', async () => {
    const launch = await launched(agent, 'win32', null);
    expect(launch.args[2]).toBe(`start "${title} (AgenticDeck)" cmd.exe /k ${fresh}`);
  });

  it('Linux: each word is its own argument, with and without an id', async () => {
    expect((await launched(agent, 'linux', ID)).args.slice(-3)).toEqual([...resume, ID]);
    const launch = await launched(agent, 'linux', null);
    expect(launch.args.at(-1)).toBe(fresh);
  });

  it('refuses a missing binary before opening anything', async () => {
    const calls: TerminalLaunch[] = [];
    await expect(
      openCliTerminal(process.cwd(), { agent, launcher: (l) => calls.push(l), findAgentBinary: () => null })
    ).rejects.toThrow(`\`${fresh}\` was not found in PATH.`);
    expect(calls).toHaveLength(0);
  });
});

describe('conversation ids', () => {
  it('rejects anything a shell or a CLI could read as something else', () => {
    expect(isSafeConversationId(ID)).toBe(true);
    for (const bad of ['', 'a b', 'a"&calc', "a';rm -rf ~", '$(id)', '--yolo', '%PATH%', 'a\nb', 'x'.repeat(200)]) {
      expect(isSafeConversationId(bad)).toBe(false);
    }
    expect(() => terminalCliCommand('codex', { resumeId: 'a & calc' })).toThrow(/not valid/);
    expect(() => buildTerminalLaunch('win32', 'C:\\p', { words: ['claude'], id: '"&calc' })).toThrow(/not valid/);
  });

  it('only Claude Code can name a new conversation', () => {
    expect(terminalCliCommand('claude-code', { newSessionId: ID })).toEqual({ words: ['claude', '--session-id'], id: ID });
    expect(terminalCliCommand('codex', { newSessionId: ID })).toEqual({ words: ['codex'] });
  });

  it('macOS: the id is shell-quoted', () => {
    const launch = buildTerminalLaunch('darwin', '/p', terminalCliCommand('codex', { resumeId: ID }));
    expect(launch.args[1]).toContain(`cd '/p' && codex resume '${ID}'`);
  });
});
