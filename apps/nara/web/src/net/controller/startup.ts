import { translateRuntime } from '../../i18n/runtimeBridge';
import {
  RoutedDeviceLinkClient,
  type DeviceLinkConnectionIssue,
} from '@cindy/device-link';
import {
  type AgentNetSessionLinks,
  routeSessionPeers,
  type PeerLinks,
} from '@cindy/agent-net/portable';
import { remoteMediaCache, remoteVideoCache, sentMediaPreviewCache } from '../browserMedia';
import {
  classifyAgentNetExplicitRefusal,
  createControllerSessionLinks,
  createTransportAttestationHandlers,
  openAgentNetPrimarySocket,
  openOnPrimaryWithSessionGrace,
  wrapCarrierCheckedInvokes,
} from './agentNetBoot';
import type { RejoinDeviceResult } from '../runtimeContract';
import { AGENT_NET_NODE_SENTINEL_TOKEN } from './constants';
import { bindFacadeEvents } from './facadeEvents';
import {
  createCompatLegacyFallbackCoordinator,
  createLegacyRelayClientOptions,
} from './legacyCompat';
import type { ControllerContext, StopControllerOptions } from './types';

export async function startControllerInternal(
  ctx: ControllerContext,
  region: string,
  userId: string,
  scope: string,
  generation: number,
  preserveAgentNetRefused = false,
  preserveMediaCache = false,
  preserveAgentNetRevokedIssue: DeviceLinkConnectionIssue | null = null,
): Promise<void> {
  await ctx.stopInternal(false, {
    preserveMediaCache,
    preserveAgentNetRevokedIssue,
  });
  if (ctx.startGeneration !== generation) return;
  ctx.startedScope = scope;
  if (!preserveAgentNetRefused) {
    ctx.agentNetRefused = false;
  }
  if (ctx.agentNetRefused && !ctx.agentNetIdentity) {
    ctx.agentNetIdentity = ctx.loadStoredAgentNetIdentity(region, userId);
  }
  ctx.log(
    'info',
    `Starting browser E2EE controller (region=${region.toUpperCase()}, deviceId=${ctx.auth.deviceId.slice(0, 8)}…)`,
  );

  const isCurrent = () =>
    ctx.startGeneration === generation &&
    ctx.startedScope === scope &&
    ctx.auth.getRegion() === region &&
    ctx.auth.getUserId() === userId;
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error('AGENT_NET_OWNER_CHANGED');
  };

  const relayOptions = createLegacyRelayClientOptions(ctx, isCurrent);
  let encrypted = false;
  let facade: PeerLinks | null = null;
  let routed!: RoutedDeviceLinkClient;
  let sessionLinks!: AgentNetSessionLinks;
  let agentNetOpenAttempt = 0;

  const compatFallback = createCompatLegacyFallbackCoordinator(ctx, {
    isCurrent,
    getRouted: () => routed,
    getCurrentAttempt: () => agentNetOpenAttempt,
    relayOptions,
  });
  const { transportAttestation, verifyPeerTransportAttestation } = createTransportAttestationHandlers(
    ctx,
    isCurrent,
  );

  routed = new RoutedDeviceLinkClient(
    {
      ...relayOptions,
      reliablePeerTransport: () => encrypted,
      transportAttestation,
      verifyTransportAttestation: (peer, requestId, proof) => {
        if (encrypted) {
          ctx.authenticatedPeerAgentNetMode.set(peer, true);
          return true;
        }
        return verifyPeerTransportAttestation(peer, requestId, proof);
      },
      getToken: async () =>
        !ctx.agentNetRefused &&
        (ctx.agentNetSocket || ctx.hasValidCachedAgentNetCertificate(region, userId))
          ? AGENT_NET_NODE_SENTINEL_TOKEN
          : relayOptions.getToken(),
      createWebSocket: async (url, headers) => {
        assertCurrent();
        const attempt = ++agentNetOpenAttempt;
        const openConnEpoch = routed.getConnectionEpoch();
        const isCurrentAttempt = () =>
          isCurrent() &&
          agentNetOpenAttempt === attempt &&
          routed.getConnectionEpoch() === openConnEpoch;
        const assertCurrentOpen = () => {
          if (!isCurrentAttempt()) {
            throw new Error('AGENT_NET_OWNER_CHANGED');
          }
        };
        encrypted = false;
        ctx.primaryEncrypted = false;
        compatFallback.recordRetiringAgentNetSocket();
        ctx.resetAgentNetSocketState({ closeSocket: true });
        const socket = await openAgentNetPrimarySocket(ctx, {
          region,
          userId,
          generation,
          routed,
          sessionLinks,
          isCurrentAttempt,
        });
        if (socket) {
          compatFallback.onAgentNetSocketOpened();
          encrypted = true;
          ctx.primaryEncrypted = true;
          ctx.log('info', '已通过浏览器 WASM Agent-Net 建立端到端加密通道');
          return socket;
        }
        assertCurrentOpen();
        return compatFallback.openFallbackWebSocket(url, headers, attempt, assertCurrentOpen);
      },
    },
    undefined,
    {
      active: compatFallback.isActive,
      useForPeer: compatFallback.useForPeer,
      probeForPeer: compatFallback.probeForPeer,
      primaryCapability: 'agent-net-node-v2',
      prefersPrimary: (payload) => {
        const value = payload as {
          capabilities?: string[];
          transportAttestation?: { enabled?: unknown };
        } | null;
        const mode = value?.transportAttestation?.enabled;
        return typeof mode === 'boolean'
          ? mode
          : value?.capabilities?.includes('agent-net-node-v2') === true;
      },
      openOnPrimary: (peer, payload, timeoutMs, primary, options) =>
        openOnPrimaryWithSessionGrace(ctx, {
          peer,
          payload,
          timeoutMs,
          primary,
          options,
          routed,
          sessionLinks,
          isCurrent,
        }),
      options: {
        ...relayOptions,
        transportCapabilities: () =>
          ctx.agentNetSocket && !ctx.agentNetRefused ? ['agent-net-node-v2'] : [],
        transportAttestation,
        verifyTransportAttestation: verifyPeerTransportAttestation,
      },
    },
  );

  sessionLinks = createControllerSessionLinks(ctx, routed, () => facade, isCurrent);
  wrapCarrierCheckedInvokes(ctx, routed, sessionLinks);
  facade = routeSessionPeers(routed, sessionLinks, { debug: () => undefined });
  ctx.carrierWrappedClients.add(facade);
  bindFacadeEvents(ctx, facade, routed, isCurrent, compatFallback.onPrimaryOnline);

  ctx.routedClient = routed;
  ctx.sessionLinks = sessionLinks;
  ctx.client = facade;
  facade.start();
  compatFallback.ensureWatched(routed.legacyConnection());
  ctx.installLifecycleListeners();
}

