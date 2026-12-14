import { DeviceLinkClient, type LinkAcceptPayload } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import type { DeviceView } from '@cindy/agent-net-protocol';
import {
  watchAgentNetPeerDisconnected,
  watchAgentNetPeerReady,
  watchPeerLinkInvalidated,
  watchPeerRemoteDisabled,
} from './waiters';
import type {
  ControllerContext,
  FallbackCarrierHandle,
  LinkOpenConnectionWatcher,
} from './types';

export type AcceptedEntry = { accepted: LinkAcceptPayload; isLive: () => boolean };

export type AttemptOutcome =
  | { kind: 'accepted'; accepted: LinkAcceptPayload; isLive: () => boolean }
  | { kind: 'retry'; reason: 'replaced' | 'transport-timeout' }
  | { kind: 'invalidated' }
  | { kind: 'remote-disabled' }
  | { kind: 'directory-offline' }
  | { kind: 'channel-dropped' }
  | { kind: 'session-ready' };

export type RecoveryResult = 'ready' | 'offline' | 'invalidated' | 'remote-disabled';

export function makeLinkInvalidatedError(reason?: string): Error & { code: string } {
  if (reason === 'revoked') {
    return Object.assign(new Error('Access revoked by target device'), {
      code: 'ACCESS_REVOKED',
    });
  }
  if (reason === 'device-offline') {
    return Object.assign(new Error('Target device is offline'), {
      code: 'DEVICE_OFFLINE',
    });
  }
  return Object.assign(new Error('Control link attempt superseded or closed'), {
    code: 'LINK_NOT_OPEN',
  });
}

export function makeRemoteDisabledError(): Error & { code: string } {
  return Object.assign(new Error('remote control is disabled by the target'), {
    code: 'REMOTE_DISABLED',
  });
}

export function makeDeviceOfflineError(message = 'Target device is offline'): Error & { code: string } {
  return Object.assign(new Error(message), {
    code: 'DEVICE_OFFLINE',
  });
}

export function createAcceptedTracker() {
  let acceptedEntry: AcceptedEntry | null = null;
  const resolvers = new Set<(entry: AcceptedEntry) => void>();

  const takeLive = (): LinkAcceptPayload | null => {
    if (!acceptedEntry) return null;
    if (acceptedEntry.isLive()) return acceptedEntry.accepted;
    acceptedEntry = null;
    return null;
  };

  return {
    takeLive,
    reset: () => {
      acceptedEntry = null;
    },
    makePromise: (): Promise<AcceptedEntry> => {
      const live = takeLive();
      if (live !== null && acceptedEntry) return Promise.resolve(acceptedEntry);
      return new Promise((resolve) => {
        resolvers.add(resolve);
      });
    },
    resolve: (accepted: LinkAcceptPayload, isLive: () => boolean) => {
      if (!isLive()) return;
      const entry = { accepted, isLive };
      if (!acceptedEntry || !acceptedEntry.isLive()) {
        acceptedEntry = entry;
      }
      for (const resolve of [...resolvers]) {
        resolvers.delete(resolve);
        resolve(entry);
      }
    },
    clear: () => {
      resolvers.clear();
    },
  };
}

export function createInvalidationTracker(
  ctx: ControllerContext,
  deviceId: string,
  isCurrentAttempt: () => boolean,
) {
  let invalidatedReason: string | undefined;
  let resolveInvalidated!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveInvalidated = resolve;
  });
  const onInvalidated = (reason?: string) => {
    if (!isCurrentAttempt()) {
      if (reason !== undefined && invalidatedReason === undefined) {
        invalidatedReason = reason;
      }
      resolveInvalidated();
    }
  };
  watchPeerLinkInvalidated(ctx, deviceId, onInvalidated, true);
  if (!isCurrentAttempt()) resolveInvalidated();
  return {
    promise,
    makeError: () => makeLinkInvalidatedError(invalidatedReason),
    dispose: () => watchPeerLinkInvalidated(ctx, deviceId, onInvalidated, false),
  };
}

export function createRemoteDisabledTracker(ctx: ControllerContext, deviceId: string) {
  const isDisabledNow = (): boolean => ctx.remoteControlDisabledPeers.has(deviceId);
  const resolvers = new Set<() => void>();
  const onDisabled = () => {
    if (!isDisabledNow()) return;
    for (const resolve of [...resolvers]) {
      resolvers.delete(resolve);
      resolve();
    }
  };
  watchPeerRemoteDisabled(ctx, deviceId, onDisabled, true);
  return {
    isDisabledNow,
    makePromise: (): Promise<void> => {
      if (isDisabledNow()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resolvers.add(resolve);
      });
    },
    dispose: () => {
      watchPeerRemoteDisabled(ctx, deviceId, onDisabled, false);
      resolvers.clear();
    },
  };
}

