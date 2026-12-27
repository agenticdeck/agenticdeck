import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunDirs, RIG_DIR } from '../lib/env.mjs';
import { installGodot } from '../lib/godot.mjs';
import { performStep } from '../stand-ins/script.mjs';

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

const display = { DISPLAY: ':0' };

describe.skipIf(process.platform !== 'linux')('media rig: godot scene', () => {
  it.each([{ kind: 'flatpak' }, { kind: 'binary', file: '/opt/godot/godot' }])(
    'keeps the config and data of a $kind Godot inside the run folder',
    (godot) => {
      const run = newRun();
      const script = fs.readFileSync(installGodot(run, godot, display), 'utf8');
      const folders = [...script.matchAll(/(?:HOME|XDG_(?:CONFIG|DATA|CACHE)_HOME)=[^/]*(\/[^'"\\ ;]+)/g)].map((m) => m[1]!);
      expect(folders.length).toBeGreaterThanOrEqual(4);
      for (const folder of folders) expect(folder.startsWith(`${run.root}/`), folder).toBe(true);
    }
  );

  it('refuses to start without a display', () => {
    expect(() => installGodot(newRun(), { kind: 'flatpak' }, {})).toThrow(/display/);
  });

  it('returns a PNG as an image block and other files as text', () => {
    const run = newRun();
    fs.writeFileSync(path.join(run.projects, 'a.png'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(run.projects, 'a.gd'), 'extends Node');
    expect(performStep({ read: 'a.gd' }, run.projects).output).toBe('extends Node');
    expect(performStep({ read: 'a.png' }, run.projects).output).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
    ]);
  });

  it('gives every resource of the scene its own id', () => {
    const scene = fs.readFileSync(path.join(RIG_DIR, 'godot', 'scenes', 'delivery_run.tscn'), 'utf8');
    const ids = [...scene.matchAll(/^\[(?:ext|sub)_resource .*id="([^"]+)"/gm)].map((m) => m[1]);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });
});
