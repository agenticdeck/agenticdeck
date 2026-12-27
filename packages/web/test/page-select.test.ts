import { describe, expect, it } from 'vitest';
import { placeList, stepRow, type SelectRow } from '../src/utils/page-select';

const row = (index: number, disabled = false): SelectRow => ({ index, label: `${index}`, disabled });

describe('dropdowns drawn in the page', () => {
  it('steps over group titles and disabled options, and stays put at the ends', () => {
    const rows = [row(-1, true), row(0), row(1, true), row(-1, true), row(2)];
    expect(stepRow(rows, -1, 1)).toBe(1);
    expect(stepRow(rows, 1, 1)).toBe(4);
    expect(stepRow(rows, 4, 1)).toBe(4);
    expect(stepRow(rows, 4, -1)).toBe(1);
    expect(stepRow(rows, 1, -1)).toBe(1);
    expect(stepRow(rows, rows.length, -1)).toBe(4);
  });

  const view = { width: 1280, height: 800 };
  it('opens below, or above when there is more room there', () => {
    const list = { width: 200, height: 300 };
    expect(placeList({ top: 10, bottom: 40, left: 100, width: 170 }, list, view)).toEqual({ top: 44, left: 100, maxHeight: 748 });
    expect(placeList({ top: 700, bottom: 730, left: 100, width: 170 }, list, view)).toEqual({ top: 396, left: 100, maxHeight: 688 });
  });

  it('stays inside the window: long lists scroll, wide ones move left', () => {
    const at = placeList({ top: 10, bottom: 40, left: 1200, width: 70 }, { width: 400, height: 5000 }, view);
    expect(at).toEqual({ top: 44, left: 872, maxHeight: 748 });
  });
});