export function createDirectoryOfflineTracker(ctx: ControllerContext, deviceId: string) {
  let confirmedOffline = ctx.isAgentNetRosterConfirmedOffline(deviceId);
  let offlineSeq = confirmedOffline
    ? (ctx.peerDirectoryOfflineSeq.get(deviceId) ?? ctx.lastAgentNetDirectorySeq)
    : 0;
  const resolvers = new Set<{ minOfflineSeq: number; resolve: () => void }>();
  const hasLiveNonSharedRelayPath = (): boolean => ctx.hasLiveNonSharedRelayPath(deviceId);

  const notifyIfApplicable = () => {
    if (confirmedOffline && !hasLiveNonSharedRelayPath()) {
      for (const entry of [...resolvers]) {
        if (offlineSeq > entry.minOfflineSeq) {
          resolvers.delete(entry);
          entry.resolve();
        }
      }
    }
  };

  const onDirectoryUpdate = (directory?: readonly DeviceView[]) => {
    const socket = ctx.agentNetSocket && !ctx.agentNetRefused ? ctx.agentNetSocket : null;
    if (!socket) return;
    confirmedOffline = Array.isArray(directory)
      ? ctx.isAgentNetRosterConfirmedOffline(deviceId)
      : !socket.supports?.(deviceId);
    offlineSeq = confirmedOffline
      ? (ctx.peerDirectoryOfflineSeq.get(deviceId) ?? ctx.lastAgentNetDirectorySeq)
      : 0;
    notifyIfApplicable();
  };

  ctx.agentNetDirectoryWaiters.add(onDirectoryUpdate);
  watchAgentNetPeerReady(ctx, deviceId, notifyIfApplicable, true);
  watchAgentNetPeerDisconnected(ctx, deviceId, notifyIfApplicable, true);

  return {
    isConfirmedOffline: () => confirmedOffline,
    getOfflineSeq: () => offlineSeq,
    clearConfirmedOffline: () => {
      confirmedOffline = false;
    },
    makePromise: (minOfflineSeq = 0): Promise<void> => {
      if (confirmedOffline && offlineSeq > minOfflineSeq && !hasLiveNonSharedRelayPath()) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        resolvers.add({ minOfflineSeq, resolve });
      });
    },
    armEntry: (minOfflineSeq: number, resolve: () => void): (() => void) => {
      if (confirmedOffline && offlineSeq > minOfflineSeq && !hasLiveNonSharedRelayPath()) {
        resolve();
        return () => undefined;
      }
      const entry = { minOfflineSeq, resolve };
      resolvers.add(entry);
      return () => {
        resolvers.delete(entry);
      };
    },
    dispose: () => {
      ctx.agentNetDirectoryWaiters.delete(onDirectoryUpdate);
      watchAgentNetPeerReady(ctx, deviceId, notifyIfApplicable, false);
      watchAgentNetPeerDisconnected(ctx, deviceId, notifyIfApplicable, false);
      resolvers.clear();
    },
  };
}

export function createFallbackCarrierTracker(
  ctx: ControllerContext,
  client: PeerLinks,
  deviceId: string,
) {
  let activeFallbackCarrier: FallbackCarrierHandle | null = null;
  const primaryDirectCarrier: FallbackCarrierHandle | null = ctx.routedClient
    ? {
        closeLink: (dst, reason, dir) =>
          DeviceLinkClient.prototype.closeLink.call(ctx.routedClient!, dst, reason, dir),
        isBusyForPeer: (peer) =>
          DeviceLinkClient.prototype.getReliableSendQueueDepth.call(ctx.routedClient!, peer) > 0 ||
          DeviceLinkClient.prototype.hasPendingRequestsTo.call(ctx.routedClient!, peer),
      }
    : null;

  return {
    setActiveFallbackCarrier: (carrier: FallbackCarrierHandle) => {
      activeFallbackCarrier = carrier;
    },
    isBusy: (): boolean => (activeFallbackCarrier ?? primaryDirectCarrier)?.isBusyForPeer(deviceId) ?? false,
    retire: () => {
      ctx.remoteDisabledClosedPeers.add(deviceId);
      const carrier = activeFallbackCarrier ?? primaryDirectCarrier ?? client;
      ctx.closeLinkWithoutAgentNetDial(carrier, deviceId, 'transport-timeout');
    },
  };
}

