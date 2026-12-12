import { describe, expect, it, vi } from 'vitest';
import { buildDocumentCsp } from './http.ts';
import { handleProxyRequest } from './index.ts';
import {
  buildSandboxHostCsp,
  buildSandboxHostJs,
  buildSandboxRegistrarCsp,
  buildSandboxRegistrarJs,
  buildSandboxSwCsp,
  buildSandboxSwJs,
} from './routes/sandbox.ts';

describe('Nara dedicated sandbox origin isolation', () => {
  it('isolates proxy host (sandbox.runcindy.com) and packaged views host (sandbox-views.runcindy.com) with strict headers', async () => {
    const assets = { fetch: vi.fn() };
    const upstream = vi.fn();

    const htmlRes = await handleProxyRequest(
      new Request('https://sandbox.runcindy.com/sandbox/host.html', {
        headers: { cookie: 'should-be-ignored=1' },
      }),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(htmlRes.headers.get('content-security-policy')).toBe(buildSandboxHostCsp(false));
    expect(htmlRes.headers.get('content-security-policy')).toContain(
      'frame-ancestors https://runcindy.com',
    );
    expect(htmlRes.headers.get('content-security-policy')).not.toContain('script-src');
    expect(htmlRes.headers.get('content-security-policy')).not.toContain('default-src');
    expect(buildSandboxHostCsp(true)).not.toContain('[::1]');
    expect(buildDocumentCsp(true)).not.toContain('[::1]');
    expect(htmlRes.headers.get('x-frame-options')).toBeNull();
    expect(htmlRes.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(htmlRes.headers.get('set-cookie')).toBeNull();
    expect(htmlRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await htmlRes.text()).toContain('/sandbox/host.js');

    const headRes = await handleProxyRequest(
      new Request('https://sandbox.runcindy.com/sandbox/host.html', { method: 'HEAD' }),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');

    const jsRes = await handleProxyRequest(
      new Request('https://sandbox.runcindy.com/sandbox/host.js'),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    const hostJsBody = await jsRes.text();
    expect(hostJsBody).toContain('https://runcindy.com');
    expect(hostJsBody).toContain('https://sandbox-views.runcindy.com');

    for (const wrongOnProxy of ['/sandbox/sw.js', '/sandbox/sw-registrar.html', '/sandbox/sw-registrar.js']) {
      const res = await handleProxyRequest(
        new Request(`https://sandbox.runcindy.com${wrongOnProxy}`),
        { ASSETS: assets },
        upstream as typeof fetch,
      );
      expect(res.status, wrongOnProxy).toBe(404);
    }

    const regHtmlRes = await handleProxyRequest(
      new Request('https://sandbox-views.runcindy.com/sandbox/sw-registrar.html'),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(regHtmlRes.status).toBe(200);
    expect(regHtmlRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(regHtmlRes.headers.get('content-security-policy')).toBe(buildSandboxRegistrarCsp(false));
    expect(regHtmlRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(regHtmlRes.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(regHtmlRes.headers.get('content-security-policy')).toContain("connect-src 'none'");
    expect(regHtmlRes.headers.get('content-security-policy')).toContain(
      'frame-ancestors https://sandbox.runcindy.com https://runcindy.com',
    );
    expect(regHtmlRes.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(await regHtmlRes.text()).toContain('/sandbox/sw-registrar.js');

    const regJsRes = await handleProxyRequest(
      new Request('https://sandbox-views.runcindy.com/sandbox/sw-registrar.js'),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(regJsRes.status).toBe(200);
    expect(regJsRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(await regJsRes.text()).toContain('https://sandbox.runcindy.com');

    const swRes = await handleProxyRequest(
      new Request('https://sandbox-views.runcindy.com/sandbox/sw.js'),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(swRes.headers.get('service-worker-allowed')).toBe('/sandbox/views/');
    expect(swRes.headers.get('content-security-policy')).toBe(buildSandboxSwCsp());
    expect(swRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');

    for (const wrongOnViews of ['/sandbox/host.html', '/sandbox/host.js']) {
      const res = await handleProxyRequest(
        new Request(`https://sandbox-views.runcindy.com${wrongOnViews}`),
        { ASSETS: assets },
        upstream as typeof fetch,
      );
      expect(res.status, wrongOnViews).toBe(404);
    }

    expect(assets.fetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('blocks non-sandbox routes and non-GET methods on both sandbox origins without touching ASSETS or proxy', async () => {
    const assets = { fetch: vi.fn() };
    const upstream = vi.fn();

    for (const origin of ['https://sandbox.runcindy.com', 'https://sandbox-views.runcindy.com']) {
      for (const badPath of [
        '/',
        '/index.html',
        '/sw.js',
        '/version.json',
        '/proxy/health',
        '/proxy/ws-ticket',
        '/assets/index.js',
        '/sandbox/unknown',
        '/sandbox/views/abc/index.html',
      ]) {
        const res = await handleProxyRequest(
          new Request(`${origin}${badPath}`),
          { ASSETS: assets },
          upstream as typeof fetch,
        );
        expect(res.status, `${origin}${badPath}`).toBe(404);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('set-cookie')).toBeNull();
      }
    }

    const postRes = await handleProxyRequest(
      new Request('https://sandbox.runcindy.com/sandbox/host.html', { method: 'POST' }),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(postRes.status).toBe(404);
    expect(assets.fetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('never serves /sandbox/* on runcindy.com and allows sandbox.runcindy.com in frame-src', async () => {
    const assets = {
      fetch: vi.fn(async () => new Response('<!doctype html><html>spa</html>', { status: 200 })),
    };

    for (const path of [
      '/sandbox/host.html',
      '/sandbox/host.js',
      '/sandbox/sw-registrar.html',
      '/sandbox/sw-registrar.js',
      '/sandbox/sw.js',
      '/sandbox/views/x/a.html',
    ]) {
      const res = await handleProxyRequest(
        new Request(`https://runcindy.com${path}`),
        { ASSETS: assets },
      );
      expect(res.status, path).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(assets.fetch).not.toHaveBeenCalled();

    expect(buildDocumentCsp(false)).toContain('https://sandbox.runcindy.com');
    expect(buildDocumentCsp(true)).toContain('http://127.0.0.1:*');
    expect(buildDocumentCsp(true)).toContain('http://localhost:*');
  });

  it('supports local loopback proxy + sandbox.localhost views dev routes without HSTS', async () => {
    const localProxy = await handleProxyRequest(
      new Request('http://127.0.0.1:5179/sandbox/host.html'),
      {},
    );
    expect(localProxy.status).toBe(200);
    expect(localProxy.headers.get('strict-transport-security')).toBeNull();
    expect(localProxy.headers.get('content-security-policy')).toContain('http://localhost:*');

    const localRegistrar = await handleProxyRequest(
      new Request('http://sandbox.localhost:5179/sandbox/sw-registrar.html'),
      {},
    );
    expect(localRegistrar.status).toBe(200);
    expect(localRegistrar.headers.get('strict-transport-security')).toBeNull();
    expect(localRegistrar.headers.get('content-security-policy')).toContain('http://127.0.0.1:*');

    const localSw = await handleProxyRequest(
      new Request('http://sandbox.localhost:5179/sandbox/sw.js'),
      {},
    );
    expect(localSw.status).toBe(200);
    expect(localSw.headers.get('service-worker-allowed')).toBe('/sandbox/views/');

    const localBlocked = await handleProxyRequest(
      new Request('http://sandbox.localhost:5179/proxy/health'),
      {},
    );
    expect(localBlocked.status).toBe(404);
  });

  it('recovers package views strictly from sw-registrar.html clients and survives SecurityError in sw-registrar.js', async () => {
    const hostJs = buildSandboxHostJs(false);
    const registrarJs = buildSandboxRegistrarJs(false);
    expect(hostJs).not.toContain('localStorage.clear');
    expect(hostJs).not.toContain('sessionStorage.clear');
    expect(registrarJs).not.toContain('localStorage.clear');
    expect(registrarJs).toContain('cindy:sw-restore-view');

    const listeners = new Map<string, (event: unknown) => void>();
    const token = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const registrarClient = {
      url: 'https://sandbox-views.runcindy.com/sandbox/sw-registrar.html',
      postMessage(data: { type?: string; viewToken?: string }, transfer: MessagePort[]) {
        if (data?.type === 'cindy:sw-restore-view' && data.viewToken === token) {
          transfer[0]?.postMessage({
            ok: true,
            view: {
              viewToken: token,
              entryPath: '/__cindy/assets/index.html',
              html: '<!doctype html><h1>Recovered</h1>',
              csp: "default-src 'none'; script-src 'self'",
              sdkFiles: {},
              assetFiles: {
                'app.js': {
                  bytes: new TextEncoder().encode('export const ok = true;'),
                  mimeType: 'text/javascript; charset=utf-8',
                },
              },
            },
          });
        }
      },
    };
    const untrustedViewClient = {
      url: 'https://sandbox-views.runcindy.com/sandbox/views/other/index.html',
      postMessage: vi.fn(),
    };
    const wrongHostClient = {
      url: 'https://sandbox-views.runcindy.com/sandbox/host.html',
      postMessage: vi.fn(),
    };
    const fakeSelf = {
      location: { origin: 'https://sandbox-views.runcindy.com' },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(),
        matchAll: vi.fn(async () => [untrustedViewClient, wrongHostClient, registrarClient]),
      },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
    };
    new Function('self', buildSandboxSwJs())(fakeSelf);

    const fetchListener = listeners.get('fetch');
    expect(fetchListener).toBeDefined();

    let responsePromise: Promise<Response> | Response | undefined;
    fetchListener!({
      request: new Request(
        `https://sandbox-views.runcindy.com/sandbox/views/${token}/__cindy/assets/app.js`,
      ),
      respondWith(res: Promise<Response> | Response) {
        responsePromise = res;
      },
    });
    const res = await responsePromise!;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('export const ok = true;');
    expect(untrustedViewClient.postMessage).not.toHaveBeenCalled();
    expect(wrongHostClient.postMessage).not.toHaveBeenCalled();

    const posted: Array<{ payload: unknown; origin: string }> = [];
    const registrarKey = 'a'.repeat(48);
    const mockParent = {
      postMessage(payload: unknown, origin: string) {
        posted.push({ payload, origin });
      },
    };
    const mockNavigator = {};
    Object.defineProperty(mockNavigator, 'serviceWorker', {
      get() {
        throw new Error('SecurityError');
      },
    });
    const mockWindow = {
      parent: mockParent,
      addEventListener: vi.fn(),
    };
    const mockLocation = {
      origin: 'https://sandbox-views.runcindy.com',
      pathname: '/sandbox/sw-registrar.html',
      hash: `#registrarKey=${registrarKey}&proxyOrigin=https%3A%2F%2Fsandbox.runcindy.com`,
    };
    new Function('window', 'location', 'history', 'navigator', registrarJs)(
      mockWindow,
      mockLocation,
      { replaceState: vi.fn() },
      mockNavigator,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).toContainEqual({
      payload: { registrarKey, type: 'cindy:sw-registrar-ready', swReady: false },
      origin: 'https://sandbox.runcindy.com',
    });
  });

  it('forwards live theme updates from host.js to SDK-less guests and skips duplicates after ui/notifications/initialized', async () => {
    const hostJs = buildSandboxHostJs(false);
    const bridgeKey = 'b'.repeat(48);
    const parentOrigin = 'https://runcindy.com';
    const windowListeners = new Map<string, Array<(event: unknown) => void>>();
    const parentPosted: Array<{ payload: unknown; origin: string }> = [];
    const createdFrames: Array<{
      attrs: Record<string, string>;
      style: { cssText: string };
      src: string;
      srcdoc: string;
      contentWindow: { postMessage: ReturnType<typeof vi.fn> };
      listeners: Map<string, Array<() => void>>;
      setAttribute: (k: string, v: string) => void;
      addEventListener: (type: string, fn: () => void) => void;
      remove: ReturnType<typeof vi.fn>;
    }> = [];

    const mockParent = {
      postMessage(payload: unknown, origin: string) {
        parentPosted.push({ payload, origin });
      },
    };
    const mockDocument = {
      documentElement: { style: { colorScheme: '' } },
      body: {
        appendChild: vi.fn(),
      },
      createElement: vi.fn(() => {
        const frame = {
          attrs: {} as Record<string, string>,
          style: { cssText: '' },
          src: '',
          srcdoc: '',
          contentWindow: { postMessage: vi.fn() },
          listeners: new Map<string, Array<() => void>>(),
          setAttribute(k: string, v: string) {
            this.attrs[k] = v;
          },
          addEventListener(type: string, fn: () => void) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
          },
          remove: vi.fn(),
        };
        createdFrames.push(frame);
        return frame;
      }),
    };
    const mockWindow = {
      parent: mockParent,
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
    };
    const mockLocation = {
      origin: 'https://sandbox.runcindy.com',
      protocol: 'https:',
      port: '',
      pathname: '/sandbox/host.html',
      hash: `#bridgeKey=${bridgeKey}&parentOrigin=${encodeURIComponent(parentOrigin)}`,
    };

    new Function('window', 'document', 'location', 'history', 'crypto', hostJs)(
      mockWindow,
      mockDocument,
      mockLocation,
      { replaceState: vi.fn() },
      crypto,
    );

    const dispatchMessage = (event: Record<string, unknown>) => {
      for (const listener of windowListeners.get('message') ?? []) {
        listener(event);
      }
    };

    const registrarFrame = createdFrames[0]!;
    const registrarHash = new URL(registrarFrame.src).hash.replace(/^#/, '');
    const registrarKey = new URLSearchParams(registrarHash).get('registrarKey') ?? '';
    dispatchMessage({
      source: registrarFrame.contentWindow,
      origin: 'https://sandbox-views.runcindy.com',
      data: { registrarKey, type: 'cindy:sw-registrar-ready', swReady: false },
    });
    expect(parentPosted).toContainEqual({
      payload: { bridgeKey, type: 'cindy:sandbox-proxy-ready', swReady: false },
      origin: parentOrigin,
    });

    dispatchMessage({
      source: mockParent,
      origin: parentOrigin,
      data: {
        bridgeKey,
        type: 'cindy:sandbox-render',
        mode: 'srcdoc',
        html: '<!doctype html><div>Static</div>',
      },
    });
    await Promise.resolve();

    const guestFrame = createdFrames[1]!;
    expect(guestFrame.attrs.sandbox).toBe('allow-scripts allow-forms');

    const darkThemeContext = {
      theme: 'dark',
      styles: { variables: { '--color-background-primary': '#111111' } },
    };
    dispatchMessage({
      source: mockParent,
      origin: parentOrigin,
      data: {
        bridgeKey,
        type: 'cindy:sandbox-color-scheme',
        scheme: 'dark',
        themeContext: darkThemeContext,
      },
    });
    expect(mockDocument.documentElement.style.colorScheme).toBe('dark');
    expect(guestFrame.contentWindow.postMessage).not.toHaveBeenCalled();

    for (const onLoad of guestFrame.listeners.get('load') ?? []) {
      onLoad();
    }
    expect(parentPosted).toContainEqual({
      payload: { bridgeKey, type: 'cindy:sandbox-guest-loaded' },
      origin: parentOrigin,
    });
    expect(guestFrame.contentWindow.postMessage).toHaveBeenCalledTimes(1);
    expect(guestFrame.contentWindow.postMessage).toHaveBeenLastCalledWith(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: darkThemeContext,
      },
      '*',
    );

    const lightThemeContext = {
      theme: 'light',
      styles: { variables: { '--color-background-primary': '#ffffff' } },
    };
    dispatchMessage({
      source: mockParent,
      origin: parentOrigin,
      data: {
        bridgeKey,
        type: 'cindy:sandbox-color-scheme',
        scheme: 'light',
        themeContext: lightThemeContext,
      },
    });
    expect(guestFrame.contentWindow.postMessage).toHaveBeenCalledTimes(2);
    expect(guestFrame.contentWindow.postMessage).toHaveBeenLastCalledWith(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: lightThemeContext,
      },
      '*',
    );

    dispatchMessage({
      source: guestFrame.contentWindow,
      origin: 'null',
      data: { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} },
    });
    dispatchMessage({
      source: mockParent,
      origin: parentOrigin,
      data: {
        bridgeKey,
        type: 'cindy:sandbox-color-scheme',
        scheme: 'dark',
        themeContext: darkThemeContext,
      },
    });
    expect(guestFrame.contentWindow.postMessage).toHaveBeenCalledTimes(2);
  });
});
