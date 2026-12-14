import type { LinkAcceptPayload, RoutedDeviceLinkClient } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import {
  AGENT_NET_SESSION_DROP_RECOVERY_WAIT_MS,
  LINK_OPEN_BUDGET_MS,
  MAX_AGENT_NET_SESSION_DROP_RETRIES,
} from './constants';
import {
  createAcceptedTracker,
  createDirectoryOfflineTracker,
  createDispatchConnectionWatcher,
  createFallbackCarrierTracker,
  createInvalidationTracker,
  createRemoteDisabledTracker,
  makeDeviceOfflineError,
  makeLinkInvalidatedError,
  makeRemoteDisabledError,
  throwUnlessRecoveryContinues,
  waitForAgentNetSessionRecovery,
  waitForSessionRouteWithinBudget,
  type AttemptOutcome,
} from './linkOpenTrackers';
import {
  watchAgentNetPeerDisconnected,
  watchAgentNetPeerReady,
  watchLinkOpenConnection,
} from './waiters';
import type { ControllerContext } from './types';

export { makeLinkInvalidatedError };

export async function openLinkAcrossReplacedConnections(
  ctx: ControllerContext,
  client: PeerLinks,
  deviceId: string,
  isCurrentAttempt: () => boolean,
  undoStrayOpen?: () => void,
  onSessionTried?: (session: unknown) => void,
  commitAccepted?: (accepted: LinkAcceptPayload) => void,
  budgetMs = LINK_OPEN_BUDGET_MS,
): Promise<LinkAcceptPayload> {
  const effectiveBudgetMs = Math.max(1, Math.min(LINK_OPEN_BUDGET_MS, budgetMs));
  const monotonicDeadline = performance.now() + effectiveBudgetMs;
  const wallDeadline = Date.now() + effectiveBudgetMs;
  const remainingBudgetMs = (): number =>
    Math.min(monotonicDeadline - performance.now(), wallDeadline - Date.now());
  let attemptAborted = false;
  let sessionDropRetries = 0;
  let lastAttemptUsedAgentNetSession = false;
  const isAttemptActive = () => isCurrentAttempt() && !attemptAborted;
  const prevAttemptMeta = ctx.openLinkAttempts.get(deviceId);
  const attemptMeta = {
    remainingBudgetMs,
    isCurrentAttempt: isAttemptActive,
    isInSessionRecovery: () => sessionDropRetries > 0 || lastAttemptUsedAgentNetSession,
    onSessionTried,
  };
  ctx.openLinkAttempts.set(deviceId, attemptMeta);

  const acceptedTracker = createAcceptedTracker();
  let anyLinkOpenDispatched = false;
  const makeBudgetExpiredError = () =>
    anyLinkOpenDispatched
      ? Object.assign(new Error('Control link open timed out'), {
          code: 'INVOKE_TIMEOUT',
        })
      : Object.assign(new Error('not connected to relay'), {
          code: 'NOT_CONNECTED',
        });
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlineExceeded = new Promise<never>((_resolve, reject) => {
    deadlineTimer = setTimeout(() => {
      reject(makeBudgetExpiredError());
    }, effectiveBudgetMs);
  });
  deadlineExceeded.catch(() => undefined);

  const invalidation = createInvalidationTracker(ctx, deviceId, isCurrentAttempt);
  const remoteDisabled = createRemoteDisabledTracker(ctx, deviceId);
  const directoryOffline = createDirectoryOfflineTracker(ctx, deviceId);
  const hasLiveNonSharedRelayPath = (): boolean => ctx.hasLiveNonSharedRelayPath(deviceId);
  const isRoutedOnLegacy = (): boolean => {
    const legacy = ctx.routedClient?.legacyConnection?.() ?? null;
    return Boolean(legacy && ctx.routedClient?.connectionFor(deviceId) === legacy);
  };

  let wroteToAgentNet = false;
  let recoveryWaitRemainingMs = AGENT_NET_SESSION_DROP_RECOVERY_WAIT_MS;
  let returnedAccepted = false;
  const finishAccepted = (accepted: LinkAcceptPayload): LinkAcceptPayload => {
    if (!isCurrentAttempt()) {
      undoStrayOpen?.();
      throw invalidation.makeError();
    }
    commitAccepted?.(accepted);
    returnedAccepted = true;
    return accepted;
  };

  try {
    for (;;) {
      if ((sessionDropRetries > 0 || lastAttemptUsedAgentNetSession) && remoteDisabled.isDisabledNow()) {
        throw makeRemoteDisabledError();
      }
      const hasPendingSessionWrite =
        !ctx.sessionLinks?.available(deviceId) &&
        Boolean(ctx.sessionLinks?.hasPendingRequestsTo(deviceId));
      if (hasPendingSessionWrite) {
        lastAttemptUsedAgentNetSession = true;
      }
      const inSessionRecovery =
        sessionDropRetries > 0 || lastAttemptUsedAgentNetSession || hasPendingSessionWrite;
      let stopWatchingDisconnect: () => void = () => undefined;
      const makeChannelDroppedPromise = (): Promise<void> => {
        if (!ctx.peerConnectionId.has(deviceId)) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const onDisconnect = () => {
            if (!ctx.peerConnectionId.has(deviceId)) {
              watchAgentNetPeerDisconnected(ctx, deviceId, onDisconnect, false);
              stopWatchingDisconnect = () => undefined;
              resolve();
            }
          };
          watchAgentNetPeerDisconnected(ctx, deviceId, onDisconnect, true);
          stopWatchingDisconnect = () =>
            watchAgentNetPeerDisconnected(ctx, deviceId, onDisconnect, false);
        });
      };
      const routeCancel = inSessionRecovery
        ? Promise.race([
            invalidation.promise,
            remoteDisabled.makePromise(),
            directoryOffline.makePromise(),
            makeChannelDroppedPromise(),
          ])
        : invalidation.promise;
      const routeWaitStartedAt = performance.now();
      const routeWaitDeadline = routeWaitStartedAt + recoveryWaitRemainingMs;
      const routeBudgetMs = inSessionRecovery
        ? () => Math.min(remainingBudgetMs(), routeWaitDeadline - performance.now())
        : remainingBudgetMs;
      const routeWait = waitForSessionRouteWithinBudget(
        ctx,
        deviceId,
        routeBudgetMs,
        isCurrentAttempt,
        routeCancel,
      );
      if (routeWait) {
        try {
          await Promise.race([
            routeWait,
            acceptedTracker.makePromise(),
            routeCancel,
            deadlineExceeded,
          ]);
        } finally {
          stopWatchingDisconnect();
          stopWatchingDisconnect = () => undefined;
          if (inSessionRecovery) {
            recoveryWaitRemainingMs = Math.max(
              0,
              recoveryWaitRemainingMs - Math.max(0, performance.now() - routeWaitStartedAt),
            );
          }
        }
        const liveAccepted = acceptedTracker.takeLive();
        if (liveAccepted !== null) return finishAccepted(liveAccepted);
        if (!isCurrentAttempt()) {
          throw invalidation.makeError();
        }
        if (inSessionRecovery && remoteDisabled.isDisabledNow()) {
          throw makeRemoteDisabledError();
        }
        if (
          inSessionRecovery &&
          directoryOffline.isConfirmedOffline() &&
          !ctx.sessionLinks?.available(deviceId) &&
          !hasLiveNonSharedRelayPath()
        ) {
          throw makeDeviceOfflineError();
        }
        if (
          inSessionRecovery &&
          !ctx.sessionLinks?.available(deviceId) &&
          (ctx.sessionLinks?.sessionPendingMs(deviceId) ?? 0) > 0
        ) {
          if (recoveryWaitRemainingMs <= 0) {
            throw makeDeviceOfflineError();
          }
          if (ctx.peerConnectionId.has(deviceId)) {
            continue;
          }
        }
      } else {
        stopWatchingDisconnect();
        stopWatchingDisconnect = () => undefined;
      }

      if (
        !ctx.sessionLinks?.available(deviceId) &&
        ctx.sessionLinks?.hasPendingRequestsTo(deviceId)
      ) {
        if (remoteDisabled.isDisabledNow()) {
          throw makeRemoteDisabledError();
        }
        const waitBudgetMs = Math.min(recoveryWaitRemainingMs, Math.max(0, remainingBudgetMs()));
        if (
          waitBudgetMs <= 0 ||
          !ctx.agentNetSocket ||
          ctx.agentNetRefused ||
          (!hasLiveNonSharedRelayPath() &&
            (directoryOffline.isConfirmedOffline() ||
              !ctx.agentNetSocket.canConnectSession?.(deviceId)))
        ) {
          throw makeDeviceOfflineError();
        }
        const waitStartedAt = performance.now();
        const recovery = await waitForAgentNetSessionRecovery(
          ctx,
          deviceId,
          ctx.agentNetSocket.session?.(deviceId) ?? null,
          ctx.peerConnectionId.get(deviceId),
          isCurrentAttempt,
          directoryOffline.isConfirmedOffline,
          remoteDisabled.isDisabledNow,
          remoteDisabled.makePromise(),
          acceptedTracker.makePromise(),
          deadlineExceeded,
          waitBudgetMs,
        );
        recoveryWaitRemainingMs = Math.max(
          0,
          recoveryWaitRemainingMs - Math.max(0, performance.now() - waitStartedAt),
        );
        const liveAccepted = acceptedTracker.takeLive();
        if (liveAccepted !== null) return finishAccepted(liveAccepted);
        throwUnlessRecoveryContinues(recovery, {
          isCurrentAttempt,
          makeInvalidatedError: invalidation.makeError,
          isRemoteControlDisabledNow: remoteDisabled.isDisabledNow,
          remainingBudgetMs,
          allowExpiredPendingWriteFallback: () =>
            !ctx.sessionLinks?.hasPendingRequestsTo(deviceId) &&
            ctx.peerConnectionId.has(deviceId) &&
            remainingBudgetMs() > 0 &&
            (!directoryOffline.isConfirmedOffline() || hasLiveNonSharedRelayPath()),
        });
        continue;
      }

      if (
        (sessionDropRetries > 0 || lastAttemptUsedAgentNetSession) &&
        !ctx.sessionLinks?.available(deviceId) &&
        !ctx.peerConnectionId.has(deviceId) &&
        ctx.agentNetSocket &&
        !ctx.agentNetRefused &&
        (!isRoutedOnLegacy() || lastAttemptUsedAgentNetSession)
      ) {
        if (remoteDisabled.isDisabledNow()) {
          throw makeRemoteDisabledError();
        }
        const waitBudgetMs = Math.min(recoveryWaitRemainingMs, Math.max(0, remainingBudgetMs()));
        if (
          sessionDropRetries >= MAX_AGENT_NET_SESSION_DROP_RETRIES ||
          directoryOffline.isConfirmedOffline() ||
          waitBudgetMs <= 0 ||
          !ctx.agentNetSocket.canConnectSession?.(deviceId)
        ) {
          throw makeDeviceOfflineError();
        }
        sessionDropRetries += 1;
        const waitStartedAt = performance.now();
        const recovery = await waitForAgentNetSessionRecovery(
          ctx,
          deviceId,
          null,
          undefined,
          isCurrentAttempt,
          directoryOffline.isConfirmedOffline,
          remoteDisabled.isDisabledNow,
          remoteDisabled.makePromise(),
          acceptedTracker.makePromise(),
          deadlineExceeded,
          waitBudgetMs,
        );
        recoveryWaitRemainingMs = Math.max(
          0,
          recoveryWaitRemainingMs - Math.max(0, performance.now() - waitStartedAt),
        );
        const liveAccepted = acceptedTracker.takeLive();
        if (liveAccepted !== null) return finishAccepted(liveAccepted);
        throwUnlessRecoveryContinues(recovery, {
          isCurrentAttempt,
          makeInvalidatedError: invalidation.makeError,
          isRemoteControlDisabledNow: remoteDisabled.isDisabledNow,
          remainingBudgetMs,
        });
        continue;
      }

      const remainingBeforeSendMs = remainingBudgetMs();
      if (remainingBeforeSendMs <= 0) {
        throw makeBudgetExpiredError();
      }
      const sessionBeforeAttempt = ctx.agentNetSocket?.session?.(deviceId) ?? null;
      const connectionIdBeforeAttempt = ctx.peerConnectionId.get(deviceId);
      const willRouteToSession = Boolean(
        ctx.sessionLinks?.ownsOutbound(deviceId) ||
          (ctx.sessionLinks?.available(deviceId) &&
            (!ctx.routedClient ||
              (ctx.routedClient.getReliableSendQueueDepth(deviceId) === 0 &&
                !ctx.routedClient.hasPendingRequestsTo(deviceId)))),
      );
      const attemptPayload = ctx.buildLinkOpenPayload(deviceId);
      let dispatchActive = true;
      const fallbackCarrier = createFallbackCarrierTracker(ctx, client, deviceId);
      let routedToSession = willRouteToSession;
      let activeAttemptSession: unknown = willRouteToSession ? sessionBeforeAttempt : null;
      let activeAttemptSessionAttachedSeq = willRouteToSession
        ? (ctx.peerSessionAttachedSeq.get(deviceId) ?? 0)
        : 0;
      let onDispatchSessionSelected: ((session: unknown) => void) | null = (
        selectedSession: unknown,
      ) => {
        routedToSession = true;
        activeAttemptSession = selectedSession;
        activeAttemptSessionAttachedSeq = ctx.peerSessionAttachedSeq.get(deviceId) ?? 0;
      };
      const dispatchMeta = {
        remainingBudgetMs,
        isCurrentAttempt: () => isAttemptActive() && dispatchActive,
        isInSessionRecovery: () => sessionDropRetries > 0 || lastAttemptUsedAgentNetSession,
        onSessionTried: (session: unknown) => {
          if (!dispatchActive) return;
          onSessionTried?.(session);
          onDispatchSessionSelected?.(session);
        },
        onFallbackCarrierUsed: (carrier: {
          closeLink: RoutedDeviceLinkClient['closeLink'];
          isBusyForPeer: (peer: string) => boolean;
        }) => {
          if (dispatchActive) {
            fallbackCarrier.setActiveFallbackCarrier(carrier);
          }
        },
      };
      ctx.openLinkAttemptByPayload.set(attemptPayload, dispatchMeta);

      const connWatcher = createDispatchConnectionWatcher(() => {
        wroteToAgentNet = true;
      });
      const isAttemptCarrierStillLive = (): boolean => {
        if (connWatcher.isReplaced()) return false;
        const writtenConnectionId = connWatcher.getWrittenConnectionId();
        if (
          writtenConnectionId !== undefined &&
          ctx.peerConnectionId.get(deviceId) !== writtenConnectionId
        ) {
          return false;
        }
        if (routedToSession) {
          return (
            activeAttemptSession !== null &&
            ctx.agentNetSocket?.session?.(deviceId) === activeAttemptSession &&
            Boolean(ctx.sessionLinks?.isLinkReady(deviceId))
          );
        }
        if (ctx.sessionLinks?.knowsOutbound(deviceId)) {
          return Boolean(ctx.sessionLinks.isLinkReady(deviceId));
        }
        return true;
      };

      watchLinkOpenConnection(ctx, deviceId, connWatcher.watcher, true);
      let stopWatchingFallbackDisconnect: () => void = () => undefined;
      let stopWatchingFallbackSessionReady: () => void = () => undefined;
      let disarmAttemptDirectoryOffline: () => void = () => undefined;
      let attempt!: Promise<LinkAcceptPayload>;
      try {
        connWatcher.markDispatched();
        anyLinkOpenDispatched = true;
        if (willRouteToSession && sessionBeforeAttempt !== null) {
          dispatchMeta.onSessionTried(sessionBeforeAttempt);
        }
        attempt = client.openLink(deviceId, attemptPayload, remainingBeforeSendMs, {
          preSend: () => {
            const writtenConnectionId = connWatcher.getWrittenConnectionId();
            const currentConnectionId = ctx.peerConnectionId.get(deviceId);
            const carrierReplaced =
              connWatcher.isReplaced() ||
              (writtenConnectionId !== undefined &&
                currentConnectionId !== undefined &&
                currentConnectionId !== writtenConnectionId);
            if (!isAttemptActive() || returnedAccepted || carrierReplaced) {
              throw makeLinkInvalidatedError();
            }
          },
        });
        attempt.then(
          (accepted) => {
            if (!isCurrentAttempt() || attemptAborted) {
              undoStrayOpen?.();
              return;
            }
            if (isAttemptCarrierStillLive()) {
              acceptedTracker.resolve(accepted, isAttemptCarrierStillLive);
            }
          },
          () => undefined,
        );
        let outcome: AttemptOutcome;
        try {
          const attemptAccepted: Promise<AttemptOutcome> = attempt.then((accepted) => {
            if (isAttemptCarrierStillLive()) {
              return {
                kind: 'accepted' as const,
                accepted,
                isLive: isAttemptCarrierStillLive,
              };
            }
            if (willRouteToSession || Boolean(ctx.sessionLinks?.knowsOutbound(deviceId))) {
              return Promise.reject(makeDeviceOfflineError('Agent-Net session dropped during link-open'));
            }
            return new Promise<never>(() => undefined);
          });
          const retryOutcome: Promise<AttemptOutcome> = connWatcher.retrySignal.then((reason) => ({
            kind: 'retry' as const,
            reason,
          }));
          const invalidatedOutcome: Promise<AttemptOutcome> = invalidation.promise.then(() => ({
            kind: 'invalidated' as const,
          }));
          const fallbackRacers: Promise<AttemptOutcome>[] = [];
          if (inSessionRecovery && !willRouteToSession) {
            fallbackRacers.push(
              new Promise<{ kind: 'channel-dropped' }>((resolve) => {
                const checkDropped = () => {
                  if (
                    connWatcher.wroteToAgentNet() &&
                    !ctx.peerConnectionId.has(deviceId) &&
                    !ctx.sessionLinks?.available(deviceId)
                  ) {
                    watchAgentNetPeerDisconnected(ctx, deviceId, checkDropped, false);
                    stopWatchingFallbackDisconnect = () => undefined;
                    resolve({ kind: 'channel-dropped' as const });
                  }
                };
                watchAgentNetPeerDisconnected(ctx, deviceId, checkDropped, true);
                stopWatchingFallbackDisconnect = () =>
                  watchAgentNetPeerDisconnected(ctx, deviceId, checkDropped, false);
                checkDropped();
              }),
              new Promise<{ kind: 'session-ready' }>((resolve) => {
                const checkSessionReady = () => {
                  if (Boolean(ctx.sessionLinks?.available(deviceId)) && !fallbackCarrier.isBusy()) {
                    watchAgentNetPeerReady(ctx, deviceId, checkSessionReady, false);
                    stopWatchingFallbackSessionReady = () => undefined;
                    resolve({ kind: 'session-ready' as const });
                  }
                };
                watchAgentNetPeerReady(ctx, deviceId, checkSessionReady, true);
                stopWatchingFallbackSessionReady = () =>
                  watchAgentNetPeerReady(ctx, deviceId, checkSessionReady, false);
                checkSessionReady();
              }),
            );
          }
          const makeAttemptDirectoryOfflinePromise = (): Promise<void> => {
            disarmAttemptDirectoryOffline();
            const arm = (minOfflineSeq: number, resolve: () => void) => {
              const release = directoryOffline.armEntry(minOfflineSeq, resolve);
              disarmAttemptDirectoryOffline = () => {
                release();
                disarmAttemptDirectoryOffline = () => undefined;
              };
            };
            return new Promise<void>((resolve) => {
              if (routedToSession) {
                arm(activeAttemptSessionAttachedSeq, resolve);
              } else {
                const prevOnSelected = onDispatchSessionSelected;
                let sessionEntryDisarm: (() => void) | null = null;
                if (inSessionRecovery) {
                  arm(0, resolve);
                  sessionEntryDisarm = disarmAttemptDirectoryOffline;
                }
                onDispatchSessionSelected = (selectedSession: unknown) => {
                  onDispatchSessionSelected = prevOnSelected;
                  prevOnSelected?.(selectedSession);
                  sessionEntryDisarm?.();
                  sessionEntryDisarm = null;
                  arm(activeAttemptSessionAttachedSeq, resolve);
                };
                const currentDisarm = disarmAttemptDirectoryOffline;
                disarmAttemptDirectoryOffline = () => {
                  onDispatchSessionSelected = prevOnSelected;
                  sessionEntryDisarm?.();
                  sessionEntryDisarm = null;
                  currentDisarm();
                  disarmAttemptDirectoryOffline = () => undefined;
                };
              }
            });
          };
          for (;;) {
            const racers: Promise<AttemptOutcome>[] = [
              acceptedTracker.makePromise().then((entry) => ({
                kind: 'accepted' as const,
                accepted: entry.accepted,
                isLive: entry.isLive,
              })),
              attemptAccepted,
              retryOutcome,
              invalidatedOutcome,
              deadlineExceeded,
              makeAttemptDirectoryOfflinePromise().then(() => ({
                kind: 'directory-offline' as const,
              })),
            ];
            if (inSessionRecovery) {
              racers.push(
                remoteDisabled.makePromise().then(() => ({ kind: 'remote-disabled' as const })),
                ...fallbackRacers,
              );
            }
            outcome = await Promise.race(racers);
            disarmAttemptDirectoryOffline();
            if (outcome.kind === 'remote-disabled') {
              if (!isCurrentAttempt()) {
                throw invalidation.makeError();
              }
              if (!remoteDisabled.isDisabledNow()) {
                continue;
              }
            }
            if (outcome.kind === 'directory-offline') {
              if (!isCurrentAttempt()) {
                throw invalidation.makeError();
              }
              const minOfflineSeq = routedToSession ? activeAttemptSessionAttachedSeq : 0;
              if (
                (!inSessionRecovery && !routedToSession) ||
                !directoryOffline.isConfirmedOffline() ||
                directoryOffline.getOfflineSeq() <= minOfflineSeq ||
                hasLiveNonSharedRelayPath()
              ) {
                continue;
              }
            }
            break;
          }
          if (outcome.kind === 'accepted') {
            if (outcome.isLive()) {
              return finishAccepted(outcome.accepted);
            }
            acceptedTracker.reset();
            if (routedToSession || Boolean(ctx.sessionLinks?.knowsOutbound(deviceId))) {
              throw makeDeviceOfflineError('Agent-Net session dropped during link-open');
            }
            if (!isCurrentAttempt()) {
              attemptAborted = true;
              throw invalidation.makeError();
            }
            if (sessionDropRetries > 0 || connWatcher.wroteToAgentNet()) {
              ctx.remoteDisabledClosedPeers.add(deviceId);
              ctx.closeLinkWithoutAgentNetDial(client, deviceId, 'transport-timeout');
              continue;
            }
            return finishAccepted(outcome.accepted);
          }
        } catch (attemptError) {
          const liveAccepted = acceptedTracker.takeLive();
          if (liveAccepted !== null) return finishAccepted(liveAccepted);
          const attemptCode =
            attemptError && typeof attemptError === 'object'
              ? (attemptError as { code?: unknown }).code
              : undefined;
          const usedAgentNetSession =
            routedToSession || Boolean(ctx.sessionLinks?.knowsOutbound(deviceId));
          const routedOnLegacy = isRoutedOnLegacy();
          const currentSession = ctx.agentNetSocket?.session?.(deviceId) ?? null;
          const currentConnectionId = ctx.peerConnectionId.get(deviceId);
          const sessionAttachedSeq = ctx.peerSessionAttachedSeq.get(deviceId) ?? 0;
          const hasLiveReplacementSession =
            currentSession !== null &&
            currentSession !== activeAttemptSession &&
            Boolean(ctx.sessionLinks?.available(deviceId)) &&
            (!directoryOffline.isConfirmedOffline() ||
              sessionAttachedSeq > directoryOffline.getOfflineSeq());
          const hasLiveReplacement =
            hasLiveReplacementSession ||
            (hasLiveNonSharedRelayPath() && currentConnectionId !== connectionIdBeforeAttempt);
          const waitBudgetMs = Math.min(recoveryWaitRemainingMs, Math.max(0, remainingBudgetMs()));
          const canRetrySessionDrop =
            (attemptCode === 'DEVICE_OFFLINE' ||
              (attemptCode === 'LINK_NOT_OPEN' && usedAgentNetSession)) &&
            !connWatcher.wroteToAgentNet() &&
            (!routedOnLegacy || usedAgentNetSession) &&
            (!directoryOffline.isConfirmedOffline() || hasLiveReplacement) &&
            sessionDropRetries < MAX_AGENT_NET_SESSION_DROP_RETRIES &&
            isCurrentAttempt() &&
            remainingBudgetMs() > 0 &&
            (waitBudgetMs > 0 || hasLiveReplacement) &&
            Boolean(
              ctx.agentNetSocket &&
                !ctx.agentNetRefused &&
                (hasLiveReplacement || ctx.agentNetSocket.canConnectSession?.(deviceId)),
            );
          if (!canRetrySessionDrop) {
            throw attemptError;
          }
          if (remoteDisabled.isDisabledNow()) {
            throw makeRemoteDisabledError();
          }
          if (hasLiveReplacement) {
            directoryOffline.clearConfirmedOffline();
          }
          lastAttemptUsedAgentNetSession = usedAgentNetSession;
          sessionDropRetries += 1;
          ctx.log(
            'info',
            `Waiting for Agent-Net session recovery for ${deviceId.slice(0, 8)}… after transient ${String(attemptCode)} during link-open`,
          );
          const waitStartedAt = performance.now();
          const recovery = await waitForAgentNetSessionRecovery(
            ctx,
            deviceId,
            activeAttemptSession,
            connectionIdBeforeAttempt,
            isCurrentAttempt,
            directoryOffline.isConfirmedOffline,
            remoteDisabled.isDisabledNow,
            remoteDisabled.makePromise(),
            acceptedTracker.makePromise(),
            deadlineExceeded,
            waitBudgetMs,
          );
          recoveryWaitRemainingMs = Math.max(
            0,
            recoveryWaitRemainingMs - Math.max(0, performance.now() - waitStartedAt),
          );
          const liveAcceptedAfterRecovery = acceptedTracker.takeLive();
          if (liveAcceptedAfterRecovery !== null) {
            return finishAccepted(liveAcceptedAfterRecovery);
          }
          throwUnlessRecoveryContinues(recovery, {
            isCurrentAttempt,
            makeInvalidatedError: invalidation.makeError,
            isRemoteControlDisabledNow: remoteDisabled.isDisabledNow,
            remainingBudgetMs,
          });
          continue;
        }
        if (outcome.kind === 'remote-disabled') {
          if (!isCurrentAttempt()) {
            throw invalidation.makeError();
          }
          ctx.remoteDisabledClosedPeers.add(deviceId);
          ctx.closeLinkWithoutAgentNetDial(client, deviceId, 'toggle-off');
          attemptAborted = true;
          throw makeRemoteDisabledError();
        }
        if (outcome.kind === 'directory-offline') {
          if (!isCurrentAttempt()) {
            throw invalidation.makeError();
          }
          const currentSession = ctx.agentNetSocket?.session?.(deviceId) ?? null;
          const currentSessionAttachedSeq = ctx.peerSessionAttachedSeq.get(deviceId) ?? 0;
          const hasFresherReplacementSession =
            currentSession !== null &&
            currentSession !== activeAttemptSession &&
            Boolean(ctx.sessionLinks?.available(deviceId)) &&
            currentSessionAttachedSeq > directoryOffline.getOfflineSeq();
          const fallbackCarrierBusy = !routedToSession && fallbackCarrier.isBusy();
          if (
            hasFresherReplacementSession &&
            sessionDropRetries < MAX_AGENT_NET_SESSION_DROP_RETRIES &&
            !fallbackCarrierBusy
          ) {
            if (!routedToSession) {
              fallbackCarrier.retire();
            }
            directoryOffline.clearConfirmedOffline();
            lastAttemptUsedAgentNetSession = true;
            sessionDropRetries += 1;
            continue;
          }
          if (connWatcher.wroteToAgentNet() || !ctx.sessionLinks?.hasPendingRequestsTo(deviceId)) {
            if (!routedToSession) {
              if (!fallbackCarrierBusy) {
                fallbackCarrier.retire();
              }
            } else if (currentSession === activeAttemptSession) {
              ctx.remoteDisabledClosedPeers.add(deviceId);
              ctx.closeLinkWithoutAgentNetDial(
                ctx.sessionLinks ?? client,
                deviceId,
                'transport-timeout',
              );
            }
          } else {
            ctx.abandonedSessionOpenRevision.set(
              deviceId,
              (ctx.abandonedSessionOpenRevision.get(deviceId) ?? 0) + 1,
            );
          }
          attemptAborted = true;
          throw makeDeviceOfflineError();
        }
        if (outcome.kind === 'channel-dropped') {
          if (!isCurrentAttempt()) {
            attemptAborted = true;
            throw invalidation.makeError();
          }
          ctx.remoteDisabledClosedPeers.add(deviceId);
          ctx.closeLinkWithoutAgentNetDial(client, deviceId, 'transport-timeout');
          continue;
        }
        if (outcome.kind === 'session-ready') {
          if (!isCurrentAttempt()) {
            attemptAborted = true;
            throw invalidation.makeError();
          }
          fallbackCarrier.retire();
          continue;
        }
        if (outcome.kind === 'invalidated' || !isCurrentAttempt()) {
          attemptAborted = true;
          throw invalidation.makeError();
        }
        if (routedToSession || Boolean(ctx.sessionLinks?.knowsOutbound(deviceId))) {
          lastAttemptUsedAgentNetSession = true;
        }
        const remainingMs = remainingBudgetMs();
        if (remainingMs <= 0) {
          const liveAccepted = acceptedTracker.takeLive();
          if (liveAccepted !== null) return finishAccepted(liveAccepted);
          if (!isAttemptCarrierStillLive()) {
            const finalAccepted = (
              await Promise.race([acceptedTracker.makePromise(), deadlineExceeded])
            ).accepted;
            return finishAccepted(finalAccepted);
          }
          const settled = await Promise.race([
            acceptedTracker.makePromise().then((entry) => entry.accepted),
            attempt,
            deadlineExceeded,
          ]);
          return finishAccepted(settled);
        }
        ctx.log(
          'info',
          outcome.reason === 'replaced'
            ? `Re-sending link-open to ${deviceId.slice(0, 8)}… on its replaced Agent-Net connection`
            : `Re-sending link-open to ${deviceId.slice(0, 8)}… after transient peer reset`,
        );
      } finally {
        dispatchActive = false;
        disarmAttemptDirectoryOffline();
        onDispatchSessionSelected = null;
        stopWatchingFallbackDisconnect();
        stopWatchingFallbackDisconnect = () => undefined;
        stopWatchingFallbackSessionReady();
        stopWatchingFallbackSessionReady = () => undefined;
        if (!returnedAccepted && ctx.sessionLinks?.ownsOutbound(deviceId)) {
          const activeSession = ctx.agentNetSocket?.session?.(deviceId) ?? null;
          if (activeSession !== null) onSessionTried?.(activeSession);
        }
        watchLinkOpenConnection(ctx, deviceId, connWatcher.watcher, false);
      }
    }
  } catch (error) {
    const code =
      error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (code === 'INVOKE_TIMEOUT' && wroteToAgentNet) {
      ctx.notifyAgentNetRelayStalledIfApplicable(deviceId);
    }
    throw error;
  } finally {
    if (!returnedAccepted) attemptAborted = true;
    invalidation.dispose();
    remoteDisabled.dispose();
    directoryOffline.dispose();
    acceptedTracker.clear();
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    if (ctx.openLinkAttempts.get(deviceId) === attemptMeta) {
      if (prevAttemptMeta !== undefined) {
        ctx.openLinkAttempts.set(deviceId, prevAttemptMeta);
      } else {
        ctx.openLinkAttempts.delete(deviceId);
      }
    }
  }
}
