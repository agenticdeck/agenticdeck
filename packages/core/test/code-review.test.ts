import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_REVIEW_DISALLOWED,
  branchDiff,
  buildAntigravityInvocation,
  buildClaudeCodeInvocation,
  buildCodexInvocation,
  buildPrReviewPayload,
  buildReviewPrompt,
  capRequirements,
  changedFiles,
  chainRequirements,
  diffLineMap,
  impactLimit,
  isBlockingFinding,
  isSameFinding,
  parseReviewFindings,
  requirementsLimit,
  REVIEW_IMPACT_LIMIT,
  REVIEW_IMPACT_MAX_FILES,
  REVIEW_SMALL_IMPACT_LIMIT,
  reviewImpact,
  runAgentTurn,
  runGit,
  snapshotWorkingTree,
  turnDiff,
  type LMStudioClient,
  type StoredMessage,
} from '../src/index.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-review-'));
  dirs.push(dir);
  return dir;
}

async function repo(): Promise<string> {
  const dir = await tempDir();
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 't@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'T'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'a.txt'), 'one\ntwo\n');
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'base'], { cwd: dir });
  return dir;
}

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@
 ten
-old
+eleven
+twelve
 thirteen
`;

describe('findings parsing', () => {
  it('reads the last findings block and cleans each entry', () => {
    const text = [
      '```json\n{"note": 1}\n```',
      'Result:',
      '```json',
      '{"findings":[{"file":"./src\\\\a.ts","line":"11","severity":"HIGH","summary":" boom "},{"file":"","summary":"x"},{"file":"b","summary":"y","line":-1,"severity":"?"}]}',
      '```',
    ].join('\n');
    expect(parseReviewFindings(text)).toEqual({
      error: null,
      // One entry without a file, one with an unknown severity
      invalid: 2,
      findings: [
        { file: 'src/a.ts', line: 11, severity: 'major', summary: 'boom' },
        { file: 'b', line: null, severity: 'minor', summary: 'y' },
      ],
    });
  });

  it('accepts an empty list and an unfenced block', () => {
    expect(parseReviewFindings('```json\n{"findings":[]}\n```')).toEqual({ findings: [], error: null, invalid: 0 });
    expect(parseReviewFindings('Done. {"findings":[{"file":"a","summary":"s"}]}').findings).toHaveLength(1);
  });

  it('reports bad JSON, a missing block and unusable entries', () => {
    expect(parseReviewFindings('```json\n{"findings":[{"file":"a",}]}\n```').error).toMatch(/not valid JSON/);
    expect(parseReviewFindings('Looks fine to me.').error).toMatch(/no findings block/);
    expect(parseReviewFindings('```json\n{"findings":[1,2]}\n```').error).toMatch(/no usable/);
  });

  it('never falls back to an earlier block when the last one is broken or cut off', () => {
    const draft = 'Draft:\n```json\n{"findings":[]}\n```\nFinal:\n';
    expect(parseReviewFindings(`${draft}\`\`\`json\n{"findings":[{"file":"a",}]}\n\`\`\``).error).toMatch(/not valid JSON/);
    expect(parseReviewFindings(`${draft}\`\`\`json\n{"findings":[{"file":"a","severity":"crit`).error).toMatch(/not valid JSON/);
  });

  it('reads a block whose summary holds a code fence', () => {
    const list = [{ file: 'a', line: 1, severity: 'major', summary: 'use ```js\nx\n``` here' }];
    const parsed = parseReviewFindings(`\`\`\`json\n${JSON.stringify({ findings: list })}\n\`\`\``);
    expect(parsed).toEqual({ findings: list, error: null, invalid: 0 });
  });

  it('tells blocking findings, and the same finding reported again, apart', () => {
    const f = (file: string, summary: string, severity = 'major') => ({ file, line: 1, severity: severity as 'major', summary });
    expect(['critical', 'major', 'minor', 'nit'].map((s) => isBlockingFinding(f('a', 's', s)))).toEqual([true, true, false, false]);
    const first = f('src/a.ts', 'The retry loop never stops when the server returns an error.');
    expect(isSameFinding(first, { ...f('src/a.ts', 'Retry loop never stops when the server returns error 500'), line: 40 })).toBe(true);
    expect(isSameFinding(first, f('src/a.ts', 'The token is written to the log file.'))).toBe(false);
    expect(isSameFinding(first, { ...first, file: 'src/b.ts' })).toBe(false);
  });
});

