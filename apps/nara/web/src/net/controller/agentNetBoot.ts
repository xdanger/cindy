import {
  DeviceLinkClient,
  type LinkAcceptPayload,
  type RoutedDeviceLinkClient,
} from '@cindy/device-link';
import {
  AgentNetSessionLinks,
  AgentNetSocket,
  agentNetSessionLane,
  type PeerLinks,
  type PortableAgentNetClient,
} from '@cindy/agent-net/portable';
import {
  browserTransferCodec,
  createBrowserTransportModeProof,
  verifyAgentNetCertificate,
  verifyAgentNetDelegation,
  verifyBrowserTransportModeProof,
} from '../browserCrypto';
import { createBrowserCoreTransport } from '../browserTransport';
import { createBrowserAgentNetRtcRuntime } from '../browserRtcRuntime';
import { sameConnectionIssue } from './constants';
import { handleSessionSuspendWakeDetected } from './suspendWatch';
import { loadCoreWasmModule } from './wasmLoader';
import {
  noteAgentNetChannelAdopted,
  noteAgentNetConnectionReplaced,
  noteAgentNetDirectoryUpdated,
  noteAgentNetLinkOpenQueued,
  noteAgentNetLinkOpenWritten,
  noteAgentNetPeerDisconnected,
  noteAgentNetPeerReady,
} from './waiters';
import type { ControllerContext } from './types';

const REVOCATION_VERIFY_TIMEOUT_MS = 3_000;
const OPAQUE_REVOCATION_PROBE_COOLDOWN_MS = 30_000;

export type AgentNetExplicitRefusal = 'revoked' | 'reenrollment-required';
type AgentNetRefusalIssueDetail = 'agent-net-revoked' | 'agent-net-reenrollment-required';

function refusalIssueDetail(refusal: AgentNetExplicitRefusal): AgentNetRefusalIssueDetail {
  return refusal === 'reenrollment-required'
    ? 'agent-net-reenrollment-required'
    : 'agent-net-revoked';
}

