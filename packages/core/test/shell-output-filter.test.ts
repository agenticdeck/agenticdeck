import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitService } from '@local-code/core';
import { filterShellOutput } from '../src/tools/shell-output-filter.js';
import { runCommandTool } from '../src/tools/shell-tool.js';
import type { ToolContext } from '../src/tools/types.js';

const tmpDirs: string[] = [];

async function makeTempCtx(): Promise<{ dir: string; overflowDir: string; ctx: ToolContext }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-shellfilter-'));
  const overflowDir = path.join(dir, '.overflow');
  tmpDirs.push(dir);
  return {
    dir,
    overflowDir,
    ctx: {
      workspacePath: dir,
      sessionId: 's-sh',
      turnId: 't-sh',
      overflowDir,
      git: new GitService(),
    },
  };
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Shell output filter', () => {
  it('strips ANSI escape codes and collapses carriage-return progress spam', () => {
    const raw =
      '\x1b[32mStarting\x1b[0m\n' +
      'Downloading 10%\rDownloading 40%\rDownloading 80%\rDownloading 100%\n' +
      '\x1b[1;34mDone\x1b[0m\n';

    const res = filterShellOutput(raw, { command: 'curl example.com' });
    expect(res.text).not.toContain('\x1b[');
    expect(res.text).not.toContain('Downloading 10%');
    expect(res.text).not.toContain('Downloading 40%');
    expect(res.text).toContain('Downloading 100%');
    expect(res.text).toContain('Starting');
    expect(res.text).toContain('Done');
  });

  it('compresses vitest passing lines while preserving failures, diffs, stack traces, and file:line refs', () => {
    const passing = Array.from({ length: 12 }, (_, i) => ` ✓ packages/core/test/mod${i}.test.ts (4 tests) ${i + 5}ms`).join('\n');
    const raw = [
      '\x1b[36mRUN\x1b[0m v2.1.8',
      passing,
      ' × packages/core/test/calc.test.ts (1 test) 8ms',
      '   × adds numbers',
      '     → expected 3 to be 4',
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
      ' FAIL  packages/core/test/calc.test.ts > adds numbers',
      'AssertionError: expected 3 to be 4',
      '- Expected',
      '+ Received',
      '- 4',
      '+ 3',
      '    at packages/core/test/calc.test.ts:10:21',
      ' Test Files  1 failed | 12 passed (13)',
      '      Tests  1 failed | 48 passed (49)',
    ].join('\n');

    const res = filterShellOutput(raw, { command: 'pnpm vitest run', exitCode: 1 });
    expect(res.significant).toBe(true);
    expect(res.text).toContain('12 passing test lines collapsed');
    expect(res.text).not.toContain('mod5.test.ts');
    expect(res.text).toContain('AssertionError: expected 3 to be 4');
    expect(res.text).toContain('- 4');
    expect(res.text).toContain('+ 3');
    expect(res.text).toContain('packages/core/test/calc.test.ts:10:21');
    expect(res.text).toContain('Test Files  1 failed | 12 passed (13)');
  });

  it('compresses pytest, cargo test, go test, install logs, and git status hints', () => {
    const pytestOut = [
      ...Array.from({ length: 5 }, (_, i) => `tests/test_a.py::test_${i} PASSED [ ${(i + 1) * 10}%]`),
      'tests/test_a.py::test_fail FAILED [ 60%]',
      '=== FAILURES ===',
      'E       assert 1 == 2',
      'tests/test_a.py:22: AssertionError',
      '1 failed, 5 passed in 0.12s',
    ].join('\n');
    const pytestRes = filterShellOutput(pytestOut, { command: 'pytest' });
    expect(pytestRes.text).toContain('5 pytest PASSED lines collapsed');
    expect(pytestRes.text).toContain('tests/test_a.py:22: AssertionError');
    expect(pytestRes.text).toContain('E       assert 1 == 2');

    const cargoOut = [
      'Compiling foo v0.1.0',
      'Compiling bar v0.2.0',
      'Compiling baz v0.3.0',
      'Compiling qux v0.4.0',
      'test a::t1 ... ok',
      'test a::t2 ... ok',
      'test a::t3 ... ok',
      'test a::t4 ... ok',
      'test a::bad ... FAILED',
      'test result: FAILED. 4 passed; 1 failed',
    ].join('\n');
    const cargoRes = filterShellOutput(cargoOut, { command: 'cargo test' });
    expect(cargoRes.text).toContain('4 cargo build lines collapsed');
    expect(cargoRes.text).toContain('4 cargo test ok lines collapsed');
    expect(cargoRes.text).toContain('test a::bad ... FAILED');

    const goOut = [
      '=== RUN   TestOne',
      '--- PASS: TestOne (0.00s)',
      '=== RUN   TestTwo',
      '--- PASS: TestTwo (0.00s)',
      '=== RUN   TestBroken',
      '    broken_test.go:18: expected ok',
      '--- FAIL: TestBroken (0.01s)',
      'FAIL',
    ].join('\n');
    const goRes = filterShellOutput(goOut, { command: 'go test ./...' });
    expect(goRes.text).toContain('4 go test passing lines collapsed');
    expect(goRes.text).toContain('=== RUN   TestBroken');
    expect(goRes.text).toContain('broken_test.go:18: expected ok');
    expect(goRes.text).toContain('--- FAIL: TestBroken (0.01s)');

    const installOut = [
      'Progress: resolved 10, reused 10, downloaded 0, added 0',
      'Progress: resolved 50, reused 40, downloaded 10, added 0',
      'Progress: resolved 120, reused 100, downloaded 20, added 10',
      'Packages: +20',
      '+ lodash 4.17.21',
      '+ typescript 5.7.2',
      'Done in 2.3s',
    ].join('\n');
    const installRes = filterShellOutput(installOut, { command: 'pnpm install' });
    expect(installRes.text).toContain('package install log lines collapsed');
    expect(installRes.text).toContain('Done in 2.3s');

    const gitOut = [
      'On branch work',
      'Changes not staged for commit:',
      '  (use "git add <file>..." to update what will be committed)',
      '  (use "git restore <file>..." to discard changes in working directory)',
      '\tmodified:   src/index.ts',
    ].join('\n');
    const gitRes = filterShellOutput(gitOut, { command: 'git status' });
    expect(gitRes.text).not.toContain('use "git add');
    expect(gitRes.text).toContain('modified:   src/index.ts');
  });

  it('saves raw output to ctx.overflowDir and appends a pointer when significant noise is filtered', async () => {
    const { overflowDir, ctx } = await makeTempCtx();
    const script = [
      'const esc = String.fromCharCode(27);',
      'for (let i = 0; i < 20; i++) {',
      "  console.log(esc + '[32m ✓ suite-' + i + '.test.ts (3 tests) 10ms' + esc + '[0m');",
      '}',
      "console.log('Test Files  20 passed (20)');",
    ].join(' ');

    const res = await runCommandTool.execute(
      { command: `node -e ${JSON.stringify(script)}` },
      ctx,
      'cmd-1'
    );

    expect(res.isError).toBe(false);
    expect(res.content).toContain('Exit code: 0');
    expect(res.content).toContain('20 passing test lines collapsed');
    expect(res.content).toContain('Full raw output saved to:');

    const match = /Full raw output saved to:\s*(.+?)\]/.exec(res.content);
    expect(match).not.toBeNull();
    const savedPath = match![1].trim();
    expect(path.dirname(savedPath)).toBe(overflowDir);
    const savedRaw = await fs.readFile(savedPath, 'utf8');
    expect(savedRaw).toContain('suite-0.test.ts');
    expect(savedRaw).toContain('suite-19.test.ts');
  });
});
