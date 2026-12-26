import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { renderHeadersFile } from '../web/deploymentConfig.ts';
import { resolveDeployment } from './deployment.ts';
import { buildDocumentCsp } from './http.ts';
import { createFakeDoNamespace } from './draftSyncTestHarness.ts';
import {
  createDiagnosticsIngestLimiter,
  createTurnCredentialLimiter,
  handleProxyRequest,
  type DiagnosticsR2Bucket,
  type DraftsR2Bucket,
  type DraftsR2Object,
} from './index.ts';

const DEPLOYMENT_VARS = {
  PUBLIC_ORIGIN: 'https://runcindy.com',
  SANDBOX_ORIGIN: 'https://sandbox.runcindy.com',
};

describe('Nara Cloudflare Worker thin edge proxy', () => {
  it('returns health check without touching upstream', async () => {
    const upstream = vi.fn();
    const res = await handleProxyRequest(new Request('https://runcindy.com/proxy/health'), DEPLOYMENT_VARS, upstream);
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
    const data = (await res.json()) as {
      iceServers: Array<{ urls: string[] }>;
      ttlSeconds?: number;
      retryAfterSeconds?: number;
      degraded?: boolean;
      degradedReason?: string;
    };
    expect(data.degraded).toBe(true);
    expect(data.ttlSeconds).toBe(300);
    expect(data.retryAfterSeconds).toBe(60);
    expect(data.degradedReason).toBe('cf-turn-unavailable');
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
    expect(
      (await degraded.json()) as {
        degraded?: boolean;
        degradedReason?: string;
        ttlSeconds?: number;
        retryAfterSeconds?: number;
      },
    ).toMatchObject({
      degraded: true,
      degradedReason: 'auth-missing-identity',
      ttlSeconds: 300,
      retryAfterSeconds: 60,
    });
    expect(missingIdUpstream).toHaveBeenCalledTimes(1);
  });

  it('enforces no-cache headers on /version.json, /announcements.json, and /announcements/<locale>.json asset responses', async () => {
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
      { ...DEPLOYMENT_VARS, ASSETS: { fetch: assetsFetch } },
    );
    expect(versionRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');

    const announcementsRes = await handleProxyRequest(
      new Request('https://runcindy.com/announcements.json'),
      { ...DEPLOYMENT_VARS, ASSETS: { fetch: assetsFetch } },
    );
    expect(announcementsRes.headers.get('cache-control')).toBe('no-cache, must-revalidate');

    const localizedAnnouncementsRes = await handleProxyRequest(
      new Request('https://runcindy.com/announcements/zh-CN.json'),
      { ...DEPLOYMENT_VARS, ASSETS: { fetch: assetsFetch } },
    );
    expect(localizedAnnouncementsRes.headers.get('cache-control')).toBe('no-cache, must-revalidate');

    const privateUseLocaleRes = await handleProxyRequest(
      new Request('https://runcindy.com/announcements/zh-Hant-x-lzh.json'),
      { ...DEPLOYMENT_VARS, ASSETS: { fetch: assetsFetch } },
    );
    expect(privateUseLocaleRes.headers.get('cache-control')).toBe('no-cache, must-revalidate');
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
      { ...DEPLOYMENT_VARS, ASSETS: { fetch: assetsFetch } },
    );
    expect(manifestRes.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    expect(manifestRes.headers.get('cache-control')).toBe('no-cache');

    const swRes = await handleProxyRequest(
      new Request('https://runcindy.com/sw.js'),
      { ...DEPLOYMENT_VARS, ASSETS: { fetch: assetsFetch } },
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
      return new Response(JSON.stringify({ passportId: 'pp_example_01' }), {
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
    expect(key).toMatch(/^v1\/\d{4}-\d{2}-\d{2}\/cn\/pp_example_01\/\d+-[a-z0-9]+\.ndjson$/);
    expect(obj.customMetadata).toMatchObject({
      accountId: 'pp_example_01',
      region: 'cn',
      buildVersion: '20261201-test',
      eventCount: '1',
      errorCount: '1',
    });
    const parsedLine = JSON.parse(obj.value.trim()) as Record<string, unknown>;
    expect(parsedLine.accountId).toBe('pp_example_01');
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

  // Basis: Cross-browser new-thread draft + attachment R2 storage API (`/proxy/drafts/new-thread`).
  // Coverage gap: New Worker routes for R2 draft metadata CRUD, binary blob streaming, optimistic concurrency (409),
  //               orphan blob cleanup, tombstone deletion, and per-account isolation had no test coverage.
  // Minimal failing input: PUT draft + blob under user A, conflict on stale expectedServerRev, DELETE tombstone, and
  //                        cross-account GET isolation check.
  // Tier: unit (in-memory DraftsR2Bucket fake).
  it('stores, serves, reconciles conflicts, cleans up blobs, and isolates per-account new-thread drafts in R2', async () => {
    const store = new Map<
      string,
      {
        bytes: Uint8Array;
        etag: string;
        httpMetadata?: { contentType?: string };
        customMetadata?: Record<string, string>;
      }
    >();
    let etagSeq = 1;
    const bucket: DraftsR2Bucket = {
      async list(options) {
        const prefix = options?.prefix ?? '';
        const objects: Array<{ key: string; size: number }> = [];
        for (const [k, v] of store.entries()) {
          if (k.startsWith(prefix)) {
            objects.push({ key: k, size: v.bytes.byteLength });
          }
        }
        return { objects, truncated: false };
      },
      async get(key: string): Promise<DraftsR2Object | null> {
        const entry = store.get(key);
        if (!entry) return null;
        const copy = new Uint8Array(entry.bytes);
        return {
          size: copy.byteLength,
          etag: entry.etag,
          httpMetadata: entry.httpMetadata,
          customMetadata: entry.customMetadata,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(copy);
              controller.close();
            },
          }),
          async text() {
            return new TextDecoder().decode(copy);
          },
        };
      },
      async head(key: string) {
        const entry = store.get(key);
        if (!entry) return null;
        return { size: entry.bytes.byteLength, etag: entry.etag };
      },
      async put(key, value, options) {
        const existing = store.get(key);
        if (options?.onlyIf?.etagMatches !== undefined) {
          if (!existing || existing.etag !== options.onlyIf.etagMatches) {
            return null;
          }
        }
        if (options?.onlyIf?.etagDoesNotMatch === '*') {
          if (existing) {
            return null;
          }
        }
        let bytes: Uint8Array;
        if (typeof value === 'string') {
          bytes = new TextEncoder().encode(value);
        } else if (value instanceof Uint8Array) {
          bytes = new Uint8Array(value);
        } else if (ArrayBuffer.isView(value)) {
          bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        } else if (value instanceof ArrayBuffer) {
          bytes = new Uint8Array(value);
        } else {
          bytes = new Uint8Array(await new Response(value).arrayBuffer());
        }
        const etag = `etag-${etagSeq++}`;
        store.set(key, {
          bytes,
          etag,
          httpMetadata: options?.httpMetadata,
          customMetadata: options?.customMetadata,
        });
        return { etag };
      },
      async delete(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) store.delete(k);
      },
    };

    const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer tok-alice') {
        return new Response(
          JSON.stringify({ passportId: 'passport-shared', membership: { id: 'user-alice' } }),
          { status: 200 },
        );
      }
      if (auth === 'Bearer tok-alice-org') {
        return new Response(
          JSON.stringify({
            passportId: 'passport-shared',
            membership: { id: 'user-alice-org', orgId: 'org-9' },
          }),
          { status: 200 },
        );
      }
      if (auth === 'Bearer tok-bob') {
        return new Response(
          JSON.stringify({ passportId: 'passport-bob', membership: { id: 'user-bob' } }),
          { status: 200 },
        );
      }
      return new Response('Unauthorized', { status: 401 });
    });

    let draftNow = Date.now();
    const doEnv = createFakeDoNamespace(bucket, { now: () => draftNow });
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const call = async (req: Request) => {
      const res = await handleProxyRequest(
        req,
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: doEnv.namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      await doEnv.drainAll();
      return res;
    };

    // 1. Initial GET returns null draft
    const initialRes = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(initialRes.status).toBe(200);
    expect(await initialRes.json()).toEqual({ draft: null });

    // 2. Upload two attachment blobs and save draft metadata
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const putBlob1 = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_blob0001?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'image/png',
        },
        body: pngBytes,
      }),
    );
    expect(putBlob1.status).toBe(200);

    const putBlob2 = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_blob0002?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'text/plain',
        },
        body: new TextEncoder().encode('notes'),
      }),
    );
    expect(putBlob2.status).toBe(200);

    const putDraft1 = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Draft prompt',
          executorId: 'dev-1',
          workingDir: '/repo/cindy',
          modelSelection: { itemId: 'claude-sonnet', harness: 'claude-code', effort: 'high', speed: false },
          attachments: [
            { blobId: 'nd_blob0001', name: 'shot.png', size: 8, mimeType: 'image/png', category: 'image', cloudStored: true },
            { blobId: 'nd_blob0002', name: 'notes.txt', size: 5, mimeType: 'text/plain', category: 'text', cloudStored: true },
          ],
          updatedAt: Date.now(),
          expectedServerRev: 0,
        }),
      }),
    );
    expect(putDraft1.status).toBe(200);
    const putDraft1Json = (await putDraft1.json()) as { ok: boolean; draft: { serverRev: number; prompt: string } };
    expect(putDraft1Json.draft.serverRev).toBe(1);
    expect(putDraft1Json.draft.prompt).toBe('Draft prompt');

    // 3. Download blob verifies headers & bytes, while another account (Bob) is isolated and cannot read Alice's blob or draft
    const getBlob1 = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_blob0001?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(getBlob1.status).toBe(200);
    expect(getBlob1.headers.get('content-type')).toBe('image/png');
    expect(getBlob1.headers.get('x-content-type-options')).toBe('nosniff');
    expect(getBlob1.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await getBlob1.arrayBuffer())).toEqual(pngBytes);

    const bobDraft = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-bob' },
      }),
    );
    expect(await bobDraft.json()).toEqual({ draft: null });
    const bobBlob = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_blob0001?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-bob' },
      }),
    );
    expect(bobBlob.status).toBe(404);

    // 3b. Same passport under a different organization membership is isolated from personal drafts
    const aliceOrgDraft = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice-org' },
      }),
    );
    expect(await aliceOrgDraft.json()).toEqual({ draft: null });

    // 4. Stale expectedServerRev (and DELETE with expectedServerRev=0 against serverRev=1) return 409 Conflict
    const unseenDel = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global&expectedServerRev=0', {
        method: 'DELETE',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(unseenDel.status).toBe(409);
    expect(store.has('v1/global/user-alice/blobs/nd_blob0001')).toBe(true);

    // Direct DELETE /blobs/:id refuses with 409 while still referenced by the committed draft
    const refBlobDel = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_blob0001?region=global', {
        method: 'DELETE',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(refBlobDel.status).toBe(409);
    expect(store.has('v1/global/user-alice/blobs/nd_blob0001')).toBe(true);

    const stalePut = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Stale overwrite',
          executorId: 'dev-1',
          workingDir: '',
          modelSelection: null,
          attachments: [],
          updatedAt: Date.now(),
          expectedServerRev: 0,
        }),
      }),
    );
    expect(stalePut.status).toBe(409);

    // 5. Updating draft with nd_blob0002 removed cleans up nd_blob0002 from R2 immediately
    const putDraft2 = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Draft prompt v2',
          executorId: 'dev-1',
          workingDir: '/repo/cindy',
          modelSelection: null,
          attachments: [
            { blobId: 'nd_blob0001', name: 'shot.png', size: 8, mimeType: 'image/png', category: 'image', cloudStored: true },
          ],
          updatedAt: Date.now(),
          expectedServerRev: 1,
        }),
      }),
    );
    expect(putDraft2.status).toBe(200);
    expect(store.has('v1/global/user-alice/blobs/nd_blob0002')).toBe(false);
    expect(store.has('v1/global/user-alice/blobs/nd_blob0001')).toBe(true);

    // 6. DELETE with stale expectedServerRev returns 409; matching expectedServerRev deletes remaining blobs and writes tombstone
    const staleDel = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global&expectedServerRev=1', {
        method: 'DELETE',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(staleDel.status).toBe(409);

    const okDel = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global&expectedServerRev=2', {
        method: 'DELETE',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(okDel.status).toBe(200);
    const delJson = (await okDel.json()) as { draft: { cleared: boolean; serverRev: number } };
    expect(delJson.draft.cleared).toBe(true);
    expect(delJson.draft.serverRev).toBe(3);
    expect(store.has('v1/global/user-alice/blobs/nd_blob0001')).toBe(false);

    // 7. Rejects invalid blobId traversal, empty blob, cross-site request, and unconfigured bucket
    const badId = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/..%2Fevil?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(badId.status).toBe(400);

    const emptyBlob = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_empty001?region=global', {
        method: 'PUT',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
        body: new Uint8Array(0),
      }),
    );
    expect(emptyBlob.status).toBe(400);

    const crossSite = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'GET',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'cross-site',
          authorization: 'Bearer tok-alice',
        },
      }),
    );
    expect(crossSite.status).toBe(403);

    const unconfigured = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
      {},
      upstream as typeof fetch,
    );
    expect(unconfigured.status).toBe(503);

    const missingHub = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
      { DRAFTS_BUCKET: bucket },
      upstream as typeof fetch,
      undefined,
      undefined,
      limiter,
    );
    expect(missingHub.status).toBe(503);

    const missingHubBlobDelete = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/blobs/nd_blob0001?region=global', {
        method: 'DELETE',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
      { DRAFTS_BUCKET: bucket },
      upstream as typeof fetch,
      undefined,
      undefined,
      limiter,
    );
    expect(missingHubBlobDelete.status).toBe(503);

    // 9. Per-account 50 MiB stored-blob quota is enforced directly on blob PUT against stored R2 objects
    //    even without saving draft metadata first.
    const quotaBucket: DraftsR2Bucket = {
      async list() {
        return {
          objects: [
            { key: 'v1/global/user-alice/blobs/nd_existing1', size: 25 * 1024 * 1024 },
            { key: 'v1/global/user-alice/blobs/nd_existing2', size: 25 * 1024 * 1024 },
          ],
          truncated: false,
        };
      },
      get: bucket.get,
      put: bucket.put,
      delete: bucket.delete,
    };
    const overQuotaBlob = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/new-thread/blobs/nd_thirdblob?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
      { DRAFTS_BUCKET: quotaBucket },
      upstream as typeof fetch,
      undefined,
      undefined,
      limiter,
    );
    expect(overQuotaBlob.status).toBe(413);

    // 10. PUT metadata clears `cloudStored` if an attachment's R2 blob is missing/expired, and mints
    //     a fresh `incarnationId` when the metadata object is recreated after expiry.
    const expiredBlobPut = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'With expired blob',
          executorId: 'dev-1',
          workingDir: '',
          modelSelection: null,
          attachments: [
            {
              blobId: 'nd_missing_blob_1',
              name: 'gone.png',
              size: 123,
              mimeType: 'image/png',
              category: 'image',
              cloudStored: true,
            },
          ],
          updatedAt: Date.now(),
          force: true,
        }),
      }),
    );
    expect(expiredBlobPut.status).toBe(200);
    const expiredBody = (await expiredBlobPut.json()) as {
      draft: { incarnationId?: string; attachments: Array<{ cloudStored: boolean }> };
    };
    expect(expiredBody.draft.attachments[0]?.cloudStored).toBe(false);
    const firstIncarnation = expiredBody.draft.incarnationId;
    expect(typeof firstIncarnation).toBe('string');

    draftNow += 8 * 24 * 60 * 60 * 1000;
    const reincarnatedPut = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'After expiry',
          executorId: 'dev-1',
          workingDir: '',
          modelSelection: null,
          attachments: [],
          updatedAt: draftNow,
          expectedServerRev: 0,
        }),
      }),
    );
    expect(reincarnatedPut.status).toBe(200);
    const reincarnatedBody = (await reincarnatedPut.json()) as {
      draft: { serverRev: number; incarnationId?: string; permissionMode?: string };
    };
    expect(reincarnatedBody.draft.serverRev).toBe(1);
    expect(reincarnatedBody.draft.incarnationId).not.toBe(firstIncarnation);

    const withPermPut = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'With explicit ask',
          executorId: 'dev-1',
          workingDir: '/work/repo',
          modelSelection: null,
          permissionMode: 'ask',
          attachments: [],
          updatedAt: draftNow + 100,
          expectedServerRev: 1,
        }),
      }),
    );
    expect(withPermPut.status).toBe(200);
    expect(((await withPermPut.json()) as { draft: { permissionMode?: string } }).draft.permissionMode).toBe('ask');

    const legacyOmitPut = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Legacy client text edit',
          executorId: 'dev-1',
          workingDir: '/work/repo',
          modelSelection: null,
          attachments: [],
          updatedAt: draftNow + 200,
          expectedServerRev: 2,
        }),
      }),
    );
    expect(legacyOmitPut.status).toBe(200);
    expect(((await legacyOmitPut.json()) as { draft: { permissionMode?: string } }).draft.permissionMode).toBe('ask');

    const explicitResetPut = await call(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'New client explicit reset',
          executorId: 'dev-1',
          workingDir: '/work/repo',
          modelSelection: null,
          permissionMode: null,
          attachments: [],
          updatedAt: draftNow + 300,
          expectedServerRev: 3,
        }),
      }),
    );
    expect(explicitResetPut.status).toBe(200);
    expect(
      ((await explicitResetPut.json()) as { draft: { permissionMode?: string } }).draft.permissionMode,
    ).toBeUndefined();
  });

  // Production entry: handleProxyRequest() for /proxy/* routes with env.ASSETS serving /version.json.
  // Observable behavior: attaches cached `x-nara-version` on HTTP /proxy/* responses (preserving set-cookie),
  // skips WebSocket upgrade requests, and caches /version.json reads per ASSETS binding.
  // Coverage gap: Existing worker tests did not exercise passive version header attachment.
  // Minimal failing input: Two /proxy/* HTTP requests + one WS upgrade with ASSETS serving /version.json.
  // Tier: unit
  it('attaches cached x-nara-version header on non-WS /proxy/* responses and preserves set-cookie', async () => {
    let versionReads = 0;
    const assets = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (u.pathname === '/version.json') {
          versionReads += 1;
          return new Response(JSON.stringify({ version: 'abc1234567-1796000000000' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      }),
    };

    const pendingWaitUntil: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pendingWaitUntil.push(p) };

    const health1 = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/health'),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
      undefined,
      undefined,
      undefined,
      undefined,
      ctx,
    );
    expect(health1.status).toBe(200);
    await Promise.all(pendingWaitUntil);

    const ticketRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ authorization: 'Bearer tok-1', service: 'device-link' }),
      }),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
    );
    expect(ticketRes.status).toBe(200);
    expect(ticketRes.headers.get('x-nara-version')).toBe('abc1234567-1796000000000');
    expect(ticketRes.headers.get('set-cookie')).toContain('__Host-nara_wst_');
    // Cached after first read for this ASSETS binding
    expect(versionReads).toBe(1);

    // Slow / hanging /version.json lookup must never block a completed /proxy/* response
    const hangingAssets = {
      fetch: vi.fn(() => new Promise<Response>(() => {})),
    };
    const fastRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/health'),
      { ...DEPLOYMENT_VARS, ASSETS: hangingAssets },
    );
    expect(fastRes.status).toBe(200);
    expect(fastRes.headers.get('x-nara-version')).toBeNull();

    // WebSocket upgrade requests must pass through without cloning/wrapping the response
    const wsUpstream = vi.fn(async () => new Response(null, { status: 200 }));
    await handleProxyRequest(
      new Request('https://runcindy.com/proxy/global/device-link/api/device-link/ws', {
        method: 'GET',
        headers: {
          origin: 'https://runcindy.com',
          upgrade: 'websocket',
          cookie: '__Host-nara_ws_ticket=QmVhcmVyIHRvay0x',
        },
      }),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
      wsUpstream as unknown as typeof fetch,
    );
    expect(versionReads).toBe(1);

    // Missing hashed assets under /assets/* that trigger SPA HTML fallback must return 404
    const spaFallbackAssets = {
      fetch: vi.fn(async () =>
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
    };
    const staleWasm = await handleProxyRequest(
      new Request('https://runcindy.com/assets/core-stale123456.wasm'),
      { ...DEPLOYMENT_VARS, ASSETS: spaFallbackAssets },
    );
    expect(staleWasm.status).toBe(404);
    expect(staleWasm.headers.get('cache-control')).toBe('no-store');
  });

  // Production entry: handleProxyRequest() for non-/proxy/* routes under `not_found_handling: "none"`.
  // Observable behavior: serves `/` SPA HTML (cache-control: no-cache) for client routes like
  // `/threads/:id`, while returning uncached 404 (never SPA HTML) for missing `/assets/*`,
  // `/announcements/*`, and static file extensions.
  // Coverage gap: Prior worker tests relied on `not_found_handling: "single-page-application"`,
  // where Cloudflare Assets bypassed the Worker and stamped `200 text/html` with 1-year `immutable`.
  // Minimal failing input: `env.ASSETS` returning 404 for `/assets/missing.js`, `/announcements/xx.json`,
  // and `/threads/t-1`, while serving `200 text/html` for `/`.
  // Tier: unit
  it('returns uncached 404 for missing static assets and falls back to / for SPA routes', async () => {
    const assets = {
      fetch: vi.fn(async (req: Request) => {
        const u = new URL(req.url);
        if (u.pathname === '/') {
          if (req.headers.get('if-none-match') === '"shell-etag-1"') {
            return new Response(null, {
              status: 304,
              headers: { etag: '"shell-etag-1"' },
            });
          }
          return new Response('<!doctype html><div id="root"></div>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'public, max-age=0, must-revalidate',
              etag: '"shell-etag-1"',
            },
          });
        }
        return new Response('Not found', { status: 404 });
      }),
    };

    for (const missingPath of [
      '/assets/index-stale123.js',
      '/assets/ui-stale123.css',
      '/announcements/missing.json',
      '/missing-root-file.js',
    ]) {
      const res = await handleProxyRequest(
        new Request(`https://runcindy.com${missingPath}`),
        { ...DEPLOYMENT_VARS, ASSETS: assets },
      );
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }

    const spaRoute = await handleProxyRequest(
      new Request('https://runcindy.com/threads/exec-1/session-2'),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
    );
    expect(spaRoute.status).toBe(200);
    expect(spaRoute.headers.get('content-type')).toContain('text/html');
    expect(spaRoute.headers.get('cache-control')).toBe('no-cache');
    expect(await spaRoute.text()).toContain('<div id="root"></div>');

    const conditionalSpa = await handleProxyRequest(
      new Request('https://runcindy.com/threads/exec-1/session-2', {
        headers: { 'if-none-match': '"shell-etag-1"' },
      }),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
    );
    expect(conditionalSpa.status).toBe(304);
    expect(conditionalSpa.headers.get('cache-control')).toBe('no-cache');

    const headRoute = await handleProxyRequest(
      new Request('https://runcindy.com/settings/sync', { method: 'HEAD' }),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
    );
    expect(headRoute.status).toBe(200);
    expect(headRoute.headers.get('cache-control')).toBe('no-cache');

    const postMissing = await handleProxyRequest(
      new Request('https://runcindy.com/threads/exec-1', { method: 'POST' }),
      { ...DEPLOYMENT_VARS, ASSETS: assets },
    );
    expect(postMissing.status).toBe(404);
    expect(postMissing.headers.get('cache-control')).toBe('no-store');
  });

  it('streams legacy Device-Link media uploads through presign-put + OSS PUT via FixedLengthStream without leaking credentials', async () => {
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

    const calls: Array<{
      url: string;
      method: string;
      auth: string | null;
      cookie: string | null;
      contentType: string | null;
      acl: string | null;
      redirect: RequestRedirect | undefined;
      bodyText: string;
    }> = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const bodyText = init?.body ? await new Response(init.body).text() : '';
      calls.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization'),
        cookie: headers.get('cookie'),
        contentType: headers.get('content-type'),
        acl: headers.get('x-oss-object-acl'),
        redirect: init?.redirect,
        bodyText,
      });
      if (url === 'https://device-link.cindy.com.cn/api/device-link/media/presign-put') {
        return new Response(
          JSON.stringify({
            putUrl: 'https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/obj-1.las?sig=abc',
            accelerateUrl: 'https://cindy-prod-private.oss-accelerate.aliyuncs.com/dl/obj-1.las?sig=acc',
            key: 'dl/u1/obj-1.las',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 200 });
    });

    try {
      const payload = new Uint8Array([10, 20, 30, 40, 50]);
      const res = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=LAS', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            'sec-fetch-site': 'same-origin',
            authorization: 'Bearer tok-legacy-1',
            cookie: 'session=secret',
            'content-type': 'application/octet-stream',
            'content-length': String(payload.byteLength),
          },
          body: payload,
        }),
        {},
        upstream as typeof fetch,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('x-nara-media-key')).toBe('dl/u1/obj-1.las');
      expect(await res.json()).toEqual({ key: 'dl/u1/obj-1.las' });
      expect(fixedLengths).toEqual([5]);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        url: 'https://device-link.cindy.com.cn/api/device-link/media/presign-put',
        method: 'POST',
        auth: 'Bearer tok-legacy-1',
        contentType: 'application/json',
        redirect: 'manual',
      });
      expect(JSON.parse(calls[0]!.bodyText)).toEqual({
        size: 5,
        contentType: 'application/octet-stream',
        ext: 'las',
      });
      expect(calls[1]).toMatchObject({
        url: 'https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/obj-1.las?sig=abc',
        method: 'PUT',
        auth: null,
        cookie: null,
        contentType: 'application/octet-stream',
        acl: 'private',
        redirect: 'manual',
      });

      const accRes = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=png&route=accelerate', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            'sec-fetch-site': 'same-origin',
            authorization: 'Bearer tok-legacy-1',
            'content-type': 'image/png',
            'content-length': '3',
          },
          body: new Uint8Array([1, 2, 3]),
        }),
        {},
        upstream as typeof fetch,
      );
      expect(accRes.status).toBe(200);
      expect(calls[3]!.url).toBe('https://cindy-prod-private.oss-accelerate.aliyuncs.com/dl/obj-1.las?sig=acc');
      expect(calls[3]!.contentType).toBe('image/png');
    } finally {
      g.FixedLengthStream = originalFixedLengthStream;
    }
  });

  it('rejects invalid legacy media upload requests and blocks SSRF presign URLs with cleanup', async () => {
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/device-link/media/presign-put')) {
        return new Response(
          JSON.stringify({
            putUrl: 'http://127.0.0.1:8080/internal',
            key: 'dl/u1/ssrf-key',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/device-link/media') && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      return new Response('', { status: 500 });
    });

    const badMethod = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload', { method: 'POST' }),
      {},
      upstream as typeof fetch,
    );
    expect(badMethod.status).toBe(405);

    const crossSite = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload', {
        method: 'PUT',
        headers: { 'sec-fetch-site': 'cross-site', authorization: 'Bearer tok', 'content-length': '1' },
        body: new Uint8Array([1]),
      }),
      {},
      upstream as typeof fetch,
    );
    expect(crossSite.status).toBe(403);

    const missingAuth = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload', {
        method: 'PUT',
        headers: { authorization: 'AgentNet sig', 'content-length': '1' },
        body: new Uint8Array([1]),
      }),
      {},
      upstream as typeof fetch,
    );
    expect(missingAuth.status).toBe(401);

    const missingLength = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok' },
        body: new Uint8Array([1]),
      }),
      {},
      upstream as typeof fetch,
    );
    expect(missingLength.status).toBe(411);

    const encodedBody = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '1', 'content-encoding': 'gzip' },
        body: new Uint8Array([1]),
      }),
      {},
      upstream as typeof fetch,
    );
    expect(encodedBody.status).toBe(400);

    const tooLarge = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': String(96 * 1024 * 1024) },
        body: new Uint8Array([1]),
      }),
      {},
      upstream as typeof fetch,
    );
    expect(tooLarge.status).toBe(413);

    const waitUntilPromises: Promise<unknown>[] = [];
    const ssrfRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=bin', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      upstream as typeof fetch,
      undefined,
      undefined,
      undefined,
      { waitUntil: (p) => waitUntilPromises.push(p) },
    );
    expect(ssrfRes.status).toBe(502);
    expect(await ssrfRes.json()).toMatchObject({ code: 'INVALID_PRESIGN_URL', retryable: false });
    await Promise.all(waitUntilPromises);
    expect(upstream).toHaveBeenCalledWith(
      'https://device-link.cindy.com.cn/api/device-link/media',
      expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ key: 'dl/u1/ssrf-key' }) }),
    );

    const arbitraryHostDeletes: string[] = [];
    const arbitraryHostUpstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/device-link/media/presign-put')) {
        return new Response(
          JSON.stringify({
            putUrl: 'https://attacker.example/upload',
            key: 'dl/u1/evil-host',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/device-link/media') && init?.method === 'DELETE') {
        const parsed = JSON.parse(String(init.body ?? '{}')) as { key?: string };
        if (parsed.key) arbitraryHostDeletes.push(parsed.key);
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      return new Response('', { status: 200 });
    });
    const arbitraryHostRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=bin', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      arbitraryHostUpstream as typeof fetch,
    );
    expect(arbitraryHostRes.status).toBe(502);
    expect(await arbitraryHostRes.json()).toMatchObject({ code: 'INVALID_PRESIGN_URL', retryable: false });
    expect(arbitraryHostDeletes).toEqual(['dl/u1/evil-host']);
    expect(arbitraryHostUpstream).not.toHaveBeenCalledWith('https://attacker.example/upload', expect.anything());

    const cnS3Res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=bin', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/device-link/media/presign-put')) {
          return new Response(
            JSON.stringify({
              putUrl: 'https://bucket.s3.us-east-1.amazonaws.com/dl/obj',
              key: 'dl/u1/wrong-region',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/device-link/media') && init?.method === 'DELETE') {
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
        return new Response('', { status: 200 });
      }) as typeof fetch,
    );
    expect(cnS3Res.status).toBe(502);
    expect(await cnS3Res.json()).toMatchObject({ code: 'INVALID_PRESIGN_URL', retryable: false });

    const globalS3Res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/global/device-link/media-upload?ext=png', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/device-link/media/presign-put')) {
          return new Response(
            JSON.stringify({
              putUrl: 'https://cindy-prod.s3.us-east-1.amazonaws.com/dl/obj.png?sig=1',
              key: 'dl/global/obj.png',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('', { status: 200 });
      }) as typeof fetch,
    );
    expect(globalS3Res.status).toBe(200);
    expect(await globalS3Res.json()).toEqual({ key: 'dl/global/obj.png' });

    const oversizedPresignRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=bin', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      vi.fn(async () =>
        new Response('x'.repeat(20 * 1024), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ) as typeof fetch,
    );
    expect(oversizedPresignRes.status).toBe(502);
    expect(await oversizedPresignRes.json()).toMatchObject({ code: 'INVALID_PRESIGN_URL', retryable: false });

    const brokenPresignStreamRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=bin', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      vi.fn(async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('stream reset'));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ) as typeof fetch,
    );
    expect(brokenPresignStreamRes.status).toBe(502);
    expect(await brokenPresignStreamRes.json()).toMatchObject({ code: 'PRESIGN_NETWORK_ERROR', retryable: true });

    const oversizedErrRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=bin', {
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'content-length': '2' },
        body: new Uint8Array([1, 2]),
      }),
      {},
      vi.fn(async () =>
        new Response('e'.repeat(20 * 1024), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      ) as typeof fetch,
    );
    expect(oversizedErrRes.status).toBe(503);
    expect(await oversizedErrRes.json()).toMatchObject({ code: 'HTTP_503', retryable: true });
  });

  it('cleans up presigned legacy OSS objects via waitUntil on OSS rejection, network failure, and presign quota errors', async () => {
    let mode: 'oss-403' | 'oss-429' | 'oss-503' | 'oss-504' | 'oss-throw' | 'presign-quota' | 'presign-401' = 'oss-403';
    const deletedKeys: string[] = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/device-link/media/presign-put')) {
        if (mode === 'presign-quota') {
          return new Response(JSON.stringify({ error: { code: 'MEDIA_QUOTA', message: 'Quota exceeded' } }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '30' },
          });
        }
        if (mode === 'presign-401') {
          return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            putUrl: 'https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/fail.bin?sig=1',
            accelerateUrl: 'https://cindy-prod-private.oss-accelerate.aliyuncs.com/dl/fail.bin?sig=2',
            key: `dl/u1/${mode}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/device-link/media') && init?.method === 'DELETE') {
        const parsed = JSON.parse(String(init.body ?? '{}')) as { key?: string };
        if (parsed.key) deletedKeys.push(parsed.key);
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      if (mode === 'oss-403') return new Response('<Error>Denied</Error>', { status: 403 });
      if (mode === 'oss-429') {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '12' } });
      }
      if (mode === 'oss-503') {
        return new Response('unavailable', { status: 503, headers: { 'retry-after': '15' } });
      }
      if (mode === 'oss-504') return new Response('gateway timeout', { status: 504 });
      throw new TypeError('connection reset');
    });

    const waitUntil = vi.fn();
    const callUpload = () =>
      handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=png', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok',
            'content-type': 'image/png',
            'content-length': '2',
          },
          body: new Uint8Array([7, 8]),
        }),
        {},
        upstream as typeof fetch,
        undefined,
        undefined,
        undefined,
        { waitUntil },
      );

    mode = 'oss-403';
    const res403 = await callUpload();
    expect(res403.status).toBe(502);
    expect(await res403.json()).toMatchObject({
      code: 'OSS_PUT_REJECTED',
      upstreamStatus: 403,
      retryable: false,
      hasAccelerate: true,
    });

    mode = 'oss-429';
    const res429 = await callUpload();
    expect(res429.status).toBe(429);
    expect(res429.headers.get('retry-after')).toBe('12');
    expect(await res429.json()).toMatchObject({
      code: 'OSS_PUT_RATE_LIMITED',
      upstreamStatus: 429,
      retryable: true,
      hasAccelerate: true,
    });

    mode = 'oss-503';
    const res503 = await callUpload();
    expect(res503.status).toBe(502);
    expect(res503.headers.get('retry-after')).toBe('15');
    expect(await res503.json()).toMatchObject({
      code: 'OSS_PUT_UPSTREAM_ERROR',
      upstreamStatus: 503,
      retryable: true,
      hasAccelerate: true,
    });

    mode = 'oss-504';
    const res504 = await callUpload();
    expect(res504.status).toBe(504);
    expect(await res504.json()).toMatchObject({
      code: 'OSS_PUT_TIMEOUT',
      upstreamStatus: 504,
      retryable: true,
      hasAccelerate: true,
    });

    mode = 'oss-throw';
    const resThrow = await callUpload();
    expect(resThrow.status).toBe(502);
    expect(await resThrow.json()).toMatchObject({
      code: 'OSS_PUT_NETWORK_ERROR',
      retryable: true,
      hasAccelerate: true,
    });

    expect(deletedKeys).toEqual(['dl/u1/oss-403', 'dl/u1/oss-429', 'dl/u1/oss-503', 'dl/u1/oss-504', 'dl/u1/oss-throw']);
    expect(waitUntil).toHaveBeenCalledTimes(5);

    mode = 'presign-quota';
    const resQuota = await callUpload();
    expect(resQuota.status).toBe(429);
    expect(resQuota.headers.get('retry-after')).toBe('30');
    expect(await resQuota.json()).toMatchObject({ code: 'MEDIA_QUOTA', retryable: false });

    mode = 'presign-401';
    const res401 = await callUpload();
    expect(res401.status).toBe(401);

    const uncleanedRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/media-upload?ext=png', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-expiring',
          'content-type': 'image/png',
          'content-length': '2',
        },
        body: new Uint8Array([1, 2]),
      }),
      {},
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/api/device-link/media/presign-put')) {
          return new Response(
            JSON.stringify({
              putUrl: 'https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/stale.png?sig=1',
              key: 'dl/u1/cleanup-401.png',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/api/device-link/media') && init?.method === 'DELETE') {
          return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
        }
        return new Response('unavailable', { status: 503 });
      }) as typeof fetch,
    );
    expect(uncleanedRes.status).toBe(502);
    expect(await uncleanedRes.json()).toMatchObject({
      code: 'OSS_PUT_UPSTREAM_ERROR',
      retryable: true,
      cleanupPendingKey: 'dl/u1/cleanup-401.png',
    });
  });

  it('accepts media-error events in /proxy/diagnostics', async () => {
    const putCalls: Array<{ key: string; body: string }> = [];
    const upstream = vi.fn(async () => new Response(JSON.stringify({ passportId: 'acc-media-1' }), { status: 200 }));
    const res = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer diag-tok-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'cn',
          clientSessionId: 'sess-media',
          buildVersion: 'test-build',
          userAgent: 'Safari',
          locale: 'zh-CN',
          online: true,
          sentAt: Date.now(),
          events: [
            {
              ts: Date.now(),
              level: 'error',
              category: 'media-error',
              code: 'UPLOAD_NETWORK_ERROR',
              message: 'Attachment upload failed (UPLOAD_NETWORK_ERROR)',
              runnerId: 'runner-1',
              meta: { transport: 'legacy-oss', sizeBucket: '10-50MB' },
            },
          ],
        }),
      }),
      {
        DIAGNOSTICS_BUCKET: {
          put: async (key, value) => {
            putCalls.push({ key, body: String(value) });
          },
        },
      },
      upstream as typeof fetch,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(res.status).toBe(202);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]!.body).toContain('"category":"media-error"');
    expect(putCalls[0]!.body).toContain('"code":"UPLOAD_NETWORK_ERROR"');
  });

  it('rejects non-__Host- WebSocket auth cookies and cross-site upgrades on HTTPS while keeping localhost HTTP working', async () => {
    const encodedBearer = Buffer.from('Bearer tossed-token').toString('base64url');
    const encodedService = Buffer.from('Bearer service-token').toString('base64url');
    const encodedLegacy = Buffer.from('Bearer legacy-token').toString('base64url');
    const upstream = vi.fn(async () => new Response(null, { status: 200 }));

    for (const cookie of [
      `nara_wst_abcd1234=${encodedBearer}`,
      `nara_ws_auth_dl=${encodedBearer}`,
      `nara_ws_auth=${encodedBearer}`,
    ]) {
      const res = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/cn/device-link/api/device-link/ws?ws_ticket=abcd1234', {
          headers: { origin: 'https://runcindy.com', upgrade: 'websocket', cookie },
        }),
        {},
        upstream as typeof fetch,
      );
      expect(res.status).toBe(401);
    }
    expect(upstream).not.toHaveBeenCalled();

    const crossSiteWs = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/api/device-link/ws', {
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'cross-site',
          upgrade: 'websocket',
          cookie: `__Host-nara_ws_auth=${encodedLegacy}`,
        },
      }),
      {},
      upstream as typeof fetch,
    );
    expect(crossSiteWs.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();

    const seenAuths: Array<string | null> = [];
    const capturingUpstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenAuths.push(new Headers(init?.headers).get('authorization'));
      return new Response(null, { status: 200 });
    });
    const prefRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/api/device-link/ws', {
        headers: {
          origin: 'https://runcindy.com',
          upgrade: 'websocket',
          cookie: `__Host-nara_ws_auth=${encodedLegacy}; __Host-nara_ws_auth_dl=${encodedService}`,
        },
      }),
      {},
      capturingUpstream as typeof fetch,
    );
    expect(prefRes.status).toBe(200);

    const localRes = await handleProxyRequest(
      new Request('http://127.0.0.1:8787/proxy/cn/device-link/api/device-link/ws?ws_ticket=abcd1234', {
        headers: {
          origin: 'http://127.0.0.1:8787',
          upgrade: 'websocket',
          cookie: `nara_wst_abcd1234=${encodedBearer}`,
        },
      }),
      {},
      capturingUpstream as typeof fetch,
    );
    expect(localRes.status).toBe(200);
    expect(seenAuths).toEqual(['Bearer service-token', 'Bearer tossed-token']);
  });

  it('bounds /proxy/ws-ticket and /proxy/turn-credentials request JSON bodies and rejects unknown ticket services', async () => {
    const oversizedTicket = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', 'content-type': 'application/json' },
        body: JSON.stringify({ authorization: `Bearer ${'a'.repeat(17 * 1024)}` }),
      }),
      {},
    );
    expect(oversizedTicket.status).toBe(413);

    const invalidService = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', 'content-type': 'application/json' },
        body: JSON.stringify({ authorization: 'Bearer tok-1', service: 'unknown-svc' }),
      }),
      {},
    );
    expect(invalidService.status).toBe(400);

    const oversizedTurn = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ region: 'cn', pad: 'x'.repeat(5 * 1024) }),
      }),
      { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' },
      vi.fn() as typeof fetch,
      createTurnCredentialLimiter(),
    );
    expect(oversizedTurn.status).toBe(413);
  });

  it('enforces local JWT expiry, verified account cache, and IP unverified admission limit on /proxy/turn-credentials', async () => {
    const encodeSeg = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const expiredJwt = `${encodeSeg({ alg: 'HS256' })}.${encodeSeg({ exp: 1000 })}.sig`;
    const validJwt = `${encodeSeg({ alg: 'HS256' })}.${encodeSeg({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
    const env = { CF_TURN_TOKEN_ID: 'key-abc', CF_TURN_API_TOKEN: 'secret-tok' };
    let clock = Date.now();
    const limiter = createTurnCredentialLimiter({
      now: () => clock,
      maxUnverifiedPerWindow: 1,
      authCacheTtlMs: 5 * 60 * 1000,
    });

    let meCalls = 0;
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/me')) {
        meCalls += 1;
        const auth = new Headers(init?.headers).get('authorization');
        if (auth === `Bearer ${validJwt}`) {
          return new Response(JSON.stringify({ passportId: 'pp-turn-cache' }), { status: 200 });
        }
        return new Response('unauthorized', { status: 401 });
      }
      return new Response(
        JSON.stringify({ iceServers: [{ urls: ['turns:turn.cloudflare.com:443'] }] }),
        { status: 201 },
      );
    });

    const expiredRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: `Bearer ${expiredJwt}`,
          'cf-connecting-ip': '198.51.100.1',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      env,
      upstream as typeof fetch,
      limiter,
    );
    expect(expiredRes.status).toBe(401);
    expect(meCalls).toBe(0);

    const firstValid = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: `Bearer ${validJwt}`,
          'cf-connecting-ip': '198.51.100.1',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      env,
      upstream as typeof fetch,
      limiter,
    );
    expect(firstValid.status).toBe(200);
    expect(meCalls).toBe(1);

    clock += 10_000;
    const secondValid = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: `Bearer ${validJwt}`,
          'cf-connecting-ip': '198.51.100.1',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      env,
      upstream as typeof fetch,
      limiter,
    );
    expect(secondValid.status).toBe(200);
    expect(meCalls).toBe(1);

    const admissionLimited = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer distinct-unverified-token',
          'cf-connecting-ip': '198.51.100.1',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      env,
      upstream as typeof fetch,
      limiter,
    );
    expect(admissionLimited.status).toBe(429);
    expect(meCalls).toBe(1);
  });

  it('applies baseline security headers and matching CSP across API and HTML responses while omitting HSTS on localhost', async () => {
    const apiRes = await handleProxyRequest(new Request('https://runcindy.com/proxy/health'), DEPLOYMENT_VARS);
    expect(apiRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(apiRes.headers.get('x-frame-options')).toBe('DENY');
    expect(apiRes.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(apiRes.headers.get('permissions-policy')).toBe(
      'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    );
    expect(apiRes.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(apiRes.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");

    const htmlAssets = {
      fetch: vi.fn(async () =>
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
    };
    const htmlRes = await handleProxyRequest(new Request('https://runcindy.com/'), { ...DEPLOYMENT_VARS, ASSETS: htmlAssets });
    const expectedProdCsp = buildDocumentCsp(false, DEPLOYMENT_VARS.SANDBOX_ORIGIN);
    expect(expectedProdCsp).toContain("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' data:");
    expect(expectedProdCsp).toContain("style-src 'self' 'unsafe-inline' data:");
    expect(htmlRes.headers.get('content-security-policy')).toBe(expectedProdCsp);
    expect(htmlRes.headers.get('strict-transport-security')).toBe('max-age=31536000');

    const htmlWithHstsAssets = {
      fetch: vi.fn(async () =>
        new Response('<!doctype html><html></html>', {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'strict-transport-security': 'max-age=31536000',
          },
        }),
      ),
    };
    const localHtmlRes = await handleProxyRequest(new Request('https://127.0.0.1:8787/'), {
      ASSETS: htmlWithHstsAssets,
    });
    expect(localHtmlRes.headers.get('strict-transport-security')).toBeNull();
    expect(localHtmlRes.headers.get('content-security-policy')).toBe(buildDocumentCsp(true, null));

    const headersFilePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web/public/_headers');
    const result = resolveDeployment(DEPLOYMENT_VARS);
    const headersFile = renderHeadersFile(
      fs.readFileSync(headersFilePath, 'utf8'),
      result.ok ? result.deployment : null,
    );
    expect(headersFile).toContain(`Content-Security-Policy: ${expectedProdCsp}`);
    expect(headersFile).toContain('https://runcindy.com/*\n  Strict-Transport-Security: max-age=31536000');
    const wildcardBlock = headersFile.split('\n\n')[0] ?? '';
    expect(wildcardBlock).not.toContain('Strict-Transport-Security');
  });

  it('rejects over-quota draft blob PUT before reading the body stream and preserves repeated upstream headers', async () => {
    let bodyPulled = false;
    let bodyCancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyPulled = true;
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          controller.close();
        },
        cancel() {
          bodyCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const quotaBucket: DraftsR2Bucket = {
      async list() {
        return {
          objects: [{ key: 'v1/global/u-quota/blobs/nd_existing1', size: 50 * 1024 * 1024 }],
          truncated: false,
        };
      },
      async get() {
        return null;
      },
      async put() {
        return null;
      },
      async delete() {},
    };
    const upstream = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/me')) {
        return new Response(JSON.stringify({ passportId: 'p-q', membership: { id: 'u-quota' } }), { status: 200 });
      }
      const headers = new Headers();
      headers.append('vary', 'Origin');
      headers.append('vary', 'Accept-Encoding');
      headers.append('set-cookie', 'drop=me');
      return new Response('ok', { status: 200, headers });
    });

    const blobRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/blobs/nd_newblob1?region=global', {
        method: 'PUT',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-quota' },
        body: stream,
        duplex: 'half',
      } as RequestInit),
      { DRAFTS_BUCKET: quotaBucket },
      upstream as typeof fetch,
      undefined,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(blobRes.status).toBe(413);
    expect(bodyPulled).toBe(false);
    expect(bodyCancelled).toBe(true);

    const fixedLengths: number[] = [];
    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(length: number) {
        super();
        fixedLengths.push(length);
      }
    }
    const g = globalThis as unknown as { FixedLengthStream?: unknown };
    const origFixed = g.FixedLengthStream;
    g.FixedLengthStream = FakeFixedLengthStream;
    const putMock = vi.fn(async (_key: string, value: unknown) => {
      await new Response(value as BodyInit).arrayBuffer();
      return { etag: 'e1' };
    });
    try {
      const streamedPut = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_stream01?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-quota',
            'content-length': '4',
            'content-type': 'image/png',
          },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
        {
          DRAFTS_BUCKET: {
            list: async () => ({ objects: [], truncated: false }),
            get: async () => null,
            put: putMock,
            delete: async () => {},
          },
        },
        upstream as typeof fetch,
        undefined,
        undefined,
        createDiagnosticsIngestLimiter(),
      );
      expect(streamedPut.status).toBe(200);
      expect(fixedLengths).toEqual([4]);
      expect(putMock).toHaveBeenCalledTimes(1);
    } finally {
      g.FixedLengthStream = origFixed;
    }

    const doForwardedBodies: Array<string | null> = [];
    const emptyPutRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
        method: 'PUT',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-quota' },
        body: '',
      }),
      {
        DRAFT_SYNC_HUB: {
          idFromName: (name) => name,
          get: () => ({
            fetch: async (req) => {
              doForwardedBodies.push(await req.text());
              return new Response(JSON.stringify({ error: 'Invalid JSON body' }), { status: 400 });
            },
          }),
        },
      },
      upstream as typeof fetch,
      undefined,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(emptyPutRes.status).toBe(400);
    expect(doForwardedBodies).toEqual(['']);

    const proxyRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/global/auth/api/check', {
        headers: { origin: 'https://runcindy.com' },
      }),
      {},
      upstream as typeof fetch,
    );
    expect(proxyRes.headers.get('vary')).toBe('Origin, Accept-Encoding');
    expect(proxyRes.headers.get('set-cookie')).toBeNull();
    expect(proxyRes.headers.get('cache-control')).toBe('no-store');
  });

  it('reserves concurrent draft blob quota, preserves 503 on storage put failure before stream read, and returns 503 for oversized /api/me responses', async () => {
    const authUpstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p-conc', membership: { id: 'u-conc' } }), { status: 200 }),
    );
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    let releaseFirstPut!: () => void;
    let firstPutStarted!: () => void;
    const firstPutReady = new Promise<void>((resolve) => {
      firstPutStarted = resolve;
    });
    const stored = new Map<string, number>();
    const slowBucket: DraftsR2Bucket = {
      async list() {
        return {
          objects: [...stored.entries()].map(([key, size]) => ({ key, size })),
          truncated: false,
        };
      },
      async get() {
        return null;
      },
      async put(key, value) {
        if (key.endsWith('/nd_slow_blob1')) {
          firstPutStarted();
          await new Promise<void>((resolve) => {
            releaseFirstPut = resolve;
          });
        }
        const buf = await new Response(value as BodyInit).arrayBuffer();
        stored.set(key, buf.byteLength);
        return { etag: 'e1' };
      },
      async delete(keys) {
        for (const k of Array.isArray(keys) ? keys : [keys]) stored.delete(k);
      },
    };

    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(_length: number) {
        super();
      }
    }
    const g = globalThis as unknown as { FixedLengthStream?: unknown };
    const origFixed = g.FixedLengthStream;
    g.FixedLengthStream = FakeFixedLengthStream;
    try {
      const twentyMb = 20 * 1024 * 1024;
      stored.set('v1/global/u-conc/blobs/nd_existing_20m', twentyMb);
      const firstUploadPromise = handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_slow_blob1?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-conc',
            'content-length': String(twentyMb),
          },
          body: new Uint8Array([1, 2, 3]),
        }),
        { DRAFTS_BUCKET: slowBucket },
        authUpstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      await firstPutReady;

      const overlappingUpload = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_fast_blob2?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-conc',
            'content-length': String(twentyMb),
          },
          body: new Uint8Array([4, 5, 6]),
        }),
        { DRAFTS_BUCKET: slowBucket },
        authUpstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      expect(overlappingUpload.status).toBe(413);

      releaseFirstPut();
      const firstUpload = await firstUploadPromise;
      expect(firstUpload.status).toBe(200);

      const storageFailureRes = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_fail_put1?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-conc',
            'content-length': '4',
          },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
        {
          DRAFTS_BUCKET: {
            list: async () => ({ objects: [], truncated: false }),
            get: async () => null,
            put: async () => {
              throw new Error('R2 temporary failure');
            },
            delete: async () => {},
          },
        },
        authUpstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      expect(storageFailureRes.status).toBe(503);
    } finally {
      g.FixedLengthStream = origFixed;
    }

    const oversizedMeUpstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p-big', pad: 'x'.repeat(70 * 1024) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const diagRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-oversized-me',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'cn',
          events: [{ level: 'error', category: 'runtime-error', message: 'boom' }],
        }),
      }),
      { DIAGNOSTICS_BUCKET: { put: async () => {} } },
      oversizedMeUpstream as typeof fetch,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(diagRes.status).toBe(503);
  });

  it('retains a finished upload reservation until older in-flight quota reads settle', async () => {
    const authUpstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p-race', userId: 'u-race' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const twentyMb = 20 * 1024 * 1024;
    const tenMb = 10 * 1024 * 1024;
    const stored = new Map<string, number>([['v1/global/p-race/blobs/nd_base_20m', twentyMb]]);
    let firstListStarted!: () => void;
    const waitFirstListStarted = new Promise<void>((resolve) => {
      firstListStarted = resolve;
    });
    let releaseFirstList!: () => void;
    const waitReleaseFirstList = new Promise<void>((resolve) => {
      releaseFirstList = resolve;
    });
    let listCalls = 0;
    const bucket = {
      list: async (opts?: { prefix?: string }) => {
        listCalls += 1;
        const prefix = opts?.prefix ?? '';
        const snapshot = [...stored.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, size]) => ({ key, size }));
        if (listCalls === 1) {
          firstListStarted();
          await waitReleaseFirstList;
        }
        return { objects: snapshot, truncated: false };
      },
      get: async () => null,
      put: async (key: string, body: unknown, opts?: { customMetadata?: Record<string, string> }) => {
        await new Response(body as BodyInit).arrayBuffer();
        stored.set(key, Number(opts?.customMetadata?.size ?? twentyMb));
      },
      delete: async () => {},
    };
    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(_length: number) {
        super();
      }
    }
    const g = globalThis as unknown as { FixedLengthStream?: unknown };
    const origFixed = g.FixedLengthStream;
    g.FixedLengthStream = FakeFixedLengthStream;
    const limiter = createDiagnosticsIngestLimiter();
    try {
      const slowReaderUploadPromise = handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_race_blob_b?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-race',
            'content-length': String(twentyMb),
          },
          body: new Uint8Array([1, 2, 3]),
        }),
        { DRAFTS_BUCKET: bucket },
        authUpstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      await waitFirstListStarted;

      const fastFinishUpload = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_race_blob_a?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-race',
            'content-length': String(twentyMb),
          },
          body: new Uint8Array([4, 5, 6]),
        }),
        { DRAFTS_BUCKET: bucket },
        authUpstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      expect(fastFinishUpload.status).toBe(200);

      releaseFirstList();
      const slowReaderUpload = await slowReaderUploadPromise;
      expect(slowReaderUpload.status).toBe(413);

      const fittingFollowUp = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/blobs/nd_race_blob_c?region=global', {
          method: 'PUT',
          headers: {
            origin: 'https://runcindy.com',
            authorization: 'Bearer tok-race',
            'content-length': String(tenMb),
          },
          body: new Uint8Array([7, 8, 9]),
        }),
        { DRAFTS_BUCKET: bucket },
        authUpstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      expect(fittingFollowUp.status).toBe(200);
    } finally {
      g.FixedLengthStream = origFixed;
    }
  });

  it('invokes upstreamFetch without an object receiver across turn, diagnostics, and drafts routes', async () => {
    const strictWorkerdFetch = async function (
      this: unknown,
      input: RequestInfo | URL,
    ): Promise<Response> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
      }
      const url = String(input);
      if (url.endsWith('/api/me')) {
        return new Response(
          JSON.stringify({ passportId: 'pp-strict', membership: { id: 'm-strict' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/generate-ice-servers')) {
        return new Response(
          JSON.stringify({
            iceServers: [
              { urls: ['stun:stun.cloudflare.com:3478'] },
              { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
            ],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected url ${url}`);
    };

    const turnRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer strict-tok',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-strict', CF_TURN_API_TOKEN: 'secret-strict' },
      strictWorkerdFetch as typeof fetch,
      createTurnCredentialLimiter(),
    );
    expect(turnRes.status).toBe(200);
    expect(await turnRes.json()).toMatchObject({
      turnConfigured: true,
      ttlSeconds: 3600,
    });

    const diagBucket = { put: vi.fn(async () => {}) };
    const diagRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer strict-tok',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'cn',
          events: [{ level: 'info', category: 'manual-snapshot', message: 'strict receiver ok' }],
        }),
      }),
      { DIAGNOSTICS_BUCKET: diagBucket },
      strictWorkerdFetch as typeof fetch,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(diagRes.status).toBe(202);
    expect(diagBucket.put).toHaveBeenCalledTimes(1);

    const hubFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const draftRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/snapshot?region=cn', {
        method: 'GET',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer strict-tok',
        },
      }),
      {
        DRAFT_SYNC_HUB: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: hubFetch }),
        },
      },
      strictWorkerdFetch as typeof fetch,
      undefined,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(draftRes.status).toBe(200);
    expect(hubFetch).toHaveBeenCalledTimes(1);
  });

  it('distinguishes auth vs cf-turn degradation reasons and refunds failed TURN mint quota', async () => {
    const authDownFetch = vi.fn(async () => new Response('service unavailable', { status: 503 }));
    const authDegradedTurn = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer down-tok',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-down', CF_TURN_API_TOKEN: 'secret-down' },
      authDownFetch as typeof fetch,
      createTurnCredentialLimiter(),
    );
    expect(authDegradedTurn.status).toBe(200);
    expect(await authDegradedTurn.json()).toMatchObject({
      degraded: true,
      degradedReason: 'auth-upstream-unavailable',
      ttlSeconds: 300,
      retryAfterSeconds: 30,
    });
    expect(authDownFetch).toHaveBeenCalledTimes(1);

    let turnAttempts = 0;
    const flakyTurnFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/me')) {
        return new Response(JSON.stringify({ passportId: 'pp-refund' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      turnAttempts += 1;
      if (turnAttempts === 1) {
        return new Response('cf turn down', { status: 502 });
      }
      return new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
          ],
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });
    const singleMintLimiter = createTurnCredentialLimiter({ maxMintsPerWindow: 1 });
    const failedMintRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer refund-tok',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-refund', CF_TURN_API_TOKEN: 'secret-refund' },
      flakyTurnFetch as typeof fetch,
      singleMintLimiter,
    );
    expect(failedMintRes.status).toBe(200);
    expect(await failedMintRes.json()).toMatchObject({
      degraded: true,
      degradedReason: 'cf-turn-unavailable',
      ttlSeconds: 300,
      retryAfterSeconds: 60,
    });
    const recoveredMintRes = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/turn-credentials', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer refund-tok',
        },
        body: JSON.stringify({ region: 'cn' }),
      }),
      { CF_TURN_TOKEN_ID: 'key-refund', CF_TURN_API_TOKEN: 'secret-refund' },
      flakyTurnFetch as typeof fetch,
      singleMintLimiter,
    );
    expect(recoveredMintRes.status).toBe(200);
    expect(await recoveredMintRes.json()).toMatchObject({ turnConfigured: true, ttlSeconds: 3600 });

    const authDownDiag = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/diagnostics', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          authorization: 'Bearer down-tok',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          region: 'cn',
          events: [{ level: 'warn', category: 'transport-issue', message: 'auth outage check' }],
        }),
      }),
      { DIAGNOSTICS_BUCKET: { put: vi.fn(async () => {}) } },
      authDownFetch as typeof fetch,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(authDownDiag.status).toBe(503);
    expect(await authDownDiag.json()).toMatchObject({ code: 'AUTH_UPSTREAM_UNAVAILABLE' });

    const authDownDraft = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/drafts/snapshot?region=cn', {
        method: 'GET',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer down-tok',
        },
      }),
      {
        DRAFT_SYNC_HUB: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: vi.fn() }),
        },
      },
      authDownFetch as typeof fetch,
      undefined,
      undefined,
      createDiagnosticsIngestLimiter(),
    );
    expect(authDownDraft.status).toBe(503);
    expect(await authDownDraft.json()).toMatchObject({ code: 'AUTH_UPSTREAM_UNAVAILABLE' });
  });
});
