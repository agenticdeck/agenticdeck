import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { answerAppDialog, confirmDialog, currentAppDialog, promptDialog, subscribeAppDialogs } from '../src/utils/app-dialog';

describe('in-app dialogs', () => {
  it('resolves a confirm with the answer and tells the host', async () => {
    let changes = 0;
    const stop = subscribeAppDialogs(() => changes++);
    const yes = confirmDialog('Delete?', { confirmLabel: 'Delete', danger: true });
    expect(currentAppDialog()).toMatchObject({ kind: 'confirm', message: 'Delete?', confirmLabel: 'Delete', danger: true });
    answerAppDialog(currentAppDialog()!.id, true);
    expect(await yes).toBe(true);
    const no = confirmDialog('Delete?');
    answerAppDialog(currentAppDialog()!.id, false);
    expect(await no).toBe(false);
    expect(currentAppDialog()).toBeNull();
    expect(changes).toBe(4);
    stop();
  });

  it('shows one dialog at a time and ignores a second answer', async () => {
    const first = confirmDialog('one');
    const second = promptDialog('two');
    const id = currentAppDialog()!.id;
    answerAppDialog(id, true);
    answerAppDialog(id, false);
    expect(await first).toBe(true);
    expect(currentAppDialog()).toMatchObject({ kind: 'prompt', message: 'two' });
    answerAppDialog(currentAppDialog()!.id, 'C:/godot.exe');
    expect(await second).toBe('C:/godot.exe');
  });

  it('returns null for a cancelled prompt', async () => {
    const answer = promptDialog('path?');
    answerAppDialog(currentAppDialog()!.id, null);
    expect(await answer).toBeNull();
  });

  it('never uses native dialogs, which can leave the message box dead on Windows', () => {
    const src = path.resolve(__dirname, '../src');
    const offenders = fs
      .readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && f !== path.join('utils', 'app-dialog.ts'))
      .filter((f) => /\b(window|globalThis)\.(confirm|alert|prompt)\s*\(|(?<![\w.])alert\(/.test(fs.readFileSync(path.join(src, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
