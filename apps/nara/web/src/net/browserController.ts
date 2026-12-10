import { KeyedSerialQueue } from '../asyncPrimitives';
import {
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  remoteDesktopVideoIcePath,
  resolveDesktopVideoIceConfig,
  type DesktopVideoIceConfig,
  type DeviceLinkClient,
  type DeviceLinkConnectionIssue,
  type DeviceLinkStatus,
  type LinkAcceptPayload,
  type PushPayload,
  type RoutedDeviceLinkClient,
  type Topic,
  type WsWireGuard,
} from '@cindy/device-link';
import type {
  AgentNetSessionLinks,
  AgentNetSocket,
  PeerLinks,
  PortableAgentNetClient,
} from '@cindy/agent-net/portable';
import type { DeviceCertificate, DeviceView } from '@cindy/agent-net-protocol';
import type { NaraSerializedAttachment } from '../attachments';
import type { BrowserAuth } from './browserAuth';
import type { BrowserAgentNetIdentity } from './browserCrypto';
import type { BrowserControllerEvent } from './runtimeContract';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';
import {
  AUTH_TOKEN_WAIT_TIMEOUT_MS,
  DEFAULT_MEDIA_RETRY_DELAY_MS,
  DIRECTORY_FETCH_TIMEOUT_MS,
  LINK_OPEN_BUDGET_MS,
  OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS,
  attachDeviceListSnapshotMeta,
  getDeviceListSnapshotMeta,
  type DeviceListSnapshotMeta,
} from './controller/constants';
import { listControllerDevices } from './controller/directory';
import { deleteControllerDevice, renameControllerDevice } from './controller/directoryMutations';
import {
  awaitBoundedToken,
  ensureAgentNetMember,
  ensureAgentNetMemberSingleFlight,
  hasValidCachedAgentNetCertificate,
  identityStorageKey,
  isKnownAgentNetPeer,
  isPeerAgentNetFallbackAuthenticated,
  loadStoredAgentNetIdentity,
  officialFetch,
  proxyBase,
  resolvePeerAgentNetCertificate,
} from './controller/enrollment';
import {
  applyAgentNetDirectoryRevoked,
  closeLinkWithoutAgentNetDial,
  handleInboundPush,
  hasLiveNonSharedRelayPath,
  hasRecoveryIntent,
  invalidateAllPeerLinks,
  invalidatePeerLink,
  isAgentNetRosterConfirmedOffline,
  isPeerOutboundExplicitlyClosed,
  notifyAgentNetRelayStalledIfApplicable,
  preserveKnownAgentNetPeersFromSocket,
  recoverPeerLink,
  reopenCachedAgentNetLink,
  reopenPeerLinkIfEligible,
  resetAgentNetSocketState,
} from './controller/lifecycle';
import {
  buildLinkOpenPayload,
  ensureControllerLink,
} from './controller/linkConnector';
import {
  guardPlaintextMediaSocket,
  isCarrierEndToEndEncrypted,
} from './controller/mediaGuard';
import { fetchControllerRemoteMedia } from './controller/mediaTransfer';
import {
  discardControllerUploadedAttachment,
  uploadControllerAttachment,
} from './controller/mediaUpload';
import {
  closeControllerDevice,
  invokeController,
  requireClient,
  subscribeController,
  unsubscribeController,
} from './controller/peerRpc';
import {
  checkSuspendWakeBeforeTraffic,
  consumePendingSuspendEvidence,
  disposeLifecycleListeners,
  handleForegroundResume,
  installLifecycleListeners,
} from './controller/suspendWatch';
import {
  hasNewerOnlinePresence,
  overlayPresenceOnDirectory,
  reconcileDevicesWithLivePresence,
  type DirectoryPresenceMergeInput,
} from './controller/presence';
import {
  rejoinControllerDevice,
  startControllerInternal,
  stopControllerInternal,
} from './controller/startup';
import type {
  ControllerContext,
  ControllerInvokeOptions,
  DirectorySnapshot,
  FilePeerCapsEntry,
  FilePeerCapsFlight,
  LinkOpenConnectionWatcher,
  LinkOpenPayload,
  MediaFetchRpcFlight,
  OfficialFetchOptions,
  OpenLinkAttemptMeta,
  OutboundCarrierKind,
  PresenceCacheEntry,
  RemoteMediaFetchOptions,
  RemoteMediaResult,
  StartControllerOptions,
  StopControllerOptions,
} from './controller/types';
import { getCoreWasmUrl, preloadCoreWasmModule } from './controller/wasmLoader';

