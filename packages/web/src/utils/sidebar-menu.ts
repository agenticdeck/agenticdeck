/** Keyboard logic shared by the sidebar "more" menu and the Activity / Dashboard tabs. */

export const ACTIVITY_TABS = ['activity', 'dashboard', 'schedules', 'plans'] as const;
export type ActivityTab = (typeof ACTIVITY_TABS)[number];

/**
 * Index that a navigation key moves to in a list of `count` entries (wrapping at
 * both ends), or null when the key doesn't navigate. Menus are vertical (Up /
 * Down), tab lists horizontal (Left / Right); Home and End work in both.
 */
export function moveIndex(
  key: string,
  current: number,
  count: number,
  orientation: 'vertical' | 'horizontal'
): number | null {
  if (count <= 0) return null;
  const [prev, next] = orientation === 'vertical' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === next) return current < 0 ? 0 : (current + 1) % count;
  if (key === prev) return current < 0 ? count - 1 : (current - 1 + count) % count;
  return null;
}
