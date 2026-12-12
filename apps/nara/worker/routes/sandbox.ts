export const PRODUCTION_SANDBOX_HOST = 'sandbox.runcindy.com';
export const LOCAL_SANDBOX_HOST = 'sandbox.localhost';
export const PRODUCTION_PARENT_ORIGIN = 'https://runcindy.com';

const SANDBOX_PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-write=()';

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

export function isStrictSandboxHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === PRODUCTION_SANDBOX_HOST || normalized === LOCAL_SANDBOX_HOST;
}

export function isSandboxRequest(url: URL): boolean {
  if (isStrictSandboxHost(url.hostname)) return true;
  return isLoopbackHostname(url.hostname) && url.pathname.startsWith('/sandbox/');
}

export function isBlockedSandboxPathOnMainHost(url: URL): boolean {
  if (isStrictSandboxHost(url.hostname)) return false;
  if (isLoopbackHostname(url.hostname)) return false;
  return url.pathname.startsWith('/sandbox/');
}

function buildSandboxFrameAncestors(devLoopback: boolean): string {
  if (!devLoopback) return PRODUCTION_PARENT_ORIGIN;
  return [
    'http://localhost:*',
    'http://127.0.0.1:*',
    'https://localhost:*',
    'https://127.0.0.1:*',
  ].join(' ');
}

export function buildSandboxHostCsp(devLoopback: boolean): string {
  return [
    "object-src 'none'",
    "form-action 'none'",
    `frame-ancestors ${buildSandboxFrameAncestors(devLoopback)}`,
  ].join('; ');
}

export function buildSandboxHostHtml(): string {
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}</style>',
    '</head>',
    '<body>',
    '<script src="/sandbox/host.js"></script>',
    '</body>',
    '</html>',
  ].join('');
}

