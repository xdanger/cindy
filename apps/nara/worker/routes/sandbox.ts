export const PRODUCTION_SANDBOX_HOST = 'sandbox.runcindy.com';
export const PRODUCTION_SANDBOX_VIEWS_HOST = 'sandbox-views.runcindy.com';
export const LOCAL_SANDBOX_HOST = 'sandbox.localhost';
export const LOCAL_SANDBOX_VIEWS_HOST = 'sandbox.localhost';
export const PRODUCTION_PARENT_ORIGIN = 'https://runcindy.com';
export const PRODUCTION_SANDBOX_ORIGIN = 'https://sandbox.runcindy.com';
export const PRODUCTION_SANDBOX_VIEWS_ORIGIN = 'https://sandbox-views.runcindy.com';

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

export function isProxySandboxHost(hostname: string): boolean {
  return hostname.toLowerCase() === PRODUCTION_SANDBOX_HOST;
}

export function isViewsSandboxHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === PRODUCTION_SANDBOX_VIEWS_HOST || normalized === LOCAL_SANDBOX_VIEWS_HOST;
}

export function isStrictSandboxHost(hostname: string): boolean {
  return isProxySandboxHost(hostname) || isViewsSandboxHost(hostname);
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

function buildLoopbackFrameAncestors(): string {
  return [
    'http://localhost:*',
    'http://127.0.0.1:*',
    'https://localhost:*',
    'https://127.0.0.1:*',
  ].join(' ');
}

export function buildSandboxHostCsp(devLoopback: boolean): string {
  const ancestors = devLoopback ? buildLoopbackFrameAncestors() : PRODUCTION_PARENT_ORIGIN;
  return [
    "object-src 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors}`,
  ].join('; ');
}

export function buildSandboxRegistrarCsp(devLoopback: boolean): string {
  const ancestors = devLoopback
    ? buildLoopbackFrameAncestors()
    : `${PRODUCTION_SANDBOX_ORIGIN} ${PRODUCTION_PARENT_ORIGIN}`;
  return [
    "default-src 'none'",
    "script-src 'self'",
    "connect-src 'none'",
    "img-src 'none'",
    "style-src 'none'",
    "frame-src 'none'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors}`,
  ].join('; ');
}

export function buildSandboxSwCsp(): string {
  return "default-src 'none'; connect-src 'none'";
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

export function buildSandboxRegistrarHtml(): string {
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    '</head>',
    '<body>',
    '<script src="/sandbox/sw-registrar.js"></script>',
    '</body>',
    '</html>',
  ].join('');
}

export function buildSandboxHostJs(devLoopback: boolean): string {
  const allowedParent = JSON.stringify(PRODUCTION_PARENT_ORIGIN);
  const prodViewsOrigin = JSON.stringify(PRODUCTION_SANDBOX_VIEWS_ORIGIN);
  const localViewsHost = JSON.stringify(LOCAL_SANDBOX_VIEWS_HOST);
  const devFlag = devLoopback ? 'true' : 'false';
  return `(() => {
  'use strict';
  const PRODUCTION_PARENT = ${allowedParent};
  const PRODUCTION_VIEWS_ORIGIN = ${prodViewsOrigin};
  const LOCAL_VIEWS_HOST = ${localViewsHost};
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

  function resolveViewsOrigin() {
    if (!DEV_LOOPBACK) return PRODUCTION_VIEWS_ORIGIN;
    const port = location.port ? ':' + location.port : '';
    const candidate = location.protocol + '//' + LOCAL_VIEWS_HOST + port;
    return candidate !== location.origin ? candidate : '';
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

  const { bridgeKey, parentOrigin } = parseFragment();
  if (!KEY_RE.test(bridgeKey) || !isAllowedParentOrigin(parentOrigin) || window.parent === window) {
    return;
  }

  const viewsOrigin = resolveViewsOrigin();
  const registrarKey = randomHex(24);
  let registrarFrame = null;
  let registrarReady = false;
  let registrarSettled = false;
  let registrarTimer = null;
  let nextReqId = 1;
  const pendingRegistrar = new Map();

  let innerFrame = null;
  let innerOrigin = 'null';
  let rendered = false;
  let rendering = false;
  let guestLoaded = false;
  let guestInitialized = false;
  let pendingThemeContext = null;
  let disposed = false;
  let activeViewToken = null;
  const queuedToGuest = [];

  function postParent(payload) {
    window.parent.postMessage({ bridgeKey, ...payload }, parentOrigin);
  }

  function clearPendingRegistrar() {
    for (const entry of pendingRegistrar.values()) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    pendingRegistrar.clear();
  }

  function removeRegistrarFrame() {
    clearPendingRegistrar();
    registrarReady = false;
    if (registrarFrame) {
      registrarFrame.remove();
      registrarFrame = null;
    }
  }

  function unregisterActiveView() {
    const token = activeViewToken;
    activeViewToken = null;
    if (!token || !registrarFrame || !registrarFrame.contentWindow || !viewsOrigin) return;
    try {
      registrarFrame.contentWindow.postMessage(
        { type: 'cindy:registrar-unregister-view', registrarKey, viewToken: token },
        viewsOrigin,
      );
    } catch {}
  }

  function teardownGuest() {
    disposed = true;
    if (registrarTimer !== null) {
      clearTimeout(registrarTimer);
      registrarTimer = null;
    }
    unregisterActiveView();
    removeRegistrarFrame();
    if (innerFrame) {
      innerFrame.remove();
      innerFrame = null;
    }
    rendered = false;
    rendering = false;
    guestLoaded = false;
    guestInitialized = false;
    pendingThemeContext = null;
    innerOrigin = 'null';
    queuedToGuest.length = 0;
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

  function createGuestFrame(allowSameOrigin) {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', allowSameOrigin ? 'allow-scripts allow-same-origin allow-forms' : 'allow-scripts allow-forms');
    frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.cssText = 'border:0;width:100%;height:100%;display:block;background:transparent';
    frame.addEventListener('load', () => {
      if (frame !== innerFrame || disposed) return;
      markGuestLoaded();
    });
    return frame;
  }

  function deliverToGuest(message) {
    if (!rendered || !innerFrame || !innerFrame.contentWindow) {
      queuedToGuest.push(message);
      return;
    }
    innerFrame.contentWindow.postMessage(message, innerOrigin === 'null' ? '*' : innerOrigin);
  }

  function requestRegistrarView(view) {
    return new Promise((resolve) => {
      if (!registrarReady || !registrarFrame || !registrarFrame.contentWindow || !viewsOrigin) {
        resolve(false);
        return;
      }
      const requestId = 'r' + String(nextReqId++);
      const timer = setTimeout(() => {
        if (pendingRegistrar.delete(requestId)) resolve(false);
      }, 2500);
      pendingRegistrar.set(requestId, { resolve, timer });
      try {
        registrarFrame.contentWindow.postMessage(
          { type: 'cindy:registrar-register-view', registrarKey, requestId, view },
          viewsOrigin,
        );
      } catch {
        clearTimeout(timer);
        pendingRegistrar.delete(requestId);
        resolve(false);
      }
    });
  }

  async function renderGuest(payload) {
    if (rendered || rendering || disposed) return;
    rendering = true;
    if (payload.mode === 'sw-package') {
      if (
        !registrarReady ||
        !viewsOrigin ||
        typeof payload.entryPath !== 'string' ||
        typeof payload.htmlTemplate !== 'string' ||
        typeof payload.csp !== 'string'
      ) {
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
      const ok = await requestRegistrarView(registrationPayload);
      if (!ok) {
        rendering = false;
        if (!disposed) {
          postParent({ type: 'cindy:sandbox-error', code: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' });
        }
        return;
      }
      if (rendered || disposed) {
        if (registrarFrame && registrarFrame.contentWindow) {
          try {
            registrarFrame.contentWindow.postMessage(
              { type: 'cindy:registrar-unregister-view', registrarKey, viewToken },
              viewsOrigin,
            );
          } catch {}
        }
        rendering = false;
        return;
      }
      activeViewToken = viewToken;
      innerOrigin = viewsOrigin;
      innerFrame = createGuestFrame(true);
      innerFrame.src = viewsOrigin + '/sandbox/views/' + viewToken + payload.entryPath;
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
    removeRegistrarFrame();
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

  function finishProxyBoot(swReady) {
    if (registrarSettled || disposed) return;
    registrarSettled = true;
    if (registrarTimer !== null) {
      clearTimeout(registrarTimer);
      registrarTimer = null;
    }
    registrarReady = Boolean(swReady);
    if (!registrarReady) {
      removeRegistrarFrame();
    }
    postParent({ type: 'cindy:sandbox-proxy-ready', swReady: registrarReady });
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
    if (registrarFrame && event.source === registrarFrame.contentWindow) {
      if (!viewsOrigin || event.origin !== viewsOrigin) return;
      if (!data || typeof data !== 'object' || data.registrarKey !== registrarKey) return;
      if (data.type === 'cindy:sw-registrar-ready') {
        finishProxyBoot(data.swReady === true);
        return;
      }
      if (data.type === 'cindy:registrar-ack' && typeof data.requestId === 'string') {
        const pending = pendingRegistrar.get(data.requestId);
        if (pending) {
          pendingRegistrar.delete(data.requestId);
          clearTimeout(pending.timer);
          pending.resolve(data.ok === true);
        }
      }
      return;
    }

    if (innerFrame && event.source === innerFrame.contentWindow) {
      if (!rendered || event.origin !== innerOrigin) return;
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
      void renderGuest(data);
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

  if (!viewsOrigin) {
    finishProxyBoot(false);
    return;
  }

  try {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'display:none;width:0;height:0;border:0;position:absolute';
    const fragment = new URLSearchParams({
      registrarKey,
      proxyOrigin: location.origin,
    }).toString();
    frame.src = viewsOrigin + '/sandbox/sw-registrar.html#' + fragment;
    registrarFrame = frame;
    registrarTimer = setTimeout(() => finishProxyBoot(false), 2500);
    document.body.appendChild(frame);
  } catch {
    finishProxyBoot(false);
  }
})();`;
}

export function buildSandboxRegistrarJs(devLoopback: boolean): string {
  const allowedProxy = JSON.stringify(PRODUCTION_SANDBOX_ORIGIN);
  const devFlag = devLoopback ? 'true' : 'false';
  return `(() => {
  'use strict';
  const PRODUCTION_PROXY = ${allowedProxy};
  const DEV_LOOPBACK = ${devFlag};
  const KEY_RE = /^[a-f0-9]{32,128}$/;

  function parseFragment() {
    const raw = (location.hash || '').replace(/^#/, '');
    try { history.replaceState(null, '', location.pathname); } catch {}
    const params = new URLSearchParams(raw);
    return {
      registrarKey: params.get('registrarKey') || '',
      proxyOrigin: params.get('proxyOrigin') || '',
    };
  }

  function isAllowedProxyOrigin(candidate) {
    if (!candidate) return false;
    if (!DEV_LOOPBACK) return candidate === PRODUCTION_PROXY;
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
    try {
      if (!('serviceWorker' in navigator) || !navigator.serviceWorker) return null;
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

  const { registrarKey, proxyOrigin } = parseFragment();
  if (!KEY_RE.test(registrarKey) || !isAllowedProxyOrigin(proxyOrigin) || window.parent === window) {
    return;
  }

  let swWorker = null;
  const activeViews = new Map();

  function postProxy(payload) {
    window.parent.postMessage({ registrarKey, ...payload }, proxyOrigin);
  }

  function unregisterAll() {
    if (activeViews.size === 0) return;
    const tokens = [...activeViews.keys()];
    activeViews.clear();
    if (!swWorker) return;
    for (let i = 0; i < tokens.length; i += 1) {
      try {
        swWorker.postMessage({ type: 'cindy:sw-unregister-view', viewToken: tokens[i] });
      } catch {}
    }
  }

  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data;
        const port = event.ports && event.ports[0];
        if (!port || !data || typeof data !== 'object' || data.type !== 'cindy:sw-restore-view') return;
        const view = typeof data.viewToken === 'string' ? activeViews.get(data.viewToken) : null;
        if (view) {
          port.postMessage({ ok: true, view });
        } else {
          port.postMessage({ ok: false });
        }
      });
    }
  } catch {}

  window.addEventListener('pagehide', unregisterAll);
  window.addEventListener('beforeunload', unregisterAll);

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== proxyOrigin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.registrarKey !== registrarKey) return;

    if (data.type === 'cindy:registrar-register-view' && typeof data.requestId === 'string') {
      const view = data.view;
      if (!swWorker || !view || typeof view !== 'object' || typeof view.viewToken !== 'string') {
        postProxy({ type: 'cindy:registrar-ack', requestId: data.requestId, ok: false });
        return;
      }
      void sendSwRequest(
        swWorker,
        { type: 'cindy:sw-register-view', ...view },
        2000,
      ).then((ack) => {
        const ok = Boolean(ack && ack.ok === true);
        if (ok) activeViews.set(view.viewToken, view);
        postProxy({ type: 'cindy:registrar-ack', requestId: data.requestId, ok });
      });
      return;
    }

    if (data.type === 'cindy:registrar-unregister-view' && typeof data.viewToken === 'string') {
      activeViews.delete(data.viewToken);
      if (swWorker) {
        try {
          swWorker.postMessage({ type: 'cindy:sw-unregister-view', viewToken: data.viewToken });
        } catch {}
      }
    }
  });

  void initServiceWorker().then((worker) => {
    swWorker = worker;
    postProxy({ type: 'cindy:sw-registrar-ready', swReady: Boolean(worker) });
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
        const registrarClients = allClients.filter((client) => isRegistrarClient(client));
        if (registrarClients.length === 0) return null;
        const recovered = await new Promise((resolve) => {
          let remaining = registrarClients.length;
          let resolved = false;
          for (let i = 0; i < registrarClients.length; i += 1) {
            void requestViewFromClient(registrarClients[i], token).then((view) => {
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

  function isRegistrarClient(source) {
    if (!source || typeof source.url !== 'string') return false;
    try {
      const parsed = new URL(source.url);
      return parsed.origin === self.location.origin && parsed.pathname === '/sandbox/sw-registrar.html';
    } catch {
      return false;
    }
  }

  function reply(event, payload) {
    const port = event.ports && event.ports[0];
    if (port) port.postMessage(payload);
  }

  self.addEventListener('message', (event) => {
    if (!isRegistrarClient(event.source)) return;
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
  if (
    url.protocol === 'https:' &&
    !isLoopbackHostname(url.hostname) &&
    url.hostname.toLowerCase() !== LOCAL_SANDBOX_VIEWS_HOST
  ) {
    headers['strict-transport-security'] = 'max-age=31536000';
  }
  return new Response('Not found', { status: 404, headers });
}

export function handleSandboxRequest(request: Request, url: URL): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return sandboxNotFound(url);
  }
  const viewsHost = isViewsSandboxHost(url.hostname);
  const devLoopback =
    isLoopbackHostname(url.hostname) || url.hostname.toLowerCase() === LOCAL_SANDBOX_VIEWS_HOST;
  const hsts: Record<string, string> =
    url.protocol === 'https:' && !devLoopback ? { 'strict-transport-security': 'max-age=31536000' } : {};
  const headOnly = request.method === 'HEAD';

  if (viewsHost) {
    if (url.pathname === '/sandbox/sw-registrar.html') {
      return new Response(headOnly ? null : buildSandboxRegistrarHtml(), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache, no-store, must-revalidate',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
          'content-security-policy': buildSandboxRegistrarCsp(devLoopback),
          ...hsts,
        },
      });
    }

    if (url.pathname === '/sandbox/sw-registrar.js') {
      return new Response(headOnly ? null : buildSandboxRegistrarJs(devLoopback), {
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
          'content-security-policy': buildSandboxSwCsp(),
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'permissions-policy': SANDBOX_PERMISSIONS_POLICY,
          ...hsts,
        },
      });
    }

    return sandboxNotFound(url);
  }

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

  return sandboxNotFound(url);
}
