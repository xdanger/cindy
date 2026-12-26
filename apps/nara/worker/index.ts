import { resolveDeployment, type DeploymentResult } from './deployment';
import { applyResponseHeaders, isLocalhost, isSameOrigin, jsonResponse } from './http';
import {
  defaultDiagnosticsLimiter,
  defaultDraftsLimiter,
  defaultTurnLimiter,
  type DiagnosticsIngestLimiter,
  type TurnCredentialLimiter,
} from './rateLimit';
import { handleAssetRequest } from './routes/assets';
import {
  handleSandboxRequest,
  isBlockedSandboxPathOnMainHost,
  isSandboxRequest,
} from './routes/sandbox';
import { handleDiagnosticsRequest } from './routes/diagnostics';
import { handleDraftsRequest, matchDraftsRoute } from './routes/drafts';
import {
  handleLegacyMediaUploadRequest,
  matchLegacyMediaUploadRegion,
} from './routes/legacyMediaUpload';
import { handleTurnCredentialsRequest } from './routes/turn';
import { handleUpstreamProxyRequest } from './routes/upstreamProxy';
import { handleWsTicketRequest } from './routes/wsTicket';
import type { WorkerEnv, WorkerExecutionContext } from './types';

export {
  DraftSyncHub,
  type DraftSyncDurableObjectState,
  type DraftSyncHubEnv,
  type DraftSyncNewThreadRecord,
  type DraftSyncSnapshot,
  type DraftSyncThreadRecord,
  type DraftSyncWebSocket,
} from './draftSyncHub';
export type { CloudNewThreadDraft } from './draftSchema';
export {
  createDiagnosticsIngestLimiter,
  createTurnCredentialLimiter,
  type DiagnosticsIngestLimiter,
  type DiagnosticsIngestLimiterOptions,
  type TurnCredentialLimiter,
  type TurnCredentialLimiterOptions,
} from './rateLimit';
export {
  UPSTREAM_ORIGINS,
  type DiagnosticsR2Bucket,
  type DraftSyncHubNamespace,
  type DraftSyncHubStub,
  type DraftsR2Bucket,
  type DraftsR2Conditional,
  type DraftsR2ListResult,
  type DraftsR2Object,
  type ProxyRegion,
  type ProxyService,
  type WorkerEnv,
} from './types';

const deployedVersionByAssets = new WeakMap<NonNullable<WorkerEnv['ASSETS']>, string>();

function warmDeployedVersion(env: WorkerEnv, origin: string): Promise<string | null> | null {
  const assets = env.ASSETS;
  if (!assets || deployedVersionByAssets.has(assets)) return null;
  return (async (): Promise<string | null> => {
    try {
      const res = await assets.fetch(new Request(new URL('/version.json', origin).toString()));
      if (!res.ok) return null;
      const data = (await res.json()) as { version?: unknown } | null;
      const version = typeof data?.version === 'string' ? data.version.trim() : '';
      if (!version || version === 'dev') return null;
      deployedVersionByAssets.set(assets, version);
      return version;
    } catch {
      return null;
    }
  })();
}

const IP_LITERAL_HOST_RE = /^(?:\d+(?:\.\d+){3}|\[.*\])$/;

function isLocalDevelopmentHost(hostname: string): boolean {
  return isLocalhost(hostname) || IP_LITERAL_HOST_RE.test(hostname);
}

