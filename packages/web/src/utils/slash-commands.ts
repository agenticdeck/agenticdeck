import type { AgentCommand, SavedPrompt, SessionBackend, ThinkingMode } from '../types';

/**
 * Slash commands AgenticDeck handles itself. Anything else that starts with `/` (for example
 * custom Claude Code commands from `.claude/commands/*.md`) is sent to the agent as text.
 */
export interface SlashCommandDef {
  name: string;
  /** Shown after the name in the menu, e.g. `<question>`. */
  args?: string;
  help: string;
  /** Backends that get this command; others send `/name` to the agent as text. Omitted = all. */
  backends?: SessionBackend[];
  /** Can run while a turn is in progress. */
  whileRunning?: boolean;
  /** Set for saved prompts: picking one sends its text instead of running a command. */
  prompt?: SavedPrompt;
  /** Set for the CLI agent's own commands (its name, shown as a tag): sent to it as text. */
  agent?: string;
}

export const SLASH_COMMANDS: SlashCommandDef[] = [
  {
    name: 'btw',
    args: '<question>',
    help: "Side question: the answer isn't added to the chat",
    whileRunning: true,
  },
  { name: 'mcp', help: "MCP servers for this chat (Claude Code: also opens its own /mcp in a terminal)", whileRunning: true },
  { name: 'model', args: '[name]', help: "Switch this chat's model, or open the model picker" },
  { name: 'effort', args: '[default|off|low|medium|high|xhigh|max]', help: 'Thinking effort for this chat' },
  // Claude Code has its own /compact, so there it goes to the CLI as text
  { name: 'compact', help: 'Summarize older messages now to free context', backends: ['lmstudio'] },
  { name: 'clear', help: 'New chat in the same folder, with the same agent and model' },
  { name: 'undo', help: "Undo the last turn's file changes (restore its checkpoint)" },
  {
    name: 'save',
    args: '<name> [prompt text]',
    help: 'Save a reusable prompt for this folder (no text = your last message)',
  },
  { name: 'unsave', args: '<name>', help: 'Delete a saved prompt from this folder' },
];

const BUILTIN_NAMES = new Set(SLASH_COMMANDS.map((c) => c.name));

/** Saved prompts as menu entries (names taken by AgenticDeck's own commands are skipped). */
export function savedPromptCommands(prompts: SavedPrompt[]): SlashCommandDef[] {
  return prompts
    .filter((p) => !BUILTIN_NAMES.has(p.name))
    .map((p) => ({
      name: p.name,
      args: p.argumentHint,
      help: `${p.description}${p.source === 'claude' ? ' (.claude/commands)' : ' (saved prompt)'}`,
      prompt: p,
    }));
}

const AGENT_LABELS: Partial<Record<SessionBackend, string>> = {
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
};

/** The agent's own commands as menu entries; AgenticDeck's commands and saved prompts win a name clash. */
export function agentCommandEntries(
  commands: AgentCommand[],
  backend: SessionBackend,
  saved: SavedPrompt[] = []
): SlashCommandDef[] {
  const taken = new Set([...BUILTIN_NAMES, ...saved.map((p) => p.name)]);
  return commands
    .filter((c) => !taken.has(c.name.toLowerCase()))
    .map((c) => ({ name: c.name, args: c.argumentHint, help: c.description, agent: AGENT_LABELS[backend] ?? backend }));
}

/**
 * Fills a saved prompt: `$ARGUMENTS` gets all arguments, `$1`..`$9` the space-separated ones.
 * Arguments given to a prompt without placeholders are added on a new line.
 */
export function expandSavedPrompt(body: string, args: string): string {
  const trimmed = args.trim();
  const positional = trimmed ? trimmed.split(/\s+/) : [];
  const hasPlaceholder = /\$ARGUMENTS\b|\$[1-9]\b/.test(body);
  const filled = body.replace(/\$ARGUMENTS\b/g, () => trimmed).replace(/\$([1-9])\b/g, (_, n) => positional[Number(n) - 1] ?? '');
  return !hasPlaceholder && trimmed ? `${filled}\n\n${trimmed}` : filled;
}

/**
 * Text to send for a saved prompt. Claude Code runs its own `.claude/commands` natively, so it
 * gets `/name args`; every other case gets the filled-in prompt.
 */
export function savedPromptText(prompt: SavedPrompt, args: string, backend: SessionBackend): string {
  if (backend === 'claude-code' && prompt.source === 'claude') return `/${prompt.name}${args.trim() ? ` ${args.trim()}` : ''}`;
  return expandSavedPrompt(prompt.body, args).trim();
}

export function commandsFor(backend: SessionBackend): SlashCommandDef[] {
  return SLASH_COMMANDS.filter((c) => !c.backends || c.backends.includes(backend));
}

/**
 * The AgenticDeck command in `text`, or null when it isn't one (plain text or an unknown
 * `/command`, which must reach the agent unchanged).
 */
export function parseSlashCommand(
  text: string,
  backend: SessionBackend,
  saved: SavedPrompt[] = []
): { command: SlashCommandDef; args: string } | null {
  const match = /^\/([a-z0-9][\w:-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  const command = [...commandsFor(backend), ...savedPromptCommands(saved)].find((c) => c.name === name);
  if (!command) return null;
  return { command, args: (match[2] ?? '').trim() };
}

/** Menu entries while the user is typing the command name (`/`, `/co`, ...), before any space. */
export function slashSuggestions(
  input: string,
  backend: SessionBackend,
  saved: SavedPrompt[] = [],
  agentCommands: AgentCommand[] = []
): SlashCommandDef[] {
  const match = /^\/([\w:-]*)$/.exec(input);
  if (!match) return [];
  const typed = match[1].toLowerCase();
  return [
    ...commandsFor(backend),
    ...savedPromptCommands(saved),
    ...agentCommandEntries(agentCommands, backend, saved),
  ].filter((c) => c.name.toLowerCase().startsWith(typed));
}

const EFFORT_ALIASES: Record<string, ThinkingMode> = {
  default: 'default',
  off: 'none',
  none: 'none',
  low: 'low',
  medium: 'medium',
  med: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

/** `/effort` argument to a thinking mode, or null if it isn't a known level. */
export function parseEffortArg(arg: string): ThinkingMode | null {
  return EFFORT_ALIASES[arg.trim().toLowerCase()] ?? null;
}
