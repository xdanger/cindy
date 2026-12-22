import { normalizeLastSeenAt } from './constants';
import type { ControllerContext, PresenceCacheEntry } from './types';
import type { RunnerDevice, RunnerRelayVia } from '../../types';

export interface PassiveRouteSnapshot {
  path?: 'direct' | 'relay' | null;
  relayVia?: RunnerRelayVia | null;
  rttMs?: number | null;
}

export function relayViaOfPeerSnapshot(snap: {
  path: 'direct' | 'relay';
  peerRelayVia?: 'udp' | 'websocket' | 'webrtc' | null;
  usesSharedRelay?: boolean;
}): RunnerRelayVia | null {
  if (snap.path !== 'relay') return null;
  if (snap.peerRelayVia === 'webrtc') return snap.usesSharedRelay === true ? null : 'webrtc';
  if (snap.peerRelayVia === 'websocket' || snap.peerRelayVia === 'udp') return 'websocket';
  return null;
}

function relayViaForPath(
  path: string | null,
  route: PassiveRouteSnapshot | null | undefined,
  previous: RunnerRelayVia | null | undefined,
): RunnerRelayVia | null {
  if (path !== 'relay') return null;
  return (route?.path ? route.relayVia : previous) ?? null;
}

export interface DirectoryPresenceMergeInput {
  byId: Map<string, RunnerDevice>;
  freshDirectoryIds: ReadonlySet<string>;
  presenceById: Map<string, PresenceCacheEntry>;
  listEpoch: number;
  selfId: string;
  linkedDevices: ReadonlySet<string> | ReadonlyMap<string, unknown>;
  getRouteSnapshot: (
    deviceId: string,
    transport: RunnerDevice['transport'],
  ) => PassiveRouteSnapshot | null | undefined;
  isAgentNetSupported: (deviceId: string) => boolean;
}

export function overlayPresenceOnDirectory({
  byId,
  freshDirectoryIds,
  presenceById,
  listEpoch,
  selfId,
  linkedDevices,
  getRouteSnapshot,
  isAgentNetSupported,
}: DirectoryPresenceMergeInput): void {
  const isLinked = (id: string) => linkedDevices.has(id);
  for (const [id, entry] of [...presenceById.entries()]) {
    const { snap, epoch } = entry;
    const existing = byId.get(id);
    const hasFreshDirectory = freshDirectoryIds.has(id) && Boolean(existing);
    const isNewerThanDirectory = epoch > listEpoch;
    const isAnOnline = isAgentNetSupported(id);
    const transport: RunnerDevice['transport'] = isAnOnline
      ? 'agent-net'
      : existing?.transport ?? 'device-link';
    const routeSnap = getRouteSnapshot(id, transport);

    if (hasFreshDirectory && existing && !isNewerThanDirectory) {
      if (existing.online && !snap.online) {
        presenceById.delete(id);
        continue;
      }
      if (!existing.online && snap.online && !isAnOnline) {
        presenceById.delete(id);
        continue;
      }
      if (!existing.online && !snap.online) {
        continue;
      }
    }

    const presenceDisplayName = snap.deviceName?.trim() || '';
    const presenceSelfName = snap.selfName?.trim() || '';
    const resolvedName = hasFreshDirectory
      ? existing?.name || presenceDisplayName || presenceSelfName || id.slice(0, 8)
      : presenceDisplayName || existing?.name || presenceSelfName || id.slice(0, 8);

    const path = transport === 'agent-net' ? (routeSnap?.path ?? existing?.path ?? null) : null;
    byId.set(id, {
      deviceId: id,
      name: resolvedName,
      online: snap.online,
      remoteControlEnabled: snap.online
        ? snap.remoteControlEnabled
        : existing?.remoteControlEnabled ?? snap.remoteControlEnabled,
      busy: snap.online ? snap.busy : false,
      platform: snap.platform || existing?.platform || 'unknown',
      appVersion: snap.appVersion || existing?.appVersion || '',
      lastSeenAt:
        Math.max(normalizeLastSeenAt(snap.lastSeenAt), existing?.lastSeenAt ?? 0) ||
        (snap.online ? Date.now() : 0),
      transport,
      path,
      relayVia: relayViaForPath(path, routeSnap, existing?.relayVia),
      rttMs: snap.online
        ? (routeSnap?.rttMs ?? (existing?.transport === transport ? existing.rttMs : null) ?? null)
        : null,
      linked: isLinked(id),
      isSelf: id === selfId,
    });
  }
}

export function readPeerLinkRttById(ctx: ControllerContext): Map<string, number> {
  const rttById = new Map<string, number>();
  const snapshots = ctx.routedClient?.getPeerLinkSnapshots?.();
  if (!snapshots) return rttById;
  for (const snap of snapshots) {
    if (
      snap.open &&
      typeof snap.rttMs === 'number' &&
      Number.isFinite(snap.rttMs) &&
      snap.rttMs >= 0
    ) {
      rttById.set(snap.deviceId, snap.rttMs);
    }
  }
  return rttById;
}

