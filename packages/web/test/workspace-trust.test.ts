import { describe, expect, it } from 'vitest';
import { addExtraReadOnlyPath, removeExtraReadOnlyPath } from '../src/utils/workspace-trust';

describe('read-only tool folder helpers', () => {
  it('trims and adds a new folder, ignoring blanks and duplicates', () => {
    expect(addExtraReadOnlyPath([], '   ')).toBeNull();
    expect(addExtraReadOnlyPath([], ' /home/deck/.cache/lc-node ')).toEqual(['/home/deck/.cache/lc-node']);
    expect(addExtraReadOnlyPath(['/home/deck/.cache/lc-node'], '/home/deck/.cache/lc-node')).toBeNull();
  });

  it('removes only the matching folder', () => {
    expect(removeExtraReadOnlyPath(['/opt/a', '/opt/b'], '/opt/a')).toEqual(['/opt/b']);
    expect(removeExtraReadOnlyPath(['/opt/a'], '/opt/missing')).toEqual(['/opt/a']);
  });
});
