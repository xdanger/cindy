import { isValidAuthorizationHeader } from '../auth';
import {
  cancelBody,
  extractUpstreamErrorDetail,
  isCrossSiteRequest,
  jsonResponse,
  readTextWithByteLimit,
  sanitizeMimeType,
  wrapFixedLengthBody,
} from '../http';
import { UPSTREAM_ORIGINS, type ProxyRegion, type WorkerExecutionContext } from '../types';

const LEGACY_MEDIA_UPLOAD_MAX_BYTES = 95 * 1024 * 1024;
const LEGACY_MEDIA_PRESIGN_MAX_RESPONSE_BYTES = 16 * 1024;
const LEGACY_MEDIA_PRESIGN_TIMEOUT_MS = 12_000;
const LEGACY_MEDIA_CLEANUP_TIMEOUT_MS = 5_000;
const LEGACY_MEDIA_UPLOAD_EXT_RE = /^[A-Za-z0-9]{1,16}$/;
const LEGACY_MEDIA_UPLOAD_ROUTE_RE = /^\/proxy\/(cn|global)\/device-link\/media-upload$/;
const ALIYUN_OSS_HOST_RE = /^[a-z0-9][a-z0-9-]{0,62}\.oss-[a-z0-9-]+\.aliyuncs\.com$/;
const AWS_S3_HOST_RE = /^[a-z0-9][a-z0-9.-]{0,62}\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/;
const CF_R2_HOST_RE = /^[a-z0-9][a-z0-9-]{0,62}\.r2\.cloudflarestorage\.com$/;

export function matchLegacyMediaUploadRegion(pathname: string): ProxyRegion | null {
  const match = LEGACY_MEDIA_UPLOAD_ROUTE_RE.exec(pathname);
  return match ? (match[1] as ProxyRegion) : null;
}

function isAllowlistedStorageHost(host: string, region: ProxyRegion): boolean {
  if (host.startsWith('.') || host.includes('..')) return false;
  if (ALIYUN_OSS_HOST_RE.test(host)) return true;
  if (region === 'cn') {
    return host === 'device-link.cindy.com.cn' || host.endsWith('.cindy.com.cn');
  }
  return (
    host === 'device-link.cindy.app' ||
    host.endsWith('.cindy.app') ||
    AWS_S3_HOST_RE.test(host) ||
    CF_R2_HOST_RE.test(host)
  );
}

