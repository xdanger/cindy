import type { DeviceLinkClientOptions, RoutedDeviceLinkClient } from '@cindy/device-link';
import type { AgentNetSocket } from '@cindy/agent-net/portable';
import { browserTransferCodec } from '../browserCrypto';
import { openProxiedDeviceLinkWebSocket } from '../wsTicketSocket';
import {
  AGENT_NET_NODE_SENTINEL_TOKEN,
  APP_VERSION,
  AUTH_TOKEN_WAIT_TIMEOUT_MS,
  LEGACY_FALLBACK_TOKEN_TIMEOUT_MS,
  sameConnectionIssue,
} from './constants';
import { guardPlaintextMediaSocket } from './mediaGuard';
import { noteCompatLegacyOnline } from './waiters';
import type { ControllerContext } from './types';

type LegacyConnection = ReturnType<RoutedDeviceLinkClient['legacyConnection']>;

export function createLegacyRelayClientOptions(
  ctx: ControllerContext,
  isCurrent: () => boolean,
): DeviceLinkClientOptions {
  const relayWsUrl = () =>
    ctx.proxyBase('device-link').replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') +
    '/api/device-link/ws';

  return {
    getWsUrl: relayWsUrl,
    getToken: () => ctx.auth.getAccessToken(),
    getHello: () => ({
      deviceName: ctx.auth.deviceName,
      platform: 'web',
      app: 'cindy',
      appVersion: APP_VERSION,
      remoteControlEnabled: false,
      busy: false,
      capabilities: [],
    }),
    transferCodec: browserTransferCodec,
    peerResetReadRetry: true,
    peerFailurePolicy: 'isolate-peer',
    timing: { pingIntervalMs: 15_000, getTokenTimeoutMs: AUTH_TOKEN_WAIT_TIMEOUT_MS },
    logger: {
      debug: () => undefined,
      info: (...args) => ctx.log('info', args.map(String).join(' ')),
      warn: (...args) => ctx.log('warn', args.map(String).join(' ')),
      error: (...args) => ctx.log('error', args.map(String).join(' ')),
    },
    createWebSocket: async (url, headers) => {
      const ws = await openProxiedDeviceLinkWebSocket(url, headers);
      return guardPlaintextMediaSocket(
        ctx,
        ws,
        () => ctx.routedClient?.legacyConnection() ?? null,
        isCurrent,
      );
    },
  };
}

