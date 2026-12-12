import type { Envelope, PushPayload, RoutedDeviceLinkClient } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import { normalizeConnectionIssue, normalizeLastSeenAt, sameConnectionIssue } from './constants';
import {
  noteAgentNetPeerReady,
  noteAgentNetTransientLinkClose,
  notePeerRemoteDisabled,
} from './waiters';
import type { ControllerContext } from './types';

export function bindFacadeEvents(
  ctx: ControllerContext,
  facade: PeerLinks,
  routed: RoutedDeviceLinkClient,
  isCurrent: () => boolean,
  onPrimaryOnline: () => void,
): void {
  facade.onStatusChange((status) => {
    const prevStatus = ctx.status;
    ctx.status = status;
    if (status === 'online') {
      onPrimaryOnline();
    }
    ctx.log('info', `连接状态变更：${status}${ctx.primaryEncrypted ? ' (Agent-Net E2EE)' : ''}`);
    if (status !== 'online') {
      ctx.statusOnlineEpoch += 1;
      ctx.invalidateAllPeerLinks({ preserveTopics: false });
      ctx.presenceById.clear();
      ctx.remoteControlDisabledPeers.clear();
      ctx.lastDirectorySnapshot = null;
      ctx.lastDirectoryCompletedSeq = 0;
    } else if (prevStatus !== 'online') {
      ctx.consumePendingSuspendEvidence(Date.now());
    }
    ctx.emit({ type: 'status', data: ctx.getStatusSnapshot() });
  });

  facade.onPeerTransportReset(({ deviceId }) => {
    if (!isCurrent()) return;
    ctx.recoverPeerLink(deviceId, 'peer-transport-reset', { reopen: true });
  });

  facade.onReliableFrameBeforeLink((deviceId) => {
    if (!isCurrent()) return false;
    if (ctx.isPeerOutboundExplicitlyClosed(deviceId)) return false;
    if (ctx.openingLinks.has(deviceId)) return true;
    const hasActiveLinkIntent =
      ctx.linkedDevices.has(deviceId) || (ctx.rehydrateTopics.get(deviceId)?.size ?? 0) > 0;
    if (!hasActiveLinkIntent) return false;
    ctx.recoverPeerLink(deviceId, 'reliable-frame-before-link', { reopen: true });
    return true;
  });

  facade.onConnectionIssue((issue) => {
    if (!isCurrent()) return;
    const normalized = normalizeConnectionIssue(issue, 'primary');
    ctx.issue = normalized;
    if (normalized) {
      ctx.log(
        'warn',
        `Connection issue: ${normalized.kind}${normalized.detail ? ` (${normalized.detail})` : ''}`,
      );
      if (normalized.kind === 'auth-failed') {
        void ctx.auth.refreshAccessToken();
      }
    }
    ctx.emit({ type: 'issue', data: ctx.effectiveIssue() });
  });

  routed.onLegacyConnectionIssue((issue) => {
    if (!isCurrent()) return;
    const prevIssue = ctx.effectiveIssue();
    const normalized = normalizeConnectionIssue(issue, 'legacy');
    if (normalized?.kind === 'device-removed') {
      ctx.legacyDeviceRemovedIssue = normalized;
    } else if (normalized === null) {
      ctx.legacyDeviceRemovedIssue = null;
    }
    if (normalized) {
      ctx.log(
        'warn',
        `Relay fallback issue: ${normalized.kind}${normalized.detail ? ` (${normalized.detail})` : ''}`,
      );
      if (normalized.kind === 'auth-failed') {
        void ctx.auth.refreshAccessToken();
      }
    }
    const nextIssue = ctx.effectiveIssue();
    if (!sameConnectionIssue(prevIssue, nextIssue)) {
      ctx.emit({ type: 'issue', data: nextIssue });
    }
  });

  routed.onReplaced(() => {
    if (!isCurrent()) return;
    routed.setDuplicateIdentityCooldown(true);
    ctx.agentNetSocket?.setDuplicateIdentityCooldown(true);
    ctx.log(
      'warn',
      'Device-Link connection replaced (4409); slowing reconnect to avoid duplicate-session conflict',
    );
  });

  facade.onPresenceChanged((snap) => {
    if (snap.deviceId === ctx.auth.deviceId) return;
    if (snap.online === true) {
      if (snap.remoteControlEnabled === false) {
        ctx.remoteControlDisabledPeers.add(snap.deviceId);
      } else {
        ctx.remoteControlDisabledPeers.delete(snap.deviceId);
      }
      noteAgentNetPeerReady(ctx, snap.deviceId);
    }
    const prev = ctx.presenceById.get(snap.deviceId)?.snap;
    const prevConnectable = Boolean(prev?.online && prev?.remoteControlEnabled);
    const nextConnectable = Boolean(snap.online && snap.remoteControlEnabled);
    const prevSeenAt = ctx.latestSeenAtByDevice.get(snap.deviceId) ?? 0;
    const snapSeenAt = normalizeLastSeenAt(snap.lastSeenAt);
    const disconnectFloor = prev?.online && !snap.online ? Date.now() : 0;
    const monotonicLastSeenAt = Math.max(prevSeenAt, snapSeenAt, disconnectFloor);
    if (monotonicLastSeenAt > 0) {
      ctx.latestSeenAtByDevice.set(snap.deviceId, monotonicLastSeenAt);
    }
    const normalizedSnap =
      monotonicLastSeenAt > 0 && monotonicLastSeenAt !== snap.lastSeenAt
        ? { ...snap, lastSeenAt: monotonicLastSeenAt }
        : snap;
    const changed =
      !prev ||
      prev.online !== normalizedSnap.online ||
      prev.remoteControlEnabled !== normalizedSnap.remoteControlEnabled ||
      prev.busy !== normalizedSnap.busy ||
      prev.deviceName !== normalizedSnap.deviceName ||
      prev.appVersion !== normalizedSnap.appVersion;
    ctx.presenceById.set(snap.deviceId, { snap: normalizedSnap, epoch: ++ctx.presenceEpoch });
    if (!normalizedSnap.online) {
      const legacyConn = ctx.routedClient?.legacyConnection?.() ?? null;
      const routedOnLegacy = Boolean(
        legacyConn && ctx.routedClient?.connectionFor(normalizedSnap.deviceId) === legacyConn,
      );
      const isTransientAgentNetChannelDrop =
        (ctx.peerConnectionId.has(normalizedSnap.deviceId) ||
          ctx.disconnectedAgentNetPeers.has(normalizedSnap.deviceId)) &&
        Boolean(
          ctx.agentNetSocket?.canConnectSession?.(normalizedSnap.deviceId) ||
            ctx.agentNetSocket?.supports?.(normalizedSnap.deviceId),
        ) &&
        (!routedOnLegacy || Boolean(ctx.sessionLinks?.knowsOutbound(normalizedSnap.deviceId)));
      if (isTransientAgentNetChannelDrop || ctx.handingOffCompatLegacyToFallback) {
        if (!ctx.openingLinks.has(normalizedSnap.deviceId)) {
          ctx.invalidatePeerLink(normalizedSnap.deviceId, { preserveTopics: true });
        }
      } else {
        ctx.disconnectedAgentNetPeers.delete(normalizedSnap.deviceId);
        const isConfirmedOffline =
          !ctx.agentNetSocket ||
          ctx.agentNetRefused ||
          !ctx.agentNetSocket.knowsPeer(normalizedSnap.deviceId) ||
          routedOnLegacy ||
          ctx.isAgentNetRosterConfirmedOffline(normalizedSnap.deviceId) ||
          !ctx.agentNetSocket.supports?.(normalizedSnap.deviceId);
        ctx.invalidatePeerLink(normalizedSnap.deviceId, {
          preserveTopics: false,
          ...(isConfirmedOffline ? { closeReason: 'device-offline' } : {}),
        });
      }
    } else if (!normalizedSnap.remoteControlEnabled) {
      notePeerRemoteDisabled(ctx, normalizedSnap.deviceId);
    }
    if (!changed) return;
    ctx.emit({
      type: 'presence',
      data: {
        ...normalizedSnap,
        becameConnectable: !prevConnectable && nextConnectable,
        connectivityChanged: prevConnectable !== nextConnectable,
      },
    });
    if (
      !prevConnectable &&
      nextConnectable &&
      ctx.peerConnectionId.has(normalizedSnap.deviceId) &&
      !ctx.linkedDevices.has(normalizedSnap.deviceId)
    ) {
      if (
        ctx.sessionLinks?.available(normalizedSnap.deviceId) &&
        ctx.hasRecoveryIntent(normalizedSnap.deviceId)
      ) {
        if (ctx.openingLinks.has(normalizedSnap.deviceId)) {
          const liveSession = ctx.agentNetSocket?.session?.(normalizedSnap.deviceId) ?? null;
          if (liveSession !== null) {
            ctx.deferredSessionReopenTargets.set(normalizedSnap.deviceId, {
              session: liveSession,
              forceRetrySameSession: true,
            });
          }
        } else {
          ctx.recoverPeerLink(normalizedSnap.deviceId, 'session-reopen', { reopen: true });
        }
      } else {
        ctx.reopenCachedAgentNetLink(normalizedSnap.deviceId, 'agent-net-reconnected');
      }
    }
  });

  facade.onFrame((env: Envelope) => {
    if (env.kind === 'push' && env.src) {
      ctx.handleInboundPush(env.src, env.payload as PushPayload | undefined);
    } else if (env.kind === 'link-close' && env.src) {
      const reason = (env.payload as { reason?: unknown } | undefined)?.reason;
      const isTransient = reason === 'transport-timeout';
      const isToggleOff = reason === 'toggle-off';
      if (isTransient && ctx.openingLinks.has(env.src)) {
        ctx.emit({ type: 'link-closed', data: { deviceId: env.src, payload: env.payload } });
        noteAgentNetTransientLinkClose(ctx, env.src);
        return;
      }
      if (isToggleOff) {
        ctx.deferredSessionReopenTargets.delete(env.src);
      }
      const hadLink = ctx.invalidatePeerLink(env.src, {
        preserveTopics: isTransient || isToggleOff,
        ...(typeof reason === 'string' ? { closeReason: reason } : {}),
      });
      ctx.emit({ type: 'link-closed', data: { deviceId: env.src, payload: env.payload } });
      if (isTransient && (hadLink || ctx.hasRecoveryIntent(env.src))) {
        ctx.reopenPeerLinkIfEligible(env.src, 'link-close:transport-timeout');
      }
    }
  });
}

