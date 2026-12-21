import {
  TICKET_ID_RE,
  WS_PASSTHROUGH_HEADERS,
  enforceAccountRateLimit,
  extractVerifiedDraftNamespace,
  isValidAuthorizationHeader,
  resolveWsAuthFromRequest,
  sanitizeAccountPathSegment,
  verifyBearerAccount,
} from '../auth';
import {
  DRAFTS_BLOB_ID_RE,
  DRAFTS_MAX_ATTACHMENTS,
  DRAFTS_MAX_BLOB_BYTES,
  DRAFTS_MAX_HTTP_BODY_BYTES,
  DRAFTS_MAX_TOTAL_CLOUD_BYTES,
  DRAFTS_SHA256_RE,
  draftBlobKeyFor,
  draftBlobPrefixFor,
} from '../draftSchema';
import {
  cancelBody,
  isCrossSiteRequest,
  jsonResponse,
  parseDeclaredContentLength,
  parseStrictPositiveContentLength,
  readBodyBytesWithLimit,
  readTextWithByteLimit,
  sanitizeMimeType,
  wrapFixedLengthBody,
} from '../http';
import type { DiagnosticsIngestLimiter } from '../rateLimit';
import type { DraftsR2Bucket, DraftsR2Object, ProxyRegion, WorkerEnv } from '../types';

const DRAFTS_AUTH_TIMEOUT_MS = 8_000;
const DEFAULT_WS_AUTH_TTL_MS = 60 * 60 * 1000;
const NEW_THREAD_BLOBS_PREFIX = '/proxy/drafts/new-thread/blobs/';
const BLOBS_PREFIX = '/proxy/drafts/blobs/';
const MAX_QUOTA_LIST_PAGES = 10;

export type DraftsRoute =
  | { kind: 'ws' }
  | { kind: 'snapshot' }
  | { kind: 'threads' }
  | { kind: 'new-thread' }
  | { kind: 'blob'; blobId: string };

export function matchDraftsRoute(pathname: string): DraftsRoute | null {
  if (pathname === '/proxy/drafts/ws') return { kind: 'ws' };
  if (pathname === '/proxy/drafts/snapshot') return { kind: 'snapshot' };
  if (pathname === '/proxy/drafts/threads') return { kind: 'threads' };
  if (pathname === '/proxy/drafts/new-thread') return { kind: 'new-thread' };
  if (pathname.startsWith(NEW_THREAD_BLOBS_PREFIX)) {
    return { kind: 'blob', blobId: pathname.slice(NEW_THREAD_BLOBS_PREFIX.length) };
  }
  if (pathname.startsWith(BLOBS_PREFIX)) {
    return { kind: 'blob', blobId: pathname.slice(BLOBS_PREFIX.length) };
  }
  return null;
}

interface BlobQuotaSnapshot {
  ok: true;
  storedBytes: number;
  storedCount: number;
  replacingExisting: boolean;
  existingSizes: Map<string, number>;
}

interface PendingBlobReservation {
  key: string;
  bytes: number;
  releasedAtSeq?: number;
}

const pendingBlobUploadsByAccount = new Map<string, Map<symbol, PendingBlobReservation>>();
const activeQuotaReadSeqsByAccount = new Map<string, Set<number>>();
let nextQuotaReadSeq = 0;

function pruneReleasedBlobReservations(accountScope: string): void {
  const entries = pendingBlobUploadsByAccount.get(accountScope);
  if (!entries) return;
  const activeReads = activeQuotaReadSeqsByAccount.get(accountScope);
  let minActiveSeq = Infinity;
  if (activeReads) {
    for (const seq of activeReads) {
      if (seq < minActiveSeq) minActiveSeq = seq;
    }
  }
  for (const [token, reservation] of entries.entries()) {
    if (reservation.releasedAtSeq !== undefined && reservation.releasedAtSeq < minActiveSeq) {
      entries.delete(token);
    }
  }
  if (entries.size === 0) pendingBlobUploadsByAccount.delete(accountScope);
}

function beginQuotaRead(accountScope: string): { seq: number; end: () => void } {
  const seq = ++nextQuotaReadSeq;
  let activeReads = activeQuotaReadSeqsByAccount.get(accountScope);
  if (!activeReads) {
    activeReads = new Set();
    activeQuotaReadSeqsByAccount.set(accountScope, activeReads);
  }
  activeReads.add(seq);
  let ended = false;
  return {
    seq,
    end: () => {
      if (ended) return;
      ended = true;
      const current = activeQuotaReadSeqsByAccount.get(accountScope);
      if (current) {
        current.delete(seq);
        if (current.size === 0) activeQuotaReadSeqsByAccount.delete(accountScope);
      }
      pruneReleasedBlobReservations(accountScope);
    },
  };
}