export function createDispatchConnectionWatcher(onAnyAgentNetWrite: () => void) {
  let attemptWroteToAgentNet = false;
  let writtenConnectionId: number | undefined;
  let queuedForAdopt = false;
  let dispatched = false;
  let attemptReplaced = false;
  let resolveRetry!: (reason: 'replaced' | 'transport-timeout') => void;
  const retrySignal = new Promise<'replaced' | 'transport-timeout'>((resolve) => {
    resolveRetry = resolve;
  });

  const watcher: LinkOpenConnectionWatcher = {
    onWritten: (connectionId: number) => {
      onAnyAgentNetWrite();
      attemptWroteToAgentNet = true;
      queuedForAdopt = false;
      writtenConnectionId = connectionId;
    },
    onQueued: (forAdopt: boolean) => {
      onAnyAgentNetWrite();
      attemptWroteToAgentNet = true;
      if (forAdopt || writtenConnectionId === undefined) {
        queuedForAdopt = true;
      }
    },
    onChannelAdopted: (connectionId: number) => {
      if (queuedForAdopt) {
        queuedForAdopt = false;
        writtenConnectionId = connectionId;
        return;
      }
      if (!attemptReplaced && writtenConnectionId !== undefined && writtenConnectionId !== connectionId) {
        attemptReplaced = true;
        resolveRetry('replaced');
      }
    },
    onReplaced: (replacedConnectionId: number) => {
      if (!attemptReplaced && writtenConnectionId !== undefined && replacedConnectionId === writtenConnectionId) {
        attemptReplaced = true;
        resolveRetry('replaced');
      }
    },
    onTransientClose: () => {
      if (dispatched) {
        resolveRetry('transport-timeout');
      }
    },
  };

  return {
    watcher,
    retrySignal,
    markDispatched: () => {
      dispatched = true;
    },
    wroteToAgentNet: () => attemptWroteToAgentNet,
    isReplaced: () => attemptReplaced,
    getWrittenConnectionId: () => writtenConnectionId,
  };
}

export function throwUnlessRecoveryContinues(
  recovery: RecoveryResult,
  params: {
    isCurrentAttempt: () => boolean;
    makeInvalidatedError: () => Error;
    isRemoteControlDisabledNow: () => boolean;
    remainingBudgetMs: () => number;
    allowExpiredPendingWriteFallback?: () => boolean;
  },
): void {
  if (!params.isCurrentAttempt()) {
    throw params.makeInvalidatedError();
  }
  if (recovery === 'remote-disabled') {
    if (!params.isRemoteControlDisabledNow() && params.remainingBudgetMs() > 0) {
      return;
    }
    throw makeRemoteDisabledError();
  }
  if (recovery === 'offline') {
    if (params.allowExpiredPendingWriteFallback?.()) {
      return;
    }
    throw makeDeviceOfflineError();
  }
  if (recovery === 'invalidated' || !params.isCurrentAttempt()) {
    throw params.makeInvalidatedError();
  }
}

export function waitForSessionRouteWithinBudget(
  ctx: ControllerContext,
  deviceId: string,
  remainingBudgetMs: () => number,
  isCurrentAttempt: () => boolean,
  attemptInvalidated?: Promise<void>,
): Promise<void> | null {
  const sessionLinks = ctx.sessionLinks;
  const routed = ctx.routedClient;
  if (!sessionLinks || !routed) return null;
  const nextWait = (): Promise<void> | null => {
    if (
      !isCurrentAttempt() ||
      sessionLinks.ownsOutbound(deviceId) ||
      sessionLinks.available(deviceId) ||
      sessionLinks.sessionPendingMs(deviceId) <= 0 ||
      routed.getReliableSendQueueDepth(deviceId) > 0 ||
      routed.hasPendingRequestsTo(deviceId)
    ) {
      return null;
    }
    return sessionLinks.sessionWait(deviceId);
  };
  const firstWait = nextWait();
  if (!firstWait) return null;
  return (async () => {
    let canceled = false;
    void attemptInvalidated?.then(() => {
      canceled = true;
    });
    let wait: Promise<void> | null = firstWait;
    while (wait && !canceled) {
      const waitBudgetMs = remainingBudgetMs();
      if (waitBudgetMs <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const racers: Promise<void>[] = [
          wait,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitBudgetMs);
          }),
        ];
        if (attemptInvalidated) racers.push(attemptInvalidated);
        await Promise.race(racers);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (canceled || !isCurrentAttempt() || remainingBudgetMs() <= 0) return;
      wait = nextWait();
    }
  })();
}

