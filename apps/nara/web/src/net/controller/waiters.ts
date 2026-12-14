import type { DeviceView } from '@cindy/agent-net-protocol';
import type { ControllerContext, LinkOpenConnectionWatcher } from './types';

function updatePeerWaiters<T>(
  map: Map<string, Set<T>>,
  deviceId: string,
  entry: T,
  watch: boolean,
): void {
  let waiters = map.get(deviceId);
  if (watch) {
    if (!waiters) {
      waiters = new Set();
      map.set(deviceId, waiters);
    }
    waiters.add(entry);
    return;
  }
  waiters?.delete(entry);
  if (waiters?.size === 0) map.delete(deviceId);
}

export function watchLinkOpenConnection(
  ctx: ControllerContext,
  deviceId: string,
  watcher: LinkOpenConnectionWatcher,
  watch: boolean,
): void {
  updatePeerWaiters(ctx.linkOpenConnectionReplaced, deviceId, watcher, watch);
}

export function noteAgentNetLinkOpenWritten(
  ctx: ControllerContext,
  deviceId: string,
  connectionId: number,
): void {
  for (const watcher of [...(ctx.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
    watcher.onWritten(connectionId);
  }
}

export function noteAgentNetLinkOpenQueued(
  ctx: ControllerContext,
  deviceId: string,
  forAdopt: boolean,
): void {
  for (const watcher of [...(ctx.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
    watcher.onQueued(forAdopt);
  }
}

export function noteAgentNetChannelAdopted(
  ctx: ControllerContext,
  deviceId: string,
  connectionId: number,
): void {
  for (const watcher of [...(ctx.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
    watcher.onChannelAdopted(connectionId);
  }
}

export function noteAgentNetTransientLinkClose(ctx: ControllerContext, deviceId: string): void {
  for (const watcher of [...(ctx.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
    watcher.onTransientClose();
  }
}

export function noteAgentNetConnectionReplaced(
  ctx: ControllerContext,
  deviceId: string,
  replacedConnectionId: number,
): void {
  for (const watcher of [...(ctx.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
    watcher.onReplaced(replacedConnectionId);
  }
  ctx.reopenCachedAgentNetLink(deviceId, 'agent-net-connection-replaced');
}

export function watchAgentNetPeerReady(
  ctx: ControllerContext,
  deviceId: string,
  onReady: () => void,
  watch: boolean,
): void {
  updatePeerWaiters(ctx.agentNetPeerReadyWaiters, deviceId, onReady, watch);
}

export function noteAgentNetPeerReady(ctx: ControllerContext, deviceId: string): void {
  for (const notify of [...(ctx.agentNetPeerReadyWaiters.get(deviceId) ?? [])]) {
    notify();
  }
}

export function watchCompatLegacyOnline(
  ctx: ControllerContext,
  onOnline: () => void,
  watch: boolean,
): void {
  if (watch) {
    ctx.compatLegacyOnlineWaiters.add(onOnline);
  } else {
    ctx.compatLegacyOnlineWaiters.delete(onOnline);
  }
}

export function noteCompatLegacyOnline(ctx: ControllerContext): void {
  for (const notify of [...ctx.compatLegacyOnlineWaiters]) {
    notify();
  }
}

export function watchAgentNetPeerDisconnected(
  ctx: ControllerContext,
  deviceId: string,
  onDisconnected: () => void,
  watch: boolean,
): void {
  updatePeerWaiters(ctx.agentNetPeerDisconnectedWaiters, deviceId, onDisconnected, watch);
}

export function noteAgentNetPeerDisconnected(ctx: ControllerContext, deviceId: string): void {
  for (const notify of [...(ctx.agentNetPeerDisconnectedWaiters.get(deviceId) ?? [])]) {
    notify();
  }
}

export function watchPeerLinkInvalidated(
  ctx: ControllerContext,
  deviceId: string,
  onInvalidated: (reason?: string) => void,
  watch: boolean,
): void {
  updatePeerWaiters(ctx.peerLinkInvalidatedWaiters, deviceId, onInvalidated, watch);
}

export function notePeerLinkInvalidated(
  ctx: ControllerContext,
  deviceId: string,
  reason?: string,
): void {
  for (const notify of [...(ctx.peerLinkInvalidatedWaiters.get(deviceId) ?? [])]) {
    notify(reason);
  }
}

export function watchPeerRemoteDisabled(
  ctx: ControllerContext,
  deviceId: string,
  onDisabled: () => void,
  watch: boolean,
): void {
  updatePeerWaiters(ctx.peerRemoteDisabledWaiters, deviceId, onDisabled, watch);
}

export function notePeerRemoteDisabled(ctx: ControllerContext, deviceId: string): void {
  for (const notify of [...(ctx.peerRemoteDisabledWaiters.get(deviceId) ?? [])]) {
    notify();
  }
}

export function noteAgentNetDirectoryUpdated(
  ctx: ControllerContext,
  directory?: readonly DeviceView[],
): void {
  const prevOnline = ctx.agentNetRosterOnline;
  const newlyOnline: string[] = [];
  const snapshotSeq = ++ctx.agentNetTopologySeq;
  ctx.lastAgentNetDirectorySeq = snapshotSeq;
  if (Array.isArray(directory)) {
    ctx.preserveKnownAgentNetPeersFromSocket(ctx.agentNetSocket);
    const next = new Map<string, boolean>();
    for (const view of directory) {
      const id = view?.certificate?.deviceId;
      if (typeof id === 'string') {
        ctx.knownAgentNetPeerIds.add(id);
        ctx.removedAgentNetPeers.delete(id);
        if (view.certificate) {
          ctx.knownAgentNetPeers.set(id, view.certificate);
        }
        const isOnline = view.online === true;
        next.set(id, isOnline);
        if (isOnline) {
          if (ctx.authenticatedPeerAgentNetMode.get(id) === false) {
            ctx.authenticatedPeerAgentNetMode.delete(id);
          }
          ctx.peerDirectoryOfflineSeq.delete(id);
          if (prevOnline !== null && prevOnline.get(id) !== true) {
            newlyOnline.push(id);
          }
        } else {
          ctx.peerDirectoryOfflineSeq.set(id, snapshotSeq);
        }
      }
    }
    for (const id of ctx.knownAgentNetPeerIds) {
      if (!next.has(id)) ctx.removedAgentNetPeers.add(id);
    }
    for (const id of ctx.knownAgentNetPeers.keys()) {
      if (!next.has(id)) ctx.removedAgentNetPeers.add(id);
    }
    for (const id of [...ctx.peerDirectoryOfflineSeq.keys()]) {
      if (!next.has(id)) ctx.peerDirectoryOfflineSeq.delete(id);
    }
    ctx.agentNetRosterOnline = next;
  }
  for (const notify of [...ctx.agentNetDirectoryWaiters]) {
    notify(directory);
  }
  for (const deviceId of newlyOnline) {
    if (
      !ctx.linkedDevices.has(deviceId) &&
      ctx.hasRecoveryIntent(deviceId) &&
      ctx.peerConnectionId.has(deviceId)
    ) {
      if (ctx.openingLinks.has(deviceId)) {
        ctx.deferredDirectoryReopenPeers.add(deviceId);
      } else if (ctx.sessionLinks?.available(deviceId)) {
        ctx.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
      } else {
        ctx.reopenCachedAgentNetLink(deviceId, 'agent-net-reconnected');
      }
    }
  }
}
