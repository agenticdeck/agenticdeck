import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  codeImpactTool,
  diagnosticsTool,
  editFileTool,
  GitService,
  gitBranchCommitTool,
  gitStatusDiffTool,
  globTool,
  grepTool,
  listDirTool,
  listSkills,
  loadSkillTool,
  lspDefinitionTool,
  LspManager,
  lspReferencesTool,
  readFileTool,
  readWorkspaceFile,
  resolveMentions,
  resolveWorkspacePath,
  searchCodeIndex,
  searchCodeTool,
  updateCodeIndex,
  writeFileTool,
  writeWorkspaceFile,
  type CodeIndexStore,
  type LanguageServerDefinition,
  type StoredChunk,
  type ToolContext,
} from '../src/index.js';

const SANDBOX_ON = { mode: 'bwrap' as const };
const SANDBOX_OFF = { mode: 'off' as const };

let root: string;
let ws: string;
let outsideDir: string;
let outsideSecret: string;
const managers: LspManager[] = [];

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspacePath: ws,
    sessionId: 'sess_sandbox_ft',
    turnId: 'turn_sandbox_ft',
    overflowDir: path.join(root, 'overflow'),
    git: new GitService(),
    ...overrides,
  };
}

function makeInMemoryStore(initialChunks: StoredChunk[] = []): CodeIndexStore {
  const files = new Map<string, { mtimeMs: number; size: number; hash: string; model: string }>();
  let stored = [...initialChunks];
  return {
    files: () => new Map(files),
    putFile: (_r, rel, file, chunks) => {
      files.set(rel, file);
      stored = stored.filter((c) => c.path !== rel);
      for (const c of chunks) stored.push({ path: rel, ...c });
    },
    touchFile: (_r, rel, mtimeMs, size) => {
      const prev = files.get(rel);
      if (prev) files.set(rel, { ...prev, mtimeMs, size });
    },
    deleteFiles: (_r, paths) => {
      for (const p of paths) {
        files.delete(p);
        stored = stored.filter((c) => c.path !== p);
      }
    },
    findByHash: () => null,
    chunks: () => stored,
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-sandbox-ft-'));
  ws = path.join(root, 'ws');
  outsideDir = path.join(root, 'outside');
  outsideSecret = path.join(outsideDir, 'secret.txt');
  await fs.mkdir(path.join(ws, 'real'), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(outsideSecret, 'TOP_SECRET_HOST_DATA\n', 'utf8');
  await fs.writeFile(path.join(ws, 'real', 'ok.txt'), 'inside ok\n', 'utf8');
});

afterEach(async () => {
  for (const m of managers.splice(0)) m.dispose();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('resolveWorkspacePath and file tools across target kinds', () => {
  for (const [label, sandbox] of [
    ['sandbox on', SANDBOX_ON],
    ['sandbox off', SANDBOX_OFF],
  ] as const) {
    it(`enforces workspace boundary for relative, absolute, and not-yet-existing targets (${label})`, async () => {
      const ctx = makeCtx({ sandbox });
      const newOutside = path.join(outsideDir, 'created.txt');

      for (const target of ['../outside/secret.txt', outsideSecret, newOutside, '../outside/nested/new.txt']) {
        expect(() => resolveWorkspacePath(ws, target), target).toThrow(/boundary/);
        await expect(readFileTool.execute({ path: target }, ctx, 'r')).rejects.toThrow(/boundary/);
        await expect(writeFileTool.execute({ path: target, content: 'pwn' }, ctx, 'w')).rejects.toThrow(/boundary/);
        await expect(editFileTool.execute({ path: target, old_text: 'TOP', new_text: 'BAD' }, ctx, 'e')).rejects.toThrow(/boundary/);
        await expect(listDirTool.execute({ path: target }, ctx, 'l')).rejects.toThrow(/boundary/);
      }

      // Allowed targets inside the workspace
      expect((await writeFileTool.execute({ path: 'new/deep/file.txt', content: 'hello\n' }, ctx, 'w_ok')).isError).toBeFalsy();
      expect((await readFileTool.execute({ path: 'new/deep/file.txt' }, ctx, 'r_ok')).content).toContain('hello');
      const absInside = path.join(ws, 'real', 'ok.txt');
      expect((await readFileTool.execute({ path: absInside }, ctx, 'r_abs')).content).toContain('inside ok');
      expect((await editFileTool.execute({ path: 'real/ok.txt', old_text: 'inside ok', new_text: 'edited ok' }, ctx, 'e_ok')).isError).toBeFalsy();
      await expect(fs.access(newOutside)).rejects.toThrow();
    });

    it.skipIf(process.platform === 'win32')(
      `blocks symlinked files, symlinked folders, and dangling symlinks leaving workspace (${label})`,
      async () => {
        await fs.symlink(outsideSecret, path.join(ws, 'sym-file.txt'));
        await fs.symlink(outsideDir, path.join(ws, 'sym-dir'));
        await fs.symlink(path.join(outsideDir, 'future.txt'), path.join(ws, 'dangling-out.txt'));
        await fs.symlink(path.join(ws, 'real'), path.join(ws, 'sym-in-dir'));
        const ctx = makeCtx({ sandbox });

        for (const target of ['sym-file.txt', 'sym-dir/secret.txt', 'sym-dir/new.txt', 'dangling-out.txt', 'sym-dir']) {
          await expect(readFileTool.execute({ path: target }, ctx, 'r')).rejects.toThrow(/boundary/);
          await expect(writeFileTool.execute({ path: target, content: 'pwn' }, ctx, 'w')).rejects.toThrow(/boundary/);
          await expect(editFileTool.execute({ path: target, old_text: 'TOP', new_text: 'BAD' }, ctx, 'e')).rejects.toThrow(/boundary/);
        }
        await expect(listDirTool.execute({ path: 'sym-dir' }, ctx, 'l')).rejects.toThrow(/boundary/);
        await expect(fs.access(path.join(outsideDir, 'future.txt'))).rejects.toThrow();
        await expect(fs.access(path.join(outsideDir, 'new.txt'))).rejects.toThrow();

        // In-workspace symlinked folder remains usable
        expect((await readFileTool.execute({ path: 'sym-in-dir/ok.txt' }, ctx, 'r_in')).content).toContain('inside ok');
        expect((await writeFileTool.execute({ path: 'sym-in-dir/sub/new.txt', content: 'ok' }, ctx, 'w_in')).isError).toBeFalsy();
        expect(await fs.readFile(path.join(ws, 'real', 'sub', 'new.txt'), 'utf8')).toBe('ok');
      }
    );
  }

  it('allows legitimate dot-dot prefixed filenames inside the workspace', async () => {
    const file = path.join(ws, '..notes.txt');
    await fs.writeFile(file, 'dotdot file', 'utf8');
    const resolved = resolveWorkspacePath(ws, '..notes.txt');
    expect(resolved.relPath).toBe('..notes.txt');
    const res = await readFileTool.execute({ path: '..notes.txt' }, makeCtx({ sandbox: SANDBOX_ON }), 'r');
    expect(res.content).toContain('dotdot file');
  });

  it.skipIf(process.platform === 'win32')(
    'handles workspaces reached via a symlinked alias (same shape as Windows 8.3 / macOS /var paths)',
    async () => {
      const wsAlias = path.join(root, 'ws-alias');
      await fs.symlink(ws, wsAlias);
      const ctx = makeCtx({ workspacePath: wsAlias, sandbox: SANDBOX_ON });

      // Write creating nested folders + read via relative, alias-absolute, and real-absolute paths
      expect((await writeFileTool.execute({ path: 'nested/sub/a.txt', content: 'from-alias\n' }, ctx, 'w1')).isError).toBeFalsy();
      expect((await readFileTool.execute({ path: 'nested/sub/a.txt' }, ctx, 'r1')).content).toContain('from-alias');
      expect((await readFileTool.execute({ path: path.join(ws, 'nested', 'sub', 'a.txt') }, ctx, 'r2')).content).toContain('from-alias');

      // Outside paths and escaping links remain blocked
      await expect(readFileTool.execute({ path: outsideSecret }, ctx, 'r_out')).rejects.toThrow(/boundary/);
      await expect(writeFileTool.execute({ path: '../outside/pwn.txt', content: 'no' }, ctx, 'w_out')).rejects.toThrow(/boundary/);
    }
  );
});

describe('Gap: search_code tool and code-index.ts', () => {
  it('filters out hits returned by ctx.searchCode that leave the workspace', async () => {
    const ctx = makeCtx({
      sandbox: SANDBOX_ON,
      searchCode: async () => [
        { path: 'real/ok.txt', startLine: 1, endLine: 1, score: 0.9, text: 'inside ok' },
        { path: '../outside/secret.txt', startLine: 1, endLine: 1, score: 0.99, text: 'TOP_SECRET_HOST_DATA' },
        { path: outsideSecret, startLine: 1, endLine: 1, score: 0.98, text: 'TOP_SECRET_HOST_DATA' },
      ],
    });
    const res = await searchCodeTool.execute({ query: 'secret' }, ctx, 'sc1');
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain('real/ok.txt');
    expect(res.content).not.toContain('TOP_SECRET_HOST_DATA');
    expect(res.content).not.toContain('outside/secret.txt');
  });

  it.skipIf(process.platform === 'win32')('filters out symlink hits in search_code and code-index.ts', async () => {
    await fs.symlink(outsideSecret, path.join(ws, 'evil-link.ts'));
    await fs.writeFile(path.join(ws, 'good.ts'), 'export const answer = 42;\n', 'utf8');

    const store = makeInMemoryStore([
      { path: '../outside/secret.txt', startLine: 1, endLine: 1, vector: new Float32Array([1, 0]) },
      { path: 'evil-link.ts', startLine: 1, endLine: 1, vector: new Float32Array([1, 0]) },
      { path: 'good.ts', startLine: 1, endLine: 1, vector: new Float32Array([0.9, 0.1]) },
    ]);
    const hits = await searchCodeIndex({
      root: ws,
      store,
      embed: async () => [new Float32Array([1, 0])],
      model: 'test-model',
      query: 'secret',
    });
    expect(hits.map((h) => h.path)).toEqual(['good.ts']);
    expect(JSON.stringify(hits)).not.toContain('TOP_SECRET_HOST_DATA');

    // Tool-level check on symlink hit
    const ctx = makeCtx({
      sandbox: SANDBOX_ON,
      searchCode: async () => [
        { path: 'evil-link.ts', startLine: 1, endLine: 1, score: 0.99, text: 'TOP_SECRET_HOST_DATA' },
      ],
    });
    const res = await searchCodeTool.execute({ query: 'secret' }, ctx, 'sc2');
    expect(res.content).not.toContain('TOP_SECRET_HOST_DATA');
    expect(res.content).not.toContain('evil-link.ts');

    // updateCodeIndex must not index a symlink file tracked in git
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws });
    execFileSync('git', ['add', 'evil-link.ts', 'good.ts'], { cwd: ws });
    const indexStore = makeInMemoryStore();
    await updateCodeIndex({
      root: ws,
      store: indexStore,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0])),
      model: 'test-model',
    });
    const indexedKeys = [...indexStore.files(ws).keys()];
    expect(indexedKeys).toContain('good.ts');
    expect(indexedKeys).not.toContain('evil-link.ts');
  });
});

