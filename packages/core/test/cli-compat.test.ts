import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAntigravityInvocation,
  buildAntigravitySideQuestionArgs,
  buildClaudeCodeInvocation,
  buildClaudeSideQuestionArgs,
  buildCodexInvocation,
  buildCodexSideQuestionArgs,
  checkCliFlags,
  CLI_REQUIRED_FLAGS,
  CLI_TESTED_VERSIONS,
  CliCompatCache,
  CliUpdateService,
  compareToTestedVersion,
  parseCliHelp,
  terminalCliCommand,
  type UpdatableCli,
} from '../src/index.js';

let dataDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.LOCAL_CODE_HOME;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cli-compat-'));
  process.env.LOCAL_CODE_HOME = dataDir;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const CLAUDE_ROOT_HELP = `Usage: claude [options] [command] [prompt]

Options:
  --add-dir <directories...>
  --dangerously-skip-permissions
  --disable-slash-commands
  --disallowedTools, --disallowed-tools <tools...>
  --effort <level>
  --fork-session
  --include-partial-messages
  --input-format <format>
  --model <model>
  --no-session-persistence
  --output-format <format>
  --permission-mode <mode>
  --permission-prompts <target>         Who answers permission prompts with
                                        --print: "host" (the SDK host or
                                        --permission-prompt-tool) or "none"
  -p, --print
  -r, --resume [value]
  --session-id <uuid>
  --strict-mcp-config
  --tools <tools...>
  --verbose
`;

const CLAUDE_AUTH_HELP = `Usage: claude auth [options] [command]

Commands:
  login [options]
  logout [options]
  status [options]
`;

const CLAUDE_MCP_HELP = `Usage: claude mcp [options] [command]

Commands:
  add [options]
  list
  remove <name>
`;

const AGY_ROOT_HELP = `Usage of agy:
  --add-dir                       Add a directory
  --conversation                  Resume a conversation
  --dangerously-skip-permissions  Auto-approve all
  --disable-slash-commands        Disable slash commands
  --effort                        Reasoning effort
  --mode                          Execution mode
  --model                         Model
  --output-format                 Output format
  -p                              Print mode
  --sandbox                       Run in sandbox

Available subcommands:
  login           Sign in
  models          List models
`;

const AGY_LOGIN_HELP = `Usage: agy login [flags]

Flags:
  --status  Check current authentication status
`;

function fakeHelpMap(entries: Record<string, string>) {
  return async (_file: string, args: string[]) => {
    const key = args.join(' ');
    if (!(key in entries)) throw new Error(`unexpected args: ${key}`);
    return entries[key]!;
  };
}

function listedTokens(provider: UpdatableCli, subcommand: string[] = []): Set<string> {
  const group = CLI_REQUIRED_FLAGS[provider].find((g) => g.subcommand.join(' ') === subcommand.join(' '));
  return new Set(group?.requirements.map((r) => r.arg) ?? []);
}

function extractFlags(args: string[]): string[] {
  return args.filter((a) => /^-{1,2}[A-Za-z][A-Za-z0-9_-]*$/.test(a));
}

describe('compareToTestedVersion', () => {
  it('classifies newer, older, tested and unknown versions', () => {
    expect(compareToTestedVersion('2.1.359', '2.1.358')).toBe('newer');
    expect(compareToTestedVersion('2.1.357', '2.1.358')).toBe('older');
    expect(compareToTestedVersion('2.1.358', '2.1.358')).toBe('tested');
    expect(compareToTestedVersion('2.1.358 (Claude Code)', '2.1.358')).toBe('tested');
    expect(compareToTestedVersion(null, '2.1.358')).toBe('unknown');
    expect(compareToTestedVersion('0.180.0', null)).toBe('unknown');
    expect(compareToTestedVersion('dev-build', '2.1.358')).toBe('unknown');
  });

  it('keeps codex tested version unset until verified', () => {
    expect(CLI_TESTED_VERSIONS.codex).toBeNull();
  });
});

