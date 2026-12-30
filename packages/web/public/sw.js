// Minimal service worker for AgenticDeck Phone Remote Web Push alerts (Phase 14b).
// Handles `push` display and `notificationclick` focus/open with same-origin safety.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function resolveTargetUrl(data) {
  const origin = self.location.origin;
  const fallback = `${origin}/`;
  const raw =
    data && typeof data.url === 'string' && data.url.trim().length > 0
      ? data.url.trim()
      : data && typeof data.sessionId === 'string' && data.sessionId.trim().length > 0
        ? `/?session=${encodeURIComponent(data.sessionId.trim())}`
        : '/';

  try {
    const resolved = new URL(raw, origin);
    if (resolved.origin !== origin) return fallback;
    return resolved.toString();
  } catch {
    return fallback;
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = parsed;
      }
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim().length > 0
      ? payload.title.trim()
      : 'AgenticDeck';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag = typeof payload.tag === 'string' && payload.tag.trim().length > 0 ? payload.tag : undefined;
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined;
  const chainId = typeof payload.chainId === 'string' ? payload.chainId : undefined;
  const targetUrl = resolveTargetUrl(payload);

  const options = {
    body,
    tag,
    icon: '/icon.svg',
    badge: '/icon.svg',
    renotify: Boolean(tag),
    data: {
      url: targetUrl,
      sessionId,
      chainId,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = resolveTargetUrl(event.notification.data);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const origin = self.location.origin;
      for (const client of clients) {
        if (!client.url || !client.url.startsWith(origin)) continue;
        if ('navigate' in client && client.url !== targetUrl) {
          return client.navigate(targetUrl).then((navigated) => {
            const target = navigated || client;
            if ('focus' in target) return target.focus();
            return undefined;
          });
        }
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
