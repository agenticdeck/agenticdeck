import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { GitService } from '../src/git/git-service.js';
import {
  WORKTREE_SETUP_FILE,
  copyWorktreeLocalFiles,
  hashWorktreeSetup,
  loadWorktreeSetup,
  parseWorktreeInclude,
  parseWorktreeSetupConfig,
  runWorktreeSetup,
} from '../src/git/worktree-setup.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(): Promise<{ repoRoot: string; worktreeDir: string }> {
  const base = await makeTempDir('agenticdeck-wt-test-');
  const repoRoot = path.join(base, 'repo');
  const worktreeDir = path.join(base, 'wt');
  await fs.mkdir(repoRoot, { recursive: true });
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });
  await fs.writeFile(path.join(repoRoot, 'README.md'), '# Test\n', 'utf8');
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoRoot });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  return { repoRoot, worktreeDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('parseWorktreeInclude', () => {
  it('skips blank lines, comments, negations, and path traversal', () => {
    const parsed = parseWorktreeInclude(`
      # local overrides
      
      .env.test
      !keep-out.env
      ../secret.env
      sub/../escape.env
      ./config/*.local
      secrets/
    `);
    expect(parsed).toEqual(['.env.test', 'config/*.local', 'secrets/**']);
  });
});

describe('copyWorktreeLocalFiles / GitService.createWorktree', () => {
  it('auto-copies .env and .env.local without overwriting existing tracked files', async () => {
    const { repoRoot, worktreeDir } = await initTempRepo();
    await fs.writeFile(path.join(repoRoot, '.env'), 'TRACKED=old\n', 'utf8');
    await execFileAsync('git', ['add', '.env'], { cwd: repoRoot });
    await execFileAsync('git', ['commit', '-m', 'track env'], { cwd: repoRoot });

    // Local dirty edit in main checkout should NOT overwrite tracked .env in worktree
    await fs.writeFile(path.join(repoRoot, '.env'), 'TRACKED=local-dirty\n', 'utf8');
    await fs.writeFile(path.join(repoRoot, '.env.local'), 'SECRET=123\n', 'utf8');

    const git = new GitService();
    await git.createWorktree(repoRoot, 'feat/test-env', worktreeDir);

    expect(await fs.readFile(path.join(worktreeDir, '.env'), 'utf8')).toBe('TRACKED=old\n');
    expect(await fs.readFile(path.join(worktreeDir, '.env.local'), 'utf8')).toBe('SECRET=123\n');
  });

  it('copies files matching .worktreeinclude globs and skips node_modules', async () => {
    const { repoRoot, worktreeDir } = await initTempRepo();
    await fs.writeFile(
      path.join(repoRoot, '.worktreeinclude'),
      ['*.local', 'config/dev.json', '../outside.env'].join('\n'),
      'utf8'
    );
    await fs.mkdir(path.join(repoRoot, 'config'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'config', 'dev.json'), '{"ok":true}\n', 'utf8');
    await fs.writeFile(path.join(repoRoot, 'app.local'), 'LOCAL=1\n', 'utf8');
    await fs.mkdir(path.join(repoRoot, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(repoRoot, 'node_modules', 'pkg', 'skip.local'), 'NO\n', 'utf8');

    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/include', worktreeDir], {
      cwd: repoRoot,
    });

    const result = await copyWorktreeLocalFiles(repoRoot, worktreeDir);
    expect(result.copied.sort()).toEqual(['app.local', 'config/dev.json']);
    expect(await fs.readFile(path.join(worktreeDir, 'config', 'dev.json'), 'utf8')).toBe(
      '{"ok":true}\n'
    );
    await expect(
      fs.access(path.join(worktreeDir, 'node_modules', 'pkg', 'skip.local'))
    ).rejects.toThrow();
  });

  it('blocks symlinks escaping the repo', async () => {
    const { repoRoot, worktreeDir } = await initTempRepo();
    const outsideDir = await makeTempDir('agenticdeck-outside-');
    const outsideFile = path.join(outsideDir, 'secret.env');
    await fs.writeFile(outsideFile, 'TOP_SECRET=1\n', 'utf8');

    await fs.writeFile(path.join(repoRoot, '.worktreeinclude'), 'linked.env\n', 'utf8');
    await fs.symlink(outsideFile, path.join(repoRoot, 'linked.env'));

    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/symlink', worktreeDir], {
      cwd: repoRoot,
    });

    const result = await copyWorktreeLocalFiles(repoRoot, worktreeDir);
    expect(result.copied).toEqual([]);
    await expect(fs.access(path.join(worktreeDir, 'linked.env'))).rejects.toThrow();
  });
});