export function classifyAgentNetExplicitRefusal(error: unknown): AgentNetExplicitRefusal | null {
  const code =
    error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (code === 'DEVICE_REVOKED') return 'revoked';
  if (code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL') return 'reenrollment-required';
  return null;
}

export function applyAgentNetExplicitRefusal(
  ctx: ControllerContext,
  error: unknown,
): AgentNetExplicitRefusal | null {
  const refusal = classifyAgentNetExplicitRefusal(error);
  if (!refusal) return null;
  ctx.agentNetRefused = true;
  setAgentNetRefusalIssue(ctx, refusalIssueDetail(refusal));
  return refusal;
}

function applyAgentNetCloseRefusalReason(ctx: ControllerContext, reason: string): boolean {
  if (reason === 'AGENT_NET_CLOSED_4410') {
    ctx.agentNetRefused = true;
    setAgentNetRefusalIssue(ctx, 'agent-net-revoked');
    return true;
  }
  if (reason === 'AGENT_NET_CLOSED_4401' || reason === 'AGENT_NET_CLOSED_4403') {
    ctx.agentNetRefused = true;
    return true;
  }
  return false;
}

function applyAgentNetPreHelloCloseRefusal(ctx: ControllerContext, error: unknown): boolean {
  const code =
    error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (code !== undefined || !(error instanceof Error)) return false;
  return applyAgentNetCloseRefusalReason(ctx, error.message);
}

async function probeOpaqueSocketFailureRefusal(
  api: PortableAgentNetClient,
): Promise<AgentNetExplicitRefusal | null> {
  if (typeof api.directory !== 'function') return null;
  try {
    await api.directory(AbortSignal.timeout(REVOCATION_VERIFY_TIMEOUT_MS));
    return null;
  } catch (error) {
    return classifyAgentNetExplicitRefusal(error);
  }
}

function setAgentNetRefusalIssue(
  ctx: ControllerContext,
  detail: AgentNetRefusalIssueDetail,
): void {
  const prev = ctx.effectiveIssue();
  ctx.agentNetRevokedIssue = {
    kind: 'device-removed',
    detail,
    at: Date.now(),
  };
  const nextIssue = ctx.effectiveIssue();
  if (!sameConnectionIssue(prev, nextIssue)) {
    ctx.emit({ type: 'issue', data: nextIssue });
  }
}

function wrapAgentNetSocketSend(
  ctx: ControllerContext,
  socket: AgentNetSocket,
  isCurrentAttempt: () => boolean,
  getAdoptState: () => { adoptingFrom: string | null; adopted: boolean },
): void {
  const rawSend = socket.send.bind(socket);
  socket.send = (text: string) => {
    if (
      isCurrentAttempt() &&
      typeof text === 'string' &&
      (text.includes('"link-open"') || text.includes('"link-close"'))
    ) {
      try {
        const env = JSON.parse(text) as { kind?: unknown; dst?: unknown };
        if (
          env.kind === 'link-close' &&
          typeof env.dst === 'string' &&
          ctx.suppressAgentNetLinkClosePeers.has(env.dst)
        ) {
          return;
        }
        if (env.kind === 'link-open' && typeof env.dst === 'string') {
          if (ctx.explicitlyClosedPeers.has(env.dst)) {
            const closedDst = env.dst;
            queueMicrotask(() => {
              if (isCurrentAttempt() && ctx.explicitlyClosedPeers.has(closedDst)) {
                ctx.client?.closeLink(closedDst, 'user', 'outbound');
              }
            });
            return;
          }
          const carrierId = ctx.peerConnectionId.get(env.dst);
          const adoptState = getAdoptState();
          const midAdopt = adoptState.adoptingFrom === env.dst && !adoptState.adopted;
          if (midAdopt || carrierId === undefined) {
            noteAgentNetLinkOpenQueued(ctx, env.dst, midAdopt);
          } else {
            noteAgentNetLinkOpenWritten(ctx, env.dst, carrierId);
          }
        }
      } catch {
        rawSend(text);
        return;
      }
    }
    rawSend(text);
  };
}

export function createTransportAttestationHandlers(ctx: ControllerContext, isCurrent: () => boolean) {
  const transportAttestation = (peer: string, requestId: string): unknown => {
    if (!isCurrent() || !ctx.agentNetIdentity) return undefined;
    return createBrowserTransportModeProof(
      ctx.agentNetIdentity,
      peer,
      requestId,
      Boolean(ctx.agentNetSocket && !ctx.agentNetRefused),
    );
  };

  const verifyPeerTransportAttestation = (
    peer: string,
    requestId: string,
    proof: unknown,
  ): boolean => {
    if (!isCurrent()) return false;
    if (!ctx.isKnownAgentNetPeer(peer)) return true;
    const rootKey = ctx.agentNetApi?.rootPublicKey;
    const localDeviceId = ctx.agentNetIdentity?.deviceId ?? ctx.auth.deviceId;
    const liveCert = ctx.agentNetSocket?.certificateFor(peer);
    const cert = liveCert ?? ctx.knownAgentNetPeers.get(peer);
    if (!rootKey || !cert) return false;
    if (!verifyBrowserTransportModeProof(cert, localDeviceId, requestId, proof)) return false;
    const issuedAt = cert.issuedAt;
    const peerListedInCurrentRoster =
      liveCert !== undefined ||
      (ctx.agentNetRosterOnline === null
        ? !ctx.removedAgentNetPeers.has(peer)
        : ctx.agentNetRosterOnline.has(peer));
    if (proof.enabled === true && !peerListedInCurrentRoster) {
      return false;
    }
    if (verifyAgentNetCertificate(rootKey, cert)) {
      ctx.authenticatedPeerAgentNetMode.set(peer, proof.enabled);
      return true;
    }
    if (proof.enabled === false && verifyAgentNetCertificate(rootKey, cert, issuedAt)) {
      ctx.authenticatedPeerAgentNetMode.set(peer, false);
      return true;
    }
    return false;
  };

  return { transportAttestation, verifyPeerTransportAttestation };
}

export async function openAgentNetPrimarySocket(
  ctx: ControllerContext,
  params: {
    region: string;
    userId: string;
    generation: number;
    routed: RoutedDeviceLinkClient;
    sessionLinks: AgentNetSessionLinks;
    isCurrentAttempt: () => boolean;
  },
  retriedClockSkew = false,
): Promise<AgentNetSocket | null> {
  if (ctx.agentNetRefused || !params.isCurrentAttempt()) return null;
  const assertCurrentAttempt = () => {
    if (!params.isCurrentAttempt()) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  let adoptingFrom: string | null = null;
  let adopted = false;
  let resolvedApi: PortableAgentNetClient | null = null;
  let signedOffsetMs = 0;
  let openedSocket: AgentNetSocket | null = null;
  let revocationProbeInFlight = false;
  let revocationProbeSeq = 0;
  let lastRevocationProbeAt: number | null = null;
  try {
    const [{ api, identity }, coreModule] = await Promise.all([
      ctx.ensureAgentNetMemberSingleFlight(params.region, params.userId, params.generation),
      loadCoreWasmModule(),
    ]);
    resolvedApi = api;
    assertCurrentAttempt();
    ctx.resetAgentNetSocketState();
    signedOffsetMs = api.clockOffsetMs();
    const socket = await AgentNetSocket.openWithBindings({
      client: api,
      assertCurrent: assertCurrentAttempt,
      userId: params.userId,
      lanDiscovery: false,
      verifyUpgradeRefusal: true,
      bindings: {
        verifyCertificate: verifyAgentNetCertificate,
        verifyDelegation: verifyAgentNetDelegation,
        createTransport: (transportOpts) =>
          createBrowserCoreTransport({
            ...transportOpts,
            onIncoming: (channel) => {
              const deviceId = transportOpts.relayIdOf?.(channel.remoteId);
              const replacing =
                deviceId === undefined ? undefined : ctx.peerConnectionId.get(deviceId);
              adoptingFrom = deviceId ?? null;
              adopted = false;
              try {
                transportOpts.onIncoming(channel);
              } finally {
                adoptingFrom = null;
              }
              if (deviceId && replacing !== undefined && adopted && params.isCurrentAttempt()) {
                noteAgentNetConnectionReplaced(ctx, deviceId, replacing);
              }
            },
            transportPrivateKey: identity.transportPrivateKey,
            coreModule,
            webrtcRuntime: createBrowserAgentNetRtcRuntime({
              getAccessToken: () => ctx.auth.getAccessToken(),
              refreshAccessToken: () => ctx.auth.refreshAccessToken(),
              getRegion: () => ctx.auth.getRegion(),
            }),
            webrtcRole: 'initiator',
            onLog: (level, message) => ctx.log(level, message),
          }),
      },
      onPathChanged: (deviceId, path) => {
        if (!params.isCurrentAttempt()) return;
        const isIncomingAdopt = deviceId === adoptingFrom;
        if (isIncomingAdopt) adopted = true;
        if (path) {
          if (ctx.authenticatedPeerAgentNetMode.get(deviceId) === false) {
            ctx.authenticatedPeerAgentNetMode.delete(deviceId);
          }
          const wasDisconnected = ctx.disconnectedAgentNetPeers.delete(deviceId);
          if (isIncomingAdopt || !ctx.peerConnectionId.has(deviceId)) {
            const newConnectionId = ++ctx.nextPeerConnectionId;
            ctx.peerConnectionId.set(deviceId, newConnectionId);
            ctx.connectedAt.set(deviceId, performance.now());
            noteAgentNetChannelAdopted(ctx, deviceId, newConnectionId);
            if (wasDisconnected) {
              ctx.reopenCachedAgentNetLink(deviceId, 'agent-net-reconnected');
            }
          }
          noteAgentNetPeerReady(ctx, deviceId);
        } else {
          if (ctx.peerConnectionId.has(deviceId)) {
            ctx.disconnectedAgentNetPeers.add(deviceId);
          }
          ctx.connectedAt.delete(deviceId);
          ctx.peerConnectionId.delete(deviceId);
          noteAgentNetPeerDisconnected(ctx, deviceId);
        }
      },
      onDirectory: (directory) => {
        if (!params.isCurrentAttempt()) return;
        noteAgentNetDirectoryUpdated(ctx, directory);
      },
      onRelayConnected: () => {
        if (!params.isCurrentAttempt()) return;
        revocationProbeSeq += 1;
        revocationProbeInFlight = false;
        lastRevocationProbeAt = null;
      },
      onRelayConnectFailed: (reason) => {
        if (
          !params.isCurrentAttempt() ||
          ctx.agentNetRefused ||
          !openedSocket ||
          ctx.agentNetSocket !== openedSocket ||
          openedSocket.relayConnected()
        ) {
          return;
        }
        const targetSocket = openedSocket;
        if (applyAgentNetCloseRefusalReason(ctx, reason)) {
          ctx.log('warn', `Agent-Net 拒绝此设备 (${reason})，回退到 Device Link Relay`);
          ctx.agentNetSocket = null;
          targetSocket.close(1006);
          return;
        }
        if (
          reason !== 'AGENT_NET_SOCKET_ERROR' ||
          revocationProbeInFlight ||
          (lastRevocationProbeAt !== null &&
            Date.now() - lastRevocationProbeAt < OPAQUE_REVOCATION_PROBE_COOLDOWN_MS)
        ) {
          return;
        }
        const probeSeq = ++revocationProbeSeq;
        revocationProbeInFlight = true;
        lastRevocationProbeAt = Date.now();
        void probeOpaqueSocketFailureRefusal(api)
          .then((refusal) => {
            if (
              !refusal ||
              probeSeq !== revocationProbeSeq ||
              !params.isCurrentAttempt() ||
              ctx.agentNetRefused ||
              ctx.agentNetSocket !== targetSocket ||
              targetSocket.relayConnected()
            ) {
              return;
            }
            ctx.agentNetRefused = true;
            setAgentNetRefusalIssue(ctx, refusalIssueDetail(refusal));
            const reasonCode =
              refusal === 'reenrollment-required'
                ? 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'
                : 'DEVICE_REVOKED';
            ctx.log('warn', `Agent-Net 拒绝此设备 (${reasonCode})，回退到 Device Link Relay`);
            ctx.agentNetSocket = null;
            targetSocket.close(1006);
          })
          .finally(() => {
            if (revocationProbeSeq === probeSeq) {
              revocationProbeInFlight = false;
            }
          });
      },
      onRelayReplaced: () => {
        if (!params.isCurrentAttempt()) return;
        params.routed.setDuplicateIdentityCooldown(true);
        ctx.agentNetSocket?.setDuplicateIdentityCooldown(true);
        ctx.log(
          'warn',
          'Agent-Net relay connection replaced (4409); slowing reconnect to prevent multi-tab eviction',
        );
      },
      onIdentityRefused: (reason) => {
        if (!params.isCurrentAttempt()) return false;
        ctx.agentNetRefused = true;
        if (reason === 'AGENT_NET_CLOSED_4410') {
          setAgentNetRefusalIssue(ctx, 'agent-net-revoked');
        }
        ctx.log('warn', `Agent-Net 拒绝此设备 (${reason})，回退到 Device Link Relay`);
        return true;
      },
    });
    if (!params.isCurrentAttempt()) {
      socket.close();
      return null;
    }
    openedSocket = socket;
    ctx.agentNetSocket?.close();
    ctx.agentNetSocket = socket;
    wrapAgentNetSocketSend(ctx, socket, params.isCurrentAttempt, () => ({
      adoptingFrom,
      adopted,
    }));
    socket.useSessions({
      laneFor: agentNetSessionLane,
      handlers: (peer) => {
        if (params.isCurrentAttempt()) {
          ctx.peerSessionAttachedSeq.set(peer, ++ctx.agentNetTopologySeq);
        }
        const handlers = params.sessionLinks.handlers(peer);
        queueMicrotask(() => {
          if (params.isCurrentAttempt()) noteAgentNetPeerReady(ctx, peer);
        });
        return handlers;
      },
    });
    return socket;
  } catch (error) {
    if (!params.isCurrentAttempt()) return null;
    ctx.resetAgentNetSocketState();
    const msg = error instanceof Error ? error.message : String(error);
    const refused =
      Boolean(applyAgentNetExplicitRefusal(ctx, error)) ||
      (resolvedApi !== null && applyAgentNetPreHelloCloseRefusal(ctx, error));
    if (!refused && resolvedApi !== null && error instanceof Error && msg === 'AGENT_NET_SOCKET_ERROR') {
      const probeRefusal = await probeOpaqueSocketFailureRefusal(resolvedApi);
      if (!params.isCurrentAttempt()) return null;
      if (probeRefusal) {
        ctx.agentNetRefused = true;
        setAgentNetRefusalIssue(ctx, refusalIssueDetail(probeRefusal));
      } else if (
        !retriedClockSkew &&
        resolvedApi.clockOffsetStore().hasDiverged(resolvedApi.base, signedOffsetMs)
      ) {
        ctx.log('info', 'Agent-Net 已校正本机时钟偏差，重新建立连接');
        return openAgentNetPrimarySocket(ctx, params, true);
      }
    }
    ctx.log('warn', `Agent-Net 初始化失败（${msg}），回退到官方 Device Link Relay`);
    return null;
  }
}

export async function openOnPrimaryWithSessionGrace(
  ctx: ControllerContext,
  params: {
    peer: string;
    payload: unknown;
    timeoutMs: number | undefined;
    primary: () => Promise<LinkAcceptPayload>;
    options?: { preSend?: () => void };
    routed: RoutedDeviceLinkClient;
    sessionLinks: AgentNetSessionLinks;
    isCurrent: () => boolean;
  },
): Promise<LinkAcceptPayload> {
  const { peer, payload, timeoutMs, primary, options, routed, sessionLinks, isCurrent } = params;
  const active =
    (payload && typeof payload === 'object'
      ? ctx.openLinkAttemptByPayload.get(payload)
      : undefined) ?? ctx.openLinkAttempts.get(peer);
  const computeRemaining = (): number | undefined => {
    if (!active) return timeoutMs;
    const remaining = active.remainingBudgetMs();
    if (remaining <= 0) return 0;
    return timeoutMs === undefined ? remaining : Math.min(timeoutMs, remaining);
  };
  const assertOpenEligible = (): number | undefined => {
    if (!isCurrent() || (active && !active.isCurrentAttempt())) {
      throw Object.assign(new Error('Control link attempt superseded or closed'), {
        code: 'LINK_NOT_OPEN',
      });
    }
    const remaining = computeRemaining();
    if (remaining !== undefined && remaining <= 0) {
      throw Object.assign(new Error('Control link open timed out'), {
        code: 'INVOKE_TIMEOUT',
      });
    }
    return remaining;
  };
  assertOpenEligible();
  const graceMs = ctx.agentNetSocket?.pathTo(peer) !== 'direct' ? 4_000 : 3_000;
  const waitUntil = performance.now() + graceMs;
  while (!sessionLinks.available(peer)) {
    const remaining = assertOpenEligible();
    if (active?.isInSessionRecovery?.() && !ctx.peerConnectionId.has(peer)) break;
    if (ctx.connectedAt.has(peer) && sessionLinks.sessionPendingMs(peer) === 0) break;
    const waitLeft = Math.min(waitUntil - performance.now(), remaining ?? Number.POSITIVE_INFINITY);
    if (waitLeft <= 0) break;
    await sessionLinks.awaitSession(peer, Math.min(100, waitLeft));
  }
  const finalRemaining = assertOpenEligible();
  if (sessionLinks.available(peer)) {
    return sessionLinks.openLink(peer, payload, finalRemaining, options);
  }
  if (
    active?.isInSessionRecovery?.() &&
    (!ctx.peerConnectionId.has(peer) || sessionLinks.hasPendingRequestsTo(peer))
  ) {
    throw Object.assign(new Error('Agent-Net peer channel disconnected during recovery'), {
      code: 'DEVICE_OFFLINE',
    });
  }
  active?.onFallbackCarrierUsed?.({
    closeLink: (dst, reason, dir) =>
      DeviceLinkClient.prototype.closeLink.call(routed, dst, reason, dir),
    isBusyForPeer: (p) =>
      DeviceLinkClient.prototype.getReliableSendQueueDepth.call(routed, p) > 0 ||
      DeviceLinkClient.prototype.hasPendingRequestsTo.call(routed, p),
  });
  return primary();
}

export function createControllerSessionLinks(
  ctx: ControllerContext,
  routed: RoutedDeviceLinkClient,
  getFacade: () => PeerLinks | null,
  isCurrent: () => boolean,
): AgentNetSessionLinks {
  const sessionLinks = new AgentNetSessionLinks({
    session: (peer) =>
      ctx.explicitlyClosedPeers.has(peer) ? null : (ctx.agentNetSocket?.session(peer) ?? null),
    connectionEpoch: (peer): number => (getFacade() ?? routed).connectionFor(peer).getConnectionEpoch(),
    selfDeviceId: (): string | null => routed.getSelfDeviceId(),
    transferCodec: browserTransferCodec,
    path: (peer) => ctx.agentNetSocket?.pathTo(peer) ?? null,
    rttMs: (peer) => ctx.agentNetSocket?.peerSnapshot(peer)?.rttMs ?? null,
    onRelayStall: (peer) => ctx.agentNetSocket?.relayStalled(peer),
    onDirectStall: (peer) => {
      if (!isCurrent() || ctx.agentNetRefused) return;
      ctx.agentNetSocket?.directStalled?.(peer);
    },
    onSuspendWakeDetected: () => {
      if (!isCurrent() || ctx.agentNetRefused) return;
      handleSessionSuspendWakeDetected(ctx);
    },
    connectedAt: (peer) => ctx.connectedAt.get(peer) ?? null,
    connect: (peer) => ctx.agentNetSocket?.connectSession(peer) ?? Promise.resolve(false),
    agentNetPeer: (peer) => {
      if (!ctx.agentNetSocket || !ctx.agentNetSocket.knowsPeer(peer)) return null;
      return ctx.agentNetSocket.canConnectSession(peer) ? 'online' : 'offline';
    },
    reopenLink: (deviceId) => {
      if (!isCurrent()) return;
      if (ctx.openingLinks.has(deviceId)) {
        const liveSession = ctx.agentNetSocket?.session?.(deviceId) ?? null;
        if (liveSession !== null) {
          ctx.deferredSessionReopenTargets.set(deviceId, {
            session: liveSession,
            forceRetrySameSession: false,
          });
        }
        return;
      }
      ctx.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
    },
    log: {
      debug: () => undefined,
      info: (msg, ...rest) => ctx.log('info', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
      warn: (msg, ...rest) => ctx.log('warn', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
      error: (msg, ...rest) => ctx.log('error', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
    },
  });

  const rawSessionOpenLink = sessionLinks.openLink.bind(sessionLinks);
  sessionLinks.openLink = (peer, payload, timeoutMs, options) => {
    const active =
      (payload && typeof payload === 'object'
        ? ctx.openLinkAttemptByPayload.get(payload)
        : undefined) ?? ctx.openLinkAttempts.get(peer);
    if (active && !active.isCurrentAttempt()) {
      return Promise.reject(
        Object.assign(new Error('Control link attempt superseded or closed'), {
          code: 'LINK_NOT_OPEN',
        }),
      );
    }
    const selectedSession = ctx.agentNetSocket?.session?.(peer) ?? null;
    if (selectedSession !== null) {
      active?.onSessionTried?.(selectedSession);
    }
    return rawSessionOpenLink(peer, payload, timeoutMs, options);
  };

  return sessionLinks;
}

export function wrapCarrierCheckedInvokes(
  ctx: ControllerContext,
  routed: RoutedDeviceLinkClient,
  sessionLinks: AgentNetSessionLinks,
): void {
  const rawRoutedInvoke = routed.invoke.bind(routed);
  routed.invoke = (dst, payload, timeoutMs, options) => {
    const checkCarrier = ctx.carrierPreSendByPayload.get(payload);
    if (!checkCarrier) {
      return rawRoutedInvoke(dst, payload, timeoutMs, options);
    }
    const selectedConn = routed.connectionFor(dst);
    const legacyConn = routed.legacyConnection();
    const carrier: 'primary' | 'legacy' | 'other' =
      selectedConn === routed
        ? 'primary'
        : legacyConn && selectedConn === legacyConn
          ? 'legacy'
          : 'other';
    const existingPreSend = options?.preSend;
    const existingBeforeDispatch = options?.beforeDispatch;
    const boundCheck = () => checkCarrier(carrier);
    return rawRoutedInvoke(dst, payload, timeoutMs, {
      ...options,
      preSend: () => {
        existingPreSend?.();
        boundCheck();
      },
      beforeDispatch: () => {
        existingBeforeDispatch?.();
        boundCheck();
      },
    });
  };

  const rawSessionInvoke = sessionLinks.invoke.bind(sessionLinks);
  sessionLinks.invoke = (dst, payload, timeoutMs, options) => {
    const checkCarrier = ctx.carrierPreSendByPayload.get(payload);
    if (!checkCarrier) {
      return rawSessionInvoke(dst, payload, timeoutMs, options);
    }
    const existingPreSend = options?.preSend;
    const existingBeforeDispatch = options?.beforeDispatch;
    const boundCheck = () => checkCarrier('session');
    return rawSessionInvoke(dst, payload, timeoutMs, {
      ...options,
      preSend: () => {
        existingPreSend?.();
        boundCheck();
      },
      beforeDispatch: () => {
        existingBeforeDispatch?.();
        boundCheck();
      },
    });
  };
}

