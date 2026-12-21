/**
 * Verifies browser WebRTC datagram runtime ICE loading, TTL caching, region switch invalidation,
 * and graceful degradation to free Cloudflare STUN.
 * - Tier: unit
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CLOUDFLARE_STUN_SERVERS } from '@cindy/agent-net/portable';
import { diagnosticsReporter } from '../diagnosticsReporter';
import { createBrowserAgentNetRtcRuntime } from './browserRtcRuntime';

const originalRtc = globalThis.RTCPeerConnection;

afterEach(() => {
  if (originalRtc === undefined) {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  } else {
    globalThis.RTCPeerConnection = originalRtc;
  }
});

describe('createBrowserAgentNetRtcRuntime', () => {
  it('returns undefined when RTCPeerConnection is unavailable', () => {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
    const runtime = createBrowserAgentNetRtcRuntime({
      getAccessToken: async () => 'tok',
      getRegion: () => 'cn',
    });
    expect(runtime).toBeUndefined();
  });

  it('caches /proxy/turn-credentials per region and refreshes after expiry or region switch', async () => {
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = function FakeRtc() {};
    let region: 'cn' | 'global' = 'cn';
    let clock = 10_000;
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
          ],
          ttlSeconds: 3600,
        }),
        { status: 200 },
      ),
    );

    const runtime = createBrowserAgentNetRtcRuntime({
      getAccessToken: async () => 'jwt-token-abcdef123456',
      getRegion: () => region,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
    });

    expect(runtime).toBeDefined();
    // Concurrent startup calls for multiple peers coalesce into a single Worker request.
    const [first, concurrent] = await Promise.all([
      runtime!.loadIceServers!(),
      runtime!.loadIceServers!(),
    ]);
    const second = await runtime!.loadIceServers!();
    expect(first).toHaveLength(2);
    expect(concurrent).toEqual(first);
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Region switch invalidates cache immediately
    region = 'global';
    await runtime!.loadIceServers!();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Expiry refreshes cache
    clock += 3_600_000;
    await runtime!.loadIceServers!();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('falls back to free Cloudflare STUN when /proxy/turn-credentials fails or returns disallowed hosts', async () => {
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = function FakeRtc() {};
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ iceServers: [{ urls: ['stun:evil.example.com:3478'] }] }), { status: 200 }),
    );
    const runtime = createBrowserAgentNetRtcRuntime({
      getAccessToken: async () => 'jwt-token',
      getRegion: () => 'cn',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const servers = await runtime!.loadIceServers!();
    expect(servers).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
  });

  it('aborts a stalled /proxy/turn-credentials fetch within the deadline and falls back to STUN', async () => {
    vi.useFakeTimers();
    try {
      (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = function FakeRtc() {};
      let aborted = false;
      const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
      );
      const runtime = createBrowserAgentNetRtcRuntime({
        getAccessToken: async () => 'jwt-token',
        getRegion: () => 'cn',
        fetchImpl: fetchMock as unknown as typeof fetch,
        iceFetchTimeoutMs: 500,
      });

      const pending = runtime!.loadIceServers!();
      await vi.advanceTimersByTimeAsync(500);
      const servers = await pending;
      expect(aborted).toBe(true);
      expect(servers).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes an expired access token once on 401 and honors Retry-After on 429', async () => {
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = function FakeRtc() {};
    let clock = 10_000;
    let calls = 0;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer expired-tok') {
        return new Response('unauthorized', { status: 401 });
      }
      if (auth === 'Bearer fresh-tok') {
        return new Response(
          JSON.stringify({
            iceServers: [
              { urls: ['stun:stun.cloudflare.com:3478'] },
              { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
            ],
            ttlSeconds: 3600,
          }),
          { status: 200 },
        );
      }
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } });
    });

    const runtime = createBrowserAgentNetRtcRuntime({
      getAccessToken: async () => 'expired-tok',
      refreshAccessToken: async () => 'fresh-tok',
      getRegion: () => 'cn',
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
    });
    const servers = await runtime!.loadIceServers!();
    expect(servers).toHaveLength(2);
    expect(calls).toBe(2);

    // 429 Retry-After caches STUN fallback through the server deadline.
    calls = 0;
    const limitedRuntime = createBrowserAgentNetRtcRuntime({
      getAccessToken: async () => 'limited-tok',
      getRegion: () => 'cn',
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
    });
    expect(await limitedRuntime!.loadIceServers!()).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    clock += 30_000;
    expect(await limitedRuntime!.loadIceServers!()).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    expect(calls).toBe(1);
    clock += 100_000;
    await limitedRuntime!.loadIceServers!();
    expect(calls).toBe(2);
  });

  it('aborts and falls back to STUN when response body reading stalls past deadline', async () => {
    vi.useFakeTimers();
    try {
      (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = function FakeRtc() {};
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => new Promise<never>(() => {}),
      }));
      const runtime = createBrowserAgentNetRtcRuntime({
        getAccessToken: async () => 'jwt-token',
        getRegion: () => 'cn',
        fetchImpl: fetchMock as unknown as typeof fetch,
        iceFetchTimeoutMs: 500,
      });

      const pending = runtime!.loadIceServers!();
      await vi.advanceTimersByTimeAsync(500);
      expect(await pending).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches degraded TURN responses using retryAfterSeconds with backoff and resets on recovery', async () => {
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = function FakeRtc() {};
    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    let clock = 100_000;
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls <= 5) {
        return new Response(
          JSON.stringify({
            iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }],
            ttlSeconds: 300,
            retryAfterSeconds: 30,
            turnConfigured: true,
            degraded: true,
            degradedReason: 'auth-upstream-unavailable',
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478'] },
            { urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
          ],
          ttlSeconds: 3600,
          turnConfigured: true,
        }),
        { status: 200 },
      );
    });

    try {
      const runtime = createBrowserAgentNetRtcRuntime({
        getAccessToken: async () => 'jwt-degraded-recovery',
        getRegion: () => 'cn',
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => clock,
      });

      const first = await runtime!.loadIceServers!();
      expect(first).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
      expect(calls).toBe(1);
      expect(recordSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'TURN_CREDENTIALS_DEGRADED',
          meta: { region: 'cn', degradedReason: 'auth-upstream-unavailable' },
        }),
      );

      for (const [expectedCall, delayMs] of [
        [2, 30_000],
        [3, 60_000],
        [4, 120_000],
        [5, 240_000],
      ] as const) {
        clock += delayMs - 1_000;
        expect(await runtime!.loadIceServers!()).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
        expect(calls).toBe(expectedCall - 1);

        clock += 1_000;
        expect(await runtime!.loadIceServers!()).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
        expect(calls).toBe(expectedCall);
      }

      clock += 299_000;
      expect(await runtime!.loadIceServers!()).toEqual(DEFAULT_CLOUDFLARE_STUN_SERVERS);
      expect(calls).toBe(5);

      clock += 1_000;
      const recovered = await runtime!.loadIceServers!();
      expect(recovered).toHaveLength(2);
      expect(calls).toBe(6);
    } finally {
      recordSpy.mockRestore();
    }
  });
});
