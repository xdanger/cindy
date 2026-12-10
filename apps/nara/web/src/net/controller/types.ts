import type {
  DeviceLinkClient,
  DeviceLinkConnectionIssue,
  DeviceLinkStatus,
  LinkAcceptPayload,
  PresenceSnapshot,
  PushPayload,
  RoutedDeviceLinkClient,
  Topic,
} from '@cindy/device-link';
import type {
  AgentNetSessionLinks,
  AgentNetSocket,
  PeerLinks,
  PortableAgentNetClient,
} from '@cindy/agent-net/portable';
import type { DeviceCertificate, DeviceView } from '@cindy/agent-net-protocol';
import type { KeyedSerialQueue } from '../../asyncPrimitives';
import type { BrowserAuth } from '../browserAuth';
import type { BrowserAgentNetIdentity } from '../browserCrypto';
import type { BrowserControllerEvent } from '../runtimeContract';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../../types';

export type OutboundCarrierKind = 'session' | 'primary' | 'legacy' | 'other';

export interface StoredAgentNetIdentity {
  version: 2;
  seed: string;
  rootPublicKey?: string;
  certificate?: DeviceCertificate;
}

export interface PresenceCacheEntry {
  snap: PresenceSnapshot;
  epoch: number;
}

export interface DirectorySnapshot {
  seq: number;
  runners: RunnerDevice[];
  directoryConfirmed: boolean;
  directoryComplete: boolean;
  presenceEpoch: number;
  suspendWakeEpoch: number;
}

export interface FallbackCarrierHandle {
  closeLink: RoutedDeviceLinkClient['closeLink'];
  isBusyForPeer: (peer: string) => boolean;
}

export interface OpenLinkAttemptMeta {
  remainingBudgetMs: () => number;
  isCurrentAttempt: () => boolean;
  isInSessionRecovery?: () => boolean;
  onSessionTried?: (session: unknown) => void;
  onFallbackCarrierUsed?: (carrier: FallbackCarrierHandle) => void;
}

export interface LinkOpenConnectionWatcher {
  onWritten: (connectionId: number) => void;
  onQueued: () => void;
  onChannelAdopted: (connectionId: number) => void;
  onReplaced: (replacedConnectionId: number) => void;
  onTransientClose: () => void;
}

export interface FilePeerCapsEntry {
  epoch: number;
  supported: boolean;
  streamTransport: boolean;
}

export interface FilePeerCapsResult {
  supported: boolean;
  streamTransport: boolean;
  transientError: unknown;
}

export interface FilePeerCapsFlight {
  epoch: number;
  promise: Promise<FilePeerCapsResult>;
}

export type MediaFetchReply = {
  ossKey?: string;
  mimeType?: string;
  size?: number;
  inlineBase64?: string;
  transferRequired?: boolean;
};

export interface MediaFetchRpcFlight {
  gen: number;
  waiters: number;
  written: boolean;
  settledReply: MediaFetchReply | null;
  handedOff: boolean;
  cleanedUp: boolean;
  promise: Promise<MediaFetchReply>;
}

export interface RemoteMediaResult {
  url: string;
  mimeType: string;
  size: number;
  revoke?: () => void;
  expiresAt?: number;
}

export interface OfficialFetchOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
}

export interface StartControllerOptions {
  preserveAgentNetRefused?: boolean;
  preserveMediaCache?: boolean;
  preserveAgentNetRevokedIssue?: DeviceLinkConnectionIssue | null;
}

export interface StopControllerOptions {
  preserveMediaCache?: boolean;
  preserveAgentNetRevokedIssue?: DeviceLinkConnectionIssue | null;
}

export interface ControllerInvokeOptions {
  timeoutMs?: number;
  maxTimeoutMs?: number;
  beforeDispatch?: () => void;
  preSend?: () => void;
  checkCarrier?: (carrier: OutboundCarrierKind) => void;
  onRequestWritten?: () => void;
  noResultCache?: boolean;
}

export interface RemoteMediaFetchOptions {
  thumbnail?: boolean;
  sha256?: string;
  cacheVersion?: string;
  maxBytes?: number;
  requireBoundedPreflight?: boolean;
  signal?: AbortSignal;
}

export interface LinkOpenPayload {
  controllerName: string;
  protocolVersion: number;
  appVersion: string;
  capabilities: readonly string[];
}

