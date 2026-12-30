import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  commandsFor,
  expandSavedPrompt,
  parseEffortArg,
  parseSlashCommand,
  savedPromptCommands,
  savedPromptText,
  slashSuggestions,
} from '../src/utils/slash-commands';
import { BtwStack, syncBtwCollapsed, type BtwCardState } from '../src/components/SlashCommandUi';
import type { SavedPrompt } from '../src/types';

describe('slash commands', () => {
  it('parses AgenticDeck commands with their arguments', () => {
    const btw = parseSlashCommand('/btw  what does foo() return?\nand why', 'claude-code');
    expect(btw?.command.name).toBe('btw');
    expect(btw?.args).toBe('what does foo() return?\nand why');
    expect(parseSlashCommand('  /MCP  ', 'lmstudio')?.command.name).toBe('mcp');
    expect(parseSlashCommand('/model', 'antigravity')?.args).toBe('');
  });

  it('leaves unknown /commands and plain text alone so they reach the agent as text', () => {
    expect(parseSlashCommand('/review-pr 12', 'claude-code')).toBeNull();
    expect(parseSlashCommand('/usr/bin/env is missing', 'lmstudio')).toBeNull();
    expect(parseSlashCommand('please run /btw later', 'lmstudio')).toBeNull();
    expect(parseSlashCommand('/', 'lmstudio')).toBeNull();
  });

  it('sends /compact to Claude Code and Antigravity as text but handles it for local models', () => {
    expect(parseSlashCommand('/compact', 'lmstudio')?.command.name).toBe('compact');
    expect(parseSlashCommand('/compact', 'claude-code')).toBeNull();
    expect(parseSlashCommand('/compact', 'antigravity')).toBeNull();
    expect(commandsFor('claude-code').map((c) => c.name)).not.toContain('compact');
  });

  it('only /btw and /mcp run while a turn is in progress', () => {
    const live = commandsFor('lmstudio').filter((c) => c.whileRunning).map((c) => c.name);
    expect(live.sort()).toEqual(['btw', 'mcp']);
  });

  it('suggests commands by prefix while the name is typed, and stops after a space', () => {
    expect(slashSuggestions('/', 'lmstudio').map((c) => c.name)).toEqual(
      commandsFor('lmstudio').map((c) => c.name)
    );
    expect(slashSuggestions('/c', 'lmstudio').map((c) => c.name)).toEqual(['compact', 'clear']);
    expect(slashSuggestions('/c', 'claude-code').map((c) => c.name)).toEqual(['clear']);
    expect(slashSuggestions('/btw ', 'lmstudio')).toEqual([]);
    expect(slashSuggestions('hello', 'lmstudio')).toEqual([]);
    expect(slashSuggestions('/zzz', 'lmstudio')).toEqual([]);
  });

  it('maps /effort arguments to thinking modes', () => {
    expect(parseEffortArg('off')).toBe('none');
    expect(parseEffortArg('HIGH')).toBe('high');
    expect(parseEffortArg('max')).toBe('max');
    expect(parseEffortArg('default')).toBe('default');
    expect(parseEffortArg('turbo')).toBeNull();
  });
});