function validatePresignedStorageUrl(raw: unknown, region: ProxyRegion): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port !== '' && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host || !isAllowlistedStorageHost(host, region)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function handleLegacyMediaUploadRequest(
  request: Request,
  url: URL,
  region: ProxyRegion,
  upstreamFetch: typeof fetch,
  ctx?: WorkerExecutionContext,
): Promise<Response> {
  if (request.method !== 'PUT') {
    await cancelBody(request.body);
    return jsonResponse(405, { error: 'Method not allowed' });
  }
  if (isCrossSiteRequest(request, url)) {
    await cancelBody(request.body);
    return jsonResponse(403, { error: 'Cross-site media upload request rejected' });
  }
  const authHeader = request.headers.get('authorization');
  if (!isValidAuthorizationHeader(authHeader) || !authHeader.startsWith('Bearer ')) {
    await cancelBody(request.body);
    return jsonResponse(401, { error: 'Bearer authorization required for media upload' });
  }
  if (request.headers.has('content-encoding')) {
    await cancelBody(request.body);
    return jsonResponse(400, {
      code: 'INVALID_UPLOAD_ENCODING',
      error: 'Encoded upload bodies are not supported',
      retryable: false,
    });
  }
  const rawContentLength = request.headers.get('content-length')?.trim();
  if (!rawContentLength) {
    await cancelBody(request.body);
    return jsonResponse(411, {
      code: 'LENGTH_REQUIRED',
      error: 'Content-Length header is required',
      retryable: false,
    });
  }
  if (!/^\d+$/.test(rawContentLength)) {
    await cancelBody(request.body);
    return jsonResponse(400, {
      code: 'INVALID_CONTENT_LENGTH',
      error: 'Invalid Content-Length header',
      retryable: false,
    });
  }
  const size = Number(rawContentLength);
  if (!Number.isSafeInteger(size) || size <= 0) {
    await cancelBody(request.body);
    return jsonResponse(400, {
      code: 'INVALID_MEDIA_SIZE',
      error: 'Upload body must be non-empty',
      retryable: false,
    });
  }
  if (size > LEGACY_MEDIA_UPLOAD_MAX_BYTES) {
    await cancelBody(request.body);
    return jsonResponse(413, {
      code: 'MEDIA_TOO_LARGE',
      error: 'Attachment exceeds maximum upload size',
      retryable: false,
    });
  }
  if (!request.body) {
    return jsonResponse(400, { code: 'EMPTY_UPLOAD_BODY', error: 'Missing upload body', retryable: false });
  }

  const contentType = sanitizeMimeType(request.headers.get('content-type'));
  const rawExt = (url.searchParams.get('ext') ?? '').trim().replace(/^\.+/, '');
  const ext = LEGACY_MEDIA_UPLOAD_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : 'bin';
  const preferAccelerate = url.searchParams.get('route') === 'accelerate';
  const deviceLinkOrigin = UPSTREAM_ORIGINS[region]['device-link'];

  const presignSignal = request.signal
    ? AbortSignal.any([AbortSignal.timeout(LEGACY_MEDIA_PRESIGN_TIMEOUT_MS), request.signal])
    : AbortSignal.timeout(LEGACY_MEDIA_PRESIGN_TIMEOUT_MS);
  let presignRes: Response;
  try {
    presignRes = await upstreamFetch(`${deviceLinkOrigin}/api/device-link/media/presign-put`, {
      method: 'POST',
      headers: {
        authorization: authHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ size, contentType, ext }),
      redirect: 'manual',
      signal: presignSignal,
    });
  } catch (err) {
    await cancelBody(request.body);
    if (request.signal?.aborted) {
      return jsonResponse(408, { code: 'UPLOAD_ABORTED', error: 'Attachment upload aborted', retryable: false });
    }
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return jsonResponse(isTimeout ? 504 : 502, {
      code: isTimeout ? 'PRESIGN_TIMEOUT' : 'PRESIGN_NETWORK_ERROR',
      error: isTimeout ? 'Attachment presign timed out' : 'Attachment presign request failed',
      retryable: true,
    });
  }

  if (!presignRes.ok) {
    await cancelBody(request.body);
    const errRead = await readTextWithByteLimit(presignRes, LEGACY_MEDIA_PRESIGN_MAX_RESPONSE_BYTES);
    let parsedErr: unknown = null;
    if (errRead.ok && errRead.text) {
      try {
        parsedErr = JSON.parse(errRead.text);
      } catch {
        parsedErr = null;
      }
    }
    const status = presignRes.status >= 300 && presignRes.status < 400 ? 502 : presignRes.status;
    const detail = extractUpstreamErrorDetail(parsedErr, `HTTP_${status}`, `Attachment presign failed (HTTP ${status})`);
    const retryAfter = presignRes.headers.get('retry-after');
    const retryable = detail.code !== 'MEDIA_QUOTA' && (status === 408 || status === 429 || status >= 500);
    return jsonResponse(
      status,
      { code: detail.code, error: detail.message, retryable },
      retryAfter && (status === 429 || status === 503) ? { 'retry-after': retryAfter } : undefined,
    );
  }

  const presignRead = await readTextWithByteLimit(presignRes, LEGACY_MEDIA_PRESIGN_MAX_RESPONSE_BYTES);
  if (!presignRead.ok && presignRead.reason === 'read-error') {
    await cancelBody(request.body);
    if (request.signal?.aborted) {
      return jsonResponse(408, { code: 'UPLOAD_ABORTED', error: 'Attachment upload aborted', retryable: false });
    }
    const isTimeout = presignSignal.aborted;
    return jsonResponse(isTimeout ? 504 : 502, {
      code: isTimeout ? 'PRESIGN_TIMEOUT' : 'PRESIGN_NETWORK_ERROR',
      error: isTimeout ? 'Attachment presign timed out' : 'Attachment presign response read failed',
      retryable: true,
    });
  }

  let presigned: { putUrl?: unknown; key?: unknown; accelerateUrl?: unknown } | null = null;
  if (presignRead.ok && presignRead.text) {
    try {
      const parsed = JSON.parse(presignRead.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        presigned = parsed as { putUrl?: unknown; key?: unknown; accelerateUrl?: unknown };
      }
    } catch {
      presigned = null;
    }
  }
  const key = typeof presigned?.key === 'string' ? presigned.key.trim() : '';
  const safePutUrl = validatePresignedStorageUrl(presigned?.putUrl, region);
  const safeAccelerateUrl =
    presigned?.accelerateUrl !== presigned?.putUrl
      ? validatePresignedStorageUrl(presigned?.accelerateUrl, region)
      : null;

  const cleanupPresignedObject = async (objectKey: string): Promise<boolean> => {
    const work = upstreamFetch(`${deviceLinkOrigin}/api/device-link/media`, {
      method: 'DELETE',
      headers: {
        authorization: authHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ key: objectKey }),
      redirect: 'manual',
      signal: AbortSignal.timeout(LEGACY_MEDIA_CLEANUP_TIMEOUT_MS),
    })
      .then(async (res) => {
        await cancelBody(res.body);
        return res.ok || res.status === 404;
      })
      .catch(() => false);
    if (typeof ctx?.waitUntil === 'function') {
      ctx.waitUntil(work);
    }
    return work;
  };

  if (!key || !safePutUrl) {
    await cancelBody(request.body);
    const cleaned = key ? await cleanupPresignedObject(key) : true;
    return jsonResponse(502, {
      code: 'INVALID_PRESIGN_URL',
      error: 'Invalid attachment upload URL',
      retryable: false,
      ...(!cleaned && key ? { cleanupPendingKey: key } : {}),
    });
  }

  const uploadUrl = preferAccelerate && safeAccelerateUrl ? safeAccelerateUrl : safePutUrl;
  const hasAccelerate = Boolean(safeAccelerateUrl);
  const wrapped = wrapFixedLengthBody(request.body, size);
  const putHeaders = new Headers({
    'content-type': contentType,
    'x-oss-object-acl': 'private',
  });
  if (!wrapped.usedFixedLength) {
    putHeaders.set('content-length', String(size));
  }

  try {
    const putRes = await upstreamFetch(uploadUrl, {
      method: 'PUT',
      headers: putHeaders,
      body: wrapped.body,
      redirect: 'manual',
      ...(request.signal ? { signal: request.signal } : {}),
    });
    await cancelBody(putRes.body);
    if (putRes.ok) {
      if (wrapped.pipePromise) {
        await wrapped.pipePromise;
      }
      if (request.signal?.aborted) {
        const cleaned = await cleanupPresignedObject(key);
        return jsonResponse(408, {
          code: 'UPLOAD_ABORTED',
          error: 'Attachment upload aborted',
          retryable: false,
          hasAccelerate,
          ...(!cleaned ? { cleanupPendingKey: key } : {}),
        });
      }
      if (wrapped.didPipeFail()) {
        const cleaned = await cleanupPresignedObject(key);
        return jsonResponse(502, {
          code: 'OSS_PUT_NETWORK_ERROR',
          error: 'Attachment upload stream failed',
          retryable: true,
          hasAccelerate,
          ...(!cleaned ? { cleanupPendingKey: key } : {}),
        });
      }
      return jsonResponse(200, { key }, !/[\r\n]/.test(key) ? { 'x-nara-media-key': key } : undefined);
    }
    await wrapped.cancelForCleanup();
    const cleaned = await cleanupPresignedObject(key);
    const cleanupExtra = !cleaned ? { cleanupPendingKey: key } : {};
    if (putRes.status === 408 || putRes.status === 504) {
      return jsonResponse(504, {
        code: 'OSS_PUT_TIMEOUT',
        error: `Attachment upload timed out (HTTP ${putRes.status})`,
        upstreamStatus: putRes.status,
        retryable: true,
        hasAccelerate,
        ...cleanupExtra,
      });
    }
    if (putRes.status === 429) {
      const ossRetryAfter = putRes.headers.get('retry-after');
      return jsonResponse(
        429,
        {
          code: 'OSS_PUT_RATE_LIMITED',
          error: 'Attachment upload rate limited (HTTP 429)',
          upstreamStatus: 429,
          retryable: true,
          hasAccelerate,
          ...cleanupExtra,
        },
        ossRetryAfter ? { 'retry-after': ossRetryAfter } : undefined,
      );
    }
    if (putRes.status === 413) {
      return jsonResponse(413, {
        code: 'MEDIA_TOO_LARGE',
        error: 'Attachment exceeds upload size limit',
        upstreamStatus: 413,
        retryable: false,
        hasAccelerate,
        ...cleanupExtra,
      });
    }
    if (putRes.status >= 500) {
      const ossRetryAfter = putRes.status === 503 ? putRes.headers.get('retry-after') : null;
      return jsonResponse(
        502,
        {
          code: 'OSS_PUT_UPSTREAM_ERROR',
          error: `Attachment upload failed (HTTP ${putRes.status})`,
          upstreamStatus: putRes.status,
          retryable: true,
          hasAccelerate,
          ...cleanupExtra,
        },
        ossRetryAfter ? { 'retry-after': ossRetryAfter } : undefined,
      );
    }
    return jsonResponse(502, {
      code: 'OSS_PUT_REJECTED',
      error: `Attachment upload rejected (HTTP ${putRes.status})`,
      upstreamStatus: putRes.status,
      retryable: false,
      hasAccelerate,
      ...cleanupExtra,
    });
  } catch (err) {
    await wrapped.cancelForCleanup();
    const cleaned = await cleanupPresignedObject(key);
    const cleanupExtra = !cleaned ? { cleanupPendingKey: key } : {};
    if (request.signal?.aborted) {
      return jsonResponse(408, {
        code: 'UPLOAD_ABORTED',
        error: 'Attachment upload aborted',
        retryable: false,
        hasAccelerate,
        ...cleanupExtra,
      });
    }
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return jsonResponse(isTimeout ? 504 : 502, {
      code: isTimeout ? 'OSS_PUT_TIMEOUT' : 'OSS_PUT_NETWORK_ERROR',
      error: isTimeout ? 'Attachment upload timed out' : 'Attachment upload failed',
      retryable: true,
      hasAccelerate,
      ...cleanupExtra,
    });
  }
}