async function writeSetupFile(repoRoot: string, raw: string): Promise<string> {
  const filePath = path.join(repoRoot, WORKTREE_SETUP_FILE);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, raw, 'utf8');
  return filePath;
}

describe('parseWorktreeSetupConfig', () => {
  it('parses valid config, strips UTF-8 BOM, and defaults timeoutSeconds to 120', () => {
    const parsed = parseWorktreeSetupConfig('\uFEFF{"setup":["  pnpm install  ","echo ready"]}');
    expect(parsed).toEqual({
      commands: ['pnpm install', 'echo ready'],
      timeoutSeconds: 120,
    });
    expect(parseWorktreeSetupConfig('{}')).toEqual({ commands: [], timeoutSeconds: 120 });
  });

  it('clamps timeoutSeconds to 5..600 seconds', () => {
    expect(parseWorktreeSetupConfig('{"timeoutSeconds":1}').timeoutSeconds).toBe(5);
    expect(parseWorktreeSetupConfig('{"timeoutSeconds":-10}').timeoutSeconds).toBe(5);
    expect(parseWorktreeSetupConfig('{"timeoutSeconds":9999}').timeoutSeconds).toBe(600);
    expect(parseWorktreeSetupConfig('{"timeoutSeconds":45}').timeoutSeconds).toBe(45);
  });

  it('rejects invalid JSON, non-objects, bad setup entries, and invalid timeouts', () => {
    expect(parseWorktreeSetupConfig('{bad').error).toMatch(/Invalid JSON/);
    expect(parseWorktreeSetupConfig('[]').error).toBeTruthy();
    expect(parseWorktreeSetupConfig('{"setup":"echo hi"}').error).toBeTruthy();
    expect(parseWorktreeSetupConfig('{"setup":[""]}').error).toBeTruthy();
    expect(parseWorktreeSetupConfig('{"setup":["   "]}').error).toBeTruthy();
    expect(parseWorktreeSetupConfig('{"setup":[123]}').error).toBeTruthy();
    expect(parseWorktreeSetupConfig('{"timeoutSeconds":"60"}').error).toBeTruthy();
    expect(parseWorktreeSetupConfig('{"timeoutSeconds":null}').error).toBeTruthy();
  });
});

describe('loadWorktreeSetup & hashWorktreeSetup', () => {
  it('returns exists: false when .localcode/worktree.json is missing', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-setup-');
    expect(await loadWorktreeSetup(repoRoot)).toEqual({
      exists: false,
      commands: [],
      timeoutSeconds: 120,
      hash: null,
    });
  });

  it('computes a deterministic SHA-256 hash of raw file contents', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-setup-');
    const raw = JSON.stringify({ setup: ['echo ok'], timeoutSeconds: 30 }, null, 2);
    await writeSetupFile(repoRoot, raw);

    const status = await loadWorktreeSetup(repoRoot);
    expect(status).toEqual({
      exists: true,
      commands: ['echo ok'],
      timeoutSeconds: 30,
      hash: hashWorktreeSetup(raw),
    });
    expect(hashWorktreeSetup(raw)).toHaveLength(64);
    expect(hashWorktreeSetup(raw)).not.toBe(hashWorktreeSetup(`${raw}\n`));
  });

  it('reports error alongside hash for invalid JSON and rejects symlinks', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-setup-');
    await writeSetupFile(repoRoot, '{not json');
    const invalid = await loadWorktreeSetup(repoRoot);
    expect(invalid.exists).toBe(true);
    expect(invalid.hash).toBe(hashWorktreeSetup('{not json'));
    expect(invalid.error).toMatch(/Invalid JSON/);

    const outsideDir = await makeTempDir('agenticdeck-wt-outside-');
    const outsideFile = path.join(outsideDir, 'worktree.json');
    await fs.writeFile(outsideFile, '{"setup":["echo nope"]}', 'utf8');
    await fs.unlink(path.join(repoRoot, WORKTREE_SETUP_FILE));
    await fs.symlink(outsideFile, path.join(repoRoot, WORKTREE_SETUP_FILE));
    const linked = await loadWorktreeSetup(repoRoot);
    expect(linked.exists).toBe(true);
    expect(linked.hash).toBeNull();
    expect(linked.error).toMatch(/regular file/);
  });
});

