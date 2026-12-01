/**
 * Thin zero-knowledge Cloudflare Worker edge proxy for Nara (`runcindy.com`).
 *
 * Security & privacy invariants:
 * - Never holds user private keys, refresh tokens, or decrypted session data.
 * - Strictly proxies ONLY to the allowlisted official Cindy endpoints (`cn` / `global`).
 * - WebSocket connections use a 30s `HttpOnly; SameSite=Strict` cookie ticket to attach
 *   the upstream `Authorization` header, then pass the upgraded WebSocket straight through
 *   so encrypted Agent-Net frames flow untouched with zero Worker duration cost.
 */

export type ProxyRegion = 'cn' | 'global';
export type ProxyService = 'auth' | 'device-link' | 'agent-net';

export const UPSTREAM_ORIGINS: Readonly<Record<ProxyRegion, Readonly<Record<ProxyService, string>>>> = {
  cn: {
    auth: 'https://auth.cindy.com.cn',
    'device-link': 'https://device-link.cindy.com.cn',
    'agent-net': 'https://agent-net.cindy.com.cn',
  },
  global: {
    auth: 'https://auth.cindy.app',
    'device-link': 'https://device-link.cindy.app',
    'agent-net': 'https://agent-net.cindy.app',
  },
};

export interface WorkerEnv {
  ASSETS?: {
    fetch(request: Request): Promise<Response>;
  };
  /** Cloudflare Workers native edge rate limiter binding (enforced across isolates per PoP). */
  TURN_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  /** Optional Cloudflare Realtime TURN Key ID (Phase 3 Anycast TURN). */
  CF_TURN_TOKEN_ID?: string;
  /** Optional Cloudflare Realtime TURN Key API Token (Phase 3 Anycast TURN). */
  CF_TURN_API_TOKEN?: string;
}

const DEFAULT_STUN_ICE_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
const TURN_CREDENTIAL_TTL_SECONDS = 3600;
const TURN_CACHE_MIN_REMAINING_SECONDS = 300;
const TURN_MAX_MINTS_PER_HOUR = 6;
const TURN_MINT_WINDOW_MS = 60 * 60 * 1000;
const TURN_MAX_REQUESTS_PER_WINDOW = 20;
const TURN_REQUEST_WINDOW_MS = 10 * 60 * 1000;
const TURN_LIMITER_MAX_ENTRIES = 2_000;
const CF_TURN_API_ORIGIN = 'https://rtc.live.cloudflare.com';

export interface TurnCredentialLimiterOptions {
  now?: () => number;
  maxMintsPerWindow?: number;
  mintWindowMs?: number;
  maxRequestsPerWindow?: number;
  requestWindowMs?: number;
  maxEntries?: number;
}