describe('checkCliFlags', () => {
  it('reports all flags present and records hidden flags without raising missing', async () => {
    const result = await checkCliFlags('claude-code', 'claude', {
      helpOutput: fakeHelpMap({
        '--help': CLAUDE_ROOT_HELP,
        'auth --help': CLAUDE_AUTH_HELP,
        'mcp --help': CLAUDE_MCP_HELP,
      }),
      now: () => 1000,
    });
    expect(result.checkFailed).toBe(false);
    expect(result.missingFlags).toEqual([]);
    expect(result.hiddenFlags).toEqual(['--permission-prompt-tool']);
    expect(result.checkedAt).toBe(1000);
  });

  it('ignores flags mentioned only in wrapped description text', () => {
    const parsed = parseCliHelp(CLAUDE_ROOT_HELP);
    expect(parsed.flags.has('--permission-prompts')).toBe(true);
    expect(parsed.flags.has('--permission-prompt-tool')).toBe(false);
  });

  it('names a missing flag when removed from help output', async () => {
    const withoutEffort = CLAUDE_ROOT_HELP.replace('  --effort <level>\n', '');
    const result = await checkCliFlags('claude-code', 'claude', {
      helpOutput: fakeHelpMap({
        '--help': withoutEffort,
        'auth --help': CLAUDE_AUTH_HELP,
        'mcp --help': CLAUDE_MCP_HELP,
      }),
      now: () => 2000,
    });
    expect(result.checkFailed).toBe(false);
    expect(result.missingFlags).toEqual(['--effort']);
  });

  it('names a missing subcommand flag', async () => {
    const result = await checkCliFlags('antigravity', 'agy', {
      helpOutput: fakeHelpMap({
        '--help': AGY_ROOT_HELP,
        'login --help': 'Usage: agy login [flags]\n\nFlags:\n  --no-browser  Print URL\n',
      }),
      now: () => 3000,
    });
    expect(result.checkFailed).toBe(false);
    expect(result.missingFlags).toEqual(['login --status']);
  });

  it('stays quiet on timeout or error and never reports missing flags', async () => {
    const result = await checkCliFlags('claude-code', 'claude', {
      helpOutput: async () => {
        throw new Error('timed out');
      },
      now: () => 4000,
    });
    expect(result).toEqual({
      missingFlags: [],
      hiddenFlags: [],
      checkFailed: true,
      checkedAt: 4000,
    });

    const empty = await checkCliFlags('antigravity', 'agy', {
      helpOutput: async () => '   \n',
      now: () => 5000,
    });
    expect(empty.checkFailed).toBe(true);
    expect(empty.missingFlags).toEqual([]);
  });
});

describe('CliCompatCache', () => {
  it('caches per CLI version and re-checks when version changes', async () => {
    const helpOutput = vi.fn(
      fakeHelpMap({
        '--help': AGY_ROOT_HELP,
        'login --help': AGY_LOGIN_HELP,
      })
    );
    const cache = new CliCompatCache();

    await cache.scheduleCheck('antigravity', 'agy', '1.6.6', { helpOutput, now: () => 100 });
    expect(helpOutput).toHaveBeenCalledTimes(2);
    expect(cache.status('antigravity', '1.6.6')).toMatchObject({
      testedVersion: CLI_TESTED_VERSIONS.antigravity,
      missingFlags: [],
      checking: false,
      checkedAt: 100,
    });

    // Same version uses the cache
    expect(cache.scheduleCheck('antigravity', 'agy', '1.6.6', { helpOutput, now: () => 200 })).toBeNull();
    expect(helpOutput).toHaveBeenCalledTimes(2);

    // Reloading from disk keeps the cached entry
    const reloaded = new CliCompatCache();
    expect(reloaded.scheduleCheck('antigravity', 'agy', '1.6.6', { helpOutput, now: () => 300 })).toBeNull();
    expect(helpOutput).toHaveBeenCalledTimes(2);

    // New version triggers a fresh check
    await cache.scheduleCheck('antigravity', 'agy', '1.7.0', { helpOutput, now: () => 400 });
    expect(helpOutput).toHaveBeenCalledTimes(4);
    expect(cache.status('antigravity', '1.7.0').checkedAt).toBe(400);
  });

  it('attaches compat to CliUpdateService state without blocking', async () => {
    const service = new CliUpdateService(
      {},
      {
        platform: 'linux',
        home: '/home/u',
        env: () => ({}),
        findBinary: (p) => (p === 'antigravity' ? '/home/u/.local/bin/agy' : null),
        realpath: (p) => p,
        exists: () => false,
        readFile: () => '{}',
        versionOutput: async () => '9.9.9',
        helpOutput: fakeHelpMap({
          '--help': AGY_ROOT_HELP,
          'login --help': AGY_LOGIN_HELP,
        }),
        fetch: (async () => new Response(JSON.stringify({ version: '9.9.9' }))) as unknown as typeof fetch,
      }
    );
    await service.check(true);
    await vi.waitFor(() => {
      const cli = service.state().clis[0];
      expect(cli?.compat?.checkedAt).toBeDefined();
    });
    const cli = service.state().clis[0]!;
    expect(cli.compat).toMatchObject({
      testedVersion: CLI_TESTED_VERSIONS.antigravity,
      versionState: 'newer',
      missingFlags: [],
    });
  });
});

