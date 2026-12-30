import { describe, expect, it } from 'vitest';
import {
  arrayBufferToBase64Url,
  getWebPushSupport,
  urlBase64ToUint8Array,
} from '../src/utils/web-push';

describe('urlBase64ToUint8Array', () => {
  it('decodes base64url strings without padding and with url-safe characters', () => {
    // Standard base64 "++//" -> url-safe "--__" -> bytes [0xfb, 0xef, 0xff]
    const bytes = urlBase64ToUint8Array('--__');
    expect(Array.from(bytes)).toEqual([0xfb, 0xef, 0xff]);
  });

  it('round-trips arbitrary bytes through arrayBufferToBase64Url', () => {
    const original = new Uint8Array([4, 10, 200, 255, 0, 17, 63, 62, 128]);
    const encoded = arrayBufferToBase64Url(original.buffer);
    expect(encoded).not.toMatch(/[+/=]/);
    const decoded = urlBase64ToUint8Array(encoded);
    expect(Array.from(decoded)).toEqual(Array.from(original));
  });

  it('throws on an empty VAPID public key', () => {
    expect(() => urlBase64ToUint8Array('   ')).toThrow(/empty/i);
  });
});

describe('getWebPushSupport', () => {
  it('reports HTTPS requirement when not in a secure context', () => {
    const res = getWebPushSupport({
      isSecureContext: false,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: 'default',
    });
    expect(res.supported).toBe(false);
    expect(res.reason).toMatch(/HTTPS/i);
    expect(res.reason).toMatch(/Tailscale/i);
  });

  it('reports unsupported when browser APIs are missing', () => {
    const res = getWebPushSupport({
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: false,
      hasNotification: true,
      permission: 'unsupported',
    });
    expect(res.supported).toBe(false);
    expect(res.reason).toMatch(/does not support/i);
  });

  it('reports supported with reason when notification permission is denied', () => {
    const res = getWebPushSupport({
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: 'denied',
    });
    expect(res.supported).toBe(true);
    expect(res.permission).toBe('denied');
    expect(res.reason).toMatch(/blocked/i);
  });

  it('reports supported with no reason when ready to subscribe', () => {
    const res = getWebPushSupport({
      isSecureContext: true,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
      permission: 'default',
    });
    expect(res.supported).toBe(true);
    expect(res.reason).toBeUndefined();
  });
});
