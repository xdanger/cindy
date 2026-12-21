import {
  enforceAccountRateLimit,
  extractVerifiedAccountId,
  generateTicketId,
  isValidAuthorizationHeader,
  sanitizeAccountPathSegment,
  verifyBearerAccount,
} from '../auth';
import { isCrossSiteRequest, jsonResponse, readJsonWithByteLimit, scrubServerText } from '../http';
import type { DiagnosticsIngestLimiter } from '../rateLimit';
import type { ProxyRegion, WorkerEnv } from '../types';

const DIAGNOSTICS_MAX_BODY_BYTES = 32 * 1024;
const DIAGNOSTICS_MAX_EVENTS_PER_BATCH = 100;
const DIAGNOSTICS_AUTH_TIMEOUT_MS = 8_000;
const DIAGNOSTICS_MIN_TS_MS = Date.UTC(2020, 0, 1);
const DIAGNOSTICS_MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const ALLOWED_DIAGNOSTIC_LEVELS = new Set(['info', 'warn', 'error']);
const ALLOWED_DIAGNOSTIC_CATEGORIES = new Set([
  'runtime-error',
  'unhandled-rejection',
  'react-error',
  'sync-error',
  'transport-issue',
  'media-error',
  'manual-snapshot',
]);

interface SanitizedDiagnosticEvent {
  ts: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  code?: string;
  message: string;
  stack?: string;
  route?: string;
  runnerId?: string;
  meta?: Record<string, string | number | boolean | null>;
}

interface SanitizedDiagnosticBatch {
  region: ProxyRegion;
  clientSessionId: string;
  buildVersion: string;
  userAgent: string;
  locale: string;
  online: boolean;
  sentAt: number;
  events: SanitizedDiagnosticEvent[];
}

function normalizeDiagnosticTimestamp(value: unknown, nowMs: number): number {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= DIAGNOSTICS_MIN_TS_MS &&
    value <= nowMs + DIAGNOSTICS_MAX_FUTURE_SKEW_MS
  ) {
    return Math.floor(value);
  }
  return nowMs;
}

function parseAndSanitizeDiagnosticsBatch(raw: unknown, nowMs: number): SanitizedDiagnosticBatch | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (obj.region !== 'cn' && obj.region !== 'global') return null;
  if (!Array.isArray(obj.events) || obj.events.length === 0 || obj.events.length > DIAGNOSTICS_MAX_EVENTS_PER_BATCH) {
    return null;
  }

  const events: SanitizedDiagnosticEvent[] = [];
  for (const item of obj.events) {
    if (!item || typeof item !== 'object') continue;
    const ev = item as Record<string, unknown>;
    const level =
      typeof ev.level === 'string' && ALLOWED_DIAGNOSTIC_LEVELS.has(ev.level)
        ? (ev.level as 'info' | 'warn' | 'error')
        : null;
    const category =
      typeof ev.category === 'string' && ALLOWED_DIAGNOSTIC_CATEGORIES.has(ev.category) ? ev.category : null;
    const message = scrubServerText(ev.message, 600);
    if (!level || !category || !message) continue;

    const ts = normalizeDiagnosticTimestamp(ev.ts, nowMs);
    const stack = typeof ev.stack === 'string' ? scrubServerText(ev.stack, 1800) || undefined : undefined;
    const code =
      typeof ev.code === 'string'
        ? ev.code.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, 64) || undefined
        : undefined;
    const route =
      typeof ev.route === 'string'
        ? scrubServerText(ev.route.split(/[?#]/, 1)[0] ?? '', 120) || undefined
        : undefined;
    const runnerId =
      typeof ev.runnerId === 'string'
        ? ev.runnerId.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || undefined
        : undefined;

    let meta: Record<string, string | number | boolean | null> | undefined;
    if (ev.meta && typeof ev.meta === 'object' && !Array.isArray(ev.meta)) {
      const cleanedMeta: Record<string, string | number | boolean | null> = {};
      let count = 0;
      for (const [k, v] of Object.entries(ev.meta as Record<string, unknown>)) {
        if (count >= 12) break;
        const safeKey = k.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
        if (!safeKey) continue;
        if (v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
          cleanedMeta[safeKey] = v;
          count += 1;
        } else if (typeof v === 'string') {
          cleanedMeta[safeKey] = scrubServerText(v, 160);
          count += 1;
        }
      }
      if (count > 0) meta = cleanedMeta;
    }

    events.push({
      ts,
      level,
      category,
      ...(code ? { code } : {}),
      message,
      ...(stack ? { stack } : {}),
      ...(route ? { route } : {}),
      ...(runnerId ? { runnerId } : {}),
      ...(meta ? { meta } : {}),
    });
  }

  if (events.length === 0) return null;

  return {
    region: obj.region,
    clientSessionId:
      typeof obj.clientSessionId === 'string'
        ? obj.clientSessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'unknown'
        : 'unknown',
    buildVersion:
      typeof obj.buildVersion === 'string'
        ? obj.buildVersion.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64) || 'unknown'
        : 'unknown',
    userAgent: scrubServerText(obj.userAgent, 200),
    locale:
      typeof obj.locale === 'string' ? obj.locale.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'unknown' : 'unknown',
    online: typeof obj.online === 'boolean' ? obj.online : true,
    sentAt: normalizeDiagnosticTimestamp(obj.sentAt, nowMs),
    events,
  };
}

