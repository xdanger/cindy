import { PROTOCOL_VERSION, type LinkAcceptPayload } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import {
  APP_VERSION,
  CONNECT_READY_TIMEOUT_MS,
  CONTROLLER_CAPABILITIES,
  LINK_OPEN_BUDGET_MS,
} from './constants';
import {
  makeLinkInvalidatedError,
  openLinkAcrossReplacedConnections,
} from './linkOpenAttempt';
import { flushRehydrateTopics } from './peerRpc';
import {
  watchAgentNetPeerReady,
  watchCompatLegacyOnline,
  watchPeerLinkInvalidated,
} from './waiters';
import type { ControllerContext, LinkOpenPayload } from './types';

export function buildLinkOpenPayload(ctx: ControllerContext, deviceId: string): LinkOpenPayload {
  const rev = (ctx.abandonedSessionOpenRevision.get(deviceId) ?? 0) % 24;
  if (rev === 0) {
    return {
      controllerName: ctx.auth.deviceName,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: APP_VERSION,
      capabilities: CONTROLLER_CAPABILITIES,
    };
  }
  const pool: Array<
    | ['controllerName', string]
    | ['protocolVersion', number]
    | ['appVersion', string]
    | ['capabilities', readonly string[]]
  > = [
    ['controllerName', ctx.auth.deviceName],
    ['protocolVersion', PROTOCOL_VERSION],
    ['appVersion', APP_VERSION],
    ['capabilities', CONTROLLER_CAPABILITIES],
  ];
  const ordered: typeof pool = [];
  let rem = rev;
  for (let k = pool.length; k >= 1; k -= 1) {
    const fact = k === 4 ? 6 : k === 3 ? 2 : 1;
    const idx = Math.floor(rem / fact);
    rem %= fact;
    ordered.push(pool.splice(idx, 1)[0]!);
  }
  return Object.fromEntries(ordered) as LinkOpenPayload;
}

type OpenLinkWaitTarget =
  | { kind: 'ready' }
  | { kind: 'unavailable' }
  | {
      kind: 'wait';
      target: ReturnType<PeerLinks['connectionFor']>;
      canWakeViaAgentNet: boolean;
      canWakeViaCompatLegacy: boolean;
    };

function selectOpenLinkWaitTarget(
  ctx: ControllerContext,
  client: PeerLinks,
  deviceId: string,
): OpenLinkWaitTarget {
  const anSocket = ctx.agentNetSocket && !ctx.agentNetRefused ? ctx.agentNetSocket : null;
  const canHandoffToSession =
    !ctx.routedClient ||
    (ctx.routedClient.getReliableSendQueueDepth(deviceId) === 0 &&
      !ctx.routedClient.hasPendingRequestsTo(deviceId));
  if (anSocket?.session?.(deviceId) && canHandoffToSession) return { kind: 'ready' };

  const routedConnection =
    typeof ctx.routedClient?.connectionFor === 'function'
      ? ctx.routedClient.connectionFor(deviceId)
      : typeof client.connectionFor === 'function'
        ? client.connectionFor(deviceId)
        : null;
  const rawLegacy = ctx.routedClient?.legacyConnection?.() ?? null;
  const legacy = rawLegacy && rawLegacy.getStatus() !== 'stopped' ? rawLegacy : null;
  const legacyStoppedForFallback = Boolean(
    rawLegacy && !legacy && ctx.stoppedLegacyForFallback === rawLegacy,
  );
  const matchesLegacyProbe = Boolean(
    anSocket
      ? anSocket.knowsPeer?.(deviceId) && !anSocket.supports?.(deviceId)
      : ctx.isKnownAgentNetPeer(deviceId) && !ctx.previousAgentNetOnlinePeers.has(deviceId),
  );
  if (rawLegacy && !legacy && !legacyStoppedForFallback && matchesLegacyProbe) {
    return { kind: 'unavailable' };
  }
  const willProbeLegacy = Boolean(legacy && matchesLegacyProbe);
  const effectiveRoutedConnection =
    legacyStoppedForFallback && routedConnection === rawLegacy
      ? ctx.routedClient
      : routedConnection;
  const target =
    legacy && (effectiveRoutedConnection === legacy || willProbeLegacy)
      ? legacy
      : effectiveRoutedConnection;
  if (!target || typeof target.waitUntilOnline !== 'function') return { kind: 'unavailable' };
  const status = target.getStatus();
  if (status === 'stopped') return { kind: 'unavailable' };
  if (status === 'online' || target.hasOfflineDirectPath?.(deviceId)) return { kind: 'ready' };

  return {
    kind: 'wait',
    target,
    canWakeViaAgentNet: Boolean(!ctx.agentNetRefused && target === legacy),
    canWakeViaCompatLegacy: Boolean(
      !ctx.agentNetRefused && target === ctx.routedClient && legacyStoppedForFallback,
    ),
  };
}