describe('requirements', () => {
  it('go in the prompt with the request to report missing ones, and only when given', () => {
    const prompt = buildReviewPrompt({ label: 'x', diff: DIFF, requirements: ' Add a Stop button ' });
    expect(prompt).toContain('<requirements>\nAdd a Stop button\n</requirements>');
    expect(prompt).toMatch(/missing, incomplete or implemented wrongly/);
    expect(prompt).toMatch(/Look for bugs/);
    expect(buildReviewPrompt({ label: 'x', diff: DIFF, requirements: '  ' })).not.toMatch(/requirements/i);
  });

  it('are capped', () => {
    expect(capRequirements('  ')).toBeNull();
    const cut = capRequirements('x'.repeat(500), 200)!;
    expect(cut).toHaveLength(200);
    expect(cut).toContain('requirements cut here');
    expect(buildReviewPrompt({ label: 'x', diff: '', requirements: 'y'.repeat(100_000) }).length).toBeLessThan(25_000);
    expect(requirementsLimit('antigravity')).toBeLessThan(requirementsLimit('claude-code'));
  });

  it('of a chain keep every job, cutting only the long prompts', () => {
    expect(chainRequirements([])).toBeNull();
    const text = chainRequirements(
      [
        { title: 'Long', prompt: 'x'.repeat(5000) },
        { title: 'Short', prompt: 'SHORT-PROMPT' },
      ],
      1000
    )!;
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text.length).toBeGreaterThan(900);
    expect(text).toContain('## Job 1: Long');
    expect(text).toContain('## Job 2: Short\nSHORT-PROMPT');
  });
});

describe('diffs and PR payload', () => {
  it('maps the new-side lines of each file', () => {
    expect([...diffLineMap(DIFF).get('src/a.ts')!]).toEqual([10, 11, 12, 13]);
  });

  it('comments inline on diff lines and lists the rest in the body', () => {
    const payload = buildPrReviewPayload(
      [
        { file: 'src/a.ts', line: 12, severity: 'major', summary: 'inline' },
        { file: 'src/a.ts', line: 99, severity: 'nit', summary: 'outside' },
        { file: 'other.ts', line: null, severity: 'minor', summary: 'whole file' },
      ],
      DIFF,
      'abc'
    );
    expect(payload).toMatchObject({
      event: 'COMMENT',
      commit_id: 'abc',
      comments: [{ path: 'src/a.ts', line: 12, side: 'RIGHT', body: '**major**: inline' }],
    });
    expect(payload.body).toContain('3 findings');
    expect(payload.body).toContain('src/a.ts:99: outside');
    expect(payload.body).toContain('other.ts: whole file');
  });

  it('puts the rules and the diff in the prompt', () => {
    const prompt = buildReviewPrompt({ label: 'branch x', diff: DIFF, rules: 'RULE-1' });
    expect(prompt).toContain('RULE-1');
    expect(prompt).toContain('+eleven');
    expect(buildReviewPrompt({ label: 'x', diff: DIFF, diffAttached: true })).not.toContain('+eleven');
  });

  it('diffs a branch and a turn, new and uncommitted files included', async () => {
    const dir = await repo();
    await runGit(['switch', '-c', 'work'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'committed.txt'), 'c\n');
    await runGit(['add', '-A'], { cwd: dir });
    await runGit(['commit', '-m', 'work'], { cwd: dir });
    const checkpoint = await snapshotWorkingTree(dir);
    await fs.writeFile(path.join(dir, 'new.txt'), 'n\n');

    const branch = await branchDiff(dir);
    expect(branch).toMatchObject({ branch: 'work', base: 'main' });
    expect(branch.diff).toContain('committed.txt');
    expect(branch.diff).toContain('new.txt');
    const turn = await turnDiff(dir, checkpoint);
    expect(turn).toContain('new.txt');
    expect(turn).not.toContain('committed.txt');
    await expect(branchDiff(dir, { base: '--output=x' })).rejects.toThrow(/Not a branch name/);
  });
});

