import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildFlatpakShimScript,
  ensureFlatpakShimDir,
  findRealFlatpak,
  spawnIsolatedProcess,
  withFlatpakShimEnv,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

/** Fake flatpak binary that records its argv as JSON and exits with FAKE_EXIT (default 0). */
const FAKE_FLATPAK = `#!/bin/sh
node -e 'const fs = require("node:fs"); fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(1), ppid: process.ppid, pid: process.pid }));' -- "$@"
exit "\${FAKE_EXIT:-0}"
`;

describe('flatpak-shim', () => {
  let tmp: string;
  let fakeBinDir: string;
  let fakeFlatpak: string;
  let shimDir: string;
  let outFile: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-flatpak-shim-'));
    fakeBinDir = path.join(tmp, 'real-bin');
    shimDir = path.join(tmp, 'shims');
    outFile = path.join(tmp, 'out.json');
    await fs.mkdir(fakeBinDir, { recursive: true });
    fakeFlatpak = path.join(fakeBinDir, 'flatpak');
    await fs.writeFile(fakeFlatpak, FAKE_FLATPAK, { mode: 0o755 });
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  async function runShim(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
    const dir = ensureFlatpakShimDir({
      platform: 'linux',
      shimDir,
      realFlatpakPath: fakeFlatpak,
    });
    expect(dir).toBe(shimDir);
    const shimPath = path.join(shimDir, 'flatpak');
    let exitCode = 0;
    try {
      await execFileAsync(shimPath, args, {
        env: { ...process.env, FAKE_OUT: outFile, ...extraEnv },
      });
    } catch (err) {
      exitCode = (err as { code?: number }).code ?? 1;
    }
    const recorded = JSON.parse(await fs.readFile(outFile, 'utf8')) as {
      argv: string[];
      ppid: number;
      pid: number;
    };
    return { exitCode, ...recorded };
  }

  it.skipIf(process.platform === 'win32')(
    'injects --die-with-parent right after run and preserves spaces and special characters',
    async () => {
      const res = await runShim(['run', 'org.godotengine.Godot', '--path', '/tmp/my game', '--title', "a'b $c *"]);
      expect(res.exitCode).toBe(0);
      expect(res.argv).toEqual([
        'run',
        '--die-with-parent',
        'org.godotengine.Godot',
        '--path',
        '/tmp/my game',
        '--title',
        "a'b $c *",
      ]);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'handles global flags before run (including --installation <name>)',
    async () => {
      const res = await runShim(['--user', '--installation', 'custom', '-v', 'run', 'org.godotengine.Godot']);
      expect(res.exitCode).toBe(0);
      expect(res.argv).toEqual([
        '--user',
        '--installation',
        'custom',
        '-v',
        'run',
        '--die-with-parent',
        'org.godotengine.Godot',
      ]);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'does not duplicate --die-with-parent or -p, and does not inject on flatpak run --help',
    async () => {
      const withLong = await runShim(['run', '--die-with-parent', 'org.godotengine.Godot']);
      expect(withLong.argv).toEqual(['run', '--die-with-parent', 'org.godotengine.Godot']);

      const withShort = await runShim(['run', '-p', 'org.godotengine.Godot']);
      expect(withShort.argv).toEqual(['run', '-p', 'org.godotengine.Godot']);

      const withHelp = await runShim(['run', '--help']);
      expect(withHelp.argv).toEqual(['run', '--help']);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'still injects --die-with-parent when -p or --help belong to the app after the app ID',
    async () => {
      const appHelp = await runShim(['run', 'org.godotengine.Godot', '--help']);
      expect(appHelp.argv).toEqual(['run', '--die-with-parent', 'org.godotengine.Godot', '--help']);

      const appShortP = await runShim(['run', 'org.godotengine.Godot', '-p']);
      expect(appShortP.argv).toEqual(['run', '--die-with-parent', 'org.godotengine.Godot', '-p']);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'passes non-run subcommands through untouched and preserves exit codes',
    async () => {
      const ps = await runShim(['ps', '--columns=instance,application']);
      expect(ps.exitCode).toBe(0);
      expect(ps.argv).toEqual(['ps', '--columns=instance,application']);

      const failing = await runShim(['run', 'org.godotengine.Godot'], { FAKE_EXIT: '42' });
      expect(failing.exitCode).toBe(42);
      expect(failing.argv).toEqual(['run', '--die-with-parent', 'org.godotengine.Godot']);
    }
  );

  it('returns unchanged env on non-Linux or when flatpak is absent, and prepends shim dir once on Linux', () => {
    const baseEnv = { PATH: fakeBinDir };
    expect(withFlatpakShimEnv(baseEnv, { platform: 'win32', shimDir, realFlatpakPath: fakeFlatpak })).toBe(baseEnv);
    expect(withFlatpakShimEnv(baseEnv, { platform: 'darwin', shimDir, realFlatpakPath: fakeFlatpak })).toBe(baseEnv);
    expect(withFlatpakShimEnv(baseEnv, { platform: 'linux', shimDir, realFlatpakPath: null })).toBe(baseEnv);

    const shimmed = withFlatpakShimEnv(baseEnv, { platform: 'linux', shimDir, realFlatpakPath: fakeFlatpak });
    expect(shimmed).not.toBe(baseEnv);
    expect(shimmed?.PATH?.split(path.delimiter)[0]).toBe(shimDir);
    expect(shimmed?.PATH?.split(path.delimiter)[1]).toBe(fakeBinDir);

    // Idempotent when already first on PATH
    const twice = withFlatpakShimEnv(shimmed, { platform: 'linux', shimDir, realFlatpakPath: fakeFlatpak });
    expect(twice).toBe(shimmed);

    // findRealFlatpak skips the shim directory itself
    expect(findRealFlatpak({ PATH: `${shimDir}${path.delimiter}${fakeBinDir}` }, shimDir)).toBe(fakeFlatpak);
    expect(buildFlatpakShimScript("/usr/bin/flat'pak")).toContain("REAL_FLATPAK='/usr/bin/flat'\\''pak'");
  });

  it.skipIf(process.platform !== 'linux')(
    'spawnIsolatedProcess prepends the flatpak shim on PATH so `flatpak run` receives --die-with-parent',
    async () => {
      const prevHome = process.env.LOCAL_CODE_HOME;
      process.env.LOCAL_CODE_HOME = tmp;
      try {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
          FAKE_OUT: outFile,
        };
        const isolated = await spawnIsolatedProcess('flatpak', ['run', 'org.godotengine.Godot', '--version'], {
          cwd: tmp,
          env,
          useSystemdScope: false,
          scopePrefix: 'fp-test',
        });
        const code = await new Promise<number | null>((resolve) => {
          isolated.child.on('close', (c) => resolve(c));
        });
        expect(code).toBe(0);
        const recorded = JSON.parse(await fs.readFile(outFile, 'utf8')) as { argv: string[] };
        expect(recorded.argv).toEqual(['run', '--die-with-parent', 'org.godotengine.Godot', '--version']);
      } finally {
        if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
        else process.env.LOCAL_CODE_HOME = prevHome;
      }
    }
  );
});