export function buildSandboxHostJs(devLoopback: boolean): string {
  const allowedParent = JSON.stringify(PRODUCTION_PARENT_ORIGIN);
  const devFlag = devLoopback ? 'true' : 'false';
  return `(() => {
  'use strict';
  const PRODUCTION_PARENT = ${allowedParent};
  const DEV_LOOPBACK = ${devFlag};
  const BRIDGE_KEY_RE = /^[a-f0-9]{32,128}$/;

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
    if (!DEV_LOOPBACK) return candidate === PRODUCTION_PARENT;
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

  function randomHex(byteCount) {
    const bytes = new Uint8Array(byteCount);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function sendSwRequest(worker, payload, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; resolve(null); }
      }, timeoutMs);
      try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(event.data || null);
          }
        };
        worker.postMessage(payload, [channel.port2]);
      } catch {
        if (!settled) { settled = true; clearTimeout(timer); resolve(null); }
      }
    });
  }

  async function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      const registration = await Promise.race([
        navigator.serviceWorker.register('/sandbox/sw.js', { scope: '/sandbox/views/' }),
        new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (!registration) return null;
      const active = registration.active || registration.waiting || registration.installing;
      if (!active) return null;
      if (active.state !== 'activated') {
        await Promise.race([
          new Promise((resolve) => {
            const onChange = () => {
              if (active.state === 'activated' || active.state === 'redundant') {
                active.removeEventListener('statechange', onChange);
                resolve();
              }
            };
            active.addEventListener('statechange', onChange);
          }),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
      const worker = registration.active;
      if (!worker || worker.state !== 'activated') return null;
      const pong = await sendSwRequest(worker, { type: 'cindy:sw-ping' }, 1000);
      return pong && pong.ok === true ? worker : null;
    } catch {
      return null;
    }
  }

  const { bridgeKey, parentOrigin } = parseFragment();
  if (!BRIDGE_KEY_RE.test(bridgeKey) || !isAllowedParentOrigin(parentOrigin) || window.parent === window) {
    return;
  }

  let swWorker = null;
  let innerFrame = null;
  let innerOrigin = 'null';
  let rendered = false;
  let rendering = false;
  let disposed = false;
  let activeViewToken = null;
  let activePackageRegistration = null;
  const queuedToGuest = [];

  function postParent(payload) {
    window.parent.postMessage({ bridgeKey, ...payload }, parentOrigin);
  }

  function unregisterActiveView() {
    const token = activeViewToken;
    activeViewToken = null;
    activePackageRegistration = null;
    if (!token) return;
    if (swWorker) {
      try {
        swWorker.postMessage({ type: 'cindy:sw-unregister-view', viewToken: token });
      } catch {}
    }
  }

  function teardownGuest() {
    disposed = true;
    unregisterActiveView();
    if (innerFrame) {
      innerFrame.remove();
      innerFrame = null;
    }
    rendered = false;
    rendering = false;
    innerOrigin = 'null';
    queuedToGuest.length = 0;
  }

  function createGuestFrame(allowSameOrigin) {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', allowSameOrigin ? 'allow-scripts allow-same-origin allow-forms' : 'allow-scripts allow-forms');
    frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.cssText = 'border:0;width:100%;height:100%;display:block;background:transparent';
    return frame;
  }

  function deliverToGuest(message) {
    if (!rendered || !innerFrame || !innerFrame.contentWindow) {
      queuedToGuest.push(message);
      return;
    }
    innerFrame.contentWindow.postMessage(message, innerOrigin === 'null' ? '*' : innerOrigin);
  }

  async function renderGuest(payload) {
    if (rendered || rendering || disposed) return;
    rendering = true;
    if (payload.mode === 'sw-package') {
      if (!swWorker || typeof payload.entryPath !== 'string' || typeof payload.htmlTemplate !== 'string' || typeof payload.csp !== 'string') {
        rendering = false;
        postParent({ type: 'cindy:sandbox-error', code: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' });
        return;
      }
      const viewToken = randomHex(16);
      const placeholder = typeof payload.viewTokenPlaceholder === 'string' ? payload.viewTokenPlaceholder : '';
      const html = placeholder
        ? payload.htmlTemplate.replaceAll(placeholder, viewToken)
        : payload.htmlTemplate;
      const registrationPayload = {
        viewToken,
        entryPath: payload.entryPath,
        html,
        csp: payload.csp,
        sdkFiles: payload.sdkFiles || {},
        assetFiles: payload.assetFiles || {},
      };
      const ack = await sendSwRequest(
        swWorker,
        {
          type: 'cindy:sw-register-view',
          ...registrationPayload,
        },
        2000,
      );
      if (!ack || ack.ok !== true) {
        rendering = false;
        if (!disposed) {
          postParent({ type: 'cindy:sandbox-error', code: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' });
        }
        return;
      }
      if (rendered || disposed) {
        try { swWorker.postMessage({ type: 'cindy:sw-unregister-view', viewToken }); } catch {}
        rendering = false;
        return;
      }
      activeViewToken = viewToken;
      activePackageRegistration = registrationPayload;
      innerOrigin = location.origin;
      innerFrame = createGuestFrame(true);
      innerFrame.src = '/sandbox/views/' + viewToken + payload.entryPath;
      rendered = true;
      rendering = false;
      document.body.appendChild(innerFrame);
      while (queuedToGuest.length > 0) {
        deliverToGuest(queuedToGuest.shift());
      }
      return;
    }

    if (typeof payload.html !== 'string') {
      rendering = false;
      postParent({ type: 'cindy:sandbox-error', code: 'MCP_APP_INVALID_DOCUMENT' });
      return;
    }
    innerOrigin = 'null';
    innerFrame = createGuestFrame(false);
    innerFrame.srcdoc = payload.html;
    rendered = true;
    rendering = false;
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

  window.addEventListener('pagehide', unregisterActiveView);
  window.addEventListener('beforeunload', unregisterActiveView);

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (innerFrame && event.source === innerFrame.contentWindow) {
      if (!rendered || event.origin !== innerOrigin) return;
      if (data && data.type === 'cindy:resource-presented') {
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
      postParent({ type: 'cindy:sandbox-rpc', message: data });
      return;
    }

    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    if (!data || typeof data !== 'object' || data.bridgeKey !== bridgeKey) return;

    if (data.type === 'cindy:sandbox-render') {
      void renderGuest(data);
      return;
    }
    if (data.type === 'cindy:sandbox-rpc' && data.message && typeof data.message === 'object') {
      deliverToGuest(data.message);
      return;
    }
    if (data.type === 'cindy:sandbox-color-scheme') {
      document.documentElement.style.colorScheme = data.scheme === 'dark' ? 'dark' : 'light';
      return;
    }
    if (data.type === 'cindy:sandbox-dispose') {
      teardownGuest();
    }
  });

  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data;
        const port = event.ports && event.ports[0];
        if (!port || !data || typeof data !== 'object' || data.type !== 'cindy:sw-restore-view') return;
        if (!disposed && activePackageRegistration && data.viewToken === activePackageRegistration.viewToken) {
          port.postMessage({ ok: true, view: activePackageRegistration });
        } else {
          port.postMessage({ ok: false });
        }
      });
    }
  } catch {}

  void initServiceWorker().then((worker) => {
    swWorker = worker;
    postParent({ type: 'cindy:sandbox-proxy-ready', swReady: Boolean(worker) });
  });
})();`;
}

