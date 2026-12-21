import {
  TEXT_ENCODER,
  cancelBody,
  decodeBase64Url,
  readJsonWithByteLimit,
  readCookie,
} from './http';
import {
  isEdgeRateLimitAllowed,
  type AccountAuthGate,
  type DiagnosticsIngestLimiter,
  type WindowBudgetResult,
} from './rateLimit';
import {
  UPSTREAM_ORIGINS,
  type EdgeRateLimiter,
  type ProxyRegion,
  type WsTicketService,
} from './types';

export const HTTPS_COOKIE_NAME = '__Host-nara_ws_auth';
export const LOCAL_COOKIE_NAME = 'nara_ws_auth';
export const HTTPS_TICKET_PREFIX = '__Host-nara_wst_';
export const LOCAL_TICKET_PREFIX = 'nara_wst_';
export const TICKET_ID_RE = /^[a-z0-9]{8,24}$/;
export const WS_PASSTHROUGH_HEADERS = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
] as const;

const MAX_AUTH_HEADER_BYTES = 4096;
const MAX_AUTH_ME_RESPONSE_BYTES = 64 * 1024;
const TICKET_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const TICKET_ID_LENGTH = 9;
const TICKET_REJECTION_LIMIT = 252;
const ALLOWED_AUTH_PREFIXES = ['Bearer ', 'AgentNet ', 'AgentNetGuest '] as const;
const SAFE_ACCOUNT_SEGMENT_RE = /^[A-Za-z0-9._-]{1,96}$/;

export type VerifyBearerAccountResult =
  | { ok: true; accountId: string; tokenExpMs: number | null }
  | {
      ok: false;
      reason: 'expired' | 'invalid-token' | 'missing-identity' | 'rate-limited' | 'upstream-unavailable';
      retryAfterSec?: number;
    };

export function wsCookieName(isHttps: boolean, service?: WsTicketService): string {
  const base = isHttps ? HTTPS_COOKIE_NAME : LOCAL_COOKIE_NAME;
  if (service === 'device-link') return `${base}_dl`;
  if (service === 'agent-net') return `${base}_an`;
  if (service === 'draft-sync') return `${base}_ds`;
  return base;
}

export function wsTicketCookieName(isHttps: boolean, ticketId: string): string {
  return `${isHttps ? HTTPS_TICKET_PREFIX : LOCAL_TICKET_PREFIX}${ticketId}`;
}

export function generateTicketId(): string {
  let out = '';
  const bytes = new Uint8Array(16);
  while (out.length < TICKET_ID_LENGTH) {
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length && out.length < TICKET_ID_LENGTH; i += 1) {
      const value = bytes[i]!;
      if (value >= TICKET_REJECTION_LIMIT) continue;
      out += TICKET_ALPHABET[value % TICKET_ALPHABET.length]!;
    }
  }
  return out;
}

export function isValidAuthorizationHeader(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_AUTH_HEADER_BYTES) return false;
  if (/[\r\n\0]/.test(value)) return false;
  return ALLOWED_AUTH_PREFIXES.some((prefix) => value.startsWith(prefix) && value.length > prefix.length);
}

export function isAuthAllowedForWsService(authHeader: string, service: WsTicketService): boolean {
  if (service === 'device-link' || service === 'draft-sync') return authHeader.startsWith('Bearer ');
  return authHeader.startsWith('AgentNet ') || authHeader.startsWith('AgentNetGuest ');
}

function readValidWsCookie(cookieHeader: string | null, name: string, service: WsTicketService): string | null {
  const raw = readCookie(cookieHeader, name);
  if (!raw) return null;
  const decoded = decodeBase64Url(raw);
  return isValidAuthorizationHeader(decoded) && isAuthAllowedForWsService(decoded, service) ? decoded : null;
}

export function resolveWsAuthFromRequest(
  request: Request,
  url: URL,
  service: WsTicketService,
  options: { ticketId: string | null; allowLegacyCookie: boolean; preferDirectHeader: boolean },
): string | null {
  const directRaw = request.headers.get('authorization');
  const directAuth =
    isValidAuthorizationHeader(directRaw) && isAuthAllowedForWsService(directRaw, service) ? directRaw : null;
  if (options.preferDirectHeader && directAuth) {
    return directAuth;
  }
  const isHttps = url.protocol === 'https:';
  const cookieHeader = request.headers.get('cookie');
  if (options.ticketId) {
    const ticketAuth = readValidWsCookie(cookieHeader, wsTicketCookieName(isHttps, options.ticketId), service);
    if (ticketAuth) return ticketAuth;
  }
  const serviceAuth = readValidWsCookie(cookieHeader, wsCookieName(isHttps, service), service);
  if (serviceAuth) return serviceAuth;
  if (options.allowLegacyCookie) {
    const legacyAuth = readValidWsCookie(cookieHeader, isHttps ? HTTPS_COOKIE_NAME : LOCAL_COOKIE_NAME, service);
    if (legacyAuth) return legacyAuth;
  }
  return directAuth;
}

