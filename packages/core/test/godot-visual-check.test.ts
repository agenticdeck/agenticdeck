import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findGodotBinary } from '../src/mcp/godot-setup.js';
import {
  buildGodotCheckPrompt,
  captureGodotFrames,
  cleanGodotLog,
  pickFrameIndices,
  resolveGodotLaunchCommand,
  resolveGodotScene,
  type CaptureGodotOptions,
} from '../src/godot/visual-check.js';
import { decodePng, encodePng, shrinkImage } from '../src/godot/png.js';

/** Stands in for Godot: records its arguments and writes frames the way Movie Maker names them. */
const FAKE_GODOT = `
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const args = process.argv.slice(2);
const mode = process.env.FAKE_MODE || 'ok';
const movie = args[args.indexOf('--write-movie') + 1];
fs.writeFileSync(process.env.FAKE_ARGS, JSON.stringify(args));
if (mode === 'nodisplay') {
  console.log('ERROR: Unable to create DisplayServer, all display drivers failed.');
  process.exit(1);
}
if (mode === 'noframes') {
  console.log('ERROR: Failed loading scene: res://main.tscn.');
  process.exit(134);
}
console.log('Movie Maker mode enabled, recording movie in 1280x720 @ 30 FPS...');
console.log('\\x1b[1;31mSCRIPT ERROR:\\x1b[0m Invalid access of index 3');
const chunk = (type, body) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
};
const total = Number(args[args.indexOf('--quit-after') + 1]);
for (let i = 0; i < total; i++) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1280, 0);
  header.writeUInt32BE(720, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc((1280 * 3 + 1) * 720, i);
  for (let y = 0; y < 720; y++) raw[y * (1280 * 3 + 1)] = 0;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  fs.writeFileSync(path.join(path.dirname(movie), path.basename(movie, '.png') + String(i).padStart(8, '0') + '.png'), png);
}
fs.writeFileSync(movie.replace(/png$/, 'wav'), 'x');
console.log('30 frames at 30 FPS (movie length: 00:00:01:00), recorded in 00:00:04 (25% of real-time speed).');
if (mode === 'hang') setInterval(() => {}, 1000);
`;

let tmp: string;
let project: string;
let script: string;
let argsFile: string;
let frameRoot: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'godot-check-test-'));
  project = path.join(tmp, 'project');
  frameRoot = path.join(tmp, 'frames');
  argsFile = path.join(tmp, 'args.json');
  script = path.join(tmp, 'fake-godot.cjs');
  await fs.mkdir(path.join(project, 'levels'), { recursive: true });
  await fs.writeFile(path.join(project, 'project.godot'), '[application]\n');
  await fs.writeFile(path.join(project, 'levels', 'one.tscn'), '[gd_scene]\n');
  await fs.writeFile(script, FAKE_GODOT);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function capture(mode = 'ok', extra: Partial<CaptureGodotOptions> = {}) {
  return captureGodotFrames({
    projectDir: project,
    command: { file: process.execPath, args: [script] },
    env: { ...process.env, DISPLAY: ':0', FAKE_MODE: mode, FAKE_ARGS: argsFile },
    tmpRoot: frameRoot,
    ...extra,
  });
}