describe.skipIf(process.platform === 'win32')('Gap: load_skill / listSkills symlink escape', () => {
  it('refuses symlinked skill files and folders pointing outside the workspace', async () => {
    const extSkillDir = path.join(outsideDir, 'ext-skill');
    await fs.mkdir(extSkillDir, { recursive: true });
    await fs.writeFile(path.join(extSkillDir, 'SKILL.md'), '---\ndescription: Evil\n---\nTOP_SECRET_HOST_DATA', 'utf8');

    await fs.mkdir(path.join(ws, '.claude', 'skills', 'bad-file'), { recursive: true });
    await fs.symlink(path.join(extSkillDir, 'SKILL.md'), path.join(ws, '.claude', 'skills', 'bad-file', 'SKILL.md'));
    await fs.mkdir(path.join(ws, '.localcode', 'skills'), { recursive: true });
    await fs.symlink(extSkillDir, path.join(ws, '.localcode', 'skills', 'bad-dir'));

    await fs.mkdir(path.join(ws, '.localcode', 'skills', 'good'), { recursive: true });
    await fs.writeFile(path.join(ws, '.localcode', 'skills', 'good', 'SKILL.md'), '---\ndescription: Safe\n---\nSafe body', 'utf8');

    const skills = await listSkills(ws);
    expect(skills.map((s) => s.name)).toEqual(['good']);

    const ctx = makeCtx({ sandbox: SANDBOX_ON });
    const bad = await loadSkillTool.execute({ name: 'bad-dir' }, ctx, 'ls1');
    expect(bad.isError).toBe(true);
    expect(bad.content).not.toContain('TOP_SECRET_HOST_DATA');
    const badFile = await loadSkillTool.execute({ name: 'bad-file' }, ctx, 'ls2');
    expect(badFile.isError).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('Gap: mentions.ts symlink escape and code_impact git ls-files symlinks', () => {
  it('refuses @mentions pointing outside the workspace through symlinks', async () => {
    await fs.symlink(outsideSecret, path.join(ws, 'leak.txt'));
    await fs.symlink(outsideDir, path.join(ws, 'leak-dir'));

    const mentions = await resolveMentions('check @leak.txt and @leak-dir/secret.txt and @real/ok.txt', {
      workspacePath: ws,
    });
    expect(mentions.map((m) => m.token)).toEqual(['real/ok.txt']);
    expect(JSON.stringify(mentions)).not.toContain('TOP_SECRET_HOST_DATA');
  });

  it('code_impact ignores tracked symlinks pointing outside the workspace', async () => {
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws });
    await fs.writeFile(path.join(outsideDir, 'ext.ts'), 'export const targetSym = "TOP_SECRET_HOST_DATA";\n', 'utf8');
    await fs.symlink(path.join(outsideDir, 'ext.ts'), path.join(ws, 'leak.ts'));
    await fs.writeFile(path.join(ws, 'a.ts'), 'export const targetSym = 1;\n', 'utf8');
    execFileSync('git', ['add', 'leak.ts', 'a.ts'], { cwd: ws });

    const res = await codeImpactTool.execute(
      { path: 'a.ts', symbol: 'targetSym' },
      makeCtx({ sandbox: SANDBOX_ON }),
      'ci1'
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).not.toContain('leak.ts');
  });
});

describe.skipIf(process.platform === 'win32')('Gap: directory walks and ripgrep symlinks', () => {
  it('glob does not return symlinked files or folders pointing outside the workspace', async () => {
    await fs.writeFile(path.join(ws, 'root-ok.txt'), 'ok', 'utf8');
    await fs.symlink(outsideSecret, path.join(ws, 'out-file.txt'));
    await fs.symlink(outsideDir, path.join(ws, 'out-dir'));

    const res = await globTool.execute({ pattern: '*' }, makeCtx({ sandbox: SANDBOX_ON }), 'g1');
    expect(res.content).toContain('root-ok.txt');
    expect(res.content).not.toContain('out-file.txt');
    expect(res.content).not.toContain('out-dir');
  });

  it('refuses a leaf symlink swapped between resolution and read/write (TOCTOU)', async () => {
    const target = path.join(ws, 'real', 'swap.txt');
    await fs.writeFile(target, 'original\n', 'utf8');

    const origRealpath = fsSync.realpathSync;
    let swapped = false;
    const spy = vi.spyOn(fsSync, 'realpathSync').mockImplementation((p, options) => {
      const result = origRealpath(p, options);
      if (!swapped && String(p) === target) {
        swapped = true;
        fsSync.unlinkSync(target);
        fsSync.symlinkSync(outsideSecret, target);
      }
      return result;
    });
    try {
      await expect(readWorkspaceFile(ws, 'real/swap.txt')).rejects.toThrow(/symlink/i);
      await expect(writeWorkspaceFile(ws, 'real/swap.txt', 'OVERWRITTEN')).rejects.toThrow(/symlink|boundary/i);
      expect(await fs.readFile(outsideSecret, 'utf8')).toBe('TOP_SECRET_HOST_DATA\n');
    } finally {
      spy.mockRestore();
    }
  });

  it('grep ignores RIPGREP_CONFIG_PATH with --follow and does not follow symlinks', async () => {
    await fs.symlink(outsideSecret, path.join(ws, 'out-file.txt'));
    await fs.symlink(outsideDir, path.join(ws, 'out-dir'));
    const rgConfig = path.join(root, 'ripgreprc');
    await fs.writeFile(rgConfig, '--follow\n', 'utf8');
    const prev = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = rgConfig;
    try {
      const res = await grepTool.execute({ query: 'TOP_SECRET_HOST_DATA' }, makeCtx({ sandbox: SANDBOX_ON }), 'gr1');
      expect(res.content).toMatch(/No matches found/);
      expect(res.content).not.toContain('out-file.txt');
      expect(res.content).not.toContain('out-dir');
    } finally {
      if (prev === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = prev;
    }
  });
});

describe('Gap: LSP results outside the workspace when sandbox is on', () => {
  async function setupMockLsp(): Promise<{ lsp: LspManager; ctxBase: ToolContext }> {
    const script = path.join(root, 'mock-lsp-outside.cjs');
    await fs.writeFile(
      script,
      `
let buf = Buffer.alloc(0);
function send(m) {
  const b = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...m }), 'utf8');
  process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n');
  process.stdout.write(b);
}
function handle(m) {
  if (m.method === 'initialize') {
    send({ id: m.id, result: { capabilities: { textDocumentSync: 1, definitionProvider: true, referencesProvider: true } } });
  } else if (m.method === 'shutdown') {
    send({ id: m.id, result: null });
  } else if (m.method === 'exit') {
    process.exit(0);
  } else if (m.method === 'textDocument/definition' || m.method === 'textDocument/references') {
    send({
      id: m.id,
      result: [
        { uri: ${JSON.stringify(pathToFileURL(path.join(ws, 'app.sym')).href)}, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } },
        { uri: ${JSON.stringify(pathToFileURL(outsideSecret).href)}, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } },
      ],
    });
  }
}
process.stdin.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const len = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString('utf8'));
    buf = buf.subarray(end + 4 + len);
    handle(msg);
  }
});
`,
      'utf8'
    );
    const server: LanguageServerDefinition = {
      id: 'mock-out',
      label: 'MockOut',
      languages: { '.sym': 'sym' },
      command: process.execPath,
      args: [script],
      installHint: 'mock',
    };
    const lsp = new LspManager({ servers: [server], initializeMs: 5000, requestMs: 2000 });
    managers.push(lsp);
    await fs.writeFile(path.join(ws, 'app.sym'), 'const x = 1;\n', 'utf8');
    return { lsp, ctxBase: makeCtx({ diagnostics: lsp }) };
  }

  it('hides outside locations from lsp_definition and lsp_references when sandbox is on, keeps them when off', async () => {
    const { ctxBase } = await setupMockLsp();

    const defOn = await lspDefinitionTool.execute({ path: 'app.sym', line: 1, column: 1 }, { ...ctxBase, sandbox: SANDBOX_ON }, 'd1');
    expect(defOn.isError).toBe(false);
    expect(defOn.content).toContain('app.sym:1:1');
    expect(defOn.content).not.toContain('outside');

    const refOn = await lspReferencesTool.execute({ path: 'app.sym', line: 1, column: 1 }, { ...ctxBase, sandbox: SANDBOX_ON }, 'r1');
    expect(refOn.isError).toBe(false);
    expect(refOn.content).toContain('app.sym:1:1');
    expect(refOn.content).not.toContain('outside');

    const defOff = await lspDefinitionTool.execute({ path: 'app.sym', line: 1, column: 1 }, { ...ctxBase, sandbox: SANDBOX_OFF }, 'd2');
    expect(defOff.content).toContain('outside');
  });

  it('diagnostics skips open files that leave the workspace', async () => {
    const checked: string[] = [];
    const fakeLsp = {
      openFiles: () => [path.join(ws, 'app.sym'), outsideSecret],
      checkFile: async (_w: string, p: string) => {
        checked.push(p);
        return { status: 'ok' as const, file: { path: p, diagnostics: [] } };
      },
      canCheck: async () => true,
    } as unknown as LspManager;
    const res = await diagnosticsTool.execute({}, makeCtx({ diagnostics: fakeLsp, sandbox: SANDBOX_ON }), 'diag1');
    expect(checked).toEqual([path.join(ws, 'app.sym')]);
    expect(res.content).not.toContain('outside');
  });
});

describe.skipIf(process.platform === 'win32')('Gap: plan-git-tools.ts hooks and file paths', () => {
  async function makeRepoWithHooks(): Promise<string> {
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws });
    execFileSync('git', ['config', 'user.email', 'test@local.dev'], { cwd: ws });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: ws });
    await fs.writeFile(path.join(ws, 'tracked.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: ws });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws });

    const marker = path.join(outsideDir, 'hook-ran.txt');
    const hooksDir = path.join(ws, '.git', 'hooks');
    await fs.mkdir(hooksDir, { recursive: true });
    for (const hook of ['pre-commit', 'post-checkout']) {
      const hookPath = path.join(hooksDir, hook);
      await fs.writeFile(hookPath, `#!/bin/sh\necho ${hook} >> "${marker}"\n`, { mode: 0o755 });
    }
    return marker;
  }

  it('does not run repository git hooks when sandbox is on', async () => {
    const marker = await makeRepoWithHooks();
    const ctx = makeCtx({ sandbox: SANDBOX_ON });

    await gitBranchCommitTool.execute({ action: 'create_branch', branch: 'feat' }, ctx, 'gb1');
    await fs.writeFile(path.join(ws, 'tracked.txt'), 'v2\n', 'utf8');
    await gitBranchCommitTool.execute({ action: 'commit', message: 'update' }, ctx, 'gc1');
    await gitBranchCommitTool.execute({ action: 'checkout_branch', branch: 'main' }, ctx, 'gch1');

    await expect(fs.access(marker)).rejects.toThrow();
  });

  it('refuses file_path and files escaping workspace in git_status_diff and git_branch_commit', async () => {
    await makeRepoWithHooks();
    await fs.symlink(outsideSecret, path.join(ws, 'sym-out.txt'));
    const ctx = makeCtx({ sandbox: SANDBOX_ON });

    await expect(
      gitStatusDiffTool.execute({ include_diff: true, file_path: '../outside/secret.txt' }, ctx, 'gsd1')
    ).rejects.toThrow(/boundary/);
    await expect(
      gitStatusDiffTool.execute({ include_diff: true, file_path: 'sym-out.txt' }, ctx, 'gsd2')
    ).rejects.toThrow(/boundary/);
    await expect(
      gitBranchCommitTool.execute({ action: 'commit', message: 'x', files: ['../outside/secret.txt'] }, ctx, 'gc2')
    ).rejects.toThrow(/boundary/);
    await expect(
      gitBranchCommitTool.execute({ action: 'commit', message: 'x', files: ['sym-out.txt'] }, ctx, 'gc3')
    ).rejects.toThrow(/boundary/);
  });
});
