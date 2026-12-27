import { expect, it } from 'vitest';
import { isGamescope } from '../src/gamescope';

it('recognises Gaming Mode, but not Steam in Desktop Mode', () => {
  expect(isGamescope({ XDG_CURRENT_DESKTOP: 'gamescope' })).toBe(true);
  expect(isGamescope({ GAMESCOPE_WAYLAND_DISPLAY: 'gamescope-0' })).toBe(true);
  expect(isGamescope({ XDG_CURRENT_DESKTOP: 'KDE', SteamDeck: '1' })).toBe(false);
  expect(isGamescope({})).toBe(false);
});
