import { api } from '../api';
import type { WebPushSubscribeResponse, WebPushSubscriptionInput } from '../types';

export interface WebPushEnv {
  isSecureContext?: boolean;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  hasNotification?: boolean;
  permission?: NotificationPermission | 'unsupported';
}

export interface WebPushSupport {
  supported: boolean;
  isSecureContext: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  permission: NotificationPermission | 'unsupported';
  reason?: string;
}

/**
 * Convert a base64url-encoded VAPID public key into a Uint8Array suitable for
 * `PushManager.subscribe({ applicationServerKey })`.
 */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array {
  const trimmed = base64Url.trim();
  if (!trimmed) {
    throw new Error('VAPID public key is empty.');
  }
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4);
  const base64 = normalized + padding;

  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

/** Encode a PushSubscription key ArrayBuffer as base64url. */
export function arrayBufferToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Inspect whether this browser context supports Web Push notifications.
 * Pass `env` in unit tests to evaluate without a real DOM.
 */
export function getWebPushSupport(env?: WebPushEnv): WebPushSupport {
  const hasWindow = typeof window !== 'undefined';
  const hasNavigator = typeof navigator !== 'undefined';

  const isSecureContext =
    env?.isSecureContext ?? (hasWindow ? Boolean(window.isSecureContext) : false);
  const hasServiceWorker =
    env?.hasServiceWorker ?? (hasNavigator ? 'serviceWorker' in navigator : false);
  const hasPushManager =
    env?.hasPushManager ?? (hasWindow ? 'PushManager' in window : false);
  const hasNotification =
    env?.hasNotification ?? (hasWindow ? 'Notification' in window : false);
  const permission: NotificationPermission | 'unsupported' =
    env?.permission ??
    (hasNotification && typeof Notification !== 'undefined'
      ? Notification.permission
      : 'unsupported');

  if (!isSecureContext) {
    return {
      supported: false,
      isSecureContext,
      hasServiceWorker,
      hasPushManager,
      hasNotification,
      permission,
      reason:
        'Web Push requires HTTPS (for example, putting this port behind Tailscale Serve or another HTTPS reverse proxy).',
    };
  }

  if (!hasServiceWorker || !hasPushManager || !hasNotification) {
    return {
      supported: false,
      isSecureContext,
      hasServiceWorker,
      hasPushManager,
      hasNotification,
      permission,
      reason: 'This browser does not support Web Push notifications.',
    };
  }

  if (permission === 'denied') {
    return {
      supported: true,
      isSecureContext,
      hasServiceWorker,
      hasPushManager,
      hasNotification,
      permission,
      reason:
        'Notification permission is blocked in this browser. Allow notifications in site settings to subscribe.',
    };
  }

  return {
    supported: true,
    isSecureContext,
    hasServiceWorker,
    hasPushManager,
    hasNotification,
    permission,
  };
}

/** Register `/sw.js` and return the active ServiceWorkerRegistration. */
export async function registerPushServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('Service workers are not supported in this browser.');
  }
  await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  return navigator.serviceWorker.ready;
}

/** Return the existing PushSubscription for this device, if any. */
export async function getCurrentWebPushSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration || !registration.pushManager) {
    return null;
  }
  return registration.pushManager.getSubscription();
}

/** Convert a browser PushSubscription into the daemon API payload. */
export function serializePushSubscription(
  subscription: PushSubscription,
  userAgent?: string
): WebPushSubscriptionInput {
  const p256dh = arrayBufferToBase64Url(subscription.getKey('p256dh'));
  const auth = arrayBufferToBase64Url(subscription.getKey('auth'));
  if (!subscription.endpoint || !p256dh || !auth) {
    throw new Error('Browser returned an incomplete push subscription.');
  }
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh, auth },
    userAgent: userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : undefined),
  };
}

/** Request permission, subscribe via `/sw.js`, and register the subscription with the daemon. */
export async function subscribeThisDevice(
  vapidPublicKey: string
): Promise<WebPushSubscribeResponse> {
  const support = getWebPushSupport();
  if (!support.supported) {
    throw new Error(support.reason ?? 'Web Push is not supported here.');
  }

  if (Notification.permission === 'default') {
    const result = await Notification.requestPermission();
    if (result !== 'granted') {
      throw new Error('Notification permission was not granted.');
    }
  } else if (Notification.permission === 'denied') {
    throw new Error(
      'Notification permission is blocked in this browser. Allow notifications in site settings to subscribe.'
    );
  }

  const registration = await registerPushServiceWorker();
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    const applicationServerKey = urlBase64ToUint8Array(vapidPublicKey);
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: applicationServerKey as BufferSource,
    });
  }

  const payload = serializePushSubscription(subscription);
  return api.subscribeWebPush(payload);
}

/** Unsubscribe this device from Web Push and remove it from the daemon. */
export async function unsubscribeThisDevice(): Promise<{
  removed: boolean;
  subscriptionCount: number;
} | null> {
  const subscription = await getCurrentWebPushSubscription();
  if (!subscription) return null;
  const endpoint = subscription.endpoint;
  await subscription.unsubscribe();
  const res = await api.unsubscribeWebPush({ endpoint });
  return { removed: res.removed, subscriptionCount: res.subscriptionCount };
}
