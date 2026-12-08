import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnosticsReporter } from '../diagnosticsReporter';
import {
  AGENT_NET_WS_TICKET_TIMEOUT_MS,
  createProxiedBinarySocket,
  openProxiedDeviceLinkWebSocket,
} from './wsTicketSocket';

describe('wsTicketSocket weak-network timeouts and abort cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Basis: Hanging `/proxy/ws-ticket` fetches on blackholed weak networks previously had no timeout
  // and were never aborted when sockets closed, wedging reconnects and leaking browser connections.
  // Coverage gap: `wsTicketSocket.ts` had no dedicated unit tests for timeout or close-time abort.
  // Minimal failing input: fetch never resolves unless its AbortSignal fires.
  // Tier: unit
  it('aborts and rejects openProxiedDeviceLinkWebSocket with WS_TICKET_TIMEOUT when ticket minting hangs', async () => {
    vi.useFakeTimers();
    const seenSignals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal) seenSignals.push(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const wsCtor = vi.fn();
    vi.stubGlobal('WebSocket', wsCtor);

    const openPromise = openProxiedDeviceLinkWebSocket(
      'wss://runcindy.com/proxy/cn/device-link/ws',
      { authorization: 'Bearer test-token' },
      { timeoutMs: 2_500 },
    );
    const caught = openPromise.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(2_499);
    expect(seenSignals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('WS_TICKET_TIMEOUT');
    expect(seenSignals[0]?.aborted).toBe(true);
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('aborts openProxiedDeviceLinkWebSocket immediately when caller signal aborts', async () => {
    const external = new AbortController();
    let fetchAborted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              fetchAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      }),
    );

    const openPromise = openProxiedDeviceLinkWebSocket(
      'wss://runcindy.com/proxy/cn/device-link/ws',
      { authorization: 'Bearer test-token' },
      { signal: external.signal },
    );
    external.abort();

    await expect(openPromise).rejects.toThrow('WS_TICKET_ABORTED');
    expect(fetchAborted).toBe(true);
  });

  it('rejects openProxiedDeviceLinkWebSocket before beforeOpen when signal is already aborted without auth header', async () => {
    const external = new AbortController();
    external.abort();
    const beforeOpen = vi.fn();
    const wsCtor = vi.fn();
    vi.stubGlobal('WebSocket', wsCtor);

    await expect(
      openProxiedDeviceLinkWebSocket('wss://runcindy.com/proxy/cn/device-link/ws', undefined, {
        signal: external.signal,
        beforeOpen,
      }),
    ).rejects.toThrow('WS_TICKET_ABORTED');
    expect(beforeOpen).not.toHaveBeenCalled();
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('aborts in-flight ticket fetch when createProxiedBinarySocket.close() is called early', async () => {
    let ticketSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        ticketSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }),
    );
    const wsCtor = vi.fn();
    vi.stubGlobal('WebSocket', wsCtor);

    const sock = createProxiedBinarySocket('wss://runcindy.com/proxy/cn/agent-net/ws', {
      authorization: 'AgentNet proof',
    });
    const onError = vi.fn();
    const onClose = vi.fn();
    sock.onerror = onError;
    sock.onclose = onClose;

    expect(ticketSignal).toBeDefined();
    expect(ticketSignal?.aborted).toBe(false);

    sock.close();
    await Promise.resolve();
    await Promise.resolve();

    expect(ticketSignal?.aborted).toBe(true);
    expect(wsCtor).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('fails createProxiedBinarySocket with error+close(1006) when ticket minting times out', async () => {
    vi.useFakeTimers();
    let ticketAborted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              ticketAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      }),
    );
    const wsCtor = vi.fn();
    vi.stubGlobal('WebSocket', wsCtor);

    const sock = createProxiedBinarySocket('wss://runcindy.com/proxy/cn/agent-net/ws', {
      authorization: 'AgentNet proof',
    });
    const errors: string[] = [];
    const closes: number[] = [];
    sock.onerror = (ev) => errors.push(ev.message ?? '');
    sock.onclose = (ev) => closes.push(ev.code);

    await vi.advanceTimersByTimeAsync(AGENT_NET_WS_TICKET_TIMEOUT_MS);
    await Promise.resolve();
    await Promise.resolve();

    expect(ticketAborted).toBe(true);
    expect(errors).toEqual(['WS_TICKET_TIMEOUT']);
    expect(closes).toEqual([1006]);
    expect(sock.readyState).toBe(3);
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('rejects with WS_TICKET_TIMEOUT instead of opening a ticketless socket when response body stalls', async () => {
    vi.useFakeTimers();
    const beforeOpen = vi.fn();
    const wsCtor = vi.fn();
    vi.stubGlobal('WebSocket', wsCtor);
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const res = {
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new DOMException('Aborted', 'AbortError')),
                { once: true },
              );
            }),
        } as unknown as Response;
        return Promise.resolve(res);
      }),
    );

    const openPromise = openProxiedDeviceLinkWebSocket(
      'wss://runcindy.com/proxy/cn/device-link/ws',
      { authorization: 'Bearer test-token' },
      { timeoutMs: 2_500, beforeOpen },
    );
    const caught = openPromise.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(2_500);
    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('WS_TICKET_TIMEOUT');
    expect(beforeOpen).not.toHaveBeenCalled();
    expect(wsCtor).not.toHaveBeenCalled();
  });

  it('records WS_TICKET_INVALID on malformed JSON or missing ticketId and WS_TICKET_NETWORK_ERROR on body read failure', async () => {
    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    const wsCtor = vi.fn().mockImplementation(() => ({ close: vi.fn() }));
    vi.stubGlobal('WebSocket', wsCtor);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true }),
      } as unknown as Response),
    );
    await openProxiedDeviceLinkWebSocket('wss://runcindy.com/proxy/cn/device-link/ws', {
      authorization: 'Bearer test-token',
    });
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'WS_TICKET_INVALID',
        meta: { service: 'device-link' },
      }),
    );

    recordSpy.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      } as unknown as Response),
    );
    await openProxiedDeviceLinkWebSocket('wss://runcindy.com/proxy/cn/device-link/ws', {
      authorization: 'Bearer test-token',
    });
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'WS_TICKET_INVALID',
        meta: { service: 'device-link' },
      }),
    );

    recordSpy.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.reject(new TypeError('network stream closed')),
      } as unknown as Response),
    );
    await expect(
      openProxiedDeviceLinkWebSocket('wss://runcindy.com/proxy/cn/device-link/ws', {
        authorization: 'Bearer test-token',
      }),
    ).rejects.toThrow('network stream closed');
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'WS_TICKET_NETWORK_ERROR',
        meta: { service: 'device-link' },
      }),
    );
  });
});