export async function rejoinControllerDevice(
  ctx: ControllerContext,
  expectedScope?: { region: string; userId: string },
  opts?: { signal?: AbortSignal },
): Promise<RejoinDeviceResult> {
  if (ctx.rejoinInFlight) {
    throw Object.assign(new Error('Device rejoin already in progress'), {
      code: 'DEVICE_REJOIN_BUSY',
    });
  }
  const signal = opts?.signal;
  if (signal?.aborted) {
    throw Object.assign(new Error('Device rejoin aborted'), { code: 'ABORTED' });
  }
  const region = ctx.auth.getRegion();
  const userId = ctx.auth.getUserId();
  if (!userId) {
    throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  if (expectedScope && (expectedScope.region !== region || expectedScope.userId !== userId)) {
    throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
  }
  const startGen = ctx.startGeneration;
  const assertCurrent = () => {
    if (signal?.aborted) {
      throw Object.assign(new Error('Device rejoin aborted'), { code: 'ABORTED' });
    }
    if (
      ctx.startGeneration !== startGen ||
      ctx.auth.getRegion() !== region ||
      ctx.auth.getUserId() !== userId
    ) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
  };
  const run = (async (): Promise<RejoinDeviceResult> => {
    try {
      await ctx.officialFetch('device-link', '/api/device-link/rejoin', {
        method: 'POST',
        body: {},
        timeoutMs: 10_000,
        signal,
        assertCurrent,
      });
    } catch (error) {
      assertCurrent();
      const status =
        error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
      if (status === 404) {
        throw Object.assign(new Error('DEVICE_REJOIN_UNSUPPORTED'), {
          code: 'DEVICE_REJOIN_UNSUPPORTED',
          status: 404,
        });
      }
      throw error;
    }
    assertCurrent();

    let agentNet: RejoinDeviceResult['agentNet'] = 'unavailable';
    let keepAgentNetRefused = false;
    let keepAgentNetRevokedIssue: DeviceLinkConnectionIssue | null = null;
    try {
      await ctx.ensureAgentNetMember(region, userId, assertCurrent, { rejoin: true, signal });
      ctx.agentNetRefused = false;
      ctx.agentNetRevokedIssue = null;
      agentNet = 'rejoined';
    } catch (error) {
      assertCurrent();
      const msg = error instanceof Error ? error.message : String(error);
      const requiresRemoval = classifyAgentNetExplicitRefusal(error) === 'reenrollment-required';
      keepAgentNetRefused = true;
      ctx.agentNetRefused = true;
      keepAgentNetRevokedIssue = {
        kind: 'device-removed',
        detail: requiresRemoval
          ? 'agent-net-rejoin-requires-removal'
          : 'agent-net-rejoin-unavailable',
        at: Date.now(),
      };
      ctx.log(
        'warn',
        requiresRemoval
          ? `Agent-Net 重新加入需先移除旧设备（${msg}），先恢复 Device Link 连接`
          : `Agent-Net 重新加入失败（${msg}），先恢复 Device Link 连接`,
      );
      agentNet = requiresRemoval ? 'requires-approval' : 'unavailable';
    }
    assertCurrent();

    ctx.issue = null;
    ctx.legacyDeviceRemovedIssue = null;
    ctx.missingSelfDeviceRemovedIssue = null;
    ctx.agentNetRevokedIssue = keepAgentNetRevokedIssue;
    ctx.compatLegacyReachedOnline = false;
    await ctx.stop({
      preserveMediaCache: true,
      preserveAgentNetRevokedIssue: keepAgentNetRevokedIssue,
    });
    if (ctx.auth.getRegion() !== region || ctx.auth.getUserId() !== userId) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
    if (keepAgentNetRefused) {
      ctx.agentNetRefused = true;
    }
    await ctx.start({
      preserveAgentNetRefused: keepAgentNetRefused,
      preserveMediaCache: true,
      preserveAgentNetRevokedIssue: keepAgentNetRevokedIssue,
    });
    return { agentNet };
  })();

  ctx.rejoinInFlight = run;
  try {
    return await run;
  } finally {
    if (ctx.rejoinInFlight === run) {
      ctx.rejoinInFlight = null;
    }
  }
}

export async function stopControllerInternal(
  ctx: ControllerContext,
  emitStatus: boolean,
  opts?: StopControllerOptions,
): Promise<void> {
  ctx.statusOnlineEpoch += 1;
  ctx.disposeLifecycleListeners();
  ctx.startedScope = null;
  ctx.linkedDevices.clear();
  ctx.openingLinks.clear();
  ctx.openLinkAttempts.clear();
  ctx.linkOpenConnectionReplaced.clear();
  ctx.agentNetPeerReadyWaiters.clear();
  ctx.compatLegacyOnlineWaiters.clear();
  ctx.agentNetPeerDisconnectedWaiters.clear();
  ctx.agentNetDirectoryWaiters.clear();
  ctx.agentNetRosterOnline = null;
  ctx.peerSessionAttachedSeq.clear();
  ctx.peerDirectoryOfflineSeq.clear();
  ctx.peerRemoteDisabledWaiters.clear();
  ctx.pendingSubscribes.clear();
  ctx.rehydrateTopics.clear();
  ctx.peerLinkEpochs.clear();
  ctx.explicitlyClosedPeers.clear();
  ctx.remoteControlDisabledPeers.clear();
  ctx.remoteDisabledClosedPeers.clear();
  ctx.deferredSessionReopenTargets.clear();
  ctx.deferredDirectoryReopenPeers.clear();
  ctx.presenceById.clear();
  ctx.latestSeenAtByDevice.clear();
  ctx.partialV2Renames.clear();
  ctx.recentDeviceRenames.clear();
  ctx.recentDeviceDeletes.clear();
  ctx.connectedAt.clear();
  ctx.peerConnectionId.clear();
  ctx.disconnectedAgentNetPeers.clear();
  ctx.suppressAgentNetLinkClosePeers.clear();
  ctx.abandonedSessionOpenRevision.clear();
  ctx.knownAgentNetPeers.clear();
  ctx.knownAgentNetPeerIds.clear();
  ctx.removedAgentNetPeers.clear();
  ctx.previousAgentNetOnlinePeers.clear();
  ctx.authenticatedPeerAgentNetMode.clear();
  ctx.handingOffCompatLegacyToFallback = false;
  ctx.stoppedLegacyForFallback = null;
  ctx.directoryDiscoveryInFlight = null;
  ctx.lastDirectorySuccessAt = 0;
  ctx.directorySnapshotSeq = 0;
  ctx.lastDirectoryCompletedSeq = 0;
  ctx.lastDirectorySnapshot = null;
  if (!opts?.preserveMediaCache) {
    sentMediaPreviewCache.clear();
    remoteMediaCache.clear();
    remoteVideoCache.clear();
  }
  ctx.filePeerCaps.clear();
  ctx.filePeerCapsInFlight.clear();
  ctx.filePeerQueues.clear();
  ctx.mediaFetchRpcInFlight.clear();
  ctx.client?.stop();
  ctx.client = null;
  for (const waiters of [...ctx.peerLinkInvalidatedWaiters.values()]) {
    for (const notify of [...waiters]) notify();
  }
  ctx.peerLinkInvalidatedWaiters.clear();
  ctx.routedClient = null;
  ctx.sessionLinks = null;
  ctx.agentNetSocket?.close();
  ctx.agentNetSocket = null;
  ctx.agentNetApi = null;
  ctx.agentNetIdentity = null;
  ctx.agentNetMemberInFlight = null;
  ctx.status = 'stopped';
  ctx.primaryEncrypted = false;
  ctx.issue = null;
  ctx.legacyDeviceRemovedIssue = null;
  ctx.missingSelfDeviceRemovedIssue = null;
  ctx.agentNetRevokedIssue = opts?.preserveAgentNetRevokedIssue ?? null;
  ctx.compatLegacyReachedOnline = false;
  ctx.lastDeviceLinkSelfCheckSeq = 0;
  ctx.lastDeviceLinkPartialSelfSeenSeq = 0;
  if (emitStatus) {
    ctx.emit({ type: 'status', data: ctx.getStatusSnapshot() });
  }
}