export interface TurnCredentialLimiter {
  checkRequest(tokenKey: string): { allowed: boolean; retryAfterSec?: number };
  getCached(accountKey: string): { iceServers: unknown[]; ttlSeconds: number } | null;
  tryConsumeMint(accountKey: string): { allowed: boolean; retryAfterSec?: number };
  storeCached(accountKey: string, iceServers: unknown[], ttlSeconds: number): void;
  /** Serializes / coalesces concurrent cache misses for the same verified account. */
  coalesceMint<T>(accountKey: string, work: () => Promise<T>): Promise<T>;
  clear(): void;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createTurnCredentialLimiter(options: TurnCredentialLimiterOptions = {}): TurnCredentialLimiter {
  const now = options.now ?? (() => Date.now());
  const maxMintsPerWindow = options.maxMintsPerWindow ?? TURN_MAX_MINTS_PER_HOUR;
  const mintWindowMs = options.mintWindowMs ?? TURN_MINT_WINDOW_MS;
  const maxRequestsPerWindow = options.maxRequestsPerWindow ?? TURN_MAX_REQUESTS_PER_WINDOW;
  const requestWindowMs = options.requestWindowMs ?? TURN_REQUEST_WINDOW_MS;
  const maxEntries = options.maxEntries ?? TURN_LIMITER_MAX_ENTRIES;

  const requestBuckets = new Map<string, number[]>();
  const mintBuckets = new Map<string, number[]>();
  const cachedCredentials = new Map<string, { iceServers: unknown[]; expiresAtMs: number }>();
  const inFlightMints = new Map<string, Promise<unknown>>();

  const consumeWindow = (
    map: Map<string, number[]>,
    key: string,
    limit: number,
    windowMs: number,
  ): { allowed: boolean; retryAfterSec?: number } => {
    const t = now();
    const cutoff = t - windowMs;
    const recent = (map.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= limit) {
      setBoundedMap(map, key, recent, maxEntries);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0]! + windowMs - t) / 1000));
      return { allowed: false, retryAfterSec };
    }
    recent.push(t);
    setBoundedMap(map, key, recent, maxEntries);
    return { allowed: true };
  };

  return {
    checkRequest(tokenKey) {
      return consumeWindow(requestBuckets, tokenKey, maxRequestsPerWindow, requestWindowMs);
    },
    getCached(accountKey) {
      const entry = cachedCredentials.get(accountKey);
      if (!entry) return null;
      const remainingSec = Math.floor((entry.expiresAtMs - now()) / 1000);
      if (remainingSec < TURN_CACHE_MIN_REMAINING_SECONDS) {
        cachedCredentials.delete(accountKey);
        return null;
      }
      // Touch for LRU ordering.
      setBoundedMap(cachedCredentials, accountKey, entry, maxEntries);
      return { iceServers: entry.iceServers, ttlSeconds: remainingSec };
    },
    tryConsumeMint(accountKey) {
      return consumeWindow(mintBuckets, accountKey, maxMintsPerWindow, mintWindowMs);
    },
    storeCached(accountKey, iceServers, ttlSeconds) {
      setBoundedMap(cachedCredentials, accountKey, { iceServers, expiresAtMs: now() + ttlSeconds * 1000 }, maxEntries);
    },
    coalesceMint<T>(accountKey: string, work: () => Promise<T>): Promise<T> {
      const existing = inFlightMints.get(accountKey) as Promise<T> | undefined;
      if (existing) return existing;
      const promise = work().finally(() => {
        if (inFlightMints.get(accountKey) === promise) inFlightMints.delete(accountKey);
      });
      inFlightMints.set(accountKey, promise);
      return promise;
    },
    clear() {
      requestBuckets.clear();
      mintBuckets.clear();
      cachedCredentials.clear();
      inFlightMints.clear();
    },
  };
}

const defaultTurnLimiter = createTurnCredentialLimiter();

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  let out = '';
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * Extracts the authoritative Cindy account ID from `GET /api/me` (`packages/auth-client/src/types.ts`
 * `meResponseSchema`: `{ passportId, membership: { id, ... }, identities }`).
 * Returns `null` when the payload does not establish a verified account identity.
 */
function extractVerifiedAccountId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const membership = obj.membership && typeof obj.membership === 'object'
    ? (obj.membership as Record<string, unknown>)
    : null;
  const candidate = obj.passportId ?? membership?.passportId ?? membership?.id;
  if (typeof candidate === 'string' && candidate.trim().length > 0 && candidate.length <= 256) {
    return candidate.trim();
  }
  return null;
}

const HTTPS_COOKIE_NAME = '__Host-nara_ws_auth';
const LOCAL_COOKIE_NAME = 'nara_ws_auth';
const HTTPS_TICKET_PREFIX = '__Host-nara_wst_';
const LOCAL_TICKET_PREFIX = 'nara_wst_';
const TICKET_ID_RE = /^[a-z0-9]{8,24}$/;
const MAX_AUTH_HEADER_BYTES = 4096;
const ALLOWED_AUTH_PREFIXES = ['Bearer ', 'AgentNet ', 'AgentNetGuest '] as const;

type WsTicketService = 'device-link' | 'agent-net';

