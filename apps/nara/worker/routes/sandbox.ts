import type { Deployment } from '../deployment';

export const LOCAL_SANDBOX_HOST = 'sandbox.localhost';

const SANDBOX_PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-write=()';

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

export function isStrictSandboxHost(hostname: string, deployment: Deployment | null): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === deployment?.sandboxHost || normalized === LOCAL_SANDBOX_HOST;
}

export function isSandboxRequest(url: URL, deployment: Deployment | null): boolean {
  if (isStrictSandboxHost(url.hostname, deployment)) return true;
  if (isLoopbackHostname(url.hostname) && url.pathname.startsWith('/sandbox/')) return true;
  return false;
}

export function isBlockedSandboxPathOnMainHost(url: URL, deployment: Deployment | null): boolean {
  if (isSandboxRequest(url, deployment)) return false;
  return url.pathname.startsWith('/sandbox/');
}

function buildSandboxFrameAncestors(parentOrigin: string | null): string {
  if (parentOrigin !== null) return parentOrigin;
  return [
    'http://localhost:*',
    'http://127.0.0.1:*',
    'https://localhost:*',
    'https://127.0.0.1:*',
  ].join(' ');
}

export function buildSandboxHostCsp(parentOrigin: string | null): string {
  return [
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    `frame-ancestors ${buildSandboxFrameAncestors(parentOrigin)}`,
  ].join('; ');
}