export function parseBearerJwtExpMs(authHeader: string): number | null {
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const decoded = decodeBase64Url(parts[1]!);
  if (!decoded) return null;
  try {
    const payload = JSON.parse(decoded) as { exp?: unknown };
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return Math.floor(payload.exp * 1000);
    }
  } catch {
    return null;
  }
  return null;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(value));
  let out = '';
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function sanitizeAccountPathSegment(accountId: string): string {
  const cleaned = accountId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 96);
  return cleaned || 'unknown';
}

export function isValidSafeAccountSegment(value: string): boolean {
  return SAFE_ACCOUNT_SEGMENT_RE.test(value) && !value.includes('..');
}

export function extractVerifiedAccountId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const membership =
    obj.membership && typeof obj.membership === 'object' ? (obj.membership as Record<string, unknown>) : null;
  const candidate = obj.passportId ?? membership?.passportId ?? membership?.id;
  if (typeof candidate === 'string' && candidate.trim().length > 0 && candidate.length <= 256) {
    return candidate.trim();
  }
  return null;
}

export function extractVerifiedDraftNamespace(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const membership =
    obj.membership && typeof obj.membership === 'object' ? (obj.membership as Record<string, unknown>) : null;
  const membershipId = membership?.id;
  if (typeof membershipId === 'string' && membershipId.trim().length > 0 && membershipId.length <= 256) {
    const orgId =
      typeof membership?.orgId === 'string' && membership.orgId.trim()
        ? membership.orgId.trim()
        : typeof membership?.organizationId === 'string' && membership.organizationId.trim()
          ? membership.organizationId.trim()
          : '';
    return orgId ? `${membershipId.trim()}__${orgId}` : membershipId.trim();
  }
  return extractVerifiedAccountId(payload);
}

export async function verifyBearerAccount(params: {
  request: Request;
  region: ProxyRegion;
  authHeader: string;
  tokenKey?: string;
  nowMs: number;
  limiter: AccountAuthGate;
  edgeLimiter?: EdgeRateLimiter;
  admissionKeyPrefix: string;
  edgeAdmissionKeyPrefix?: string;
  timeoutMs: number;
  extractIdentity: (payload: unknown) => string | null;
  upstreamFetch: typeof fetch;
}): Promise<VerifyBearerAccountResult> {
  const tokenExpMs = parseBearerJwtExpMs(params.authHeader);
  if (tokenExpMs !== null && tokenExpMs <= params.nowMs) {
    return { ok: false, reason: 'expired' };
  }
  const tokenKey = params.tokenKey ?? `${params.region}:${await sha256Hex(params.authHeader)}`;
  const cachedAccount = params.limiter.getCachedAccount(tokenKey);
  if (cachedAccount) {
    return { ok: true, accountId: cachedAccount, tokenExpMs };
  }
  const clientIp = params.request.headers.get('cf-connecting-ip')?.trim() || 'anonymous';
  const admissionKey = `${params.admissionKeyPrefix}:${params.region}:${clientIp}`;
  const edgeAdmissionKey = params.edgeAdmissionKeyPrefix
    ? `${params.edgeAdmissionKeyPrefix}:${params.region}:${clientIp}`
    : admissionKey;
  if (!(await isEdgeRateLimitAllowed(params.edgeLimiter, edgeAdmissionKey))) {
    return { ok: false, reason: 'rate-limited', retryAfterSec: 60 };
  }
  const isolateAdmission = params.limiter.checkUnverifiedAdmission(admissionKey);
  if (!isolateAdmission.allowed) {
    return { ok: false, reason: 'rate-limited', retryAfterSec: isolateAdmission.retryAfterSec ?? 60 };
  }
  const { upstreamFetch } = params;
  let accountId: string | null;
  try {
    const verifyRes = await upstreamFetch(`${UPSTREAM_ORIGINS[params.region].auth}/api/me`, {
      method: 'GET',
      headers: { authorization: params.authHeader, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(params.timeoutMs),
    });
    if (verifyRes.status === 401 || verifyRes.status === 403) {
      await cancelBody(verifyRes.body);
      return { ok: false, reason: 'invalid-token' };
    }
    if (!verifyRes.ok) {
      await cancelBody(verifyRes.body);
      return { ok: false, reason: 'upstream-unavailable' };
    }
    const payloadRead = await readJsonWithByteLimit(verifyRes, MAX_AUTH_ME_RESPONSE_BYTES);
    if (!payloadRead.ok && payloadRead.reason !== 'invalid-json') {
      return { ok: false, reason: 'upstream-unavailable' };
    }
    accountId = payloadRead.ok ? params.extractIdentity(payloadRead.value) : null;
  } catch {
    return { ok: false, reason: 'upstream-unavailable' };
  }
  if (!accountId) {
    return { ok: false, reason: 'missing-identity' };
  }
  params.limiter.storeCachedAccount(tokenKey, accountId, tokenExpMs);
  return { ok: true, accountId, tokenExpMs };
}

export async function enforceAccountRateLimit(params: {
  accountKey: string;
  edgeKey: string;
  edgeLimiter?: EdgeRateLimiter;
  limiter: DiagnosticsIngestLimiter;
}): Promise<WindowBudgetResult> {
  if (!(await isEdgeRateLimitAllowed(params.edgeLimiter, params.edgeKey))) {
    return { allowed: false, retryAfterSec: 60 };
  }
  return params.limiter.checkRequest(params.accountKey);
}
