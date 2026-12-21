import {
  FOREGROUND_RESUME_DEDUP_MS,
  FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS,
  HIDDEN_RELAY_PROBE_DEDUP_MS,
  HIDDEN_SUSPEND_CHECK_INTERVAL_MS,
  HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS,
  VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS,
} from './constants';
import { nudgeAgentNetSocket, recoverStaleOnlineConnections } from './lifecycle';
import type { ControllerContext } from './types';

export function startSuspendWatch(ctx: ControllerContext): void {
  if (ctx.lastSuspendTickAt === null) {
    ctx.lastSuspendTickAt = Date.now();
    ctx.wasHiddenSinceLastTick =
      typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }
  if (ctx.suspendWatchTimer !== null) return;
  ctx.suspendWatchTimer = setInterval(() => {
    const now = Date.now();
    const gap = ctx.lastSuspendTickAt !== null ? now - ctx.lastSuspendTickAt : 0;
    ctx.lastSuspendTickAt = now;
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    ctx.wasHiddenSinceLastTick = isHidden;
    if (gap >= FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS) {
      if (isHidden) {
        ctx.detectedSuspendWhileHidden = true;
        ctx.hiddenSuspendSeq += 1;
        ctx.pendingHiddenRelayProbe = true;
        if (gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS) {
          ctx.suspendWakeEpoch += 1;
        }
      } else {
        handleVisibleSuspendWake(ctx, gap);
      }
    } else if (!isHidden && gap >= VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS) {
      ctx.suspendWakeEpoch += 1;
    }
  }, HIDDEN_SUSPEND_CHECK_INTERVAL_MS);
}

export function clearSuspendWatch(ctx: ControllerContext): void {
  if (ctx.suspendWatchTimer !== null) {
    clearInterval(ctx.suspendWatchTimer);
    ctx.suspendWatchTimer = null;
  }
  ctx.lastSuspendTickAt = null;
  ctx.wasHiddenSinceLastTick = false;
  ctx.detectedSuspendWhileHidden = false;
  ctx.pendingHiddenRelayProbe = false;
}

export function checkSuspendWakeBeforeTraffic(
  ctx: ControllerContext,
  skipReopenDeviceId?: string,
): void {
  if (ctx.suspendWatchTimer === null) return;
  const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const now = Date.now();
  const gap = ctx.lastSuspendTickAt !== null ? Math.max(0, now - ctx.lastSuspendTickAt) : 0;

  if (isHidden) {
    if (gap >= FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS) {
      ctx.detectedSuspendWhileHidden = true;
      ctx.hiddenSuspendSeq += 1;
      ctx.pendingHiddenRelayProbe = true;
      if (gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS) {
        ctx.suspendWakeEpoch += 1;
      }
      ctx.lastSuspendTickAt = now;
    }
    if (!ctx.pendingHiddenRelayProbe) {
      return;
    }
    ctx.pendingHiddenRelayProbe = false;
    if (now - ctx.lastHiddenProbeAt < HIDDEN_RELAY_PROBE_DEDUP_MS) {
      return;
    }
    const client = ctx.client;
    if (client && client.getStatus() === 'online') {
      ctx.lastHiddenProbeAt = now;
      nudgeAgentNetSocket(ctx, {
        wakeDisconnectedRelay: false,
        networkChanged: false,
        probeRelay: true,
      });
    }
    return;
  }

  if (!ctx.wasFrozen && gap < FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS) {
    if (gap >= VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS) {
      ctx.lastSuspendTickAt = now;
      ctx.suspendWakeEpoch += 1;
    }
    return;
  }
  ctx.lastSuspendTickAt = now;
  handleVisibleSuspendWake(ctx, gap, skipReopenDeviceId);
}

export function installLifecycleListeners(ctx: ControllerContext): void {
  ctx.disposeLifecycleListeners();
  const win =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null;
  const doc =
    typeof document !== 'undefined' && typeof document.addEventListener === 'function'
      ? document
      : null;
  if (!win && !doc) return;

  startSuspendWatch(ctx);
  ctx.wasOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

  const onVisibilityChange = () => {
    if (!doc) return;
    if (doc.visibilityState === 'hidden') {
      ctx.wasHiddenSinceLastTick = true;
      startSuspendWatch(ctx);
      return;
    }
    if (doc.visibilityState === 'visible') {
      handleForegroundResume(ctx, { source: 'visibility', persisted: false });
    }
  };
  const onFreeze = () => {
    ctx.wasFrozen = true;
    ctx.pendingHiddenRelayProbe = true;
    ctx.suspendWakeEpoch += 1;
    startSuspendWatch(ctx);
  };
  const onPageHide = () => {
    startSuspendWatch(ctx);
  };
  const onPageShow = (event: Event) => {
    if (!(event as { persisted?: unknown } | undefined)?.persisted) return;
    handleForegroundResume(ctx, { source: 'pageshow', persisted: true });
  };
  const onOffline = () => {
    ctx.wasOffline = true;
  };
  const onOnline = () => {
    handleNetworkOnline(ctx);
  };

  if (doc) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
    doc.addEventListener('freeze', onFreeze);
  }
  if (win) {
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
    win.addEventListener('offline', onOffline);
    win.addEventListener('online', onOnline);
  }

  ctx.lifecycleListenersDispose = () => {
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      doc.removeEventListener('freeze', onFreeze);
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('pagehide', onPageHide);
      win.removeEventListener('pageshow', onPageShow);
      win.removeEventListener('offline', onOffline);
      win.removeEventListener('online', onOnline);
    }
  };
}

