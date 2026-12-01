/* RunCindy (Nara) Service Worker: lightweight lifecycle + notification routing. */
'use strict';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function sanitizeTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '/';
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (resolved.origin !== self.location.origin) return '/';
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return '/';
  }
}

function isSameOriginClient(client) {
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function matchesTargetPath(client, targetUrl) {
  try {
    const clientUrl = new URL(client.url);
    const target = new URL(targetUrl, self.location.origin);
    return clientUrl.origin === target.origin && clientUrl.pathname === target.pathname;
  } catch {
    return false;
  }
}

async function focusAndNavigateClient(client, targetUrl, threadId, accountScope) {
  let activeClient = client;
  try {
    if (typeof client.focus === 'function') {
      activeClient = (await client.focus()) || client;
    }
  } catch {
    // Some browsers disallow focus() in certain contexts; still post navigation message.
  }
  try {
    activeClient.postMessage({
      type: 'nara:open-notification',
      url: targetUrl,
      threadId: typeof threadId === 'string' ? threadId : null,
      accountScope: typeof accountScope === 'string' ? accountScope : null,
    });
  } catch {
    // Ignore message delivery errors if client closed during focus.
  }
}

async function closeNotificationsForThread(threadId, requestId) {
  if (typeof threadId !== 'string' || !threadId) return;
  try {
    const list = await self.registration.getNotifications();
    for (const notification of list) {
      if (!notification.data || notification.data.threadId !== threadId) continue;
      if (typeof requestId === 'string' && requestId && notification.data.requestId !== requestId) {
        continue;
      }
      notification.close();
    }
  } catch {
    // Ignore getNotifications failures on unsupported platforms.
  }
}

async function closeAllNotifications() {
  try {
    const list = await self.registration.getNotifications();
    for (const notification of list) {
      notification.close();
    }
  } catch {
    // Ignore getNotifications failures on unsupported platforms.
  }
}

function isValidPushPayload(payload) {
  return (
    Boolean(payload) &&
    typeof payload === 'object' &&
    typeof payload.title === 'string' &&
    payload.title.trim().length > 0 &&
    typeof payload.body === 'string'
  );
}

self.addEventListener('push', (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  if (!isValidPushPayload(payload)) return;

  const targetUrl = sanitizeTargetUrl(payload.url || payload.threadURL || '/');
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : null;

  event.waitUntil(
    (async () => {
      if (threadId) {
        await closeNotificationsForThread(threadId);
      }
      const tag =
        typeof payload.tag === 'string' && payload.tag
          ? payload.tag
          : threadId
            ? `nara-thread:${threadId}`
            : undefined;
      const options = {
        body: payload.body,
        icon: typeof payload.icon === 'string' ? payload.icon : '/app-icon-192.png?v=1',
        badge: typeof payload.badge === 'string' ? payload.badge : '/app-icon-monochrome-512.png?v=1',
        tag,
        ...(tag ? { renotify: true } : {}),
        requireInteraction: Boolean(payload.requireInteraction),
        data: {
          threadId,
          url: targetUrl,
          kind: typeof payload.kind === 'string' ? payload.kind : 'push',
        },
      };
      await self.registration.showNotification(payload.title, options);
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification && event.notification.data && typeof event.notification.data === 'object'
    ? event.notification.data
    : {};
  const targetUrl = sanitizeTargetUrl(data.url || data.threadURL || '/');
  const threadId = typeof data.threadId === 'string' ? data.threadId : null;
  const accountScope = typeof data.accountScope === 'string' ? data.accountScope : null;

  event.notification.close();
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const existing =
        clients.find((client) => matchesTargetPath(client, targetUrl)) ||
        clients.find((client) => isSameOriginClient(client));
      if (existing) {
        await focusAndNavigateClient(existing, targetUrl, threadId, accountScope);
      } else if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'nara:close-thread-notifications' && typeof data.threadId === 'string') {
    const reqId = typeof data.requestId === 'string' ? data.requestId : null;
    const promise = closeNotificationsForThread(data.threadId, reqId);
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(promise);
    }
  } else if (data.type === 'nara:close-all-notifications') {
    const promise = closeAllNotifications();
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(promise);
    }
  }
});