function wsCookieName(isHttps: boolean, service?: WsTicketService): string {
  const base = isHttps ? HTTPS_COOKIE_NAME : LOCAL_COOKIE_NAME;
  if (service === 'device-link') return `${base}_dl`;
  if (service === 'agent-net') return `${base}_an`;
  return base;
}

function wsTicketCookieName(isHttps: boolean, ticketId: string): string {
  return `${isHttps ? HTTPS_TICKET_PREFIX : LOCAL_TICKET_PREFIX}${ticketId}`;
}

function generateTicketId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let out = '';
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i]! % alphabet.length]!;
  }
  return out;
}

function isAuthAllowedForWsService(authHeader: string, service: WsTicketService): boolean {
  if (service === 'device-link') return authHeader.startsWith('Bearer ');
  return authHeader.startsWith('AgentNet ') || authHeader.startsWith('AgentNetGuest ');
}
const FORWARDED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'accept-language',
  'range',
  'x-agent-net-authorization',
  'x-agent-net-content-sha256',
  'x-agent-net-media-transfer',
] as const;

const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
]);

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function isLocalhost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function isSameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === url.origin) return true;
    // Allow local Vite dev server talking to local wrangler dev on loopback.
    return isLocalhost(url.hostname) && isLocalhost(parsed.hostname);
  } catch {
    return false;
  }
}

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]{4,6000}$/.test(value)) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function isValidAuthorizationHeader(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_AUTH_HEADER_BYTES) return false;
  if (/[\r\n\0]/.test(value)) return false;
  return ALLOWED_AUTH_PREFIXES.some((prefix) => value.startsWith(prefix) && value.length > prefix.length);
}

function parseProxyTarget(pathname: string): { region: ProxyRegion; service: ProxyService; upstreamPath: string } | null {
  const match = /^\/proxy\/(cn|global)\/(auth|device-link|agent-net)(\/.*)$/.exec(pathname);
  if (!match) return null;
  const region = match[1] as ProxyRegion;
  const service = match[2] as ProxyService;
  const upstreamPath = match[3]!;
  if (upstreamPath.includes('..') || upstreamPath.startsWith('//') || upstreamPath.includes('\\')) {
    return null;
  }
  return { region, service, upstreamPath };
}