export function buildSandboxHostHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}</style>
</head>
<body>
<script src="/sandbox/host.js"></script>
</body>
</html>`;
}

export function buildSandboxHostJs(parentOrigin: string | null): string {
  const allowedOrigin = JSON.stringify(parentOrigin);
  const devFlag = parentOrigin === null ? 'true' : 'false';
  return `(() => {
  'use strict';
  const PRODUCTION_ORIGIN = ${allowedOrigin};
  const DEV_LOOPBACK = ${devFlag};
  const KEY_RE = /^[a-f0-9]{32,128}$/;

  function parseFragment() {
    const raw = (location.hash || '').replace(/^#/, '');
    try { history.replaceState(null, '', location.pathname); } catch {}
    const params = new URLSearchParams(raw);
    return {
      bridgeKey: params.get('bridgeKey') || '',
      parentOrigin: params.get('parentOrigin') || '',
    };
  }

  function isAllowedParentOrigin(candidate) {
    if (!candidate) return false;
    if (!DEV_LOOPBACK) return candidate === PRODUCTION_ORIGIN;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const host = parsed.hostname.toLowerCase();
      return (
        (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') &&
        parsed.origin === candidate &&
        parsed.origin !== location.origin
      );
    } catch {
      return false;
    }
  }

  const { bridgeKey, parentOrigin } = parseFragment();
  if (!KEY_RE.test(bridgeKey) || !isAllowedParentOrigin(parentOrigin) || window.parent === window) {
    return;
  }

  let innerFrame = null;
  let rendered = false;
  let guestLoaded = false;
  let guestInitialized = false;
  let pendingThemeContext = null;
  let disposed = false;
  const queuedToGuest = [];

  function postParent(payload) {
    window.parent.postMessage({ bridgeKey, ...payload }, parentOrigin);
  }

  function deliverToGuest(message) {
    if (!rendered || !innerFrame || !innerFrame.contentWindow) {
      queuedToGuest.push(message);
      return;
    }
    innerFrame.contentWindow.postMessage(message, '*');
  }

  function flushPendingThemeContext() {
    if (!rendered || !guestLoaded || guestInitialized || !pendingThemeContext) return;
    const context = pendingThemeContext;
    pendingThemeContext = null;
    deliverToGuest({
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
      params: context,
    });
  }

  function markGuestLoaded() {
    if (guestLoaded) return;
    guestLoaded = true;
    flushPendingThemeContext();
    postParent({ type: 'cindy:sandbox-guest-loaded' });
  }

  function teardownGuest() {
    disposed = true;
    if (innerFrame) {
      innerFrame.remove();
      innerFrame = null;
    }
    rendered = false;
    guestLoaded = false;
    guestInitialized = false;
    pendingThemeContext = null;
    queuedToGuest.length = 0;
  }

  function createGuestFrame() {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-forms');
    frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.cssText = 'border:0;width:100%;height:100%;display:block;background:transparent';
    frame.addEventListener('load', () => {
      if (frame !== innerFrame || disposed) return;
      markGuestLoaded();
    });
    return frame;
  }

  function renderGuest(payload) {
    if (rendered || disposed) return;
    if (typeof payload.html !== 'string') {
      postParent({ type: 'cindy:sandbox-error', code: 'MCP_APP_INVALID_DOCUMENT' });
      return;
    }
    innerFrame = createGuestFrame();
    innerFrame.srcdoc = payload.html;
    rendered = true;
    document.body.appendChild(innerFrame);
    while (queuedToGuest.length > 0) {
      deliverToGuest(queuedToGuest.shift());
    }
  }

  window.addEventListener('keydown', (event) => {
    if (
      event.key === 'Escape' &&
      !event.isComposing &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      postParent({
        type: 'cindy:sandbox-rpc',
        message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-escape', params: {} },
      });
    }
  });

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (innerFrame && event.source === innerFrame.contentWindow) {
      if (!rendered || event.origin !== 'null') return;
      if (data && data.type === 'cindy:resource-presented') {
        markGuestLoaded();
        postParent({
          type: 'cindy:sandbox-rpc',
          message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded' },
        });
        return;
      }
      if (data && data.type === 'cindy:sandbox-escape') {
        postParent({
          type: 'cindy:sandbox-rpc',
          message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-escape', params: {} },
        });
        return;
      }
      if (
        !data ||
        typeof data !== 'object' ||
        data.jsonrpc !== '2.0' ||
        (typeof data.method === 'string' && data.method.startsWith('ui/notifications/sandbox-'))
      ) {
        return;
      }
      if (data.method === 'ui/notifications/initialized') {
        guestInitialized = true;
        pendingThemeContext = null;
      }
      postParent({ type: 'cindy:sandbox-rpc', message: data });
      return;
    }

    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    if (!data || typeof data !== 'object' || data.bridgeKey !== bridgeKey) return;

    if (data.type === 'cindy:sandbox-render') {
      renderGuest(data);
      return;
    }
    if (data.type === 'cindy:sandbox-rpc' && data.message && typeof data.message === 'object') {
      deliverToGuest(data.message);
      return;
    }
    if (data.type === 'cindy:sandbox-color-scheme') {
      document.documentElement.style.colorScheme = data.scheme === 'dark' ? 'dark' : 'light';
      if (!guestInitialized && data.themeContext && typeof data.themeContext === 'object') {
        if (rendered && guestLoaded) {
          deliverToGuest({
            jsonrpc: '2.0',
            method: 'ui/notifications/host-context-changed',
            params: data.themeContext,
          });
        } else {
          pendingThemeContext = data.themeContext;
        }
      }
      return;
    }
    if (data.type === 'cindy:sandbox-dispose') {
      teardownGuest();
    }
  });

  postParent({ type: 'cindy:sandbox-proxy-ready' });
})();`;
}

function sandboxNotFound(url: URL): Response {
  const headers: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  };
  if (
    url.protocol === 'https:' &&
    !isLoopbackHostname(url.hostname) &&
    url.hostname.toLowerCase() !== LOCAL_SANDBOX_HOST
  ) {
    headers['strict-transport-security'] = 'max-age=31536000';
  }
  return new Response('Not found', { status: 404, headers });
}

export function handleSandboxRequest(
  request: Request,
  url: URL,
  deployment: Deployment | null,
): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return sandboxNotFound(url);
  }
  const devLoopback =
    isLoopbackHostname(url.hostname) || url.hostname.toLowerCase() === LOCAL_SANDBOX_HOST;
  if (!devLoopback && !deployment) return sandboxNotFound(url);
  const parentOrigin = devLoopback ? null : (deployment?.publicOrigin ?? null);
  const hsts: Record<string, string> =
    url.protocol === 'https:' && !devLoopback ? { 'strict-transport-security': 'max-age=31536000' } : {};
  const headOnly = request.method === 'HEAD';

  if (url.pathname === '/sandbox/host.html') {
    return new Response(headOnly ? null : buildSandboxHostHtml(), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
        'content-security-policy': buildSandboxHostCsp(parentOrigin),
        ...hsts,
      },
    });
  }

  if (url.pathname === '/sandbox/host.js') {
    return new Response(headOnly ? null : buildSandboxHostJs(parentOrigin), {
      status: 200,
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
        ...hsts,
      },
    });
  }

  return sandboxNotFound(url);
}