export type { BrowserControllerEvent, DeviceListSnapshotMeta, DirectoryPresenceMergeInput };
export {
  AUTH_TOKEN_WAIT_TIMEOUT_MS,
  DIRECTORY_FETCH_TIMEOUT_MS,
  LINK_OPEN_BUDGET_MS,
  OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS,
  attachDeviceListSnapshotMeta,
  getCoreWasmUrl,
  getDeviceListSnapshotMeta,
  overlayPresenceOnDirectory,
  preloadCoreWasmModule,
};

export class BrowserNaraController {
  private client: PeerLinks | null = null;
  private routedClient: RoutedDeviceLinkClient | null = null;
  private sessionLinks: AgentNetSessionLinks | null = null;
  private agentNetSocket: AgentNetSocket | null = null;
  private agentNetApi: PortableAgentNetClient | null = null;
  private agentNetIdentity: BrowserAgentNetIdentity | null = null;
  private agentNetMemberInFlight: Promise<{
    api: PortableAgentNetClient;
    identity: BrowserAgentNetIdentity;
  }> | null = null;
  private agentNetRefused = false;
  private mediaRetryDelayMs = DEFAULT_MEDIA_RETRY_DELAY_MS;
  private status: DeviceLinkStatus = 'stopped';
  private issue: DeviceLinkConnectionIssue | null = null;
  private legacyDeviceRemovedIssue: DeviceLinkConnectionIssue | null = null;
  private missingSelfDeviceRemovedIssue: DeviceLinkConnectionIssue | null = null;
  private agentNetRevokedIssue: DeviceLinkConnectionIssue | null = null;
  private compatLegacyReachedOnline = false;
  private lastDeviceLinkSelfCheckSeq = 0;
  private lastDeviceLinkPartialSelfSeenSeq = 0;
  private rejoinInFlight: Promise<{ agentNet: 'rejoined' | 'unavailable' }> | null = null;
  private primaryEncrypted = false;
  private readonly presenceById = new Map<string, PresenceCacheEntry>();
  private presenceEpoch = 0;
  private statusOnlineEpoch = 0;
  private deviceRenameEpoch = 0;
  private readonly recentDeviceRenames = new Map<string, { name: string; epoch: number }>();
  private deviceDeleteEpoch = 0;
  private readonly recentDeviceDeletes = new Map<string, number>();
  private readonly latestSeenAtByDevice = new Map<string, number>();
  private readonly filePeerCaps = new Map<string, FilePeerCapsEntry>();
  private readonly filePeerCapsInFlight = new Map<string, FilePeerCapsFlight>();
  private readonly filePeerQueues = new KeyedSerialQueue<string>();
  private readonly mediaFetchRpcInFlight = new Map<string, MediaFetchRpcFlight>();
  private readonly carrierPreSendByPayload = new WeakMap<
    object,
    (carrier: OutboundCarrierKind) => void
  >();
  private readonly carrierWrappedClients = new WeakSet<object>();
  private readonly plaintextMediaFrameHistory = new WeakMap<
    DeviceLinkClient,
    { written: Set<string>; rejected: Set<string> }
  >();
  private readonly knownAgentNetPeers = new Map<string, DeviceCertificate>();
  private readonly knownAgentNetPeerIds = new Set<string>();
  private readonly removedAgentNetPeers = new Set<string>();
  private readonly previousAgentNetOnlinePeers = new Set<string>();
  private readonly authenticatedPeerAgentNetMode = new Map<string, boolean>();
  private handingOffCompatLegacyToFallback = false;
  private stoppedLegacyForFallback: ReturnType<RoutedDeviceLinkClient['legacyConnection']> = null;
  private directoryDiscoveryInFlight: { work: Promise<boolean>; waiters: number } | null = null;
  private lastDirectorySuccessAt = 0;
  private directorySnapshotSeq = 0;
  private lastDirectoryCompletedSeq = 0;
  private lastDirectorySnapshot: DirectorySnapshot | null = null;
  private partialV2RenameEpoch = 0;
  private readonly partialV2Renames = new Map<string, { name: string; epoch: number }>();
  private readonly linkedDevices = new Map<
    string,
    { accepted: LinkAcceptPayload; topics: Set<Topic> }
  >();
  private readonly openingLinks = new Map<string, Promise<LinkAcceptPayload>>();
  private readonly openLinkAttempts = new Map<string, OpenLinkAttemptMeta>();
  private readonly openLinkAttemptByPayload = new WeakMap<object, OpenLinkAttemptMeta>();
  private readonly linkOpenConnectionReplaced = new Map<string, Set<LinkOpenConnectionWatcher>>();
  private readonly agentNetPeerReadyWaiters = new Map<string, Set<() => void>>();
  private readonly compatLegacyOnlineWaiters = new Set<() => void>();
  private readonly agentNetPeerDisconnectedWaiters = new Map<string, Set<() => void>>();
  private readonly agentNetDirectoryWaiters = new Set<(directory?: readonly DeviceView[]) => void>();
  private agentNetRosterOnline: Map<string, boolean> | null = null;
  private agentNetTopologySeq = 0;
  private lastAgentNetDirectorySeq = 0;
  private readonly peerSessionAttachedSeq = new Map<string, number>();
  private readonly peerDirectoryOfflineSeq = new Map<string, number>();
  private readonly peerLinkInvalidatedWaiters = new Map<string, Set<(reason?: string) => void>>();
  private readonly peerRemoteDisabledWaiters = new Map<string, Set<() => void>>();
  private readonly pendingSubscribes = new Map<string, Map<Topic, Promise<void>>>();
  private readonly rehydrateTopics = new Map<string, Set<Topic>>();
  private readonly peerLinkEpochs = new Map<string, number>();
  private readonly explicitlyClosedPeers = new Set<string>();
  private readonly remoteControlDisabledPeers = new Set<string>();
  private readonly remoteDisabledClosedPeers = new Set<string>();
  private readonly deferredSessionReopenTargets = new Map<
    string,
    { session: unknown; forceRetrySameSession: boolean }
  >();
  private readonly deferredDirectoryReopenPeers = new Set<string>();
  private readonly listeners = new Set<(event: BrowserControllerEvent) => void>();
  private startedScope: string | null = null;
  private startInFlight: Promise<void> | null = null;
  private startGeneration = 0;
  private recentLogs: LogEntry[] = [];
  private readonly connectedAt = new Map<string, number>();
  private readonly peerConnectionId = new Map<string, number>();
  private readonly disconnectedAgentNetPeers = new Set<string>();
  private readonly suppressAgentNetLinkClosePeers = new Set<string>();
  private readonly abandonedSessionOpenRevision = new Map<string, number>();
  private nextPeerConnectionId = 0;
  private lifecycleListenersDispose: (() => void) | null = null;
  private suspendWatchTimer: ReturnType<typeof setInterval> | null = null;
  private lastSuspendTickAt: number | null = null;
  private wasHiddenSinceLastTick = false;
  private detectedSuspendWhileHidden = false;
  private pendingHiddenRelayProbe = false;
  private wasFrozen = false;
  private suspendWakeEpoch = 0;
  private wasOffline = false;
  private lastForegroundRestartAt = 0;
  private lastForegroundResumeAt = 0;
  private lastHiddenProbeAt = 0;
  private readonly ctx: ControllerContext;