describe('Godot visual check', () => {
  it('records one second without --headless and returns six small frames and the log', async () => {
    const result = await capture('ok', { scene: 'levels/one.tscn' });

    const args = JSON.parse(await fs.readFile(argsFile, 'utf8')) as string[];
    expect(args.slice(0, 4)).toEqual(['--path', project, '--scene', 'res://levels/one.tscn']);
    expect(args[args.indexOf('--write-movie') + 1]).toMatch(/frame\.png$/);
    expect(args[args.indexOf('--fixed-fps') + 1]).toBe('30');
    expect(args[args.indexOf('--quit-after') + 1]).toBe('30');
    expect(args).not.toContain('--headless');

    expect(result.totalFrames).toBe(30);
    expect(result.frames).toHaveLength(6);
    expect(result.frames[0].name).toBe('frame-01-t0.00s.png');
    expect(result.frames[5].name).toBe('frame-06-t0.97s.png');
    const last = decodePng(Buffer.from(result.frames[5].data, 'base64'));
    expect([last.width, last.height, last.data[0]]).toEqual([640, 360, 29]);

    expect(result.log).toContain('SCRIPT ERROR: Invalid access of index 3');
    expect(result.log).not.toMatch(/real-time speed|@ 30 FPS|\u001b/);
    // The frame folder is removed afterwards
    expect(await fs.readdir(frameRoot)).toEqual([]);

    const prompt = buildGodotCheckPrompt(result, 'The ship is visible');
    expect(prompt).toContain('scene res://levels/one.tscn');
    expect(prompt).toContain('The ship is visible');
    expect(prompt).toContain('Do not change any code');
    expect(prompt).toContain('do not report FPS');
  });

  it('stops a game that does not quit and keeps its frames', async () => {
    const result = await capture('hang', { timeoutMs: 4000 });
    expect(result.frames).toHaveLength(6);
    expect(result.log).toContain('timeout');
    expect(await fs.readdir(frameRoot)).toEqual([]);
  }, 20_000);

  it('explains a missing Godot, display, frames, project or scene', async () => {
    await expect(capture('ok', { command: undefined, findBinary: async () => null })).rejects.toMatchObject({
      code: 'godot_missing',
    });
    await expect(capture('ok', { platform: 'linux', env: { PATH: process.env.PATH } })).rejects.toMatchObject({
      code: 'no_display',
    });
    await expect(capture('nodisplay')).rejects.toMatchObject({ code: 'no_display' });
    await expect(capture('noframes')).rejects.toMatchObject({
      code: 'no_frames',
      message: expect.stringMatching(/exit code 134[\s\S]*never imported[\s\S]*Failed loading scene/),
    });
    await expect(capture('ok', { scene: '../other.tscn' })).rejects.toMatchObject({ code: 'bad_scene' });
    await expect(capture('ok', { projectDir: tmp })).rejects.toMatchObject({ code: 'not_a_project' });
    expect(await fs.readdir(frameRoot)).toEqual([]);
  });

  it('cancels and cleans up', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    await expect(capture('hang', { signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
    expect(await fs.readdir(frameRoot)).toEqual([]);
  }, 20_000);

  it.skipIf(process.platform === 'win32')('runs the binary findGodotBinary returns', async () => {
    const binary = path.join(tmp, 'godot4');
    await fs.writeFile(binary, `#!${process.execPath}\n${FAKE_GODOT}`, { mode: 0o755 });
    const previous = process.env.GODOT_PATH;
    process.env.GODOT_PATH = binary;
    try {
      expect(await findGodotBinary()).toBe(binary);
      const result = await capture('ok', { command: undefined });
      expect(result.godotPath).toBe(binary);
      expect(result.frames).toHaveLength(6);
    } finally {
      if (previous === undefined) delete process.env.GODOT_PATH;
      else process.env.GODOT_PATH = previous;
    }
  });

  it('picks evenly spaced frames and leaves short recordings whole', () => {
    expect(pickFrameIndices(30)).toEqual([0, 6, 12, 17, 23, 29]);
    expect(pickFrameIndices(3)).toEqual([0, 1, 2]);
    expect(pickFrameIndices(0)).toEqual([]);
  });

  it('accepts scenes inside the project only', async () => {
    expect(await resolveGodotScene(project, '  ')).toBeUndefined();
    expect(await resolveGodotScene(project, 'res://levels/one.tscn')).toBe('res://levels/one.tscn');
    await expect(resolveGodotScene(project, 'res://missing.tscn')).rejects.toMatchObject({ code: 'bad_scene' });
  });

  it('shrinks PNG frames without distorting colours', () => {
    const data = Buffer.from([10, 20, 30, 30, 40, 50, 50, 60, 70, 70, 80, 90]);
    const round = decodePng(encodePng({ width: 4, height: 1, data }));
    expect(round.data.equals(data)).toBe(true);
    expect([...shrinkImage(round, 2).data]).toEqual([20, 30, 40, 60, 70, 80]);
  });

  it('keeps the start and end of a huge log', () => {
    const log = cleanGodotLog(`first\n${'x\n'.repeat(40_000)}last`);
    expect(log.startsWith('first')).toBe(true);
    expect(log.endsWith('last')).toBe(true);
    expect(log.length).toBeLessThan(21_000);
  });

  it('rewrites Linux Flatpak exported Godot launchers to flatpak run --die-with-parent', () => {
    const exported = '/home/deck/.local/share/flatpak/exports/bin/org.godotengine.Godot';
    expect(
      resolveGodotLaunchCommand(exported, ['--path', '/proj'], { platform: 'linux', hasFlatpak: true })
    ).toEqual({
      file: 'flatpak',
      args: ['run', '--die-with-parent', 'org.godotengine.Godot', '--path', '/proj'],
    });
    expect(
      resolveGodotLaunchCommand(exported, ['--path', '/proj'], { platform: 'linux', hasFlatpak: false })
    ).toEqual({
      file: exported,
      args: ['--path', '/proj'],
    });
    expect(
      resolveGodotLaunchCommand('/usr/bin/godot4', ['--path', '/proj'], { platform: 'linux', hasFlatpak: true })
    ).toEqual({
      file: '/usr/bin/godot4',
      args: ['--path', '/proj'],
    });
    expect(
      resolveGodotLaunchCommand(exported, ['--path', '/proj'], { platform: 'win32', hasFlatpak: true })
    ).toEqual({
      file: exported,
      args: ['--path', '/proj'],
    });
  });
});