describe('runWorktreeSetup', () => {
  it('skips cleanly when missing or invalid', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-run-');
    const worktreePath = await makeTempDir('agenticdeck-wt-dir-');

    expect(await runWorktreeSetup({ repoRoot, worktreePath, trustedHash: null })).toEqual({
      ran: false,
      ok: true,
      skippedReason: 'missing',
    });

    const badRaw = '{"setup":[123]}';
    await writeSetupFile(repoRoot, badRaw);
    const badRes = await runWorktreeSetup({
      repoRoot,
      worktreePath,
      trustedHash: hashWorktreeSetup(badRaw),
    });
    expect(badRes.ran).toBe(false);
    expect(badRes.ok).toBe(false);
    expect(badRes.skippedReason).toBe('invalid');
  });

  it('refuses to run when trustedHash is missing or mismatched', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-run-');
    const worktreePath = await makeTempDir('agenticdeck-wt-dir-');
    const raw = JSON.stringify({ setup: ['echo pwned > marker.txt'] });
    await writeSetupFile(repoRoot, raw);

    const noTrust = await runWorktreeSetup({ repoRoot, worktreePath, trustedHash: null });
    expect(noTrust).toMatchObject({ ran: false, ok: false, skippedReason: 'untrusted' });

    const mismatch = await runWorktreeSetup({
      repoRoot,
      worktreePath,
      trustedHash: '0'.repeat(64),
    });
    expect(mismatch).toMatchObject({ ran: false, ok: false, skippedReason: 'untrusted' });
    await expect(fs.access(path.join(worktreePath, 'marker.txt'))).rejects.toThrow();
  });

  it('runs trusted commands sequentially inside worktreePath and stops on failure', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-run-');
    const worktreePath = await makeTempDir('agenticdeck-wt-dir-');
    const raw = JSON.stringify({
      setup: [
        'node -e "require(\'node:fs\').writeFileSync(\'order.txt\', process.cwd() + \'\\n1\\n\')"',
        'node -e "require(\'node:fs\').appendFileSync(\'order.txt\', \'2\\n\'); console.log(\'step2 ok\')"',
      ],
    });
    await writeSetupFile(repoRoot, raw);

    const okRes = await runWorktreeSetup({
      repoRoot,
      worktreePath,
      trustedHash: hashWorktreeSetup(raw),
    });
    expect(okRes.ran).toBe(true);
    expect(okRes.ok).toBe(true);
    expect(okRes.output).toContain('step2 ok');
    const content = await fs.readFile(path.join(worktreePath, 'order.txt'), 'utf8');
    const lines = content.trimEnd().split(/\r?\n/);
    expect([await fs.realpath(lines[0]!), ...lines.slice(1)]).toEqual([await fs.realpath(worktreePath), '1', '2']);

    // Failure stops remaining commands
    const failRaw = JSON.stringify({
      setup: [
        'node -e "console.error(\'boom\'); process.exit(3)"',
        'node -e "require(\'node:fs\').writeFileSync(\'should-not-exist.txt\', \'x\')"',
      ],
    });
    await writeSetupFile(repoRoot, failRaw);
    const failRes = await runWorktreeSetup({
      repoRoot,
      worktreePath,
      trustedHash: hashWorktreeSetup(failRaw),
    });
    expect(failRes.ran).toBe(true);
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toMatch(/exited with code 3/);
    expect(failRes.output).toContain('boom');
    await expect(fs.access(path.join(worktreePath, 'should-not-exist.txt'))).rejects.toThrow();
  });

  it('aborts cleanly when signal fires', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-abort-');
    const worktreePath = await makeTempDir('agenticdeck-wt-dir-');
    const raw = JSON.stringify({
      setup: ['node -e "setTimeout(() => {}, 10000)"'],
    });
    await writeSetupFile(repoRoot, raw);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 200);
    try {
      const res = await runWorktreeSetup({
        repoRoot,
        worktreePath,
        trustedHash: hashWorktreeSetup(raw),
        signal: controller.signal,
      });
      expect(res.ran).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/aborted/i);
    } finally {
      clearTimeout(timer);
    }
  });

  it('times out long-running setup commands at timeoutSeconds', async () => {
    const repoRoot = await makeTempDir('agenticdeck-wt-timeout-');
    const worktreePath = await makeTempDir('agenticdeck-wt-dir-');
    const raw = JSON.stringify({
      setup: ['node -e "setTimeout(() => {}, 20000)"'],
      timeoutSeconds: 5,
    });
    await writeSetupFile(repoRoot, raw);

    const res = await runWorktreeSetup({
      repoRoot,
      worktreePath,
      trustedHash: hashWorktreeSetup(raw),
    });
    expect(res.ran).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timed out after 5s/i);
  }, 15_000);
});
