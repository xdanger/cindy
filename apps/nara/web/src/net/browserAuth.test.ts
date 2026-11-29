import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserAuth } from './browserAuth';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('BrowserAuth social login & multi-region flows', () => {
  const origLocalStorage = globalThis.localStorage;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { location: { origin: 'https://runcindy.com', protocol: 'https:' } });
    // Keep background poll pending so tests stay deterministic and instant
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined)),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (origLocalStorage) globalThis.localStorage = origLocalStorage;
    if (origWindow) globalThis.window = origWindow;
    if (origFetch) globalThis.fetch = origFetch;
  });

  it('builds official Global Google and Apple authorize URLs with PKCE and desktop callback', async () => {
    const auth = new BrowserAuth();
    await auth.setRegion('global');

    const google = await auth.startSocialLogin('google');
    expect(google.status).toBe('polling');
    expect(google.orgName).toBe('Google');
    const gUrl = new URL(google.authorizeUrl);
    expect(gUrl.origin).toBe('https://auth.cindy.app');
    expect(gUrl.pathname).toBe('/api/auth/social/google/authorize');
    expect(gUrl.searchParams.get('redirect_uri')).toBe('https://auth.cindy.app/api/auth/desktop/callback');
    expect(gUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(gUrl.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(gUrl.searchParams.get('client_state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(gUrl.searchParams.get('device_id')).toBe(auth.deviceId);

    const apple = await auth.startSocialLogin('apple');
    const aUrl = new URL(apple.authorizeUrl);
    expect(aUrl.origin).toBe('https://auth.cindy.app');
    expect(aUrl.pathname).toBe('/api/auth/social/apple/authorize');

    await auth.logout();
  });

  it('builds official CN WeChat and Apple authorize URLs', async () => {
    const auth = new BrowserAuth();
    await auth.setRegion('cn');

    const wechat = await auth.startSocialLogin('wechat');
    expect(wechat.orgName).toBe('微信');
    const wUrl = new URL(wechat.authorizeUrl);
    expect(wUrl.origin).toBe('https://auth.cindy.com.cn');
    expect(wUrl.pathname).toBe('/api/auth/social/wechat/authorize');
    expect(wUrl.searchParams.get('redirect_uri')).toBe('https://auth.cindy.com.cn/api/auth/desktop/callback');

    const apple = await auth.startSocialLogin('apple');
    const aUrl = new URL(apple.authorizeUrl);
    expect(aUrl.origin).toBe('https://auth.cindy.com.cn');
    expect(aUrl.pathname).toBe('/api/auth/social/apple/authorize');

    await auth.logout();
  });

  it('starts social login over plain HTTP Tailscale/LAN origin without crypto.randomUUID', async () => {
    const realGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    vi.stubGlobal('window', { location: { origin: 'http://100.64.0.10:5179', protocol: 'http:' } });
    vi.stubGlobal('crypto', {
      getRandomValues: realGetRandomValues,
      randomUUID: undefined,
    });
    const auth = new BrowserAuth();
    expect(auth.deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const login = await auth.startSocialLogin('google');
    expect(login.loginId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(login.status).toBe('polling');
    await auth.logout();
  });
});
