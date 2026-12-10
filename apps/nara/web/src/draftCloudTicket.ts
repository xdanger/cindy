import { raceWithAbort } from './browserUtils';
import { diagnosticsReporter } from './diagnosticsReporter';
import type { ThreadDraftSyncStore } from './draftSync';
import type { SyncedThreadDraft } from './draftSyncModel';
import type { DraftCloudAuthProvider } from './newThreadDraftModel';
import type { NewThreadDraftStore } from './newThreadDraftStore';

export interface DraftCloudSession {
  scope: string;
  threadScope?: string;
  region: 'cn' | 'global';
  isLeader: boolean;
}

export interface NormalizedDraftCloudSession {
  scope: string;
  threadScope: string;
  region: 'cn' | 'global';
  isLeader: boolean;
}

export interface DraftCloudWebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface DraftCloudSocketOptions {
  clientId?: string;
  newThreadStore: NewThreadDraftStore;
  threadStore: ThreadDraftSyncStore;
  authProvider?: DraftCloudAuthProvider | null;
  fetchFn?: typeof fetch;
  webSocketFactory?: (url: string) => DraftCloudWebSocketLike;
  buildWsUrl?: (region: 'cn' | 'global', ticketId: string, clientId: string) => string;
  threadSendDebounceMs?: number;
  heartbeatIntervalMs?: number;
  pongTimeoutMs?: number;
  ackTimeoutMs?: number;
  wsTicketTimeoutMs?: number;
  wsAuthTimeoutMs?: number;
  wsConnectTimeoutMs?: number;
  now?: () => number;
}

export interface PendingThreadEntry {
  scope: string;
  threadId: string;
  draft: SyncedThreadDraft;
  baseServerSeq: number;
}

export type DraftWsTicketResult =
  | { status: 'ok'; ticketId: string; region: 'cn' | 'global' }
  | { status: 'unauthorized' }
  | { status: 'pending-auth' }
  | { status: 'failed' };

const AUTH_WAIT_TIMEOUT = Symbol('auth-wait-timeout');
const AUTH_WAIT_ABORTED = Symbol('auth-wait-aborted');

export function normalizeDraftCloudSession(
  next: DraftCloudSession | null,
): NormalizedDraftCloudSession | null {
  if (!next || !next.scope || (next.region !== 'cn' && next.region !== 'global')) {
    return null;
  }
  return {
    scope: next.scope,
    threadScope: next.threadScope?.trim() || next.scope,
    region: next.region,
    isLeader: Boolean(next.isLeader),
  };
}