  constructor(private readonly auth: BrowserAuth) {
    this.ctx = this.createContext();
  }

  private createContext(): ControllerContext {
    const self = this;
    return {
      get auth() { return self.auth; },
      get client() { return self.client; },
      set client(v) { self.client = v; },
      get routedClient() { return self.routedClient; },
      set routedClient(v) { self.routedClient = v; },
      get sessionLinks() { return self.sessionLinks; },
      set sessionLinks(v) { self.sessionLinks = v; },
      get agentNetSocket() { return self.agentNetSocket; },
      set agentNetSocket(v) { self.agentNetSocket = v; },
      get agentNetApi() { return self.agentNetApi; },
      set agentNetApi(v) { self.agentNetApi = v; },
      get agentNetIdentity() { return self.agentNetIdentity; },
      set agentNetIdentity(v) { self.agentNetIdentity = v; },
      get agentNetMemberInFlight() { return self.agentNetMemberInFlight; },
      set agentNetMemberInFlight(v) { self.agentNetMemberInFlight = v; },
      get agentNetRefused() { return self.agentNetRefused; },
      set agentNetRefused(v) { self.agentNetRefused = v; },
      get mediaRetryDelayMs() { return self.mediaRetryDelayMs; },
      set mediaRetryDelayMs(v) { self.mediaRetryDelayMs = v; },
      get status() { return self.status; },
      set status(v) { self.status = v; },
      get issue() { return self.issue; },
      set issue(v) { self.issue = v; },
      get legacyDeviceRemovedIssue() { return self.legacyDeviceRemovedIssue; },
      set legacyDeviceRemovedIssue(v) { self.legacyDeviceRemovedIssue = v; },
      get missingSelfDeviceRemovedIssue() { return self.missingSelfDeviceRemovedIssue; },
      set missingSelfDeviceRemovedIssue(v) { self.missingSelfDeviceRemovedIssue = v; },
      get agentNetRevokedIssue() { return self.agentNetRevokedIssue; },
      set agentNetRevokedIssue(v) { self.agentNetRevokedIssue = v; },
      get compatLegacyReachedOnline() { return self.compatLegacyReachedOnline; },
      set compatLegacyReachedOnline(v) { self.compatLegacyReachedOnline = v; },
      get lastDeviceLinkSelfCheckSeq() { return self.lastDeviceLinkSelfCheckSeq; },
      set lastDeviceLinkSelfCheckSeq(v) { self.lastDeviceLinkSelfCheckSeq = v; },
      get lastDeviceLinkPartialSelfSeenSeq() { return self.lastDeviceLinkPartialSelfSeenSeq; },
      set lastDeviceLinkPartialSelfSeenSeq(v) { self.lastDeviceLinkPartialSelfSeenSeq = v; },
      get rejoinInFlight() { return self.rejoinInFlight; },
      set rejoinInFlight(v) { self.rejoinInFlight = v; },
      get primaryEncrypted() { return self.primaryEncrypted; },
      set primaryEncrypted(v) { self.primaryEncrypted = v; },
      presenceById: self.presenceById,
      get presenceEpoch() { return self.presenceEpoch; },
      set presenceEpoch(v) { self.presenceEpoch = v; },
      get statusOnlineEpoch() { return self.statusOnlineEpoch; },
      set statusOnlineEpoch(v) { self.statusOnlineEpoch = v; },
      get deviceRenameEpoch() { return self.deviceRenameEpoch; },
      set deviceRenameEpoch(v) { self.deviceRenameEpoch = v; },
      recentDeviceRenames: self.recentDeviceRenames,
      get deviceDeleteEpoch() { return self.deviceDeleteEpoch; },
      set deviceDeleteEpoch(v) { self.deviceDeleteEpoch = v; },
      recentDeviceDeletes: self.recentDeviceDeletes,
      latestSeenAtByDevice: self.latestSeenAtByDevice,
      filePeerCaps: self.filePeerCaps,
      filePeerCapsInFlight: self.filePeerCapsInFlight,
      filePeerQueues: self.filePeerQueues,
      mediaFetchRpcInFlight: self.mediaFetchRpcInFlight,
      carrierPreSendByPayload: self.carrierPreSendByPayload,
      carrierWrappedClients: self.carrierWrappedClients,
      plaintextMediaFrameHistory: self.plaintextMediaFrameHistory,
      knownAgentNetPeers: self.knownAgentNetPeers,
      knownAgentNetPeerIds: self.knownAgentNetPeerIds,
      removedAgentNetPeers: self.removedAgentNetPeers,
      previousAgentNetOnlinePeers: self.previousAgentNetOnlinePeers,
      authenticatedPeerAgentNetMode: self.authenticatedPeerAgentNetMode,
      get handingOffCompatLegacyToFallback() { return self.handingOffCompatLegacyToFallback; },
      set handingOffCompatLegacyToFallback(v) { self.handingOffCompatLegacyToFallback = v; },
      get stoppedLegacyForFallback() { return self.stoppedLegacyForFallback; },
      set stoppedLegacyForFallback(v) { self.stoppedLegacyForFallback = v; },
      get directoryDiscoveryInFlight() { return self.directoryDiscoveryInFlight; },
      set directoryDiscoveryInFlight(v) { self.directoryDiscoveryInFlight = v; },
      get lastDirectorySuccessAt() { return self.lastDirectorySuccessAt; },
      set lastDirectorySuccessAt(v) { self.lastDirectorySuccessAt = v; },
      get directorySnapshotSeq() { return self.directorySnapshotSeq; },
      set directorySnapshotSeq(v) { self.directorySnapshotSeq = v; },
      get lastDirectoryCompletedSeq() { return self.lastDirectoryCompletedSeq; },
      set lastDirectoryCompletedSeq(v) { self.lastDirectoryCompletedSeq = v; },
      get lastDirectorySnapshot() { return self.lastDirectorySnapshot; },
      set lastDirectorySnapshot(v) { self.lastDirectorySnapshot = v; },
      get partialV2RenameEpoch() { return self.partialV2RenameEpoch; },
      set partialV2RenameEpoch(v) { self.partialV2RenameEpoch = v; },
      partialV2Renames: self.partialV2Renames,
      linkedDevices: self.linkedDevices,
      openingLinks: self.openingLinks,
      openLinkAttempts: self.openLinkAttempts,
      openLinkAttemptByPayload: self.openLinkAttemptByPayload,
      linkOpenConnectionReplaced: self.linkOpenConnectionReplaced,
      agentNetPeerReadyWaiters: self.agentNetPeerReadyWaiters,
      compatLegacyOnlineWaiters: self.compatLegacyOnlineWaiters,
      agentNetPeerDisconnectedWaiters: self.agentNetPeerDisconnectedWaiters,
      agentNetDirectoryWaiters: self.agentNetDirectoryWaiters,
      get agentNetRosterOnline() { return self.agentNetRosterOnline; },
      set agentNetRosterOnline(v) { self.agentNetRosterOnline = v; },
      get agentNetTopologySeq() { return self.agentNetTopologySeq; },
      set agentNetTopologySeq(v) { self.agentNetTopologySeq = v; },
      get lastAgentNetDirectorySeq() { return self.lastAgentNetDirectorySeq; },
      set lastAgentNetDirectorySeq(v) { self.lastAgentNetDirectorySeq = v; },
      peerSessionAttachedSeq: self.peerSessionAttachedSeq,
      peerDirectoryOfflineSeq: self.peerDirectoryOfflineSeq,
      peerLinkInvalidatedWaiters: self.peerLinkInvalidatedWaiters,
      peerRemoteDisabledWaiters: self.peerRemoteDisabledWaiters,
      pendingSubscribes: self.pendingSubscribes,
      rehydrateTopics: self.rehydrateTopics,
      peerLinkEpochs: self.peerLinkEpochs,
      explicitlyClosedPeers: self.explicitlyClosedPeers,
      remoteControlDisabledPeers: self.remoteControlDisabledPeers,
      remoteDisabledClosedPeers: self.remoteDisabledClosedPeers,
      deferredSessionReopenTargets: self.deferredSessionReopenTargets,
      deferredDirectoryReopenPeers: self.deferredDirectoryReopenPeers,
      get startedScope() { return self.startedScope; },
      set startedScope(v) { self.startedScope = v; },
      get startInFlight() { return self.startInFlight; },
      set startInFlight(v) { self.startInFlight = v; },
      get startGeneration() { return self.startGeneration; },
      set startGeneration(v) { self.startGeneration = v; },
      get recentLogs() { return self.recentLogs; },
      set recentLogs(v) { self.recentLogs = v; },
      connectedAt: self.connectedAt,
      peerConnectionId: self.peerConnectionId,
      disconnectedAgentNetPeers: self.disconnectedAgentNetPeers,
      suppressAgentNetLinkClosePeers: self.suppressAgentNetLinkClosePeers,
      abandonedSessionOpenRevision: self.abandonedSessionOpenRevision,
      get nextPeerConnectionId() { return self.nextPeerConnectionId; },
      set nextPeerConnectionId(v) { self.nextPeerConnectionId = v; },
      get lifecycleListenersDispose() { return self.lifecycleListenersDispose; },
      set lifecycleListenersDispose(v) { self.lifecycleListenersDispose = v; },
      get suspendWatchTimer() { return self.suspendWatchTimer; },
      set suspendWatchTimer(v) { self.suspendWatchTimer = v; },
      get lastSuspendTickAt() { return self.lastSuspendTickAt; },
      set lastSuspendTickAt(v) { self.lastSuspendTickAt = v; },
      get wasHiddenSinceLastTick() { return self.wasHiddenSinceLastTick; },
      set wasHiddenSinceLastTick(v) { self.wasHiddenSinceLastTick = v; },
      get detectedSuspendWhileHidden() { return self.detectedSuspendWhileHidden; },
      set detectedSuspendWhileHidden(v) { self.detectedSuspendWhileHidden = v; },
      get pendingHiddenRelayProbe() { return self.pendingHiddenRelayProbe; },
      set pendingHiddenRelayProbe(v) { self.pendingHiddenRelayProbe = v; },
      get wasFrozen() { return self.wasFrozen; },
      set wasFrozen(v) { self.wasFrozen = v; },
      get suspendWakeEpoch() { return self.suspendWakeEpoch; },
      set suspendWakeEpoch(v) { self.suspendWakeEpoch = v; },
      get wasOffline() { return self.wasOffline; },
      set wasOffline(v) { self.wasOffline = v; },
      get lastForegroundRestartAt() { return self.lastForegroundRestartAt; },
      set lastForegroundRestartAt(v) { self.lastForegroundRestartAt = v; },
      get lastForegroundResumeAt() { return self.lastForegroundResumeAt; },
      set lastForegroundResumeAt(v) { self.lastForegroundResumeAt = v; },
      get lastHiddenProbeAt() { return self.lastHiddenProbeAt; },
      set lastHiddenProbeAt(v) { self.lastHiddenProbeAt = v; },
      emit: (event) => self.emit(event),
      log: (level, message) => self.log(level, message),
      effectiveIssue: () => self.effectiveIssue(),
      getStatusSnapshot: () => self.getStatusSnapshot(),
      checkSuspendWake: () => self.checkSuspendWake(),
      checkSuspendWakeBeforeTraffic: (skipReopenDeviceId) =>
        checkSuspendWakeBeforeTraffic(self.ctx, skipReopenDeviceId),
      proxyBase: (service) => proxyBase(self.ctx, service),
      awaitBoundedToken: (work, signal) => awaitBoundedToken(work, signal),
      officialFetch: <T>(
        service: 'device-link' | 'agent-net',
        apiPath: string,
        ...rest: [opts?: OfficialFetchOptions]
      ) => self.officialFetch<T>(service, apiPath, ...rest),
      identityStorageKey: (region, userId) => self.identityStorageKey(region, userId),
      hasValidCachedAgentNetCertificate: (...rest) =>
        self.hasValidCachedAgentNetCertificate(...rest),
      loadStoredAgentNetIdentity: (region, userId) =>
        loadStoredAgentNetIdentity(self.ctx, region, userId),
      ensureAgentNetMember: (region, userId, assertCurrent, ...rest) =>
        self.ensureAgentNetMember(region, userId, assertCurrent, ...rest),
      ensureAgentNetMemberSingleFlight: (region, userId, generation) =>
        self.ensureAgentNetMemberSingleFlight(region, userId, generation),
      isKnownAgentNetPeer: (deviceId) => self.isKnownAgentNetPeer(deviceId),
      isPeerAgentNetFallbackAuthenticated: (deviceId) =>
        self.isPeerAgentNetFallbackAuthenticated(deviceId),
      resolvePeerAgentNetCertificate: (deviceId, assertCurrent, ...rest) =>
        resolvePeerAgentNetCertificate(self.ctx, deviceId, assertCurrent, ...rest),
      start: (...rest) => self.start(...rest),
      stop: (...rest) => self.stop(...rest),
      stopInternal: (emitStatus, ...rest) => stopControllerInternal(self.ctx, emitStatus, ...rest),
      installLifecycleListeners: () => installLifecycleListeners(self.ctx),
      disposeLifecycleListeners: () => disposeLifecycleListeners(self.ctx),
      preserveKnownAgentNetPeersFromSocket: (socket) =>
        preserveKnownAgentNetPeersFromSocket(self.ctx, socket),
      resetAgentNetSocketState: (opts) => resetAgentNetSocketState(self.ctx, opts),
      invalidatePeerLink: (deviceId, opts) => self.invalidatePeerLink(deviceId, opts),
      invalidateAllPeerLinks: (opts) => self.invalidateAllPeerLinks(opts),
      isPeerOutboundExplicitlyClosed: (deviceId) =>
        isPeerOutboundExplicitlyClosed(self.ctx, deviceId),
      isAgentNetRosterConfirmedOffline: (deviceId) =>
        isAgentNetRosterConfirmedOffline(self.ctx, deviceId),
      reopenPeerLinkIfEligible: (deviceId, reason) =>
        reopenPeerLinkIfEligible(self.ctx, deviceId, reason),
      hasRecoveryIntent: (deviceId) => hasRecoveryIntent(self.ctx, deviceId),
      recoverPeerLink: (deviceId, reason, opts) => recoverPeerLink(self.ctx, deviceId, reason, opts),
      notifyAgentNetRelayStalledIfApplicable: (deviceId) =>
        notifyAgentNetRelayStalledIfApplicable(self.ctx, deviceId),
      consumePendingSuspendEvidence: (now) => consumePendingSuspendEvidence(self.ctx, now),
      handleInboundPush: (deviceId, payload: PushPayload | undefined) =>
        handleInboundPush(self.ctx, deviceId, payload),
      applyAgentNetDirectoryRevoked: (startGen, selfListedInDeviceLink) =>
        applyAgentNetDirectoryRevoked(self.ctx, startGen, selfListedInDeviceLink),
      closeLinkWithoutAgentNetDial: (client, deviceId, reason) =>
        closeLinkWithoutAgentNetDial(self.ctx, client, deviceId, reason),
      reopenCachedAgentNetLink: (deviceId, reason) =>
        reopenCachedAgentNetLink(self.ctx, deviceId, reason),
      hasLiveNonSharedRelayPath: (deviceId) => hasLiveNonSharedRelayPath(self.ctx, deviceId),
      buildLinkOpenPayload: (deviceId): LinkOpenPayload => buildLinkOpenPayload(self.ctx, deviceId),
      peerSupportsCapability: (deviceId, capability) =>
        self.peerSupportsCapability(deviceId, capability),
      requireClient: () => requireClient(self.ctx),
      ensureLink: (deviceId, ...rest) => self.ensureLink(deviceId, ...rest),
      invoke: <T = unknown>(
        deviceId: string,
        channel: string,
        ...rest: [args?: unknown[], opts?: ControllerInvokeOptions]
      ) => self.invoke<T>(deviceId, channel, ...rest),
      subscribe: (deviceId, topics, ...rest) => self.subscribe(deviceId, topics, ...rest),
      closeDevice: (deviceId) => self.closeDevice(deviceId),
    };
  }

