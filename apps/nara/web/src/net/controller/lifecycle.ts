import {
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  MAKER_EVENT_BATCH_CHANNEL,
  expandMakerEventBatchPayload,
  type PushPayload,
  type RoutedDeviceLinkClient,
} from '@cindy/device-link';
import type { AgentNetSocket, PeerLinks } from '@cindy/agent-net/portable';
import { sameConnectionIssue } from './constants';
import { notePeerLinkInvalidated } from './waiters';
import type { ControllerContext } from './types';

export function nudgeAgentNetSocket(
  ctx: ControllerContext,
  opts: { wakeDisconnectedRelay: boolean; networkChanged: boolean; probeRelay: boolean },
): void {
  const socket = ctx.agentNetSocket;
  if (!socket || ctx.agentNetRefused) return;
  if (opts.networkChanged || (opts.wakeDisconnectedRelay && !socket.relayConnected())) {
    socket.networkChanged();
  }
  if (opts.probeRelay) {
    socket.relayStalled();
  }
}

export function bumpPeerLinkEpoch(ctx: ControllerContext, deviceId: string): number {
  const next = (ctx.peerLinkEpochs.get(deviceId) ?? 0) + 1;
  ctx.peerLinkEpochs.set(deviceId, next);
  return next;
}

export function preserveKnownAgentNetPeersFromSocket(
  ctx: ControllerContext,
  socket: AgentNetSocket | null,
): void {
  if (!socket) return;
  const known = socket.knownPeers?.();
  if (Array.isArray(known)) {
    for (const id of known) {
      if (typeof id !== 'string') continue;
      ctx.knownAgentNetPeerIds.add(id);
      const cert = socket.certificateFor?.(id);
      if (cert) ctx.knownAgentNetPeers.set(id, cert);
    }
  }
}

export function resetAgentNetSocketState(
  ctx: ControllerContext,
  opts?: { closeSocket?: boolean },
): void {
  if (opts?.closeSocket) {
    const previousSocket = ctx.agentNetSocket;
    ctx.preserveKnownAgentNetPeersFromSocket(previousSocket);
    ctx.agentNetSocket = null;
    previousSocket?.close();
  }
  if (ctx.agentNetRosterOnline !== null) {
    for (const id of ctx.knownAgentNetPeerIds) {
      if (!ctx.agentNetRosterOnline.has(id)) {
        ctx.removedAgentNetPeers.add(id);
      }
    }
    for (const id of ctx.knownAgentNetPeers.keys()) {
      if (!ctx.agentNetRosterOnline.has(id)) {
        ctx.removedAgentNetPeers.add(id);
      }
    }
  }
  ctx.agentNetRosterOnline = null;
  ctx.connectedAt.clear();
  ctx.peerConnectionId.clear();
  ctx.disconnectedAgentNetPeers.clear();
  ctx.peerSessionAttachedSeq.clear();
  ctx.peerDirectoryOfflineSeq.clear();
  ctx.abandonedSessionOpenRevision.clear();
  ctx.suppressAgentNetLinkClosePeers.clear();
  ctx.deferredSessionReopenTargets.clear();
  ctx.deferredDirectoryReopenPeers.clear();
  ctx.remoteDisabledClosedPeers.clear();
}

export function invalidatePeerLink(
  ctx: ControllerContext,
  deviceId: string,
  opts: { preserveTopics: boolean; closeReason?: string },
): boolean {
  const existing = ctx.linkedDevices.get(deviceId);
  const pendingTopics = ctx.pendingSubscribes.get(deviceId);
  const hadLink = Boolean(existing || ctx.openingLinks.has(deviceId));
  if (opts.preserveTopics) {
    const hasTopics = Boolean(
      (existing && existing.topics.size > 0) || (pendingTopics && pendingTopics.size > 0),
    );
    if (hasTopics) {
      let saved = ctx.rehydrateTopics.get(deviceId);
      if (!saved) {
        saved = new Set();
        ctx.rehydrateTopics.set(deviceId, saved);
      }
      if (existing) {
        for (const topic of existing.topics) saved.add(topic);
      }
      if (pendingTopics) {
        for (const topic of pendingTopics.keys()) saved.add(topic);
      }
    }
  } else {
    ctx.rehydrateTopics.delete(deviceId);
    ctx.remoteDisabledClosedPeers.delete(deviceId);
    ctx.deferredSessionReopenTargets.delete(deviceId);
    ctx.deferredDirectoryReopenPeers.delete(deviceId);
  }
  bumpPeerLinkEpoch(ctx, deviceId);
  ctx.linkedDevices.delete(deviceId);
  ctx.openingLinks.delete(deviceId);
  ctx.pendingSubscribes.delete(deviceId);
  notePeerLinkInvalidated(ctx, deviceId, opts.closeReason);
  return hadLink;
}