export async function handleDiagnosticsRequest(
  request: Request,
  url: URL,
  env: WorkerEnv,
  upstreamFetch: typeof fetch,
  diagnosticsLimiter: DiagnosticsIngestLimiter,
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }
  if (isCrossSiteRequest(request, url)) {
    return jsonResponse(403, { error: 'Cross-site diagnostics request rejected' });
  }
  if (!env.DIAGNOSTICS_BUCKET) {
    return jsonResponse(503, { error: 'Diagnostics storage not configured' });
  }
  const authHeader = request.headers.get('authorization');
  if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
    return jsonResponse(401, { error: 'Bearer authorization required for diagnostics' });
  }
  const bodyRead = await readJsonWithByteLimit(request, DIAGNOSTICS_MAX_BODY_BYTES);
  if (!bodyRead.ok) {
    if (bodyRead.reason === 'too-large') {
      return jsonResponse(413, { error: 'Diagnostics payload exceeds 32 KiB limit' });
    }
    return jsonResponse(400, {
      error: bodyRead.reason === 'invalid-json' ? 'Invalid JSON body' : 'Failed to read request body',
    });
  }
  const nowMs = Date.now();
  const batch = parseAndSanitizeDiagnosticsBatch(bodyRead.value, nowMs);
  if (!batch) {
    return jsonResponse(400, { error: 'Invalid diagnostics batch schema' });
  }

  const verification = await verifyBearerAccount({
    request,
    region: batch.region,
    authHeader,
    nowMs,
    limiter: diagnosticsLimiter,
    edgeLimiter: env.DIAGNOSTICS_RATE_LIMITER,
    admissionKeyPrefix: 'auth',
    edgeAdmissionKeyPrefix: 'diag-auth',
    timeoutMs: DIAGNOSTICS_AUTH_TIMEOUT_MS,
    extractIdentity: extractVerifiedAccountId,
    upstreamFetch,
  });
  if (!verification.ok) {
    if (verification.reason === 'expired') {
      return jsonResponse(401, { error: 'Expired account token' });
    }
    if (verification.reason === 'invalid-token') {
      return jsonResponse(401, { error: 'Invalid or expired account token' });
    }
    if (verification.reason === 'missing-identity') {
      return jsonResponse(401, { error: 'Unable to establish verified account identity' });
    }
    if (verification.reason === 'rate-limited') {
      return jsonResponse(
        429,
        { error: 'Diagnostics authentication rate limit exceeded' },
        { 'retry-after': String(verification.retryAfterSec ?? 60) },
      );
    }
    return jsonResponse(503, {
      code: 'AUTH_UPSTREAM_UNAVAILABLE',
      error: 'Account verification temporarily unavailable',
    });
  }

  const accountKey = `${batch.region}:${verification.accountId}`;
  const budget = await enforceAccountRateLimit({
    accountKey,
    edgeKey: `diag:${accountKey}`,
    edgeLimiter: env.DIAGNOSTICS_RATE_LIMITER,
    limiter: diagnosticsLimiter,
  });
  if (!budget.allowed) {
    return jsonResponse(
      429,
      { error: 'Diagnostics ingestion rate limit exceeded' },
      { 'retry-after': String(budget.retryAfterSec ?? 60) },
    );
  }

  const receivedAt = new Date(nowMs).toISOString();
  const datePrefix = receivedAt.slice(0, 10);
  const safeAccount = sanitizeAccountPathSegment(verification.accountId);
  const batchId = generateTicketId();
  const objectKey = `v1/${datePrefix}/${batch.region}/${safeAccount}/${nowMs}-${batchId}.ndjson`;
  const cfRay = request.headers.get('cf-ray') ?? undefined;
  const cfMeta = (request as Request & { cf?: { country?: unknown } }).cf;
  const country = typeof cfMeta?.country === 'string' ? cfMeta.country.slice(0, 8) : undefined;

  let errorCount = 0;
  const lines = batch.events.map((ev) => {
    if (ev.level === 'error') errorCount += 1;
    return JSON.stringify({
      receivedAt,
      batchId,
      accountId: safeAccount,
      region: batch.region,
      buildVersion: batch.buildVersion,
      clientSessionId: batch.clientSessionId,
      locale: batch.locale,
      userAgent: batch.userAgent,
      online: batch.online,
      sentAt: batch.sentAt,
      ...(cfRay ? { cfRay } : {}),
      ...(country ? { country } : {}),
      ...ev,
    });
  });

  try {
    await env.DIAGNOSTICS_BUCKET.put(objectKey, `${lines.join('\n')}\n`, {
      httpMetadata: { contentType: 'application/x-ndjson; charset=utf-8' },
      customMetadata: {
        accountId: safeAccount,
        region: batch.region,
        buildVersion: batch.buildVersion,
        eventCount: String(batch.events.length),
        errorCount: String(errorCount),
      },
    });
  } catch {
    return jsonResponse(503, { error: 'Failed to persist diagnostics batch' });
  }

  return jsonResponse(202, {
    ok: true,
    batchId,
    stored: batch.events.length,
  });
}