export function defaultBuildWsUrl(
  region: 'cn' | 'global',
  ticketId: string,
  clientId: string,
): string {
  const query = `region=${encodeURIComponent(region)}&ws_ticket=${encodeURIComponent(ticketId)}&clientId=${encodeURIComponent(clientId)}&snapshotV=2`;
  if (typeof window === 'undefined' || !window.location?.host) {
    return `wss://runcindy.com/proxy/drafts/ws?${query}`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/proxy/drafts/ws?${query}`;
}

export function defaultWebSocketFactory(url: string): DraftCloudWebSocketLike {
  return new WebSocket(url) as unknown as DraftCloudWebSocketLike;
}

export function hasAnyThreadDraftContent(draft: SyncedThreadDraft): boolean {
  return Boolean(draft.text || draft.attachments.length > 0 || draft.stashedDrafts.length > 0);
}

export function buildThreadDraftWirePayload(entry: PendingThreadEntry): Record<string, unknown> {
  return {
    threadId: entry.threadId,
    text: entry.draft.text,
    attachments: entry.draft.attachments,
    stashedDrafts: entry.draft.stashedDrafts,
    rev: entry.draft.rev,
    baseServerSeq: entry.baseServerSeq,
    updatedAt: entry.draft.updatedAt,
    fields: entry.draft.fields,
  };
}

export async function waitForAuthLookup<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ kind: 'resolved'; value: T } | { kind: 'timeout' } | { kind: 'aborted' }> {
  if (signal?.aborted) return { kind: 'aborted' };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const raced: Promise<T | typeof AUTH_WAIT_TIMEOUT> =
    timeoutMs > 0
      ? Promise.race([
          promise,
          new Promise<typeof AUTH_WAIT_TIMEOUT>((resolve) => {
            timer = setTimeout(() => resolve(AUTH_WAIT_TIMEOUT), timeoutMs);
          }),
        ])
      : promise;
  try {
    const outcome = await raceWithAbort<T | typeof AUTH_WAIT_TIMEOUT>(
      raced,
      signal,
      () => AUTH_WAIT_ABORTED,
    );
    return outcome === AUTH_WAIT_TIMEOUT
      ? { kind: 'timeout' }
      : { kind: 'resolved', value: outcome };
  } catch (reason) {
    if (reason === AUTH_WAIT_ABORTED) return { kind: 'aborted' };
    throw reason;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function requestDraftWsTicket(opts: {
  fetchFn: typeof fetch;
  token: string;
  region: 'cn' | 'global';
  forceRefresh: boolean;
  timeoutMs: number;
  controller: AbortController | null;
  shouldReportNetworkError: () => boolean;
}): Promise<DraftWsTicketResult> {
  const { fetchFn, token, region, forceRefresh, timeoutMs, controller, shouldReportNetworkError } =
    opts;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ticketTimedOut = false;
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      ticketTimedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  try {
    const res = await fetchFn('/proxy/ws-ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        authorization: `Bearer ${token}`,
        service: 'draft-sync',
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (res.status === 401 || res.status === 403) {
      if (res.status === 403 || forceRefresh) {
        diagnosticsReporter.record({
          level: 'warn',
          category: 'sync-error',
          code: 'DRAFT_WS_TICKET_FAILED',
          message: `Draft sync ticket unauthorized (${res.status})`,
          meta: { status: res.status },
        });
      }
      return { status: 'unauthorized' };
    }
    if (!res.ok) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'sync-error',
        code: 'DRAFT_WS_TICKET_FAILED',
        message: `Draft sync ticket failed (${res.status})`,
        meta: { status: res.status },
      });
      return { status: 'failed' };
    }
    let body: { ok?: boolean; ticketId?: string } | null = null;
    try {
      body = (await res.json()) as { ok?: boolean; ticketId?: string } | null;
    } catch (jsonError) {
      if (!(jsonError instanceof SyntaxError) || ticketTimedOut || controller?.signal.aborted) {
        throw jsonError;
      }
    }
    if (!body?.ok || typeof body.ticketId !== 'string' || !body.ticketId) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'sync-error',
        code: 'DRAFT_WS_TICKET_INVALID',
        message: 'Draft sync ticket response was invalid',
      });
      return { status: 'failed' };
    }
    return { status: 'ok', ticketId: body.ticketId, region };
  } catch {
    if (shouldReportNetworkError()) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'sync-error',
        code: ticketTimedOut ? 'DRAFT_WS_TICKET_TIMEOUT' : 'DRAFT_WS_TICKET_NETWORK_ERROR',
        message: ticketTimedOut
          ? 'Draft sync ticket request timed out'
          : 'Draft sync ticket request rejected by network',
      });
    }
    return { status: 'failed' };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function makeDraftScopeFromAuth(
  auth: {
    authenticated?: boolean;
    region?: string | null;
    user?: { id?: string | null; orgId?: string | null } | null;
  } | null | undefined,
): { scope: string; threadScope: string; region: 'cn' | 'global' } | null {
  if (!auth?.authenticated) return null;
  if (auth.region !== 'cn' && auth.region !== 'global') return null;
  const userId = auth.user?.id?.trim();
  if (!userId) return null;
  const orgId = auth.user?.orgId?.trim() ?? '';
  return {
    scope: `${auth.region}:${userId}:${orgId}`,
    threadScope: `${auth.region}:${userId}`,
    region: auth.region,
  };
}