describe('impact of the change', () => {
  /** A repository where `src/a.ts` changed; returns its diff. */
  async function changedRepo(files: Record<string, string>, change = 'export const a = 2;\n') {
    const dir = await repo();
    const all: Record<string, string> = { 'src/a.ts': 'export const a = 1;\n', ...files };
    for (const [rel, content] of Object.entries(all)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), content);
    }
    const before = await snapshotWorkingTree(dir);
    await fs.writeFile(path.join(dir, 'src/a.ts'), change);
    return { dir, before, diff: await turnDiff(dir, before) };
  }
  const USES_A = "import { a } from './a.js';\n";

  it('reads old and new paths from the headers only', () => {
    const diff =
      'diff --git a/x.ts b/y.ts\nsimilarity index 100%\nrename from x.ts\nrename to y.ts\n' +
      'diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n--- a/not-a-file.ts\n';
    expect([...changedFiles(diff)]).toEqual(['x.ts', 'y.ts', 'gone.ts']);
  });

  it('lists the unchanged importers, tests last, and asks to check them', async () => {
    const { dir, diff } = await changedRepo({
      'src/a.test.ts': USES_A,
      'src/b.ts': USES_A,
      'src/c.ts': 'export const c = 1;\n',
    });
    const impact = await reviewImpact(dir, diff);
    expect(impact).toBe('- src/b.ts imports src/a.ts (a)\n- src/a.test.ts imports src/a.ts (a)');
    // A workspace that is a folder inside the repository
    expect(await reviewImpact(path.join(dir, 'src'), diff)).toBe(impact);

    const prompt = buildReviewPrompt({ label: 'x', diff, impact });
    expect(prompt).toContain('Check whether the change breaks them');
    expect(prompt).toContain('- src/b.ts imports src/a.ts (a)');
  });

  it('leaves out importers that are in the diff', async () => {
    const { dir, before } = await changedRepo({ 'src/b.ts': USES_A });
    await fs.writeFile(path.join(dir, 'src/b.ts'), `${USES_A}export const b = a;\n`);
    expect(await reviewImpact(dir, await turnDiff(dir, before))).toBeNull();
  });

  it('is capped by files and by characters, and says how many are missing', async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/user${i}.ts`, USES_A]));
    const { dir, diff } = await changedRepo(files);
    const byFiles = (await reviewImpact(dir, diff))!.split('\n');
    expect(byFiles).toHaveLength(REVIEW_IMPACT_MAX_FILES + 1);
    expect(byFiles.at(-1)).toContain(`+${60 - REVIEW_IMPACT_MAX_FILES} more`);

    const small = (await reviewImpact(dir, diff, 300))!;
    expect(small.length).toBeLessThanOrEqual(300);
    expect(small).toContain(`+${60 - (small.split('\n').length - 1)} more`);
    expect(impactLimit('antigravity')).toBe(REVIEW_SMALL_IMPACT_LIMIT);
    expect(impactLimit('lmstudio')).toBe(REVIEW_SMALL_IMPACT_LIMIT);
    expect(impactLimit('codex')).toBe(REVIEW_IMPACT_LIMIT);
  });

  it('gives nothing when the graph is unavailable, and the prompt has no list', async () => {
    const missing = path.join(await tempDir(), 'missing');
    expect(await reviewImpact(missing, DIFF)).toBeNull();
    const prompt = buildReviewPrompt({ label: 'x', diff: DIFF, impact: null });
    expect(prompt).not.toContain('import the changed files');
    expect(prompt).toContain('+eleven');
  });

  it('allows findings outside the diff, which go in the body of a PR review', () => {
    expect(buildReviewPrompt({ label: 'x', diff: DIFF })).toContain('A finding may be in an unchanged file');
    const { findings } = parseReviewFindings(
      '```json\n{"findings":[{"file":"src/b.ts","line":11,"severity":"major","summary":"a() is gone"}]}\n```'
    );
    const payload = buildPrReviewPayload(findings, DIFF);
    expect(payload.comments).toEqual([]);
    expect(payload.body).toContain('**major** src/b.ts:11: a() is gone');
  });

  it('asks for over-building findings, which never block', () => {
    expect(buildReviewPrompt({ label: 'x', diff: DIFF })).toContain('"Over-building:"');
    const entry = (severity: string) => ({ file: 'a.ts', line: 1, severity, summary: 'Over-building: copies b()' });
    const { findings, invalid } = parseReviewFindings(
      JSON.stringify({ findings: [entry('major'), entry('minor'), entry('nit')] })
    );
    expect(findings.map((f) => f.severity)).toEqual(['minor', 'minor', 'nit']);
    expect(findings.some(isBlockingFinding)).toBe(false);
    expect(invalid).toBe(0);
  });
});

describe('writes are blocked during a review', () => {
  it('Claude Code: write tools disallowed and permissions never skipped', () => {
    const { args } = buildClaudeCodeInvocation({ prompt: 'p', approvalMode: 'auto-all', readOnly: true });
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--strict-mcp-config');
    const disallowed = args.slice(args.indexOf('--disallowedTools') + 1);
    for (const tool of CLAUDE_REVIEW_DISALLOWED) expect(disallowed).toContain(tool);
  });

  it('Codex: read-only sandbox and MCP servers off in every mode', () => {
    for (const approvalMode of ['ask', 'auto-edit', 'auto-all'] as const) {
      const { args } = buildCodexInvocation({ prompt: 'p', approvalMode, readOnly: true, mcpServers: ['blender'] });
      expect(args.join(' ')).toContain('-s read-only');
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(args).toContain('mcp_servers.blender.enabled=false');
    }
  });

  it('Antigravity: plan mode in a sandbox', () => {
    const { args } = buildAntigravityInvocation({ prompt: 'p', approvalMode: 'auto-all', readOnly: true });
    expect(args.join(' ')).toContain('--mode plan --sandbox');
    expect(args).not.toContain('--dangerously-skip-permissions');
  });

  it('local loop: only read tools, and a write call is refused even in auto-all with an allow rule', async () => {
    const dir = await tempDir();
    const offered: string[][] = [];
    const messages: StoredMessage[] = [];
    let step = 0;
    const llm = {
      streamChat: async (req: { tools?: Array<{ function: { name: string } }> }) => {
        offered.push((req.tools ?? []).map((t) => t.function.name));
        const calls =
          step++ === 0
            ? [
                { id: 'w', name: 'write_file', arguments: { path: 'b.txt', content: 'x' } },
                { id: 'r', name: 'run_command', arguments: { command: 'echo x > c.txt' } },
              ]
            : [];
        return {
          content: calls.length ? '' : 'done',
          thinking: '',
          toolCalls: calls,
          finishReason: 'stop',
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
    } as unknown as LMStudioClient;
    await runAgentTurn({
      llm,
      model: 'm',
      maxContextTokens: 32000,
      workspacePath: dir,
      sessionId: 's',
      turnId: 't',
      history: [],
      approvalMode: 'auto-all',
      readOnly: true,
      repoMapTokens: 0,
      getPermissionRules: () => [{ effect: 'allow', kind: 'command', pattern: '*' } as never],
      onEvent: () => {},
      onMessagePersist: (m) => messages.push(m),
    });
    expect(offered[0]).toContain('read_file');
    for (const name of ['write_file', 'edit_file', 'run_command']) expect(offered[0]).not.toContain(name);
    expect(messages.filter((m) => m.role === 'tool').every((m) => /Unknown tool|read-only/.test(m.content))).toBe(true);
    await expect(fs.readdir(dir)).resolves.toEqual([]);
  });
});