export async function handleProxyRequest(
  request: Request,
  env: WorkerEnv,
  upstreamFetch: typeof fetch = fetch,
  turnLimiter: TurnCredentialLimiter = defaultTurnLimiter,
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/proxy/health') {
    return jsonResponse(200, { ok: true, service: 'nara', regions: ['cn', 'global'] });
  }

  if (!url.pathname.startsWith('/proxy/')) {
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (
        url.pathname === '/version.json' ||
        url.pathname === '/announcements.json' ||
        url.pathname === '/site.webmanifest' ||
        url.pathname === '/sw.js'
      ) {
        const headers = new Headers(assetRes.headers);
        if (url.pathname === '/version.json') {
          headers.set('cache-control', 'no-cache, no-store, must-revalidate');
        } else if (url.pathname === '/announcements.json') {
          headers.set('cache-control', 'no-cache, must-revalidate');
        } else if (url.pathname === '/site.webmanifest') {
          headers.set('content-type', 'application/manifest+json; charset=utf-8');
          headers.set('cache-control', 'no-cache');
        } else if (url.pathname === '/sw.js') {
          headers.set('content-type', 'application/javascript; charset=utf-8');
          headers.set('cache-control', 'no-cache, no-store, must-revalidate');
          headers.set('service-worker-allowed', '/');
        }
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers,
        });
      }
      return assetRes;
    }
    return jsonResponse(404, { error: 'Not found' });
  }

  if (!isSameOrigin(request, url)) {
    return jsonResponse(403, { error: 'Forbidden origin' });
  }

  // Short-lived HttpOnly cookie ticket so browser WebSockets can authenticate upstream without putting credentials in URLs.
  if (url.pathname === '/proxy/ws-ticket') {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' });
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      return jsonResponse(403, { error: 'Cross-site ticket request rejected' });
    }
    let body: { authorization?: unknown; service?: unknown };
    try {
      body = (await request.json()) as { authorization?: unknown; service?: unknown };
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' });
    }
    if (!isValidAuthorizationHeader(body?.authorization)) {
      return jsonResponse(400, { error: 'Invalid authorization header' });
    }
    const service: WsTicketService | undefined =
      body.service === 'device-link' || body.service === 'agent-net' ? body.service : undefined;
    if (service && !isAuthAllowedForWsService(body.authorization, service)) {
      return jsonResponse(400, { error: 'Authorization scheme does not match service' });
    }
    const isHttps = url.protocol === 'https:';
    const ticketId = service ? generateTicketId() : undefined;
    const cookieName = ticketId ? wsTicketCookieName(isHttps, ticketId) : wsCookieName(isHttps);
    const encoded = encodeBase64Url(body.authorization);
    const cookieAttrs = isHttps
      ? `${cookieName}=${encoded}; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Strict`
      : `${cookieName}=${encoded}; Path=/proxy; Max-Age=30; HttpOnly; SameSite=Strict`;
    return jsonResponse(200, ticketId ? { ok: true, ticketId } : { ok: true }, { 'set-cookie': cookieAttrs });
  }

  // Dynamic short-lived ICE servers (free Cloudflare STUN + optional Cloudflare Realtime Anycast TURN).
  if (url.pathname === '/proxy/turn-credentials') {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' });
    }
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !(isLocalhost(url.hostname) && fetchSite === 'same-site')) {
      return jsonResponse(403, { error: 'Cross-site TURN request rejected' });
    }
    const turnTokenId = env.CF_TURN_TOKEN_ID?.trim();
    const turnApiToken = env.CF_TURN_API_TOKEN?.trim();
    if (!turnTokenId || !turnApiToken) {
      return jsonResponse(200, {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
        ttlSeconds: TURN_CREDENTIAL_TTL_SECONDS,
        turnConfigured: false,
      });
    }
    const authHeader = request.headers.get('authorization');
    if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
      return jsonResponse(401, { error: 'Bearer authorization required for TURN credentials' });
    }
    let body: { region?: unknown } = {};
    try {
      const parsed = (await request.json()) as unknown;
      if (parsed && typeof parsed === 'object') body = parsed as { region?: unknown };
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' });
    }
    if (body.region !== 'cn' && body.region !== 'global') {
      return jsonResponse(400, { error: 'Valid region ("cn" | "global") is required' });
    }
    const region: ProxyRegion = body.region;
    const tokenKey = `${region}:${await sha256Hex(authHeader)}`;
    const reqBudget = turnLimiter.checkRequest(tokenKey);
    if (!reqBudget.allowed) {
      return jsonResponse(
        429,
        { error: 'TURN credential request rate limit exceeded' },
        { 'retry-after': String(reqBudget.retryAfterSec ?? 60) },
      );
    }

    // Verify caller owns an active Cindy account session before minting metered TURN credentials.
    let accountId: string | null = null;
    try {
      const verifyRes = await upstreamFetch(`${UPSTREAM_ORIGINS[region].auth}/api/me`, {
        method: 'GET',
        headers: { authorization: authHeader, accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      });
      if (verifyRes.status === 401 || verifyRes.status === 403) {
        return jsonResponse(401, { error: 'Invalid or expired account token' });
      }
      if (!verifyRes.ok) {
        return jsonResponse(200, {
          iceServers: DEFAULT_STUN_ICE_SERVERS,
          ttlSeconds: 300,
          turnConfigured: true,
          degraded: true,
        });
      }
      const mePayload = await verifyRes.json().catch(() => null);
      accountId = extractVerifiedAccountId(mePayload);
    } catch {
      return jsonResponse(200, {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
        ttlSeconds: 300,
        turnConfigured: true,
        degraded: true,
      });
    }

    if (!accountId) {
      return jsonResponse(200, {
        iceServers: DEFAULT_STUN_ICE_SERVERS,
        ttlSeconds: 300,
        turnConfigured: true,
        degraded: true,
      });
    }

    const accountKey = `${region}:${turnTokenId}:${accountId}`;
    const cached = turnLimiter.getCached(accountKey);
    if (cached) {
      return jsonResponse(200, {
        iceServers: cached.iceServers,
        ttlSeconds: cached.ttlSeconds,
        turnConfigured: true,
      });
    }

    const outcome = await turnLimiter.coalesceMint(accountKey, async () => {
      // Re-check cache in case an earlier in-flight call just populated it.
      const rechecked = turnLimiter.getCached(accountKey);
      if (rechecked) {
        return { status: 200 as const, body: { iceServers: rechecked.iceServers, ttlSeconds: rechecked.ttlSeconds, turnConfigured: true } };
      }

      if (env.TURN_RATE_LIMITER) {
        try {
          const edgeLimit = await env.TURN_RATE_LIMITER.limit({ key: `turn:${accountKey}` });
          if (!edgeLimit.success) {
            return {
              status: 429 as const,
              body: { error: 'TURN credential issuance rate limit exceeded' },
              headers: { 'retry-after': '60' },
            };
          }
        } catch {
          // Edge limiter unavailable: fall through to isolate budget.
        }
      }

      const mintBudget = turnLimiter.tryConsumeMint(accountKey);
      if (!mintBudget.allowed) {
        return {
          status: 429 as const,
          body: { error: 'TURN credential issuance budget exceeded' },
          headers: { 'retry-after': String(mintBudget.retryAfterSec ?? 60) },
        };
      }

      try {
        const cfRes = await upstreamFetch(
          `${CF_TURN_API_ORIGIN}/v1/turn/keys/${encodeURIComponent(turnTokenId)}/credentials/generate-ice-servers`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${turnApiToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!cfRes.ok) {
          return {
            status: 200 as const,
            body: { iceServers: DEFAULT_STUN_ICE_SERVERS, ttlSeconds: 300, turnConfigured: true, degraded: true },
          };
        }
        const data = (await cfRes.json()) as { iceServers?: unknown };
        if (!Array.isArray(data?.iceServers) || data.iceServers.length === 0) {
          return {
            status: 200 as const,
            body: { iceServers: DEFAULT_STUN_ICE_SERVERS, ttlSeconds: 300, turnConfigured: true, degraded: true },
          };
        }
        turnLimiter.storeCached(accountKey, data.iceServers, TURN_CREDENTIAL_TTL_SECONDS);
        return {
          status: 200 as const,
          body: { iceServers: data.iceServers, ttlSeconds: TURN_CREDENTIAL_TTL_SECONDS, turnConfigured: true },
        };
      } catch {
        return {
          status: 200 as const,
          body: { iceServers: DEFAULT_STUN_ICE_SERVERS, ttlSeconds: 300, turnConfigured: true, degraded: true },
        };
      }
    });
    return jsonResponse(outcome.status, outcome.body, outcome.headers);
  }

  const target = parseProxyTarget(url.pathname);
  if (!target) {
    return jsonResponse(404, { error: 'Unknown proxy route' });
  }

  const upstreamOrigin = UPSTREAM_ORIGINS[target.region][target.service];
  const forwardedParams = new URLSearchParams(url.search);
  const rawTicketId = forwardedParams.get('ws_ticket');
  const ticketId = rawTicketId && TICKET_ID_RE.test(rawTicketId) ? rawTicketId : null;
  forwardedParams.delete('ws_ticket');
  const forwardedSearch = forwardedParams.toString();
  const upstreamUrl = new URL(
    target.upstreamPath + (forwardedSearch ? `?${forwardedSearch}` : ''),
    upstreamOrigin,
  );
  if (upstreamUrl.origin !== upstreamOrigin) {
    return jsonResponse(400, { error: 'Invalid upstream path' });
  }

  // WebSocket passthrough proxy (device-link / agent-net only)
  const isWebSocketUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
  if (isWebSocketUpgrade) {
    if (target.service === 'auth') {
      return jsonResponse(400, { error: 'WebSocket not supported on auth route' });
    }
    const wsService: WsTicketService = target.service;
    const cookieHeader = request.headers.get('cookie');
    const isHttps = url.protocol === 'https:';
    const ticketRawCookie = ticketId
      ? (isHttps ? readCookie(cookieHeader, wsTicketCookieName(true, ticketId)) : null) ??
        readCookie(cookieHeader, wsTicketCookieName(false, ticketId))
      : null;
    const serviceRawCookie =
      (isHttps ? readCookie(cookieHeader, wsCookieName(true, wsService)) : null) ??
      readCookie(cookieHeader, wsCookieName(false, wsService));
    const legacyRawCookie =
      (isHttps ? readCookie(cookieHeader, HTTPS_COOKIE_NAME) : null) ??
      readCookie(cookieHeader, LOCAL_COOKIE_NAME);
    const ticketAuth = ticketRawCookie ? decodeBase64Url(ticketRawCookie) : null;
    const serviceAuth = serviceRawCookie ? decodeBase64Url(serviceRawCookie) : null;
    const legacyAuth = legacyRawCookie ? decodeBase64Url(legacyRawCookie) : null;
    const directAuth = request.headers.get('authorization');
    const authHeader =
      isValidAuthorizationHeader(ticketAuth) && isAuthAllowedForWsService(ticketAuth, wsService)
        ? ticketAuth
        : isValidAuthorizationHeader(legacyAuth) && isAuthAllowedForWsService(legacyAuth, wsService)
          ? legacyAuth
          : isValidAuthorizationHeader(serviceAuth) && isAuthAllowedForWsService(serviceAuth, wsService)
            ? serviceAuth
            : isValidAuthorizationHeader(directAuth) && isAuthAllowedForWsService(directAuth, wsService)
              ? directAuth
              : null;
    if (!authHeader) {
      return jsonResponse(401, { error: 'Missing WebSocket auth ticket' });
    }

    const wsHeaders = new Headers();
    wsHeaders.set('upgrade', 'websocket');
    wsHeaders.set('connection', 'Upgrade');
    wsHeaders.set('authorization', authHeader);
    for (const passthrough of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
      const value = request.headers.get(passthrough);
      if (value) wsHeaders.set(passthrough, value);
    }

    // Pass directly through to upstream without creating a WebSocketPair: zero Worker duration billing & zero decryption.
    return upstreamFetch(upstreamUrl.toString(), {
      method: 'GET',
      headers: wsHeaders,
    });
  }

  // Standard stateless HTTP proxy (streaming request & response bodies)
  const upstreamHeaders = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  let outgoingBody: BodyInit | null | undefined = hasBody ? request.body : undefined;
  const rawContentLength =
    hasBody && request.body && !request.headers.has('content-encoding')
      ? request.headers.get('content-length')?.trim()
      : undefined;
  if (rawContentLength && /^\d+$/.test(rawContentLength)) {
    const expectedLength = Number(rawContentLength);
    if (Number.isSafeInteger(expectedLength) && expectedLength === 0) {
      outgoingBody = new Uint8Array(0);
    } else if (Number.isSafeInteger(expectedLength) && expectedLength > 0) {
      const FixedLengthStreamCtor = (
        globalThis as unknown as {
          FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
        }
      ).FixedLengthStream;
      if (typeof FixedLengthStreamCtor === 'function') {
        const fixedStream = new FixedLengthStreamCtor(expectedLength);
        void request.body!.pipeTo(fixedStream.writable).catch(() => undefined);
        outgoingBody = fixedStream.readable;
      }
    }
  }
  const upstreamRes = await upstreamFetch(upstreamUrl.toString(), {
    method: request.method,
    headers: upstreamHeaders,
    body: outgoingBody,
    redirect: 'manual',
  });

  const responseHeaders = new Headers();
  upstreamRes.headers.forEach((value, key) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      responseHeaders.set(key, value);
    }
  });
  responseHeaders.set('cache-control', 'no-store');

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: responseHeaders,
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleProxyRequest(request, env);
  },
};
