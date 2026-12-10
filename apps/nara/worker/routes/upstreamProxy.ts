import { TICKET_ID_RE, WS_PASSTHROUGH_HEADERS, resolveWsAuthFromRequest } from '../auth';
import { isCrossSiteRequest, jsonResponse, wrapFixedLengthBody } from '../http';
import { UPSTREAM_ORIGINS, type ProxyRegion, type ProxyService, type WsTicketService } from '../types';

const PROXY_TARGET_RE = /^\/proxy\/(cn|global)\/(auth|device-link|agent-net)(\/.*)$/;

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

function parseProxyTarget(
  pathname: string,
): { region: ProxyRegion; service: ProxyService; upstreamPath: string } | null {
  const match = PROXY_TARGET_RE.exec(pathname);
  if (!match) return null;
  const upstreamPath = match[3]!;
  if (upstreamPath.includes('..') || upstreamPath.startsWith('//') || upstreamPath.includes('\\')) {
    return null;
  }
  return {
    region: match[1] as ProxyRegion,
    service: match[2] as ProxyService,
    upstreamPath,
  };
}

export async function handleUpstreamProxyRequest(
  request: Request,
  url: URL,
  upstreamFetch: typeof fetch,
): Promise<Response> {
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

  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    if (isCrossSiteRequest(request, url)) {
      return jsonResponse(403, { error: 'Cross-site WebSocket upgrade rejected' });
    }
    if (target.service === 'auth') {
      return jsonResponse(400, { error: 'WebSocket not supported on auth route' });
    }
    const wsService: WsTicketService = target.service;
    const authHeader = resolveWsAuthFromRequest(request, url, wsService, {
      ticketId,
      allowLegacyCookie: true,
      preferDirectHeader: false,
    });
    if (!authHeader) {
      return jsonResponse(401, { error: 'Missing WebSocket auth ticket' });
    }

    const wsHeaders = new Headers();
    wsHeaders.set('upgrade', 'websocket');
    wsHeaders.set('connection', 'Upgrade');
    wsHeaders.set('authorization', authHeader);
    for (const header of WS_PASSTHROUGH_HEADERS) {
      const value = request.headers.get(header);
      if (value) wsHeaders.set(header, value);
    }
    return upstreamFetch(upstreamUrl.toString(), {
      method: 'GET',
      headers: wsHeaders,
    });
  }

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
      outgoingBody = wrapFixedLengthBody(request.body!, expectedLength).body;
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
      responseHeaders.append(key, value);
    }
  });
  responseHeaders.set('cache-control', 'no-store');

  const body =
    upstreamRes.status === 204 || upstreamRes.status === 205 || upstreamRes.status === 304
      ? null
      : upstreamRes.body;
  return new Response(body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: responseHeaders,
  });
}