export function getPassiveRouteSnapshot(
  ctx: ControllerContext,
  deviceId: string,
  transport: RunnerDevice['transport'],
  peerLinkRttById?: ReadonlyMap<string, number>,
): PassiveRouteSnapshot | null {
  if (transport === 'agent-net') {
    const agentSnap = ctx.agentNetSocket?.peerSnapshot(deviceId);
    if (!agentSnap) return null;
    return {
      path: agentSnap.path,
      relayVia: relayViaOfPeerSnapshot(agentSnap),
      rttMs:
        agentSnap.path === 'direct'
          ? (agentSnap.directRttMs ?? agentSnap.rttMs ?? null)
          : (agentSnap.rttMs ?? null),
    };
  }
  if (transport !== 'device-link') {
    return null;
  }
  const peerLinkRtt = peerLinkRttById
    ? (peerLinkRttById.get(deviceId) ?? null)
    : (readPeerLinkRttById(ctx).get(deviceId) ?? null);
  return peerLinkRtt !== null ? { rttMs: peerLinkRtt } : null;
}

export function hasNewerOnlinePresence(
  ctx: ControllerContext,
  deviceId: string,
  sinceEpoch: number,
): boolean {
  const entry = ctx.presenceById.get(deviceId);
  return Boolean(
    entry && entry.epoch > sinceEpoch && entry.snap.online && entry.snap.remoteControlEnabled,
  );
}

export function reconcileDevicesWithLivePresence(
  ctx: ControllerContext,
  devices: readonly RunnerDevice[],
  sinceEpoch: number,
): RunnerDevice[] {
  const peerLinkRttById = readPeerLinkRttById(ctx);
  let changed = false;
  const next = devices.map((device) => {
    const entry = ctx.presenceById.get(device.deviceId);
    const hasNewerPresence = Boolean(entry && entry.epoch > sinceEpoch);
    const nextOnline = hasNewerPresence ? Boolean(entry!.snap.online) : device.online;
    const nextRemote = hasNewerPresence
      ? nextOnline
        ? entry!.snap.remoteControlEnabled
        : device.remoteControlEnabled
      : device.remoteControlEnabled;
    const nextBusy = hasNewerPresence
      ? nextOnline
        ? Boolean(entry!.snap.busy)
        : false
      : device.busy;
    const nextLastSeenAt = hasNewerPresence
      ? Math.max(device.lastSeenAt || 0, normalizeLastSeenAt(entry!.snap.lastSeenAt))
      : device.lastSeenAt;
    const agentNetOwned =
      ctx.sessionLinks?.ownsOutbound?.(device.deviceId) === true ||
      (ctx.agentNetSocket?.supports(device.deviceId) === true &&
        ctx.agentNetSocket?.peerSnapshot(device.deviceId) != null);
    const nextTransport: RunnerDevice['transport'] = agentNetOwned
      ? 'agent-net'
      : device.transport === 'agent-net' &&
          ctx.isPeerAgentNetFallbackAuthenticated(device.deviceId)
        ? 'device-link'
        : device.transport;
    const liveRoute = nextOnline
      ? getPassiveRouteSnapshot(ctx, device.deviceId, nextTransport, peerLinkRttById)
      : null;
    const nextPath =
      nextTransport === 'agent-net'
        ? nextOnline
          ? (liveRoute?.path ?? (device.path === 'direct' ? null : device.path))
          : device.path
        : null;
    const nextRelayVia = relayViaForPath(nextPath, liveRoute, device.relayVia);
    const nextRttMs = nextOnline ? (liveRoute?.rttMs ?? null) : null;
    const nextLinked = nextOnline ? ctx.linkedDevices.has(device.deviceId) : false;
    if (
      device.online === nextOnline &&
      device.remoteControlEnabled === nextRemote &&
      device.busy === nextBusy &&
      device.lastSeenAt === nextLastSeenAt &&
      device.transport === nextTransport &&
      device.path === nextPath &&
      (device.relayVia ?? null) === nextRelayVia &&
      device.rttMs === nextRttMs &&
      device.linked === nextLinked
    ) {
      return device;
    }
    changed = true;
    return {
      ...device,
      online: nextOnline,
      remoteControlEnabled: nextRemote,
      busy: nextBusy,
      lastSeenAt: nextLastSeenAt,
      transport: nextTransport,
      path: nextPath,
      relayVia: nextRelayVia,
      rttMs: nextRttMs,
      linked: nextLinked,
    };
  });
  return changed ? next : [...devices];
}