export async function waitForAgentNetSessionRecovery(
  ctx: ControllerContext,
  deviceId: string,
  sessionBeforeAttempt: unknown,
  connectionIdBeforeAttempt: number | undefined,
  isCurrentAttempt: () => boolean,
  isDirectoryConfirmedOffline: () => boolean,
  isRemoteControlDisabled: () => boolean,
  remoteDisabled: Promise<void>,
  anyAccepted: Promise<unknown>,
  deadlineExceeded: Promise<never>,
  waitBudgetMs: number,
): Promise<RecoveryResult> {
  const waitDeadline = performance.now() + Math.max(0, waitBudgetMs);
  const evaluate = (
    fromDirectory: boolean,
    directory?: readonly DeviceView[],
  ): RecoveryResult | null => {
    if (!isCurrentAttempt()) {
      return 'invalidated';
    }
    if (isRemoteControlDisabled()) {
      return 'remote-disabled';
    }
    const socket = ctx.agentNetSocket && !ctx.agentNetRefused ? ctx.agentNetSocket : null;
    if (!socket) return 'invalidated';
    const directoryOffline = fromDirectory
      ? Array.isArray(directory)
        ? ctx.isAgentNetRosterConfirmedOffline(deviceId)
        : !socket.supports?.(deviceId)
      : isDirectoryConfirmedOffline();
    if (!ctx.hasLiveNonSharedRelayPath(deviceId) && directoryOffline) {
      return 'offline';
    }
    const nextSession = socket.session?.(deviceId) ?? null;
    const nextConnectionId = ctx.peerConnectionId.get(deviceId);
    if (
      (nextSession !== null &&
        nextSession !== sessionBeforeAttempt &&
        Boolean(ctx.sessionLinks?.available(deviceId))) ||
      (nextConnectionId !== undefined && nextConnectionId !== connectionIdBeforeAttempt)
    ) {
      return 'ready';
    }
    if (!ctx.hasLiveNonSharedRelayPath(deviceId) && !socket.canConnectSession?.(deviceId)) {
      return 'offline';
    }
    return null;
  };

  const immediate = evaluate(false);
  if (immediate !== null) return immediate;
  if (waitBudgetMs <= 0) return 'offline';

  let resolveOutcome: ((outcome: RecoveryResult | 'timeout') => void) | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const onStateChange = () => {
    const next = evaluate(false);
    if (next !== null) resolveOutcome?.(next);
  };
  const onDirectoryUpdate = (directory?: readonly DeviceView[]) => {
    const next = evaluate(true, directory);
    if (next !== null) resolveOutcome?.(next);
  };
  watchAgentNetPeerReady(ctx, deviceId, onStateChange, true);
  watchAgentNetPeerDisconnected(ctx, deviceId, onStateChange, true);
  watchPeerLinkInvalidated(ctx, deviceId, onStateChange, true);
  ctx.agentNetDirectoryWaiters.add(onDirectoryUpdate);
  try {
    for (;;) {
      const remainingMs = Math.max(0, waitDeadline - performance.now());
      if (remainingMs <= 0) {
        const finalState = evaluate(false);
        return finalState === 'ready' ||
          finalState === 'invalidated' ||
          finalState === 'remote-disabled'
          ? finalState
          : 'offline';
      }
      const wait = new Promise<RecoveryResult | 'timeout'>((resolve) => {
        resolveOutcome = resolve;
      });
      waitTimer = setTimeout(() => resolveOutcome?.('timeout'), remainingMs);
      let outcome: RecoveryResult | 'timeout' | 'accepted';
      try {
        outcome = await Promise.race([
          wait,
          remoteDisabled.then(() => 'remote-disabled' as const),
          anyAccepted.then(() => 'accepted' as const),
          deadlineExceeded,
        ]);
      } finally {
        resolveOutcome = null;
        if (waitTimer !== undefined) {
          clearTimeout(waitTimer);
          waitTimer = undefined;
        }
      }
      if (outcome === 'accepted') return 'ready';
      if (outcome === 'remote-disabled') {
        return isCurrentAttempt() ? 'remote-disabled' : 'invalidated';
      }
      const latest = evaluate(false);
      if (outcome === 'timeout') {
        return latest === 'ready' || latest === 'invalidated' || latest === 'remote-disabled'
          ? latest
          : 'offline';
      }
      if (latest !== null) return latest;
    }
  } finally {
    resolveOutcome = null;
    if (waitTimer !== undefined) clearTimeout(waitTimer);
    watchAgentNetPeerReady(ctx, deviceId, onStateChange, false);
    watchAgentNetPeerDisconnected(ctx, deviceId, onStateChange, false);
    watchPeerLinkInvalidated(ctx, deviceId, onStateChange, false);
    ctx.agentNetDirectoryWaiters.delete(onDirectoryUpdate);
  }
}