export function invalidateAllPeerLinks(
  ctx: ControllerContext,
  opts: { preserveTopics: boolean; reason?: string },
): string[] {
  const deviceIds = new Set<string>([
    ...ctx.linkedDevices.keys(),
    ...ctx.openingLinks.keys(),
    ...ctx.pendingSubscribes.keys(),
  ]);
  if (!opts.preserveTopics) {
    ctx.rehydrateTopics.clear();
    ctx.remoteDisabledClosedPeers.clear();
    ctx.deferredSessionReopenTargets.clear();
    ctx.deferredDirectoryReopenPeers.clear();
  }
  const invalidated: string[] = [];
  for (const deviceId of deviceIds) {
    if (ctx.invalidatePeerLink(deviceId, { preserveTopics: opts.preserveTopics })) {
      invalidated.push(deviceId);
    }
  }
  if (opts.reason && invalidated.length > 0) {
    ctx.log(
      'info',
      `Invalidated ${invalidated.length} cached Agent-Net peer link(s) for ${opts.reason} recovery`,
    );
  }
  return invalidated;
}

export function isPeerOutboundExplicitlyClosed(ctx: ControllerContext, deviceId: string): boolean {
  if (ctx.explicitlyClosedPeers.has(deviceId)) return true;
  if (ctx.remoteDisabledClosedPeers.has(deviceId)) return false;
  return Boolean(ctx.client?.isOutboundExplicitlyClosed?.(deviceId));
}

export function isAgentNetRosterConfirmedOffline(
  ctx: ControllerContext,
  deviceId: string,
): boolean {
  return ctx.agentNetRosterOnline !== null && ctx.agentNetRosterOnline.get(deviceId) !== true;
}

export function reopenPeerLinkIfEligible(
  ctx: ControllerContext,
  deviceId: string,
  reason: string,
): void {
  const client = ctx.client;
  if (!client || client.getStatus() !== 'online') return;
  if (ctx.isPeerOutboundExplicitlyClosed(deviceId)) return;
  const presence = ctx.presenceById.get(deviceId)?.snap;
  if (presence && (!presence.online || !presence.remoteControlEnabled)) return;
  ctx.log('info', `Re-opening peer link ${deviceId.slice(0, 8)}… (${reason})`);
  void ctx.ensureLink(deviceId, { autoRecovery: true }).catch(() => undefined);
}

export function hasRecoveryIntent(ctx: ControllerContext, deviceId: string): boolean {
  return (
    (ctx.rehydrateTopics.get(deviceId)?.size ?? 0) > 0 ||
    Boolean(ctx.sessionLinks?.hasPendingRequestsTo(deviceId))
  );
}

export function recoverPeerLink(
  ctx: ControllerContext,
  deviceId: string,
  reason: string,
  opts?: { reopen?: boolean },
): void {
  const hadLink = ctx.invalidatePeerLink(deviceId, { preserveTopics: true });
  if (!opts?.reopen) return;
  if (!hadLink && !ctx.hasRecoveryIntent(deviceId)) return;
  ctx.reopenPeerLinkIfEligible(deviceId, reason);
}

export function notifyAgentNetRelayStalledIfApplicable(
  ctx: ControllerContext,
  deviceId: string,
): void {
  if (!ctx.primaryEncrypted || !ctx.agentNetSocket || ctx.agentNetRefused) return;
  const legacy = ctx.routedClient?.legacyConnection?.() ?? null;
  if (legacy && ctx.routedClient?.connectionFor(deviceId) === legacy) return;
  if (ctx.sessionLinks?.ownsOutbound(deviceId)) return;
  ctx.agentNetSocket.relayStalled(deviceId);
}

function recoverCompatLegacyConnection(ctx: ControllerContext, reason: string): void {
  const legacy = ctx.routedClient?.legacyConnection() ?? null;
  if (!legacy) return;
  const legacyStatus = legacy.getStatus();
  if (legacyStatus === 'online') {
    legacy.restartConnection(reason);
  } else if (legacyStatus === 'connecting') {
    legacy.connectNow(reason, { keepInFlightAttempt: true });
  }
}

export function recoverStaleOnlineConnections(
  ctx: ControllerContext,
  client: PeerLinks,
  reason: string,
): string[] {
  const primaryEncrypted =
    ctx.primaryEncrypted && Boolean(ctx.agentNetSocket && !ctx.agentNetRefused);
  if (primaryEncrypted) {
    ctx.agentNetSocket!.resetSessionsAfterSuspend(
      reason === 'network-online' ? { resetWebRtcBackoff: true } : undefined,
    );
    const invalidated = ctx.invalidateAllPeerLinks({ preserveTopics: true, reason });
    recoverCompatLegacyConnection(ctx, reason);
    return invalidated;
  }
  client.restartConnections(reason);
  return [];
}