async function resolveLegacyFallbackHeaders(
  headers: Record<string, string> | undefined,
  relayOptions: DeviceLinkClientOptions,
  assertCurrentOpen: () => void,
): Promise<Record<string, string> | undefined> {
  const authHeader = headers?.authorization ?? headers?.Authorization;
  if (authHeader !== `Bearer ${AGENT_NET_NODE_SENTINEL_TOKEN}`) {
    return headers;
  }
  let tokenTimer: ReturnType<typeof setTimeout> | null = null;
  const realToken = await Promise.race([
    relayOptions.getToken(),
    new Promise<null>((resolve) => {
      tokenTimer = setTimeout(() => resolve(null), LEGACY_FALLBACK_TOKEN_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (tokenTimer !== null) clearTimeout(tokenTimer);
  });
  assertCurrentOpen();
  if (!realToken) {
    throw new Error('AUTH_TOKEN_UNAVAILABLE');
  }
  return { ...headers, authorization: `Bearer ${realToken}` };
}

export function createCompatLegacyFallbackCoordinator(
  ctx: ControllerContext,
  opts: {
    isCurrent: () => boolean;
    getRouted: () => RoutedDeviceLinkClient;
    getCurrentAttempt: () => number;
    relayOptions: DeviceLinkClientOptions;
  },
) {
  let legacyCompatActive = false;
  let previousAgentNetSocket: AgentNetSocket | null = null;
  let savedCompatFallbackContext: { socket: AgentNetSocket; onlinePeers: string[] } | null = null;
  let stoppedLegacyForFallback: LegacyConnection = null;
  let guardedCompatLegacy: LegacyConnection = null;
  let activeFallbackAttempt: { attempt: number; reachedOnline: boolean } | null = null;

  const setStoppedLegacyForFallback = (value: LegacyConnection) => {
    stoppedLegacyForFallback = value;
    if (opts.isCurrent()) {
      ctx.stoppedLegacyForFallback = value;
    }
  };

  const ensureWatched = (compatLegacy: LegacyConnection) => {
    if (!compatLegacy || guardedCompatLegacy === compatLegacy) return;
    guardedCompatLegacy = compatLegacy;
    if (compatLegacy.getStatus() === 'online') {
      ctx.compatLegacyReachedOnline = true;
    }
    const origConnectNow = compatLegacy.connectNow.bind(compatLegacy);
    compatLegacy.connectNow = (...args) => {
      if (stoppedLegacyForFallback === compatLegacy) return;
      return origConnectNow(...args);
    };
    const origLegacyOpenLink = compatLegacy.openLink.bind(compatLegacy);
    compatLegacy.openLink = (dst, payload, timeoutMs, options) => {
      const active =
        (payload && typeof payload === 'object'
          ? ctx.openLinkAttemptByPayload.get(payload)
          : undefined) ?? ctx.openLinkAttempts.get(dst);
      active?.onFallbackCarrierUsed?.({
        closeLink: compatLegacy.closeLink.bind(compatLegacy),
        isBusyForPeer: (peer) =>
          compatLegacy.getReliableSendQueueDepth(peer) > 0 ||
          compatLegacy.hasPendingRequestsTo(peer),
      });
      return origLegacyOpenLink(dst, payload, timeoutMs, options);
    };
    compatLegacy.onStatusChange((legacyStatus) => {
      if (opts.isCurrent() && legacyStatus === 'online') {
        ctx.compatLegacyReachedOnline = true;
        const prevIssue = ctx.effectiveIssue();
        if (ctx.legacyDeviceRemovedIssue !== null) {
          ctx.legacyDeviceRemovedIssue = null;
          const nextIssue = ctx.effectiveIssue();
          if (!sameConnectionIssue(prevIssue, nextIssue)) {
            ctx.emit({ type: 'issue', data: nextIssue });
          }
        }
        noteCompatLegacyOnline(ctx);
        ctx.emit({ type: 'compat-legacy-online', data: null });
      }
    });
  };

  const recordRetiringAgentNetSocket = () => {
    if (!ctx.agentNetSocket) return;
    previousAgentNetSocket = ctx.agentNetSocket;
    ctx.previousAgentNetOnlinePeers.clear();
    if (ctx.agentNetRosterOnline) {
      for (const [peerId, online] of ctx.agentNetRosterOnline.entries()) {
        if (online) ctx.previousAgentNetOnlinePeers.add(peerId);
      }
    }
    const knownIds = ctx.agentNetSocket.knownPeers?.();
    if (Array.isArray(knownIds)) {
      for (const peerId of knownIds) {
        if (typeof peerId === 'string' && ctx.agentNetSocket.supports?.(peerId)) {
          ctx.previousAgentNetOnlinePeers.add(peerId);
        }
      }
    }
    for (const peerId of ctx.peerConnectionId.keys()) {
      ctx.previousAgentNetOnlinePeers.add(peerId);
    }
    for (const peerId of ctx.previousAgentNetOnlinePeers) {
      if (ctx.authenticatedPeerAgentNetMode.get(peerId) === false) {
        ctx.authenticatedPeerAgentNetMode.delete(peerId);
      }
    }
  };

  const onAgentNetSocketOpened = () => {
    previousAgentNetSocket = null;
    ctx.previousAgentNetOnlinePeers.clear();
    savedCompatFallbackContext = null;
    activeFallbackAttempt = null;
    legacyCompatActive = true;
    if (stoppedLegacyForFallback) {
      const strandedLegacy = stoppedLegacyForFallback;
      setStoppedLegacyForFallback(null);
      if (opts.getRouted().legacyConnection() === strandedLegacy) {
        strandedLegacy.start();
      }
    }
  };

  const onPrimaryOnline = () => {
    if (activeFallbackAttempt) activeFallbackAttempt.reachedOnline = true;
    setStoppedLegacyForFallback(null);
    savedCompatFallbackContext = null;
    ensureWatched(opts.getRouted().legacyConnection());
  };

  const openFallbackWebSocket = async (
    url: string,
    headers: Record<string, string> | undefined,
    attempt: number,
    assertCurrentOpen: () => void,
  ) => {
    const routed = opts.getRouted();
    const authHeader = headers?.authorization ?? headers?.Authorization;
    const fallbackHeaders =
      authHeader === `Bearer ${AGENT_NET_NODE_SENTINEL_TOKEN}`
        ? await resolveLegacyFallbackHeaders(headers, opts.relayOptions, assertCurrentOpen)
        : headers;
    assertCurrentOpen();
    if (previousAgentNetSocket) {
      savedCompatFallbackContext = {
        socket: previousAgentNetSocket,
        onlinePeers: [...ctx.previousAgentNetOnlinePeers],
      };
    }
    const fallbackAttemptState = { attempt, reachedOnline: false };
    activeFallbackAttempt = fallbackAttemptState;
    const restoreCompatLegacyIfFallbackFailed = () => {
      if (
        !opts.isCurrent() ||
        ctx.agentNetRefused ||
        ctx.issue?.kind === 'device-removed' ||
        ctx.legacyDeviceRemovedIssue?.kind === 'device-removed' ||
        opts.getCurrentAttempt() !== attempt ||
        fallbackAttemptState.reachedOnline ||
        ctx.status === 'online'
      ) {
        return;
      }
      const stranded = stoppedLegacyForFallback;
      if (!stranded || routed.legacyConnection() !== stranded) return;
      setStoppedLegacyForFallback(null);
      legacyCompatActive = true;
      if (!ctx.agentNetSocket && savedCompatFallbackContext) {
        previousAgentNetSocket = savedCompatFallbackContext.socket;
        ctx.previousAgentNetOnlinePeers.clear();
        for (const peerId of savedCompatFallbackContext.onlinePeers) {
          ctx.previousAgentNetOnlinePeers.add(peerId);
        }
      }
      stranded.start();
    };
    let fallbackWs: Awaited<ReturnType<typeof openProxiedDeviceLinkWebSocket>>;
    try {
      fallbackWs = await openProxiedDeviceLinkWebSocket(url, fallbackHeaders, {
        beforeOpen: () => {
          assertCurrentOpen();
          previousAgentNetSocket = null;
          ctx.previousAgentNetOnlinePeers.clear();
          legacyCompatActive = false;
          const compatLegacy = routed.legacyConnection();
          if (compatLegacy) {
            ensureWatched(compatLegacy);
            ctx.handingOffCompatLegacyToFallback = true;
            try {
              compatLegacy.stop();
            } finally {
              ctx.handingOffCompatLegacyToFallback = false;
            }
            setStoppedLegacyForFallback(compatLegacy);
          }
        },
      });
    } catch (fallbackError) {
      restoreCompatLegacyIfFallbackFailed();
      throw fallbackError;
    }
    if (stoppedLegacyForFallback) {
      fallbackWs.on('close', (code?: unknown) => {
        if (code === 4410) {
          if (
            opts.isCurrent() &&
            opts.getCurrentAttempt() === attempt &&
            !fallbackAttemptState.reachedOnline
          ) {
            setStoppedLegacyForFallback(null);
            savedCompatFallbackContext = null;
          }
          return;
        }
        restoreCompatLegacyIfFallbackFailed();
      });
    }
    return guardPlaintextMediaSocket(ctx, fallbackWs, () => routed, opts.isCurrent);
  };

  return {
    ensureWatched,
    recordRetiringAgentNetSocket,
    onAgentNetSocketOpened,
    onPrimaryOnline,
    openFallbackWebSocket,
    isActive: () =>
      (legacyCompatActive ||
        (stoppedLegacyForFallback !== null && opts.getRouted().getStatus() !== 'online')) &&
      !ctx.agentNetRefused,
    useForPeer: (peer: string) =>
      (ctx.agentNetSocket ?? previousAgentNetSocket)?.knowsPeer(peer) === false,
    probeForPeer: (peer: string) => {
      const socket = ctx.agentNetSocket ?? previousAgentNetSocket;
      if (!socket?.knowsPeer(peer)) return false;
      if (ctx.agentNetSocket) return !ctx.agentNetSocket.supports(peer);
      return !ctx.previousAgentNetOnlinePeers.has(peer);
    },
  };
}
