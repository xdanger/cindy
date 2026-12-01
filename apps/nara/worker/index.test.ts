import { describe, expect, it, vi } from 'vitest';
import {
  createDiagnosticsIngestLimiter,
  createTurnCredentialLimiter,
  handleProxyRequest,
  type DiagnosticsR2Bucket,
} from './index.ts';

describe('Nara Cloudflare Worker thin edge proxy', () => {
  it('returns health check without touching upstream', async () => {
    const upstream = vi.fn();
    const res = await handleProxyRequest(new Request('https://runcindy.com/proxy/health'), {}, upstream);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: 'nara', regions: ['cn', 'global'] });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects cross-origin proxy requests with 403', async () => {
    const upstream = vi.fn();
    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/auth/api/auth/providers', {
        headers: { origin: 'https://evil.example' },
      }),
      {},
      upstream,
    );
    expect(res.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects path traversal and unknown regions/services', async () => {
    const upstream = vi.fn();
    for (const badPath of [
      '/proxy/cn/auth/../../etc/passwd',
      '/proxy/eu/auth/api/auth/providers',
      '/proxy/cn/internal/secret',
      '/proxy/cn/auth//evil.com/steal',
    ]) {
      const res = await handleProxyRequest(new Request(`https://runcindy.com${badPath}`), {}, upstream);
      expect(res.status).toBe(404);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards allowed HTTP requests to exact regional official origin and strips cookies', async () => {
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://auth.cindy.app/api/auth/providers?x=1');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer tok-123');
      expect(headers.get('cookie')).toBeNull();
      return new Response(JSON.stringify({ region: 'global' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'upstream=should-be-stripped' },
      });
    });

    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/global/auth/api/auth/providers?x=1', {
        method: 'GET',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-123',
          cookie: 'session=browser-only',
        },
      }),
      {},
      upstream as typeof fetch,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toEqual({ region: 'global' });
  });

  it('issues an HttpOnly Secure ticket cookie and attaches Authorization on WebSocket upgrade passthrough', async () => {
    const ticketRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ authorization: 'AgentNet signed-payload-abc' }),
      }),
      {},
    );
    expect(ticketRes.status).toBe(200);
    const setCookie = ticketRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('__Host-nara_ws_auth=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Strict');

    const cookiePair = setCookie.split(';')[0]!;
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://agent-net.cindy.com.cn/api/agent-net/ws');
      const headers = new Headers(init?.headers);
      expect(headers.get('upgrade')).toBe('websocket');
      expect(headers.get('authorization')).toBe('AgentNet signed-payload-abc');
      return new Response(null, { status: 200 });
    });

    const wsRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/agent-net/api/agent-net/ws', {
        headers: {
          origin: 'https://runcindy.com',
          upgrade: 'websocket',
          cookie: cookiePair,
        },
      }),
      {},
      upstream as typeof fetch,
    );
    expect(wsRes.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('isolates per-attempt ticket cookies across concurrent agent-net and device-link connects without leaking ws_ticket upstream', async () => {
    const dlTicketRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ authorization: 'Bearer dl-jwt-123', service: 'device-link' }),
      }),
      {},
    );
    const anTicket1Res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ authorization: 'AgentNet nonce-1', service: 'agent-net' }),
      }),
      {},
    );
    const anTicket2Res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ authorization: 'AgentNet nonce-2', service: 'agent-net' }),
      }),
      {},
    );

    const dlJson = (await dlTicketRes.json()) as { ok: boolean; ticketId: string };
    const an1Json = (await anTicket1Res.json()) as { ok: boolean; ticketId: string };
    const an2Json = (await anTicket2Res.json()) as { ok: boolean; ticketId: string };
    expect(dlJson.ticketId).toMatch(/^[a-z0-9]{8,24}$/);
    expect(an1Json.ticketId).not.toBe(an2Json.ticketId);

    const dlCookie = (dlTicketRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const an1Cookie = (anTicket1Res.headers.get('set-cookie') ?? '').split(';')[0]!;
    const an2Cookie = (anTicket2Res.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(dlCookie).toContain(`__Host-nara_wst_${dlJson.ticketId}=`);
    expect(an1Cookie).toContain(`__Host-nara_wst_${an1Json.ticketId}=`);
    expect(an2Cookie).toContain(`__Host-nara_wst_${an2Json.ticketId}=`);

    const combinedCookie = `${dlCookie}; ${an1Cookie}; ${an2Cookie}`;
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      return new Response(null, { status: 200 });
    });

    await handleProxyRequest(
      new Request(`https://runcindy.com/proxy/cn/device-link/api/device-link/ws?ws_ticket=${dlJson.ticketId}`, {
        headers: { origin: 'https://runcindy.com', upgrade: 'websocket', cookie: combinedCookie },
      }),
      {},
      upstream as typeof fetch,
    );
    await handleProxyRequest(
      new Request(`https://runcindy.com/proxy/cn/agent-net/api/agent-net/ws?ws_ticket=${an1Json.ticketId}`, {
        headers: { origin: 'https://runcindy.com', upgrade: 'websocket', cookie: combinedCookie },
      }),
      {},
      upstream as typeof fetch,
    );
    await handleProxyRequest(
      new Request(`https://runcindy.com/proxy/cn/agent-net/api/agent-net/ws?ws_ticket=${an2Json.ticketId}`, {
        headers: { origin: 'https://runcindy.com', upgrade: 'websocket', cookie: combinedCookie },
      }),
      {},
      upstream as typeof fetch,
    );

    expect(seen).toEqual([
      { url: 'https://device-link.cindy.com.cn/api/device-link/ws', auth: 'Bearer dl-jwt-123' },
      { url: 'https://agent-net.cindy.com.cn/api/agent-net/ws', auth: 'AgentNet nonce-1' },
      { url: 'https://agent-net.cindy.com.cn/api/agent-net/ws', auth: 'AgentNet nonce-2' },
    ]);
  });

  it('rejects WebSocket upgrade without a valid ticket cookie', async () => {
    const upstream = vi.fn();
    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/api/device-link/ws', {
        headers: { origin: 'https://runcindy.com', upgrade: 'websocket' },
      }),
      {},
      upstream,
    );
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('returns free Cloudflare STUN servers on /proxy/turn-credentials when TURN secrets are unset', async () => {
    const upstream = vi.fn();
    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      {},
      upstream as typeof fetch,
    );
    expect(res.status).toBe(200);
    expect(upstream).not.toHaveBeenCalled();
    const data = (await res.json()) as { iceServers: Array<{ urls: string[] }>; turnConfigured: boolean };
    expect(data.turnConfigured).toBe(false);
    expect(data.iceServers).toEqual([{ urls: ['stun:stun.cloudflare.com:3478'] }]);
  });

  it('verifies account Bearer token via /api/me and mints Cloudflare Realtime TURN credentials when configured', async () => {
    const calls: Array<{ url: string; method?: string; auth: string | null }> = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, auth: new Headers(init?.headers).get('authorization') });
      if (url === 'https://auth.cindy.com.cn/api/me') {
        return new Response(JSON.stringify({ passportId: 'pp-user-1', membership: { id: 'm-1' }, identities: [] }), { status: 200 });
      }
      if (url === 'https://rtc.live.cloudflare.com/v1/turn/keys/key-abc/credentials/generate-ice-servers') {
        return new Response(
          JSON.stringify({
            iceServers: [
              { urls: ['stun:stun.cloudflare.com:3478'] },
              {
                urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
                username: 'ephemeral-u',
                credential: 'ephemeral-c',
              },
            ],
          }),
          { status: 201 },
        );
      }
      throw new Error(`unexpected url ${url}`);
    });

    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer user-jwt-1',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      upstream as typeof fetch,
      createTurnCredentialLimiter(),
    );

    expect(res.status).toBe(200);
    const data = (await res.json()) as { iceServers: unknown[]; turnConfigured: boolean };
    expect(data.turnConfigured).toBe(true);
    expect(data.iceServers).toHaveLength(2);
    expect(calls).toEqual([
      { url: 'https://auth.cindy.com.cn/api/me', method: 'GET', auth: 'Bearer user-jwt-1' },
      {
        url: 'https://rtc.live.cloudflare.com/v1/turn/keys/key-abc/credentials/generate-ice-servers',
        method: 'POST',
        auth: 'Bearer secret-tok',
      },
    ]);
  });

  it('rejects unauthenticated or invalid Bearer tokens when TURN is configured', async () => {
    const upstream = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer expired-jwt',
        },
        body: JSON.stringify({ region: 'global' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      upstream as typeof fetch,
    );
    expect(res.status).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully to free STUN when Cloudflare TURN API fails transiently', async () => {
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/me')) {
        return new Response(JSON.stringify({ passportId: 'pp-degrade', membership: { id: 'm-degrade' }, identities: [] }), { status: 200 });
      }
      return new Response('cf error', { status: 502 });
    });
    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer user-jwt-1',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      upstream as typeof fetch,
      createTurnCredentialLimiter(),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { iceServers: Array<{ urls: string[] }>; degraded?: boolean };
    expect(data.degraded).toBe(true);
    expect(data.iceServers).toEqual([{ urls: ['stun:stun.cloudflare.com:3478'] }]);
  });

  it('reuses cached TURN credentials per account and enforces per-account mint rate limits', async () => {
    let clock = 1_000_000;
    const limiter = createTurnCredentialLimiter({
      now: () => clock,
      maxMintsPerWindow: 2,
      mintWindowMs: 60 * 60 * 1000,
    });
    let mintCalls = 0;
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/me')) {
        return new Response(JSON.stringify({ passportId: 'pp-acct-42', membership: { id: 'm-42' }, identities: [] }), { status: 200 });
      }
      mintCalls += 1;
      return new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: `u-${mintCalls}`, credential: 'c' },
          ],
        }),
        { status: 201 },
      );
    });
    const makeReq = () =>
      handleProxyRequest(
        new Request('https://runcindy.com/proxy/turn-credentials', {
          method: 'POST',
          headers: {
            origin: 'https://runcindy.com',
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/json',
            authorization: 'Bearer jwt-acct-42',
          },
          body: JSON.stringify({ region: 'cn' }),
        }),
        { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
        upstream as typeof fetch,
        limiter,
      );

    // First call mints; second call within TTL reuses cached credential without minting again.
    const r1 = await makeReq();
    expect(r1.status).toBe(200);
    expect(mintCalls).toBe(1);

    clock += 60_000;
    const r2 = await makeReq();
    expect(r2.status).toBe(200);
    expect(mintCalls).toBe(1);

    // Advance past cache threshold (55 min) -> 2nd mint succeeds.
    clock += 55 * 60 * 1000;
    const r3 = await makeReq();
    expect(r3.status).toBe(200);
    expect(mintCalls).toBe(2);

    // Clear only cache by expiring TTL inside the same mint window -> hits maxMintsPerWindow=2 -> 429.
    const tightLimiter = createTurnCredentialLimiter({
      now: () => clock,
      maxMintsPerWindow: 1,
      mintWindowMs: 4 * 60 * 60 * 1000,
    });
    const r4 = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer jwt-acct-42',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      upstream as typeof fetch,
      tightLimiter,
    );
    expect(r4.status).toBe(200);
    clock += 56 * 60 * 1000;
    const r5 = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer jwt-acct-42',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      upstream as typeof fetch,
      tightLimiter,
    );
    expect(r5.status).toBe(429);
    expect(Number(r5.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('coalesces concurrent TURN cache misses per verified passportId and enforces edge TURN_RATE_LIMITER', async () => {
    const limiter = createTurnCredentialLimiter();
    let mintCalls = 0;
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/me')) {
        return new Response(JSON.stringify({ passportId: 'pp-shared', membership: { id: 'm-shared' }, identities: [] }), { status: 200 });
      }
      mintCalls += 1;
      return new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u-shared', credential: 'c' },
          ],
        }),
        { status: 201 },
      );
    });
    const reqForToken = (token: string) =>
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ region: 'cn' }),
      });

    // Two concurrent requests from different devices/tokens of the same passportId share ONE mint.
    const [a, b] = await Promise.all([
      handleProxyRequest(reqForToken('tok-device-a'), { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' }, upstream as typeof fetch, limiter),
      handleProxyRequest(reqForToken('tok-device-b'), { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' }, upstream as typeof fetch, limiter),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(mintCalls).toBe(1);

    // Edge TURN_RATE_LIMITER rejection returns 429 without minting.
    const edgeDenied = await handleProxyRequest(
      reqForToken('tok-device-c'),
      {
        CF_TURN_TOKEN_ID: 'key-abc',
        CF_TURN_API_TOKEN: 'secret-tok',
        TURN_RATE_LIMITER: { limit: async () => ({ success: false }) },
      },
      upstream as typeof fetch,
      createTurnCredentialLimiter(),
    );
    expect(edgeDenied.status).toBe(429);
    expect(mintCalls).toBe(1);

    // Missing passportId & membership.id degrades safely to STUN without minting.
    const missingIdUpstream = vi.fn(async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 }));
    const degraded = await handleProxyRequest(
      reqForToken('tok-malformed'),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      missingIdUpstream as typeof fetch,
      createTurnCredentialLimiter(),
    );
    expect(degraded.status).toBe(200);
    expect((await degraded.json()) as { degraded?: boolean }).toMatchObject({ degraded: true });
    expect(missingIdUpstream).toHaveBeenCalledTimes(1);
  });

  it('enforces no-cache headers on /version.json and /announcements.json asset responses', async () => {
    const assetsFetch = vi.fn(async (req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/version.json') {
        return new Response(JSON.stringify({ version: 'v1' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
        });
      }
      return new Response(JSON.stringify({ announcements: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
      });
    });

    const versionRes = await handleProxyRequest(
      new Request('https://runcindy.com/version.json'),
      { ASSETS: { fetch: assetsFetch } },
    );
    expect(versionRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');

    const announcementsRes = await handleProxyRequest(
      new Request('https://runcindy.com/announcements.json'),
      { ASSETS: { fetch: assetsFetch } },
    );
    expect(announcementsRes.headers.get('cache-control')).toBe('no-cache, must-revalidate');
  });

  it('enforces PWA manifest and service worker headers on /site.webmanifest and /sw.js', async () => {
    const assetsFetch = vi.fn(async (req: Request) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/site.webmanifest') {
        return new Response(JSON.stringify({ name: 'Cindy' }), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=3600' },
        });
      }
      return new Response('self.addEventListener("install", () => {});', {
        status: 200,
        headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=3600' },
      });
    });

    const manifestRes = await handleProxyRequest(
      new Request('https://runcindy.com/site.webmanifest'),
      { ASSETS: { fetch: assetsFetch } },
    );
    expect(manifestRes.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    expect(manifestRes.headers.get('cache-control')).toBe('no-cache');

    const swRes = await handleProxyRequest(
      new Request('https://runcindy.com/sw.js'),
      { ASSETS: { fetch: assetsFetch } },
    );
    expect(swRes.headers.get('content-type')).toBe('application/javascript; charset=utf-8');
    expect(swRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
    expect(swRes.headers.get('service-worker-allowed')).toBe('/');
  });

  // Basis: Proxying Agent-Net binary media PUTs through the Cloudflare Worker must wrap
  // fixed-length request bodies in FixedLengthStream so Workers emits a real Content-Length
  // upstream (manually setting RequestInit Content-Length is ignored by Cloudflare Workers),
  // while skipping FixedLengthStream for GET, malformed length, or content-encoded bodies.
  // Coverage gap: prior proxy tests only checked GET header forwarding.
  // Minimal failing input: PUT /proxy/cn/agent-net/api/agent-net/media/:id?offset=0 with Content-Length.
  // Tier: unit
  it('wraps fixed-length proxied bodies in FixedLengthStream and skips GET, malformed, or encoded bodies', async () => {
    const fixedLengths: number[] = [];
    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(length: number) {
        super();
        fixedLengths.push(length);
      }
    }
    const g = globalThis as unknown as { FixedLengthStream?: unknown };
    const originalFixedLengthStream = g.FixedLengthStream;
    g.FixedLengthStream = FakeFixedLengthStream;

    const seen: Array<{ method: string; bodyBytes: number | null }> = [];
    const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      let bodyBytes: number | null = null;
      if (init?.body instanceof Uint8Array) {
        bodyBytes = init.body.byteLength;
      } else if (init?.body) {
        bodyBytes = (await new Response(init.body).arrayBuffer()).byteLength;
      }
      seen.push({ method: init?.method ?? 'GET', bodyBytes });
      return new Response(JSON.stringify({ received: bodyBytes ?? 0, complete: true }), { status: 200 });
    });

    try {
      await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/agent-net/api/agent-net/media/abc?offset=0', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'AgentNet sig',
            'content-type': 'application/octet-stream',
            'content-length': '5',
            'x-agent-net-content-sha256': 'hash',
          },
          body: new Uint8Array([1, 2, 3, 4, 5]),
        }),
        {},
        upstream as typeof fetch,
      );

      await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/agent-net/api/agent-net/media/abc?offset=0', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'AgentNet sig',
            'content-type': 'application/octet-stream',
            'content-length': '5',
            'content-encoding': 'gzip',
          },
          body: new Uint8Array([1, 2, 3, 4, 5]),
        }),
        {},
        upstream as typeof fetch,
      );

      await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/agent-net/api/agent-net/media/abc?offset=0', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'AgentNet sig',
            'content-type': 'application/octet-stream',
            'content-length': 'not-a-number',
          },
          body: new Uint8Array([1, 2, 3, 4, 5]),
        }),
        {},
        upstream as typeof fetch,
      );

      await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/agent-net/api/agent-net/directory', {
          method: 'GET',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'AgentNet sig',
            'content-length': '0',
          },
        }),
        {},
        upstream as typeof fetch,
      );

      expect(fixedLengths).toEqual([5]);
      expect(seen).toEqual([
        { method: 'PUT', bodyBytes: 5 },
        { method: 'PUT', bodyBytes: 5 },
        { method: 'PUT', bodyBytes: 5 },
        { method: 'GET', bodyBytes: null },
      ]);
    } finally {
      if (originalFixedLengthStream === undefined) {
        delete g.FixedLengthStream;
      } else {
        g.FixedLengthStream = originalFixedLengthStream;
      }
    }
  });

  it('ingests authenticated web diagnostics into R2 as scrubbed NDJSON and caches /api/me', async () => {
    const stored = new Map<string, { value: string; customMetadata?: Record<string, string> }>();
    const bucket: DiagnosticsR2Bucket = {
      put: vi.fn(async (key, value, options) => {
        stored.set(key, { value: String(value), customMetadata: options?.customMetadata });
      }),
    };
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('https://auth.cindy.com.cn/api/me');
      return new Response(JSON.stringify({ passportId: 'pp_xdanger_01' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 5 });

    const makeReq = () =>
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer valid-access-token',
          'content-type': 'application/json',
          'cf-ray': 'ray-123',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'cn',
          clientSessionId: 'tab-abc123',
          buildVersion: '20261201-test',
          userAgent: 'Mozilla/5.0 Test',
          locale: 'zh-CN',
          online: true,
          sentAt: 1700000000000,
          events: [
            {
              ts: 1700000000000,
              level: 'error',
              category: 'runtime-error',
              code: 'WINDOW_ERROR',
              message: 'Failed with Bearer leaked-token-99999999, sk-live-secret-1234567890, and {\\"access_token\\":\\"escaped_worker_secret_123\\"}',
              route: '/threads/:id',
              runnerId: 'dev_mac_01',
              meta: { repeatCount: 2, ok: false },
            },
          ],
        }),
      });

    const first = await handleProxyRequest(
      makeReq(),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
      undefined,
      limiter,
    );
    expect(first.status).toBe(202);
    const firstJson = (await first.json()) as { ok: boolean; stored: number; batchId: string };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.stored).toBe(1);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(stored.size).toBe(1);

    const [[key, obj]] = [...stored.entries()];
    expect(key).toMatch(/^v1\/\d{4}-\d{2}-\d{2}\/cn\/pp_xdanger_01\/\d+-[a-z0-9]+\.ndjson$/);
    expect(obj.customMetadata).toMatchObject({
      accountId: 'pp_xdanger_01',
      region: 'cn',
      buildVersion: '20261201-test',
      eventCount: '1',
      errorCount: '1',
    });
    const parsedLine = JSON.parse(obj.value.trim()) as Record<string, unknown>;
    expect(parsedLine.accountId).toBe('pp_xdanger_01');
    expect(parsedLine.cfRay).toBe('ray-123');
    expect(parsedLine.runnerId).toBe('dev_mac_01');
    expect(String(parsedLine.message)).not.toContain('leaked-token-99999999');
    expect(String(parsedLine.message)).not.toContain('sk-live-secret-1234567890');
    expect(String(parsedLine.message)).not.toContain('escaped_worker_secret_123');

    // Second batch with the same token hits the account cache instead of calling /api/me again.
    const second = await handleProxyRequest(
      makeReq(),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
      undefined,
      limiter,
    );
    expect(second.status).toBe(202);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(stored.size).toBe(2);
  });

  it('rejects diagnostics requests that fail auth, storage, size, schema, or rate-limit guards', async () => {
    const bucket: DiagnosticsR2Bucket = { put: vi.fn(async () => undefined) };
    const upstream = vi.fn(async () => new Response(JSON.stringify({ passportId: 'pp_user_2' }), { status: 200 }));

    // Unconfigured bucket -> 503
    const noBucket = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok' },
        body: '{}',
      }),
      {},
      upstream as typeof fetch,
    );
    expect(noBucket.status).toBe(503);

    // Missing auth -> 401
    const noAuth = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com' },
        body: '{}',
      }),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
    );
    expect(noAuth.status).toBe(401);

    // Oversized body (> 32 KiB) -> 413
    const oversized = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok' },
        body: 'x'.repeat(33 * 1024),
      }),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
    );
    expect(oversized.status).toBe(413);

    // Invalid schema -> 400
    const badSchema = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok' },
        body: JSON.stringify({ schemaVersion: 1, region: 'cn', events: [] }),
      }),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
    );
    expect(badSchema.status).toBe(400);

    // Rate limit -> 429
    const tightLimiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 1 });
    const makeValid = () =>
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-rate' },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'global',
          events: [{ level: 'warn', category: 'transport-issue', message: 'Controller issue: OFFLINE' }],
        }),
      });
    const okRes = await handleProxyRequest(
      makeValid(),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
      undefined,
      tightLimiter,
    );
    expect(okRes.status).toBe(202);
    const limitedRes = await handleProxyRequest(
      makeValid(),
      { DIAGNOSTICS_BUCKET: bucket },
      upstream as typeof fetch,
      undefined,
      tightLimiter,
    );
    expect(limitedRes.status).toBe(429);
    expect(bucket.put).toHaveBeenCalledTimes(1);

    // Unverified admission rate limit bounds /api/me calls independently of distinct tokens from same IP.
    const unverifiedLimiter = createDiagnosticsIngestLimiter({ maxUnverifiedPerWindow: 1 });
    const invalidUpstream = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    const makeUnverified = (tok: string) =>
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: `Bearer ${tok}`,
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'global',
          events: [{ level: 'error', category: 'runtime-error', message: 'boom' }],
        }),
      });
    const probe1 = await handleProxyRequest(
      makeUnverified('fake-token-a'),
      { DIAGNOSTICS_BUCKET: bucket },
      invalidUpstream as typeof fetch,
      undefined,
      unverifiedLimiter,
    );
    expect(probe1.status).toBe(401);
    const probe2 = await handleProxyRequest(
      makeUnverified('fake-token-b'),
      { DIAGNOSTICS_BUCKET: bucket },
      invalidUpstream as typeof fetch,
      undefined,
      unverifiedLimiter,
    );
    expect(probe2.status).toBe(429);
    expect(invalidUpstream).toHaveBeenCalledTimes(1);

    // Expired JWT is rejected before consulting cache or /api/me, and out-of-range timestamps clamp to now.
    const encodeSeg = (obj: unknown) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const expiredJwt = `${encodeSeg({ alg: 'HS256' })}.${encodeSeg({ exp: 1000 })}.sig`;
    const expiredRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', authorization: `Bearer ${expiredJwt}` },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'cn',
          events: [{ ts: 9e18, level: 'error', category: 'runtime-error', message: 'bad ts' }],
        }),
      }),
      { DIAGNOSTICS_BUCKET: bucket },
      invalidUpstream as typeof fetch,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(expiredRes.status).toBe(401);
  });
});