  onEvent(listener: (event: BrowserControllerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BrowserControllerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
  }

  recordLog(level: 'info' | 'warn' | 'error', message: string): void {
    this.log(level, message);
  }

  clearLogs(): void {
    this.recentLogs = [];
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    const entry: LogEntry = { at: Date.now(), level, message };
    this.recentLogs.push(entry);
    if (this.recentLogs.length > 120) this.recentLogs.shift();
    this.emit({ type: 'log', data: entry });
  }

  hasNewerOnlinePresence(deviceId: string, sinceEpoch: number): boolean {
    return hasNewerOnlinePresence(this.ctx, deviceId, sinceEpoch);
  }

  reconcileDevicesWithLivePresence(
    devices: readonly RunnerDevice[],
    sinceEpoch: number,
  ): RunnerDevice[] {
    return reconcileDevicesWithLivePresence(this.ctx, devices, sinceEpoch);
  }

  private effectiveIssue(): DeviceLinkConnectionIssue | null {
    return (
      this.issue ??
      this.legacyDeviceRemovedIssue ??
      this.agentNetRevokedIssue ??
      this.missingSelfDeviceRemovedIssue
    );
  }

  getStatusSnapshot(): ControllerStatus {
    const activeIssue = this.effectiveIssue();
    return {
      status: this.status,
      primaryEncrypted: this.status === 'online' && this.primaryEncrypted,
      agentNetActive: Boolean(this.agentNetSocket && !this.agentNetRefused),
      issue: activeIssue ? { kind: activeIssue.kind, detail: activeIssue.detail } : null,
      linkedDeviceIds: [...this.linkedDevices.keys()],
      recentLogs: this.recentLogs.slice(-40),
    };
  }

  isPeerUsingCompatibilityRelay(deviceId: string): boolean {
    const legacy = this.routedClient?.legacyConnection?.() ?? null;
    if (!legacy) return false;
    if (this.routedClient?.connectionFor(deviceId) === legacy) return true;
    const socket = this.agentNetSocket && !this.agentNetRefused ? this.agentNetSocket : null;
    return Boolean(socket?.knowsPeer(deviceId) && !socket.supports(deviceId));
  }

  getSuspendWakeEpoch(): number {
    return this.suspendWakeEpoch;
  }

  checkSuspendWake(): number {
    checkSuspendWakeBeforeTraffic(this.ctx);
    return this.suspendWakeEpoch;
  }

  getLatestDirectorySnapshot(): {
    seq?: number;
    runners: RunnerDevice[];
    directoryConfirmed: boolean;
    directoryComplete: boolean;
    presenceEpoch: number;
    suspendWakeEpoch?: number;
  } | null {
    if (!this.lastDirectorySnapshot) return null;
    return {
      seq: this.lastDirectorySnapshot.seq,
      runners: this.lastDirectorySnapshot.runners.map((r) => ({ ...r })),
      directoryConfirmed: this.lastDirectorySnapshot.directoryConfirmed,
      directoryComplete: this.lastDirectorySnapshot.directoryComplete,
      presenceEpoch: this.lastDirectorySnapshot.presenceEpoch,
      suspendWakeEpoch: this.lastDirectorySnapshot.suspendWakeEpoch,
    };
  }

  private officialFetch<T>(
    service: 'device-link' | 'agent-net',
    apiPath: string,
    opts?: OfficialFetchOptions,
  ): Promise<T> {
    return officialFetch<T>(this.ctx, service, apiPath, opts);
  }

  private identityStorageKey(region: string, userId: string): string {
    return identityStorageKey(this.ctx, region, userId);
  }

  hasValidCachedAgentNetCertificate(
    region: string = this.auth.getRegion(),
    userId: string | null = this.auth.getUserId(),
  ): boolean {
    return hasValidCachedAgentNetCertificate(this.ctx, region, userId);
  }

  private ensureAgentNetMember(
    region: string,
    userId: string,
    assertCurrent: () => void,
    opts?: { rejoin?: boolean; signal?: AbortSignal },
  ): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> {
    return ensureAgentNetMember(this.ctx, region, userId, assertCurrent, opts);
  }

  private ensureAgentNetMemberSingleFlight(
    region: string,
    userId: string,
    generation: number,
  ): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> {
    return ensureAgentNetMemberSingleFlight(this.ctx, region, userId, generation);
  }

  private isKnownAgentNetPeer(deviceId: string): boolean {
    return isKnownAgentNetPeer(this.ctx, deviceId);
  }

  private isPeerAgentNetFallbackAuthenticated(deviceId: string): boolean {
    return isPeerAgentNetFallbackAuthenticated(this.ctx, deviceId);
  }

  private guardPlaintextMediaSocket<
    T extends {
      send: (data: string) => void;
      sendGuarded?: (data: string, wireGuard: WsWireGuard) => void;
    },
  >(
    ws: T,
    resolveConn: () => DeviceLinkClient | null,
    isCurrent: () => boolean,
  ): T {
    return guardPlaintextMediaSocket(this.ctx, ws, resolveConn, isCurrent);
  }

  private invalidatePeerLink(
    deviceId: string,
    opts: { preserveTopics: boolean; closeReason?: string },
  ): boolean {
    return invalidatePeerLink(this.ctx, deviceId, opts);
  }

  private invalidateAllPeerLinks(opts: { preserveTopics: boolean; reason?: string }): string[] {
    return invalidateAllPeerLinks(this.ctx, opts);
  }

  async start(opts?: StartControllerOptions): Promise<void> {
    const userId = this.auth.getUserId();
    if (!userId) return;
    const scope = `${this.auth.getRegion()}:${userId}`;
    if (this.client && this.startedScope === scope) return;
    if (this.startInFlight && this.startedScope === scope) return this.startInFlight;
    const generation = ++this.startGeneration;
    const work = startControllerInternal(
      this.ctx,
      this.auth.getRegion(),
      userId,
      scope,
      generation,
      opts?.preserveAgentNetRefused === true,
      opts?.preserveMediaCache === true,
      opts?.preserveAgentNetRevokedIssue ?? null,
    );
    this.startInFlight = work;
    try {
      await work;
    } finally {
      if (this.startInFlight === work) this.startInFlight = null;
    }
  }

  rejoinDevice(
    expectedScope?: { region: string; userId: string },
    opts?: { signal?: AbortSignal },
  ): Promise<{ agentNet: 'rejoined' | 'unavailable' }> {
    return rejoinControllerDevice(this.ctx, expectedScope, opts);
  }

  notifyForegroundResume(): void {
    handleForegroundResume(this.ctx, { source: 'visibility', persisted: false });
  }

  stop(opts?: StopControllerOptions): Promise<void> {
    this.startGeneration += 1;
    return stopControllerInternal(this.ctx, true, opts);
  }

  listDevices(): Promise<RunnerDevice[]> {
    return listControllerDevices(this.ctx);
  }

  renameDevice(
    deviceId: string,
    name: string,
    assertExternalCurrent?: () => void,
  ): Promise<{ deviceId: string; name: string }> {
    return renameControllerDevice(this.ctx, deviceId, name, assertExternalCurrent);
  }

  deleteDevice(
    deviceId: string,
    assertExternalCurrent?: () => void,
  ): Promise<{ deviceId: string; deleted: boolean }> {
    return deleteControllerDevice(this.ctx, deviceId, assertExternalCurrent);
  }

  ensureLink(deviceId: string, opts?: { autoRecovery?: boolean }): Promise<LinkAcceptPayload> {
    return ensureControllerLink(this.ctx, deviceId, opts);
  }

  peerSupportsCapability(deviceId: string, capability: string): boolean | undefined {
    const link = this.linkedDevices.get(deviceId);
    if (!link) return undefined;
    return (
      Array.isArray(link.accepted.capabilities) &&
      link.accepted.capabilities.includes(capability)
    );
  }

  isCarrierEndToEndEncrypted(deviceId: string, carrier: OutboundCarrierKind): boolean {
    return isCarrierEndToEndEncrypted(this.ctx, deviceId, carrier);
  }

  loadRemoteDesktopIce(peerDeviceId: string): Promise<DesktopVideoIceConfig> {
    return resolveDesktopVideoIceConfig(() =>
      this.officialFetch<unknown>('device-link', remoteDesktopVideoIcePath(peerDeviceId), {
        timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
      }),
    );
  }

  invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args: unknown[] = [],
    opts?: ControllerInvokeOptions,
  ): Promise<T> {
    return invokeController<T>(this.ctx, deviceId, channel, args, opts);
  }

  subscribe(deviceId: string, topics: Topic[], opts?: { force?: boolean }): Promise<void> {
    return subscribeController(this.ctx, deviceId, topics, opts);
  }

  unsubscribe(deviceId: string, topics: Topic[]): Promise<void> {
    return unsubscribeController(this.ctx, deviceId, topics);
  }

  closeDevice(deviceId: string): Promise<void> {
    return closeControllerDevice(this.ctx, deviceId);
  }

  uploadAttachment(
    deviceId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<NaraSerializedAttachment> {
    return uploadControllerAttachment(this.ctx, deviceId, file, opts);
  }

  discardUploadedAttachment(attachment: { path: string }): Promise<void> {
    return discardControllerUploadedAttachment(this.ctx, attachment);
  }

  fetchRemoteMedia(
    deviceId: string,
    url: string,
    opts?: RemoteMediaFetchOptions,
  ): Promise<RemoteMediaResult> {
    return fetchControllerRemoteMedia(this.ctx, deviceId, url, opts);
  }
}