export function handleInboundPush(
  ctx: ControllerContext,
  deviceId: string,
  payload: PushPayload | undefined,
): void {
  if (!payload || typeof payload.channel !== 'string') return;
  if (payload.channel === MAKER_EVENT_BATCH_CHANNEL) {
    const expanded = expandMakerEventBatchPayload(payload.payload);
    if (expanded) {
      for (const item of expanded) {
        ctx.emit({
          type: 'remote-push',
          data: { deviceId, channel: 'maker:event', payload: item },
        });
      }
      return;
    }
  }
  const stamp = payload.ownerStamp !== undefined ? { ownerStamp: payload.ownerStamp } : {};
  ctx.emit({
    type: 'remote-push',
    data:
      payload.channel === 'local-db:sessions:activity' &&
      ctx.peerSupportsCapability(deviceId, CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1) === true
        ? {
            deviceId,
            channel: payload.channel,
            payload: payload.payload,
            orcaWorkerActivityHost: true,
            ...stamp,
          }
        : { deviceId, channel: payload.channel, payload: payload.payload, ...stamp },
  });
}

export function applyAgentNetDirectoryRevoked(
  ctx: ControllerContext,
  startGen: number,
  selfListedInDeviceLink: boolean,
): void {
  if (ctx.startGeneration !== startGen) return;
  ctx.agentNetRefused = true;
  const liveSocket = ctx.agentNetSocket;
  const relayAlreadyActive = !liveSocket && !ctx.primaryEncrypted && ctx.status === 'online';
  const prev = ctx.effectiveIssue();
  const nextDetail =
    relayAlreadyActive && selfListedInDeviceLink
      ? 'agent-net-rejoin-unavailable'
      : 'agent-net-revoked';
  ctx.agentNetRevokedIssue = {
    kind: 'device-removed',
    detail: nextDetail,
    at: Date.now(),
  };
  const nextIssue = ctx.effectiveIssue();
  if (!sameConnectionIssue(prev, nextIssue)) {
    ctx.emit({ type: 'issue', data: nextIssue });
  }
  if (liveSocket) {
    ctx.agentNetSocket = null;
    liveSocket.close(1006);
  }
}

export function closeLinkWithoutAgentNetDial(
  ctx: ControllerContext,
  client: { closeLink: RoutedDeviceLinkClient['closeLink'] },
  deviceId: string,
  reason: Parameters<RoutedDeviceLinkClient['closeLink']>[1],
): void {
  const suppressOnDroppedAgentNet = !ctx.peerConnectionId.has(deviceId);
  if (suppressOnDroppedAgentNet) {
    ctx.suppressAgentNetLinkClosePeers.add(deviceId);
  }
  try {
    client.closeLink(deviceId, reason, 'outbound');
  } finally {
    if (suppressOnDroppedAgentNet) {
      ctx.suppressAgentNetLinkClosePeers.delete(deviceId);
    }
  }
}

export function reopenCachedAgentNetLink(
  ctx: ControllerContext,
  deviceId: string,
  reason: 'agent-net-connection-replaced' | 'agent-net-reconnected',
): void {
  const client = ctx.client;
  if (!client || ctx.openingLinks.has(deviceId)) return;
  if (ctx.isPeerOutboundExplicitlyClosed(deviceId)) {
    return;
  }
  if (ctx.sessionLinks?.knowsOutbound(deviceId) && !ctx.remoteDisabledClosedPeers.has(deviceId)) {
    return;
  }
  const legacy = ctx.routedClient?.legacyConnection?.() ?? null;
  if (legacy && ctx.routedClient?.connectionFor(deviceId) === legacy) {
    return;
  }
  const hasActiveLinkIntent =
    ctx.linkedDevices.has(deviceId) ||
    ctx.hasRecoveryIntent(deviceId) ||
    Boolean(ctx.routedClient?.hasPendingRequestsTo(deviceId));
  if (!hasActiveLinkIntent) return;
  ctx.invalidatePeerLink(deviceId, { preserveTopics: true });
  ctx.reopenPeerLinkIfEligible(deviceId, reason);
}

export function hasLiveNonSharedRelayPath(ctx: ControllerContext, deviceId: string): boolean {
  if (!ctx.peerConnectionId.has(deviceId)) return false;
  const snap = ctx.agentNetSocket?.peerSnapshot?.(deviceId);
  if (snap && typeof snap.usesSharedRelay === 'boolean') {
    return !snap.usesSharedRelay;
  }
  return ctx.agentNetSocket?.pathTo?.(deviceId) === 'direct';
}
