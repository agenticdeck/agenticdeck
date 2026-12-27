import { describe, expect, it } from 'vitest';
import { isPermissionAllowed, restrictPermissions } from '../src/media-permissions';

const APP = 'http://127.0.0.1:4111';

describe('window permissions', () => {
  it('allows the microphone only for the app origin', () => {
    expect(isPermissionAllowed('media', `${APP}/`, APP, ['audio'])).toBe(true);
    expect(isPermissionAllowed('media', 'http://127.0.0.1:9999/', APP, ['audio'])).toBe(false);
    expect(isPermissionAllowed('media', 'https://evil.example/', APP, ['audio'])).toBe(false);
    expect(isPermissionAllowed('media', undefined, APP, ['audio'])).toBe(false);
  });

  it('refuses camera and other permissions', () => {
    expect(isPermissionAllowed('media', APP, APP, ['audio', 'video'])).toBe(false);
    expect(isPermissionAllowed('geolocation', APP, APP)).toBe(false);
    expect(isPermissionAllowed('notifications', APP, APP)).toBe(false);
    expect(isPermissionAllowed('clipboard-sanitized-write', APP, APP)).toBe(true);
  });

  it('installs request and check handlers', () => {
    let request: ((wc: unknown, p: string, cb: (g: boolean) => void, d: { requestingUrl?: string; mediaTypes?: string[] }) => void) | null = null;
    let check: ((wc: unknown, p: string, o: string, d: { mediaType?: string }) => boolean) | null = null;
    restrictPermissions(
      {
        setPermissionRequestHandler: (h) => (request = h),
        setPermissionCheckHandler: (h) => (check = h),
      },
      `${APP}/`
    );
    const answers: boolean[] = [];
    request!(null, 'media', (g) => answers.push(g), { requestingUrl: `${APP}/#chat`, mediaTypes: ['audio'] });
    request!(null, 'media', (g) => answers.push(g), { requestingUrl: `${APP}/`, mediaTypes: ['video'] });
    expect(answers).toEqual([true, false]);
    expect(check!(null, 'media', APP, { mediaType: 'audio' })).toBe(true);
    expect(check!(null, 'media', APP, { mediaType: 'unknown' })).toBe(true);
    expect(check!(null, 'media', 'https://evil.example', { mediaType: 'audio' })).toBe(false);
  });
});
