import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installStandIns } from '../lib/app.mjs';
import { exportMp4, retime } from '../lib/ffmpeg.mjs';
import { assertIsolated, buildIsolatedEnv, createRunDirs, findFreePort, RESERVED_PORT } from '../lib/env.mjs';
import { findPrivateText, privacyTerms } from '../lib/privacy.mjs';
import { createPointer } from '../lib/pointer.mjs';
import { findRunProcesses, stopRunProcesses } from '../lib/processes.mjs';
import { claimTurn, validateAgents } from '../stand-ins/script.mjs';
import { claudeTurn, localTurn } from '../story/fuel-bar.mjs';

type Run = ReturnType<typeof createRunDirs>;
const runs: Run[] = [];
const newRun = () => {
  const run = createRunDirs();
  runs.push(run);
  return run;
};
afterEach(() => {
  for (const run of runs.splice(0)) fs.rmSync(run.root, { recursive: true, force: true });
});

// The rig needs /proc and flock
describe.skipIf(process.platform !== 'linux')('media rig: isolated environment', () => {
  it('keeps every home inside a new temp folder and copies nothing from the caller', async () => {
    const [a, b] = [newRun(), newRun()];
    expect(a.root).not.toBe(b.root);
    process.env.ANTHROPIC_API_KEY = 'secret-from-the-caller';
    try {
      const env = buildIsolatedEnv(a, await findFreePort()) as Record<string, string>;
      for (const key of ['HOME', 'LOCAL_CODE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMPDIR', 'GIT_CONFIG_GLOBAL']) {
        expect(env[key]!.startsWith(`${a.root}/`), key).toBe(true);
      }
      expect(JSON.stringify(env)).not.toContain('secret-from-the-caller');
      expect(env.HOME).not.toBe(os.homedir());
      const child = execFileSync(process.execPath, ['-p', 'require("os").homedir()'], { env, encoding: 'utf8' }).trim();
      expect(child).toBe(a.home);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('refuses the port of the running app, real homes and leaked variables', () => {
    const run = newRun();
    expect(() => buildIsolatedEnv(run, RESERVED_PORT)).toThrow(/4111/);
    expect(() => buildIsolatedEnv(run, 45001, { LOCAL_CODE_HOME: path.join(os.homedir(), '.local_code') })).toThrow(/LOCAL_CODE_HOME/);
    expect(() => buildIsolatedEnv(run, 45001, { CODEX_HOME: path.join(os.homedir(), '.codex') })).toThrow(/CODEX_HOME/);
    expect(() => buildIsolatedEnv(run, 45001, { APPIMAGE: '/x/AgenticDeck.AppImage' })).toThrow(/APPIMAGE/);
    expect(() => buildIsolatedEnv(run, 45001, { PATH: '/usr/bin' })).toThrow(/PATH/);
    const env = buildIsolatedEnv(run, 45001);
    expect(() => assertIsolated(env, run, run.root)).toThrow(/outside the real home/);
  });

  it('puts the stand-in CLIs first on PATH', () => {
    const run = newRun();
    installStandIns(run);
    const env = buildIsolatedEnv(run, 45001);
    for (const name of ['claude', 'codex']) {
      expect(execFileSync('/bin/sh', ['-c', `command -v ${name}`], { env, encoding: 'utf8' }).trim()).toBe(path.join(run.bin, name));
    }
    const auth = execFileSync(path.join(run.bin, 'claude'), ['auth', 'status'], { env, encoding: 'utf8' });
    expect(JSON.parse(auth)).not.toHaveProperty('email');
  });

  it('stops only processes that carry the marker of its own run', async () => {
    const run = newRun();
    const own = spawn('sleep', ['30'], { env: buildIsolatedEnv(run, 45001) });
    const other = spawn('sleep', ['30'], { env: { PATH: process.env.PATH } });
    try {
      await Promise.all([own, other].map((p) => new Promise((r) => p.once('spawn', r))));
      expect(findRunProcesses(run.id)).toEqual([own.pid]);
      expect(await stopRunProcesses(run.id)).toEqual([]);
      expect(() => process.kill(other.pid!, 0)).not.toThrow();
    } finally {
      own.kill('SIGKILL');
      other.kill('SIGKILL');
    }
  });
});

describe('media rig: privacy check', () => {
  const terms = privacyTerms({
    username: 'deck',
    home: '/srv/rig/deck',
    hostname: 'steamdeck.lan',
    gitNames: ['Jane Roe', 'Jane Roe'],
    gitEmails: ['jane@example.org', ''],
  });
  const kinds = (text: string) => findPrivateText(text, terms).map((h) => h.kind);

  it('finds the username, home path, hostname and git identity', () => {
    expect(kinds('Folder: /srv/rig/deck/Projects')).toEqual(['username', 'home path']);
    expect(kinds('signed in as deck')).toEqual(['username']);
    expect(kinds('Synced from SteamDeck')).toEqual(['hostname']);
    expect(kinds('Author: jane roe <Jane@Example.org>')).toEqual(['git name', 'git email']);
  });

  it('accepts the brand, product names and the demo identity', () => {
    expect(kinds('AgenticDeck on a Steam Deck · Star Courier Team <team@star-courier.example> · /tmp/x/decks')).toEqual([]);
  });

  it('does not repeat the private value in its report', () => {
    expect(JSON.stringify(findPrivateText('mail jane@example.org now', terms))).not.toContain('jane@example.org');
  });

  it('ignores empty and generic values', () => {
    expect(privacyTerms({ username: 'root', home: '', hostname: 'localhost', gitNames: [''], gitEmails: [] })).toEqual([]);
  });
});

describe('media rig: turn scripts', () => {
  it('claims each turn once, matched prompts before catch-all turns', () => {
    const run = newRun();
    const scriptFile = path.join(run.state, 'script.json');
    const say = (text: string) => [{ say: text }];
    fs.writeFileSync(scriptFile, JSON.stringify({ agents: { claude: [{ steps: say('any') }, { match: 'radar', steps: say('radar') }] } }));
    const claim = (prompt: string) => claimTurn('claude', prompt, { scriptFile, claimDir: run.state })?.steps[0].say ?? null;
    expect([claim('Build the radar'), claim('Build the radar'), claim('Build the radar')]).toEqual(['radar', 'any', null]);
  });

  it('rejects scripts with unknown steps or no final reply', () => {
    expect(() => validateAgents({ claude: [{ steps: [{ sing: 'la' }] }] })).toThrow(/Unknown script step/);
    expect(() => validateAgents({ codex: [{ steps: [{ run: 'npm test' }] }] })).toThrow(/must end with a "say"/);
    expect(() => validateAgents({ gemini: [] })).toThrow(/Unknown stand-in/);
  });
});

describe('media rig: feature clips', () => {
  it('points at a selector as well as at coordinates', async () => {
    const moves: number[][] = [];
    const locator = { first: () => locator, scrollIntoViewIfNeeded: async () => {}, boundingBox: async () => ({ x: 10, y: 20, width: 20, height: 10 }) };
    const page = { locator: () => locator, mouse: { move: async (x: number, y: number) => void moves.push([x, y]) } };
    await createPointer(page as never, { width: 100, height: 100 }).move('#model-select', { ms: 1 });
    expect(moves.at(-1)).toEqual([20, 25]);
  });

  it('has a valid story for the local model and Claude Code', () => {
    expect(() => validateAgents({ local: [localTurn], claude: [claudeTurn] })).not.toThrow();
  });
});

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('media rig: video export', () => {
  it('shortens only the sped-up spans', () => {
    const frames = [0, 1000, 3000, 5000, 6000].map((at) => ({ at }));
    expect(retime(frames, [{ from: 1000, to: 5000, factor: 4 }]).map((f) => f.at)).toEqual([0, 1000, 1500, 2000, 3000]);
  });

  it.skipIf(process.platform !== 'linux' || !hasFfmpeg)('keeps the real length of unevenly timed frames', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-export-'));
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64', '-frames:v', '1', path.join(dir, 'a.jpg')]);
      // Bursts 5 ms apart between longer stills, as a screencast delivers them
      let at = 0;
      const frames = Array.from({ length: 300 }, (_, i) => ({ file: path.join(dir, 'a.jpg'), at: (at += i % 3 ? 5 : 90) }));
      const info = await exportMp4({
        frames,
        outFile: path.join(dir, 'out.mp4'),
        posterFile: path.join(dir, 'poster.jpg'),
        width: 64,
        height: 64,
        fps: 30,
        env: process.env,
      });
      expect(info.duration).toBeCloseTo((at - frames[0]!.at) / 1000, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