export function disposeLifecycleListeners(ctx: ControllerContext): void {
  if (ctx.lifecycleListenersDispose) {
    ctx.lifecycleListenersDispose();
    ctx.lifecycleListenersDispose = null;
  }
  clearSuspendWatch(ctx);
  ctx.wasFrozen = false;
  ctx.wasOffline = false;
  ctx.lastForegroundRestartAt = 0;
  ctx.lastForegroundResumeAt = 0;
  ctx.lastHiddenProbeAt = 0;
}


export function handleVisibleSuspendWake(
  ctx: ControllerContext,
  gapMs: number,
  skipReopenDeviceId?: string,
): void {
  const client = ctx.client;
  if (!client) return;
  const status = client.getStatus();
  if (status === 'stopped') return;
  const now = Date.now();
  ctx.detectedSuspendWhileHidden = false;
  ctx.pendingHiddenRelayProbe = false;
  ctx.wasFrozen = false;
  if (now - ctx.lastForegroundRestartAt < FOREGROUND_RESUME_DEDUP_MS) {
    return;
  }
  if (status === 'online') {
    ctx.suspendWakeEpoch += 1;
    ctx.lastForegroundRestartAt = now;
    ctx.lastForegroundResumeAt = now;
    ctx.log(
      'info',
      `Visible tab resume (suspended ${Math.round(gapMs / 1000)}s): recovering connection`,
    );
    const invalidated = recoverStaleOnlineConnections(ctx, client, 'suspend-resume');
    const legacy = ctx.routedClient?.legacyConnection?.() ?? null;
    const peersToReopen = new Set<string>([...invalidated, ...ctx.rehydrateTopics.keys()]);
    for (const peerId of peersToReopen) {
      if (peerId === skipReopenDeviceId) continue;
      if (legacy && ctx.routedClient?.connectionFor(peerId) === legacy) continue;
      ctx.reopenPeerLinkIfEligible(peerId, 'suspend-resume');
    }
    return;
  }
  if (now - ctx.lastForegroundResumeAt < FOREGROUND_RESUME_DEDUP_MS) {
    return;
  }
  ctx.suspendWakeEpoch += 1;
  ctx.lastForegroundResumeAt = now;
  client.connectAllNow('suspend-resume', {
    keepInFlightAttempt: true,
  });
  nudgeAgentNetSocket(ctx, {
    wakeDisconnectedRelay: ctx.issue?.kind !== 'replaced',
    networkChanged: false,
    probeRelay: false,
  });
}

export function handleForegroundResume(
  ctx: ControllerContext,
  opts: { source: 'visibility' | 'pageshow'; persisted: boolean },
): void {
  const client = ctx.client;
  if (!client) return;
  const status = client.getStatus();
  if (status === 'stopped') return;
  const now = Date.now();
  const suspendGapMs =
    ctx.lastSuspendTickAt !== null ? Math.max(0, now - ctx.lastSuspendTickAt) : 0;
  const observedSuspend =
    opts.persisted ||
    ctx.wasFrozen ||
    ctx.detectedSuspendWhileHidden ||
    suspendGapMs >= FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS;
  const wasHidden =
    ctx.wasHiddenSinceLastTick ||
    (typeof document !== 'undefined' && document.visibilityState === 'hidden');
  const gapThresholdMs = wasHidden
    ? HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS
    : VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS;
  const confirmedOsSleep = opts.persisted || ctx.wasFrozen || suspendGapMs >= gapThresholdMs;
  if (confirmedOsSleep) {
    ctx.suspendWakeEpoch += 1;
  }
  ctx.detectedSuspendWhileHidden = false;
  ctx.pendingHiddenRelayProbe = false;
  ctx.wasHiddenSinceLastTick =
    typeof document !== 'undefined' && document.visibilityState === 'hidden';
  if (ctx.suspendWatchTimer !== null) {
    ctx.lastSuspendTickAt = now;
  }
  ctx.wasFrozen = false;

  if (now - ctx.lastForegroundRestartAt < FOREGROUND_RESUME_DEDUP_MS) {
    return;
  }

  if (status === 'online') {
    if (observedSuspend) {
      if (!confirmedOsSleep) {
        ctx.suspendWakeEpoch += 1;
      }
      ctx.lastForegroundRestartAt = now;
      ctx.lastForegroundResumeAt = now;
      ctx.log(
        'info',
        `Foreground resume (${opts.source}, ${opts.persisted ? 'persisted' : `suspended ${Math.round(suspendGapMs / 1000)}s`}): recovering connection`,
      );
      recoverStaleOnlineConnections(ctx, client, 'foreground-resume');
      return;
    }
    if (now - ctx.lastForegroundResumeAt < FOREGROUND_RESUME_DEDUP_MS) {
      return;
    }
    ctx.lastForegroundResumeAt = now;
    client.notifyNetworkChanged({ urgent: true });
    nudgeAgentNetSocket(ctx, {
      wakeDisconnectedRelay: true,
      networkChanged: false,
      probeRelay: true,
    });
    return;
  }

  if (now - ctx.lastForegroundResumeAt < FOREGROUND_RESUME_DEDUP_MS) {
    return;
  }
  ctx.lastForegroundResumeAt = now;
  client.connectAllNow('foreground', {
    overrideCongestionCooldown: ctx.issue?.kind !== 'replaced',
    keepInFlightAttempt: true,
  });
  nudgeAgentNetSocket(ctx, {
    wakeDisconnectedRelay: ctx.issue?.kind !== 'replaced',
    networkChanged: false,
    probeRelay: false,
  });
}

