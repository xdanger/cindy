import {
  DEFAULT_CLOUDFLARE_STUN_SERVERS,
  createDomAgentNetRtcRuntime,
  validateAgentNetIceServers,
  type AgentNetIceServer,
  type AgentNetRtcRuntime,
} from '@cindy/agent-net/portable';
import type { AuthRegion } from '@cindy/auth-client';
import { SingleFlight } from '../asyncPrimitives';
import { parseRetryAfterMs as parseRetryAfterHeader } from '../browserUtils';
import { diagnosticsReporter } from '../diagnosticsReporter';

export interface BrowserRtcRuntimeOptions {
  getAccessToken(): Promise<string | null>;
  /** Optional one-shot token refresh invoked when `/proxy/turn-credentials` replies 401. */
  refreshAccessToken?(): Promise<string | null>;
  getRegion(): AuthRegion;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Bound `/proxy/turn-credentials` loading strictly below the WebRTC negotiation budget. */
  iceFetchTimeoutMs?: number;
}

const DEFAULT_ICE_FETCH_TIMEOUT_MS = 3_500;
const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
const KNOWN_TURN_DEGRADED_REASONS = new Set([
  'auth-upstream-unavailable',
  'auth-missing-identity',
  'cf-turn-unavailable',
]);

function parseRetryAfterMs(header: string | null, nowMs: number): number {
  return (
    parseRetryAfterHeader(header, {
      nowMs,
      minMs: MIN_RETRY_AFTER_MS,
      maxMs: MAX_RETRY_AFTER_MS,
      roundUpSeconds: true,
      ignorePastDate: true,
    }) ?? 60_000
  );
}

interface CachedIceServers {
  scope: string;
  servers: readonly AgentNetIceServer[];
  expiresAt: number;
}

/**
 * Browser-side WebRTC datagram runtime for `runcindy.com`.
 *
 * Fetches short-lived ICE servers from `/proxy/turn-credentials` (Cloudflare Realtime STUN +
 * optional Anycast TURN) with per-region TTL caching and single-flight coalescing so startup
 * offers to multiple peers share one credential request.
 *
 * Returns `undefined` when `RTCPeerConnection` is unavailable (e.g. headless Node unit tests).
 */