function misconfiguredResponse(url: URL, result: DeploymentResult): Response | null {
  if (result.ok || isLocalDevelopmentHost(url.hostname)) return null;
  if (url.pathname === '/proxy/health') {
    return jsonResponse(503, { ok: false, service: 'nara', error: result.error });
  }
  if (url.pathname.startsWith('/proxy/')) return null;
  return new Response(`This deployment is not configured. ${result.error}`, {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function routeRequest(
  request: Request,
  url: URL,
  env: WorkerEnv,
  upstreamFetch: typeof fetch,
  turnLimiter: TurnCredentialLimiter,
  diagnosticsLimiter: DiagnosticsIngestLimiter,
  draftsLimiter: DiagnosticsIngestLimiter,
  ctx?: WorkerExecutionContext,
): Promise<Response> {
  if (url.pathname === '/proxy/health') {
    return jsonResponse(200, { ok: true, service: 'nara', regions: ['cn', 'global'] });
  }
  if (!url.pathname.startsWith('/proxy/')) {
    return handleAssetRequest(request, url, env.ASSETS);
  }
  if (!isSameOrigin(request, url)) {
    return jsonResponse(403, { error: 'Forbidden origin' });
  }
  if (url.pathname === '/proxy/ws-ticket') {
    return handleWsTicketRequest(request, url);
  }
  if (url.pathname === '/proxy/turn-credentials') {
    return handleTurnCredentialsRequest(request, url, env, upstreamFetch, turnLimiter);
  }
  if (url.pathname === '/proxy/diagnostics') {
    return handleDiagnosticsRequest(request, url, env, upstreamFetch, diagnosticsLimiter);
  }
  const draftsRoute = matchDraftsRoute(url.pathname);
  if (draftsRoute) {
    return handleDraftsRequest(request, url, draftsRoute, env, upstreamFetch, draftsLimiter);
  }
  const legacyMediaRegion = matchLegacyMediaUploadRegion(url.pathname);
  if (legacyMediaRegion) {
    return handleLegacyMediaUploadRequest(request, url, legacyMediaRegion, upstreamFetch, ctx);
  }
  return handleUpstreamProxyRequest(request, url, upstreamFetch);
}

const defaultUpstreamFetch: typeof fetch = (input, init) => fetch(input, init);

export async function handleProxyRequest(
  request: Request,
  env: WorkerEnv,
  upstreamFetch: typeof fetch = defaultUpstreamFetch,
  turnLimiter: TurnCredentialLimiter = defaultTurnLimiter,
  diagnosticsLimiter: DiagnosticsIngestLimiter = defaultDiagnosticsLimiter,
  draftsLimiter: DiagnosticsIngestLimiter = defaultDraftsLimiter,
  ctx?: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const deploymentResult = resolveDeployment(env);
  const deployment = deploymentResult.ok ? deploymentResult.deployment : null;
  const sandboxOrigin = deployment?.sandboxOrigin ?? null;
  if (isSandboxRequest(url, deployment)) {
    return handleSandboxRequest(request, url, deployment);
  }
  if (isBlockedSandboxPathOnMainHost(url, deployment)) {
    return applyResponseHeaders(
      new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      }),
      url,
      { isProxyPath: true, deployedVersion: null, sandboxOrigin },
    );
  }
  const misconfigured = misconfiguredResponse(url, deploymentResult);
  if (misconfigured) {
    return applyResponseHeaders(misconfigured, url, {
      isProxyPath: true,
      deployedVersion: null,
      sandboxOrigin,
    });
  }
  const isProxyPath = url.pathname.startsWith('/proxy/');
  const isWebSocketUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
  const warmPromise = isProxyPath && !isWebSocketUpgrade ? warmDeployedVersion(env, url.origin) : null;
  if (warmPromise && typeof ctx?.waitUntil === 'function') {
    ctx.waitUntil(warmPromise);
  }

  const response = await routeRequest(
    request,
    url,
    env,
    upstreamFetch,
    turnLimiter,
    diagnosticsLimiter,
    draftsLimiter,
    ctx,
  );
  if (response.status === 101 || (isWebSocketUpgrade && response.status < 400)) {
    return response;
  }
  const deployedVersion =
    isProxyPath && !isWebSocketUpgrade && env.ASSETS ? (deployedVersionByAssets.get(env.ASSETS) ?? null) : null;
  return applyResponseHeaders(response, url, { isProxyPath, deployedVersion, sandboxOrigin });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: WorkerExecutionContext): Promise<Response> {
    return handleProxyRequest(
      request,
      env,
      defaultUpstreamFetch,
      defaultTurnLimiter,
      defaultDiagnosticsLimiter,
      defaultDraftsLimiter,
      ctx,
    );
  },
};