describe('saved prompts in the / menu', () => {
  const saved: SavedPrompt[] = [
    { name: 'review', description: 'Review code', argumentHint: '<file>', body: 'Review $ARGUMENTS carefully', source: 'claude', file: '.claude/commands/review.md' },
    { name: 'git:sync', description: 'Sync', body: 'Sync the branch', source: 'localcode', file: '.localcode/prompts/git/sync.md' },
    { name: 'undo', description: 'Clash', body: 'x', source: 'localcode', file: '.localcode/prompts/undo.md' },
  ];

  it('lists saved prompts after the built-ins, skipping clashing names', () => {
    const names = slashSuggestions('/', 'lmstudio', saved).map((c) => c.name);
    expect(names.slice(-2)).toEqual(['review', 'git:sync']);
    expect(names.filter((n) => n === 'undo')).toHaveLength(1);
    expect(slashSuggestions('/git:', 'lmstudio', saved).map((c) => c.name)).toEqual(['git:sync']);
    expect(savedPromptCommands(saved)[0]).toMatchObject({ args: '<file>', help: 'Review code (.claude/commands)' });
  });

  it('parses a saved prompt with arguments', () => {
    const parsed = parseSlashCommand('/review src/a.ts', 'antigravity', saved);
    expect(parsed?.command.prompt?.name).toBe('review');
    expect(parsed?.args).toBe('src/a.ts');
    expect(parseSlashCommand('/review x', 'lmstudio')).toBeNull();
  });

  it('fills placeholders', () => {
    expect(expandSavedPrompt('Fix $1 in $2, see $ARGUMENTS', 'bug app.ts')).toBe('Fix bug in app.ts, see bug app.ts');
    expect(expandSavedPrompt('Cost $ARGUMENTS', '$& 5')).toBe('Cost $& 5');
    expect(expandSavedPrompt('No placeholders', 'extra')).toBe('No placeholders\n\nextra');
    expect(expandSavedPrompt('Missing $3', 'a')).toBe('Missing ');
  });

  it('lets Claude Code run its own commands and expands everything else', () => {
    expect(savedPromptText(saved[0], 'a.ts', 'claude-code')).toBe('/review a.ts');
    expect(savedPromptText(saved[0], 'a.ts', 'lmstudio')).toBe('Review a.ts carefully');
    expect(savedPromptText(saved[1], '', 'claude-code')).toBe('Sync the branch');
  });

  it("lists the agent's own commands last, tagged, and leaves them to the agent", () => {
    const own = ['Swarm', 'btw', 'review'].map((name) => ({ name, description: 'd', file: 'f' }));
    const items = slashSuggestions('/', 'antigravity', saved, own);
    expect(items.filter((c) => c.agent).map((c) => c.name)).toEqual(['Swarm']);
    expect(items.at(-1)).toMatchObject({ name: 'Swarm', agent: 'Antigravity' });
    expect(slashSuggestions('/sw', 'antigravity', saved, own).map((c) => c.name)).toEqual(['Swarm']);
    expect(parseSlashCommand('/swarm fix it', 'antigravity', saved)).toBeNull();
  });
});

describe('/btw stack', () => {
  const card = (id: string, overrides: Partial<BtwCardState> = {}): BtwCardState => ({
    id,
    sessionId: 'sess-1',
    question: `question ${id}`,
    answer: `answer ${id}`,
    ...overrides,
  });

  it('auto-collapses older cards when new ones arrive and expands when down to one', () => {
    expect([...syncBtwCollapsed(new Set(), [], ['a'])]).toEqual([]);
    expect([...syncBtwCollapsed(new Set(), ['a'], ['a', 'b'])]).toEqual(['a']);
    expect([...syncBtwCollapsed(new Set(['a']), ['a', 'b'], ['a', 'b', 'c'])]).toEqual(['a', 'b']);
    // Switching back to a chat that already has multiple cards collapses all but the newest
    expect([...syncBtwCollapsed(new Set(), ['x'], ['a', 'b', 'c'])]).toEqual(['a', 'b']);
    // Preserves manual expand/collapse when a sibling is closed (still > 1 left)
    expect([...syncBtwCollapsed(new Set(['b']), ['a', 'b', 'c'], ['a', 'b'])]).toEqual(['b']);
    // Closing down to the sole remaining card expands it
    expect([...syncBtwCollapsed(new Set(['a']), ['a', 'b'], ['a'])]).toEqual([]);
    // Manual collapse of a single card stays collapsed when ids don't change
    expect([...syncBtwCollapsed(new Set(['a']), ['a'], ['a'])]).toEqual(['a']);
  });

  it('renders empty when there are no cards, single expanded card without Close all, and stacked cards collapsed except the newest', () => {
    const noop = () => {};
    expect(renderToStaticMarkup(React.createElement(BtwStack, { cards: [], onClose: noop, onCloseAll: noop }))).toBe('');

    const single = renderToStaticMarkup(
      React.createElement(BtwStack, { cards: [card('1')], onClose: noop, onCloseAll: noop })
    );
    expect(single).toContain('btw-stack-list');
    expect(single).not.toContain('Close all');
    expect(single).toContain('aria-expanded="true"');
    expect(single).toContain('answer 1');

    const multi = renderToStaticMarkup(
      React.createElement(BtwStack, {
        cards: [card('1', { answer: undefined }), card('2')],
        onClose: noop,
        onCloseAll: noop,
      })
    );
    expect(multi).toContain('2 side answers');
    expect(multi).toContain('Close all');
    expect(multi).toContain('aria-expanded="false"');
    expect(multi).toContain('aria-expanded="true"');
    expect(multi).toContain('spin');
    expect(multi).not.toContain('Thinking about it');
    expect(multi).toContain('answer 2');
  });
});