function awaitAgentNetConnectSessionWithinBudget(
  ctx: ControllerContext,
  deviceId: string,
  totalMonotonicDeadline: number,
  totalWallDeadline: number,
  attemptInvalidated: Promise<void>,
  isCurrentAttempt: () => boolean,
): Promise<void> | undefined {
  if (!ctx.agentNetSocket || ctx.agentNetRefused) return undefined;
  const rawConnect = ctx.agentNetSocket.connectSession?.(deviceId);
  if (!rawConnect) return undefined;
  const dialBudgetMs = Math.min(
    totalMonotonicDeadline - performance.now(),
    totalWallDeadline - Date.now(),
  );
  if (dialBudgetMs <= 0) {
    rawConnect.catch(() => false);
    return Promise.reject(
      Object.assign(new Error('not connected to relay'), {
        code: 'NOT_CONNECTED',
      }),
    );
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(dialTimer);
      if (err) reject(err);
      else resolve();
    };
    const dialTimer = setTimeout(() => {
      finish(
        Object.assign(new Error('not connected to relay'), {
          code: 'NOT_CONNECTED',
        }),
      );
    }, dialBudgetMs);
    void attemptInvalidated.then(() => {
      if (!isCurrentAttempt()) {
        finish(makeLinkInvalidatedError());
      }
    });
    rawConnect.then(
      () => finish(),
      () => finish(),
    );
  });
}

