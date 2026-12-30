import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadPathRules,
  matchPathRules,
  parsePathRuleFile,
  PathRuleTracker,
} from '../src/context/path-rules.js';
import { runAgentTurn } from '../src/agent/agent-loop.js';
import type { LMStudioClient } from '../src/llm/lmstudio-client.js';
import type { LLMMessage, StoredMessage, ToolCall } from '../src/types/index.js';

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-path-rules-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function writeFile(root: string, rel: string, content: string): Promise<void> {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

describe('parsePathRuleFile', () => {
  it('parses YAML block list, flow array, single string, quotes, and inline comments', () => {
    const block = parsePathRuleFile(`---
paths:
  - "src/api/**/*.ts" # API routes
  - 'packages/web/**/*.{tsx,jsx}'
---
Use strict validation.`);
    expect(block).toEqual({
      paths: ['src/api/**/*.ts', 'packages/web/**/*.{tsx,jsx}'],
      body: 'Use strict validation.',
    });

    const flow = parsePathRuleFile(`---
paths: ["src/**/*.{ts,tsx}", "./tests/**"]
---
Keep types strict.`);
    expect(flow).toEqual({
      paths: ['src/**/*.{ts,tsx}', 'tests/**'],
      body: 'Keep types strict.',
    });

    const single = parsePathRuleFile(`---
paths: "/src/db/*.ts"
---
Never drop columns.`);
    expect(single).toEqual({
      paths: ['src/db/*.ts'],
      body: 'Never drop columns.',
    });
  });

  it('returns empty paths when frontmatter or paths key is missing', () => {
    expect(parsePathRuleFile('# Just markdown').paths).toEqual([]);
    expect(parsePathRuleFile('---\ndescription: global rule\n---\nBody').paths).toEqual([]);
  });
});

describe('loadPathRules and matchPathRules', () => {
  it('discovers nested .claude/rules and .localcode/rules with .localcode taking precedence', async () => {
    const dir = await makeTempDir();
    await writeFile(
      dir,
      '.claude/rules/api.md',
      '---\npaths:\n  - "src/api/**/*.ts"\n---\nClaude API rule'
    );
    await writeFile(
      dir,
      '.localcode/rules/api.md',
      '---\npaths:\n  - "src/api/**/*.ts"\n---\nLocal API rule'
    );
    await writeFile(
      dir,
      '.claude/rules/ui/react.md',
      '---\npaths: ["src/web/**/*.{ts,tsx}"]\n---\nReact component rule'
    );
    await writeFile(dir, '.claude/rules/global.md', '# Global rule without paths frontmatter');

    const rules = await loadPathRules(dir);
    expect(rules.map((r) => r.file)).toEqual(['.claude/rules/ui/react.md', '.localcode/rules/api.md']);
    expect(matchPathRules(rules, 'src/api/v1/users.ts').map((r) => r.body)).toEqual(['Local API rule']);
    expect(matchPathRules(rules, 'src/web/Button.tsx').map((r) => r.body)).toEqual(['React component rule']);
    expect(matchPathRules(rules, 'README.md')).toEqual([]);
  });
});

describe('PathRuleTracker', () => {
  it('injects each rule once and enforces per-rule and total char caps', () => {
    const rules = [
      {
        name: 'r1.md',
        file: '.claude/rules/r1.md',
        source: 'claude' as const,
        paths: ['src/**/*.ts'],
        body: 'A'.repeat(250),
      },
      {
        name: 'r2.md',
        file: '.claude/rules/r2.md',
        source: 'claude' as const,
        paths: ['src/**/*.ts'],
        body: 'B'.repeat(250),
      },
      {
        name: 'r3.md',
        file: '.claude/rules/r3.md',
        source: 'claude' as const,
        paths: ['src/**/*.ts'],
        body: 'C'.repeat(250),
      },
    ];

    const tracker = new PathRuleTracker(rules, '/repo', 120, 200);
    const first = tracker.matchForFile('src/a.ts');
    expect(first).not.toBeNull();
    expect(first!.length).toBeLessThanOrEqual(200);
    expect(first).toContain('[Path Rule: .claude/rules/r1.md]');
    expect(first).toContain('[truncated; read .claude/rules/r1.md for full rule]');
    // Total budget of 200 chars stops after r1 because r2 won't fit usefully
    expect(first).not.toContain('r2.md');

    // Already-injected rule isn't repeated and budget is exhausted
    expect(tracker.matchForFile('src/b.ts')).toBeNull();
    // Outside workspace paths are ignored
    const fresh = new PathRuleTracker(rules, '/repo', 500, 1000);
    expect(fresh.matchForFile('/other/src/a.ts')).toBeNull();
    expect(fresh.matchForFile('src/a.ts')).toContain('r1.md');
    expect(fresh.matchForFile('src/b.ts')).toBeNull();
  });
});

describe('agent loop lazy path-scoped rules', () => {
  it('appends matching rule once on read/edit without bloating the global preamble', async () => {
    const dir = await makeTempDir();
    await writeFile(
      dir,
      '.claude/rules/api.md',
      '---\npaths:\n  - "src/api/**/*.ts"\n---\nValidate all API request bodies with zod.'
    );
    await writeFile(dir, 'src/api/a.ts', 'export const a = 1;\n');
    await writeFile(dir, 'src/api/b.ts', 'export const b = 2;\n');
    await writeFile(dir, 'src/other.ts', 'export const c = 3;\n');

    const replies: ToolCall[][] = [
      [{ id: 'c1', name: 'read_file', arguments: { path: 'src/other.ts' } }],
      [{ id: 'c2', name: 'read_file', arguments: { path: 'src/api/a.ts' } }],
      [{ id: 'c3', name: 'edit_file', arguments: { path: 'src/api/a.ts', old_text: '1', new_text: '10' } }],
      [{ id: 'c4', name: 'read_file', arguments: { path: 'src/api/b.ts' } }],
      [{ id: 'c5', name: 'read_file', arguments: { path: 'src/api/missing.ts' } }],
      [],
    ];
    let step = 0;
    const seenPrompts: LLMMessage[][] = [];
    const llm = {
      streamChat: async (params: { messages: LLMMessage[] }) => {
        seenPrompts.push(params.messages);
        const toolCalls = replies[step++] ?? [];
        return { content: toolCalls.length ? '' : 'done', thinking: '', toolCalls, finishReason: 'stop' };
      },
    } as unknown as LMStudioClient;

    const persisted: StoredMessage[] = [];
    await runAgentTurn({
      llm,
      model: 'm',
      maxContextTokens: 32000,
      workspacePath: dir,
      sessionId: 's',
      turnId: 't1',
      approvalMode: 'auto-all',
      history: [{ id: 'u', sessionId: 's', turnId: 't1', role: 'user', content: 'check api', createdAt: 1 }],
      onEvent: () => {},
      onMessagePersist: (m) => persisted.push(m),
      requestApproval: async (r) => ({ approvalId: r.approvalId, approved: true }),
    });

    // Global preamble never contains the path-scoped rule
    const step1Text = JSON.stringify(seenPrompts[0]);
    expect(step1Text).not.toContain('Validate all API request bodies with zod.');

    const toolResults = persisted.filter((m) => m.role === 'tool');
    expect(toolResults[0].content).not.toContain('Validate all API request bodies with zod.');
    expect(toolResults[1].content).toContain('[Path Rule: .claude/rules/api.md]');
    expect(toolResults[1].content).toContain('Validate all API request bodies with zod.');
    // Edit on same file and read on another matching file do not re-inject the rule
    expect(toolResults[2].content).not.toContain('Validate all API request bodies with zod.');
    expect(toolResults[3].content).not.toContain('Validate all API request bodies with zod.');
    expect(toolResults[4].isError).toBe(true);
  });
});