function summarizePendingReservations(
  accountScope: string,
  existingSizes: ReadonlyMap<string, number>,
  targetKey: string,
  readSeq: number,
): { extraCount: number; extraBytes: number } {
  const entries = pendingBlobUploadsByAccount.get(accountScope);
  if (!entries || entries.size === 0) return { extraCount: 0, extraBytes: 0 };
  const maxReservedByKey = new Map<string, number>();
  for (const reservation of entries.values()) {
    if (reservation.key === targetKey) continue;
    if (reservation.releasedAtSeq !== undefined && reservation.releasedAtSeq < readSeq) continue;
    const prev = maxReservedByKey.get(reservation.key) ?? 0;
    if (reservation.bytes > prev) maxReservedByKey.set(reservation.key, reservation.bytes);
  }
  let extraCount = 0;
  let extraBytes = 0;
  for (const [key, reservedBytes] of maxReservedByKey.entries()) {
    const existingSize = existingSizes.get(key);
    if (existingSize !== undefined) {
      if (reservedBytes > existingSize) extraBytes += reservedBytes - existingSize;
    } else {
      extraCount += 1;
      extraBytes += reservedBytes;
    }
  }
  return { extraCount, extraBytes };
}

function acquireBlobReservation(
  accountScope: string,
  reservation: PendingBlobReservation,
): (mayHaveWritten: boolean) => void {
  const token = Symbol();
  let entries = pendingBlobUploadsByAccount.get(accountScope);
  if (!entries) {
    entries = new Map();
    pendingBlobUploadsByAccount.set(accountScope, entries);
  }
  entries.set(token, reservation);
  let released = false;
  return (mayHaveWritten: boolean) => {
    if (released) return;
    released = true;
    const activeReads = activeQuotaReadSeqsByAccount.get(accountScope);
    if (mayHaveWritten && activeReads && activeReads.size > 0) {
      reservation.releasedAtSeq = nextQuotaReadSeq;
      return;
    }
    const current = pendingBlobUploadsByAccount.get(accountScope);
    if (!current) return;
    current.delete(token);
    if (current.size === 0) pendingBlobUploadsByAccount.delete(accountScope);
  };
}

