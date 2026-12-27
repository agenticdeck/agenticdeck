import { spawn } from 'node:child_process';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import type { SessionBackend } from '../types/index.js';
import { findCodexBinary } from './codex-files.js';

/**
 * Opens a real terminal window in a folder, running an interactive agent CLI there: a new `claude`
 * for the MCP panel (menus such as `/mcp` can't render in print mode), or a chat's own saved
 * conversation for "Continue in terminal".
 */
export interface TerminalLaunch {
  command: string;
  args: string[];
  /** Pass the args to cmd.exe as written (Windows only). */
  verbatim?: boolean;
}

/** The agents that have an interactive CLI. */
export type TerminalAgent = Exclude<SessionBackend, 'lmstudio'>;

const AGENTS: Record<TerminalAgent, { binary: string; title: string; resume: string[] }> = {
  // `claude --help`: -r, --resume [value]
  'claude-code': { binary: 'claude', title: 'Claude Code (AgenticDeck)', resume: ['--resume'] },
  // `agy --help`: --conversation (--resume is its alias)
  antigravity: { binary: 'agy', title: 'Antigravity (AgenticDeck)', resume: ['--conversation'] },
  // `codex resume [SESSION_ID]`; an explicit id also finds sessions started by `codex exec`
  codex: { binary: 'codex', title: 'Codex (AgenticDeck)', resume: ['resume'] },
};

const TITLE = AGENTS['claude-code'].title;

/** A CLI command line. `id` is kept apart so it is validated and quoted. */
export interface CliCommand {
  words: string[];
  id?: string;
}

/** Ids the three CLIs produce (UUIDs and similar). Nothing a shell could read as syntax, or a CLI as a flag. */
export function isSafeConversationId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
}

function checkedId(id: string): string {
  if (!isSafeConversationId(id)) throw new Error('The saved conversation id is not valid, so no terminal was opened.');
  return id;
}

/**
 * The interactive command for an agent: resume `resumeId`, or start a new conversation
 * (`newSessionId` names it, which only Claude Code supports).
 */
export function terminalCliCommand(
  agent: TerminalAgent,
  ids: { resumeId?: string | null; newSessionId?: string } = {}
): CliCommand {
  const { binary, resume } = AGENTS[agent];
  if (ids.resumeId) return { words: [binary, ...resume], id: checkedId(ids.resumeId) };
  if (ids.newSessionId && agent === 'claude-code') {
    return { words: [binary, '--session-id'], id: checkedId(ids.newSessionId) };
  }
  return { words: [binary] };
}

/** Linux terminals tried in order, with how each one runs a command in a folder. */
const LINUX_TERMINALS: Array<{ name: string; args: (cwd: string, cmd: string[]) => string[] }> = [
  { name: 'konsole', args: (cwd, cmd) => ['--workdir', cwd, '-e', ...cmd] },
  { name: 'gnome-terminal', args: (cwd, cmd) => ['--working-directory=' + cwd, '--', ...cmd] },
  { name: 'xfce4-terminal', args: (cwd, cmd) => ['--working-directory=' + cwd, '-x', ...cmd] },
  { name: 'kitty', args: (cwd, cmd) => ['--directory', cwd, ...cmd] },
  { name: 'alacritty', args: (cwd, cmd) => ['--working-directory', cwd, '-e', ...cmd] },
  { name: 'x-terminal-emulator', args: (_cwd, cmd) => ['-e', ...cmd] },
  { name: 'xterm', args: (_cwd, cmd) => ['-e', ...cmd] },
];

