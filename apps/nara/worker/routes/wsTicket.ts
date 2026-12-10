import {
  generateTicketId,
  isAuthAllowedForWsService,
  isValidAuthorizationHeader,
  parseBearerJwtExpMs,
  wsCookieName,
  wsTicketCookieName,
} from '../auth';
import { encodeBase64Url, isCrossSiteRequest, jsonResponse, readJsonWithByteLimit } from '../http';
import type { WsTicketService } from '../types';

const WS_TICKET_MAX_BODY_BYTES = 16 * 1024;
const WS_TICKET_COOKIE_MAX_AGE_SECONDS = 30;

function parseWsTicketService(raw: unknown): WsTicketService | undefined | null {
  if (raw === undefined) return undefined;
  if (raw === 'device-link' || raw === 'agent-net' || raw === 'draft-sync') return raw;
  return null;
}

export async function handleWsTicketRequest(request: Request, url: URL): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }
  if (isCrossSiteRequest(request, url)) {
    return jsonResponse(403, { error: 'Cross-site ticket request rejected' });
  }
  const bodyRead = await readJsonWithByteLimit(request, WS_TICKET_MAX_BODY_BYTES);
  if (!bodyRead.ok) {
    if (bodyRead.reason === 'too-large') {
      return jsonResponse(413, { error: 'Ticket payload exceeds 16 KiB limit' });
    }
    return jsonResponse(400, {
      error: bodyRead.reason === 'invalid-json' ? 'Invalid JSON body' : 'Failed to read request body',
    });
  }
  const body =
    bodyRead.value && typeof bodyRead.value === 'object' && !Array.isArray(bodyRead.value)
      ? (bodyRead.value as { authorization?: unknown; service?: unknown })
      : null;
  if (!body || !isValidAuthorizationHeader(body.authorization)) {
    return jsonResponse(400, { error: 'Invalid authorization header' });
  }
  const service = parseWsTicketService(body.service);
  if (service === null) {
    return jsonResponse(400, { error: 'Invalid WebSocket ticket service' });
  }
  if (service && !isAuthAllowedForWsService(body.authorization, service)) {
    return jsonResponse(400, { error: 'Authorization scheme does not match service' });
  }
  if (service === 'draft-sync') {
    const tokenExpMs = parseBearerJwtExpMs(body.authorization);
    if (tokenExpMs !== null && tokenExpMs <= Date.now()) {
      return jsonResponse(401, { error: 'Expired account token' });
    }
  }
  const isHttps = url.protocol === 'https:';
  const ticketId = service ? generateTicketId() : undefined;
  const cookieName = ticketId ? wsTicketCookieName(isHttps, ticketId) : wsCookieName(isHttps);
  const encoded = encodeBase64Url(body.authorization);
  const cookieAttrs = isHttps
    ? `${cookieName}=${encoded}; Path=/; Max-Age=${WS_TICKET_COOKIE_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Strict`
    : `${cookieName}=${encoded}; Path=/proxy; Max-Age=${WS_TICKET_COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`;
  return jsonResponse(200, ticketId ? { ok: true, ticketId } : { ok: true }, { 'set-cookie': cookieAttrs });
}
