/**
 * Browser WebSocket wrapper that authenticates through the thin Cloudflare Worker edge proxy
 * using a 30-second `HttpOnly; SameSite=Strict` cookie ticket (never placing tokens in URLs).
 */
import type { BinarySocket } from '@cindy/agent-net/portable';
import type { WsLike } from '@cindy/device-link';
import { diagnosticsReporter } from '../diagnosticsReporter';

/**
 * HTTP timeout for Device Link `/proxy/ws-ticket` minting (`DeviceLinkClient` arms its WebSocket
 * handshake timer only after `openProxiedDeviceLinkWebSocket` resolves, so 20s gives slow weak
 * links a full HTTP budget without letting blackholed fetches wedge reconnect indefinitely).
 */
export const WS_TICKET_TIMEOUT_MS = 20_000;
/**
 * `PortableUplink.open()` enforces a 10s total handshake timer starting as soon as
 * `createProxiedBinarySocket()` returns and calls `wrapper.close()` (which aborts the ticket
 * fetch) on expiry. Match that 10s ceiling so slow 7-9s tickets can still complete their upgrade
 * while standalone callers still have a hard bound.
 */
export const AGENT_NET_WS_TICKET_TIMEOUT_MS = 10_000;

async function plantWsTicket(
  authorization: string,
  service: 'device-link' | 'agent-net',
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string | null> {
  const defaultTimeoutMs =
    service === 'agent-net' ? AGENT_NET_WS_TICKET_TIMEOUT_MS : WS_TICKET_TIMEOUT_MS;
  const timeoutMs = opts?.timeoutMs ?? defaultTimeoutMs;
  const external = opts?.signal;
  if (external?.aborted) {
    throw new Error('WS_TICKET_ABORTED');
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onExternalAbort = () => controller?.abort();
  if (external && controller) {
    external.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  let recordedHttpFailure = false;
  try {
    const res = await fetch('/proxy/ws-ticket', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ authorization, service }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      recordedHttpFailure = true;
      diagnosticsReporter.record({
        level: 'warn',
        category: 'transport-issue',
        code: `WS_TICKET_${res.status}`,
        message: `WebSocket ticket request failed (${res.status})`,
        meta: { service, status: res.status },
      });
      throw new Error(`WS_TICKET_${res.status}`);
    }
    try {
      const data = (await res.json()) as { ticketId?: unknown };
      if (typeof data?.ticketId === 'string' && data.ticketId) {
        return data.ticketId;
      }
      diagnosticsReporter.record({
        level: 'warn',
        category: 'transport-issue',
        code: 'WS_TICKET_INVALID',
        message: 'WebSocket ticket response was invalid',
        meta: { service },
      });
      return null;
    } catch (jsonError) {
      if (jsonError instanceof SyntaxError && !timedOut && !external?.aborted && !controller?.signal.aborted) {
        diagnosticsReporter.record({
          level: 'warn',
          category: 'transport-issue',
          code: 'WS_TICKET_INVALID',
          message: 'WebSocket ticket response was invalid',
          meta: { service },
        });
        return null;
      }
      throw jsonError;
    }
  } catch (error) {
    if (timedOut) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'transport-issue',
        code: 'WS_TICKET_TIMEOUT',
        message: 'WebSocket ticket request timed out',
        meta: { service, timeoutMs },
      });
      throw new Error('WS_TICKET_TIMEOUT');
    }
    if (external?.aborted) {
      throw new Error('WS_TICKET_ABORTED');
    }
    if (!recordedHttpFailure) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'transport-issue',
        code: 'WS_TICKET_NETWORK_ERROR',
        message: 'WebSocket ticket request rejected by network',
        meta: { service },
      });
    }
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (external && controller) {
      external.removeEventListener('abort', onExternalAbort);
    }
  }
}

function appendWsTicketQuery(wsUrl: string, ticketId: string | null): string {
  if (!ticketId) return wsUrl;
  try {
    const u = new URL(wsUrl);
    u.searchParams.set('ws_ticket', ticketId);
    return u.toString();
  } catch {
    const sep = wsUrl.includes('?') ? '&' : '?';
    return `${wsUrl}${sep}ws_ticket=${encodeURIComponent(ticketId)}`;
  }
}

