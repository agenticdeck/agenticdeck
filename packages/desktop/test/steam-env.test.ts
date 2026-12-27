import { describe, expect, it } from 'vitest';
import { cleanSteamEnv } from '../src/steam-env';

const overlay = '/s/steamrt64/gameoverlayrenderer.so:/s/steamrt32/gameoverlayrenderer.so';
const cleaned = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'linux') => {
  cleanSteamEnv(env, platform);
  return env;
};

describe('cleanSteamEnv', () => {
  it('removes the input method, the gamescope layer and the overlay, and keeps the rest', () => {
    const env = { GTK_IM_MODULE: 'Steam', QT_IM_MODULE: 'steam', ENABLE_GAMESCOPE_WSI: '1', LD_PRELOAD: overlay };
    expect(cleaned({ ...env, SteamDeck: '1', DISPLAY: ':1' })).toEqual({ SteamDeck: '1', DISPLAY: ':1' });
  });

  it("keeps the user's own input method and preloaded libraries", () => {
    expect(cleaned({ GTK_IM_MODULE: 'ibus', QT_IM_MODULE: 'fcitx', LD_PRELOAD: `/usr/lib/mine.so:${overlay}` })).toEqual({
      GTK_IM_MODULE: 'ibus',
      QT_IM_MODULE: 'fcitx',
      LD_PRELOAD: '/usr/lib/mine.so',
    });
    expect(cleaned({ LD_PRELOAD: '/usr/lib/a.so /usr/lib/b.so' })).toEqual({ LD_PRELOAD: '/usr/lib/a.so /usr/lib/b.so' });
  });

  it('does nothing on other systems', () => {
    expect(cleaned({ LD_PRELOAD: overlay }, 'win32')).toEqual({ LD_PRELOAD: overlay });
  });
});
