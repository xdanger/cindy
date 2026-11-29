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
): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === '/proxy/health') {
    return jsonResponse(200, { ok: true, service: 'nara', regions: ['cn', 'global'] });
  }

  if (!url.pathname.startsWith('/proxy/')) {
    if (env.ASSETS) return env.ASSETS.fetch(request);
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
  const upstreamRes = await upstreamFetch(upstreamUrl.toString(), {
    method: request.method,
    headers: upstreamHeaders,
    body: hasBody ? request.body : undefined,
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
