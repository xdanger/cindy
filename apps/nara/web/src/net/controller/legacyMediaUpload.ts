import { translateRuntime } from '../../i18n/runtimeBridge';
import {
  MAX_LEGACY_UPLOAD_RETRY_AFTER_MS,
  parseRetryAfterHeaderMs,
  sleepWithAbort,
} from './constants';
import type { ControllerContext } from './types';

export interface LegacyUploadGuards {
  signal?: AbortSignal;
  assertCurrent: () => void;
  assertSameSession: () => void;
}

export function deleteLegacyMediaObject(
  ctx: ControllerContext,
  key: string,
  assertCurrent?: () => void,
): Promise<void> {
  return ctx
    .officialFetch('device-link', '/api/device-link/media', {
      method: 'DELETE',
      body: { key },
      timeoutMs: 5_000,
      ...(assertCurrent ? { assertCurrent } : {}),
    })
    .then(
      () => undefined,
      () => undefined,
    );
}

function classifyDirectPutErrorCode(status: number): string {
  if (status === 408 || status === 504) return 'OSS_PUT_TIMEOUT';
  if (status === 429) return 'OSS_PUT_RATE_LIMITED';
  if (status === 413) return 'MEDIA_TOO_LARGE';
  if (status >= 500) return 'OSS_PUT_UPSTREAM_ERROR';
  return 'OSS_PUT_REJECTED';
}

export async function uploadLegacyMediaDirect(
  ctx: ControllerContext,
  uploadBlob: Blob,
  contentType: string,
  ext: string,
  opts: LegacyUploadGuards,
): Promise<string> {
  const presigned = await ctx.officialFetch<{
    putUrl?: string;
    key?: string;
    accelerateUrl?: string;
  }>('device-link', '/api/device-link/media/presign-put', {
    method: 'POST',
    body: {
      size: uploadBlob.size,
      contentType,
      ext,
    },
    timeoutMs: 12_000,
    signal: opts.signal,
    assertCurrent: opts.assertCurrent,
  });
  if (!presigned?.putUrl || !presigned?.key) {
    throw new Error('Invalid attachment upload URL');
  }

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'x-oss-object-acl': 'private',
  };
  const urls = [
    presigned.putUrl,
    ...(presigned.accelerateUrl && presigned.accelerateUrl !== presigned.putUrl
      ? [presigned.accelerateUrl]
      : [presigned.putUrl]),
  ];

  try {
    let uploadedOk = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < urls.length; attempt += 1) {
      opts.assertCurrent();
      try {
        const res = await fetch(urls[attempt]!, {
          method: 'PUT',
          headers,
          body: uploadBlob,
          signal: opts.signal,
        });
        opts.assertCurrent();
        if (res.ok) {
          uploadedOk = true;
          break;
        }
        lastError = Object.assign(new Error(`Attachment upload failed (HTTP ${res.status})`), {
          code: classifyDirectPutErrorCode(res.status),
          status: res.status,
          upstreamStatus: res.status,
        });
        if (res.status !== 408 && res.status !== 429 && res.status < 500) break;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        lastError = err;
      }
    }
    if (!uploadedOk) {
      throw lastError instanceof Error ? lastError : new Error('Attachment upload failed');
    }
    return presigned.key;
  } catch (err) {
    await deleteLegacyMediaObject(ctx, presigned.key, opts.assertSameSession);
    throw err;
  }
}

async function readProxyUploadSuccessKey(
  ctx: ControllerContext,
  response: Response,
  opts: LegacyUploadGuards,
): Promise<string> {
  const headerKey = response.headers.get('x-nara-media-key')?.trim() ?? '';
  let bodyKey = '';
  try {
    const text = await response.text();
    if (text) {
      const raw = JSON.parse(text);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const candidate = (raw as { key?: unknown }).key;
        if (typeof candidate === 'string') {
          bodyKey = candidate.trim();
        }
      }
    }
  } catch (err) {
    if (!headerKey) {
      throw err;
    }
    if (opts.signal?.aborted) {
      await deleteLegacyMediaObject(ctx, headerKey, opts.assertSameSession);
      throw err;
    }
  }
  const key = bodyKey || headerKey;
  if (!key) {
    throw Object.assign(new Error('Invalid attachment upload response'), {
      code: 'INVALID_UPLOAD_RESPONSE',
      status: 502,
    });
  }
  return key;
}

