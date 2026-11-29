import { describe, expect, it, vi } from 'vitest';
import { handleProxyRequest } from './index.ts';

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

  it('isolates device-link and agent-net ticket cookies so concurrent connects never overwrite each other', async () => {
    const dlTicket = await handleProxyRequest(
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
    const anTicket = await handleProxyRequest(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: {
          origin: 'https://runcindy.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ authorization: 'AgentNet an-sig-456', service: 'agent-net' }),
      }),
      {},
    );

    const dlCookie = (dlTicket.headers.get('set-cookie') ?? '').split(';')[0]!;
    const anCookie = (anTicket.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(dlCookie).toContain('__Host-nara_ws_auth_dl=');
    expect(anCookie).toContain('__Host-nara_ws_auth_an=');

    const combinedCookie = `${dlCookie}; ${anCookie}`;
    const seen: Array<{ url: string; auth: string | null }> = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      return new Response(null, { status: 200 });
    });

    await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/device-link/api/device-link/ws', {
        headers: { origin: 'https://runcindy.com', upgrade: 'websocket', cookie: combinedCookie },
      }),
      {},
      upstream as typeof fetch,
    );
    await handleProxyRequest(
      new Request('https://runcindy.com/proxy/cn/agent-net/api/agent-net/ws', {
        headers: { origin: 'https://runcindy.com', upgrade: 'websocket', cookie: combinedCookie },
      }),
      {},
      upstream as typeof fetch,
    );

    expect(seen).toEqual([
      { url: 'https://device-link.cindy.com.cn/api/device-link/ws', auth: 'Bearer dl-jwt-123' },
      { url: 'https://agent-net.cindy.com.cn/api/agent-net/ws', auth: 'AgentNet an-sig-456' },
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
});
