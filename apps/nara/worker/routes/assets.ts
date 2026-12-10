import { jsonResponse } from '../http';
import type { WorkerEnv } from '../types';

const NON_SPA_ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|wasm|map|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|webmanifest|txt|xml)$/i;
const LOCALIZED_ANNOUNCEMENTS_RE = /^\/announcements\/[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*\.json$/;
const CONDITIONAL_REQUEST_HEADERS = ['if-none-match', 'if-modified-since'] as const;

function isSpaFallbackCandidate(request: Request, pathname: string): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (pathname.startsWith('/assets/') || pathname.startsWith('/announcements/')) return false;
  return !NON_SPA_ASSET_EXT_RE.test(pathname);
}

function uncachedNotFoundResponse(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'cache-control': 'no-store' },
  });
}

export async function handleAssetRequest(
  request: Request,
  url: URL,
  assets: WorkerEnv['ASSETS'],
): Promise<Response> {
  if (!assets) {
    return jsonResponse(404, { error: 'Not found' });
  }
  const assetRes = await assets.fetch(request);
  if (
    url.pathname.startsWith('/assets/') &&
    (assetRes.status === 404 ||
      (assetRes.status === 200 && (assetRes.headers.get('content-type') ?? '').toLowerCase().includes('text/html')))
  ) {
    return uncachedNotFoundResponse();
  }
  if (assetRes.status === 404) {
    if (isSpaFallbackCandidate(request, url.pathname)) {
      const indexHeaders = new Headers();
      for (const header of CONDITIONAL_REQUEST_HEADERS) {
        const value = request.headers.get(header);
        if (value) indexHeaders.set(header, value);
      }
      const indexRes = await assets.fetch(
        new Request(new URL('/', url.origin).toString(), {
          method: request.method,
          headers: indexHeaders,
        }),
      );
      if (indexRes.ok || indexRes.status === 304) {
        const headers = new Headers(indexRes.headers);
        headers.set('cache-control', 'no-cache');
        return new Response(indexRes.status === 304 ? null : indexRes.body, {
          status: indexRes.status,
          statusText: indexRes.statusText,
          headers,
        });
      }
    }
    return uncachedNotFoundResponse();
  }

  const isAnnouncementsManifest =
    url.pathname === '/announcements.json' || LOCALIZED_ANNOUNCEMENTS_RE.test(url.pathname);
  if (
    url.pathname === '/version.json' ||
    isAnnouncementsManifest ||
    url.pathname === '/site.webmanifest' ||
    url.pathname === '/sw.js'
  ) {
    const headers = new Headers(assetRes.headers);
    if (url.pathname === '/version.json') {
      headers.set('cache-control', 'no-cache, no-store, must-revalidate');
    } else if (isAnnouncementsManifest) {
      headers.set('cache-control', 'no-cache, must-revalidate');
    } else if (url.pathname === '/site.webmanifest') {
      headers.set('content-type', 'application/manifest+json; charset=utf-8');
      headers.set('cache-control', 'no-cache');
    } else if (url.pathname === '/sw.js') {
      headers.set('content-type', 'application/javascript; charset=utf-8');
      headers.set('cache-control', 'no-cache, no-store, must-revalidate');
      headers.set('service-worker-allowed', '/');
    }
    return new Response(assetRes.status === 304 ? null : assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  }
  return assetRes;
}