async function openLinkWaitingForReconnect(
  ctx: ControllerContext,
  client: PeerLinks,
  deviceId: string,
  isCurrentAttempt: () => boolean,
  undoStrayOpen: () => void,
  onSessionTried: (session: unknown) => void,
  commitAccepted: (accepted: LinkAcceptPayload) => void,
  totalMonotonicDeadline = performance.now() + LINK_OPEN_BUDGET_MS,
  totalWallDeadline = Date.now() + LINK_OPEN_BUDGET_MS,
  attemptInvalidated: Promise<void> = new Promise<void>(() => undefined),
): Promise<LinkAcceptPayload> {
  const deadline = Date.now() + CONNECT_READY_TIMEOUT_MS;
  let readyRetries = 0;
  for (;;) {
    const openBudgetMs = Math.min(
      LINK_OPEN_BUDGET_MS,
      totalMonotonicDeadline - performance.now(),
      totalWallDeadline - Date.now(),
    );
    if (openBudgetMs <= 0) {
      throw Object.assign(new Error('not connected to relay'), {
        code: 'NOT_CONNECTED',
      });
    }
    try {
      return await openLinkAcrossReplacedConnections(
        ctx,
        client,
        deviceId,
        isCurrentAttempt,
        undoStrayOpen,
        onSessionTried,
        commitAccepted,
        openBudgetMs,
      );
    } catch (error) {
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (code !== 'NOT_CONNECTED' || !isCurrentAttempt()) {
        throw error;
      }
      const remainingMs = Math.min(
        deadline - Date.now(),
        totalMonotonicDeadline - performance.now(),
        totalWallDeadline - Date.now(),
      );
      if (remainingMs <= 0) {
        throw error;
      }
      const step = selectOpenLinkWaitTarget(ctx, client, deviceId);
      if (step.kind === 'unavailable') {
        throw error;
      }
      if (step.kind === 'ready') {
        if (readyRetries >= 1) throw error;
        readyRetries += 1;
        continue;
      }
      readyRetries = 0;
      const invalidatedRace = attemptInvalidated.then(() => 'invalidated' as const);
      try {
        if (!step.canWakeViaAgentNet && !step.canWakeViaCompatLegacy) {
          const waitOnline = step.target.waitUntilOnline(remainingMs).then(() => 'online' as const);
          const winner = await Promise.race([waitOnline, invalidatedRace]);
          if (winner === 'invalidated') {
            waitOnline.catch(() => undefined);
            if (!isCurrentAttempt()) {
              throw makeLinkInvalidatedError();
            }
            await waitOnline;
          }
        } else if (step.canWakeViaCompatLegacy) {
          const waitedTarget = step.target;
          let onCompatReady!: () => void;
          const compatReady = new Promise<'compat-legacy'>((resolve) => {
            onCompatReady = () => {
              const next = selectOpenLinkWaitTarget(ctx, client, deviceId);
              if (next.kind === 'ready' || (next.kind === 'wait' && next.target !== waitedTarget)) {
                resolve('compat-legacy');
              }
            };
          });
          watchCompatLegacyOnline(ctx, onCompatReady, true);
          const waitOnline = step.target
            .waitUntilOnline(remainingMs)
            .then(() => 'primary' as const);
          try {
            const winner = await Promise.race([waitOnline, compatReady, invalidatedRace]);
            if (winner === 'compat-legacy' || winner === 'invalidated') {
              waitOnline.catch(() => undefined);
              if (!isCurrentAttempt()) {
                throw makeLinkInvalidatedError();
              }
            }
          } finally {
            watchCompatLegacyOnline(ctx, onCompatReady, false);
          }
        } else {
          const waitedTarget = step.target;
          let onPeerReady!: () => void;
          const peerReady = new Promise<'agent-net'>((resolve) => {
            onPeerReady = () => {
              const next = selectOpenLinkWaitTarget(ctx, client, deviceId);
              if (next.kind !== 'wait' || next.target !== waitedTarget) {
                resolve('agent-net');
              }
            };
          });
          watchAgentNetPeerReady(ctx, deviceId, onPeerReady, true);
          const waitOnline = step.target.waitUntilOnline(remainingMs).then(() => 'legacy' as const);
          try {
            const winner = await Promise.race([waitOnline, peerReady, invalidatedRace]);
            if (winner === 'invalidated') {
              waitOnline.catch(() => undefined);
              if (!isCurrentAttempt()) {
                throw makeLinkInvalidatedError();
              }
            } else if (winner === 'agent-net') {
              waitOnline.catch(() => undefined);
              if (!isCurrentAttempt()) {
                throw makeLinkInvalidatedError();
              }
              if (!ctx.agentNetSocket?.session?.(deviceId)) {
                const wakeDial = awaitAgentNetConnectSessionWithinBudget(
                  ctx,
                  deviceId,
                  totalMonotonicDeadline,
                  totalWallDeadline,
                  attemptInvalidated,
                  isCurrentAttempt,
                );
                if (wakeDial) {
                  await wakeDial;
                }
              }
            }
          } finally {
            watchAgentNetPeerReady(ctx, deviceId, onPeerReady, false);
          }
        }
      } catch (waitError) {
        const waitCode =
          waitError && typeof waitError === 'object'
            ? (waitError as { code?: unknown }).code
            : undefined;
        if (waitCode === 'NOT_CONNECTED' && isCurrentAttempt() && deadline - Date.now() > 0) {
          const nextStep = selectOpenLinkWaitTarget(ctx, client, deviceId);
          if (
            nextStep.kind === 'ready' ||
            (nextStep.kind === 'wait' && nextStep.target !== step.target)
          ) {
            continue;
          }
        }
        if (waitCode === 'NOT_CONNECTED') throw error;
        throw waitError;
      }
      if (!isCurrentAttempt()) {
        throw makeLinkInvalidatedError();
      }
    }
  }
}

