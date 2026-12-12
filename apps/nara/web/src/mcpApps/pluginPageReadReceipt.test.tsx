// @vitest-environment jsdom
import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clearThreadAttentionMock = vi.fn(
  async (_threadId: string, shouldCommit?: () => boolean) => {
    if (shouldCommit && !shouldCommit()) throw new Error('aborted');
  },
);

vi.mock('../api', () => ({
  api: {
    clearThreadAttention: (...args: [string, (() => boolean)?]) =>
      clearThreadAttentionMock(...args),
  },
}));

import { usePrimaryReadReceiptsAndBadge } from '../app/useAppNotifications';
import { READ_RECEIPT_DWELL_MS, ReadReceiptGate } from '../readReceipt';
import type { UnifiedThread } from '../types';

function makePluginPageThread(): UnifiedThread {
  return {
    id: 'dev-1::sess-page',
    sessionId: 'sess-page',
    executorId: 'dev-1',
    executorName: 'Studio',
    executorOnline: true,
    title: 'Release Radar',
    preview: '',
    status: 'active',
    source: 'plugin-page',
    pluginSession: { pluginId: 'pl-radar', name: 'Release Radar' },
    updatedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    messageCount: 0,
    running: false,
    needsYou: true,
    pinned: false,
    pendingInteractionCount: 0,
  };
}

function Harness({
  readyPluginPageThreadId,
  chatCovered,
  gate,
  deepLinkOnly = false,
}: {
  readyPluginPageThreadId: string | null;
  chatCovered: boolean;
  gate: ReadReceiptGate;
  deepLinkOnly?: boolean;
}) {
  const thread = makePluginPageThread();
  const threadsRef = useRef<UnifiedThread[]>(deepLinkOnly ? [] : [thread]);
  threadsRef.current = deepLinkOnly ? [] : [thread];
  const deepLinkThreadRef = useRef<UnifiedThread | null>(deepLinkOnly ? thread : null);
  deepLinkThreadRef.current = deepLinkOnly ? thread : null;
  const leadPaneHiddenByCollabRef = useRef(false);
  const chatCoveredRef = useRef(chatCovered);
  chatCoveredRef.current = chatCovered;
  const readyRef = useRef<string | null>(readyPluginPageThreadId);
  readyRef.current = readyPluginPageThreadId;
  const gateRef = useRef(gate);

  usePrimaryReadReceiptsAndBadge({
    shared: {
      threadsRef,
      deepLinkThreadRef,
      leadPaneHiddenByCollabRef,
    } as never,
    store: {
      historyLoadsInFlight: new Set<string>(),
    } as never,
    routing: {
      route: { kind: 'threads', threadId: thread.id, statusMode: 'active' },
      threadTabsByThread: {},
    } as never,
    session: {
      hasRenderedMessages: false,
      snapshot: {
        threadId: thread.id,
        loadingMessages: false,
        historyLoadsRev: 0,
        freshHistoryThreadId: null,
        freshHistoryRev: 0,
      },
    } as never,
    notifications: {
      notificationsEnabled: false,
      notificationCapability: 'denied',
      activeAttentionCount: 1,
      readReceiptGateRef: gateRef,
      readReceiptTick: 0,
      setReadReceiptTick: vi.fn(),
      getRouteChatThreadId: () => thread.id,
      getViewedThreadId: () => thread.id,
    } as never,
    bootstrapped: true,
    tabLeadership: 'leader',
    authenticated: true,
    chatCovered,
    chatCoveredRef,
    readyPluginPageThreadId,
    readyPluginPageThreadIdRef: readyRef,
  });
  return null;
}

describe('usePrimaryReadReceiptsAndBadge plugin-page readiness', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    clearThreadAttentionMock.mockClear();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('clears attention on a message-free plugin page only once ready and uncovered', async () => {
    const gate = new ReadReceiptGate();
    act(() => {
      root.render(<Harness readyPluginPageThreadId={null} chatCovered={false} gate={gate} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 100);
    });
    expect(clearThreadAttentionMock).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <Harness readyPluginPageThreadId="dev-1::sess-page" chatCovered={true} gate={gate} />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 100);
    });
    expect(clearThreadAttentionMock).not.toHaveBeenCalled();

    act(() => {
      root.render(
        <Harness readyPluginPageThreadId="dev-1::sess-page" chatCovered={false} gate={gate} />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 100);
    });
    expect(clearThreadAttentionMock).toHaveBeenCalledTimes(1);
    expect(clearThreadAttentionMock.mock.calls[0]?.[0]).toBe('dev-1::sess-page');
  });

  it('clears attention on a deep-linked plugin page outside the thread-list snapshot', async () => {
    const deepGate = new ReadReceiptGate();
    act(() => {
      root.render(
        <Harness
          readyPluginPageThreadId="dev-1::sess-page"
          chatCovered={false}
          gate={deepGate}
          deepLinkOnly
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 100);
    });
    expect(clearThreadAttentionMock).toHaveBeenCalledTimes(1);
    expect(clearThreadAttentionMock.mock.calls[0]?.[0]).toBe('dev-1::sess-page');
  });
});
