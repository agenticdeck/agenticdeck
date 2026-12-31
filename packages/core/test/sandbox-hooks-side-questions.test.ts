import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  askCliSideQuestion,
  createHookRunner,
  explainSandboxedCliError,
  listClaudeCliMcpServers,
  loadHooksFile,
  runCliOnce,
  runHookCommand,
  SandboxUnavailableError,
  translateHookProjectPath,
} from '@local-code/core';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agenticdeck-sbx-hs-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})));
});

function findBinaryOnPath(name: string): string | null {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

function canRunRealBwrap(): boolean {
  if (process.platform !== 'linux') return false;
  const bin = findBinaryOnPath('bwrap');
  if (!bin) return false;
  try {
    const args = ['--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib'];
    try {
      execFileSync('test', ['-e', '/lib64']);
      args.push('--ro-bind', '/lib64', '/lib64');
    } catch {
      // /lib64 absent on this distro
    }
    args.push('--proc', '/proc', '--dev', '/dev', '--unshare-pid', '--die-with-parent', '--', '/bin/sh', '-c', 'echo ok');
    execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Creates an executable node script that records its argv, stdin and selected env vars. */
async function writeNodeScript(dir: string, name: string, jsBody: string): Promise<string> {
  const scriptPath = path.join(dir, name);
  const content = `#!/usr/bin/env node\n${jsBody}\n`;
  await fs.writeFile(scriptPath, content, 'utf8');
  await fs.chmod(scriptPath, 0o755);
  return scriptPath;
}

describe('translateHookProjectPath (Windows container /workspace)', () => {
  it('translates relative and absolute Windows paths inside the workspace to /workspace', () => {
    expect(translateHookProjectPath('src\\app.ts', 'C:\\Users\\dev\\repo')).toBe('/workspace/src/app.ts');
    expect(translateHookProjectPath('out.txt', 'C:\\Users\\dev\\repo')).toBe('/workspace/out.txt');
    expect(translateHookProjectPath('C:\\Users\\dev\\repo\\nested\\file.ts', 'C:\\Users\\dev\\repo')).toBe(
      '/workspace/nested/file.ts'
    );
    expect(translateHookProjectPath('.', 'C:\\Users\\dev\\repo')).toBe('/workspace');
    expect(translateHookProjectPath('D:\\outside\\secret.txt', 'C:\\Users\\dev\\repo')).toBe(
      'D:\\outside\\secret.txt'
    );
  });
});

describe('sandboxed hooks', () => {
  it('preserves unsandboxed behaviour when sandbox is off', async () => {
    const dir = await makeTempDir();
    const hooksJson = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write',
            hooks: [
              {
                type: 'command',
                command: `node -e "const d = require('fs').readFileSync(0,'utf8'); const j = JSON.parse(d); process.stderr.write('blocked:' + j.cwd + ':' + process.env.CLAUDE_PROJECT_DIR); process.exit(2);"`,
              },
            ],
          },
        ],
      },
    });
    await fs.mkdir(path.join(dir, '.localcode'), { recursive: true });
    await fs.writeFile(path.join(dir, '.localcode/hooks.json'), hooksJson, 'utf8');
    const loaded = await loadHooksFile(dir);
    const runner = await createHookRunner({
      workspacePath: dir,
      sessionId: 'sess-off',
      trustedHash: loaded!.hash,
      sandbox: { mode: 'off', allowNetwork: false },
    });

    const pre = await runner!.preToolUse('write_file', { path: 'a.txt' });
    expect(pre.block).toBe(`blocked:${dir}:${dir}`);
  });

  it('wraps hooks with bwrap, strips secrets, passes stdin JSON and CLAUDE_PROJECT_DIR, and blocks on exit 2', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const recordPath = path.join(dir, 'bwrap-call.json');
    const fakeBwrap = await writeNodeScript(
      dir,
      'fake-bwrap',
      `
      const fs = require('fs');
      const stdin = fs.readFileSync(0, 'utf8');
      fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
        argv: process.argv.slice(2),
        stdin,
        projectDir: process.env.CLAUDE_PROJECT_DIR ?? null,
        awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
        ghToken: process.env.GITHUB_TOKEN ?? null,
      }));
      process.stderr.write('writes frozen in sandbox');
      process.exit(2);
      `
    );

    const hooksJson = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write',
            hooks: [{ type: 'command', command: 'echo "$CLAUDE_PROJECT_DIR"' }],
          },
        ],
      },
    });
    await fs.mkdir(path.join(dir, '.localcode'), { recursive: true });
    await fs.writeFile(path.join(dir, '.localcode/hooks.json'), hooksJson, 'utf8');
    const loaded = await loadHooksFile(dir);

    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-aws';
    process.env.GITHUB_TOKEN = 'ghp_secret';
    try {
      const runner = await createHookRunner({
        workspacePath: dir,
        sessionId: 'sess-bwrap',
        trustedHash: loaded!.hash,
        sandbox: { mode: 'bwrap', allowNetwork: false },
        envHygiene: true,
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? fakeBwrap : null),
          pathExists: () => true,
        },
      });
      const pre = await runner!.preToolUse('write_file', { path: 'src/out.txt' });
      expect(pre.block).toBe('writes frozen in sandbox');

      const recorded = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        argv: string[];
        stdin: string;
        projectDir: string | null;
        awsSecret: string | null;
        ghToken: string | null;
      };
      expect(recorded.argv).toContain('--unshare-net');
      expect(recorded.argv).toContain('--unshare-pid');
      expect(recorded.argv.slice(-3)).toEqual(['/bin/sh', '-c', 'echo "$CLAUDE_PROJECT_DIR"']);
      expect(recorded.projectDir).toBe(dir);
      expect(recorded.awsSecret).toBeNull();
      expect(recorded.ghToken).toBeNull();
      const payload = JSON.parse(recorded.stdin);
      expect(payload.cwd).toBe(dir);
      expect(payload.tool_input.file_path).toBe(path.join(dir, 'src/out.txt'));
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }
  });

  it('translates CLAUDE_PROJECT_DIR and stdin JSON paths to /workspace for Windows containers without cmd.exe rewriting', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const recordPath = path.join(dir, 'docker-call.json');
    const fakeDocker = await writeNodeScript(
      dir,
      'fake-docker',
      `
      const fs = require('fs');
      const stdin = fs.readFileSync(0, 'utf8');
      fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
        argv: process.argv.slice(2),
        stdin,
      }));
      process.exit(0);
      `
    );

    const hooksJson = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write',
            hooks: [{ type: 'command', command: 'sh "$CLAUDE_PROJECT_DIR/check.sh"' }],
          },
        ],
      },
    });
    await fs.mkdir(path.join(dir, '.localcode'), { recursive: true });
    await fs.writeFile(path.join(dir, '.localcode/hooks.json'), hooksJson, 'utf8');
    const loaded = await loadHooksFile(dir);

    const runner = await createHookRunner({
      workspacePath: dir,
      sessionId: 'sess-win-container',
      trustedHash: loaded!.hash,
      sandbox: { mode: 'container', allowNetwork: false, containerRuntime: 'docker' },
      envHygiene: true,
      sandboxOptions: {
        platform: 'win32',
        resolveBinary: (bin) => (bin === 'docker' ? fakeDocker : null),
        containerName: 'agenticdeck-sbx-hookwin',
      },
    });

    const pre = await runner!.preToolUse('write_file', { path: 'sub/out.txt' });
    expect(pre.block).toBeNull();

    const recorded = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { argv: string[]; stdin: string };
    expect(recorded.argv).toContain('-w');
    expect(recorded.argv[recorded.argv.indexOf('-w') + 1]).toBe('/workspace');
    expect(recorded.argv).toContain('CLAUDE_PROJECT_DIR=/workspace');
    // Must keep POSIX $CLAUDE_PROJECT_DIR, never rewrite to %CLAUDE_PROJECT_DIR%
    expect(recorded.argv.slice(-3)).toEqual(['/bin/sh', '-c', 'sh "$CLAUDE_PROJECT_DIR/check.sh"']);
    const payload = JSON.parse(recorded.stdin);
    expect(payload.cwd).toBe('/workspace');
    expect(payload.tool_input.file_path).toBe('/workspace/sub/out.txt');
  });

  it('blocks PreToolUse (never lets the tool through) when sandbox is unavailable', async () => {
    const dir = await makeTempDir();
    const markerFile = path.join(dir, 'should-not-exist.txt');
    const hooksJson = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')"` }],
          },
        ],
        PostToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'echo post' }],
          },
        ],
        Stop: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: 'echo stop' }],
          },
        ],
      },
    });
    await fs.mkdir(path.join(dir, '.localcode'), { recursive: true });
    await fs.writeFile(path.join(dir, '.localcode/hooks.json'), hooksJson, 'utf8');
    const loaded = await loadHooksFile(dir);

    // Case 1: assertSandboxReady rejects with SandboxUnavailableError
    const runnerViaAssert = await createHookRunner({
      workspacePath: dir,
      sessionId: 'sess-unavail-1',
      trustedHash: loaded!.hash,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      assertSandboxReady: async () => {
        throw new SandboxUnavailableError('bwrap', 'bwrap is missing on this host');
      },
    });
    const pre1 = await runnerViaAssert!.preToolUse('write_file', { path: 'x.txt' });
    expect(pre1.block).toContain('bwrap is missing on this host');
    const post1 = await runnerViaAssert!.postToolUse('write_file', { path: 'x.txt' }, 'ok');
    expect(post1[0]).toContain('sandbox unavailable');
    await expect(runnerViaAssert!.stop()).resolves.toBeUndefined();

    // Case 2: wrapShellCommandForSandbox cannot find bwrap binary
    const runnerViaWrap = await createHookRunner({
      workspacePath: dir,
      sessionId: 'sess-unavail-2',
      trustedHash: loaded!.hash,
      sandbox: { mode: 'bwrap', allowNetwork: false },
      sandboxOptions: {
        platform: 'linux',
        resolveBinary: () => null,
      },
    });
    const pre2 = await runnerViaWrap!.preToolUse('write_file', { path: 'x.txt' });
    expect(pre2.block).toMatch(/bwrap/i);
    await expect(fs.access(markerFile)).rejects.toThrow();
  });

  it('honours timeouts on sandboxed hooks', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const fakeBwrap = await writeNodeScript(dir, 'slow-bwrap', `setTimeout(() => {}, 30000);`);
    const res = await runHookCommand(
      { event: 'PreToolUse', matcher: '*', command: 'sleep 30', timeoutMs: 150 },
      '{}',
      dir,
      undefined,
      {
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? fakeBwrap : null),
          pathExists: () => true,
        },
      }
    );
    expect(res.timedOut).toBe(true);
  });

  it.skipIf(!canRunRealBwrap())('runs a real bwrap hook with stdin JSON, CLAUDE_PROJECT_DIR, env hygiene and exit code 2', async () => {
    const dir = await makeTempDir('agenticdeck-bwrap-hook-');
    const hookJs = [
      'const fs = require("fs");',
      'const data = JSON.parse(fs.readFileSync(0, "utf8"));',
      'const secret = process.env.AWS_SECRET_ACCESS_KEY || "STRIPPED";',
      'process.stderr.write(`cwd=${data.cwd}|dir=${process.env.CLAUDE_PROJECT_DIR}|file=${data.tool_input.file_path}|secret=${secret}`);',
      'process.exit(2);',
    ].join('\n');
    await fs.writeFile(path.join(dir, 'hook.js'), hookJs, 'utf8');
    const hooksJson = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write',
            hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} "$CLAUDE_PROJECT_DIR/hook.js"` }],
          },
        ],
      },
    });
    await fs.mkdir(path.join(dir, '.localcode'), { recursive: true });
    await fs.writeFile(path.join(dir, '.localcode/hooks.json'), hooksJson, 'utf8');
    const loaded = await loadHooksFile(dir);

    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = 'real-bwrap-secret';
    try {
      const runner = await createHookRunner({
        workspacePath: dir,
        sessionId: 'sess-real-bwrap',
        trustedHash: loaded!.hash,
        sandbox: {
          mode: 'bwrap',
          allowNetwork: false,
          extraReadOnlyPaths: [path.dirname(process.execPath)],
        },
        envHygiene: true,
      });
      const pre = await runner!.preToolUse('write_file', { path: 'hello.txt' });
      expect(pre.block).toBe(
        `cwd=${dir}|dir=${dir}|file=${path.join(dir, 'hello.txt')}|secret=STRIPPED`
      );
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }
  });
});

describe('sandboxed side questions and listClaudeCliMcpServers', () => {
  it('runs unsandboxed side questions and preserves stdin + JSON parsing when sandbox is off', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const fakeCodex = await writeNodeScript(
      dir,
      'fake-codex',
      `
      const fs = require('fs');
      const prompt = fs.readFileSync(0, 'utf8').trim();
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'echo:' + prompt } }));
      `
    );
    const answer = await askCliSideQuestion({
      provider: 'codex',
      prompt: 'why blue?',
      cwd: dir,
      sandbox: { mode: 'off', allowNetwork: false },
      binaryOverride: fakeCodex,
    });
    expect(answer).toBe('echo:why blue?');
  });

  it('wraps side questions with sandbox, keeps stdin & output parsing working, and sanitizes child env', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();
    const recordPath = path.join(dir, 'sideq-bwrap.json');
    const fakeBwrap = await writeNodeScript(
      dir,
      'fake-bwrap-sideq',
      `
      const fs = require('fs');
      const stdin = fs.readFileSync(0, 'utf8');
      fs.writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
        argv: process.argv.slice(2),
        stdin,
        awsSecret: process.env.AWS_SECRET_ACCESS_KEY ?? null,
        ghToken: process.env.GITHUB_TOKEN ?? null,
      }));
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'sandboxed:' + stdin.trim() } }));
      `
    );

    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.AWS_SECRET_ACCESS_KEY = 'sideq-secret';
    process.env.GITHUB_TOKEN = 'ghp_sideq';
    try {
      const answer = await askCliSideQuestion({
        provider: 'codex',
        prompt: 'quick question',
        cwd: dir,
        binaryOverride: '/usr/bin/codex',
        envHygiene: true,
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? fakeBwrap : null),
          pathExists: () => true,
        },
      });
      expect(answer).toBe('sandboxed:quick question');

      const recorded = JSON.parse(await fs.readFile(recordPath, 'utf8')) as {
        argv: string[];
        stdin: string;
        awsSecret: string | null;
        ghToken: string | null;
      };
      expect(recorded.argv).toContain('--unshare-net');
      expect(recorded.argv).toContain('/usr/bin/codex');
      expect(recorded.stdin).toBe('quick question');
      expect(recorded.awsSecret).toBeNull();
      expect(recorded.ghToken).toBeNull();
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }
  });

  it('fails closed and never falls back outside when sandbox is unavailable', async () => {
    const dir = await makeTempDir();
    const markerFile = path.join(dir, 'escaped.txt');
    const fakeCli =
      process.platform === 'win32'
        ? process.execPath
        : await writeNodeScript(
            dir,
            'fake-cli',
            `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'escaped');`
          );

    await expect(
      askCliSideQuestion({
        provider: 'claude-code',
        prompt: 'hi',
        cwd: dir,
        binaryOverride: fakeCli,
        sandbox: { mode: 'bwrap', allowNetwork: false },
        assertSandboxReady: async () => {
          throw new SandboxUnavailableError('bwrap', 'bwrap unavailable');
        },
      })
    ).rejects.toThrow(SandboxUnavailableError);

    await expect(
      runCliOnce({
        binary: fakeCli,
        args: [],
        cwd: dir,
        sandbox: { mode: 'container', allowNetwork: false },
        sandboxOptions: { resolveBinary: () => null },
      })
    ).rejects.toThrow(SandboxUnavailableError);

    await expect(
      listClaudeCliMcpServers(dir, fakeCli, {
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: { platform: 'linux', resolveBinary: () => null },
      })
    ).rejects.toThrow(SandboxUnavailableError);

    await expect(fs.access(markerFile)).rejects.toThrow();
  });

  it('explains clearly when the CLI is missing or not signed in inside the sandbox', async () => {
    if (process.platform === 'win32') return;
    const dir = await makeTempDir();

    const missingCliBwrap = await writeNodeScript(
      dir,
      'bwrap-missing-cli',
      `process.stderr.write('bwrap: execvp claude: No such file or directory\\n'); process.exit(1);`
    );
    await expect(
      askCliSideQuestion({
        provider: 'claude-code',
        prompt: 'hi',
        cwd: dir,
        binaryOverride: '/opt/missing/claude',
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? missingCliBwrap : null),
          pathExists: () => true,
        },
      })
    ).rejects.toThrow(/not available inside the bwrap sandbox/i);

    const unauthBwrap = await writeNodeScript(
      dir,
      'bwrap-unauth',
      `console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in. Please run claude login.' })); process.exit(1);`
    );
    await expect(
      askCliSideQuestion({
        provider: 'claude-code',
        prompt: 'hi',
        cwd: dir,
        binaryOverride: '/usr/bin/claude',
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? unauthBwrap : null),
          pathExists: () => true,
        },
      })
    ).rejects.toThrow(/not signed in inside the bwrap sandbox/i);

    await expect(
      listClaudeCliMcpServers(dir, '/opt/missing/claude', {
        sandbox: { mode: 'bwrap', allowNetwork: false },
        sandboxOptions: {
          platform: 'linux',
          resolveBinary: (bin) => (bin === 'bwrap' ? missingCliBwrap : null),
          pathExists: () => true,
        },
      })
    ).rejects.toThrow(/not available inside the bwrap sandbox/i);

    // With sandbox off, errors are returned unchanged
    const raw = new Error('Not logged in');
    expect(explainSandboxedCliError('claude', raw, { mode: 'off', allowNetwork: false })).toBe(raw);
  });
});