export function buildSandboxSwJs(): string {
  return `(() => {
  'use strict';
  const VIEW_PATH_RE = /^\\/sandbox\\/views\\/([a-f0-9]{16,64})(\\/.*)$/;
  const TOKEN_RE = /^[a-f0-9]{16,64}$/;
  const MAX_VIEWS = 64;
  const views = new Map();
  const recoveringViews = new Map();

  function storeView(token, data) {
    if (
      !TOKEN_RE.test(token) ||
      !data ||
      typeof data !== 'object' ||
      typeof data.entryPath !== 'string' ||
      typeof data.html !== 'string' ||
      typeof data.csp !== 'string'
    ) {
      return null;
    }
    const entry = {
      entryPath: data.entryPath,
      html: data.html,
      csp: data.csp,
      sdkFiles: data.sdkFiles && typeof data.sdkFiles === 'object' ? data.sdkFiles : {},
      assetFiles: data.assetFiles && typeof data.assetFiles === 'object' ? data.assetFiles : {},
    };
    views.delete(token);
    views.set(token, entry);
    while (views.size > MAX_VIEWS) {
      const oldest = views.keys().next().value;
      if (!oldest) break;
      views.delete(oldest);
    }
    return entry;
  }

  function requestViewFromClient(client, token) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; resolve(null); }
      }, 1500);
      try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const data = event.data;
          resolve(data && data.ok === true && data.view ? data.view : null);
        };
        client.postMessage({ type: 'cindy:sw-restore-view', viewToken: token }, [channel.port2]);
      } catch {
        if (!settled) { settled = true; clearTimeout(timer); resolve(null); }
      }
    });
  }

  async function recoverView(token) {
    const existing = views.get(token);
    if (existing) return existing;
    const inflight = recoveringViews.get(token);
    if (inflight) return inflight;
    const job = (async () => {
      try {
        const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const hostClients = allClients.filter((client) => isHostClient(client));
        if (hostClients.length === 0) return null;
        const recovered = await new Promise((resolve) => {
          let remaining = hostClients.length;
          let resolved = false;
          for (let i = 0; i < hostClients.length; i += 1) {
            void requestViewFromClient(hostClients[i], token).then((view) => {
              if (resolved) return;
              if (view) {
                resolved = true;
                resolve(view);
                return;
              }
              remaining -= 1;
              if (remaining === 0) resolve(null);
            });
          }
        });
        return recovered ? storeView(token, recovered) : null;
      } catch {
        return null;
      } finally {
        recoveringViews.delete(token);
      }
    })();
    recoveringViews.set(token, job);
    return job;
  }

  self.addEventListener('install', () => {
    self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
  });

  function isHostClient(source) {
    if (!source || typeof source.url !== 'string') return false;
    try {
      const parsed = new URL(source.url);
      return parsed.origin === self.location.origin && parsed.pathname === '/sandbox/host.html';
    } catch {
      return false;
    }
  }

  function reply(event, payload) {
    const port = event.ports && event.ports[0];
    if (port) port.postMessage(payload);
  }

  self.addEventListener('message', (event) => {
    if (!isHostClient(event.source)) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'cindy:sw-ping') {
      reply(event, { ok: true });
      return;
    }
    if (data.type === 'cindy:sw-register-view') {
      const token = typeof data.viewToken === 'string' ? data.viewToken : '';
      const stored = storeView(token, data);
      reply(event, { ok: Boolean(stored) });
      return;
    }
    if (data.type === 'cindy:sw-unregister-view') {
      const token = typeof data.viewToken === 'string' ? data.viewToken : '';
      if (TOKEN_RE.test(token)) views.delete(token);
      reply(event, { ok: true });
    }
  });

  function notFound() {
    return new Response('Not found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  function decodeRelativeAssetPath(encodedPath) {
    try {
      const parts = encodedPath.split('/');
      const decoded = [];
      for (let i = 0; i < parts.length; i += 1) {
        const seg = decodeURIComponent(parts[i]);
        if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\\\')) return null;
        decoded.push(seg);
      }
      return decoded.join('/');
    } catch {
      return null;
    }
  }

  function serveViewResponse(view, subPath, headOnly) {
    if (!view) return notFound();
    if (subPath === view.entryPath) {
      return new Response(headOnly ? null : view.html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': view.csp,
          'permissions-policy': "camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-write=()",
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cache-control': 'no-store',
        },
      });
    }

    if (Object.prototype.hasOwnProperty.call(view.sdkFiles, subPath) && typeof view.sdkFiles[subPath] === 'string') {
      return new Response(headOnly ? null : view.sdkFiles[subPath], {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cache-control': 'no-store',
        },
      });
    }

    if (subPath.startsWith('/__cindy/assets/')) {
      const rel = decodeRelativeAssetPath(subPath.slice('/__cindy/assets/'.length));
      const asset = rel && Object.prototype.hasOwnProperty.call(view.assetFiles, rel) ? view.assetFiles[rel] : null;
      if (asset && asset.bytes && typeof asset.mimeType === 'string') {
        return new Response(headOnly ? null : asset.bytes, {
          status: 200,
          headers: {
            'content-type': asset.mimeType,
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'cache-control': 'no-store',
          },
        });
      }
    }

    return notFound();
  }

  self.addEventListener('fetch', (event) => {
    const request = event.request;
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return;
    }
    if (url.origin !== self.location.origin || !url.pathname.startsWith('/sandbox/views/')) return;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      event.respondWith(notFound());
      return;
    }
    const match = VIEW_PATH_RE.exec(url.pathname);
    if (!match) {
      event.respondWith(notFound());
      return;
    }
    const token = match[1];
    const subPath = match[2];
    const headOnly = request.method === 'HEAD';
    const cached = views.get(token);
    if (cached) {
      event.respondWith(serveViewResponse(cached, subPath, headOnly));
      return;
    }
    event.respondWith(recoverView(token).then((view) => serveViewResponse(view, subPath, headOnly)));
  });
})();`;
}

function sandboxNotFound(url: URL): Response {
  const headers: Record<string, string> = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  };
  if (url.protocol === 'https:' && !isLoopbackHostname(url.hostname) && url.hostname.toLowerCase() !== LOCAL_SANDBOX_HOST) {
    headers['strict-transport-security'] = 'max-age=31536000';
  }
  return new Response('Not found', { status: 404, headers });
}

export function handleSandboxRequest(request: Request, url: URL): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return sandboxNotFound(url);
  }
  const devLoopback =
    isLoopbackHostname(url.hostname) || url.hostname.toLowerCase() === LOCAL_SANDBOX_HOST;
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
        'content-security-policy': buildSandboxHostCsp(devLoopback),
        ...hsts,
      },
    });
  }

  if (url.pathname === '/sandbox/host.js') {
    return new Response(headOnly ? null : buildSandboxHostJs(devLoopback), {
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

  if (url.pathname === '/sandbox/sw.js') {
    return new Response(headOnly ? null : buildSandboxSwJs(), {
      status: 200,
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
        'service-worker-allowed': '/sandbox/views/',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
        ...hsts,
      },
    });
  }

  return sandboxNotFound(url);
}
