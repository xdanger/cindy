/**
 * Browser WebSocket wrapper that authenticates through the thin Cloudflare Worker edge proxy
 * using a 30-second `HttpOnly; SameSite=Strict` cookie ticket (never placing tokens in URLs).
 */
import type { BinarySocket } from '@cindy/agent-net/portable';
import type { WsLike } from '@cindy/device-link';

async function plantWsTicket(
  authorization: string,
  service: 'device-link' | 'agent-net',
): Promise<string | null> {
  const res = await fetch('/proxy/ws-ticket', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ authorization, service }),
  });
  if (!res.ok) {
    throw new Error(`WS_TICKET_${res.status}`);
  }
  try {
    const data = (await res.json()) as { ticketId?: unknown };
    return typeof data?.ticketId === 'string' && data.ticketId ? data.ticketId : null;
  } catch {
    return null;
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
      const ticketId = await plantWsTicket(authHeader, 'agent-net');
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
  opts?: { beforeOpen?: () => void },
): Promise<WsLike> {
  const authHeader = headers?.authorization ?? headers?.Authorization ?? '';
  let ticketId: string | null = null;
  if (authHeader) {
    ticketId = await plantWsTicket(authHeader, 'device-link');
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