export interface ControllerContext {
  readonly auth: BrowserAuth;
  client: PeerLinks | null;
  routedClient: RoutedDeviceLinkClient | null;
  sessionLinks: AgentNetSessionLinks | null;
  agentNetSocket: AgentNetSocket | null;
  agentNetApi: PortableAgentNetClient | null;
  agentNetIdentity: BrowserAgentNetIdentity | null;
  agentNetMemberInFlight: Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> | null;
  agentNetRefused: boolean;
  mediaRetryDelayMs: number;
  status: DeviceLinkStatus;
  issue: DeviceLinkConnectionIssue | null;
  legacyDeviceRemovedIssue: DeviceLinkConnectionIssue | null;
  missingSelfDeviceRemovedIssue: DeviceLinkConnectionIssue | null;
  agentNetRevokedIssue: DeviceLinkConnectionIssue | null;
  compatLegacyReachedOnline: boolean;
  lastDeviceLinkSelfCheckSeq: number;
  lastDeviceLinkPartialSelfSeenSeq: number;
  rejoinInFlight: Promise<{ agentNet: 'rejoined' | 'unavailable' }> | null;
  primaryEncrypted: boolean;
  readonly presenceById: Map<string, PresenceCacheEntry>;
  presenceEpoch: number;
  statusOnlineEpoch: number;
  deviceRenameEpoch: number;
  readonly recentDeviceRenames: Map<string, { name: string; epoch: number }>;
  deviceDeleteEpoch: number;
  readonly recentDeviceDeletes: Map<string, number>;
  readonly latestSeenAtByDevice: Map<string, number>;
  readonly filePeerCaps: Map<string, FilePeerCapsEntry>;
  readonly filePeerCapsInFlight: Map<string, FilePeerCapsFlight>;
  readonly filePeerQueues: KeyedSerialQueue<string>;
  readonly mediaFetchRpcInFlight: Map<string, MediaFetchRpcFlight>;
  readonly carrierPreSendByPayload: WeakMap<object, (carrier: OutboundCarrierKind) => void>;
  readonly carrierWrappedClients: WeakSet<object>;
  readonly plaintextMediaFrameHistory: WeakMap<
    DeviceLinkClient,
    { written: Set<string>; rejected: Set<string> }
  >;
  readonly knownAgentNetPeers: Map<string, DeviceCertificate>;
  readonly knownAgentNetPeerIds: Set<string>;
  readonly removedAgentNetPeers: Set<string>;
  readonly previousAgentNetOnlinePeers: Set<string>;
  readonly authenticatedPeerAgentNetMode: Map<string, boolean>;
  handingOffCompatLegacyToFallback: boolean;
  stoppedLegacyForFallback: ReturnType<RoutedDeviceLinkClient['legacyConnection']>;
  directoryDiscoveryInFlight: { work: Promise<boolean>; waiters: number } | null;
  lastDirectorySuccessAt: number;
  directorySnapshotSeq: number;
  lastDirectoryCompletedSeq: number;
  lastDirectorySnapshot: DirectorySnapshot | null;
  partialV2RenameEpoch: number;
  readonly partialV2Renames: Map<string, { name: string; epoch: number }>;
  readonly linkedDevices: Map<string, { accepted: LinkAcceptPayload; topics: Set<Topic> }>;
  readonly openingLinks: Map<string, Promise<LinkAcceptPayload>>;
  readonly openLinkAttempts: Map<string, OpenLinkAttemptMeta>;
  readonly openLinkAttemptByPayload: WeakMap<object, OpenLinkAttemptMeta>;
  readonly linkOpenConnectionReplaced: Map<string, Set<LinkOpenConnectionWatcher>>;
  readonly agentNetPeerReadyWaiters: Map<string, Set<() => void>>;
  readonly compatLegacyOnlineWaiters: Set<() => void>;
  readonly agentNetPeerDisconnectedWaiters: Map<string, Set<() => void>>;
  readonly agentNetDirectoryWaiters: Set<(directory?: readonly DeviceView[]) => void>;
  agentNetRosterOnline: Map<string, boolean> | null;
  agentNetTopologySeq: number;
  lastAgentNetDirectorySeq: number;
  readonly peerSessionAttachedSeq: Map<string, number>;
  readonly peerDirectoryOfflineSeq: Map<string, number>;
  readonly peerLinkInvalidatedWaiters: Map<string, Set<(reason?: string) => void>>;
  readonly peerRemoteDisabledWaiters: Map<string, Set<() => void>>;
  readonly pendingSubscribes: Map<string, Map<Topic, Promise<void>>>;
  readonly rehydrateTopics: Map<string, Set<Topic>>;
  readonly peerLinkEpochs: Map<string, number>;
  readonly explicitlyClosedPeers: Set<string>;
  readonly remoteControlDisabledPeers: Set<string>;
  readonly remoteDisabledClosedPeers: Set<string>;
  readonly deferredSessionReopenTargets: Map<
    string,
    { session: unknown; forceRetrySameSession: boolean }
  >;
  readonly deferredDirectoryReopenPeers: Set<string>;
  startedScope: string | null;
  startInFlight: Promise<void> | null;
  startGeneration: number;
  recentLogs: LogEntry[];
  readonly connectedAt: Map<string, number>;
  readonly peerConnectionId: Map<string, number>;
  readonly disconnectedAgentNetPeers: Set<string>;
  readonly suppressAgentNetLinkClosePeers: Set<string>;
  readonly abandonedSessionOpenRevision: Map<string, number>;
  nextPeerConnectionId: number;
  lifecycleListenersDispose: (() => void) | null;
  suspendWatchTimer: ReturnType<typeof setInterval> | null;
  lastSuspendTickAt: number | null;
  wasHiddenSinceLastTick: boolean;
  detectedSuspendWhileHidden: boolean;
  pendingHiddenRelayProbe: boolean;
  wasFrozen: boolean;
  suspendWakeEpoch: number;
  wasOffline: boolean;
  lastForegroundRestartAt: number;
  lastForegroundResumeAt: number;
  lastHiddenProbeAt: number;