async function inspectBlobQuota(
  bucket: DraftsR2Bucket,
  region: ProxyRegion,
  safeAccount: string,
  targetKey: string,
): Promise<BlobQuotaSnapshot | { ok: false }> {
  const existingSizes = new Map<string, number>();
  if (typeof bucket.list !== 'function') {
    return { ok: true, storedBytes: 0, storedCount: 0, replacingExisting: false, existingSizes };
  }
  const prefix = draftBlobPrefixFor(region, safeAccount);
  let storedBytes = 0;
  let storedCount = 0;
  let replacingExisting = false;
  let cursor: string | undefined;
  let pages = 0;
  try {
    while (pages < MAX_QUOTA_LIST_PAGES) {
      pages += 1;
      const page = await bucket.list({ prefix, cursor, limit: 100 });
      for (const item of page.objects) {
        if (item.key === targetKey) {
          replacingExisting = true;
          continue;
        }
        const itemSize = Number.isFinite(item.size) && item.size > 0 ? item.size : 0;
        storedCount += 1;
        storedBytes += itemSize;
        existingSizes.set(item.key, itemSize);
      }
      if (!page.truncated) {
        return { ok: true, storedBytes, storedCount, replacingExisting, existingSizes };
      }
      if (!page.cursor) {
        return { ok: false };
      }
      cursor = page.cursor;
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

async function handleDraftBlobPut(
  request: Request,
  bucket: DraftsR2Bucket,
  region: ProxyRegion,
  safeAccount: string,
  blobId: string,
): Promise<Response> {
  const key = draftBlobKeyFor(region, safeAccount, blobId);
  const declaredLength = parseDeclaredContentLength(request.headers);
  if (declaredLength !== null) {
    if (declaredLength <= 0) {
      await cancelBody(request.body);
      return jsonResponse(400, { error: 'Draft attachment cannot be empty' });
    }
    if (declaredLength > DRAFTS_MAX_BLOB_BYTES) {
      await cancelBody(request.body);
      return jsonResponse(413, { error: 'Draft attachment exceeds 25 MiB limit' });
    }
  }

  const hasListQuota = typeof bucket.list === 'function';
  const accountScope = `${region}:${safeAccount}`;
  const contentType = sanitizeMimeType(request.headers.get('content-type'));
  const rawSha256 = request.headers.get('x-nara-sha256')?.trim() ?? '';
  const sha256Meta = DRAFTS_SHA256_RE.test(rawSha256) ? rawSha256.toLowerCase() : undefined;
  const strictLength = !request.headers.has('content-encoding')
    ? parseStrictPositiveContentLength(request.headers)
    : null;
  const initialRead = hasListQuota ? beginQuotaRead(accountScope) : null;
  let quota: BlobQuotaSnapshot;
  let remainingBytes: number;
  let effectiveMaxBytes: number;
  let reservation: PendingBlobReservation;
  let releaseReservation: (mayHaveWritten: boolean) => void;
  let writeAttempted = false;
  try {
    const inspected = await inspectBlobQuota(bucket, region, safeAccount, key);
    if (!inspected.ok) {
      await cancelBody(request.body);
      return jsonResponse(503, { error: 'Failed to verify draft storage quota' });
    }
    quota = inspected;
    const pending =
      hasListQuota && initialRead
        ? summarizePendingReservations(accountScope, quota.existingSizes, key, initialRead.seq)
        : { extraCount: 0, extraBytes: 0 };
    if (!quota.replacingExisting && quota.storedCount + pending.extraCount >= DRAFTS_MAX_ATTACHMENTS) {
      await cancelBody(request.body);
      return jsonResponse(413, { error: 'Draft attachment count limit exceeded' });
    }
    remainingBytes = DRAFTS_MAX_TOTAL_CLOUD_BYTES - (quota.storedBytes + pending.extraBytes);
    if (remainingBytes <= 0 || (declaredLength !== null && declaredLength > remainingBytes)) {
      await cancelBody(request.body);
      return jsonResponse(413, { error: 'Draft storage exceeds 50 MiB total limit' });
    }
    effectiveMaxBytes = Math.min(DRAFTS_MAX_BLOB_BYTES, remainingBytes);
    reservation = {
      key,
      bytes:
        strictLength !== null
          ? strictLength
          : declaredLength !== null
            ? Math.ceil(declaredLength)
            : effectiveMaxBytes,
    };
    releaseReservation = hasListQuota ? acquireBlobReservation(accountScope, reservation) : () => undefined;
  } finally {
    initialRead?.end();
  }

  try {
    if (request.body && strictLength !== null && strictLength <= effectiveMaxBytes) {
      const wrapped = wrapFixedLengthBody(request.body, strictLength);
      if (wrapped.usedFixedLength) {
        try {
          writeAttempted = true;
          await bucket.put(key, wrapped.body, {
            httpMetadata: { contentType },
            customMetadata: {
              accountId: safeAccount,
              region,
              size: String(strictLength),
              ...(sha256Meta ? { sha256: sha256Meta } : {}),
            },
          });
          if (wrapped.pipePromise) {
            await wrapped.pipePromise;
          }
          if (wrapped.didPipeFail()) {
            if (!quota.replacingExisting) {
              await bucket.delete(key).catch(() => undefined);
            }
            return jsonResponse(400, { error: 'Failed to read attachment body' });
          }
          return jsonResponse(200, { ok: true, blobId, size: strictLength });
        } catch {
          await wrapped.cancelForCleanup();
          if (wrapped.pipePromise) {
            await wrapped.pipePromise;
          }
          return wrapped.didPipeFail()
            ? jsonResponse(400, { error: 'Failed to read attachment body' })
            : jsonResponse(503, { error: 'Failed to store draft attachment' });
        }
      }
    }

    const readRes = await readBodyBytesWithLimit(request, effectiveMaxBytes);
    if (!readRes.ok) {
      if (readRes.reason === 'too-large') {
        const error =
          remainingBytes < DRAFTS_MAX_BLOB_BYTES
            ? 'Draft storage exceeds 50 MiB total limit'
            : 'Draft attachment exceeds 25 MiB limit';
        return jsonResponse(413, { error });
      }
      return jsonResponse(400, { error: 'Failed to read attachment body' });
    }
    if (readRes.bytes.byteLength === 0) {
      return jsonResponse(400, { error: 'Draft attachment cannot be empty' });
    }
    reservation.bytes = readRes.bytes.byteLength;
    if (hasListQuota) {
      const recheckRead = beginQuotaRead(accountScope);
      try {
        const latestQuota = await inspectBlobQuota(bucket, region, safeAccount, key);
        if (!latestQuota.ok) {
          return jsonResponse(503, { error: 'Failed to verify draft storage quota' });
        }
        const latestPending = summarizePendingReservations(
          accountScope,
          latestQuota.existingSizes,
          key,
          recheckRead.seq,
        );
        if (!latestQuota.replacingExisting && latestQuota.storedCount + latestPending.extraCount >= DRAFTS_MAX_ATTACHMENTS) {
          return jsonResponse(413, { error: 'Draft attachment count limit exceeded' });
        }
        if (latestQuota.storedBytes + latestPending.extraBytes + readRes.bytes.byteLength > DRAFTS_MAX_TOTAL_CLOUD_BYTES) {
          return jsonResponse(413, { error: 'Draft storage exceeds 50 MiB total limit' });
        }
      } finally {
        recheckRead.end();
      }
    }
    try {
      writeAttempted = true;
      await bucket.put(key, readRes.bytes, {
        httpMetadata: { contentType },
        customMetadata: {
          accountId: safeAccount,
          region,
          size: String(readRes.bytes.byteLength),
          ...(sha256Meta ? { sha256: sha256Meta } : {}),
        },
      });
    } catch {
      return jsonResponse(503, { error: 'Failed to store draft attachment' });
    }
    return jsonResponse(200, { ok: true, blobId, size: readRes.bytes.byteLength });
  } finally {
    releaseReservation(writeAttempted);
  }
}

async function handleDraftBlobGet(
  bucket: DraftsR2Bucket,
  region: ProxyRegion,
  safeAccount: string,
  blobId: string,
): Promise<Response> {
  let obj: DraftsR2Object | null;
  try {
    obj = await bucket.get(draftBlobKeyFor(region, safeAccount, blobId));
  } catch {
    return jsonResponse(503, { error: 'Failed to read draft attachment' });
  }
  if (!obj || !obj.body) {
    return jsonResponse(404, { error: 'Draft attachment not found' });
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      'content-type': sanitizeMimeType(obj.httpMetadata?.contentType ?? null),
      'content-length': String(obj.size),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': 'attachment',
    },
  });
}

export async function handleDraftsRequest(
  request: Request,
  url: URL,
  route: DraftsRoute,
  env: WorkerEnv,
  upstreamFetch: typeof fetch,
  draftsLimiter: DiagnosticsIngestLimiter,
): Promise<Response> {
  if (route.kind === 'blob' && (!route.blobId || !DRAFTS_BLOB_ID_RE.test(route.blobId))) {
    return jsonResponse(400, { error: 'Invalid draft blob identifier' });
  }
  if (route.kind === 'ws') {
    if (request.method !== 'GET') return jsonResponse(405, { error: 'Method not allowed' });
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse(426, { error: 'WebSocket upgrade required' });
    }
  } else if (route.kind === 'snapshot') {
    if (request.method !== 'GET') return jsonResponse(405, { error: 'Method not allowed' });
  } else if (route.kind === 'threads') {
    if (request.method !== 'PUT') return jsonResponse(405, { error: 'Method not allowed' });
  } else if (request.method !== 'GET' && request.method !== 'PUT' && request.method !== 'DELETE') {
    return jsonResponse(405, { error: 'Method not allowed' });
  }

  if (isCrossSiteRequest(request, url)) {
    return jsonResponse(403, { error: 'Cross-site draft request rejected' });
  }

  const routesToHub = route.kind !== 'blob' || request.method === 'DELETE';
  if (routesToHub && !env.DRAFT_SYNC_HUB) {
    return jsonResponse(503, { error: 'Live draft sync not configured' });
  }
  if (route.kind === 'blob' && !env.DRAFTS_BUCKET) {
    return jsonResponse(503, { error: 'Draft attachment storage not configured' });
  }

  const regionParam = url.searchParams.get('region') ?? request.headers.get('x-nara-region');
  if (regionParam !== 'cn' && regionParam !== 'global') {
    return jsonResponse(400, { error: 'Valid region ("cn" | "global") is required' });
  }
  const region: ProxyRegion = regionParam;

  const rawTicketId = url.searchParams.get('ws_ticket');
  const ticketId = rawTicketId && TICKET_ID_RE.test(rawTicketId) ? rawTicketId : null;
  const authHeader =
    route.kind === 'ws'
      ? resolveWsAuthFromRequest(request, url, 'draft-sync', {
          ticketId,
          allowLegacyCookie: false,
          preferDirectHeader: true,
        })
      : request.headers.get('authorization');
  if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
    return jsonResponse(401, { error: 'Bearer authorization required for drafts' });
  }

  const nowMs = Date.now();
  const verification = await verifyBearerAccount({
    request,
    region,
    authHeader,
    nowMs,
    limiter: draftsLimiter,
    edgeLimiter: env.DRAFTS_RATE_LIMITER,
    admissionKeyPrefix: 'draft-auth',
    timeoutMs: DRAFTS_AUTH_TIMEOUT_MS,
    extractIdentity: extractVerifiedDraftNamespace,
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
        { error: 'Draft authentication rate limit exceeded' },
        { 'retry-after': String(verification.retryAfterSec ?? 60) },
      );
    }
    return jsonResponse(503, {
      code: 'AUTH_UPSTREAM_UNAVAILABLE',
      error: 'Account verification temporarily unavailable',
    });
  }

  const accountKey = `${region}:${verification.accountId}`;
  const budget = await enforceAccountRateLimit({
    accountKey,
    edgeKey: `draft:${accountKey}`,
    edgeLimiter: env.DRAFTS_RATE_LIMITER,
    limiter: draftsLimiter,
  });
  if (!budget.allowed) {
    return jsonResponse(
      429,
      { error: 'Draft sync rate limit exceeded' },
      { 'retry-after': String(budget.retryAfterSec ?? 60) },
    );
  }

  const safeAccount = sanitizeAccountPathSegment(verification.accountId);
  if (route.kind === 'blob' && request.method !== 'DELETE') {
    const bucket = env.DRAFTS_BUCKET!;
    return request.method === 'GET'
      ? handleDraftBlobGet(bucket, region, safeAccount, route.blobId)
      : handleDraftBlobPut(request, bucket, region, safeAccount, route.blobId);
  }

  const hub = env.DRAFT_SYNC_HUB!;
  const stub = hub.get(hub.idFromName(`${region}:${safeAccount}`));
  const rawClientId = url.searchParams.get('clientId') ?? request.headers.get('x-nara-client-id') ?? '';
  const doHeaders = new Headers();
  doHeaders.set('x-nara-region', region);
  doHeaders.set('x-nara-account', safeAccount);
  if (rawClientId.trim()) {
    doHeaders.set('x-nara-client-id', rawClientId.trim().slice(0, 64));
  }

  if (route.kind === 'ws') {
    const authExpMs = verification.tokenExpMs !== null ? verification.tokenExpMs : nowMs + DEFAULT_WS_AUTH_TTL_MS;
    doHeaders.set('x-nara-auth-exp', String(authExpMs));
    if (url.searchParams.get('snapshotV') === '2') {
      doHeaders.set('x-nara-snapshot-version', '2');
    }
    doHeaders.set('upgrade', 'websocket');
    doHeaders.set('connection', 'Upgrade');
    for (const header of WS_PASSTHROUGH_HEADERS) {
      const value = request.headers.get(header);
      if (value) doHeaders.set(header, value);
    }
    return stub.fetch(new Request('https://draft-sync.internal/ws', { method: 'GET', headers: doHeaders }));
  }

  const contentType = request.headers.get('content-type');
  if (contentType) doHeaders.set('content-type', contentType);
  const internalPath =
    route.kind === 'blob'
      ? `/blobs/${encodeURIComponent(route.blobId)}`
      : route.kind === 'snapshot'
        ? '/snapshot'
        : route.kind === 'threads'
          ? '/thread'
          : '/new-thread';
  const internalParams = new URLSearchParams();
  if (route.kind === 'new-thread' && request.method === 'DELETE') {
    for (const key of ['expectedServerRev', 'blobIds', 'updatedAt'] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) internalParams.set(key, value);
    }
  }
  const qs = internalParams.toString();
  const doUrl = `https://draft-sync.internal${internalPath}${qs ? `?${qs}` : ''}`;

  let forwardBody: string | undefined;
  if (request.method !== 'GET' && request.method !== 'DELETE') {
    const bodyRead = await readTextWithByteLimit(request, DRAFTS_MAX_HTTP_BODY_BYTES);
    if (!bodyRead.ok) {
      return bodyRead.reason === 'too-large'
        ? jsonResponse(413, { error: 'Draft payload exceeds limit' })
        : jsonResponse(400, { error: 'Failed to read draft body' });
    }
    forwardBody = bodyRead.text;
  }
  return stub.fetch(
    new Request(doUrl, {
      method: request.method,
      headers: doHeaders,
      ...(forwardBody !== undefined ? { body: forwardBody } : {}),
    }),
  );
}
