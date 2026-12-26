import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthApiError } from '@cindy/auth-client';
import { loadLocaleCatalog, setActiveLocaleForTests } from '../i18n';
import { AUTH_REQUEST_TIMEOUT_MS, BrowserAuth, detectBrowserDeviceName } from './browserAuth';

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

  // Basis: Login page must default to Global when no region or session is saved, while preserving explicit choices and existing CN sessions.
  // Coverage gap: Prior tests always called setRegion() explicitly and never verified initial default under zh-CN or legacy CN session upgrade without nara_region_v1.
  // Minimal failing input: Fresh BrowserAuth() under zh-CN locale, or upgrade with nara_auth_session_v1_cn and no nara_region_v1.
  // Tier: unit
  it('defaults to global under zh-CN locale, preserves existing cn sessions, and honors saved region', () => {
    vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: 'Mozilla/5.0' });
    const freshAuth = new BrowserAuth();
    expect(freshAuth.getRegion()).toBe('global');

    // Stale/mismatched CN session record must not override the Global default
    localStorage.setItem(
      'nara_auth_session_v1_cn',
      JSON.stringify({
        version: 1,
        region: 'cn',
        deviceId: 'other-device-id',
        refreshToken: 'rt-stale',
      }),
    );
    expect(new BrowserAuth().getRegion()).toBe('global');

    // Valid existing CN session without saved nara_region_v1 restores CN instead of forcing re-login
    localStorage.setItem(
      'nara_auth_session_v1_cn',
      JSON.stringify({
        version: 1,
        region: 'cn',
        deviceId: freshAuth.deviceId,
        refreshToken: 'rt-cn-existing',
      }),
    );
    expect(new BrowserAuth().getRegion()).toBe('cn');

    // When both legacy sessions exist without saved nara_region_v1, preserve prior locale selection
    localStorage.setItem(
      'nara_auth_session_v1_global',
      JSON.stringify({
        version: 1,
        region: 'global',
        deviceId: freshAuth.deviceId,
        refreshToken: 'rt-global-existing',
      }),
    );
    expect(new BrowserAuth().getRegion()).toBe('cn');
    vi.stubGlobal('navigator', { language: 'en-US', userAgent: 'Mozilla/5.0' });
    expect(new BrowserAuth().getRegion()).toBe('global');

    // Explicit stored region takes precedence over fallback session detection
    localStorage.setItem('nara_region_v1', 'global');
    expect(new BrowserAuth().getRegion()).toBe('global');

    localStorage.setItem('nara_region_v1', 'cn');
    expect(new BrowserAuth().getRegion()).toBe('cn');
  });

  // Basis: When an implicit legacy CN session (no nara_region_v1) is explicitly rejected (401/403) during restore,
  // BrowserAuth must fall back to the Global default immediately instead of landing on the CN login page, while
  // keeping CN on transient network failures or explicit region preferences.
  // Coverage gap: Prior tests did not cover restoreSession() rejection/network-error fallback semantics.
  // Minimal failing input: Stored nara_auth_session_v1_cn with no nara_region_v1 and 401 refresh response.
  // Tier: unit
  it('falls back to global when an implicit legacy cn session is rejected, but not on network error', async () => {
    vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: 'Mozilla/5.0' });
    const seedAuth = new BrowserAuth();
    const cnSession = JSON.stringify({
      version: 1,
      region: 'cn',
      deviceId: seedAuth.deviceId,
      refreshToken: 'rt-cn-expired',
    });

    // Transient network error keeps CN so a flaky connection does not switch regions
    localStorage.setItem('nara_auth_session_v1_cn', cnSession);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network down'))),
    );
    const networkFailAuth = new BrowserAuth();
    expect(networkFailAuth.getRegion()).toBe('cn');
    const afterNetErr = await networkFailAuth.restoreSession();
    expect(afterNetErr.region).toBe('cn');
    expect(afterNetErr.authenticated).toBe(false);
    expect(localStorage.getItem('nara_auth_session_v1_cn')).toBe(cnSession);

    // Explicit 401 rejection clears the stale CN session and falls back to Global
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'expired' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const rejectedAuth = new BrowserAuth();
    expect(rejectedAuth.getRegion()).toBe('cn');
    const afterReject = await rejectedAuth.restoreSession();
    expect(afterReject.region).toBe('global');
    expect(afterReject.authenticated).toBe(false);
    expect(localStorage.getItem('nara_auth_session_v1_cn')).toBeNull();
  });

  // Basis: When both legacy CN and Global sessions exist without nara_region_v1, rejecting or logging out
  // the active region must never silently sign the browser into the other region's account on this load or after reload.
  // Coverage gap: Prior tests only exercised single-session rejection and did not verify cross-account isolation on dual-session expiry/logout.
  // Minimal failing input: Both nara_auth_session_v1_cn and nara_auth_session_v1_global stored without nara_region_v1, then CN expires or logs out.
  // Tier: unit
  it('never silently switches accounts after expiry or logout when both legacy sessions exist', async () => {
    vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: 'Mozilla/5.0' });
    const seed = new BrowserAuth();
    const seedBoth = () => {
      localStorage.removeItem('nara_region_v1');
      localStorage.setItem(
        'nara_auth_session_v1_cn',
        JSON.stringify({ version: 1, region: 'cn', deviceId: seed.deviceId, refreshToken: 'rt-cn' }),
      );
      localStorage.setItem(
        'nara_auth_session_v1_global',
        JSON.stringify({ version: 1, region: 'global', deviceId: seed.deviceId, refreshToken: 'rt-global' }),
      );
    };

    // 1. CN refresh returns 401 -> stays signed out and does not sign into Global even after reload
    seedBoth();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname.startsWith('/proxy/cn/')) {
          return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'expired' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            accessToken: 'at-global',
            refreshToken: 'rt-global-2',
            membership: { id: 'u-global', displayName: 'Global User', email: null, kind: 'personal', orgId: null, orgName: null, role: 'owner' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const expiredAuth = new BrowserAuth();
    const afterExpiry = await expiredAuth.restoreSession();
    expect(afterExpiry.authenticated).toBe(false);
    expect(afterExpiry.region).toBe('global');

    const afterExpiryReload = await new BrowserAuth().restoreSession();
    expect(afterExpiryReload.authenticated).toBe(false);
    expect(afterExpiryReload.region).toBe('global');

    // 2. Explicit logout from CN -> stays signed out after reload instead of activating Global
    seedBoth();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const pathname = new URL(String(input)).pathname;
        const region = pathname.startsWith('/proxy/cn/') ? 'cn' : 'global';
        return new Response(
          JSON.stringify({
            accessToken: `at-${region}`,
            refreshToken: `rt-${region}-2`,
            membership: { id: `u-${region}`, displayName: region, email: null, kind: 'personal', orgId: null, orgName: null, role: 'owner' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );

    const activeAuth = new BrowserAuth();
    const restored = await activeAuth.restoreSession();
    expect(restored.authenticated).toBe(true);
    expect(restored.user?.id).toBe('u-cn');

    await activeAuth.logout();
    const afterLogoutReload = await new BrowserAuth().restoreSession();
    expect(afterLogoutReload.authenticated).toBe(false);
    expect(afterLogoutReload.region).toBe('cn');

    // 3. Pre-upgrade zh-CN user who signed out of CN with a dormant Global session in storage
    localStorage.removeItem('nara_region_v1');
    localStorage.removeItem('nara_auth_session_v1_cn');
    localStorage.setItem(
      'nara_auth_session_v1_global',
      JSON.stringify({ version: 1, region: 'global', deviceId: seed.deviceId, refreshToken: 'rt-global-dormant' }),
    );
    const dormantFetch = vi.fn();
    vi.stubGlobal('fetch', dormantFetch);
    const dormantAuth = new BrowserAuth();
    const dormantState = await dormantAuth.restoreSession();
    expect(dormantState.region).toBe('global');
    expect(dormantState.authenticated).toBe(false);
    expect(dormantFetch).not.toHaveBeenCalled();

    // 4. Token refresh in an already-signed-in CN tab must not overwrite another tab's explicit Global choice
    localStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const region = new URL(String(input)).pathname.split('/')[2] || 'global';
        return new Response(
          JSON.stringify({
            accessToken: `at-${region}`,
            refreshToken: `rt-${region}-rotated`,
            membership: { id: `u-${region}`, displayName: region, email: null, kind: 'personal', orgId: null, orgName: null, role: 'owner' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const tabA = new BrowserAuth();
    await tabA.setRegion('cn');
    localStorage.setItem(
      'nara_auth_session_v1_cn',
      JSON.stringify({ version: 1, region: 'cn', deviceId: tabA.deviceId, refreshToken: 'rt-cn-seed' }),
    );
    await tabA.restoreSession();

    const tabB = new BrowserAuth();
    await tabB.setRegion('global');
    expect(localStorage.getItem('nara_region_v1')).toBe('global');

    await tabA.refreshAccessToken();
    expect(localStorage.getItem('nara_region_v1')).toBe('global');
    expect(new BrowserAuth().getRegion()).toBe('global');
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
    expect(wechat.orgName).toBe('WeChat');
    const wUrl = new URL(wechat.authorizeUrl);
    expect(wUrl.origin).toBe('https://auth.cindy.com.cn');
    expect(wUrl.pathname).toBe('/api/auth/social/wechat/authorize');
    expect(wUrl.searchParams.get('redirect_uri')).toBe('https://auth.cindy.com.cn/api/auth/desktop/callback');

    await loadLocaleCatalog('zh-CN');
    setActiveLocaleForTests('zh-CN');
    try {
      const wechatZh = await auth.startSocialLogin('wechat');
      expect(wechatZh.orgName).toBe('微信');
    } finally {
      setActiveLocaleForTests(null);
    }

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

  // Basis: Codex pass-3 fix #1 — cross-tab logout (`clearLocalSession`) must invalidate any in-flight
  // `refreshAccessToken()` so a late response cannot sign the tab back in or re-persist the refresh token.
  // Coverage gap: prior tests did not exercise `clearLocalSession()` racing an in-flight `refresh()`.
  // Minimal failing input: calling `clearLocalSession()` while `client.refresh()` is still pending.
  // Tier: unit
  it('invalidates in-flight refreshAccessToken() when clearLocalSession() runs mid-refresh', async () => {
    const auth = new BrowserAuth();
    let resolveRefresh!: (val: unknown) => void;
    const client = (auth as unknown as { client: { refresh: (tok: string) => Promise<unknown> } }).client;
    vi.spyOn(client, 'refresh').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    localStorage.setItem(
      `nara_auth_session_v1_${auth.getRegion()}`,
      JSON.stringify({
        version: 1,
        region: auth.getRegion(),
        deviceId: auth.deviceId,
        refreshToken: 'rt-initial',
      }),
    );

    const emitted: boolean[] = [];
    auth.onChange((s) => emitted.push(s.authenticated));

    const restorePromise = auth.restoreSession();
    // Sibling tab logs out while refresh is still in flight
    auth.clearLocalSession();

    resolveRefresh({
      accessToken: 'at-late',
      refreshToken: 'rt-late',
      membership: {
        id: 'u1',
        displayName: 'Alice',
        email: null,
        kind: 'personal',
        orgId: null,
        orgName: null,
        role: 'owner',
      },
    });
    await restorePromise;

    expect(auth.getState().authenticated).toBe(false);
    expect(auth.getState().user).toBeNull();
    expect(localStorage.getItem(`nara_auth_session_v1_${auth.getRegion()}`)).toBeNull();
    expect(emitted.every((v) => v === false)).toBe(true);
  });

  // Basis: Multi-window refresh token rotation — when a previous leader rotated the refresh token
  // in `localStorage`, another tab promoted to leader must read the latest persisted token instead
  // of sending its stale in-memory token and wiping the newer session on 401.
  // Coverage gap: prior tests did not cover cross-tab token rotation in `refreshAccessToken()`.
  // Minimal failing input: `localStorage` updated to `rt-rotated` while memory still holds `rt-old`.
  // Tier: unit
  it('reads the latest rotated refresh token from localStorage before calling refresh()', async () => {
    const auth = new BrowserAuth();
    const client = (auth as unknown as { client: { refresh: (tok: string) => Promise<unknown> } }).client;
    const seenTokens: string[] = [];
    vi.spyOn(client, 'refresh').mockImplementation(async (tok: string) => {
      seenTokens.push(tok);
      return {
        accessToken: `at-for-${tok}`,
        refreshToken: `${tok}-next`,
        membership: {
          id: 'u1',
          displayName: 'Alice',
          email: null,
          kind: 'personal',
          orgId: null,
          orgName: null,
          role: 'owner',
        },
      };
    });

    const storageKey = `nara_auth_session_v1_${auth.getRegion()}`;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        region: auth.getRegion(),
        deviceId: auth.deviceId,
        refreshToken: 'rt-1',
      }),
    );

    await auth.restoreSession();
    expect(seenTokens).toEqual(['rt-1']);

    // Simulate a sibling tab rotating the persisted refresh token to `rt-2`
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        region: auth.getRegion(),
        deviceId: auth.deviceId,
        refreshToken: 'rt-2',
      }),
    );

    const nextAccess = await auth.refreshAccessToken();
    expect(nextAccess).toBe('at-for-rt-2');
    expect(seenTokens).toEqual(['rt-1', 'rt-2']);
    expect(JSON.parse(localStorage.getItem(storageKey) ?? '{}').refreshToken).toBe('rt-2-next');
  });

  // Basis: Transient failure preservation during rotated-token retry — if a retry with a newer
  // rotated refresh token fails with a transient 5xx/network error, `BrowserAuth` must keep the
  // valid persisted refresh token instead of logging the user out.
  // Coverage gap: Pass-1 review fix guarding transient retry errors after 401 rotation detection.
  // Minimal failing input: initial `refresh('rt-1')` returns 401 while storage rotated to `rt-2`,
  // then retry `refresh('rt-2')` fails with 503.
  // Tier: unit
  it('preserves rotated credentials when retry refresh fails with a transient 5xx error', async () => {
    const auth = new BrowserAuth();
    const client = (auth as unknown as { client: { refresh: (tok: string) => Promise<unknown> } }).client;
    const storageKey = `nara_auth_session_v1_${auth.getRegion()}`;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        region: auth.getRegion(),
        deviceId: auth.deviceId,
        refreshToken: 'rt-1',
      }),
    );

    vi.spyOn(client, 'refresh').mockImplementation(async (tok: string) => {
      if (tok === 'rt-1') {
        // Simulate concurrent rotation by a sibling tab before returning 401 for rt-1
        localStorage.setItem(
          storageKey,
          JSON.stringify({
            version: 1,
            region: auth.getRegion(),
            deviceId: auth.deviceId,
            refreshToken: 'rt-2',
          }),
        );
        throw new AuthApiError('TOKEN_REVOKED', 401, 'Token revoked');
      }
      throw new AuthApiError('UPSTREAM_UNAVAILABLE', 503, 'Service unavailable');
    });

    expect(await auth.refreshAccessToken()).toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey) ?? '{}').refreshToken).toBe('rt-2');
    expect(auth.getState().error).toContain('Service unavailable');
  });

  // Basis: Cold browser restarts (after killing and reopening the browser) must hydrate the last
  // authenticated membership synchronously before the network token refresh resolves, keep cached
  // offline access on transient network failures, and still clear on definitive 401/403 revocation.
  // Coverage gap: Prior tests only persisted refreshToken without membership and always blocked on network refresh.
  // Minimal failing input: Persisted session with membership followed by new BrowserAuth() with hanging/failing fetch.
  // Tier: unit
  it('hydrates persisted membership synchronously for cold restarts, survives offline refresh errors, and clears on 401', async () => {
    // 1. Complete a real refresh so membership is persisted alongside refreshToken
    const seed = new BrowserAuth();
    const storageKey = `nara_auth_session_v1_${seed.getRegion()}`;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        region: seed.getRegion(),
        deviceId: seed.deviceId,
        refreshToken: 'rt-initial',
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'at-1',
            refreshToken: 'rt-rotated',
            membership: {
              id: 'u-cold',
              displayName: 'Cold User',
              email: 'cold@example.com',
              kind: 'personal',
              orgId: null,
              orgName: null,
              role: 'owner',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    await seed.restoreSession();
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    expect(stored.membership?.id).toBe('u-cold');

    // 2. Simulate killing & reopening browser while offline (fetch rejects)
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    );
    const reopened = new BrowserAuth();
    const hydrated = reopened.hydratePersistedSession();
    expect(hydrated?.authenticated).toBe(true);
    expect(hydrated?.user?.id).toBe('u-cold');
    expect(reopened.isSessionCachedOnly()).toBe(true);

    const afterOfflineRefresh = await reopened.restoreSession();
    expect(afterOfflineRefresh.authenticated).toBe(true);
    expect(afterOfflineRefresh.user?.id).toBe('u-cold');
    expect(reopened.isSessionCachedOnly()).toBe(true);

    // 2b. 429 Retry-After cooldown prevents repeated refresh bursts until deadline passes
    const rateLimitedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '60' },
      }),
    );
    vi.stubGlobal('fetch', rateLimitedFetch);
    await reopened.restoreSession();
    expect(rateLimitedFetch).toHaveBeenCalledTimes(1);
    expect(await reopened.refreshAccessToken()).toBeNull();
    expect(rateLimitedFetch).toHaveBeenCalledTimes(1);

    // 3. Definitive 401 revocation after cooldown clears cached auth cleanly
    const origDateNow = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => origDateNow() + 65_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'revoked' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const afterRevoke = await reopened.restoreSession();
    vi.restoreAllMocks();
    expect(afterRevoke.authenticated).toBe(false);
    expect(afterRevoke.user).toBeNull();
    expect(reopened.isSessionCachedOnly()).toBe(false);
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  // Basis: Enterprise SSO discovery must prefer the user's currently selected region, fall back to the other region only when the current region reports org-not-found, and preserve primary errors otherwise.
  // Coverage gap: Prior BrowserAuth tests never exercised discoverSso cross-region fallback, skipSessionRestore region switching, or startSsoLogin with a pre-discovered org.
  // Minimal failing input: User selected Global and enters a CN-only enterprise slug `xd` (Global returns 404 ORG_SSO_NOT_FOUND, CN returns valid discovery).
  // Tier: unit
  it('prefers current region on SSO discovery, falls back to peer region on not-found, and switches without restoring dormant sessions', async () => {
    const calledUrls: string[] = [];
    const mockJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    // 1. Current region matches -> never queries the peer region
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calledUrls.push(url);
        return mockJson({
          region: 'global',
          orgName: 'Global Corp',
          connections: [{ connectionId: 'conn-global', protocol: 'oidc', connectionName: 'Okta' }],
        });
      }),
    );
    const auth = new BrowserAuth();
    await auth.setRegion('global');
    const sameRegion = await auth.discoverSso('global-corp');
    expect(sameRegion.region).toBe('global');
    expect(sameRegion.orgName).toBe('Global Corp');
    expect(calledUrls).toEqual(['https://runcindy.com/proxy/global/auth/api/auth/sso/discovery']);

    // 2. Current region returns ORG_SSO_NOT_FOUND -> falls back to CN and returns CN discovery
    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('/proxy/global/')) {
          return mockJson(
            { error: { code: 'ORG_SSO_NOT_FOUND', message: 'Not found in global' } },
            404,
          );
        }
        return mockJson({
          region: 'cn',
          orgName: 'XD Inc',
          connections: [{ connectionId: 'conn-cn', protocol: 'oidc', connectionName: 'Feishu' }],
        });
      }),
    );
    const matchedCn = await auth.discoverSso('xd');
    expect(matchedCn.region).toBe('cn');
    expect(matchedCn.orgName).toBe('XD Inc');
    expect(calledUrls).toEqual([
      'https://runcindy.com/proxy/global/auth/api/auth/sso/discovery',
      'https://runcindy.com/proxy/cn/auth/api/auth/sso/discovery',
    ]);

    // 2b. Switching to CN with skipSessionRestore must NOT restore an unrelated dormant CN session
    // or persist nara_region_v1 before auth completes, so a reload never signs into the dormant account.
    // startSsoLogin with the pre-discovered CN org must build the CN authorize URL without re-fetching discovery.
    localStorage.setItem('nara_region_v1', 'global');
    localStorage.setItem(
      'nara_auth_session_v1_cn',
      JSON.stringify({
        version: 1,
        region: 'cn',
        deviceId: auth.deviceId,
        refreshToken: 'rt-dormant-cn',
      }),
    );
    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        calledUrls.push(String(input));
        return new Promise<Response>(() => undefined);
      }),
    );
    const switchedState = await auth.setRegion('cn', { skipSessionRestore: true });
    expect(switchedState.region).toBe('cn');
    expect(switchedState.authenticated).toBe(false);
    expect(switchedState.skipSessionRestore).toBe(true);
    expect(localStorage.getItem('nara_region_v1')).toBe('global');
    expect(new BrowserAuth().getRegion()).toBe('global');
    expect(calledUrls).toEqual([]);

    const started = await auth.startSsoLogin({
      org: 'xd',
      connectionId: 'conn-cn',
      discovery: matchedCn,
    });
    expect(started.status).toBe('polling');
    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.origin).toBe('https://auth.cindy.com.cn');
    expect(authUrl.pathname).toBe('/api/auth/sso/conn-cn/authorize');
    expect(calledUrls.some((u) => u.endsWith('/sso/discovery'))).toBe(false);

    // Completing authentication on the temporarily switched region persists nara_region_v1.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockJson({
          status: 'ok',
          accessToken: 'at-cn-sso',
          refreshToken: 'rt-cn-sso',
          membership: {
            id: 'u-cn-sso',
            displayName: 'XD User',
            email: 'u@example.com',
            kind: 'org',
            orgId: 'org-xd',
            orgName: 'XD Inc',
            role: 'member',
          },
        }),
      ),
    );
    const completed = await auth.verifyLoginCode('phone', '+8613800138000', '123456');
    expect(completed.status).toBe('ok');
    expect(localStorage.getItem('nara_region_v1')).toBe('cn');
    expect(new BrowserAuth().getRegion()).toBe('cn');

    // 3. Reverse direction (CN -> Global) when CN returns 200 with empty connections (mapped to ORG_SSO_NOT_FOUND)
    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('/proxy/cn/')) {
          return mockJson({ region: 'cn', orgName: 'Acme', connections: [] }, 200);
        }
        return mockJson({
          region: 'global',
          orgName: 'Acme Global',
          connections: [{ connectionId: 'conn-g', protocol: 'saml', connectionName: 'SAML' }],
        });
      }),
    );
    const matchedGlobal = await auth.discoverSso('acme');
    expect(matchedGlobal.region).toBe('global');
    expect(matchedGlobal.orgName).toBe('Acme Global');
    expect(calledUrls).toEqual([
      'https://runcindy.com/proxy/cn/auth/api/auth/sso/discovery',
      'https://runcindy.com/proxy/global/auth/api/auth/sso/discovery',
    ]);

    // 4. Both regions report not found -> rethrows primary region's error
    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('/proxy/cn/')) {
          return mockJson(
            { error: { code: 'ORG_SSO_NOT_FOUND', message: 'CN primary not found' } },
            404,
          );
        }
        return mockJson(
          { error: { code: 'ORG_SSO_NOT_FOUND', message: 'Global peer not found' } },
          404,
        );
      }),
    );
    await expect(auth.discoverSso('missing')).rejects.toMatchObject({
      code: 'ORG_SSO_NOT_FOUND',
      message: 'CN primary not found',
    });

    // 4b. Primary not found + peer outage (503) -> surfaces peer failure instead of masking as not found
    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('/proxy/cn/')) {
          return mockJson(
            { error: { code: 'ORG_SSO_NOT_FOUND', message: 'CN primary not found' } },
            404,
          );
        }
        return mockJson(
          { error: { code: 'SERVICE_UNAVAILABLE', message: 'Global auth temporarily down' } },
          503,
        );
      }),
    );
    await expect(auth.discoverSso('acme')).rejects.toMatchObject({
      statusCode: 503,
      message: 'Global auth temporarily down',
    });

    // 5. Primary region fails with 503 or generic non-org 404 -> does NOT fall back to peer region
    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        calledUrls.push(String(input));
        return mockJson(
          { error: { code: 'SERVICE_UNAVAILABLE', message: 'CN auth temporarily down' } },
          503,
        );
      }),
    );
    await expect(auth.discoverSso('xd')).rejects.toMatchObject({
      statusCode: 503,
      message: 'CN auth temporarily down',
    });
    expect(calledUrls).toEqual(['https://runcindy.com/proxy/cn/auth/api/auth/sso/discovery']);

    calledUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        calledUrls.push(String(input));
        return mockJson({ error: { message: 'Route not found' } }, 404);
      }),
    );
    await expect(auth.discoverSso('xd')).rejects.toMatchObject({
      code: 'AUTH_REQUEST_FAILED',
      statusCode: 404,
    });
    expect(calledUrls).toEqual(['https://runcindy.com/proxy/cn/auth/api/auth/sso/discovery']);

    await auth.logout();
  });

  // Basis: Slow weak-network SSO discovery (>15s) previously aborted at CindyAuthClient's 15s default.
  // Coverage gap: Prior tests never verified BrowserAuth configures AUTH_REQUEST_TIMEOUT_MS (25s).
  // Minimal failing input: discoverSso response takes 18s (succeeds) vs hangs past 25s (times out).
  // Tier: unit
  it('allows slow weak-network auth requests up to AUTH_REQUEST_TIMEOUT_MS before timing out', async () => {
    vi.useFakeTimers();
    try {
      const auth = new BrowserAuth();
      await auth.setRegion('cn');

      // 18s slow response exceeds the old 15s default but completes within AUTH_REQUEST_TIMEOUT_MS (25s).
      vi.stubGlobal(
        'fetch',
        vi.fn((_input: string | URL, init?: RequestInit) => {
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve(
                new Response(
                  JSON.stringify({
                    region: 'cn',
                    orgName: 'XD',
                    connections: [{ connectionId: 'conn-xd', protocol: 'oidc', connectionName: 'Feishu' }],
                  }),
                  { status: 200, headers: { 'content-type': 'application/json' } },
                ),
              );
            }, 18_000);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        }),
      );

      const slowDiscovery = auth.discoverSso('xd');
      await vi.advanceTimersByTimeAsync(18_000);
      await expect(slowDiscovery).resolves.toMatchObject({ orgName: 'XD', region: 'cn' });

      // Hanging request aborts cleanly at AUTH_REQUEST_TIMEOUT_MS with REQUEST_TIMEOUT.
      vi.stubGlobal(
        'fetch',
        vi.fn((_input: string | URL, init?: RequestInit) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        }),
      );

      const timedOut = auth.discoverSso('xd').catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(AUTH_REQUEST_TIMEOUT_MS);
      const err = await timedOut;
      expect(err).toMatchObject({ code: 'REQUEST_TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('projects, persists, rehydrates, preserves omitted, clears explicit null, and sanitizes membership avatarUrl', async () => {
    const auth = new BrowserAuth();
    const storageKey = 'nara_auth_session_v1_global';
    const baseMembership = {
      id: 'user-1',
      displayName: 'Yunjie',
      email: 'yunjie@example.com',
      kind: 'personal' as const,
      orgId: null,
      orgName: null,
      role: 'owner' as const,
    };
    localStorage.setItem('nara_region_v1', 'global');
    localStorage.setItem(
      storageKey,
      JSON.stringify({ version: 1, region: 'global', deviceId: auth.deviceId, refreshToken: 'rt-1' }),
    );

    const client = (auth as unknown as { client: { refresh: (tok: string) => Promise<unknown> } }).client;
    const refreshSpy = vi
      .spyOn(client, 'refresh')
      .mockResolvedValueOnce({
        accessToken: 'at-1',
        refreshToken: 'rt-2',
        membership: { ...baseMembership, avatarUrl: 'https://cdn.example.com/u1.png' },
      })
      .mockResolvedValueOnce({
        accessToken: 'at-2',
        refreshToken: 'rt-3',
        membership: { ...baseMembership },
      })
      .mockResolvedValueOnce({
        accessToken: 'at-3',
        refreshToken: 'rt-4',
        membership: { ...baseMembership, avatarUrl: null },
      })
      .mockResolvedValueOnce({
        accessToken: 'at-4',
        refreshToken: 'rt-5',
        membership: { ...baseMembership, avatarUrl: 'http://insecure.example.com/u1.png' },
      })
      .mockResolvedValueOnce({
        accessToken: 'at-5',
        refreshToken: 'rt-6',
        membership: { ...baseMembership, avatarUrl: 'https://cdn.example.com/u1-new.png' },
      })
      .mockResolvedValueOnce({
        accessToken: 'at-6',
        refreshToken: 'rt-7',
        membership: { ...baseMembership, id: 'user-2' },
      });

    await auth.refreshAccessToken();
    expect(auth.getState().user?.avatarUrl).toBe('https://cdn.example.com/u1.png');

    const rehydrated = new BrowserAuth();
    expect(rehydrated.hydratePersistedSession()?.user?.avatarUrl).toBe(
      'https://cdn.example.com/u1.png',
    );

    await auth.refreshAccessToken();
    expect(auth.getState().user?.avatarUrl).toBe('https://cdn.example.com/u1.png');

    await auth.refreshAccessToken();
    expect(auth.getState().user?.avatarUrl).toBeNull();

    await auth.refreshAccessToken();
    expect(auth.getState().user?.avatarUrl).toBeNull();

    await auth.refreshAccessToken();
    expect(auth.getState().user?.avatarUrl).toBe('https://cdn.example.com/u1-new.png');

    await auth.refreshAccessToken();
    expect(auth.getState().user?.avatarUrl).toBeNull();
    expect(refreshSpy).toHaveBeenCalledTimes(6);

    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        region: 'global',
        deviceId: auth.deviceId,
        refreshToken: 'rt-saved',
        membership: { ...baseMembership, avatarUrl: 'https://cdn.example.com/persisted.png' },
      }),
    );
    const restored = new BrowserAuth();
    const restoredClient = (restored as unknown as { client: { refresh: (tok: string) => Promise<unknown> } }).client;
    vi.spyOn(restoredClient, 'refresh').mockResolvedValueOnce({
      accessToken: 'at-restored',
      refreshToken: 'rt-restored',
      membership: { ...baseMembership },
    });
    const restoredState = await restored.restoreSession();
    expect(restoredState.user?.avatarUrl).toBe('https://cdn.example.com/persisted.png');
    expect(JSON.parse(localStorage.getItem(storageKey) ?? '{}').membership?.avatarUrl).toBe(
      'https://cdn.example.com/persisted.png',
    );

    localStorage.setItem(
      storageKey,
      JSON.stringify({
        version: 1,
        region: 'global',
        deviceId: auth.deviceId,
        refreshToken: 'rt-rotated-by-peer',
        membership: { ...baseMembership, avatarUrl: null },
      }),
    );
    vi.spyOn(restoredClient, 'refresh').mockResolvedValueOnce({
      accessToken: 'at-peer',
      refreshToken: 'rt-peer-next',
      membership: { ...baseMembership },
    });
    await restored.restoreSession();
    expect(restored.getState().user?.avatarUrl).toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey) ?? '{}').membership?.avatarUrl).toBeNull();
  });

  it('detects iOS browsers as iOS instead of macOS despite like Mac OS X in the user agent', () => {
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Cindy Web (Safari · iOS)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Cindy Web (Safari · iOS)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Cindy Web (Chrome · iOS)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
      ),
    ).toBe('Cindy Web (Firefox · iOS)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/131.0.2903.51 Mobile/15E148 Safari/605.1.15',
      ),
    ).toBe('Cindy Web (Edge · iOS)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      ),
    ).toBe('Cindy Web (Safari · macOS)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      ),
    ).toBe('Cindy Web (Chrome · Android)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
      ),
    ).toBe('Cindy Web (Edge · Android)');
    expect(
      detectBrowserDeviceName(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Cindy Web (Browser · Linux)');

    vi.stubGlobal('navigator', {
      language: 'zh-CN',
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3.1 Mobile/15E148 Safari/604.1',
    });
    expect(new BrowserAuth().deviceName).toBe('Cindy Web (Safari · iOS)');
  });
});