export function handleSessionSuspendWakeDetected(ctx: ControllerContext): void {
  const client = ctx.client;
  if (!client || client.getStatus() === 'stopped') return;
  const now = Date.now();
  const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  if (isHidden) {
    const gap = ctx.lastSuspendTickAt !== null ? Math.max(0, now - ctx.lastSuspendTickAt) : 0;
    ctx.detectedSuspendWhileHidden = true;
    ctx.hiddenSuspendSeq += 1;
    ctx.pendingHiddenRelayProbe = true;
    if (gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS) {
      ctx.suspendWakeEpoch += 1;
      if (ctx.suspendWatchTimer !== null) {
        ctx.lastSuspendTickAt = now;
      }
    }
    if (
      client.getStatus() === 'online' &&
      now - ctx.lastHiddenProbeAt >= HIDDEN_RELAY_PROBE_DEDUP_MS
    ) {
      ctx.pendingHiddenRelayProbe = false;
      ctx.lastHiddenProbeAt = now;
      nudgeAgentNetSocket(ctx, {
        wakeDisconnectedRelay: false,
        networkChanged: false,
        probeRelay: true,
      });
    }
    return;
  }
  const gap = ctx.lastSuspendTickAt !== null ? Math.max(0, now - ctx.lastSuspendTickAt) : 0;
  if (ctx.suspendWatchTimer !== null) {
    ctx.lastSuspendTickAt = now;
  }
  handleVisibleSuspendWake(ctx, Math.max(gap, FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS));
}

export function consumePendingSuspendEvidence(ctx: ControllerContext, now: number): boolean {
  const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const gap = ctx.lastSuspendTickAt !== null ? Math.max(0, now - ctx.lastSuspendTickAt) : 0;
  const observedSuspend =
    ctx.wasFrozen ||
    (!isHidden && gap >= VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS) ||
    (isHidden && gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS);
  if (observedSuspend) {
    ctx.suspendWakeEpoch += 1;
  }
  ctx.detectedSuspendWhileHidden = false;
  ctx.pendingHiddenRelayProbe = false;
  ctx.wasFrozen = false;
  ctx.wasHiddenSinceLastTick = isHidden;
  if (ctx.suspendWatchTimer !== null) {
    ctx.lastSuspendTickAt = now;
  }
  return observedSuspend;
}

export function handleNetworkOnline(ctx: ControllerContext): void {
  const recoveredFromOffline = ctx.wasOffline;
  ctx.wasOffline = false;
  const client = ctx.client;
  if (!client) return;
  const status = client.getStatus();
  if (status === 'stopped') return;
  const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  if (isHidden && !recoveredFromOffline) return;
  const now = Date.now();

  if (status === 'online') {
    if (now - ctx.lastForegroundRestartAt < FOREGROUND_RESUME_DEDUP_MS) {
      if (recoveredFromOffline) {
        nudgeAgentNetSocket(ctx, {
          wakeDisconnectedRelay: false,
          networkChanged: true,
          probeRelay: false,
        });
      }
      return;
    }
    if (recoveredFromOffline) {
      ctx.lastForegroundRestartAt = now;
      ctx.lastForegroundResumeAt = now;
      ctx.consumePendingSuspendEvidence(now);
      ctx.log('info', 'Browser network back online after offline: recovering relay connection');
      recoverStaleOnlineConnections(ctx, client, 'network-online');
    } else {
      client.notifyNetworkChanged({ urgent: true });
      nudgeAgentNetSocket(ctx, {
        wakeDisconnectedRelay: false,
        networkChanged: false,
        probeRelay: true,
      });
    }
    return;
  }

  if (recoveredFromOffline) {
    ctx.consumePendingSuspendEvidence(now);
  }
  client.connectAllNow('network-online', {
    keepInFlightAttempt: true,
  });
  nudgeAgentNetSocket(ctx, {
    wakeDisconnectedRelay: recoveredFromOffline,
    networkChanged: recoveredFromOffline,
    probeRelay: false,
  });
}