/**
 * Creates a `BinarySocket` for `PortableAgentNetClient.connect()` (which expects a synchronous return).
 * Buffers early sends until the ticket cookie is planted and the native browser WebSocket opens.
 */
export function createProxiedBinarySocket(wsUrl: string, headers: Record<string, string>): BinarySocket {
  let inner: WebSocket | null = null;
  let closed = false;
  let readyState = 0; // CONNECTING
  const pendingSends: Array<string | Uint8Array> = [];
  const ticketAbort = typeof AbortController === 'function' ? new AbortController() : null;

  const wrapper: BinarySocket = {
    get readyState() {
      return inner ? inner.readyState : readyState;
    },
    set readyState(v: number) {
      readyState = v;
    },
    get bufferedAmount() {
      return inner ? inner.bufferedAmount : 0;
    },
    binaryType: 'arraybuffer',
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string | Uint8Array) {
      if (closed) return;
      if (inner && inner.readyState === WebSocket.OPEN) {
        inner.send(data instanceof Uint8Array ? new Uint8Array(data) : data);
      } else {
        pendingSends.push(data);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      readyState = 3;
      pendingSends.length = 0;
      ticketAbort?.abort();
      try {
        inner?.close();
      } catch {
        // ignore
      }
    },
  };

  const authHeader = headers.authorization ?? headers.Authorization ?? '';
  void (async () => {
    try {
      const ticketId = await plantWsTicket(authHeader, 'agent-net', {
        signal: ticketAbort?.signal,
      });
      if (closed) return;
      const ws = new WebSocket(appendWsTicketQuery(wsUrl, ticketId));
      ws.binaryType = 'arraybuffer';
      inner = ws;
      ws.onopen = () => {
        if (closed) {
          ws.close();
          return;
        }
        readyState = WebSocket.OPEN;
        for (const item of pendingSends.splice(0)) {
          ws.send(item instanceof Uint8Array ? new Uint8Array(item) : item);
        }
      };
      ws.onmessage = (ev) => {
        wrapper.onmessage?.({ data: ev.data });
      };
      ws.onerror = () => {
        wrapper.onerror?.({ message: 'WebSocket connection error' });
      };
      ws.onclose = (ev) => {
        closed = true;
        readyState = WebSocket.CLOSED;
        wrapper.onclose?.({ code: ev.code });
      };
    } catch (error) {
      if (closed) return;
      closed = true;
      readyState = 3;
      wrapper.onerror?.({ message: error instanceof Error ? error.message : String(error) });
      wrapper.onclose?.({ code: 1006 });
    }
  })();

  return wrapper;
}

/**
 * Creates a `WsLike` (Node-style EventEmitter WebSocket) for `DeviceLinkClient` legacy fallback.
 */
export async function openProxiedDeviceLinkWebSocket(
  wsUrl: string,
  headers?: Record<string, string>,
  opts?: { beforeOpen?: () => void; signal?: AbortSignal; timeoutMs?: number },
): Promise<WsLike> {
  if (opts?.signal?.aborted) {
    throw new Error('WS_TICKET_ABORTED');
  }
  const authHeader = headers?.authorization ?? headers?.Authorization ?? '';
  let ticketId: string | null = null;
  if (authHeader) {
    ticketId = await plantWsTicket(authHeader, 'device-link', {
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs,
    });
  }
  if (opts?.signal?.aborted) {
    throw new Error('WS_TICKET_ABORTED');
  }
  opts?.beforeOpen?.();
  const ws = new WebSocket(appendWsTicketQuery(wsUrl, ticketId));
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const emit = (event: string, ...args: unknown[]) => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) fn(...args);
  };

  ws.onopen = () => emit('open');
  ws.onmessage = (ev) => emit('message', typeof ev.data === 'string' ? ev.data : String(ev.data));
  ws.onerror = () => emit('error', new Error('WebSocket error'));
  ws.onclose = (ev) => emit('close', ev.code, ev.reason);

  const adapter: WsLike = {
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
    on(event: string, fn: (...args: any[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    },
  };

  return adapter;
}