export async function uploadLegacyMediaViaProxy(
  ctx: ControllerContext,
  uploadBlob: Blob,
  contentType: string,
  ext: string,
  opts: LegacyUploadGuards,
): Promise<string> {
  opts.assertCurrent();
  const initialToken = await ctx.awaitBoundedToken(ctx.auth.getAccessToken(), opts.signal);
  opts.assertCurrent();
  if (!initialToken) {
    throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  let token: string = initialToken;

  const putOnce = (route: 'default' | 'accelerate', authToken: string): Promise<Response> => {
    opts.assertCurrent();
    const params = new URLSearchParams({ ext });
    if (route === 'accelerate') {
      params.set('route', 'accelerate');
    }
    return fetch(`${ctx.proxyBase('device-link')}/media-upload?${params.toString()}`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: {
        authorization: `Bearer ${authToken}`,
        'content-type': contentType,
      },
      body: uploadBlob,
      signal: opts.signal,
    });
  };

  let route: 'default' | 'accelerate' = 'default';
  let refreshedToken = false;
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    opts.assertCurrent();
    let response = await putOnce(route, token);
    if (!response.ok) {
      opts.assertCurrent();
    }
    if (response.status === 401 && !refreshedToken) {
      refreshedToken = true;
      await response.body?.cancel().catch(() => undefined);
      const refreshed = await ctx.awaitBoundedToken(ctx.auth.refreshAccessToken(), opts.signal);
      opts.assertCurrent();
      if (!refreshed) {
        throw Object.assign(new Error(translateRuntime('runtime.errSessionExpired')), {
          code: 'UNAUTHORIZED',
          status: 401,
        });
      }
      token = refreshed;
      response = await putOnce(route, token);
      if (!response.ok) {
        opts.assertCurrent();
      }
    }

    if (response.ok) {
      return readProxyUploadSuccessKey(ctx, response, opts);
    }

    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = text ? JSON.parse(text) : null;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    const cleanupPendingKey =
      typeof parsed?.cleanupPendingKey === 'string' ? parsed.cleanupPendingKey.trim() : '';
    if (cleanupPendingKey) {
      await deleteLegacyMediaObject(ctx, cleanupPendingKey, opts.assertSameSession);
    }
    opts.assertCurrent();

    const code =
      typeof parsed?.code === 'string' && parsed.code.trim()
        ? parsed.code.trim()
        : `HTTP_${response.status}`;
    const message =
      typeof parsed?.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : typeof parsed?.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : `Attachment upload failed (HTTP ${response.status})`;
    const upstreamStatus =
      typeof parsed?.upstreamStatus === 'number' && Number.isFinite(parsed.upstreamStatus)
        ? parsed.upstreamStatus
        : undefined;
    const err = Object.assign(new Error(message), {
      code,
      status: response.status,
      ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
    });
    if (attempt === 0 && parsed?.retryable === true) {
      const retryAfterMs = parseRetryAfterHeaderMs(response.headers.get('retry-after'));
      if (retryAfterMs !== null) {
        if (retryAfterMs > MAX_LEGACY_UPLOAD_RETRY_AFTER_MS) {
          throw err;
        }
        if (retryAfterMs > 0) {
          await sleepWithAbort(retryAfterMs, opts.signal);
          opts.assertCurrent();
        }
      }
      route = parsed?.hasAccelerate === true ? 'accelerate' : 'default';
      lastError = err;
      continue;
    }
    throw err;
  }

  throw lastError instanceof Error ? lastError : new Error('Attachment upload failed');
}