export function createBrowserAgentNetRtcRuntime(options: BrowserRtcRuntimeOptions): AgentNetRtcRuntime | undefined {
  if (typeof RTCPeerConnection !== 'function') return undefined;
  const fetchFn = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const iceFetchTimeoutMs = options.iceFetchTimeoutMs ?? DEFAULT_ICE_FETCH_TIMEOUT_MS;
  let cached: CachedIceServers | null = null;
  let degradedStreakScope: string | null = null;
  let consecutiveDegraded = 0;
  const inFlight = new SingleFlight<string, readonly AgentNetIceServer[]>();

  const loadIceServers = async (): Promise<readonly AgentNetIceServer[]> => {
    const region = options.getRegion();
    const token = await options.getAccessToken().catch(() => null);
    const scope = `${region}:${token ? token.slice(-12) : 'anon'}`;
    if (cached && cached.scope === scope && now() < cached.expiresAt) {
      return cached.servers;
    }
    const existing = inFlight.get(scope);
    if (existing) return existing;
    const fetchOnce = async (
      bearer: string | null,
    ): Promise<
      | {
          kind: 'response';
          status: number;
          ok: boolean;
          retryAfter: string | null;
          data: {
            iceServers?: unknown;
            ttlSeconds?: unknown;
            retryAfterSeconds?: unknown;
            degraded?: unknown;
            degradedReason?: unknown;
          } | null;
        }
      | { kind: 'timeout' }
      | { kind: 'network-error' }
    > => {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller?.abort();
          resolve(null);
        }, iceFetchTimeoutMs);
      });
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const readPromise = (async () => {
          const res = await fetchFn('/proxy/turn-credentials', {
            method: 'POST',
            credentials: 'same-origin',
            headers,
            body: JSON.stringify({ region }),
            ...(controller ? { signal: controller.signal } : {}),
          });
          let data: {
            iceServers?: unknown;
            ttlSeconds?: unknown;
            retryAfterSeconds?: unknown;
            degraded?: unknown;
            degradedReason?: unknown;
          } | null = null;
          if (res.ok) {
            try {
              data = (await res.json()) as {
                iceServers?: unknown;
                ttlSeconds?: unknown;
                retryAfterSeconds?: unknown;
                degraded?: unknown;
                degradedReason?: unknown;
              } | null;
            } catch (jsonError) {
              if (!(jsonError instanceof SyntaxError)) {
                throw jsonError;
              }
            }
          }
          return {
            kind: 'response' as const,
            status: res.status,
            ok: res.ok,
            retryAfter: res.headers.get('retry-after'),
            data,
          };
        })().catch(() => ({ kind: 'network-error' as const }));
        const result = await Promise.race([
          readPromise,
          timeoutPromise.then(() => ({ kind: 'timeout' as const })),
        ]);
        return timedOut ? { kind: 'timeout' as const } : result;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    return inFlight.run(scope, async (): Promise<readonly AgentNetIceServer[]> => {
      try {
        let activeScope = scope;
        let res = await fetchOnce(token);
        if (res.kind === 'response' && res.status === 401 && options.refreshAccessToken) {
          const refreshed = await options.refreshAccessToken().catch(() => null);
          if (refreshed && options.getRegion() === region) {
            activeScope = `${region}:${refreshed.slice(-12)}`;
            res = await fetchOnce(refreshed);
          }
        }
        if (res.kind === 'timeout') {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: 'TURN_CREDENTIALS_TIMEOUT',
            message: 'TURN credentials fetch timed out',
            meta: { region },
          });
          return DEFAULT_CLOUDFLARE_STUN_SERVERS;
        }
        if (res.kind === 'network-error') {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: 'TURN_CREDENTIALS_NETWORK_ERROR',
            message: 'TURN credentials fetch rejected by network',
            meta: { region },
          });
          return DEFAULT_CLOUDFLARE_STUN_SERVERS;
        }
        if (res.status === 429) {
          const retryMs = parseRetryAfterMs(res.retryAfter, now());
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: 'TURN_CREDENTIALS_RATE_LIMITED',
            message: 'TURN credentials fetch rate limited',
            meta: { region, status: 429, retryMs },
          });
          cached = { scope: activeScope, servers: DEFAULT_CLOUDFLARE_STUN_SERVERS, expiresAt: now() + retryMs };
          return DEFAULT_CLOUDFLARE_STUN_SERVERS;
        }
        if (!res.ok) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: 'TURN_CREDENTIALS_FAILED',
            message: `TURN credentials fetch returned ${res.status}`,
            meta: { region, status: res.status },
          });
          return DEFAULT_CLOUDFLARE_STUN_SERVERS;
        }
        const data = res.data;
        const isDegraded = data?.degraded === true;
        const degradedReason =
          typeof data?.degradedReason === 'string' && KNOWN_TURN_DEGRADED_REASONS.has(data.degradedReason)
            ? data.degradedReason
            : undefined;
        if (isDegraded) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'transport-issue',
            code: 'TURN_CREDENTIALS_DEGRADED',
            message: 'TURN credentials returned degraded STUN-only fallback',
            meta: { region, ...(degradedReason ? { degradedReason } : {}) },
          });
        }
        const valid = validateAgentNetIceServers(data?.iceServers);
        const servers = valid.length > 0 ? valid : DEFAULT_CLOUDFLARE_STUN_SERVERS;
        let cacheMs: number;
        if (isDegraded) {
          if (degradedStreakScope !== activeScope) {
            degradedStreakScope = activeScope;
            consecutiveDegraded = 0;
          }
          consecutiveDegraded += 1;
          const hintSec =
            typeof data?.retryAfterSeconds === 'number' &&
            Number.isFinite(data.retryAfterSeconds) &&
            data.retryAfterSeconds > 0
              ? data.retryAfterSeconds
              : typeof data?.ttlSeconds === 'number' &&
                  Number.isFinite(data.ttlSeconds) &&
                  data.ttlSeconds > 0 &&
                  data.ttlSeconds <= 60
                ? data.ttlSeconds
                : 30;
          const baseMs = Math.min(300_000, Math.max(15_000, Math.floor(hintSec * 1000)));
          cacheMs = Math.min(300_000, baseMs * 2 ** Math.min(consecutiveDegraded - 1, 3));
        } else {
          degradedStreakScope = null;
          consecutiveDegraded = 0;
          const ttlSec =
            typeof data?.ttlSeconds === 'number' && Number.isFinite(data.ttlSeconds) && data.ttlSeconds > 60
              ? data.ttlSeconds
              : 600;
          cacheMs = Math.max(60_000, (ttlSec - 300) * 1000);
        }
        cached = { scope: activeScope, servers, expiresAt: now() + cacheMs };
        return servers;
      } catch {
        return DEFAULT_CLOUDFLARE_STUN_SERVERS;
      }
    });
  };

  return createDomAgentNetRtcRuntime({ loadIceServers });
}
