import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  claudeDisallowedTools,
  commandMatches,
  evaluatePermission,
  pathMatches,
  sanitizePermissionRules,
  suggestRuleForToolCall,
  toolTargets,
  type PermissionRule,
} from '../src/index.js';

const ws = path.resolve('/tmp/lc-ws');
const rule = (kind: PermissionRule['kind'], action: PermissionRule['action'], pattern: string): PermissionRule => ({
  id: `${kind}-${action}-${pattern}`,
  kind,
  action,
  pattern,
  createdAt: 0,
});

describe('pattern matching', () => {
  it('commands: exact, * wildcard, whitespace-insensitive', () => {
    expect(commandMatches('pnpm test', 'pnpm   test')).toBe(true);
    expect(commandMatches('pnpm test', 'pnpm test --watch')).toBe(false);
    expect(commandMatches('pnpm test*', 'pnpm test --watch')).toBe(true);
    expect(commandMatches('git * --force', 'git push origin --force')).toBe(true);
    expect(commandMatches('rm (x)', 'rm (x)')).toBe(true); // regex chars are literal
  });

  it('paths: folder prefix, * within a folder, ** across folders', () => {
    expect(pathMatches('secrets', 'secrets/a/b.txt')).toBe(true);
    expect(pathMatches('secrets/', 'secrets/a.txt')).toBe(true);
    expect(pathMatches('secrets', 'secretsX/a.txt')).toBe(false);
    expect(pathMatches('src/*.ts', 'src/a.ts')).toBe(true);
    expect(pathMatches('src/*.ts', 'src/deep/a.ts')).toBe(false);
    expect(pathMatches('src/**/*.ts', 'src/deep/a.ts')).toBe(true);
    expect(pathMatches('src/**/*.ts', 'src/a.ts')).toBe(true);
    expect(pathMatches('./.env', '.env')).toBe(true);
    expect(pathMatches('**', 'anything/here')).toBe(true);
  });
});

describe('evaluatePermission', () => {
  it('no rules or no targets: none', () => {
    expect(evaluatePermission([], 'run_command', { command: 'ls' }, ws).verdict).toBe('none');
    expect(evaluatePermission([rule('command', 'allow', '*')], 'github_pr', {}, ws).verdict).toBe('none');
  });

  it('deny wins over allow', () => {
    const rules = [rule('command', 'allow', 'git *'), rule('command', 'deny', 'git push*')];
    expect(evaluatePermission(rules, 'run_command', { command: 'git status' }, ws).verdict).toBe('allow');
    const v = evaluatePermission(rules, 'run_command', { command: 'git push origin work' }, ws);
    expect(v.verdict).toBe('deny');
  });

  it('paths are made workspace-relative (absolute input, Claude file_path)', () => {
    const rules = [rule('path', 'deny', '.env'), rule('path', 'allow', 'src/**')];
    expect(evaluatePermission(rules, 'read_file', { path: path.join(ws, '.env') }, ws).verdict).toBe('deny');
    expect(evaluatePermission(rules, 'Edit', { file_path: path.join(ws, 'src', 'a.ts') }, ws).verdict).toBe('allow');
    expect(evaluatePermission(rules, 'write_file', { path: 'docs/a.md' }, ws).verdict).toBe('none');
  });

  it('a path outside the workspace never auto-allows', () => {
    const rules = [rule('path', 'allow', '**')];
    expect(evaluatePermission(rules, 'Read', { file_path: path.resolve('/elsewhere/x') }, ws).verdict).toBe('none');
  });

  it('manage_process only checks the command on start', () => {
    expect(toolTargets('manage_process', { action: 'start', command: 'pnpm dev' }).commands).toEqual(['pnpm dev']);
    expect(toolTargets('manage_process', { action: 'stop', process_id: 'p1' }).commands).toEqual([]);
  });
});

describe('suggestRuleForToolCall', () => {
  it('exact command, else exact relative path', () => {
    expect(suggestRuleForToolCall('run_command', { command: ' pnpm  test ' }, ws)).toEqual({
      kind: 'command',
      pattern: 'pnpm test',
    });
    expect(suggestRuleForToolCall('Bash', { command: 'ls' }, ws)).toEqual({ kind: 'command', pattern: 'ls' });
    expect(suggestRuleForToolCall('write_file', { path: path.join(ws, 'src', 'a.ts') }, ws)).toEqual({
      kind: 'path',
      pattern: 'src/a.ts',
    });
    expect(suggestRuleForToolCall('github_pr', {}, ws)).toBeNull();
    expect(suggestRuleForToolCall('Write', { file_path: path.resolve('/elsewhere/x') }, ws)).toBeNull();
  });
});

describe('sanitizePermissionRules', () => {
  it('drops invalid and duplicate entries, trims patterns, fills ids', () => {
    const out = sanitizePermissionRules([
      { kind: 'command', action: 'deny', pattern: ' rm -rf* ' },
      { kind: 'command', action: 'deny', pattern: 'rm -rf*' },
      { kind: 'path', action: 'maybe', pattern: 'x' },
      'nope',
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'command', action: 'deny', pattern: 'rm -rf*' });
    expect(out[0].id).toMatch(/^rule_/);
    expect(sanitizePermissionRules('bad')).toEqual([]);
  });
});

describe('claudeDisallowedTools', () => {
  it('maps deny rules to Claude Code tool specs; allow rules are ignored', () => {
    expect(
      claudeDisallowedTools([
        rule('command', 'deny', 'git push*'),
        rule('command', 'deny', 'rm -rf /'),
        rule('command', 'deny', 'a * b'), // not expressible: skipped
        rule('command', 'allow', 'ls'),
        rule('path', 'deny', 'secrets/'),
      ])
    ).toEqual([
      'Bash(git push:*)',
      'Bash(rm -rf /)',
      'Read(./secrets/**)',
      'Edit(./secrets/**)',
      'Write(./secrets/**)',
    ]);
    expect(claudeDisallowedTools([rule('path', 'deny', '.env')])).toEqual([
      'Read(./.env/**)',
      'Read(./.env)',
      'Edit(./.env/**)',
      'Edit(./.env)',
      'Write(./.env/**)',
      'Write(./.env)',
    ]);
  });
});

describe('Claude Code invocation', () => {
  it('passes deny rules as --disallowedTools, also with Auto-All', async () => {
    const { buildClaudeCodeInvocation } = await import('../src/index.js');
    const built = buildClaudeCodeInvocation({
      prompt: 'hi',
      approvalMode: 'auto-all',
      disallowedTools: claudeDisallowedTools([rule('command', 'deny', 'git push*')]),
    });
    const i = built.args.indexOf('--disallowedTools');
    expect(i).toBeGreaterThan(-1);
    expect(built.args[i + 1]).toBe('Bash(git push:*)');
    expect(built.args).toContain('--dangerously-skip-permissions');
    expect(buildClaudeCodeInvocation({ prompt: 'hi', approvalMode: 'ask' }).args).not.toContain('--disallowedTools');
  });
});