  emit(event: BrowserControllerEvent): void;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  effectiveIssue(): DeviceLinkConnectionIssue | null;
  getStatusSnapshot(): ControllerStatus;
  checkSuspendWake(): number;
  checkSuspendWakeBeforeTraffic(skipReopenDeviceId?: string): void;
  proxyBase(service: 'device-link' | 'agent-net'): string;
  awaitBoundedToken(work: Promise<string | null>, signal?: AbortSignal): Promise<string | null>;
  officialFetch<T>(
    service: 'device-link' | 'agent-net',
    apiPath: string,
    opts?: OfficialFetchOptions,
  ): Promise<T>;
  identityStorageKey(region: string, userId: string): string;
  hasValidCachedAgentNetCertificate(region?: string, userId?: string | null): boolean;
  loadStoredAgentNetIdentity(region: string, userId: string): BrowserAgentNetIdentity | null;
  ensureAgentNetMember(
    region: string,
    userId: string,
    assertCurrent: () => void,
    opts?: { rejoin?: boolean; signal?: AbortSignal },
  ): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }>;
  ensureAgentNetMemberSingleFlight(
    region: string,
    userId: string,
    generation: number,
  ): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }>;
  isKnownAgentNetPeer(deviceId: string): boolean;
  isPeerAgentNetFallbackAuthenticated(deviceId: string): boolean;
  resolvePeerAgentNetCertificate(
    deviceId: string,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ): Promise<{ cert: DeviceCertificate | null; directoryUnavailable: boolean }>;
  start(opts?: StartControllerOptions): Promise<void>;
  stop(opts?: StopControllerOptions): Promise<void>;
  stopInternal(emitStatus: boolean, opts?: StopControllerOptions): Promise<void>;
  installLifecycleListeners(): void;
  disposeLifecycleListeners(): void;
  preserveKnownAgentNetPeersFromSocket(socket: AgentNetSocket | null): void;
  resetAgentNetSocketState(opts?: { closeSocket?: boolean }): void;
  invalidatePeerLink(
    deviceId: string,
    opts: { preserveTopics: boolean; closeReason?: string },
  ): boolean;
  invalidateAllPeerLinks(opts: { preserveTopics: boolean; reason?: string }): string[];
  isPeerOutboundExplicitlyClosed(deviceId: string): boolean;
  isAgentNetRosterConfirmedOffline(deviceId: string): boolean;
  reopenPeerLinkIfEligible(deviceId: string, reason: string): void;
  hasRecoveryIntent(deviceId: string): boolean;
  recoverPeerLink(deviceId: string, reason: string, opts?: { reopen?: boolean }): void;
  notifyAgentNetRelayStalledIfApplicable(deviceId: string): void;
  consumePendingSuspendEvidence(now: number): boolean;
  handleInboundPush(deviceId: string, payload: PushPayload | undefined): void;
  applyAgentNetDirectoryRevoked(startGen: number, selfListedInDeviceLink: boolean): void;
  closeLinkWithoutAgentNetDial(
    client: { closeLink: RoutedDeviceLinkClient['closeLink'] },
    deviceId: string,
    reason: Parameters<RoutedDeviceLinkClient['closeLink']>[1],
  ): void;
  reopenCachedAgentNetLink(
    deviceId: string,
    reason: 'agent-net-connection-replaced' | 'agent-net-reconnected',
  ): void;
  hasLiveNonSharedRelayPath(deviceId: string): boolean;
  buildLinkOpenPayload(deviceId: string): LinkOpenPayload;
  peerSupportsCapability(deviceId: string, capability: string): boolean | undefined;
  requireClient(): PeerLinks;
  ensureLink(deviceId: string, opts?: { autoRecovery?: boolean }): Promise<LinkAcceptPayload>;
  invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args?: unknown[],
    opts?: ControllerInvokeOptions,
  ): Promise<T>;
  subscribe(deviceId: string, topics: Topic[], opts?: { force?: boolean }): Promise<void>;
  closeDevice(deviceId: string): Promise<void>;
}
