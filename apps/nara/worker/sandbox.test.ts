import { describe, expect, it, vi } from 'vitest';
import { buildDocumentCsp } from './http.ts';
import { handleProxyRequest } from './index.ts';
import { buildSandboxHostCsp, buildSandboxHostJs, buildSandboxSwJs } from './routes/sandbox.ts';

describe('Nara dedicated sandbox origin isolation', () => {
  it('serves /sandbox/host.html, /sandbox/host.js, and /sandbox/sw.js on sandbox.runcindy.com with strict headers', async () => {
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
    expect(await jsRes.text()).toContain('https://runcindy.com');

    const swRes = await handleProxyRequest(
      new Request('https://sandbox.runcindy.com/sandbox/sw.js'),
      { ASSETS: assets },
      upstream as typeof fetch,
    );
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(swRes.headers.get('service-worker-allowed')).toBe('/sandbox/views/');
    expect(swRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');

    expect(assets.fetch).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('blocks non-sandbox routes and non-GET methods on sandbox.runcindy.com without touching ASSETS or proxy', async () => {
    const assets = { fetch: vi.fn() };
    const upstream = vi.fn();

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
        new Request(`https://sandbox.runcindy.com${badPath}`),
        { ASSETS: assets },
        upstream as typeof fetch,
      );
      expect(res.status, badPath).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toBeNull();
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

    for (const path of ['/sandbox/host.html', '/sandbox/host.js', '/sandbox/sw.js', '/sandbox/views/x/a.html']) {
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

  it('supports local loopback sandbox dev routes without HSTS', async () => {
    const localRes = await handleProxyRequest(
      new Request('http://127.0.0.1:5179/sandbox/host.html'),
      {},
    );
    expect(localRes.status).toBe(200);
    expect(localRes.headers.get('strict-transport-security')).toBeNull();
    expect(localRes.headers.get('content-security-policy')).toContain('http://localhost:*');

    const localBlocked = await handleProxyRequest(
      new Request('http://sandbox.localhost:8787/proxy/health'),
      {},
    );
    expect(localBlocked.status).toBe(404);
  });

  it('preserves sibling storage in host.js and recovers package views across service worker restarts', async () => {
    const hostJs = buildSandboxHostJs(false);
    expect(hostJs).not.toContain('localStorage.clear');
    expect(hostJs).not.toContain('sessionStorage.clear');
    expect(hostJs).toContain('cindy:sw-restore-view');

    const listeners = new Map<string, (event: unknown) => void>();
    const token = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const hostClient = {
      url: 'https://sandbox.runcindy.com/sandbox/host.html',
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
    const untrustedClient = {
      url: 'https://sandbox.runcindy.com/sandbox/views/other/index.html',
      postMessage: vi.fn(),
    };
    const fakeSelf = {
      location: { origin: 'https://sandbox.runcindy.com' },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(),
        matchAll: vi.fn(async () => [untrustedClient, hostClient]),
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
      request: new Request(`https://sandbox.runcindy.com/sandbox/views/${token}/__cindy/assets/app.js`),
      respondWith(res: Promise<Response> | Response) {
        responsePromise = res;
      },
    });
    const res = await responsePromise!;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('export const ok = true;');
    expect(untrustedClient.postMessage).not.toHaveBeenCalled();

    const posted: Array<{ payload: unknown; origin: string }> = [];
    const bridgeKey = 'a'.repeat(48);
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
      origin: 'https://sandbox.runcindy.com',
      pathname: '/sandbox/host.html',
      hash: `#bridgeKey=${bridgeKey}&parentOrigin=https%3A%2F%2Fruncindy.com`,
    };
    new Function('window', 'location', 'history', 'navigator', 'document', hostJs)(
      mockWindow,
      mockLocation,
      { replaceState: vi.fn() },
      mockNavigator,
      { body: { appendChild: vi.fn() }, documentElement: { style: {} } },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posted).toContainEqual({
      payload: { bridgeKey, type: 'cindy:sandbox-proxy-ready', swReady: false },
      origin: 'https://runcindy.com',
    });
  });
});