describe('runner flag coverage', () => {
  it('covers every flag passed by claude-code runners and terminal launcher', () => {
    const listed = listedTokens('claude-code');
    const invocations = [
      buildClaudeCodeInvocation({
        prompt: 'hi',
        approvalMode: 'auto-edit',
        claudeSessionId: 'sess-1',
        model: 'opus',
        effort: 'high',
        attachmentsDir: '/tmp/a',
        attachments: [{ id: '1', name: 'a.txt', mimeType: 'text/plain', size: 1, kind: 'file', savedPath: '/tmp/a/a.txt' }],
        disallowedTools: ['Bash'],
        disableRepoMcp: true,
        readOnly: false,
      }).args,
      buildClaudeCodeInvocation({ prompt: 'hi', approvalMode: 'auto-all', interactivePermissions: false }).args,
      buildClaudeCodeInvocation({ prompt: 'hi', approvalMode: 'ask', readOnly: true }).args,
      buildClaudeSideQuestionArgs({ prompt: 'q', claudeSessionId: 'sess-1', model: 'opus', effort: 'low' }),
      terminalCliCommand('claude-code', { resumeId: 'sess-1' }).words,
      terminalCliCommand('claude-code', { newSessionId: 'sess-2' }).words,
    ];
    for (const args of invocations) {
      for (const flag of extractFlags(args)) {
        expect(listed.has(flag), `Missing claude-code flag in CLI_REQUIRED_FLAGS: ${flag}`).toBe(true);
      }
    }
  });

  it('covers every flag passed by antigravity runners and terminal launcher', () => {
    const listed = listedTokens('antigravity');
    const invocations = [
      buildAntigravityInvocation({
        prompt: 'hi',
        approvalMode: 'auto-edit',
        antigravityConversationId: 'conv-1',
        model: 'gemini-3-pro',
        effort: 'high',
        attachmentsDir: '/tmp/a',
      }).args,
      buildAntigravityInvocation({ prompt: 'hi', approvalMode: 'auto-all' }).args,
      buildAntigravityInvocation({ prompt: 'hi', approvalMode: 'ask', readOnly: true }).args,
      buildAntigravitySideQuestionArgs({ prompt: 'q', model: 'gemini-3-pro', effort: 'medium' }),
      terminalCliCommand('antigravity', { resumeId: 'conv-1' }).words,
    ];
    for (const args of invocations) {
      for (const flag of extractFlags(args)) {
        expect(listed.has(flag), `Missing antigravity flag in CLI_REQUIRED_FLAGS: ${flag}`).toBe(true);
      }
    }
  });

  it('covers every flag passed by codex runners and terminal launcher', () => {
    const rootListed = listedTokens('codex');
    const execListed = listedTokens('codex', ['exec']);
    const invocations = [
      buildCodexInvocation({
        prompt: 'hi',
        approvalMode: 'auto-edit',
        platform: 'win32',
        mcpServers: ['godot'],
        codexThreadId: 'thread-1',
        model: 'gpt-5',
        effort: 'high',
        attachments: [{ id: '1', name: 'img.png', mimeType: 'image/png', size: 10, kind: 'image', savedPath: '/tmp/img.png' }],
      }).args,
      buildCodexInvocation({ prompt: 'hi', approvalMode: 'auto-all' }).args,
      buildCodexSideQuestionArgs({ model: 'gpt-5', effort: 'low' }),
    ];
    for (const args of invocations) {
      const execIndex = args.indexOf('exec');
      const before = execIndex >= 0 ? args.slice(0, execIndex) : args;
      const after = execIndex >= 0 ? args.slice(execIndex + 1) : [];
      for (const flag of extractFlags(before)) {
        expect(rootListed.has(flag), `Missing codex root flag in CLI_REQUIRED_FLAGS: ${flag}`).toBe(true);
      }
      for (const flag of extractFlags(after)) {
        expect(execListed.has(flag), `Missing codex exec flag in CLI_REQUIRED_FLAGS: ${flag}`).toBe(true);
      }
    }
    expect(rootListed.has('app-server')).toBe(true);
    expect(rootListed.has('resume')).toBe(true);
  });
});
