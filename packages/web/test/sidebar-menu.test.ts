import { describe, expect, it } from 'vitest';
import { ACTIVITY_TABS, moveIndex } from '../src/utils/sidebar-menu';

describe('moveIndex', () => {
  it('moves and wraps in a vertical menu', () => {
    expect(moveIndex('ArrowDown', 0, 3, 'vertical')).toBe(1);
    expect(moveIndex('ArrowDown', 2, 3, 'vertical')).toBe(0);
    expect(moveIndex('ArrowUp', 0, 3, 'vertical')).toBe(2);
  });

  it('enters the list from outside it', () => {
    expect(moveIndex('ArrowDown', -1, 3, 'vertical')).toBe(0);
    expect(moveIndex('ArrowUp', -1, 3, 'vertical')).toBe(2);
  });

  it('switches tabs with Left / Right, Home and End', () => {
    const count = ACTIVITY_TABS.length;
    expect(moveIndex('ArrowRight', 0, count, 'horizontal')).toBe(1);
    expect(moveIndex('ArrowLeft', 0, count, 'horizontal')).toBe(count - 1);
    expect(moveIndex('Home', 1, count, 'horizontal')).toBe(0);
    expect(moveIndex('End', 0, count, 'horizontal')).toBe(count - 1);
  });

  it('ignores other keys and empty lists', () => {
    expect(moveIndex('ArrowDown', 0, 2, 'horizontal')).toBeNull();
    expect(moveIndex('Enter', 0, 2, 'vertical')).toBeNull();
    expect(moveIndex('ArrowDown', 0, 0, 'vertical')).toBeNull();
  });
});