/** Builds the command that opens a terminal running `cliCommand` in `cwd` (the spawn also gets `cwd`). */
export function buildTerminalLaunch(
  platform: NodeJS.Platform,
  cwd: string,
  cliCommand: string | CliCommand = 'claude',
  hasBinary: (name: string) => boolean = (name) => Boolean(findBinaryInPath(name)),
  title = TITLE
): TerminalLaunch {
  const { words, id } = typeof cliCommand === 'string' ? { words: [cliCommand], id: undefined } : cliCommand;
  const argv = id === undefined ? words : [...words, checkedId(id)];
  const shellLineFor = (quote: (value: string) => string) =>
    id === undefined ? words.join(' ') : `${words.join(' ')} ${quote(id)}`;
  if (platform === 'win32') {
    // `start` opens a new console window; it inherits the spawn's working folder. `cmd /k` keeps it
    // open after the CLI exits so errors stay readable.
    return {
      command: 'cmd.exe',
      args: ['/d', '/c', `start "${title}" cmd.exe /k ${shellLineFor((v) => `"${v}"`)}`],
      verbatim: true,
    };
  }
  if (platform === 'darwin') {
    const shellLine = `cd ${shellQuote(cwd)} && ${shellLineFor(shellQuote)}`;
    const appleString = shellLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return {
      command: 'osascript',
      args: ['-e', `tell application "Terminal" to do script "${appleString}"`, '-e', 'tell application "Terminal" to activate'],
    };
  }
  for (const term of LINUX_TERMINALS) {
    // No shell here: every word is its own argument, so nothing needs quoting
    if (hasBinary(term.name)) return { command: term.name, args: term.args(cwd, argv) };
  }
  throw new Error(
    'No terminal program was found (tried konsole, gnome-terminal, xfce4-terminal, kitty, alacritty, x-terminal-emulator, xterm). Open a terminal in this folder and run the CLI yourself.'
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface OpenCliTerminalOptions {
  agent: TerminalAgent;
  resumeId?: string | null;
  newSessionId?: string;
  launcher?: (launch: TerminalLaunch, cwd: string) => void;
  /** Test hooks. */
  platform?: NodeJS.Platform;
  findAgentBinary?: (agent: TerminalAgent, env: NodeJS.ProcessEnv) => string | null;
}

function defaultFindAgentBinary(agent: TerminalAgent, env: NodeJS.ProcessEnv): string | null {
  return agent === 'codex' ? findCodexBinary(env) : findBinaryInPath(AGENTS[agent].binary, env);
}

/** Opens the terminal and returns right away (the window lives on its own). */
export async function openCliTerminal(cwd: string, options: OpenCliTerminalOptions): Promise<TerminalLaunch> {
  const env = { ...getAugmentedEnv() };
  // A `claude` started from inside a Claude Code session refuses nested use; this one is the user's own
  delete env.CLAUDECODE;
  const { agent, launcher } = options;
  const command = terminalCliCommand(agent, options);
  // With an injected launcher nothing runs, so the binary is only looked for when a test asks
  const find = options.findAgentBinary ?? (launcher ? null : defaultFindAgentBinary);
  if (find && !find(agent, env)) throw new Error(`\`${AGENTS[agent].binary}\` was not found in PATH.`);
  const launch = buildTerminalLaunch(
    options.platform ?? process.platform,
    cwd,
    command,
    // Nor does it need a terminal program: CI machines have none
    (name) => Boolean(launcher) || Boolean(findBinaryInPath(name, env)),
    AGENTS[agent].title
  );
  if (launcher) {
    launcher(launch, cwd);
    return launch;
  }
  await spawnTerminal(launch, cwd, env);
  return launch;
}

/** A new `claude` conversation in a terminal (the MCP panel's button). */
export function openClaudeTerminal(
  cwd: string,
  options: { launcher?: (launch: TerminalLaunch, cwd: string) => void } = {}
): Promise<TerminalLaunch> {
  return openCliTerminal(cwd, { ...options, agent: 'claude-code' });
}

function spawnTerminal(launch: TerminalLaunch, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd,
      env,
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: launch.verbatim,
      windowsHide: false,
    });
    child.once('error', (err) => reject(new Error(`Couldn't open a terminal: ${err.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
