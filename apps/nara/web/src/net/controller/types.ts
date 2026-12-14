import type {
  DeviceLinkClient,
  DeviceLinkConnectionIssue,
  DeviceLinkStatus,
  FilePeerVideoCompat,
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
import { KeyedSerialQueue } from '../../asyncPrimitives';
import { isAgentNetDegradedIssue } from '../../controllerIssueDiagnostic';
import type { BrowserAuth } from '../browserAuth';
import type { BrowserAgentNetIdentity } from '../browserCrypto';
import type { BrowserControllerEvent, RejoinDeviceResult } from '../runtimeContract';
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
  onQueued: (forAdopt: boolean) => void;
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
  videoCompat?: FilePeerVideoCompat;
  signal?: AbortSignal;
}

export interface LinkOpenPayload {
  controllerName: string;
  protocolVersion: number;
  appVersion: string;
  capabilities: readonly string[];
}

export function createControllerState(auth: BrowserAuth, defaultMediaRetryDelayMs: number) {
  const listeners = new Set<(event: BrowserControllerEvent) => void>();
  let stateRef!: {
    issue: DeviceLinkConnectionIssue | null;
    legacyDeviceRemovedIssue: DeviceLinkConnectionIssue | null;
    agentNetRevokedIssue: DeviceLinkConnectionIssue | null;
    missingSelfDeviceRemovedIssue: DeviceLinkConnectionIssue | null;
    recentLogs: LogEntry[];
  };

  const emit = (event: BrowserControllerEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
  };

  const log = (level: 'info' | 'warn' | 'error', message: string): void => {
    const entry: LogEntry = { at: Date.now(), level, message };
    stateRef.recentLogs.push(entry);
    if (stateRef.recentLogs.length > 120) stateRef.recentLogs.shift();
    emit({ type: 'log', data: entry });
  };

  const effectiveIssue = (): DeviceLinkConnectionIssue | null => {
    if (stateRef.issue) return stateRef.issue;
    if (stateRef.legacyDeviceRemovedIssue) return stateRef.legacyDeviceRemovedIssue;
    if (stateRef.agentNetRevokedIssue && !isAgentNetDegradedIssue(stateRef.agentNetRevokedIssue)) {
      return stateRef.agentNetRevokedIssue;
    }
    return stateRef.missingSelfDeviceRemovedIssue ?? stateRef.agentNetRevokedIssue;
  };

  const state = {
    auth,
    listeners,
    emit,
    log,
    effectiveIssue,
    client: null as PeerLinks | null,
    routedClient: null as RoutedDeviceLinkClient | null,
    sessionLinks: null as AgentNetSessionLinks | null,
    agentNetSocket: null as AgentNetSocket | null,
    agentNetApi: null as PortableAgentNetClient | null,
    agentNetIdentity: null as BrowserAgentNetIdentity | null,
    agentNetMemberInFlight: null as Promise<{
      api: PortableAgentNetClient;
      identity: BrowserAgentNetIdentity;
    }> | null,
    agentNetRefused: false,
    mediaRetryDelayMs: defaultMediaRetryDelayMs,
    status: 'stopped' as DeviceLinkStatus,
    issue: null as DeviceLinkConnectionIssue | null,
    legacyDeviceRemovedIssue: null as DeviceLinkConnectionIssue | null,
    missingSelfDeviceRemovedIssue: null as DeviceLinkConnectionIssue | null,
    agentNetRevokedIssue: null as DeviceLinkConnectionIssue | null,
    compatLegacyReachedOnline: false,
    lastDeviceLinkSelfCheckSeq: 0,
    lastDeviceLinkPartialSelfSeenSeq: 0,
    rejoinInFlight: null as Promise<RejoinDeviceResult> | null,
    primaryEncrypted: false,
    presenceById: new Map<string, PresenceCacheEntry>(),
    presenceEpoch: 0,
    statusOnlineEpoch: 0,
    deviceRenameEpoch: 0,
    recentDeviceRenames: new Map<string, { name: string; epoch: number }>(),
    deviceDeleteEpoch: 0,
    recentDeviceDeletes: new Map<string, number>(),
    latestSeenAtByDevice: new Map<string, number>(),
    filePeerCaps: new Map<string, FilePeerCapsEntry>(),
    filePeerCapsInFlight: new Map<string, FilePeerCapsFlight>(),
    filePeerQueues: new KeyedSerialQueue<string>(),
    mediaFetchRpcInFlight: new Map<string, MediaFetchRpcFlight>(),
    carrierPreSendByPayload: new WeakMap<object, (carrier: OutboundCarrierKind) => void>(),
    carrierWrappedClients: new WeakSet<object>(),
    plaintextMediaFrameHistory: new WeakMap<
      DeviceLinkClient,
      { written: Set<string>; rejected: Set<string> }
    >(),
    knownAgentNetPeers: new Map<string, DeviceCertificate>(),
    knownAgentNetPeerIds: new Set<string>(),
    removedAgentNetPeers: new Set<string>(),
    previousAgentNetOnlinePeers: new Set<string>(),
    authenticatedPeerAgentNetMode: new Map<string, boolean>(),
    handingOffCompatLegacyToFallback: false,
    stoppedLegacyForFallback: null as ReturnType<RoutedDeviceLinkClient['legacyConnection']>,
    directoryDiscoveryInFlight: null as { work: Promise<boolean>; waiters: number } | null,
    lastDirectorySuccessAt: 0,
    directorySnapshotSeq: 0,
    lastDirectoryCompletedSeq: 0,
    lastDirectorySnapshot: null as DirectorySnapshot | null,
    partialV2RenameEpoch: 0,
    partialV2Renames: new Map<string, { name: string; epoch: number }>(),
    linkedDevices: new Map<string, { accepted: LinkAcceptPayload; topics: Set<Topic> }>(),
    openingLinks: new Map<string, Promise<LinkAcceptPayload>>(),
    openLinkAttempts: new Map<string, OpenLinkAttemptMeta>(),
    openLinkAttemptByPayload: new WeakMap<object, OpenLinkAttemptMeta>(),
    linkOpenConnectionReplaced: new Map<string, Set<LinkOpenConnectionWatcher>>(),
    agentNetPeerReadyWaiters: new Map<string, Set<() => void>>(),
    compatLegacyOnlineWaiters: new Set<() => void>(),
    agentNetPeerDisconnectedWaiters: new Map<string, Set<() => void>>(),
    agentNetDirectoryWaiters: new Set<(directory?: readonly DeviceView[]) => void>(),
    agentNetRosterOnline: null as Map<string, boolean> | null,
    agentNetTopologySeq: 0,
    lastAgentNetDirectorySeq: 0,
    peerSessionAttachedSeq: new Map<string, number>(),
    peerDirectoryOfflineSeq: new Map<string, number>(),
    peerLinkInvalidatedWaiters: new Map<string, Set<(reason?: string) => void>>(),
    peerRemoteDisabledWaiters: new Map<string, Set<() => void>>(),
    pendingSubscribes: new Map<string, Map<Topic, Promise<void>>>(),
    rehydrateTopics: new Map<string, Set<Topic>>(),
    peerLinkEpochs: new Map<string, number>(),
    explicitlyClosedPeers: new Set<string>(),
    remoteControlDisabledPeers: new Set<string>(),
    remoteDisabledClosedPeers: new Set<string>(),
    deferredSessionReopenTargets: new Map<
      string,
      { session: unknown; forceRetrySameSession: boolean }
    >(),
    deferredDirectoryReopenPeers: new Set<string>(),
    startedScope: null as string | null,
    startInFlight: null as Promise<void> | null,
    startGeneration: 0,
    recentLogs: [] as LogEntry[],
    connectedAt: new Map<string, number>(),
    peerConnectionId: new Map<string, number>(),
    disconnectedAgentNetPeers: new Set<string>(),
    suppressAgentNetLinkClosePeers: new Set<string>(),
    abandonedSessionOpenRevision: new Map<string, number>(),
    nextPeerConnectionId: 0,
    lifecycleListenersDispose: null as (() => void) | null,
    suspendWatchTimer: null as ReturnType<typeof setInterval> | null,
    lastSuspendTickAt: null as number | null,
    wasHiddenSinceLastTick: false,
    detectedSuspendWhileHidden: false,
    hiddenSuspendSeq: 0,
    pendingHiddenRelayProbe: false,
    wasFrozen: false,
    suspendWakeEpoch: 0,
    wasOffline: false,
    lastForegroundRestartAt: 0,
    lastForegroundResumeAt: 0,
    lastHiddenProbeAt: 0,
  };
  stateRef = state;
  return state;
}

export interface ControllerCoordinators {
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

export type ControllerContext = ReturnType<typeof createControllerState> & ControllerCoordinators;