export async function ensureControllerLink(
  ctx: ControllerContext,
  deviceId: string,
  opts?: { autoRecovery?: boolean },
): Promise<LinkAcceptPayload> {
  ctx.checkSuspendWakeBeforeTraffic(deviceId);
  const client = ctx.requireClient();
  const existing = ctx.linkedDevices.get(deviceId);
  if (existing && !client.needsLinkRecovery(deviceId)) {
    flushRehydrateTopics(ctx, deviceId);
    return existing.accepted;
  }
  const inflight = ctx.openingLinks.get(deviceId);
  if (inflight) return inflight;
  if (existing) {
    if (existing.topics.size > 0) {
      let saved = ctx.rehydrateTopics.get(deviceId);
      if (!saved) {
        saved = new Set();
        ctx.rehydrateTopics.set(deviceId, saved);
      }
      for (const topic of existing.topics) saved.add(topic);
    }
    ctx.linkedDevices.delete(deviceId);
  }

  const startGen = ctx.startGeneration;
  const linkEpoch = ctx.peerLinkEpochs.get(deviceId) ?? 0;
  const autoRecovery = opts?.autoRecovery === true;
  if (!autoRecovery) {
    ctx.explicitlyClosedPeers.delete(deviceId);
  } else if (ctx.isPeerOutboundExplicitlyClosed(deviceId)) {
    throw makeLinkInvalidatedError();
  }
  const isCurrentAttempt = () =>
    ctx.startGeneration === startGen &&
    ctx.client === client &&
    (ctx.peerLinkEpochs.get(deviceId) ?? 0) === linkEpoch &&
    !ctx.explicitlyClosedPeers.has(deviceId);

  const undoStrayOpen = () => {
    if (
      ctx.startGeneration === startGen &&
      ctx.client === client &&
      !ctx.linkedDevices.has(deviceId) &&
      !ctx.openingLinks.has(deviceId)
    ) {
      if (ctx.explicitlyClosedPeers.has(deviceId)) {
        ctx.remoteDisabledClosedPeers.delete(deviceId);
        client.closeLink(deviceId, 'user', 'outbound');
      } else if (!ctx.sessionLinks?.hasPendingRequestsTo(deviceId)) {
        ctx.remoteDisabledClosedPeers.add(deviceId);
        ctx.closeLinkWithoutAgentNetDial(client, deviceId, 'transport-timeout');
      } else {
        ctx.abandonedSessionOpenRevision.set(
          deviceId,
          (ctx.abandonedSessionOpenRevision.get(deviceId) ?? 0) + 1,
        );
      }
    }
  };

  const triedSessions = new Set<unknown>();
  const onSessionTried = (session: unknown) => {
    triedSessions.add(session);
    const deferred = ctx.deferredSessionReopenTargets.get(deviceId);
    if (deferred && deferred.session === session) {
      ctx.deferredSessionReopenTargets.delete(deviceId);
    }
  };

  let committed = false;
  const commitAccepted = (accepted: LinkAcceptPayload) => {
    if (committed) return;
    committed = true;
    ctx.remoteDisabledClosedPeers.delete(deviceId);
    ctx.deferredSessionReopenTargets.delete(deviceId);
    ctx.deferredDirectoryReopenPeers.delete(deviceId);
    ctx.linkedDevices.set(deviceId, { accepted, topics: new Set() });
    if (ctx.openingLinks.get(deviceId) === work) {
      ctx.openingLinks.delete(deviceId);
    }
    ctx.emit({
      type: 'link-accept',
      data: {
        deviceId,
        appVersion: accepted.appVersion,
        allowlistHash: accepted.allowlistHash,
        capabilities: Array.isArray(accepted.capabilities) ? [...accepted.capabilities] : [],
      },
    });
    const path = ctx.agentNetSocket?.pathTo?.(deviceId) ?? 'relay';
    ctx.log(
      'info',
      `已建链 ${deviceId.slice(0, 8)}… (appVersion=${accepted.appVersion}, path=${path})`,
    );
  };

  let work!: Promise<LinkAcceptPayload>;
  work = (async () => {
    let invalidatedReason: string | undefined;
    let resolveAttemptInvalidated!: () => void;
    const attemptInvalidated = new Promise<void>((resolve) => {
      resolveAttemptInvalidated = resolve;
    });
    const onInvalidated = (reason?: string) => {
      if (!isCurrentAttempt()) {
        if (reason !== undefined && invalidatedReason === undefined) {
          invalidatedReason = reason;
        }
        resolveAttemptInvalidated();
      }
    };
    const totalMonotonicDeadline = performance.now() + LINK_OPEN_BUDGET_MS;
    const totalWallDeadline = Date.now() + LINK_OPEN_BUDGET_MS;
    watchPeerLinkInvalidated(ctx, deviceId, onInvalidated, true);
    let accepted: LinkAcceptPayload;
    try {
      const initialDial = awaitAgentNetConnectSessionWithinBudget(
        ctx,
        deviceId,
        totalMonotonicDeadline,
        totalWallDeadline,
        attemptInvalidated,
        isCurrentAttempt,
      );
      if (initialDial) {
        await initialDial;
      }
      if (!isCurrentAttempt()) {
        throw makeLinkInvalidatedError(invalidatedReason);
      }
      accepted = await openLinkWaitingForReconnect(
        ctx,
        client,
        deviceId,
        isCurrentAttempt,
        undoStrayOpen,
        onSessionTried,
        commitAccepted,
        totalMonotonicDeadline,
        totalWallDeadline,
        attemptInvalidated,
      );
    } catch (err) {
      const errCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (
        !isCurrentAttempt() &&
        (errCode === 'LINK_NOT_OPEN' || errCode === 'INVOKE_TIMEOUT' || errCode === 'NOT_CONNECTED')
      ) {
        throw makeLinkInvalidatedError(invalidatedReason);
      }
      throw err;
    } finally {
      watchPeerLinkInvalidated(ctx, deviceId, onInvalidated, false);
    }
    if (!isCurrentAttempt()) {
      if (!committed) {
        undoStrayOpen();
      }
      throw makeLinkInvalidatedError(invalidatedReason);
    }
    if (!committed) {
      commitAccepted(accepted);
    }
    if (ctx.linkedDevices.has(deviceId)) {
      flushRehydrateTopics(ctx, deviceId);
    }
    return accepted;
  })();

  ctx.openingLinks.set(deviceId, work);
  try {
    return await work;
  } finally {
    if (ctx.openingLinks.get(deviceId) === work) {
      ctx.openingLinks.delete(deviceId);
      const deferred = ctx.deferredSessionReopenTargets.get(deviceId);
      ctx.deferredSessionReopenTargets.delete(deviceId);
      const deferredDirectoryReopen = ctx.deferredDirectoryReopenPeers.delete(deviceId);
      const liveSession = ctx.agentNetSocket?.session?.(deviceId) ?? null;
      if (
        ctx.startGeneration === startGen &&
        ctx.client === client &&
        !ctx.linkedDevices.has(deviceId) &&
        ctx.hasRecoveryIntent(deviceId)
      ) {
        if (
          deferred !== undefined &&
          liveSession !== null &&
          deferred.session === liveSession &&
          (deferred.forceRetrySameSession || !triedSessions.has(liveSession)) &&
          Boolean(ctx.sessionLinks?.available(deviceId))
        ) {
          ctx.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
        } else if (
          deferredDirectoryReopen &&
          !ctx.isAgentNetRosterConfirmedOffline(deviceId) &&
          ctx.peerConnectionId.has(deviceId)
        ) {
          if (ctx.sessionLinks?.available(deviceId)) {
            ctx.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
          } else {
            ctx.reopenCachedAgentNetLink(deviceId, 'agent-net-reconnected');
          }
        }
      }
    }
  }
}

