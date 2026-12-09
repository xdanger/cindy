/**
 * Browser-side E2EE Agent-Net + Device-Link controller.
 *
 * Runs directly in the user's browser:
 * - Private keys and Noise session state stay inside browser memory / localStorage.
 * - Connects to official Agent-Net (E2EE primary via `/core.wasm`) and falls back to
 *   Device Link Relay for older non-Agent-Net peers, both routed through `/proxy/{region}/*`.
 */
import { translateRuntime } from '../i18n/runtimeBridge';
import {
  AGENT_NET_DEVICE_NAME_MAX_LENGTH,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DeviceLinkClient,
  DeviceLinkError,
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  DL_MEDIA_FETCH_CHANNEL,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  FILE_PEER_CHANNEL,
  FILE_PEER_PREVIEW_DEFAULT_WIDTH,
  FILE_PEER_WRITE_BATCH_BYTES,
  MAKER_EVENT_BATCH_CHANNEL,
  OSS_ATTACHMENT_MAX_BYTES,
  PROTOCOL_VERSION,
  RoutedDeviceLinkClient,
  expandMakerEventBatchPayload,
  parseTransportPayload,
  preservedLegacyCustomName,
  resolveRemoteInvokeTimeoutMs,
  type DeviceLinkClientOptions,
  type DeviceLinkConnectionIssue,
  type DeviceLinkStatus,
  type Envelope,
  type FilePeerPreview,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type PresenceSnapshot,
  type PushPayload,
  type Topic,
  type WsWireGuard,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  remoteDesktopVideoIcePath,
  resolveDesktopVideoIceConfig,
  type DesktopVideoIceConfig,
} from '@cindy/device-link';
import {
  AgentNetSessionLinks,
  AgentNetSocket,
  PortableAgentNetClient,
  agentNetSessionLane,
  outboundOnSession,
  routeSessionPeers,
  toBase64Url,
  type PeerLinks,
} from '@cindy/agent-net/portable';
import {
  enrollmentPayload,
  isAgentNetMediaReference,
  parseAgentNetMediaKey,
  type DeviceCertificate,
  type DeviceView,
} from '@cindy/agent-net-protocol';
import {
  buildUploadedAttachment,
  extractAttachmentOssKey,
  isFetchableDesktopMediaUrl,
  resolveUploadMimeType,
  uploadExtForName,
  type NaraSerializedAttachment,
} from '../attachments';
import { AUTH_REQUEST_TIMEOUT_MS, type BrowserAuth } from './browserAuth';
import {
  MAX_BROWSER_IN_MEMORY_MEDIA_BYTES,
  buildRemoteThumbCacheKey,
  compressBrowserImageForUpload,
  computeOfficialAgentNetSlot,
  createMediaExceedsMaxBytesError,
  createMediaPreflightUnsupportedError,
  formatMediaUploadError,
  isTransientAgentNetMediaError,
  openBrowserEncryptedMedia,
  remoteMediaCache,
  remoteVideoCache,
  sentMediaPreviewCache,
  sha256BlobHex,
  uploadBrowserEncryptedMedia,
} from './browserMedia';
import {
  browserTransferCodec,
  createBrowserSigner,
  createBrowserTransportModeProof,
  deriveIdentityFromSeed,
  randomBytes,
  sha256Base64Url,
  signText,
  verifyAgentNetCertificate,
  verifyAgentNetDelegation,
  verifyBrowserTransportModeProof,
  type BrowserAgentNetIdentity,
} from './browserCrypto';
import { createBrowserCoreTransport } from './browserTransport';
import { createBrowserAgentNetRtcRuntime } from './browserRtcRuntime';
import { createProxiedBinarySocket, openProxiedDeviceLinkWebSocket } from './wsTicketSocket';
import {
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  diagnosticsReporter,
  sanitizeMediaUploadDiagnosticErrorCode,
} from '../diagnosticsReporter';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';

export interface BrowserControllerEvent {
  type:
    | 'status'
    | 'issue'
    | 'presence'
    | 'devices'
    | 'remote-push'
    | 'link-closed'
    | 'log'
    | 'compat-legacy-online';
  data: unknown;
}

export interface DeviceListSnapshotMeta {
  seq?: number;
  directoryConfirmed: boolean;
  /** True only when every applicable directory source (Device-Link, plus Agent-Net when active) succeeded. */
  allDirectoriesConfirmed?: boolean;
  presenceEpoch: number;
  interruptedBySuspend?: boolean;
}

const deviceListMetaByResult = new WeakMap<readonly RunnerDevice[], DeviceListSnapshotMeta>();

export function attachDeviceListSnapshotMeta<T extends readonly RunnerDevice[]>(
  devices: T,
  meta: DeviceListSnapshotMeta,
): T {
  deviceListMetaByResult.set(devices, meta);
  return devices;
}

export function getDeviceListSnapshotMeta(
  devices: readonly RunnerDevice[],
): DeviceListSnapshotMeta | undefined {
  return deviceListMetaByResult.get(devices);
}

interface StoredAgentNetIdentity {
  version: 2;
  seed: string;
  rootPublicKey?: string;
  certificate?: DeviceCertificate;
}

const AGENT_NET_STORAGE_PREFIX = 'nara_agent_net_id_v2_';
const RENEWAL_MARGIN_MS = 24 * 60 * 60_000;
const APP_VERSION = '0.9.0-web';
const DEFAULT_MEDIA_RETRY_DELAY_MS = 500;
const VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS = 10_000;
const FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS = 20_000;
// Chrome's Intensive Wake Up Throttling caps hidden timers at 60s; 90s preserves a 50% margin
// above 60s throttling while catching iOS/macOS background suspensions under 2 minutes.
const HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS = 90_000;
const HIDDEN_SUSPEND_CHECK_INTERVAL_MS = 5_000;
const FOREGROUND_RESUME_DEDUP_MS = 1_000;
const HIDDEN_RELAY_PROBE_DEDUP_MS = 15_000;
/**
 * Bounded wait for an in-flight relay/legacy reconnect before sending `link-open` (mirrors
 * Mobile's `ensureOnlineForRequest`, sized for cross-border mobile `/proxy/ws-ticket` + WebSocket
 * handshake latency after foreground resume).
 */
const CONNECT_READY_TIMEOUT_MS = 12_000;
/** The Device Link request timeout a link-open waits by default; re-sends share this one budget. */
const LINK_OPEN_BUDGET_MS = 30_000;
/** Max redial retries inside one `openLink` budget when a stale Agent-Net session drops mid-handshake. */
const MAX_AGENT_NET_SESSION_DROP_RETRIES = 2;
/**
 * Bounded wait for Agent-Net's scheduled redial after a stale session drops mid-handshake
 * (covers REDIAL_FIRST_MS 1s + 9.5s Noise handshake + session attach, while preventing a
 * silently-vanished runner from stalling `syncAllDetailed()` for the full 30s link-open budget).
 */
const AGENT_NET_SESSION_DROP_RECOVERY_WAIT_MS = 11_000;

const LEGACY_PROXY_UPLOAD_MAX_BYTES = 95 * 1024 * 1024;
const MAX_LEGACY_UPLOAD_RETRY_AFTER_MS = 10_000;

function parseRetryAfterHeaderMs(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.max(0, parsedDate - Date.now());
}

function raceWithAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const HISTORY_VIEW_CHANNELS = new Set([
  'local-db:messages:view',
  'local-db:messages:work-details',
  'local-db:messages:view-intent',
]);

const CONTROLLER_CAPABILITIES = [
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
];

const AGENT_NET_NODE_SENTINEL_TOKEN = 'agent-net-browser-node';
/** Covers initial `/api/auth/refresh` plus one rotated-token retry in `BrowserAuth.refreshAccessToken()`. */
const AUTH_TOKEN_WAIT_TIMEOUT_MS = AUTH_REQUEST_TIMEOUT_MS * 2;
const LEGACY_FALLBACK_TOKEN_TIMEOUT_MS = AUTH_TOKEN_WAIT_TIMEOUT_MS;
/**
 * Default timeout for control-plane official HTTP calls (including `/api/device-link/devices`
 * and `/api/agent-net/enroll`). Sized for slow weak-network downloads of large device rosters
 * (~20-30 KB over 4 KB/s + cross-border RTT).
 */
const OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS = 18_000;
/**
 * Timeout for Agent-Net signed `/directory` reads. Matches `PortableAgentNetClient.request()`'s
 * internal 10s ceiling (up from 8s so callers never abort prematurely before the client's own cap).
 */
const DIRECTORY_FETCH_TIMEOUT_MS = 10_000;

let compiledCorePromise: Promise<WebAssembly.Module> | null = null;

export function getCoreWasmUrl(): string {
  try {
    if (typeof __NARA_CORE_WASM_URL__ === 'string' && __NARA_CORE_WASM_URL__.trim()) {
      return __NARA_CORE_WASM_URL__.trim();
    }
  } catch {
    // Fallback outside Vite define (e.g., vitest)
  }
  return '/core.wasm';
}

function isHtmlSpaFallbackResponse(response: Response): boolean {
  const contentType = response.headers?.get?.('content-type')?.toLowerCase() ?? '';
  return contentType.includes('text/html');
}

function hasWasmMagicHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

async function compileWasmFromUrl(url: string): Promise<WebAssembly.Module> {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok || isHtmlSpaFallbackResponse(response)) {
    throw new Error(`Failed to fetch ${url} (${response.status})`);
  }
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
      // Fallback if Content-Type is not application/wasm in local dev
    }
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!hasWasmMagicHeader(bytes)) {
    throw new Error(`Invalid WASM payload from ${url}`);
  }
  return WebAssembly.compile(bytes);
}

async function loadCoreWasmModule(): Promise<WebAssembly.Module> {
  if (!compiledCorePromise) {
    compiledCorePromise = (async () => {
      const primaryUrl = getCoreWasmUrl();
      try {
        return await compileWasmFromUrl(primaryUrl);
      } catch (primaryError) {
        if (primaryUrl === '/core.wasm') {
          throw primaryError;
        }
        // If a deploy replaced the hashed /assets/core-<hash>.wasm (returning 404 or SPA HTML),
        // fall back to the compatibility unhashed /core.wasm endpoint.
        return await compileWasmFromUrl('/core.wasm');
      }
    })().catch((error) => {
      compiledCorePromise = null;
      throw error;
    });
  }
  return compiledCorePromise;
}

/**
 * Starts fetching and streaming-compiling the Agent-Net core WASM module ahead of
 * `controller.start()` so compilation overlaps with app boot and auth refresh.
 * Failures clear the cached promise so subsequent live connection attempts retry cleanly.
 */
export function preloadCoreWasmModule(): Promise<void> | null {
  if (typeof fetch !== 'function' || typeof WebAssembly === 'undefined') {
    return null;
  }
  return loadCoreWasmModule().then(
    () => undefined,
    () => undefined,
  );
}

interface PresenceCacheEntry {
  snap: PresenceSnapshot;
  epoch: number;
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
  ) => { path?: 'direct' | 'relay' | null; rttMs?: number | null } | null | undefined;
  isAgentNetSupported: (deviceId: string) => boolean;
}

/**
 * Reconciles fresh directory rows (`device-link` + `agent-net`) with cached live presence snapshots.
 *
 * Device-Link presence is an incremental stream and does not replay already-online devices after a
 * reconnect. A cached `online: false` snapshot captured BEFORE this directory request started
 * (`entry.epoch <= listEpoch`) must never clobber a fresh directory's `online: true`; stale entries
 * are evicted so they cannot keep devices stuck offline. Only presence events that arrived AFTER
 * the directory fetch started (`entry.epoch > listEpoch`), or devices absent from the directory,
 * override directory liveness.
 */
function normalizeLastSeenAt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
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
        // Stale offline snapshot from before this fresh directory read: evict it and keep online.
        presenceById.delete(id);
        continue;
      }
      if (!existing.online && snap.online) {
        if (!isAnOnline) {
          // Directory says offline and no active direct Agent-Net session exists: evict stale online.
          presenceById.delete(id);
          continue;
        }
        // Active E2EE peer channel is still live even if relay directory lagged.
      }
      if (!existing.online && !snap.online) {
        continue;
      }
    }

    const presenceDisplayName = snap.deviceName?.trim() || '';
    const presenceSelfName = snap.selfName?.trim() || '';
    // Fresh directory rows carry authoritative names merged across Device-Link and Agent-Net.
    // Live presence updates can attach stale cached aliases from Agent-Net roster snapshots,
    // so only use presence names as a fallback when no fresh directory row exists.
    const resolvedName = hasFreshDirectory
      ? existing?.name || presenceDisplayName || presenceSelfName || id.slice(0, 8)
      : presenceDisplayName || existing?.name || presenceSelfName || id.slice(0, 8);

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
      lastSeenAt: Math.max(normalizeLastSeenAt(snap.lastSeenAt), existing?.lastSeenAt ?? 0) || (snap.online ? Date.now() : 0),
      transport,
      path: transport === 'agent-net' ? (routeSnap?.path ?? existing?.path ?? null) : null,
      rttMs: snap.online
        ? (routeSnap?.rttMs ?? (existing?.transport === transport ? existing.rttMs : null) ?? null)
        : null,
      linked: isLinked(id),
      isSelf: id === selfId,
    });
  }
}

export class BrowserNaraController {
  private client: PeerLinks | null = null;
  private routedClient: RoutedDeviceLinkClient | null = null;
  private sessionLinks: AgentNetSessionLinks | null = null;
  private agentNetSocket: AgentNetSocket | null = null;
  private agentNetApi: PortableAgentNetClient | null = null;
  private agentNetIdentity: BrowserAgentNetIdentity | null = null;
  private agentNetMemberInFlight: Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> | null = null;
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
  private presenceById = new Map<string, PresenceCacheEntry>();
  private presenceEpoch = 0;
  private statusOnlineEpoch = 0;
  private deviceRenameEpoch = 0;
  private readonly recentDeviceRenames = new Map<string, { name: string; epoch: number }>();
  private deviceDeleteEpoch = 0;
  private readonly recentDeviceDeletes = new Map<string, number>();
  private readonly latestSeenAtByDevice = new Map<string, number>();
  private readonly filePeerCaps = new Map<
    string,
    { epoch: number; supported: boolean; streamTransport: boolean }
  >();
  private readonly filePeerCapsInFlight = new Map<
    string,
    {
      epoch: number;
      promise: Promise<{ supported: boolean; streamTransport: boolean; transientError: unknown }>;
    }
  >();
  private readonly filePeerQueues = new Map<string, Promise<void>>();
  private readonly mediaFetchRpcInFlight = new Map<
    string,
    {
      gen: number;
      waiters: number;
      written: boolean;
      settledReply: Record<string, unknown> | null;
      handedOff: boolean;
      cleanedUp: boolean;
      promise: Promise<Record<string, unknown>>;
    }
  >();
  private readonly carrierPreSendByPayload = new WeakMap<
    object,
    (carrier: 'session' | 'primary' | 'legacy' | 'other') => void
  >();
  private readonly carrierWrappedClients = new WeakSet<object>();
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
  private lastDirectorySnapshot: {
    seq: number;
    runners: RunnerDevice[];
    directoryConfirmed: boolean;
    directoryComplete: boolean;
    presenceEpoch: number;
    suspendWakeEpoch: number;
  } | null = null;
  private partialV2RenameEpoch = 0;
  private readonly partialV2Renames = new Map<string, { name: string; epoch: number }>();
  private linkedDevices = new Map<string, { accepted: LinkAcceptPayload; topics: Set<Topic> }>();
  private openingLinks = new Map<string, Promise<LinkAcceptPayload>>();
  private openLinkAttempts = new Map<
    string,
    {
      remainingBudgetMs: () => number;
      isCurrentAttempt: () => boolean;
      isInSessionRecovery?: () => boolean;
      onSessionTried?: (session: unknown) => void;
      onFallbackCarrierUsed?: (carrier: {
        closeLink: RoutedDeviceLinkClient['closeLink'];
        isBusyForPeer: (peer: string) => boolean;
      }) => void;
    }
  >();
  private openLinkAttemptByPayload = new WeakMap<
    object,
    {
      remainingBudgetMs: () => number;
      isCurrentAttempt: () => boolean;
      isInSessionRecovery?: () => boolean;
      onSessionTried?: (session: unknown) => void;
      onFallbackCarrierUsed?: (carrier: {
        closeLink: RoutedDeviceLinkClient['closeLink'];
        isBusyForPeer: (peer: string) => boolean;
      }) => void;
    }
  >();
  /**
   * In-flight link-opens waiting for a link-accept, per peer: each records the exact Agent-Net
   * connection it was written onto and is woken when that connection is replaced or when a
   * transient `link-close(transport-timeout)` arrives after dispatch.
   */
  private linkOpenConnectionReplaced = new Map<
    string,
    Set<{
      onWritten: (connectionId: number) => void;
      onQueued: () => void;
      onChannelAdopted: (connectionId: number) => void;
      onReplaced: (replacedConnectionId: number) => void;
      onTransientClose: () => void;
    }>
  >();
  private agentNetPeerReadyWaiters = new Map<string, Set<() => void>>();
  private compatLegacyOnlineWaiters = new Set<() => void>();
  private agentNetPeerDisconnectedWaiters = new Map<string, Set<() => void>>();
  private agentNetDirectoryWaiters = new Set<(directory?: readonly DeviceView[]) => void>();
  private agentNetRosterOnline: Map<string, boolean> | null = null;
  private agentNetTopologySeq = 0;
  private lastAgentNetDirectorySeq = 0;
  private peerSessionAttachedSeq = new Map<string, number>();
  private peerDirectoryOfflineSeq = new Map<string, number>();
  private peerLinkInvalidatedWaiters = new Map<string, Set<(reason?: string) => void>>();
  private peerRemoteDisabledWaiters = new Map<string, Set<() => void>>();
  private pendingSubscribes = new Map<string, Map<Topic, Promise<void>>>();
  private rehydrateTopics = new Map<string, Set<Topic>>();
  private peerLinkEpochs = new Map<string, number>();
  private explicitlyClosedPeers = new Set<string>();
  private remoteControlDisabledPeers = new Set<string>();
  private remoteDisabledClosedPeers = new Set<string>();
  private deferredSessionReopenTargets = new Map<
    string,
    { session: unknown; forceRetrySameSession: boolean }
  >();
  private deferredDirectoryReopenPeers = new Set<string>();
  private listeners = new Set<(event: BrowserControllerEvent) => void>();
  private startedScope: string | null = null;
  private startInFlight: Promise<void> | null = null;
  private startGeneration = 0;
  private recentLogs: LogEntry[] = [];
  private connectedAt = new Map<string, number>();
  private peerConnectionId = new Map<string, number>();
  private disconnectedAgentNetPeers = new Set<string>();
  private suppressAgentNetLinkClosePeers = new Set<string>();
  private abandonedSessionOpenRevision = new Map<string, number>();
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

  constructor(private readonly auth: BrowserAuth) {}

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
        // isolate listener errors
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

  private readPeerLinkRttById(): Map<string, number> {
    const rttById = new Map<string, number>();
    const snapshots = this.routedClient?.getPeerLinkSnapshots?.();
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

  private getPassiveRouteSnapshot(
    deviceId: string,
    transport: RunnerDevice['transport'],
    peerLinkRttById?: ReadonlyMap<string, number>,
  ): { path?: 'direct' | 'relay' | null; rttMs?: number | null } | null {
    if (transport === 'agent-net') {
      const agentSnap = this.agentNetSocket?.peerSnapshot(deviceId);
      if (!agentSnap) return null;
      return {
        path: agentSnap.path,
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
      : (this.readPeerLinkRttById().get(deviceId) ?? null);
    return peerLinkRtt !== null ? { rttMs: peerLinkRtt } : null;
  }

  hasNewerOnlinePresence(deviceId: string, sinceEpoch: number): boolean {
    const entry = this.presenceById.get(deviceId);
    return Boolean(
      entry && entry.epoch > sinceEpoch && entry.snap.online && entry.snap.remoteControlEnabled,
    );
  }

  reconcileDevicesWithLivePresence(
    devices: readonly RunnerDevice[],
    sinceEpoch: number,
  ): RunnerDevice[] {
    const peerLinkRttById = this.readPeerLinkRttById();
    let changed = false;
    const next = devices.map((device) => {
      const entry = this.presenceById.get(device.deviceId);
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
        this.sessionLinks?.ownsOutbound?.(device.deviceId) === true ||
        (this.agentNetSocket?.supports(device.deviceId) === true &&
          this.agentNetSocket?.peerSnapshot(device.deviceId) != null);
      const nextTransport: RunnerDevice['transport'] = agentNetOwned
        ? 'agent-net'
        : device.transport === 'agent-net' &&
            this.isPeerAgentNetFallbackAuthenticated(device.deviceId)
          ? 'device-link'
          : device.transport;
      const liveRoute = nextOnline
        ? this.getPassiveRouteSnapshot(device.deviceId, nextTransport, peerLinkRttById)
        : null;
      const nextPath =
        nextTransport === 'agent-net'
          ? nextOnline
            ? (liveRoute?.path ?? (device.path === 'direct' ? null : device.path))
            : device.path
          : null;
      const nextRttMs = nextOnline ? (liveRoute?.rttMs ?? null) : null;
      const nextLinked = nextOnline ? this.linkedDevices.has(device.deviceId) : false;
      if (
        device.online === nextOnline &&
        device.remoteControlEnabled === nextRemote &&
        device.busy === nextBusy &&
        device.lastSeenAt === nextLastSeenAt &&
        device.transport === nextTransport &&
        device.path === nextPath &&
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
        rttMs: nextRttMs,
        linked: nextLinked,
      };
    });
    return changed ? next : [...devices];
  }

  private normalizeConnectionIssue(
    issue: DeviceLinkConnectionIssue | null,
    source: 'primary' | 'legacy',
  ): DeviceLinkConnectionIssue | null {
    if (!issue || issue.kind !== 'device-removed' || issue.detail) return issue;
    const detail =
      source === 'legacy'
        ? issue.closeCode === 4410
          ? 'legacy-4410'
          : 'legacy-device-removed'
        : issue.closeCode === 4410
          ? 'primary-4410'
          : 'primary-device-removed';
    return { ...issue, detail };
  }

  private sameConnectionIssue(
    a: DeviceLinkConnectionIssue | null,
    b: DeviceLinkConnectionIssue | null,
  ): boolean {
    return (a?.kind ?? null) === (b?.kind ?? null) && (a?.detail ?? null) === (b?.detail ?? null);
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

  /** True when the peer currently routes through or probes the compatibility Device-Link relay. */
  isPeerUsingCompatibilityRelay(deviceId: string): boolean {
    const legacy = this.routedClient?.legacyConnection?.() ?? null;
    if (!legacy) return false;
    if (this.routedClient?.connectionFor(deviceId) === legacy) return true;
    const socket = this.agentNetSocket && !this.agentNetRefused ? this.agentNetSocket : null;
    return Boolean(socket?.knowsPeer(deviceId) && !socket.supports(deviceId));
  }

  /** Monotonic counter incremented whenever this controller observes an OS sleep or page freeze. */
  getSuspendWakeEpoch(): number {
    return this.suspendWakeEpoch;
  }

  /** Synchronously checks for a pending visible-tab suspend jump and returns the current epoch. */
  checkSuspendWake(): number {
    this.checkSuspendWakeBeforeTraffic();
    return this.suspendWakeEpoch;
  }

  /** Returns the latest directory snapshot from any `listDevices()` caller (threads, schedules, etc.). */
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

  private proxyBase(service: 'device-link' | 'agent-net'): string {
    return `${window.location.origin}/proxy/${this.auth.getRegion()}/${service}`;
  }

  /**
   * Bounds caller waiting on `BrowserAuth` token reads/refreshes without aborting the underlying
   * `/api/auth/refresh` HTTP request, so a late rotated refresh token can still persist safely.
   */
  private awaitBoundedToken(
    work: Promise<string | null>,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }
    return new Promise<string | null>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          Object.assign(new Error('Authentication request timed out'), {
            code: 'REQUEST_TIMEOUT',
          }),
        );
      }, AUTH_TOKEN_WAIT_TIMEOUT_MS);
      work.then(
        (token) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(token);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  private async officialFetch<T>(
    service: 'device-link' | 'agent-net',
    apiPath: string,
    opts: {
      method?: string;
      body?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
      assertCurrent?: () => void;
    } = {},
  ): Promise<T> {
    opts.assertCurrent?.();
    const baseUrl = this.proxyBase(service);
    const makeRequest = async (token: string) => {
      opts.assertCurrent?.();
      const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS);
      const signal = opts.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal;
      return fetch(`${baseUrl}${apiPath}`, {
        method: opts.method ?? 'GET',
        credentials: 'same-origin',
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal,
      });
    };

    let token = await this.awaitBoundedToken(this.auth.getAccessToken(), opts.signal);
    opts.assertCurrent?.();
    if (!token) {
      throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
        code: 'UNAUTHORIZED',
        status: 401,
      });
    }
    let response = await makeRequest(token);
    opts.assertCurrent?.();
    if (response.status === 401) {
      token = await this.awaitBoundedToken(this.auth.refreshAccessToken(), opts.signal);
      opts.assertCurrent?.();
      if (!token) {
        throw Object.assign(new Error(translateRuntime('runtime.errSessionExpired')), {
          code: 'UNAUTHORIZED',
          status: 401,
        });
      }
      response = await makeRequest(token);
      opts.assertCurrent?.();
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const code =
        (errObj?.error && typeof errObj.error === 'object'
          ? (errObj.error as { code?: string }).code
          : undefined) ??
        (typeof errObj?.code === 'string' ? errObj.code : `HTTP_${response.status}`);
      const msg =
        (errObj?.error && typeof errObj.error === 'object'
          ? (errObj.error as { message?: string }).message
          : undefined) ??
        (typeof errObj?.message === 'string' ? errObj.message : `Request failed (${response.status})`);
      throw Object.assign(new Error(`${code}: ${msg}`), { code, status: response.status });
    }
    return parsed as T;
  }

  private identityStorageKey(region: string, userId: string): string {
    const slot = sha256Base64Url(JSON.stringify(['cindy-agent-net/browser-vault/2', region, userId, this.auth.deviceId])).slice(0, 32);
    return AGENT_NET_STORAGE_PREFIX + slot;
  }

  private readStoredAgentNetIdentity(key: string): StoredAgentNetIdentity | null {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredAgentNetIdentity>;
      if (parsed?.version === 2 && typeof parsed.seed === 'string') {
        return parsed as StoredAgentNetIdentity;
      }
    } catch {
      // Ignore unavailable or corrupted localStorage entries
    }
    return null;
  }

  private isAgentNetCertificateValid(
    record: StoredAgentNetIdentity,
    identity: BrowserAgentNetIdentity,
    userId: string,
  ): boolean {
    const existingCert = record.certificate;
    const existingRoot = record.rootPublicKey;
    return Boolean(
      existingCert &&
      existingRoot &&
      verifyAgentNetCertificate(existingRoot, existingCert) &&
      existingCert.subject === userId &&
      existingCert.deviceId === this.auth.deviceId &&
      existingCert.signingKey === identity.signingKey &&
      existingCert.transportKey === identity.transportKey &&
      existingCert.expiresAt - Date.now() > RENEWAL_MARGIN_MS,
    );
  }

  /**
   * Returns true when `localStorage` already holds a cryptographically valid, non-expiring
   * Agent-Net device certificate for `(region, userId)`. When true, Agent-Net can connect
   * immediately using local Ed25519 signing without waiting for an OAuth token refresh.
   */
  hasValidCachedAgentNetCertificate(
    region: string = this.auth.getRegion(),
    userId: string | null = this.auth.getUserId(),
  ): boolean {
    if (!userId || this.agentNetRefused) return false;
    try {
      const key = this.identityStorageKey(region, userId);
      const record = this.readStoredAgentNetIdentity(key);
      if (!record?.certificate || !record.rootPublicKey) return false;
      const identity = deriveIdentityFromSeed(key, record.seed, this.auth.deviceId);
      return this.isAgentNetCertificateValid(record, identity, userId);
    } catch {
      return false;
    }
  }

  private loadStoredAgentNetIdentity(region: string, userId: string): BrowserAgentNetIdentity | null {
    try {
      const key = this.identityStorageKey(region, userId);
      const record = this.readStoredAgentNetIdentity(key);
      if (!record) return null;
      return deriveIdentityFromSeed(key, record.seed, this.auth.deviceId);
    } catch {
      return null;
    }
  }

  private async ensureAgentNetMember(
    region: string,
    userId: string,
    assertCurrent: () => void,
    opts?: { rejoin?: boolean; signal?: AbortSignal },
  ): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> {
    const key = this.identityStorageKey(region, userId);
    const context = key;
    let record = this.readStoredAgentNetIdentity(key);
    if (!record) {
      assertCurrent();
      record = { version: 2, seed: toBase64Url(randomBytes(32)) };
      localStorage.setItem(key, JSON.stringify(record));
    }

    const identity = deriveIdentityFromSeed(context, record.seed, this.auth.deviceId);
    // Publish the local signing identity before network enrollment so Device Link fallback
    // handshakes can still sign `enabled: false` transport proofs if enrollment is refused.
    this.agentNetIdentity = identity;
    const signer = createBrowserSigner(identity);
    const certValid = this.isAgentNetCertificateValid(record, identity, userId);
    const forceRejoin = opts?.rejoin === true;

    if (forceRejoin || !certValid) {
      this.log(
        'info',
        forceRejoin
          ? '正在向官方 Agent-Net 重新加入并签发本浏览器 E2EE 证书…'
          : '正在向官方 Agent-Net 签发本浏览器 E2EE 证书…',
      );
      const enrollReq = {
        deviceId: identity.deviceId,
        name: this.auth.deviceName.slice(0, 64),
        signingKey: identity.signingKey,
        transportKey: identity.transportKey,
      };
      const signature = signText(identity.signingPrivateKey, enrollmentPayload(enrollReq));
      const enrolled = await this.officialFetch<{ rootPublicKey?: string; certificate?: DeviceCertificate }>(
        'agent-net',
        '/api/agent-net/enroll',
        {
          method: 'POST',
          body: {
            ...enrollReq,
            signature,
            reportRevocation: true,
            ...(forceRejoin ? { rejoin: true } : {}),
          },
          timeoutMs: OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS,
          signal: opts?.signal,
          assertCurrent,
        },
      );
      assertCurrent();
      if (
        typeof enrolled?.rootPublicKey !== 'string' ||
        !verifyAgentNetCertificate(enrolled.rootPublicKey, enrolled.certificate) ||
        enrolled.certificate.subject !== userId ||
        enrolled.certificate.deviceId !== identity.deviceId ||
        enrolled.certificate.signingKey !== identity.signingKey ||
        enrolled.certificate.transportKey !== identity.transportKey
      ) {
        throw new Error('AGENT_NET_ENROLLMENT_INVALID');
      }
      record = {
        version: 2,
        seed: record.seed,
        rootPublicKey: enrolled.rootPublicKey,
        certificate: enrolled.certificate,
      };
      localStorage.setItem(key, JSON.stringify(record));
    }

    const api = new PortableAgentNetClient(
      this.proxyBase('agent-net'),
      signer,
      record.certificate!,
      record.rootPublicKey!,
      {
        assertCurrent,
        sha256: (data) => sha256Base64Url(data),
        verifyCertificate: verifyAgentNetCertificate,
        verifyDelegation: verifyAgentNetDelegation,
        createWebSocket: createProxiedBinarySocket,
        fetch: (input, init) => fetch(input, { ...init, credentials: 'same-origin' }),
        ownerPinnedHttp: window.location.protocol === 'http:',
      },
    );

    this.agentNetApi = api;
    this.agentNetIdentity = identity;
    return { api, identity };
  }

  private ensureAgentNetMemberSingleFlight(
    region: string,
    userId: string,
    generation: number,
  ): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> {
    if (
      this.agentNetApi &&
      this.agentNetIdentity &&
      this.startGeneration === generation &&
      this.agentNetApi.certificate.expiresAt - Date.now() > RENEWAL_MARGIN_MS
    ) {
      return Promise.resolve({ api: this.agentNetApi, identity: this.agentNetIdentity });
    }
    if (this.agentNetMemberInFlight && this.startGeneration === generation) {
      return this.agentNetMemberInFlight;
    }
    const assertCurrent = () => {
      if (
        this.startGeneration !== generation ||
        this.auth.getRegion() !== region ||
        this.auth.getUserId() !== userId
      ) {
        throw new Error('AGENT_NET_OWNER_CHANGED');
      }
    };
    const work = this.ensureAgentNetMember(region, userId, assertCurrent).finally(() => {
      if (this.agentNetMemberInFlight === work) {
        this.agentNetMemberInFlight = null;
      }
    });
    this.agentNetMemberInFlight = work;
    return work;
  }

  async start(opts?: {
    preserveAgentNetRefused?: boolean;
    preserveMediaCache?: boolean;
    preserveAgentNetRevokedIssue?: DeviceLinkConnectionIssue | null;
  }): Promise<void> {
    const userId = this.auth.getUserId();
    if (!userId) return;
    const scope = `${this.auth.getRegion()}:${userId}`;
    if (this.client && this.startedScope === scope) return;
    if (this.startInFlight && this.startedScope === scope) return this.startInFlight;
    const generation = ++this.startGeneration;
    const work = this.startInternal(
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

  /**
   * Rejoins this browser device after it was removed from the official account device list
   * (4410 `device-removed` on primary/compatibility relay, explicit Agent-Net `DEVICE_REVOKED`,
   * or absent from `/api/device-link/devices`).
   * Follows the Desktop/Mobile contract (`docs/dev-rules/protocol-compatibility/agent-net-device-removal.md`):
   * 1. `POST /api/device-link/rejoin` (clears removal record for this token's deviceId; 404 => unsupported).
   * 2. Re-enrolls Agent-Net unconditionally with `rejoin: true` (falls back to Device Link if refused/unavailable
   *    without presenting a revoked cert or issuing a second enrollment attempt on reconnect).
   * 3. Rebuilds only this browser's controller connection with fresh state while preserving media caches.
   * Single-flight: one click issues one round of requests with no automatic retry or polling.
   */
  async rejoinDevice(
    expectedScope?: {
      region: string;
      userId: string;
    },
    opts?: { signal?: AbortSignal },
  ): Promise<{ agentNet: 'rejoined' | 'unavailable' }> {
    if (this.rejoinInFlight) {
      throw Object.assign(new Error('Device rejoin already in progress'), {
        code: 'DEVICE_REJOIN_BUSY',
      });
    }
    const signal = opts?.signal;
    if (signal?.aborted) {
      throw Object.assign(new Error('Device rejoin aborted'), { code: 'ABORTED' });
    }
    const region = this.auth.getRegion();
    const userId = this.auth.getUserId();
    if (!userId) {
      throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
        code: 'UNAUTHORIZED',
        status: 401,
      });
    }
    if (
      expectedScope &&
      (expectedScope.region !== region || expectedScope.userId !== userId)
    ) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
    const startGen = this.startGeneration;
    const assertCurrent = () => {
      if (signal?.aborted) {
        throw Object.assign(new Error('Device rejoin aborted'), { code: 'ABORTED' });
      }
      if (
        this.startGeneration !== startGen ||
        this.auth.getRegion() !== region ||
        this.auth.getUserId() !== userId
      ) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    const run = (async (): Promise<{ agentNet: 'rejoined' | 'unavailable' }> => {
      try {
        await this.officialFetch('device-link', '/api/device-link/rejoin', {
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

      let agentNet: 'rejoined' | 'unavailable' = 'unavailable';
      let keepAgentNetRefused = false;
      let keepAgentNetRevokedIssue: DeviceLinkConnectionIssue | null = null;
      try {
        await this.ensureAgentNetMember(region, userId, assertCurrent, { rejoin: true, signal });
        this.agentNetRefused = false;
        this.agentNetRevokedIssue = null;
        agentNet = 'rejoined';
      } catch (error) {
        assertCurrent();
        const msg = error instanceof Error ? error.message : String(error);
        // Per the rejoin contract (one enrollment attempt per click; never fall back to a
        // locally cached revoked certificate or trigger a second enrollment during reconnect),
        // keep Agent-Net skipped on this restart and retain the device-removed issue so the
        // user can retry (e.g. after 409 CERTIFICATE_NOT_NEWER).
        keepAgentNetRefused = true;
        this.agentNetRefused = true;
        keepAgentNetRevokedIssue = {
          kind: 'device-removed',
          detail: 'agent-net-rejoin-unavailable',
          at: Date.now(),
        };
        this.log('warn', `Agent-Net 重新加入失败（${msg}），先恢复 Device Link 连接`);
        agentNet = 'unavailable';
      }
      assertCurrent();

      this.issue = null;
      this.legacyDeviceRemovedIssue = null;
      this.missingSelfDeviceRemovedIssue = null;
      this.agentNetRevokedIssue = keepAgentNetRevokedIssue;
      this.compatLegacyReachedOnline = false;
      await this.stop({
        preserveMediaCache: true,
        preserveAgentNetRevokedIssue: keepAgentNetRevokedIssue,
      });
      if (this.auth.getRegion() !== region || this.auth.getUserId() !== userId) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
      if (keepAgentNetRefused) {
        this.agentNetRefused = true;
      }
      await this.start({
        preserveAgentNetRefused: keepAgentNetRefused,
        preserveMediaCache: true,
        preserveAgentNetRevokedIssue: keepAgentNetRevokedIssue,
      });
      return { agentNet };
    })();

    this.rejoinInFlight = run;
    try {
      return await run;
    } finally {
      if (this.rejoinInFlight === run) {
        this.rejoinInFlight = null;
      }
    }
  }

  private async startInternal(
    region: string,
    userId: string,
    scope: string,
    generation: number,
    preserveAgentNetRefused = false,
    preserveMediaCache = false,
    preserveAgentNetRevokedIssue: DeviceLinkConnectionIssue | null = null,
  ): Promise<void> {
    await this.stopInternal(false, {
      preserveMediaCache,
      preserveAgentNetRevokedIssue,
    });
    if (this.startGeneration !== generation) return;
    this.startedScope = scope;
    if (!preserveAgentNetRefused) {
      this.agentNetRefused = false;
    }
    if (this.agentNetRefused && !this.agentNetIdentity) {
      // Reload the local Ed25519 signing identity without re-enrolling so Device Link
      // fallback handshakes still carry signed `enabled: false` transport proofs.
      this.agentNetIdentity = this.loadStoredAgentNetIdentity(region, userId);
    }
    this.log('info', `Starting browser E2EE controller (region=${region.toUpperCase()}, deviceId=${this.auth.deviceId.slice(0, 8)}…)`);

    const isCurrent = () =>
      this.startGeneration === generation &&
      this.startedScope === scope &&
      this.auth.getRegion() === region &&
      this.auth.getUserId() === userId;
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('AGENT_NET_OWNER_CHANGED');
    };

    const relayWsUrl = () =>
      this.proxyBase('device-link').replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/api/device-link/ws';

    const relayOptions: DeviceLinkClientOptions = {
      getWsUrl: relayWsUrl,
      getToken: () => this.auth.getAccessToken(),
      getHello: () => ({
        deviceName: this.auth.deviceName,
        platform: 'web',
        app: 'cindy',
        appVersion: APP_VERSION,
        remoteControlEnabled: false,
        busy: false,
        capabilities: [],
      }),
      transferCodec: browserTransferCodec,
      peerResetReadRetry: true,
      peerFailurePolicy: 'isolate-peer',
      timing: { pingIntervalMs: 15_000, getTokenTimeoutMs: AUTH_TOKEN_WAIT_TIMEOUT_MS },
      logger: {
        debug: () => undefined,
        info: (...args) => this.log('info', args.map(String).join(' ')),
        warn: (...args) => this.log('warn', args.map(String).join(' ')),
        error: (...args) => this.log('error', args.map(String).join(' ')),
      },
      createWebSocket: async (url, headers) => {
        const ws = await openProxiedDeviceLinkWebSocket(url, headers);
        return this.guardPlaintextMediaSocket(
          ws,
          () => this.routedClient?.legacyConnection() ?? null,
          isCurrent,
        );
      },
    };

    let encrypted = false;
    let legacyCompatActive = false;
    let previousAgentNetSocket: AgentNetSocket | null = null;
    let savedCompatFallbackContext: { socket: AgentNetSocket; onlinePeers: string[] } | null = null;
    let stoppedLegacyForFallback: ReturnType<RoutedDeviceLinkClient['legacyConnection']> = null;
    const setStoppedLegacyForFallback = (
      value: ReturnType<RoutedDeviceLinkClient['legacyConnection']>,
    ) => {
      stoppedLegacyForFallback = value;
      if (isCurrent()) {
        this.stoppedLegacyForFallback = value;
      }
    };
    let guardedCompatLegacy: ReturnType<RoutedDeviceLinkClient['legacyConnection']> = null;
    const ensureCompatLegacyWatched = (
      compatLegacy: ReturnType<RoutedDeviceLinkClient['legacyConnection']>,
    ) => {
      if (!compatLegacy || guardedCompatLegacy === compatLegacy) return;
      guardedCompatLegacy = compatLegacy;
      if (compatLegacy.getStatus() === 'online') {
        this.compatLegacyReachedOnline = true;
      }
      const origConnectNow = compatLegacy.connectNow.bind(compatLegacy);
      compatLegacy.connectNow = (...args) => {
        if (stoppedLegacyForFallback === compatLegacy) return;
        return origConnectNow(...args);
      };
      const origLegacyOpenLink = compatLegacy.openLink.bind(compatLegacy);
      compatLegacy.openLink = (dst, payload, timeoutMs, options) => {
        const active =
          (payload && typeof payload === 'object'
            ? this.openLinkAttemptByPayload.get(payload)
            : undefined) ?? this.openLinkAttempts.get(dst);
        active?.onFallbackCarrierUsed?.({
          closeLink: compatLegacy.closeLink.bind(compatLegacy),
          isBusyForPeer: (peer) =>
            compatLegacy.getReliableSendQueueDepth(peer) > 0 ||
            compatLegacy.hasPendingRequestsTo(peer),
        });
        return origLegacyOpenLink(dst, payload, timeoutMs, options);
      };
      compatLegacy.onStatusChange((legacyStatus) => {
        if (isCurrent() && legacyStatus === 'online') {
          this.compatLegacyReachedOnline = true;
          const prevIssue = this.effectiveIssue();
          if (this.legacyDeviceRemovedIssue !== null) {
            this.legacyDeviceRemovedIssue = null;
            const nextIssue = this.effectiveIssue();
            if (!this.sameConnectionIssue(prevIssue, nextIssue)) {
              this.emit({ type: 'issue', data: nextIssue });
            }
          }
          this.noteCompatLegacyOnline();
          this.emit({ type: 'compat-legacy-online', data: null });
        }
      });
    };
    let activeFallbackAttempt: { attempt: number; reachedOnline: boolean } | null = null;
    let facade: PeerLinks | null = null;
    let sessionLinks!: AgentNetSessionLinks;
    let agentNetOpenAttempt = 0;
    let adoptingFrom: string | null = null;
    let adopted = false;

    const openAgentNetSocket = async (
      attempt: number,
      openConnEpoch: number,
    ): Promise<AgentNetSocket | null> => {
      const isCurrentAttempt = () =>
        isCurrent() &&
        agentNetOpenAttempt === attempt &&
        routed.getConnectionEpoch() === openConnEpoch;
      if (this.agentNetRefused || !isCurrentAttempt()) return null;
      const assertCurrentAttempt = () => {
        if (!isCurrentAttempt()) throw new Error('AGENT_NET_OWNER_CHANGED');
      };
      try {
        const [{ api, identity }, coreModule] = await Promise.all([
          this.ensureAgentNetMemberSingleFlight(region, userId, generation),
          loadCoreWasmModule(),
        ]);
        assertCurrentAttempt();
        this.resetAgentNetSocketState();
        const socket = await AgentNetSocket.openWithBindings({
          client: api,
          assertCurrent: assertCurrentAttempt,
          userId,
          lanDiscovery: false,
          bindings: {
            verifyCertificate: verifyAgentNetCertificate,
            verifyDelegation: verifyAgentNetDelegation,
            createTransport: (transportOpts) =>
              createBrowserCoreTransport({
                ...transportOpts,
                // A peer that dials us again while we are connected no longer holds that connection
                // (AgentNetSocket adopts the new one in its place): a link-open written to the old one
                // was dropped and never gets a link-accept. A dial the socket refuses changes nothing.
                onIncoming: (channel) => {
                  const deviceId = transportOpts.relayIdOf?.(channel.remoteId);
                  const replacing = deviceId === undefined ? undefined : this.peerConnectionId.get(deviceId);
                  adoptingFrom = deviceId ?? null;
                  adopted = false;
                  try {
                    transportOpts.onIncoming(channel);
                  } finally {
                    adoptingFrom = null;
                  }
                  if (deviceId && replacing !== undefined && adopted && isCurrentAttempt()) {
                    this.noteAgentNetConnectionReplaced(deviceId, replacing);
                  }
                },
                transportPrivateKey: identity.transportPrivateKey,
                coreModule,
                webrtcRuntime: createBrowserAgentNetRtcRuntime({
                  getAccessToken: () => this.auth.getAccessToken(),
                  refreshAccessToken: () => this.auth.refreshAccessToken(),
                  getRegion: () => this.auth.getRegion(),
                }),
                webrtcRole: 'initiator',
                onLog: (level, message) => this.log(level, message),
              }),
          },
          onPathChanged: (deviceId, path) => {
            if (!isCurrentAttempt()) return;
            // Reported synchronously by AgentNetSocket.adopt for each connection it takes, and
            // later when that same channel switches path (relay <-> direct). Only allocate a new
            // connection identity when adopting a new channel, never on in-place path upgrades.
            const isIncomingAdopt = deviceId === adoptingFrom;
            if (isIncomingAdopt) adopted = true;
            if (path) {
              if (this.authenticatedPeerAgentNetMode.get(deviceId) === false) {
                this.authenticatedPeerAgentNetMode.delete(deviceId);
              }
              const wasDisconnected = this.disconnectedAgentNetPeers.delete(deviceId);
              if (isIncomingAdopt || !this.peerConnectionId.has(deviceId)) {
                const newConnectionId = ++this.nextPeerConnectionId;
                this.peerConnectionId.set(deviceId, newConnectionId);
                this.connectedAt.set(deviceId, performance.now());
                this.noteAgentNetChannelAdopted(deviceId, newConnectionId);
                if (wasDisconnected) {
                  this.reopenCachedAgentNetLink(deviceId, 'agent-net-reconnected');
                }
              }
              this.noteAgentNetPeerReady(deviceId);
            } else {
              if (this.peerConnectionId.has(deviceId)) {
                this.disconnectedAgentNetPeers.add(deviceId);
              }
              this.connectedAt.delete(deviceId);
              this.peerConnectionId.delete(deviceId);
              this.noteAgentNetPeerDisconnected(deviceId);
            }
          },
          onDirectory: (directory) => {
            if (!isCurrentAttempt()) return;
            this.noteAgentNetDirectoryUpdated(directory);
          },
          onRelayReplaced: () => {
            if (!isCurrentAttempt()) return;
            routed.setDuplicateIdentityCooldown(true);
            this.agentNetSocket?.setDuplicateIdentityCooldown(true);
            this.log('warn', 'Agent-Net relay connection replaced (4409); slowing reconnect to prevent multi-tab eviction');
          },
          onIdentityRefused: (reason) => {
            if (!isCurrentAttempt()) return false;
            this.agentNetRefused = true;
            if (reason === 'AGENT_NET_CLOSED_4410') {
              const prev = this.effectiveIssue();
              this.agentNetRevokedIssue = {
                kind: 'device-removed',
                detail: 'agent-net-revoked',
                at: Date.now(),
              };
              const next = this.effectiveIssue();
              if (
                (next?.kind ?? null) !== (prev?.kind ?? null) ||
                (next?.detail ?? null) !== (prev?.detail ?? null)
              ) {
                this.emit({ type: 'issue', data: next });
              }
            }
            this.log('warn', `Agent-Net 拒绝此设备 (${reason})，回退到 Device Link Relay`);
            return true;
          },
        });
        if (!isCurrentAttempt()) {
          socket.close();
          return null;
        }
        this.agentNetSocket?.close();
        this.agentNetSocket = socket;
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
                this.suppressAgentNetLinkClosePeers.has(env.dst)
              ) {
                return;
              }
              if (env.kind === 'link-open' && typeof env.dst === 'string') {
                if (this.explicitlyClosedPeers.has(env.dst)) {
                  const closedDst = env.dst;
                  queueMicrotask(() => {
                    if (isCurrentAttempt() && this.explicitlyClosedPeers.has(closedDst)) {
                      this.client?.closeLink(closedDst, 'user', 'outbound');
                    }
                  });
                  return;
                }
                const carrierId = this.peerConnectionId.get(env.dst);
                if ((adoptingFrom === env.dst && !adopted) || carrierId === undefined) {
                  this.noteAgentNetLinkOpenQueued(env.dst);
                } else {
                  this.noteAgentNetLinkOpenWritten(env.dst, carrierId);
                }
              }
            } catch {
              // ignore non-JSON frames
            }
          }
          rawSend(text);
        };
        socket.useSessions({
          laneFor: agentNetSessionLane,
          handlers: (peer) => {
            if (isCurrentAttempt()) {
              this.peerSessionAttachedSeq.set(peer, ++this.agentNetTopologySeq);
            }
            const h = sessionLinks.handlers(peer);
            // Runs after AgentNetSocket commits the session entry so any legacy wait wakes immediately.
            queueMicrotask(() => {
              if (isCurrentAttempt()) this.noteAgentNetPeerReady(peer);
            });
            return h;
          },
        });
        return socket;
      } catch (error) {
        if (!isCurrentAttempt()) return null;
        this.resetAgentNetSocketState();
        const code =
          error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        const msg = error instanceof Error ? error.message : String(error);
        // With `reportRevocation: true`, `DEVICE_REVOKED` confirms removal, whereas
        // `DEVICE_REENROLLMENT_REQUIRES_APPROVAL` can also mean an active registration has
        // different keys; both fall back to Device Link, but only confirmed revocation sets
        // `device-removed`.
        const explicitlyRevoked = code === 'DEVICE_REVOKED' || /\bDEVICE_REVOKED\b/.test(msg);
        if (explicitlyRevoked || /401|403|DEVICE_REENROLLMENT_REQUIRES_APPROVAL/.test(msg)) {
          this.agentNetRefused = true;
        }
        if (explicitlyRevoked) {
          const prev = this.effectiveIssue();
          this.agentNetRevokedIssue = {
            kind: 'device-removed',
            detail: 'agent-net-revoked',
            at: Date.now(),
          };
          const nextIssue = this.effectiveIssue();
          if (
            (nextIssue?.kind ?? null) !== (prev?.kind ?? null) ||
            (nextIssue?.detail ?? null) !== (prev?.detail ?? null)
          ) {
            this.emit({ type: 'issue', data: nextIssue });
          }
        }
        this.log('warn', `Agent-Net 初始化失败（${msg}），回退到官方 Device Link Relay`);
        return null;
      }
    };

    const transportAttestation = (peer: string, requestId: string): unknown => {
      if (!isCurrent() || !this.agentNetIdentity) return undefined;
      return createBrowserTransportModeProof(
        this.agentNetIdentity,
        peer,
        requestId,
        Boolean(this.agentNetSocket && !this.agentNetRefused),
      );
    };

    const verifyPeerTransportAttestation = (peer: string, requestId: string, proof: unknown): boolean => {
      if (!isCurrent()) return false;
      if (!this.isKnownAgentNetPeer(peer)) return true;
      const rootKey = this.agentNetApi?.rootPublicKey;
      const localDeviceId = this.agentNetIdentity?.deviceId ?? this.auth.deviceId;
      const liveCert = this.agentNetSocket?.certificateFor(peer);
      const cert = liveCert ?? this.knownAgentNetPeers.get(peer);
      if (!rootKey || !cert) return false;
      if (!verifyBrowserTransportModeProof(cert, localDeviceId, requestId, proof)) return false;
      const issuedAt = cert.issuedAt;
      // Once a live signed roster omits a known peer, preserve that removal across reconnects
      // until a newer live roster lists the peer again: a historical certificate may only
      // authenticate `enabled: false`, never an `enabled: true` statement.
      const peerListedInCurrentRoster =
        liveCert !== undefined ||
        (this.agentNetRosterOnline === null
          ? !this.removedAgentNetPeers.has(peer)
          : this.agentNetRosterOnline.has(peer));
      if (proof.enabled === true && !peerListedInCurrentRoster) {
        return false;
      }
      if (verifyAgentNetCertificate(rootKey, cert)) {
        this.authenticatedPeerAgentNetMode.set(peer, proof.enabled);
        return true;
      }
      // Expired certificate: accept only a signed "off" statement valid at certificate issue time.
      if (proof.enabled === false && verifyAgentNetCertificate(rootKey, cert, issuedAt)) {
        this.authenticatedPeerAgentNetMode.set(peer, false);
        return true;
      }
      return false;
    };

    const routed = new RoutedDeviceLinkClient(
      {
        ...relayOptions,
        reliablePeerTransport: () => encrypted,
        transportAttestation,
        verifyTransportAttestation: (peer, requestId, proof) => {
          if (encrypted) {
            this.authenticatedPeerAgentNetMode.set(peer, true);
            return true;
          }
          return verifyPeerTransportAttestation(peer, requestId, proof);
        },
        getToken: async () =>
          !this.agentNetRefused &&
          (this.agentNetSocket || this.hasValidCachedAgentNetCertificate(region, userId))
            ? AGENT_NET_NODE_SENTINEL_TOKEN
            : relayOptions.getToken(),
        createWebSocket: async (url, headers) => {
          assertCurrent();
          const attempt = ++agentNetOpenAttempt;
          const openConnEpoch = routed.getConnectionEpoch();
          const assertCurrentOpen = () => {
            if (
              !isCurrent() ||
              agentNetOpenAttempt !== attempt ||
              routed.getConnectionEpoch() !== openConnEpoch
            ) {
              throw new Error('AGENT_NET_OWNER_CHANGED');
            }
          };
          encrypted = false;
          this.primaryEncrypted = false;
          // Preserve the retiring socket only for `useForPeer` / `probeForPeer` compatibility
          // routing while the new Agent-Net socket is opening so legacy-only and signed-off peers
          // stay reachable across reconnects, while peers previously online on Agent-Net still
          // wait for the primary Agent-Net reconnect instead of probing legacy into DEVICE_OFFLINE.
          if (this.agentNetSocket) {
            previousAgentNetSocket = this.agentNetSocket;
            this.previousAgentNetOnlinePeers.clear();
            if (this.agentNetRosterOnline) {
              for (const [peerId, online] of this.agentNetRosterOnline.entries()) {
                if (online) this.previousAgentNetOnlinePeers.add(peerId);
              }
            }
            const knownIds = this.agentNetSocket.knownPeers?.();
            if (Array.isArray(knownIds)) {
              for (const peerId of knownIds) {
                if (typeof peerId === 'string' && this.agentNetSocket.supports?.(peerId)) {
                  this.previousAgentNetOnlinePeers.add(peerId);
                }
              }
            }
            for (const peerId of this.peerConnectionId.keys()) {
              this.previousAgentNetOnlinePeers.add(peerId);
            }
            for (const peerId of this.previousAgentNetOnlinePeers) {
              if (this.authenticatedPeerAgentNetMode.get(peerId) === false) {
                this.authenticatedPeerAgentNetMode.delete(peerId);
              }
            }
          }
          this.resetAgentNetSocketState({ closeSocket: true });
          const socket = await openAgentNetSocket(attempt, openConnEpoch);
          if (socket) {
            previousAgentNetSocket = null;
            this.previousAgentNetOnlinePeers.clear();
            savedCompatFallbackContext = null;
            activeFallbackAttempt = null;
            legacyCompatActive = true;
            // If an earlier fallback stopped the compatibility legacy socket and then failed before
            // `hello-ack` (so RoutedDeviceLinkClient never reconciled `legacyRunning` to false),
            // restart that stopped compatibility socket now that Agent-Net has recovered.
            if (stoppedLegacyForFallback) {
              const strandedLegacy = stoppedLegacyForFallback;
              setStoppedLegacyForFallback(null);
              if (routed.legacyConnection() === strandedLegacy) {
                strandedLegacy.start();
              }
            }
            encrypted = true;
            this.primaryEncrypted = true;
            this.log('info', '已通过浏览器 WASM Agent-Net 建立端到端加密通道');
            return socket;
          }
          // Recheck active account/region scope, primary connection epoch, and open attempt before
          // acquiring a token or opening legacy relay so a superseded attempt cannot mix
          // credentials, stop a healthy compatibility socket, or open a stray fallback socket.
          assertCurrentOpen();
          // When getToken() optimistically bypassed OAuth refresh for Agent-Net, fetch a real
          // Bearer token with a bounded timeout before falling back to Device Link Relay.
          let fallbackHeaders = headers;
          const authHeader = headers?.authorization ?? headers?.Authorization;
          if (authHeader === `Bearer ${AGENT_NET_NODE_SENTINEL_TOKEN}`) {
            let tokenTimer: ReturnType<typeof setTimeout> | null = null;
            const realToken = await Promise.race([
              relayOptions.getToken(),
              new Promise<null>((resolve) => {
                tokenTimer = setTimeout(() => resolve(null), LEGACY_FALLBACK_TOKEN_TIMEOUT_MS);
              }),
            ]).finally(() => {
              if (tokenTimer !== null) clearTimeout(tokenTimer);
            });
            assertCurrentOpen();
            if (!realToken) {
              throw new Error('AUTH_TOKEN_UNAVAILABLE');
            }
            fallbackHeaders = { ...headers, authorization: `Bearer ${realToken}` };
          }
          assertCurrentOpen();
          // Keep any healthy compatibility legacy relay online through `/proxy/ws-ticket`
          // acquisition; only recheck attempt/epoch and stop it synchronously immediately before
          // opening the replacement WebSocket (avoiding both premature cutoffs on slow/failed
          // ticket fetches and self-inflicted 4409 evictions). If the fallback socket itself fails
          // before `hello-ack`, immediately restore the compatibility client so legacy-only runners
          // stay reachable across backoff/retries.
          if (previousAgentNetSocket) {
            savedCompatFallbackContext = {
              socket: previousAgentNetSocket,
              onlinePeers: [...this.previousAgentNetOnlinePeers],
            };
          }
          const fallbackAttemptState = { attempt, reachedOnline: false };
          activeFallbackAttempt = fallbackAttemptState;
          const restoreCompatLegacyIfFallbackFailed = () => {
            if (
              !isCurrent() ||
              this.agentNetRefused ||
              this.issue?.kind === 'device-removed' ||
              this.legacyDeviceRemovedIssue?.kind === 'device-removed' ||
              agentNetOpenAttempt !== attempt ||
              fallbackAttemptState.reachedOnline ||
              this.status === 'online'
            ) {
              return;
            }
            const stranded = stoppedLegacyForFallback;
            if (!stranded || routed.legacyConnection() !== stranded) return;
            setStoppedLegacyForFallback(null);
            legacyCompatActive = true;
            if (!this.agentNetSocket && savedCompatFallbackContext) {
              previousAgentNetSocket = savedCompatFallbackContext.socket;
              this.previousAgentNetOnlinePeers.clear();
              for (const peerId of savedCompatFallbackContext.onlinePeers) {
                this.previousAgentNetOnlinePeers.add(peerId);
              }
            }
            stranded.start();
          };
          let fallbackWs: Awaited<ReturnType<typeof openProxiedDeviceLinkWebSocket>>;
          try {
            fallbackWs = await openProxiedDeviceLinkWebSocket(url, fallbackHeaders, {
              beforeOpen: () => {
                assertCurrentOpen();
                previousAgentNetSocket = null;
                this.previousAgentNetOnlinePeers.clear();
                legacyCompatActive = false;
                const compatLegacy = routed.legacyConnection();
                if (compatLegacy) {
                  ensureCompatLegacyWatched(compatLegacy);
                  this.handingOffCompatLegacyToFallback = true;
                  try {
                    compatLegacy.stop();
                  } finally {
                    this.handingOffCompatLegacyToFallback = false;
                  }
                  setStoppedLegacyForFallback(compatLegacy);
                }
              },
            });
          } catch (fallbackError) {
            restoreCompatLegacyIfFallbackFailed();
            throw fallbackError;
          }
          if (stoppedLegacyForFallback) {
            fallbackWs.on('close', (code?: unknown) => {
              if (code === 4410) {
                if (isCurrent() && agentNetOpenAttempt === attempt && !fallbackAttemptState.reachedOnline) {
                  setStoppedLegacyForFallback(null);
                  savedCompatFallbackContext = null;
                }
                return;
              }
              restoreCompatLegacyIfFallbackFailed();
            });
          }
          return this.guardPlaintextMediaSocket(fallbackWs, () => routed, isCurrent);
        },
      },
      undefined,
      {
        active: () =>
          (legacyCompatActive || (stoppedLegacyForFallback !== null && routed.getStatus() !== 'online')) &&
          !this.agentNetRefused,
        useForPeer: (peer) => (this.agentNetSocket ?? previousAgentNetSocket)?.knowsPeer(peer) === false,
        probeForPeer: (peer) => {
          const socket = this.agentNetSocket ?? previousAgentNetSocket;
          if (!socket?.knowsPeer(peer)) return false;
          if (this.agentNetSocket) return !this.agentNetSocket.supports(peer);
          return !this.previousAgentNetOnlinePeers.has(peer);
        },
        primaryCapability: 'agent-net-node-v2',
        prefersPrimary: (payload) => {
          const value = payload as { capabilities?: string[]; transportAttestation?: { enabled?: unknown } } | null;
          const mode = value?.transportAttestation?.enabled;
          return typeof mode === 'boolean' ? mode : value?.capabilities?.includes('agent-net-node-v2') === true;
        },
        openOnPrimary: async (peer, payload, timeoutMs, primary): Promise<LinkAcceptPayload> => {
          const active =
            (payload && typeof payload === 'object'
              ? this.openLinkAttemptByPayload.get(payload)
              : undefined) ?? this.openLinkAttempts.get(peer);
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
          const graceMs = this.agentNetSocket?.pathTo(peer) === 'relay' ? 4_000 : 3_000;
          const waitUntil = performance.now() + graceMs;
          while (!sessionLinks.available(peer)) {
            const remaining = assertOpenEligible();
            if (active?.isInSessionRecovery?.() && !this.peerConnectionId.has(peer)) break;
            if (this.connectedAt.has(peer) && sessionLinks.sessionPendingMs(peer) === 0) break;
            const waitLeft = Math.min(
              waitUntil - performance.now(),
              remaining ?? Number.POSITIVE_INFINITY,
            );
            if (waitLeft <= 0) break;
            await sessionLinks.awaitSession(peer, Math.min(100, waitLeft));
          }
          const finalRemaining = assertOpenEligible();
          if (sessionLinks.available(peer)) {
            return sessionLinks.openLink(peer, payload, finalRemaining);
          }
          if (
            active?.isInSessionRecovery?.() &&
            (!this.peerConnectionId.has(peer) || sessionLinks.hasPendingRequestsTo(peer))
          ) {
            // Do not promote to raw Agent-Net Device Link while disconnected (which would trigger
            // an immediate AgentNetSocket.route() -> dial() bypassing scheduled per-peer redial
            // backoff) or while a resumable session write is awaiting reopen (which would call
            // noteDeviceLinkLink() and clear recovery state). Return DEVICE_OFFLINE so
            // openLinkAcrossReplacedConnections returns to passive recovery.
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
        },
        options: {
          ...relayOptions,
          transportCapabilities: () => (this.agentNetSocket && !this.agentNetRefused ? ['agent-net-node-v2'] : []),
          transportAttestation,
          verifyTransportAttestation: verifyPeerTransportAttestation,
        },
      },
    );

    sessionLinks = new AgentNetSessionLinks({
      session: (peer) =>
        this.explicitlyClosedPeers.has(peer) ? null : this.agentNetSocket?.session(peer) ?? null,
      connectionEpoch: (peer): number => (facade ?? routed).connectionFor(peer).getConnectionEpoch(),
      selfDeviceId: (): string | null => routed.getSelfDeviceId(),
      transferCodec: browserTransferCodec,
      path: (peer) => this.agentNetSocket?.pathTo(peer) ?? null,
      rttMs: (peer) => this.agentNetSocket?.peerSnapshot(peer)?.rttMs ?? null,
      onRelayStall: (peer) => this.agentNetSocket?.relayStalled(peer),
      connectedAt: (peer) => this.connectedAt.get(peer) ?? null,
      connect: (peer) => this.agentNetSocket?.connectSession(peer) ?? Promise.resolve(false),
      agentNetPeer: (peer) => {
        if (!this.agentNetSocket || !this.agentNetSocket.knowsPeer(peer)) return null;
        return this.agentNetSocket.canConnectSession(peer) ? 'online' : 'offline';
      },
      reopenLink: (deviceId) => {
        if (!isCurrent()) return;
        // Reuse an in-flight ensureLink() (e.g. a caller whose connectSession() just brought up
        // this new session) instead of bumping peerLinkEpochs and aborting the waiting invoke;
        // arm deferred reopen for this specific session so saved topics still restore if that
        // attempt settles with failure without having already tried this session.
        if (this.openingLinks.has(deviceId)) {
          const liveSession = this.agentNetSocket?.session?.(deviceId) ?? null;
          if (liveSession !== null) {
            this.deferredSessionReopenTargets.set(deviceId, {
              session: liveSession,
              forceRetrySameSession: false,
            });
          }
          return;
        }
        this.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
      },
      log: {
        debug: () => undefined,
        info: (msg, ...rest) => this.log('info', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
        warn: (msg, ...rest) => this.log('warn', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
        error: (msg, ...rest) => this.log('error', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
      },
    });

    const rawSessionOpenLink = sessionLinks.openLink.bind(sessionLinks);
    sessionLinks.openLink = (peer, payload, timeoutMs) => {
      const active =
        (payload && typeof payload === 'object'
          ? this.openLinkAttemptByPayload.get(payload)
          : undefined) ?? this.openLinkAttempts.get(peer);
      if (active && !active.isCurrentAttempt()) {
        return Promise.reject(
          Object.assign(new Error('Control link attempt superseded or closed'), {
            code: 'LINK_NOT_OPEN',
          }),
        );
      }
      const selectedSession = this.agentNetSocket?.session?.(peer) ?? null;
      if (selectedSession !== null) {
        active?.onSessionTried?.(selectedSession);
      }
      return rawSessionOpenLink(peer, payload, timeoutMs);
    };

    const rawRoutedInvoke = routed.invoke.bind(routed);
    routed.invoke = (dst, payload, timeoutMs, options) => {
      const checkCarrier = this.carrierPreSendByPayload.get(payload);
      if (!checkCarrier) {
        return rawRoutedInvoke(dst, payload, timeoutMs, options);
      }
      // Capture the exact DeviceLinkClient carrier that `RoutedDeviceLinkClient.invoke`
      // synchronously delegates to so queued retries/writes validate their own transport even
      // if `routed.connectionFor(dst)` later switches to another route.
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
      const checkCarrier = this.carrierPreSendByPayload.get(payload);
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

    facade = routeSessionPeers(routed, sessionLinks, { debug: () => undefined });
    this.carrierWrappedClients.add(facade);

    facade.onStatusChange((status) => {
      const prevStatus = this.status;
      this.status = status;
      if (status === 'online') {
        if (activeFallbackAttempt) activeFallbackAttempt.reachedOnline = true;
        setStoppedLegacyForFallback(null);
        savedCompatFallbackContext = null;
        ensureCompatLegacyWatched(routed.legacyConnection());
      }
      this.log('info', `连接状态变更：${status}${this.primaryEncrypted ? ' (Agent-Net E2EE)' : ''}`);
      if (status !== 'online') {
        this.statusOnlineEpoch += 1;
        this.invalidateAllPeerLinks({ preserveTopics: false });
        // Clear cached presence and directory snapshot on disconnect so stale snapshots never survive reconnect.
        this.presenceById.clear();
        this.remoteControlDisabledPeers.clear();
        this.lastDirectorySnapshot = null;
        this.lastDirectoryCompletedSeq = 0;
      } else if (prevStatus !== 'online') {
        // A freshly established connection supersedes any earlier suspension or freeze detection,
        // while still advancing `suspendWakeEpoch` if suspension evidence was pending so pre-sleep
        // in-flight syncs that reject on wake are classified as suspend-interrupted.
        this.consumePendingSuspendEvidence(Date.now());
      }
      this.emit({ type: 'status', data: this.getStatusSnapshot() });
    });

    facade.onPeerTransportReset(({ deviceId }) => {
      if (!isCurrent()) return;
      this.recoverPeerLink(deviceId, 'peer-transport-reset', { reopen: true });
    });

    facade.onReliableFrameBeforeLink((deviceId) => {
      if (!isCurrent()) return false;
      if (this.isPeerOutboundExplicitlyClosed(deviceId)) {
        return false;
      }
      if (this.openingLinks.has(deviceId)) {
        return true;
      }
      const hasActiveLinkIntent =
        this.linkedDevices.has(deviceId) || (this.rehydrateTopics.get(deviceId)?.size ?? 0) > 0;
      if (!hasActiveLinkIntent) {
        return false;
      }
      this.recoverPeerLink(deviceId, 'reliable-frame-before-link', { reopen: true });
      return true;
    });

    facade.onConnectionIssue((issue) => {
      if (!isCurrent()) return;
      const normalized = this.normalizeConnectionIssue(issue, 'primary');
      this.issue = normalized;
      if (normalized) {
        this.log(
          'warn',
          `Connection issue: ${normalized.kind}${normalized.detail ? ` (${normalized.detail})` : ''}`,
        );
        if (normalized.kind === 'auth-failed') {
          void this.auth.refreshAccessToken();
        }
      }
      this.emit({ type: 'issue', data: this.effectiveIssue() });
    });

    routed.onLegacyConnectionIssue((issue) => {
      if (!isCurrent()) return;
      const prevIssue = this.effectiveIssue();
      const normalized = this.normalizeConnectionIssue(issue, 'legacy');
      if (normalized?.kind === 'device-removed') {
        this.legacyDeviceRemovedIssue = normalized;
      } else if (normalized === null) {
        this.legacyDeviceRemovedIssue = null;
      }
      if (normalized) {
        this.log(
          'warn',
          `Relay fallback issue: ${normalized.kind}${normalized.detail ? ` (${normalized.detail})` : ''}`,
        );
        if (normalized.kind === 'auth-failed') {
          void this.auth.refreshAccessToken();
        }
      }
      const nextIssue = this.effectiveIssue();
      if (!this.sameConnectionIssue(prevIssue, nextIssue)) {
        this.emit({ type: 'issue', data: nextIssue });
      }
    });

    routed.onReplaced(() => {
      if (!isCurrent()) return;
      routed.setDuplicateIdentityCooldown(true);
      this.agentNetSocket?.setDuplicateIdentityCooldown(true);
      this.log('warn', 'Device-Link connection replaced (4409); slowing reconnect to avoid duplicate-session conflict');
    });

    facade.onPresenceChanged((snap) => {
      if (snap.deviceId === this.auth.deviceId) return;
      if (snap.online === true) {
        if (snap.remoteControlEnabled === false) {
          this.remoteControlDisabledPeers.add(snap.deviceId);
        } else {
          this.remoteControlDisabledPeers.delete(snap.deviceId);
        }
        this.noteAgentNetPeerReady(snap.deviceId);
      }
      const prev = this.presenceById.get(snap.deviceId)?.snap;
      const prevConnectable = Boolean(prev?.online && prev?.remoteControlEnabled);
      const nextConnectable = Boolean(snap.online && snap.remoteControlEnabled);
      const prevSeenAt = this.latestSeenAtByDevice.get(snap.deviceId) ?? 0;
      const snapSeenAt = normalizeLastSeenAt(snap.lastSeenAt);
      const disconnectFloor = prev?.online && !snap.online ? Date.now() : 0;
      const monotonicLastSeenAt = Math.max(prevSeenAt, snapSeenAt, disconnectFloor);
      if (monotonicLastSeenAt > 0) {
        this.latestSeenAtByDevice.set(snap.deviceId, monotonicLastSeenAt);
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
        prev.deviceName !== normalizedSnap.deviceName;
      this.presenceById.set(snap.deviceId, { snap: normalizedSnap, epoch: ++this.presenceEpoch });
      if (!normalizedSnap.online) {
        const legacyConn = this.routedClient?.legacyConnection?.() ?? null;
        const routedOnLegacy =
          Boolean(legacyConn && this.routedClient?.connectionFor(normalizedSnap.deviceId) === legacyConn);
        const isTransientAgentNetChannelDrop =
          (this.peerConnectionId.has(normalizedSnap.deviceId) ||
            this.disconnectedAgentNetPeers.has(normalizedSnap.deviceId)) &&
          Boolean(
            this.agentNetSocket?.canConnectSession?.(normalizedSnap.deviceId) ||
              this.agentNetSocket?.supports?.(normalizedSnap.deviceId),
          ) &&
          (!routedOnLegacy || Boolean(this.sessionLinks?.knowsOutbound(normalizedSnap.deviceId)));
        if (isTransientAgentNetChannelDrop || this.handingOffCompatLegacyToFallback) {
          // `AgentNetSocket` emits offline presence right before `onPathChanged(deviceId, null)`
          // (and may emit again if an intermediate redial fails while the peer stays online in the
          // directory), and `RoutedDeviceLinkClient` emits synthetic offline presence when we
          // intentionally stop the compatibility relay for a primary fallback handoff. Keep an
          // in-flight `ensureLink` alive so it can move to the replacement channel/relay within
          // the original budget, and preserve topics for cached links to rehydrate.
          if (!this.openingLinks.has(normalizedSnap.deviceId)) {
            this.invalidatePeerLink(normalizedSnap.deviceId, { preserveTopics: true });
          }
        } else {
          this.disconnectedAgentNetPeers.delete(normalizedSnap.deviceId);
          // `AgentNetSocket.dialOnline()` emits synthetic offline presence after an initial dial
          // timeout even while the peer remains online in the Agent-Net directory. Only tag the
          // invalidation as `device-offline` when the peer is confirmed offline (or not routed on
          // an online Agent-Net directory entry), so an initial dial failure is not misreported as
          // an offline runner.
          const isConfirmedOffline =
            !this.agentNetSocket ||
            this.agentNetRefused ||
            !this.agentNetSocket.knowsPeer(normalizedSnap.deviceId) ||
            routedOnLegacy ||
            this.isAgentNetRosterConfirmedOffline(normalizedSnap.deviceId) ||
            !this.agentNetSocket.supports?.(normalizedSnap.deviceId);
          this.invalidatePeerLink(normalizedSnap.deviceId, {
            preserveTopics: false,
            ...(isConfirmedOffline ? { closeReason: 'device-offline' } : {}),
          });
        }
      } else if (!normalizedSnap.remoteControlEnabled) {
        this.notePeerRemoteDisabled(normalizedSnap.deviceId);
      }
      if (!changed) return;
      this.emit({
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
        this.peerConnectionId.has(normalizedSnap.deviceId) &&
        !this.linkedDevices.has(normalizedSnap.deviceId)
      ) {
        if (
          this.sessionLinks?.available(normalizedSnap.deviceId) &&
          this.hasRecoveryIntent(normalizedSnap.deviceId)
        ) {
          if (this.openingLinks.has(normalizedSnap.deviceId)) {
            const liveSession = this.agentNetSocket?.session?.(normalizedSnap.deviceId) ?? null;
            if (liveSession !== null) {
              // Presence just flipped from non-connectable (e.g. remote-disabled or offline) to
              // connectable while an earlier attempt is still unwinding in `openingLinks`: allow
              // deferred reopen on this same session even if the previous attempt already tried it.
              this.deferredSessionReopenTargets.set(normalizedSnap.deviceId, {
                session: liveSession,
                forceRetrySameSession: true,
              });
            }
          } else {
            // If the replacement Agent-Net session attached while `presenceById` still held the
            // transient offline snapshot, `sessionLinks.reopenLink` skipped reopening. Complete the
            // deferred reopen/rehydration now that connectable presence arrived on the new session.
            this.recoverPeerLink(normalizedSnap.deviceId, 'session-reopen', { reopen: true });
          }
        } else {
          // When a transient Agent-Net channel drop emitted offline presence before `onPathChanged(null)`,
          // `reopenCachedAgentNetLink` at path adoption waited for fresh connectable presence so we
          // never send a stray link-open if the peer disabled remote control while disconnected.
          // Skip when the replacement channel already established a fresh link before presence arrived.
          this.reopenCachedAgentNetLink(normalizedSnap.deviceId, 'agent-net-reconnected');
        }
      }
    });

    facade.onFrame((env: Envelope) => {
      if (env.kind === 'push' && env.src) {
        this.handleInboundPush(env.src, env.payload as PushPayload | undefined);
      } else if (env.kind === 'link-close' && env.src) {
        const reason = (env.payload as { reason?: unknown } | undefined)?.reason;
        const isTransient = reason === 'transport-timeout';
        const isToggleOff = reason === 'toggle-off';
        if (isTransient && this.openingLinks.has(env.src)) {
          // A fresh link-open is already in flight: if it is still awaiting routing/sessionWait,
          // coalesce silently; if it was already dispatched (and may have been lost), wake it to
          // re-send in-place within the same ensureLink promise and deadline.
          this.emit({ type: 'link-closed', data: { deviceId: env.src, payload: env.payload } });
          this.noteAgentNetTransientLinkClose(env.src);
          return;
        }
        if (isToggleOff) {
          this.deferredSessionReopenTargets.delete(env.src);
        }
        const hadLink = this.invalidatePeerLink(env.src, {
          preserveTopics: isTransient || isToggleOff,
          ...(typeof reason === 'string' ? { closeReason: reason } : {}),
        });
        this.emit({ type: 'link-closed', data: { deviceId: env.src, payload: env.payload } });
        if (isTransient && (hadLink || this.hasRecoveryIntent(env.src))) {
          this.reopenPeerLinkIfEligible(env.src, 'link-close:transport-timeout');
        }
      }
    });

    this.routedClient = routed;
    this.sessionLinks = sessionLinks;
    this.client = facade;
    facade.start();
    ensureCompatLegacyWatched(routed.legacyConnection());
    this.installLifecycleListeners();
  }

  private startSuspendWatch(): void {
    if (this.lastSuspendTickAt === null) {
      this.lastSuspendTickAt = Date.now();
      this.wasHiddenSinceLastTick =
        typeof document !== 'undefined' && document.visibilityState === 'hidden';
    }
    if (this.suspendWatchTimer !== null) return;
    // While the tab is alive (visible or hidden on desktop), timers still fire every ~5s so
    // wall-clock gap stays small. When iOS Safari / OS sleep freezes JS timers, wall time jumps
    // past FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS, giving direct evidence of suspension even when
    // the tab stayed visible and `visibilitychange` never fires on wake.
    this.suspendWatchTimer = setInterval(() => {
      const now = Date.now();
      const gap = this.lastSuspendTickAt !== null ? now - this.lastSuspendTickAt : 0;
      this.lastSuspendTickAt = now;
      const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      this.wasHiddenSinceLastTick = isHidden;
      if (gap >= FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS) {
        if (isHidden) {
          this.detectedSuspendWhileHidden = true;
          this.pendingHiddenRelayProbe = true;
          if (gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS) {
            this.suspendWakeEpoch += 1;
          }
        } else {
          this.handleVisibleSuspendWake(gap);
        }
      } else if (!isHidden && gap >= VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS) {
        // A visible 5s timer stalled past 10s (short OS sleep under the 12s invoke timeout):
        // mark the suspend epoch without tearing down healthy sockets below the 20s restart bar.
        this.suspendWakeEpoch += 1;
      }
    }, HIDDEN_SUSPEND_CHECK_INTERVAL_MS);
  }

  private clearSuspendWatch(): void {
    if (this.suspendWatchTimer !== null) {
      clearInterval(this.suspendWatchTimer);
      this.suspendWatchTimer = null;
    }
    this.lastSuspendTickAt = null;
    this.wasHiddenSinceLastTick = false;
    this.detectedSuspendWhileHidden = false;
    this.pendingHiddenRelayProbe = false;
  }

  private checkSuspendWakeBeforeTraffic(skipReopenDeviceId?: string): void {
    if (this.suspendWatchTimer === null) return;
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const now = Date.now();
    const gap = this.lastSuspendTickAt !== null ? Math.max(0, now - this.lastSuspendTickAt) : 0;

    if (isHidden) {
      if (gap >= FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS) {
        this.detectedSuspendWhileHidden = true;
        this.pendingHiddenRelayProbe = true;
        if (gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS) {
          this.suspendWakeEpoch += 1;
        }
        this.lastSuspendTickAt = now;
      }
      if (!this.pendingHiddenRelayProbe) {
        return;
      }
      // Consume the one-shot probe trigger so one earlier timer gap (e.g. Chrome 1/min background
      // throttling) does not cause recurring probes while timers are firing normally again. Keep
      // `detectedSuspendWhileHidden` / `wasFrozen` intact for foreground return without tearing
      // down a healthy shared relay or canceling unrelated in-flight peer link opens.
      this.pendingHiddenRelayProbe = false;
      if (now - this.lastHiddenProbeAt < HIDDEN_RELAY_PROBE_DEDUP_MS) {
        return;
      }
      const client = this.client;
      if (client && client.getStatus() === 'online') {
        this.lastHiddenProbeAt = now;
        // Probe only the Agent-Net relay uplink (which has no keepalive heartbeat and does not
        // put DeviceLinkClient into a probe window that rejects background invokes with BACKPRESSURE).
        this.nudgeAgentNetSocket({
          wakeDisconnectedRelay: false,
          networkChanged: false,
          probeRelay: true,
        });
      }
      return;
    }

    if (!this.wasFrozen && gap < FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS) {
      if (gap >= VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS) {
        this.lastSuspendTickAt = now;
        this.suspendWakeEpoch += 1;
      }
      return;
    }
    this.lastSuspendTickAt = now;
    this.handleVisibleSuspendWake(gap, skipReopenDeviceId);
  }

  private installLifecycleListeners(): void {
    this.disposeLifecycleListeners();
    const win =
      typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null;
    const doc =
      typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null;
    if (!win && !doc) return;

    this.startSuspendWatch();
    this.wasOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

    const onVisibilityChange = () => {
      if (!doc) return;
      if (doc.visibilityState === 'hidden') {
        this.wasHiddenSinceLastTick = true;
        this.startSuspendWatch();
        return;
      }
      if (doc.visibilityState === 'visible') {
        this.handleForegroundResume({ source: 'visibility', persisted: false });
      }
    };
    const onFreeze = () => {
      this.wasFrozen = true;
      this.pendingHiddenRelayProbe = true;
      this.suspendWakeEpoch += 1;
      this.startSuspendWatch();
    };
    const onPageHide = () => {
      this.startSuspendWatch();
    };
    const onPageShow = (event: Event) => {
      if (!(event as { persisted?: unknown } | undefined)?.persisted) return;
      this.handleForegroundResume({ source: 'pageshow', persisted: true });
    };
    const onOffline = () => {
      this.wasOffline = true;
    };
    const onOnline = () => {
      this.handleNetworkOnline();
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

    this.lifecycleListenersDispose = () => {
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

  private disposeLifecycleListeners(): void {
    if (this.lifecycleListenersDispose) {
      this.lifecycleListenersDispose();
      this.lifecycleListenersDispose = null;
    }
    this.clearSuspendWatch();
    this.wasFrozen = false;
    this.wasOffline = false;
    this.lastForegroundRestartAt = 0;
    this.lastForegroundResumeAt = 0;
    this.lastHiddenProbeAt = 0;
  }

  private nudgeAgentNetSocket(opts: { wakeDisconnectedRelay: boolean; networkChanged: boolean; probeRelay: boolean }): void {
    const socket = this.agentNetSocket;
    if (!socket || this.agentNetRefused) return;
    // Only reset WebRTC retry backoff when the network actually changed, or wake a disconnected
    // Agent-Net relay uplink on explicit foreground return / confirmed offline->online recovery.
    if (opts.networkChanged || (opts.wakeDisconnectedRelay && !socket.relayConnected())) {
      socket.networkChanged();
    }
    if (opts.probeRelay) {
      socket.relayStalled();
    }
  }

  private bumpPeerLinkEpoch(deviceId: string): number {
    const next = (this.peerLinkEpochs.get(deviceId) ?? 0) + 1;
    this.peerLinkEpochs.set(deviceId, next);
    return next;
  }

  private preserveKnownAgentNetPeersFromSocket(socket: AgentNetSocket | null): void {
    if (!socket) return;
    const known = socket.knownPeers?.();
    if (Array.isArray(known)) {
      for (const id of known) {
        if (typeof id !== 'string') continue;
        this.knownAgentNetPeerIds.add(id);
        const cert = socket.certificateFor?.(id);
        if (cert) this.knownAgentNetPeers.set(id, cert);
      }
    }
  }

  private resetAgentNetSocketState(opts?: { closeSocket?: boolean }): void {
    if (opts?.closeSocket) {
      const previousSocket = this.agentNetSocket;
      this.preserveKnownAgentNetPeersFromSocket(previousSocket);
      this.agentNetSocket = null;
      previousSocket?.close();
    }
    if (this.agentNetRosterOnline !== null) {
      for (const id of this.knownAgentNetPeerIds) {
        if (!this.agentNetRosterOnline.has(id)) {
          this.removedAgentNetPeers.add(id);
        }
      }
      for (const id of this.knownAgentNetPeers.keys()) {
        if (!this.agentNetRosterOnline.has(id)) {
          this.removedAgentNetPeers.add(id);
        }
      }
    }
    this.agentNetRosterOnline = null;
    this.connectedAt.clear();
    this.peerConnectionId.clear();
    this.disconnectedAgentNetPeers.clear();
    this.peerSessionAttachedSeq.clear();
    this.peerDirectoryOfflineSeq.clear();
    this.abandonedSessionOpenRevision.clear();
    this.suppressAgentNetLinkClosePeers.clear();
    this.deferredSessionReopenTargets.clear();
    this.deferredDirectoryReopenPeers.clear();
    this.remoteDisabledClosedPeers.clear();
  }

  private invalidatePeerLink(
    deviceId: string,
    opts: { preserveTopics: boolean; closeReason?: string },
  ): boolean {
    const existing = this.linkedDevices.get(deviceId);
    const pendingTopics = this.pendingSubscribes.get(deviceId);
    const hadLink = Boolean(existing || this.openingLinks.has(deviceId));
    if (opts.preserveTopics) {
      const hasTopics = Boolean((existing && existing.topics.size > 0) || (pendingTopics && pendingTopics.size > 0));
      if (hasTopics) {
        let saved = this.rehydrateTopics.get(deviceId);
        if (!saved) {
          saved = new Set();
          this.rehydrateTopics.set(deviceId, saved);
        }
        if (existing) {
          for (const topic of existing.topics) saved.add(topic);
        }
        if (pendingTopics) {
          for (const topic of pendingTopics.keys()) saved.add(topic);
        }
      }
    } else {
      this.rehydrateTopics.delete(deviceId);
      this.remoteDisabledClosedPeers.delete(deviceId);
      this.deferredSessionReopenTargets.delete(deviceId);
      this.deferredDirectoryReopenPeers.delete(deviceId);
    }
    this.bumpPeerLinkEpoch(deviceId);
    this.linkedDevices.delete(deviceId);
    this.openingLinks.delete(deviceId);
    this.pendingSubscribes.delete(deviceId);
    this.notePeerLinkInvalidated(deviceId, opts.closeReason);
    return hadLink;
  }

  private invalidateAllPeerLinks(opts: { preserveTopics: boolean; reason?: string }): string[] {
    const deviceIds = new Set<string>([
      ...this.linkedDevices.keys(),
      ...this.openingLinks.keys(),
      ...this.pendingSubscribes.keys(),
    ]);
    if (!opts.preserveTopics) {
      this.rehydrateTopics.clear();
      this.remoteDisabledClosedPeers.clear();
      this.deferredSessionReopenTargets.clear();
    this.deferredDirectoryReopenPeers.clear();
    }
    const invalidated: string[] = [];
    for (const deviceId of deviceIds) {
      if (this.invalidatePeerLink(deviceId, { preserveTopics: opts.preserveTopics })) {
        invalidated.push(deviceId);
      }
    }
    if (opts.reason && invalidated.length > 0) {
      this.log(
        'info',
        `Invalidated ${invalidated.length} cached Agent-Net peer link(s) for ${opts.reason} recovery`,
      );
    }
    return invalidated;
  }

  private isPeerOutboundExplicitlyClosed(deviceId: string): boolean {
    if (this.explicitlyClosedPeers.has(deviceId)) return true;
    if (this.remoteDisabledClosedPeers.has(deviceId)) return false;
    return Boolean(this.client?.isOutboundExplicitlyClosed?.(deviceId));
  }

  private isAgentNetRosterConfirmedOffline(deviceId: string): boolean {
    return this.agentNetRosterOnline !== null && this.agentNetRosterOnline.get(deviceId) !== true;
  }

  private reopenPeerLinkIfEligible(deviceId: string, reason: string): void {
    const client = this.client;
    if (!client || client.getStatus() !== 'online') return;
    if (this.isPeerOutboundExplicitlyClosed(deviceId)) return;
    const presence = this.presenceById.get(deviceId)?.snap;
    if (presence && (!presence.online || !presence.remoteControlEnabled)) return;
    this.log('info', `Re-opening peer link ${deviceId.slice(0, 8)}… (${reason})`);
    void this.ensureLink(deviceId, { autoRecovery: true }).catch(() => undefined);
  }

  private hasRecoveryIntent(deviceId: string): boolean {
    return (
      (this.rehydrateTopics.get(deviceId)?.size ?? 0) > 0 ||
      Boolean(this.sessionLinks?.hasPendingRequestsTo(deviceId))
    );
  }

  private recoverPeerLink(deviceId: string, reason: string, opts?: { reopen?: boolean }): void {
    const hadLink = this.invalidatePeerLink(deviceId, { preserveTopics: true });
    if (!opts?.reopen) return;
    if (!hadLink && !this.hasRecoveryIntent(deviceId)) return;
    this.reopenPeerLinkIfEligible(deviceId, reason);
  }

  private notifyAgentNetRelayStalledIfApplicable(deviceId: string): void {
    if (!this.primaryEncrypted || !this.agentNetSocket || this.agentNetRefused) return;
    const legacy = this.routedClient?.legacyConnection?.() ?? null;
    if (legacy && this.routedClient?.connectionFor(deviceId) === legacy) return;
    if (this.sessionLinks?.ownsOutbound(deviceId)) return;
    this.agentNetSocket.relayStalled(deviceId);
  }

  private recoverStaleOnlineConnections(client: PeerLinks, reason: string): string[] {
    const primaryEncrypted = this.primaryEncrypted && Boolean(this.agentNetSocket && !this.agentNetRefused);
    if (primaryEncrypted) {
      // Preserve live Agent-Net encrypted Noise sessions & direct WebRTC channels: replace only the
      // potentially half-open Agent-Net relay WebSocket uplink.
      this.agentNetSocket!.replaceRelayConnection();
      // While suspended or offline, remote hosts may have deactivated this controller and reset
      // inbound link readiness while our Agent-Net primary stayed `status === 'online'`. Clear
      // cached peer links (preserving active topics for rehydration) so the next ensureLink/invoke
      // sends a fresh `link-open` instead of sending reliable payloads the host will drop.
      const invalidated = this.invalidateAllPeerLinks({ preserveTopics: true, reason });
      const legacy = this.routedClient?.legacyConnection() ?? null;
      if (legacy) {
        const legacyStatus = legacy.getStatus();
        if (legacyStatus === 'online') {
          legacy.restartConnection(reason);
        } else if (legacyStatus === 'connecting') {
          // Legacy is already reconnecting: wake ordinary backoff without bypassing 1013/1012/4409 cooldowns.
          legacy.connectNow(reason, { keepInFlightAttempt: true });
        }
      }
      return invalidated;
    }
    client.restartConnections(reason);
    return [];
  }

  private handleVisibleSuspendWake(gapMs: number, skipReopenDeviceId?: string): void {
    const client = this.client;
    if (!client) return;
    const status = client.getStatus();
    if (status === 'stopped') return;
    const now = Date.now();
    this.detectedSuspendWhileHidden = false;
    this.pendingHiddenRelayProbe = false;
    this.wasFrozen = false;
    if (now - this.lastForegroundRestartAt < FOREGROUND_RESUME_DEDUP_MS) {
      return;
    }
    if (status === 'online') {
      this.suspendWakeEpoch += 1;
      this.lastForegroundRestartAt = now;
      this.lastForegroundResumeAt = now;
      this.log(
        'info',
        `Visible tab resume (suspended ${Math.round(gapMs / 1000)}s): recovering connection`,
      );
      const invalidated = this.recoverStaleOnlineConnections(client, 'suspend-resume');
      const legacy = this.routedClient?.legacyConnection?.() ?? null;
      const peersToReopen = new Set<string>([...invalidated, ...this.rehydrateTopics.keys()]);
      for (const peerId of peersToReopen) {
        if (peerId === skipReopenDeviceId) continue;
        if (legacy && this.routedClient?.connectionFor(peerId) === legacy) continue;
        this.reopenPeerLinkIfEligible(peerId, 'suspend-resume');
      }
      return;
    }
    if (now - this.lastForegroundResumeAt < FOREGROUND_RESUME_DEDUP_MS) {
      return;
    }
    this.suspendWakeEpoch += 1;
    this.lastForegroundResumeAt = now;
    // Automatic visible-tab wake reconnects without bypassing server-imposed 1013 congestion,
    // 1012 service-restart, or 4409 duplicate-identity cooldowns.
    client.connectAllNow('suspend-resume', {
      keepInFlightAttempt: true,
    });
    this.nudgeAgentNetSocket({
      wakeDisconnectedRelay: this.issue?.kind !== 'replaced',
      networkChanged: false,
      probeRelay: false,
    });
  }

  notifyForegroundResume(): void {
    this.handleForegroundResume({ source: 'visibility', persisted: false });
  }

  private handleForegroundResume(opts: { source: 'visibility' | 'pageshow'; persisted: boolean }): void {
    const client = this.client;
    if (!client) return;
    const status = client.getStatus();
    if (status === 'stopped') return;
    const now = Date.now();
    const suspendGapMs = this.lastSuspendTickAt !== null ? Math.max(0, now - this.lastSuspendTickAt) : 0;
    const observedSuspend =
      opts.persisted ||
      this.wasFrozen ||
      this.detectedSuspendWhileHidden ||
      suspendGapMs >= FOREGROUND_SUSPEND_RESTART_THRESHOLD_MS;
    // Apply the 90s hidden-gap threshold only when THIS leader tab actually went hidden (where
    // Chrome may throttle timers to 60s). If the leader stayed visible and another tab sent
    // `notifyForegroundResume()`, apply the 10s visible-tab stall threshold so sleep evidence is
    // not discarded when resetting `lastSuspendTickAt`.
    const wasHidden =
      this.wasHiddenSinceLastTick ||
      (typeof document !== 'undefined' && document.visibilityState === 'hidden');
    const gapThresholdMs = wasHidden
      ? HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS
      : VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS;
    const confirmedOsSleep = opts.persisted || this.wasFrozen || suspendGapMs >= gapThresholdMs;
    if (confirmedOsSleep) {
      // Advance before deduplication or connection-restart checks because `lastSuspendTickAt`
      // and `wasFrozen` are consumed below (e.g. a 10–20s visible-leader sleep notified via
      // `notifyForegroundResume()` or a deduplicated `pageshow(persisted)` still proves sleep).
      this.suspendWakeEpoch += 1;
    }
    this.detectedSuspendWhileHidden = false;
    this.pendingHiddenRelayProbe = false;
    this.wasHiddenSinceLastTick =
      typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (this.suspendWatchTimer !== null) {
      this.lastSuspendTickAt = now;
    }
    this.wasFrozen = false;

    // Deduplicate paired pageshow(persisted) + visibilitychange(visible) events from the same resume.
    // A stronger suspension trigger (persisted pageshow arriving right after a probe) is still allowed
    // to upgrade to recovery, while trailing events right after recovery are ignored.
    if (now - this.lastForegroundRestartAt < FOREGROUND_RESUME_DEDUP_MS) {
      return;
    }

    if (status === 'online') {
      if (observedSuspend) {
        if (!confirmedOsSleep) {
          // `recoverStaleOnlineConnections()` actively invalidates all peer links, replaces the
          // Agent-Net relay uplink, and restarts the compatibility legacy connection. Advance
          // `suspendWakeEpoch` (matching `handleVisibleSuspendWake`) so any pre-resume in-flight
          // sync aborted by this teardown settles as `interruptedBySuspend` instead of emitting
          // false `SYNC_OFFLINE`/`SYNC_LINK_CLOSED` errors and poisoning `runnerBackoff` for 15s.
          this.suspendWakeEpoch += 1;
        }
        this.lastForegroundRestartAt = now;
        this.lastForegroundResumeAt = now;
        this.log(
          'info',
          `Foreground resume (${opts.source}, ${opts.persisted ? 'persisted' : `suspended ${Math.round(suspendGapMs / 1000)}s`}): recovering connection`,
        );
        this.recoverStaleOnlineConnections(client, 'foreground-resume');
        return;
      }
      if (now - this.lastForegroundResumeAt < FOREGROUND_RESUME_DEDUP_MS) {
        return;
      }
      this.lastForegroundResumeAt = now;
      client.notifyNetworkChanged({ urgent: true });
      this.nudgeAgentNetSocket({ wakeDisconnectedRelay: true, networkChanged: false, probeRelay: true });
      return;
    }

    if (now - this.lastForegroundResumeAt < FOREGROUND_RESUME_DEDUP_MS) {
      return;
    }
    this.lastForegroundResumeAt = now;
    // Explicit user foreground return overrides 1013 congestion cooldown, but preserves 4409
    // duplicate-identity cooldown so tab switching does not re-evict a winning session.
    client.connectAllNow('foreground', {
      overrideCongestionCooldown: this.issue?.kind !== 'replaced',
      keepInFlightAttempt: true,
    });
    this.nudgeAgentNetSocket({
      wakeDisconnectedRelay: this.issue?.kind !== 'replaced',
      networkChanged: false,
      probeRelay: false,
    });
  }

  private consumePendingSuspendEvidence(now: number): boolean {
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const gap = this.lastSuspendTickAt !== null ? Math.max(0, now - this.lastSuspendTickAt) : 0;
    const observedSuspend =
      this.wasFrozen ||
      (!isHidden && gap >= VISIBLE_SUSPEND_EPOCH_THRESHOLD_MS) ||
      (isHidden && gap >= HIDDEN_SUSPEND_EPOCH_THRESHOLD_MS);
    if (observedSuspend) {
      this.suspendWakeEpoch += 1;
    }
    this.detectedSuspendWhileHidden = false;
    this.pendingHiddenRelayProbe = false;
    this.wasFrozen = false;
    this.wasHiddenSinceLastTick = isHidden;
    if (this.suspendWatchTimer !== null) {
      this.lastSuspendTickAt = now;
    }
    return observedSuspend;
  }

  private handleNetworkOnline(): void {
    const recoveredFromOffline = this.wasOffline;
    this.wasOffline = false;
    const client = this.client;
    if (!client) return;
    const status = client.getStatus();
    if (status === 'stopped') return;
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (isHidden && !recoveredFromOffline) return;
    const now = Date.now();

    if (status === 'online') {
      if (now - this.lastForegroundRestartAt < FOREGROUND_RESUME_DEDUP_MS) {
        return;
      }
      if (recoveredFromOffline) {
        this.lastForegroundRestartAt = now;
        this.lastForegroundResumeAt = now;
        this.consumePendingSuspendEvidence(now);
        this.log('info', 'Browser network back online after offline: recovering relay connection');
        this.recoverStaleOnlineConnections(client, 'network-online');
      } else {
        client.notifyNetworkChanged({ urgent: true });
        this.nudgeAgentNetSocket({
          wakeDisconnectedRelay: false,
          networkChanged: false,
          probeRelay: true,
        });
      }
      return;
    }

    // Automatic browser 'online' events wake ordinary reconnect backoff without bypassing
    // server-imposed 1013 congestion, 1012 service-restart, or 4409 duplicate-identity cooldowns.
    if (recoveredFromOffline) {
      this.consumePendingSuspendEvidence(now);
    }
    client.connectAllNow('network-online', {
      keepInFlightAttempt: true,
    });
    this.nudgeAgentNetSocket({
      wakeDisconnectedRelay: recoveredFromOffline,
      networkChanged: recoveredFromOffline,
      probeRelay: false,
    });
  }

  private handleInboundPush(deviceId: string, payload: PushPayload | undefined): void {
    if (!payload || typeof payload.channel !== 'string') return;
    if (payload.channel === MAKER_EVENT_BATCH_CHANNEL) {
      const expanded = expandMakerEventBatchPayload(payload.payload);
      if (expanded) {
        for (const item of expanded) {
          this.emit({
            type: 'remote-push',
            data: { deviceId, channel: 'maker:event', payload: item },
          });
        }
        return;
      }
    }
    this.emit({
      type: 'remote-push',
      data:
        payload.channel === 'local-db:sessions:activity' &&
        this.peerSupportsCapability(deviceId, CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1) === true
          ? { deviceId, channel: payload.channel, payload: payload.payload, orcaWorkerActivityHost: true }
          : { deviceId, channel: payload.channel, payload: payload.payload },
    });
  }

  async stop(opts?: {
    preserveMediaCache?: boolean;
    preserveAgentNetRevokedIssue?: DeviceLinkConnectionIssue | null;
  }): Promise<void> {
    this.startGeneration += 1;
    await this.stopInternal(true, opts);
  }

  private async stopInternal(
    emitStatus: boolean,
    opts?: {
      preserveMediaCache?: boolean;
      preserveAgentNetRevokedIssue?: DeviceLinkConnectionIssue | null;
    },
  ): Promise<void> {
    this.statusOnlineEpoch += 1;
    this.disposeLifecycleListeners();
    this.startedScope = null;
    this.linkedDevices.clear();
    this.openingLinks.clear();
    this.openLinkAttempts.clear();
    this.linkOpenConnectionReplaced.clear();
    this.agentNetPeerReadyWaiters.clear();
    this.compatLegacyOnlineWaiters.clear();
    this.agentNetPeerDisconnectedWaiters.clear();
    this.agentNetDirectoryWaiters.clear();
    this.agentNetRosterOnline = null;
    this.peerSessionAttachedSeq.clear();
    this.peerDirectoryOfflineSeq.clear();
    this.peerRemoteDisabledWaiters.clear();
    this.pendingSubscribes.clear();
    this.rehydrateTopics.clear();
    this.peerLinkEpochs.clear();
    this.explicitlyClosedPeers.clear();
    this.remoteControlDisabledPeers.clear();
    this.remoteDisabledClosedPeers.clear();
    this.deferredSessionReopenTargets.clear();
    this.deferredDirectoryReopenPeers.clear();
    this.presenceById.clear();
    this.latestSeenAtByDevice.clear();
    this.partialV2Renames.clear();
    this.recentDeviceRenames.clear();
    this.recentDeviceDeletes.clear();
    this.connectedAt.clear();
    this.peerConnectionId.clear();
    this.disconnectedAgentNetPeers.clear();
    this.suppressAgentNetLinkClosePeers.clear();
    this.abandonedSessionOpenRevision.clear();
    this.knownAgentNetPeers.clear();
    this.knownAgentNetPeerIds.clear();
    this.removedAgentNetPeers.clear();
    this.previousAgentNetOnlinePeers.clear();
    this.authenticatedPeerAgentNetMode.clear();
    this.handingOffCompatLegacyToFallback = false;
    this.stoppedLegacyForFallback = null;
    this.directoryDiscoveryInFlight = null;
    this.lastDirectorySuccessAt = 0;
    this.directorySnapshotSeq = 0;
    this.lastDirectoryCompletedSeq = 0;
    this.lastDirectorySnapshot = null;
    if (!opts?.preserveMediaCache) {
      sentMediaPreviewCache.clear();
      remoteMediaCache.clear();
      remoteVideoCache.clear();
    }
    this.filePeerCaps.clear();
    this.filePeerCapsInFlight.clear();
    this.filePeerQueues.clear();
    this.mediaFetchRpcInFlight.clear();
    this.client?.stop();
    this.client = null;
    for (const waiters of [...this.peerLinkInvalidatedWaiters.values()]) {
      for (const notify of [...waiters]) notify();
    }
    this.peerLinkInvalidatedWaiters.clear();
    this.routedClient = null;
    this.sessionLinks = null;
    this.agentNetSocket?.close();
    this.agentNetSocket = null;
    this.agentNetApi = null;
    this.agentNetIdentity = null;
    this.agentNetMemberInFlight = null;
    this.status = 'stopped';
    this.primaryEncrypted = false;
    this.issue = null;
    this.legacyDeviceRemovedIssue = null;
    this.missingSelfDeviceRemovedIssue = null;
    this.agentNetRevokedIssue = opts?.preserveAgentNetRevokedIssue ?? null;
    this.compatLegacyReachedOnline = false;
    this.lastDeviceLinkSelfCheckSeq = 0;
    this.lastDeviceLinkPartialSelfSeenSeq = 0;
    if (emitStatus) {
      this.emit({ type: 'status', data: this.getStatusSnapshot() });
    }
  }

  private applyAgentNetDirectoryRevoked(startGen: number, selfListedInDeviceLink: boolean): void {
    if (this.startGeneration !== startGen) return;
    this.agentNetRefused = true;
    const liveSocket = this.agentNetSocket;
    const relayAlreadyActive =
      !liveSocket && !this.primaryEncrypted && this.status === 'online';
    const prev = this.effectiveIssue();
    const nextDetail =
      relayAlreadyActive && selfListedInDeviceLink
        ? 'agent-net-rejoin-unavailable'
        : 'agent-net-revoked';
    this.agentNetRevokedIssue = {
      kind: 'device-removed',
      detail: nextDetail,
      at: Date.now(),
    };
    const nextIssue = this.effectiveIssue();
    if (
      (nextIssue?.kind ?? null) !== (prev?.kind ?? null) ||
      (nextIssue?.detail ?? null) !== (prev?.detail ?? null)
    ) {
      this.emit({ type: 'issue', data: nextIssue });
    }
    // Close any live revoked Agent-Net socket so RoutedDeviceLinkClient immediately
    // falls back to the Device Link relay instead of continuing to route on the revoked socket.
    if (liveSocket) {
      this.agentNetSocket = null;
      liveSocket.close(1006);
    }
  }

  async listDevices(): Promise<RunnerDevice[]> {
    const startGen = this.startGeneration;
    const directorySeq = ++this.directorySnapshotSeq;
    // Check for any pending wake jump BEFORE capturing presence/online/connection epochs so a
    // post-wake direct `listDevices()` call does not compare against pre-restart epochs.
    const listSuspendEpoch = this.checkSuspendWake();
    const byId = new Map<string, RunnerDevice>();
    const freshDirectoryIds = new Set<string>();
    const selfId = this.auth.deviceId;
    const listEpoch = this.presenceEpoch;
    const listOnlineEpoch = this.statusOnlineEpoch;
    const listConnEpoch = this.routedClient?.getConnectionEpoch?.() ?? null;
    const listPartialRenameEpoch = this.partialV2RenameEpoch;
    const listRenameEpoch = this.deviceRenameEpoch;
    const listDeleteEpoch = this.deviceDeleteEpoch;

    // Fetch official Device-Link directory and Agent-Net signed directory in parallel
    // to avoid paying two sequential cross-border RTTs on every sync.
    const compatLegacyOnlineBeforeFetch = this.compatLegacyReachedOnline;
    const deviceLinkFallbackOnlineBeforeFetch =
      this.status === 'online' && !this.primaryEncrypted && this.agentNetRefused;
    const agentNetDirectoryExpected = Boolean(this.agentNetApi && !this.agentNetRefused);
    type ValidDeviceLinkRow = {
      deviceId: string;
      name?: unknown;
      deviceName?: unknown;
      selfName?: unknown;
      platform?: unknown;
      appVersion?: unknown;
      online: boolean;
      remoteControlEnabled: boolean;
      busy: boolean;
      strictlyValid: boolean;
      lastSeenAt?: unknown;
    };

    const [dlResult, anResult] = await Promise.all([
      this.officialFetch<{
        devices?: unknown[];
        partial?: unknown;
        encryptedOnly?: unknown;
      }>('device-link', '/api/device-link/devices')
        .then((listed) => {
          if (
            !listed ||
            typeof listed !== 'object' ||
            Array.isArray(listed) ||
            !Array.isArray(listed.devices) ||
            (listed.partial !== undefined && typeof listed.partial !== 'boolean') ||
            (listed.encryptedOnly !== undefined && typeof listed.encryptedOnly !== 'boolean')
          ) {
            this.log('warn', translateRuntime('runtime.errInvalidDeviceList'));
            return {
              ok: false as const,
              devices: [] as ValidDeviceLinkRow[],
              partial: false as const,
              relayMembershipConfirmed: false as const,
            };
          }
          const serverPartial = listed.partial === true || listed.encryptedOnly === true;
          const validDevices: ValidDeviceLinkRow[] = [];
          let hasMalformedRow = false;
          for (const item of listed.devices) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              hasMalformedRow = true;
              continue;
            }
            const row = item as Record<string, unknown>;
            if (
              typeof row.deviceId !== 'string' ||
              row.deviceId.length === 0 ||
              row.deviceId.trim() !== row.deviceId ||
              typeof row.online !== 'boolean'
            ) {
              hasMalformedRow = true;
              continue;
            }
            const remoteControlValid =
              row.remoteControlEnabled === undefined || typeof row.remoteControlEnabled === 'boolean';
            const busyValid =
              row.busy === undefined || row.busy === null || typeof row.busy === 'boolean';
            const strictlyValid = remoteControlValid && busyValid;
            if (!strictlyValid) {
              hasMalformedRow = true;
            }
            validDevices.push({
              deviceId: row.deviceId,
              name: row.name,
              deviceName: row.deviceName,
              selfName: row.selfName,
              platform: row.platform,
              appVersion: row.appVersion,
              online: row.online,
              remoteControlEnabled: row.remoteControlEnabled === true,
              busy: row.busy === true,
              strictlyValid,
              lastSeenAt: row.lastSeenAt,
            });
          }
          if (hasMalformedRow) {
            this.log('warn', translateRuntime('runtime.errInvalidDeviceList'));
          }
          return {
            ok: true as const,
            devices: validDevices,
            partial: serverPartial || hasMalformedRow,
            relayMembershipConfirmed: !serverPartial,
          };
        })
        .catch((error) => {
          this.log('warn', `拉取设备目录失败：${error instanceof Error ? error.message : String(error)}`);
          return {
            ok: false as const,
            devices: [] as ValidDeviceLinkRow[],
            partial: false as const,
            relayMembershipConfirmed: false as const,
          };
        }),
      agentNetDirectoryExpected
        ? this.agentNetApi!
            .directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS))
            .then((directory) => ({ ok: true as const, directory, revoked: false as const }))
            .catch((error) => {
              const code =
                error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
              const msg = error instanceof Error ? error.message : String(error);
              const revoked = code === 'DEVICE_REVOKED' || /\bDEVICE_REVOKED\b/.test(msg);
              this.log('warn', `拉取 Agent-Net 名册失败：${msg}`);
              return { ok: false as const, directory: [], revoked };
            })
        : Promise.resolve({ ok: false as const, directory: [], revoked: false as const }),
    ]);

    if (this.checkSuspendWake() !== listSuspendEpoch) {
      if (anResult.revoked) {
        const selfListed =
          dlResult.ok &&
          dlResult.relayMembershipConfirmed &&
          dlResult.devices.some((d) => d.deviceId === selfId && d.strictlyValid);
        this.applyAgentNetDirectoryRevoked(startGen, selfListed);
      }
      const preserved = this.lastDirectorySnapshot
        ? this.reconcileDevicesWithLivePresence(
            this.lastDirectorySnapshot.runners,
            this.lastDirectorySnapshot.presenceEpoch,
          )
        : [];
      return attachDeviceListSnapshotMeta(preserved, {
        seq: directorySeq,
        directoryConfirmed: false,
        allDirectoriesConfirmed: false,
        presenceEpoch: this.presenceEpoch,
        interruptedBySuspend: true,
      });
    }

    const deletedSinceListStart = (deviceId: string): boolean =>
      (this.recentDeviceDeletes.get(deviceId) ?? 0) > listDeleteEpoch;

    const peerLinkRttById = this.readPeerLinkRttById();

    const legacyNameMetaById = new Map<string, { name: string; selfName?: string | null }>();
    let selfListedInDeviceLink = false;
    let hasNonSelfDeviceLinkRunner = false;
    if (dlResult.ok) {
      const readOptionalString = (value: unknown): string => (typeof value === 'string' ? value : '');
      for (const d of dlResult.devices) {
        const deviceId = d.deviceId;
        if (deletedSinceListStart(deviceId)) continue;
        if (deviceId === selfId) {
          if (d.strictlyValid) {
            selfListedInDeviceLink = true;
          }
        } else {
          hasNonSelfDeviceLinkRunner = true;
        }
        freshDirectoryIds.add(deviceId);
        const online = d.online;
        const name =
          readOptionalString(d.name) ||
          readOptionalString(d.deviceName) ||
          readOptionalString(d.selfName) ||
          deviceId.slice(0, 8);
        const selfName =
          typeof d.selfName === 'string' ? d.selfName : d.selfName === null ? null : undefined;
        legacyNameMetaById.set(deviceId, {
          name,
          ...(selfName !== undefined ? { selfName } : {}),
        });
        byId.set(deviceId, {
          deviceId,
          name,
          online,
          remoteControlEnabled: d.remoteControlEnabled === true,
          busy: d.busy === true,
          platform: readOptionalString(d.platform) || 'unknown',
          appVersion: readOptionalString(d.appVersion),
          lastSeenAt: normalizeLastSeenAt(d.lastSeenAt),
          transport: 'device-link',
          path: null,
          rttMs: online ? (peerLinkRttById.get(deviceId) ?? null) : null,
          linked: this.linkedDevices.has(deviceId),
          isSelf: deviceId === selfId,
        });
      }
      if (
        this.startGeneration === startGen &&
        this.statusOnlineEpoch === listOnlineEpoch &&
        (listConnEpoch === null || this.routedClient?.getConnectionEpoch?.() === listConnEpoch)
      ) {
        if (selfListedInDeviceLink && !dlResult.relayMembershipConfirmed) {
          this.lastDeviceLinkPartialSelfSeenSeq = Math.max(
            this.lastDeviceLinkPartialSelfSeenSeq,
            directorySeq,
          );
        } else if (
          selfListedInDeviceLink &&
          dlResult.relayMembershipConfirmed &&
          directorySeq >= this.lastDeviceLinkSelfCheckSeq
        ) {
          this.lastDeviceLinkSelfCheckSeq = directorySeq;
          if (this.missingSelfDeviceRemovedIssue !== null) {
            const prevIssue = this.effectiveIssue();
            this.missingSelfDeviceRemovedIssue = null;
            const nextIssue = this.effectiveIssue();
            if (!this.sameConnectionIssue(prevIssue, nextIssue)) {
              this.emit({ type: 'issue', data: nextIssue });
            }
          }
        } else if (
          !dlResult.partial &&
          !selfListedInDeviceLink &&
          directorySeq >= this.lastDeviceLinkSelfCheckSeq &&
          directorySeq >= this.lastDeviceLinkPartialSelfSeenSeq
        ) {
          this.lastDeviceLinkSelfCheckSeq = directorySeq;
          if (
            this.status === 'online' &&
            ((compatLegacyOnlineBeforeFetch && this.primaryEncrypted && !this.agentNetRefused) ||
              (deviceLinkFallbackOnlineBeforeFetch && !this.primaryEncrypted && this.agentNetRefused)) &&
            this.missingSelfDeviceRemovedIssue === null
          ) {
            const prevIssue = this.effectiveIssue();
            this.missingSelfDeviceRemovedIssue = {
              kind: 'device-removed',
              detail: 'missing-from-device-list',
              at: Date.now(),
            };
            this.log(
              'warn',
              'This browser device is absent from the official Device Link device list; peers will reject Agent-Net handshakes until rejoined',
            );
            const nextIssue = this.effectiveIssue();
            if (!this.sameConnectionIssue(prevIssue, nextIssue)) {
              this.emit({ type: 'issue', data: nextIssue });
            }
          }
        }
      }
    }

    const dlDirectoryConfirmed =
      dlResult.ok && (!dlResult.partial || hasNonSelfDeviceLinkRunner);
    const directoryConfirmed = dlDirectoryConfirmed || anResult.ok;
    const allDirectoriesConfirmed =
      dlResult.ok && !dlResult.partial && (!agentNetDirectoryExpected || anResult.ok);

    if (anResult.revoked) {
      this.applyAgentNetDirectoryRevoked(
        startGen,
        dlResult.ok && dlResult.relayMembershipConfirmed && selfListedInDeviceLink,
      );
    }
    if (anResult.ok) {
      this.lastDirectorySuccessAt = Date.now();
      for (const entry of anResult.directory) {
        const id = entry.certificate.deviceId;
        if (deletedSinceListStart(id)) continue;
        this.knownAgentNetPeers.set(id, entry.certificate);
        freshDirectoryIds.add(id);
        const existing = byId.get(id);
        const online = Boolean(entry.online) || Boolean(existing?.online);
        const transport: RunnerDevice['transport'] = this.isPeerAgentNetFallbackAuthenticated(id)
          ? 'device-link'
          : 'agent-net';
        const snap = this.getPassiveRouteSnapshot(id, transport, peerLinkRttById);
        const partialV2 = this.partialV2Renames.get(id);
        const entryName = entry.name ?? '';
        const entrySelf = entry.selfName ?? null;
        let skipLegacyPreserve = false;
        let partialOverrideName: string | null = null;
        if (partialV2 !== undefined) {
          if (partialV2.epoch > listPartialRenameEpoch) {
            // Partial rename happened AFTER this directory read began: do not let a stale read clear it.
            skipLegacyPreserve = true;
            partialOverrideName = partialV2.name;
          } else if (entryName !== partialV2.name || existing?.name === partialV2.name) {
            // Reconciled (both agree) or superseded by a newer rename from another device.
            this.partialV2Renames.delete(id);
          } else {
            // Agent-Net still carries our confirmed partial rename (including hostname reset).
            skipLegacyPreserve = true;
          }
        }
        const preserved = skipLegacyPreserve
          ? null
          : preservedLegacyCustomName(legacyNameMetaById.get(id), {
              name: entryName,
              selfName: entrySelf,
            });
        byId.set(id, {
          deviceId: id,
          name: partialOverrideName || preserved || entryName || existing?.name || id.slice(0, 8),
          online,
          remoteControlEnabled: Boolean(entry.remoteControlEnabled) || Boolean(existing?.remoteControlEnabled),
          busy: entry.busy === true || Boolean(existing?.busy),
          platform: entry.platform || existing?.platform || 'desktop',
          appVersion: entry.appVersion || existing?.appVersion || '',
          lastSeenAt: Math.max(normalizeLastSeenAt(entry.lastSeenAt), existing?.lastSeenAt ?? 0),
          transport,
          path: transport === 'agent-net' ? (snap?.path ?? 'relay') : null,
          rttMs: online ? (snap?.rttMs ?? null) : null,
          linked: this.linkedDevices.has(id),
          isSelf: id === selfId,
        });
      }
    }

    // 3. Reconcile live presence snapshots without letting stale offline presence clobber fresh directories
    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds,
      presenceById: this.presenceById,
      listEpoch,
      selfId,
      linkedDevices: this.linkedDevices,
      getRouteSnapshot: (id, transport) => this.getPassiveRouteSnapshot(id, transport, peerLinkRttById),
      isAgentNetSupported: (id) => this.agentNetSocket?.supports(id) === true,
    });

    for (const [id, device] of byId.entries()) {
      const floor = this.latestSeenAtByDevice.get(id) ?? 0;
      const best = Math.max(device.lastSeenAt, floor);
      if (best > floor) {
        this.latestSeenAtByDevice.set(id, best);
      }
      if (best !== device.lastSeenAt) {
        byId.set(id, { ...device, lastSeenAt: best });
      }
    }

    if (this.deviceRenameEpoch !== listRenameEpoch) {
      for (const [id, entry] of this.recentDeviceRenames.entries()) {
        if (entry.epoch > listRenameEpoch) {
          const cur = byId.get(id);
          if (cur && cur.name !== entry.name) {
            byId.set(id, { ...cur, name: entry.name });
          }
        }
      }
    }

    if (this.deviceDeleteEpoch !== listDeleteEpoch) {
      for (const id of byId.keys()) {
        if (deletedSinceListStart(id)) byId.delete(id);
      }
    }

    const devices = [...byId.values()]
      .filter((d) => !d.isSelf)
      .sort(
        (a, b) =>
          Number(b.online) - Number(a.online) ||
          Number(b.remoteControlEnabled) - Number(a.remoteControlEnabled) ||
          b.lastSeenAt - a.lastSeenAt,
      );
    const snapshotPresenceEpoch = this.presenceEpoch;
    const superseded = directorySeq < this.lastDirectoryCompletedSeq;
    if (
      this.startGeneration === startGen &&
      this.statusOnlineEpoch === listOnlineEpoch &&
      directorySeq >= this.lastDirectoryCompletedSeq
    ) {
      this.lastDirectoryCompletedSeq = directorySeq;
      if (directoryConfirmed) {
        this.lastDirectorySnapshot = {
          seq: directorySeq,
          runners: devices.map((r) => ({ ...r })),
          directoryConfirmed,
          directoryComplete: allDirectoriesConfirmed,
          presenceEpoch: snapshotPresenceEpoch,
          suspendWakeEpoch: listSuspendEpoch,
        };
      } else {
        this.lastDirectorySnapshot = null;
      }
    }
    if (!superseded && this.status === 'online' && this.statusOnlineEpoch === listOnlineEpoch) {
      this.emit({
        type: 'devices',
        data: {
          runners: devices,
          directoryConfirmed,
          directoryComplete: allDirectoriesConfirmed,
        },
      });
    }
    return attachDeviceListSnapshotMeta(devices, {
      seq: directorySeq,
      directoryConfirmed,
      allDirectoriesConfirmed,
      presenceEpoch: snapshotPresenceEpoch,
    });
  }

  async renameDevice(
    deviceId: string,
    name: string,
    assertExternalCurrent?: () => void,
  ): Promise<{ deviceId: string; name: string }> {
    const id = deviceId.trim();
    if (!id) throw Object.assign(new Error('deviceId is required'), { code: 'INVALID_PARAMS' });
    const trimmed = name.trim();
    if (!trimmed) throw Object.assign(new Error('Device name is required'), { code: 'DEVICE_NAME_REQUIRED' });
    if (trimmed.length > AGENT_NET_DEVICE_NAME_MAX_LENGTH) {
      throw Object.assign(
        new Error(`Device name must be ${AGENT_NET_DEVICE_NAME_MAX_LENGTH} characters or fewer`),
        { code: 'DEVICE_NAME_TOO_LONG' },
      );
    }
    if (/[\r\n\0]/.test(trimmed)) {
      throw Object.assign(new Error('Device name cannot contain control characters'), {
        code: 'DEVICE_NAME_INVALID',
      });
    }

    const startGen = this.startGeneration;
    const startRegion = this.auth.getRegion();
    const startUserId = this.auth.getUserId();
    const assertAccountCurrent = () => {
      assertExternalCurrent?.();
      if (this.auth.getRegion() !== startRegion || this.auth.getUserId() !== startUserId) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    const assertCurrent = () => {
      assertAccountCurrent();
      if (this.startGeneration !== startGen) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    const isExplicitNotFound = (error: unknown): boolean => {
      if (!error || typeof error !== 'object') return false;
      const err = error as { status?: unknown; code?: unknown };
      return err.status === 404 && err.code === 'NOT_FOUND';
    };
    const isDefinitiveClientRejection = (error: unknown): boolean => {
      if (!error || typeof error !== 'object') return false;
      const status = (error as { status?: unknown }).status;
      return typeof status === 'number' && status >= 400 && status < 500;
    };

    assertCurrent();
    let api = this.agentNetApi;
    if (!api) {
      if (!this.agentNetRefused && startUserId) {
        try {
          const member = await this.ensureAgentNetMemberSingleFlight(startRegion, startUserId, startGen);
          assertCurrent();
          api = member.api;
        } catch (error) {
          assertCurrent();
          throw Object.assign(new Error('Agent-Net is unavailable'), {
            code: 'AGENT_NET_UNAVAILABLE',
            cause: error,
          });
        }
      } else {
        throw Object.assign(new Error('Agent-Net is unavailable'), {
          code: 'AGENT_NET_UNAVAILABLE',
        });
      }
    }

    let v2Updated = false;
    const directory = await api.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS));
    assertCurrent();
    if (directory.some((entry) => entry.certificate.deviceId === id)) {
      try {
        await api.request('PATCH', `/devices/${encodeURIComponent(id)}`, { name: trimmed });
        assertAccountCurrent();
        v2Updated = true;
      } catch (error) {
        assertAccountCurrent();
        if (!isDefinitiveClientRejection(error)) {
          throw Object.assign(new Error('Agent-Net rename outcome uncertain'), {
            code: 'RENAME_UNCERTAIN',
            cause: error,
          });
        }
        throw error;
      }
    }

    let resolvedName = trimmed;
    try {
      const result = await this.officialFetch<{ deviceId?: string; name?: string }>(
        'device-link',
        `/api/device-link/devices/${encodeURIComponent(id)}`,
        {
          method: 'PATCH',
          body: { name: trimmed },
          assertCurrent: v2Updated ? assertAccountCurrent : assertCurrent,
        },
      );
      assertAccountCurrent();
      if (typeof result?.name === 'string' && result.name.trim()) {
        resolvedName = result.name.trim();
      }
    } catch (error) {
      assertAccountCurrent();
      if (v2Updated && isExplicitNotFound(error)) {
        // V2-only device confirmed absent from Device-Link directory: treat V2 rename as complete.
      } else if (v2Updated) {
        // Agent-Net already saved the new name while Device-Link failed, timed out, or lost tab leadership.
        this.partialV2Renames.set(id, { name: trimmed, epoch: ++this.partialV2RenameEpoch });
        this.recentDeviceRenames.set(id, { name: trimmed, epoch: ++this.deviceRenameEpoch });
        if (this.lastDirectorySnapshot) {
          for (const runner of this.lastDirectorySnapshot.runners) {
            if (runner.deviceId === id) {
              runner.name = trimmed;
            }
          }
        }
        const existingPresence = this.presenceById.get(id);
        if (existingPresence) {
          this.presenceById.set(id, {
            snap: { ...existingPresence.snap, deviceName: trimmed },
            epoch: ++this.presenceEpoch,
          });
        }
        throw Object.assign(new Error('Device renamed on Agent-Net, but Device Link sync failed'), {
          code: 'RENAME_PARTIAL',
          appliedName: trimmed,
          cause: error,
        });
      } else if (
        error &&
        typeof error === 'object' &&
        (error as { code?: unknown }).code === 'SESSION_CHANGED'
      ) {
        throw error;
      } else if (!isDefinitiveClientRejection(error)) {
        throw Object.assign(new Error('Device Link rename outcome uncertain'), {
          code: 'RENAME_UNCERTAIN',
          cause: error,
        });
      } else {
        throw error;
      }
    }

    assertAccountCurrent();
    this.partialV2Renames.delete(id);
    this.recentDeviceRenames.set(id, { name: resolvedName, epoch: ++this.deviceRenameEpoch });
    if (this.lastDirectorySnapshot) {
      for (const runner of this.lastDirectorySnapshot.runners) {
        if (runner.deviceId === id) {
          runner.name = resolvedName;
        }
      }
    }
    const existingPresence = this.presenceById.get(id);
    if (existingPresence) {
      this.presenceById.set(id, {
        snap: { ...existingPresence.snap, deviceName: resolvedName },
        epoch: ++this.presenceEpoch,
      });
    }

    return { deviceId: id, name: resolvedName };
  }

  /**
   * Removes an offline device from the account. Device Link and Agent-Net keep separate records, so
   * this follows the desktop order: Device Link first (it refuses online devices with 409), then the
   * verified Agent-Net member. An Agent-Net-only device is removed when Device Link reports 404.
   */
  async deleteDevice(
    deviceId: string,
    assertExternalCurrent?: () => void,
  ): Promise<{ deviceId: string; deleted: boolean }> {
    const id = deviceId.trim();
    if (!id) throw Object.assign(new Error('deviceId is required'), { code: 'INVALID_PARAMS' });
    const startGen = this.startGeneration;
    const startRegion = this.auth.getRegion();
    const startUserId = this.auth.getUserId();
    const assertAccountCurrent = () => {
      assertExternalCurrent?.();
      if (this.auth.getRegion() !== startRegion || this.auth.getUserId() !== startUserId) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    const assertCurrent = () => {
      assertAccountCurrent();
      if (this.startGeneration !== startGen) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };

    assertCurrent();
    // Without a verified Agent-Net directory the device's encrypted membership could outlive the
    // Device Link row, so stop before mutating anything.
    let api = this.agentNetApi;
    if (!api) {
      if (this.agentNetRefused || !startUserId) {
        throw Object.assign(new Error('Agent-Net is unavailable'), { code: 'AGENT_NET_UNAVAILABLE' });
      }
      try {
        const member = await this.ensureAgentNetMemberSingleFlight(startRegion, startUserId, startGen);
        assertCurrent();
        api = member.api;
      } catch (error) {
        assertCurrent();
        throw Object.assign(new Error('Agent-Net is unavailable'), {
          code: 'AGENT_NET_UNAVAILABLE',
          cause: error,
        });
      }
    }
    const directory = await api.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS));
    assertCurrent();
    const member = directory.find((entry) => entry.certificate.deviceId === id);
    // Agent-Net removal revokes and disconnects even a connected peer, so a device that came
    // back online after its card rendered offline must be refused before either delete.
    if (member?.online) throw Object.assign(new Error('Device is online'), { code: 'DEVICE_ONLINE' });
    let deleteEncryptedMember = Boolean(member);
    const agentNet = api;
    const deleteAgentNetMember = async (): Promise<{ deviceId?: string; deleted?: boolean } | null> => {
      const removed = (await agentNet.request('DELETE', `/devices/${encodeURIComponent(id)}`)) as {
        deviceId?: string;
        deleted?: boolean;
      } | null;
      assertAccountCurrent();
      return removed;
    };

    let result: { deviceId?: string; deleted?: boolean } | null;
    try {
      result = await this.officialFetch<{ deviceId?: string; deleted?: boolean }>(
        'device-link',
        `/api/device-link/devices/${encodeURIComponent(id)}`,
        { method: 'DELETE', assertCurrent },
      );
      assertAccountCurrent();
    } catch (error) {
      assertAccountCurrent();
      const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (status === 409) {
        throw Object.assign(new Error('Device is online'), { code: 'DEVICE_ONLINE', cause: error });
      }
      // Agent-Net enrollment does not require a Device Link row: only its explicit absence lets the
      // verified Agent-Net member go on its own. Denials and outages stop before revocation.
      if (status !== 404 || code !== 'NOT_FOUND') throw error;
      // Absent from both directories: an earlier attempt already finished (e.g. its response was
      // lost), so only the local cleanup below is left.
      result = deleteEncryptedMember ? await deleteAgentNetMember() : { deviceId: id, deleted: true };
      deleteEncryptedMember = false;
    }
    const deleted = result?.deleted === true && (result.deviceId ?? id) === id;
    if (!deleted) return { deviceId: id, deleted: false };
    if (deleteEncryptedMember) {
      try {
        await deleteAgentNetMember();
      } catch (error) {
        // Device Link already removed it; retrying finds Device Link at 404 and finishes Agent-Net.
        throw Object.assign(new Error('Device removed from Device Link, but Agent-Net removal failed'), {
          code: 'DELETE_PARTIAL',
          cause: error,
        });
      }
    }

    this.recentDeviceDeletes.set(id, ++this.deviceDeleteEpoch);
    this.partialV2Renames.delete(id);
    this.recentDeviceRenames.delete(id);
    this.presenceById.delete(id);
    this.knownAgentNetPeers.delete(id);
    if (this.lastDirectorySnapshot) {
      this.lastDirectorySnapshot.runners = this.lastDirectorySnapshot.runners.filter(
        (runner) => runner.deviceId !== id,
      );
    }
    await this.closeDevice(id);
    return { deviceId: id, deleted: true };
  }

  private requireClient(): PeerLinks {
    if (!this.client) {
      throw Object.assign(new Error(translateRuntime('runtime.errControllerNotStarted')), {
        code: 'CONTROLLER_NOT_STARTED',
      });
    }
    return this.client;
  }

  private flushRehydrateTopics(deviceId: string): void {
    const topicsToRestore = this.rehydrateTopics.get(deviceId);
    if (!topicsToRestore || topicsToRestore.size === 0) return;
    const pending = this.pendingSubscribes.get(deviceId);
    const remaining: Topic[] = [];
    for (const topic of topicsToRestore) {
      if (!pending?.has(topic)) remaining.push(topic);
    }
    if (remaining.length === 0) return;
    void this.subscribe(deviceId, remaining).catch(() => undefined);
  }

  async ensureLink(
    deviceId: string,
    opts?: { autoRecovery?: boolean },
  ): Promise<LinkAcceptPayload> {
    this.checkSuspendWakeBeforeTraffic(deviceId);
    const client = this.requireClient();
    const existing = this.linkedDevices.get(deviceId);
    if (existing && !client.needsLinkRecovery(deviceId)) {
      this.flushRehydrateTopics(deviceId);
      return existing.accepted;
    }
    const inflight = this.openingLinks.get(deviceId);
    if (inflight) return inflight;
    if (existing) {
      // Preserve confirmed topics from the stale link without clearing pendingSubscribes,
      // because an active subscribe() call may be what triggered this ensureLink().
      if (existing.topics.size > 0) {
        let saved = this.rehydrateTopics.get(deviceId);
        if (!saved) {
          saved = new Set();
          this.rehydrateTopics.set(deviceId, saved);
        }
        for (const topic of existing.topics) saved.add(topic);
      }
      this.linkedDevices.delete(deviceId);
    }

    const startGen = this.startGeneration;
    const linkEpoch = this.peerLinkEpochs.get(deviceId) ?? 0;
    const autoRecovery = opts?.autoRecovery === true;
    if (!autoRecovery) {
      this.explicitlyClosedPeers.delete(deviceId);
    } else if (this.isPeerOutboundExplicitlyClosed(deviceId)) {
      throw Object.assign(new Error('Control link attempt superseded or closed'), {
        code: 'LINK_NOT_OPEN',
      });
    }
    // Track attempt validity via controller epoch & explicit-close state (not transport-level
    // `isOutboundExplicitlyClosed`, which can hold a stale flag on a previously-unused transport
    // when RoutedDeviceLinkClient promotes a live legacy recovery onto primary).
    const isCurrentAttempt = () =>
      this.startGeneration === startGen &&
      this.client === client &&
      (this.peerLinkEpochs.get(deviceId) ?? 0) === linkEpoch &&
      !this.explicitlyClosedPeers.has(deviceId);

    const undoStrayOpen = () => {
      if (
        this.startGeneration === startGen &&
        this.client === client &&
        !this.linkedDevices.has(deviceId) &&
        !this.openingLinks.has(deviceId)
      ) {
        if (this.explicitlyClosedPeers.has(deviceId)) {
          this.remoteDisabledClosedPeers.delete(deviceId);
          client.closeLink(deviceId, 'user', 'outbound');
        } else if (!this.sessionLinks?.hasPendingRequestsTo(deviceId)) {
          // Recovery or link-open gave up (e.g. timeout or offline roster) without a user
          // disconnect and with no in-flight session writes awaiting reopen: use
          // 'transport-timeout' so Desktop preserves pending invoke results and outbox state,
          // while keeping Nara's local recovery eligibility separate.
          this.remoteDisabledClosedPeers.add(deviceId);
          this.closeLinkWithoutAgentNetDial(client, deviceId, 'transport-timeout');
        } else {
          this.abandonedSessionOpenRevision.set(
            deviceId,
            (this.abandonedSessionOpenRevision.get(deviceId) ?? 0) + 1,
          );
        }
      }
    };

    const triedSessions = new Set<unknown>();
    const onSessionTried = (session: unknown) => {
      triedSessions.add(session);
      const deferred = this.deferredSessionReopenTargets.get(deviceId);
      if (deferred && deferred.session === session) {
        this.deferredSessionReopenTargets.delete(deviceId);
      }
    };

    let committed = false;
    const commitAccepted = (accepted: LinkAcceptPayload) => {
      if (committed) return;
      committed = true;
      this.remoteDisabledClosedPeers.delete(deviceId);
      this.deferredSessionReopenTargets.delete(deviceId);
      this.deferredDirectoryReopenPeers.delete(deviceId);
      this.linkedDevices.set(deviceId, { accepted, topics: new Set() });
      if (this.openingLinks.get(deviceId) === work) {
        this.openingLinks.delete(deviceId);
      }
      const path = this.agentNetSocket?.pathTo?.(deviceId) ?? 'relay';
      this.log('info', `已建链 ${deviceId.slice(0, 8)}… (appVersion=${accepted.appVersion}, path=${path})`);
    };

    let work!: Promise<LinkAcceptPayload>;
    work = (async () => {
      let invalidatedReason: string | undefined;
      let resolveAttemptInvalidated!: () => void;
      const attemptInvalidated = new Promise<void>((resolve) => {
        resolveAttemptInvalidated = resolve;
      });
      const onInvalidated = (reason?: string) => {
        if (!isCurrentAttempt()) {
          if (reason !== undefined && invalidatedReason === undefined) {
            invalidatedReason = reason;
          }
          resolveAttemptInvalidated();
        }
      };
      const makeInvalidatedError = () => {
        if (invalidatedReason === 'revoked') {
          return Object.assign(new Error('Access revoked by target device'), {
            code: 'ACCESS_REVOKED',
          });
        }
        if (invalidatedReason === 'device-offline') {
          return Object.assign(new Error('Target device is offline'), {
            code: 'DEVICE_OFFLINE',
          });
        }
        return Object.assign(new Error('Control link attempt superseded or closed'), {
          code: 'LINK_NOT_OPEN',
        });
      };
      const totalMonotonicDeadline = performance.now() + LINK_OPEN_BUDGET_MS;
      const totalWallDeadline = Date.now() + LINK_OPEN_BUDGET_MS;
      this.watchPeerLinkInvalidated(deviceId, onInvalidated, true);
      let accepted: LinkAcceptPayload;
      try {
        const initialDial = this.awaitAgentNetConnectSessionWithinBudget(
          deviceId,
          totalMonotonicDeadline,
          totalWallDeadline,
          attemptInvalidated,
          isCurrentAttempt,
        );
        if (initialDial) {
          await initialDial;
        }
        if (!isCurrentAttempt()) {
          throw makeInvalidatedError();
        }
        accepted = await this.openLinkWaitingForReconnect(
          client,
          deviceId,
          isCurrentAttempt,
          undoStrayOpen,
          onSessionTried,
          commitAccepted,
          totalMonotonicDeadline,
          totalWallDeadline,
          attemptInvalidated,
        );
      } catch (err) {
        const errCode = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (
          !isCurrentAttempt() &&
          (errCode === 'LINK_NOT_OPEN' || errCode === 'INVOKE_TIMEOUT' || errCode === 'NOT_CONNECTED')
        ) {
          throw makeInvalidatedError();
        }
        throw err;
      } finally {
        this.watchPeerLinkInvalidated(deviceId, onInvalidated, false);
      }
      if (!isCurrentAttempt()) {
        // If this attempt ran through routeSessionPeers.sessionWait or committed just before
        // revocation / closeDevice / permanent close invalidated it, reject instead of letting
        // a waiting invoke proceed on a revoked or closed link.
        if (!committed) {
          undoStrayOpen();
        }
        throw makeInvalidatedError();
      }
      if (!committed) {
        commitAccepted(accepted);
      }
      if (this.linkedDevices.has(deviceId)) {
        this.flushRehydrateTopics(deviceId);
      }
      return accepted;
    })();

    this.openingLinks.set(deviceId, work);
    try {
      return await work;
    } finally {
      if (this.openingLinks.get(deviceId) === work) {
        this.openingLinks.delete(deviceId);
        const deferred = this.deferredSessionReopenTargets.get(deviceId);
        this.deferredSessionReopenTargets.delete(deviceId);
        const deferredDirectoryReopen = this.deferredDirectoryReopenPeers.delete(deviceId);
        const liveSession = this.agentNetSocket?.session?.(deviceId) ?? null;
        if (
          this.startGeneration === startGen &&
          this.client === client &&
          !this.linkedDevices.has(deviceId) &&
          this.hasRecoveryIntent(deviceId)
        ) {
          if (
            deferred !== undefined &&
            liveSession !== null &&
            deferred.session === liveSession &&
            (deferred.forceRetrySameSession || !triedSessions.has(liveSession)) &&
            Boolean(this.sessionLinks?.available(deviceId))
          ) {
            this.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
          } else if (
            deferredDirectoryReopen &&
            !this.isAgentNetRosterConfirmedOffline(deviceId) &&
            this.peerConnectionId.has(deviceId)
          ) {
            if (this.sessionLinks?.available(deviceId)) {
              this.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
            } else {
              this.reopenCachedAgentNetLink(deviceId, 'agent-net-reconnected');
            }
          }
        }
      }
    }
  }

  /**
   * Sends the link-open and waits for its link-accept. A link-open is a request, not a reliable
   * frame: when the peer replaces the Agent-Net connection it went out on (it dropped that one while
   * this tab was suspended and has dialed again), nothing resends it, and the reliable frames the
   * peer gets meanwhile are dropped as arriving before the link. Send it again on the new connection
   * once instead of waiting out the request timeout, within the first request's time budget.
   */
  private buildLinkOpenPayload(deviceId: string): {
    controllerName: string;
    protocolVersion: number;
    appVersion: string;
    capabilities: readonly string[];
  } {
    const rev = (this.abandonedSessionOpenRevision.get(deviceId) ?? 0) % 24;
    if (rev === 0) {
      return {
        controllerName: this.auth.deviceName,
        protocolVersion: PROTOCOL_VERSION,
        appVersion: APP_VERSION,
        capabilities: CONTROLLER_CAPABILITIES,
      };
    }
    // Deterministic permutation of the 4 standard LinkOpenPayload keys so a fresh open after
    // abandoning a silent handshake (while preserving pending session writes without calling
    // closeLink) yields a distinct JSON.stringify(offer) key in AgentNetSessionLinks.openLink()
    // and supersedes only the abandoned handshake via peer.refuseOpen, with zero extra wire fields.
    const pool: Array<
      | ['controllerName', string]
      | ['protocolVersion', number]
      | ['appVersion', string]
      | ['capabilities', readonly string[]]
    > = [
      ['controllerName', this.auth.deviceName],
      ['protocolVersion', PROTOCOL_VERSION],
      ['appVersion', APP_VERSION],
      ['capabilities', CONTROLLER_CAPABILITIES],
    ];
    const ordered: typeof pool = [];
    let rem = rev;
    for (let k = pool.length; k >= 1; k -= 1) {
      const fact = k === 4 ? 6 : k === 3 ? 2 : 1;
      const idx = Math.floor(rem / fact);
      rem %= fact;
      ordered.push(pool.splice(idx, 1)[0]!);
    }
    return Object.fromEntries(ordered) as {
      controllerName: string;
      protocolVersion: number;
      appVersion: string;
      capabilities: readonly string[];
    };
  }

  private async openLinkAcrossReplacedConnections(
    client: PeerLinks,
    deviceId: string,
    isCurrentAttempt: () => boolean,
    undoStrayOpen?: () => void,
    onSessionTried?: (session: unknown) => void,
    commitAccepted?: (accepted: LinkAcceptPayload) => void,
    budgetMs = LINK_OPEN_BUDGET_MS,
  ): Promise<LinkAcceptPayload> {
    const effectiveBudgetMs = Math.max(1, Math.min(LINK_OPEN_BUDGET_MS, budgetMs));
    const monotonicDeadline = performance.now() + effectiveBudgetMs;
    const wallDeadline = Date.now() + effectiveBudgetMs;
    const remainingBudgetMs = (): number =>
      Math.min(monotonicDeadline - performance.now(), wallDeadline - Date.now());
    let attemptAborted = false;
    let sessionDropRetries = 0;
    let lastAttemptUsedAgentNetSession = false;
    const isAttemptActive = () => isCurrentAttempt() && !attemptAborted;
    const prevAttemptMeta = this.openLinkAttempts.get(deviceId);
    const attemptMeta = {
      remainingBudgetMs,
      isCurrentAttempt: isAttemptActive,
      isInSessionRecovery: () => sessionDropRetries > 0 || lastAttemptUsedAgentNetSession,
      onSessionTried,
    };
    this.openLinkAttempts.set(deviceId, attemptMeta);
    let acceptedEntry: { accepted: LinkAcceptPayload; isLive: () => boolean } | null = null;
    const takeLiveAccepted = (): LinkAcceptPayload | null => {
      if (!acceptedEntry) return null;
      if (acceptedEntry.isLive()) return acceptedEntry.accepted;
      acceptedEntry = null;
      return null;
    };
    const acceptedResolvers = new Set<
      (entry: { accepted: LinkAcceptPayload; isLive: () => boolean }) => void
    >();
    const makeAnyAcceptedPromise = (): Promise<{
      accepted: LinkAcceptPayload;
      isLive: () => boolean;
    }> => {
      const live = takeLiveAccepted();
      if (live !== null && acceptedEntry) return Promise.resolve(acceptedEntry);
      return new Promise((resolve) => {
        acceptedResolvers.add(resolve);
      });
    };
    const resolveAccepted = (accepted: LinkAcceptPayload, isLive: () => boolean) => {
      if (!isLive()) return;
      const entry = { accepted, isLive };
      if (!acceptedEntry || !acceptedEntry.isLive()) {
        acceptedEntry = entry;
      }
      for (const resolve of [...acceptedResolvers]) {
        acceptedResolvers.delete(resolve);
        resolve(entry);
      }
    };
    let anyLinkOpenDispatched = false;
    const makeBudgetExpiredError = () =>
      anyLinkOpenDispatched
        ? Object.assign(new Error('Control link open timed out'), {
            code: 'INVOKE_TIMEOUT',
          })
        : Object.assign(new Error('not connected to relay'), {
            code: 'NOT_CONNECTED',
          });
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlineExceeded = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        reject(makeBudgetExpiredError());
      }, effectiveBudgetMs);
    });
    deadlineExceeded.catch(() => undefined);
    // Track the exact Agent-Net carrier onto which this attempt actually writes its `link-open`.
    // Opens still waiting in `sessionWait`, staying on the legacy relay, or using an Agent-Net
    // session never write a Device-Link `link-open` onto `agentNetSocket`, so `writtenConnectionId`
    // remains undefined and unrelated replacements never trigger a duplicate handshake; opens that
    // write after a shorter direct session grace or after a legacy-to-Agent-Net promotion are
    // tracked as soon as the frame is written.
    let invalidatedReason: string | undefined;
    let resolveInvalidated!: () => void;
    const attemptInvalidated = new Promise<void>((resolve) => {
      resolveInvalidated = resolve;
    });
    const onAttemptInvalidated = (reason?: string) => {
      if (!isCurrentAttempt()) {
        if (reason !== undefined && invalidatedReason === undefined) {
          invalidatedReason = reason;
        }
        resolveInvalidated();
      }
    };
    const makeInvalidatedError = () =>
      invalidatedReason === 'revoked'
        ? Object.assign(new Error('Access revoked by target device'), {
            code: 'ACCESS_REVOKED',
          })
        : invalidatedReason === 'device-offline'
          ? Object.assign(new Error('Target device is offline'), {
              code: 'DEVICE_OFFLINE',
            })
          : Object.assign(new Error('Control link attempt superseded or closed'), {
              code: 'LINK_NOT_OPEN',
            });
    this.watchPeerLinkInvalidated(deviceId, onAttemptInvalidated, true);
    if (!isCurrentAttempt()) resolveInvalidated();

    const isRemoteControlDisabledNow = (): boolean =>
      this.remoteControlDisabledPeers.has(deviceId);
    const remoteDisabledResolvers = new Set<() => void>();
    const makeRemoteDisabledPromise = (): Promise<void> => {
      if (isRemoteControlDisabledNow()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        remoteDisabledResolvers.add(resolve);
      });
    };
    const onRemoteDisabled = () => {
      if (!isRemoteControlDisabledNow()) return;
      for (const resolve of [...remoteDisabledResolvers]) {
        remoteDisabledResolvers.delete(resolve);
        resolve();
      }
    };
    this.watchPeerRemoteDisabled(deviceId, onRemoteDisabled, true);
    const makeRemoteDisabledError = () =>
      Object.assign(new Error('remote control is disabled by the target'), {
        code: 'REMOTE_DISABLED',
      });

    // Track authoritative directory offline updates across the entire openLink attempt (including
    // across `waitForSessionRouteWithinBudget` grace periods and while a stale direct channel is
    // still open) so a doomed in-flight redial cannot mask a confirmed offline peer into a stall.
    let directoryConfirmedOffline = this.isAgentNetRosterConfirmedOffline(deviceId);
    let directoryOfflineSeq = directoryConfirmedOffline
      ? (this.peerDirectoryOfflineSeq.get(deviceId) ?? this.lastAgentNetDirectorySeq)
      : 0;
    const directoryOfflineResolvers = new Set<{ minOfflineSeq: number; resolve: () => void }>();
    const hasLiveNonSharedRelayPath = (): boolean => this.hasLiveNonSharedRelayPath(deviceId);
    const makeDirectoryOfflinePromise = (minOfflineSeq = 0): Promise<void> => {
      if (
        directoryConfirmedOffline &&
        directoryOfflineSeq > minOfflineSeq &&
        !hasLiveNonSharedRelayPath()
      ) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        directoryOfflineResolvers.add({ minOfflineSeq, resolve });
      });
    };
    const notifyDirectoryOfflineIfApplicable = () => {
      if (directoryConfirmedOffline && !hasLiveNonSharedRelayPath()) {
        for (const entry of [...directoryOfflineResolvers]) {
          if (directoryOfflineSeq > entry.minOfflineSeq) {
            directoryOfflineResolvers.delete(entry);
            entry.resolve();
          }
        }
      }
    };
    const onAttemptDirectoryUpdate = (directory?: readonly DeviceView[]) => {
      const socket = this.agentNetSocket && !this.agentNetRefused ? this.agentNetSocket : null;
      if (!socket) return;
      directoryConfirmedOffline = Array.isArray(directory)
        ? this.isAgentNetRosterConfirmedOffline(deviceId)
        : !socket.supports?.(deviceId);
      directoryOfflineSeq = directoryConfirmedOffline
        ? (this.peerDirectoryOfflineSeq.get(deviceId) ?? this.lastAgentNetDirectorySeq)
        : 0;
      notifyDirectoryOfflineIfApplicable();
    };
    this.agentNetDirectoryWaiters.add(onAttemptDirectoryUpdate);
    this.watchAgentNetPeerReady(deviceId, notifyDirectoryOfflineIfApplicable, true);
    this.watchAgentNetPeerDisconnected(deviceId, notifyDirectoryOfflineIfApplicable, true);

    let wroteToAgentNet = false;
    let recoveryWaitRemainingMs = AGENT_NET_SESSION_DROP_RECOVERY_WAIT_MS;
    let returnedAccepted = false;
    const finishAccepted = (accepted: LinkAcceptPayload): LinkAcceptPayload => {
      if (!isCurrentAttempt()) {
        undoStrayOpen?.();
        throw makeInvalidatedError();
      }
      commitAccepted?.(accepted);
      returnedAccepted = true;
      return accepted;
    };
    try {
      for (;;) {
        if ((sessionDropRetries > 0 || lastAttemptUsedAgentNetSession) && isRemoteControlDisabledNow()) {
          throw makeRemoteDisabledError();
        }
        // Bound any Agent-Net session grace wait by the original handshake deadline (and by the
        // remaining recovery wait budget during session-drop retries) and cancel immediately if a
        // replacement channel drops before negotiating a session so dropped grace waits never stack.
        const hasPendingSessionWrite =
          !this.sessionLinks?.available(deviceId) &&
          Boolean(this.sessionLinks?.hasPendingRequestsTo(deviceId));
        if (hasPendingSessionWrite) {
          // Latch session-recovery state so that if the last pending write expires while a
          // replacement channel is negotiating and then drops, the next iteration still honors
          // passive redial backoff instead of falling through to sessionWait() -> connectFirst().
          lastAttemptUsedAgentNetSession = true;
        }
        const inSessionRecovery =
          sessionDropRetries > 0 || lastAttemptUsedAgentNetSession || hasPendingSessionWrite;
        let stopWatchingDisconnect: () => void = () => undefined;
        const makeChannelDroppedPromise = (): Promise<void> => {
          if (!this.peerConnectionId.has(deviceId)) return Promise.resolve();
          return new Promise<void>((resolve) => {
            const onDisconnect = () => {
              if (!this.peerConnectionId.has(deviceId)) {
                this.watchAgentNetPeerDisconnected(deviceId, onDisconnect, false);
                stopWatchingDisconnect = () => undefined;
                resolve();
              }
            };
            this.watchAgentNetPeerDisconnected(deviceId, onDisconnect, true);
            stopWatchingDisconnect = () =>
              this.watchAgentNetPeerDisconnected(deviceId, onDisconnect, false);
          });
        };
        const routeCancel = inSessionRecovery
          ? Promise.race([
              attemptInvalidated,
              makeRemoteDisabledPromise(),
              makeDirectoryOfflinePromise(),
              makeChannelDroppedPromise(),
            ])
          : attemptInvalidated;
        const routeWaitStartedAt = performance.now();
        const routeWaitDeadline = routeWaitStartedAt + recoveryWaitRemainingMs;
        const routeBudgetMs = inSessionRecovery
          ? () => Math.min(remainingBudgetMs(), routeWaitDeadline - performance.now())
          : remainingBudgetMs;
        const routeWait = this.waitForSessionRouteWithinBudget(
          deviceId,
          routeBudgetMs,
          isCurrentAttempt,
          routeCancel,
        );
        if (routeWait) {
          try {
            await Promise.race([routeWait, makeAnyAcceptedPromise(), routeCancel, deadlineExceeded]);
          } finally {
            stopWatchingDisconnect();
            stopWatchingDisconnect = () => undefined;
            if (inSessionRecovery) {
              recoveryWaitRemainingMs = Math.max(
                0,
                recoveryWaitRemainingMs - Math.max(0, performance.now() - routeWaitStartedAt),
              );
            }
          }
          const liveAccepted = takeLiveAccepted();
          if (liveAccepted !== null) return finishAccepted(liveAccepted);
          if (!isCurrentAttempt()) {
            throw makeInvalidatedError();
          }
          if (inSessionRecovery && isRemoteControlDisabledNow()) {
            throw makeRemoteDisabledError();
          }
          if (
            inSessionRecovery &&
            directoryConfirmedOffline &&
            !this.sessionLinks?.available(deviceId) &&
            !hasLiveNonSharedRelayPath()
          ) {
            throw Object.assign(new Error('Target device is offline'), {
              code: 'DEVICE_OFFLINE',
            });
          }
          if (
            inSessionRecovery &&
            !this.sessionLinks?.available(deviceId) &&
            (this.sessionLinks?.sessionPendingMs(deviceId) ?? 0) > 0
          ) {
            if (recoveryWaitRemainingMs <= 0) {
              throw Object.assign(new Error('Target device is offline'), {
                code: 'DEVICE_OFFLINE',
              });
            }
            if (this.peerConnectionId.has(deviceId)) {
              continue;
            }
          }
        } else {
          stopWatchingDisconnect();
          stopWatchingDisconnect = () => undefined;
        }
        if (
          !this.sessionLinks?.available(deviceId) &&
          this.sessionLinks?.hasPendingRequestsTo(deviceId)
        ) {
          // Never fall through to a raw Device-Link open while a resumable Agent-Net session
          // write is awaiting reopen: routing to Device Link calls `noteDeviceLinkLink()`, which
          // clears session recovery state (`outboundLost`) and fails the in-flight write with
          // DEVICE_OFFLINE before a later session can retrieve its result.
          if (isRemoteControlDisabledNow()) {
            throw makeRemoteDisabledError();
          }
          const waitBudgetMs = Math.min(recoveryWaitRemainingMs, Math.max(0, remainingBudgetMs()));
          if (
            waitBudgetMs <= 0 ||
            !this.agentNetSocket ||
            this.agentNetRefused ||
            (!hasLiveNonSharedRelayPath() &&
              (directoryConfirmedOffline || !this.agentNetSocket.canConnectSession?.(deviceId)))
          ) {
            throw Object.assign(new Error('Target device is offline'), {
              code: 'DEVICE_OFFLINE',
            });
          }
          const waitStartedAt = performance.now();
          const recovery = await this.waitForAgentNetSessionRecovery(
            deviceId,
            this.agentNetSocket.session?.(deviceId) ?? null,
            this.peerConnectionId.get(deviceId),
            isCurrentAttempt,
            () => directoryConfirmedOffline,
            isRemoteControlDisabledNow,
            makeRemoteDisabledPromise(),
            makeAnyAcceptedPromise(),
            deadlineExceeded,
            waitBudgetMs,
          );
          recoveryWaitRemainingMs = Math.max(
            0,
            recoveryWaitRemainingMs - Math.max(0, performance.now() - waitStartedAt),
          );
          const liveAccepted = takeLiveAccepted();
          if (liveAccepted !== null) return finishAccepted(liveAccepted);
          if (!isCurrentAttempt()) {
            throw makeInvalidatedError();
          }
          if (recovery === 'remote-disabled') {
            if (!isRemoteControlDisabledNow() && remainingBudgetMs() > 0) {
              continue;
            }
            throw makeRemoteDisabledError();
          }
          if (recovery === 'offline') {
            // If the pending session write expired during the wait while the replacement channel
            // is still live (and not confirmed offline on shared relay), let the loop fall back
            // to Device Link within the original handshake budget.
            if (
              !this.sessionLinks?.hasPendingRequestsTo(deviceId) &&
              this.peerConnectionId.has(deviceId) &&
              remainingBudgetMs() > 0 &&
              (!directoryConfirmedOffline || hasLiveNonSharedRelayPath())
            ) {
              continue;
            }
            throw Object.assign(new Error('Target device is offline'), {
              code: 'DEVICE_OFFLINE',
            });
          }
          if (recovery === 'invalidated' || !isCurrentAttempt()) {
            throw makeInvalidatedError();
          }
          continue;
        }
        if (
          (sessionDropRetries > 0 || lastAttemptUsedAgentNetSession) &&
          !this.sessionLinks?.available(deviceId) &&
          !this.peerConnectionId.has(deviceId) &&
          this.agentNetSocket &&
          !this.agentNetRefused
        ) {
          // Replacement channel dropped (or first session dropped right after a transient close)
          // before a session or link-open could dispatch: wait for AgentNetSocket's scheduled
          // redial instead of calling client.openLink() (whose sessionWait -> connectFirst would
          // dial immediately and bypass peer backoff).
          const legacy = this.routedClient?.legacyConnection?.() ?? null;
          const routedOnLegacy = Boolean(
            legacy && this.routedClient?.connectionFor(deviceId) === legacy,
          );
          if (!routedOnLegacy || lastAttemptUsedAgentNetSession) {
            if (isRemoteControlDisabledNow()) {
              throw makeRemoteDisabledError();
            }
            const waitBudgetMs = Math.min(recoveryWaitRemainingMs, Math.max(0, remainingBudgetMs()));
            if (
              sessionDropRetries >= MAX_AGENT_NET_SESSION_DROP_RETRIES ||
              directoryConfirmedOffline ||
              waitBudgetMs <= 0 ||
              !this.agentNetSocket.canConnectSession?.(deviceId)
            ) {
              throw Object.assign(new Error('Target device is offline'), {
                code: 'DEVICE_OFFLINE',
              });
            }
            sessionDropRetries += 1;
            const waitStartedAt = performance.now();
            const recovery = await this.waitForAgentNetSessionRecovery(
              deviceId,
              null,
              undefined,
              isCurrentAttempt,
              () => directoryConfirmedOffline,
              isRemoteControlDisabledNow,
              makeRemoteDisabledPromise(),
              makeAnyAcceptedPromise(),
              deadlineExceeded,
              waitBudgetMs,
            );
            recoveryWaitRemainingMs = Math.max(
              0,
              recoveryWaitRemainingMs - Math.max(0, performance.now() - waitStartedAt),
            );
            const liveAccepted = takeLiveAccepted();
            if (liveAccepted !== null) return finishAccepted(liveAccepted);
            if (!isCurrentAttempt()) {
              throw makeInvalidatedError();
            }
            if (recovery === 'remote-disabled') {
              if (!isRemoteControlDisabledNow() && remainingBudgetMs() > 0) {
                continue;
              }
              throw makeRemoteDisabledError();
            }
            if (recovery === 'offline') {
              throw Object.assign(new Error('Target device is offline'), {
                code: 'DEVICE_OFFLINE',
              });
            }
            if (recovery === 'invalidated' || !isCurrentAttempt()) {
              throw makeInvalidatedError();
            }
            continue;
          }
        }
        const remainingBeforeSendMs = remainingBudgetMs();
        if (remainingBeforeSendMs <= 0) {
          throw makeBudgetExpiredError();
        }
        let attemptWroteToAgentNet = false;
        let writtenConnectionId: number | undefined;
        let queuedForAdopt = false;
        let dispatched = false;
        let attemptReplaced = false;
        const sessionBeforeAttempt = this.agentNetSocket?.session?.(deviceId) ?? null;
        const connectionIdBeforeAttempt = this.peerConnectionId.get(deviceId);
        const willRouteToSession = Boolean(
          this.sessionLinks?.ownsOutbound(deviceId) ||
            (this.sessionLinks?.available(deviceId) &&
              (!this.routedClient ||
                (this.routedClient.getReliableSendQueueDepth(deviceId) === 0 &&
                  !this.routedClient.hasPendingRequestsTo(deviceId)))),
        );
        const attemptPayload = this.buildLinkOpenPayload(deviceId);
        let dispatchActive = true;
        let activeFallbackCarrier: {
          closeLink: RoutedDeviceLinkClient['closeLink'];
          isBusyForPeer: (peer: string) => boolean;
        } | null = null;
        const primaryDirectCarrier: {
          closeLink: RoutedDeviceLinkClient['closeLink'];
          isBusyForPeer: (peer: string) => boolean;
        } | null = this.routedClient
          ? {
              closeLink: (dst, reason, dir) =>
                DeviceLinkClient.prototype.closeLink.call(this.routedClient!, dst, reason, dir),
              isBusyForPeer: (peer) =>
                DeviceLinkClient.prototype.getReliableSendQueueDepth.call(
                  this.routedClient!,
                  peer,
                ) > 0 ||
                DeviceLinkClient.prototype.hasPendingRequestsTo.call(this.routedClient!, peer),
            }
          : null;
        const isFallbackCarrierBusy = (): boolean =>
          (activeFallbackCarrier ?? primaryDirectCarrier)?.isBusyForPeer(deviceId) ?? false;
        const retireFallbackHandshake = () => {
          this.remoteDisabledClosedPeers.add(deviceId);
          const carrier = activeFallbackCarrier ?? primaryDirectCarrier ?? client;
          this.closeLinkWithoutAgentNetDial(carrier, deviceId, 'transport-timeout');
        };
        let routedToSession = willRouteToSession;
        let activeAttemptSession: unknown = willRouteToSession ? sessionBeforeAttempt : null;
        let activeAttemptSessionAttachedSeq = willRouteToSession
          ? (this.peerSessionAttachedSeq.get(deviceId) ?? 0)
          : 0;
        let onDispatchSessionSelected: ((session: unknown) => void) | null = (
          selectedSession: unknown,
        ) => {
          routedToSession = true;
          activeAttemptSession = selectedSession;
          activeAttemptSessionAttachedSeq = this.peerSessionAttachedSeq.get(deviceId) ?? 0;
        };
        const dispatchMeta = {
          remainingBudgetMs,
          isCurrentAttempt: () => isAttemptActive() && dispatchActive,
          isInSessionRecovery: () => sessionDropRetries > 0 || lastAttemptUsedAgentNetSession,
          onSessionTried: (session: unknown) => {
            if (!dispatchActive) return;
            onSessionTried?.(session);
            onDispatchSessionSelected?.(session);
          },
          onFallbackCarrierUsed: (carrier: {
            closeLink: RoutedDeviceLinkClient['closeLink'];
            isBusyForPeer: (peer: string) => boolean;
          }) => {
            if (dispatchActive) {
              activeFallbackCarrier = carrier;
            }
          },
        };
        // Bind carrier/session callbacks strictly to this dispatch's payload object (WeakMap entry
        // stays retained with `dispatchActive=false` after this dispatch unwinds so a late callback
        // from an earlier `openOnPrimary` never falls back to a newer dispatch's metadata).
        this.openLinkAttemptByPayload.set(attemptPayload, dispatchMeta);
        const isAttemptCarrierStillLive = (): boolean => {
          if (attemptReplaced) return false;
          if (
            writtenConnectionId !== undefined &&
            this.peerConnectionId.get(deviceId) !== writtenConnectionId
          ) {
            return false;
          }
          if (routedToSession) {
            return (
              activeAttemptSession !== null &&
              this.agentNetSocket?.session?.(deviceId) === activeAttemptSession &&
              Boolean(this.sessionLinks?.isLinkReady(deviceId))
            );
          }
          if (this.sessionLinks?.knowsOutbound(deviceId)) {
            return Boolean(this.sessionLinks.isLinkReady(deviceId));
          }
          return true;
        };
        let resolveRetry!: (reason: 'replaced' | 'transport-timeout') => void;
        const retrySignal = new Promise<'replaced' | 'transport-timeout'>((resolve) => {
          resolveRetry = resolve;
        });
        const watcher = {
          onWritten: (connectionId: number) => {
            wroteToAgentNet = true;
            attemptWroteToAgentNet = true;
            queuedForAdopt = false;
            writtenConnectionId = connectionId;
          },
          onQueued: () => {
            wroteToAgentNet = true;
            attemptWroteToAgentNet = true;
            queuedForAdopt = true;
          },
          onChannelAdopted: (connectionId: number) => {
            if (queuedForAdopt) {
              queuedForAdopt = false;
              writtenConnectionId = connectionId;
              return;
            }
            if (!attemptReplaced && writtenConnectionId !== undefined && writtenConnectionId !== connectionId) {
              attemptReplaced = true;
              resolveRetry('replaced');
            }
          },
          onReplaced: (replacedConnectionId: number) => {
            if (!attemptReplaced && writtenConnectionId !== undefined && replacedConnectionId === writtenConnectionId) {
              attemptReplaced = true;
              resolveRetry('replaced');
            }
          },
          onTransientClose: () => {
            if (dispatched) {
              resolveRetry('transport-timeout');
            }
          },
        };
        this.watchLinkOpenConnection(deviceId, watcher, true);
        let stopWatchingFallbackDisconnect: () => void = () => undefined;
        let stopWatchingFallbackSessionReady: () => void = () => undefined;
        let disarmAttemptDirectoryOffline: () => void = () => undefined;
        let attempt!: Promise<LinkAcceptPayload>;
        try {
          dispatched = true;
          anyLinkOpenDispatched = true;
          if (willRouteToSession && sessionBeforeAttempt !== null) {
            dispatchMeta.onSessionTried(sessionBeforeAttempt);
          }
          attempt = client.openLink(deviceId, attemptPayload, remainingBeforeSendMs);
          // Keep in-flight attempts on a still-current carrier eligible if a delayed accept
          // arrives after a transient reset, but validate `peerConnectionId` (and session identity
          // for Agent-Net session opens) on settlement so a buffered accept from a dropped/replaced
          // carrier can never prematurely satisfy recovery.
          attempt.then(
            (accepted) => {
              if (!isCurrentAttempt() || attemptAborted) {
                undoStrayOpen?.();
                return;
              }
              if (isAttemptCarrierStillLive()) resolveAccepted(accepted, isAttemptCarrierStillLive);
            },
            () => undefined,
          );
          type AttemptOutcome =
            | { kind: 'accepted'; accepted: LinkAcceptPayload; isLive: () => boolean }
            | { kind: 'retry'; reason: 'replaced' | 'transport-timeout' }
            | { kind: 'invalidated' }
            | { kind: 'remote-disabled' }
            | { kind: 'directory-offline' }
            | { kind: 'channel-dropped' }
            | { kind: 'session-ready' };
          let outcome: AttemptOutcome;
          try {
            const attemptAccepted: Promise<AttemptOutcome> = attempt.then((accepted) => {
              if (isAttemptCarrierStillLive()) {
                return {
                  kind: 'accepted' as const,
                  accepted,
                  isLive: isAttemptCarrierStillLive,
                };
              }
              if (willRouteToSession || Boolean(this.sessionLinks?.knowsOutbound(deviceId))) {
                return Promise.reject(
                  Object.assign(new Error('Agent-Net session dropped during link-open'), {
                    code: 'DEVICE_OFFLINE',
                  }),
                );
              }
              return new Promise<never>(() => undefined);
            });
            const retryOutcome: Promise<AttemptOutcome> = retrySignal.then((reason) => ({
              kind: 'retry' as const,
              reason,
            }));
            const invalidatedOutcome: Promise<AttemptOutcome> = attemptInvalidated.then(() => ({
              kind: 'invalidated' as const,
            }));
            const fallbackRacers: Promise<AttemptOutcome>[] = [];
            if (inSessionRecovery && !willRouteToSession) {
              fallbackRacers.push(
                new Promise<{ kind: 'channel-dropped' }>((resolve) => {
                  const checkDropped = () => {
                    if (
                      attemptWroteToAgentNet &&
                      !this.peerConnectionId.has(deviceId) &&
                      !this.sessionLinks?.available(deviceId)
                    ) {
                      this.watchAgentNetPeerDisconnected(deviceId, checkDropped, false);
                      stopWatchingFallbackDisconnect = () => undefined;
                      resolve({ kind: 'channel-dropped' as const });
                    }
                  };
                  this.watchAgentNetPeerDisconnected(deviceId, checkDropped, true);
                  stopWatchingFallbackDisconnect = () =>
                    this.watchAgentNetPeerDisconnected(deviceId, checkDropped, false);
                  checkDropped();
                }),
                new Promise<{ kind: 'session-ready' }>((resolve) => {
                  const checkSessionReady = () => {
                    const canPromoteToSession =
                      Boolean(this.sessionLinks?.available(deviceId)) && !isFallbackCarrierBusy();
                    if (canPromoteToSession) {
                      this.watchAgentNetPeerReady(deviceId, checkSessionReady, false);
                      stopWatchingFallbackSessionReady = () => undefined;
                      resolve({ kind: 'session-ready' as const });
                    }
                  };
                  this.watchAgentNetPeerReady(deviceId, checkSessionReady, true);
                  stopWatchingFallbackSessionReady = () =>
                    this.watchAgentNetPeerReady(deviceId, checkSessionReady, false);
                  checkSessionReady();
                }),
              );
            }
            const makeAttemptDirectoryOfflinePromise = (): Promise<void> => {
              disarmAttemptDirectoryOffline();
              const arm = (minOfflineSeq: number, resolve: () => void) => {
                if (
                  directoryConfirmedOffline &&
                  directoryOfflineSeq > minOfflineSeq &&
                  !hasLiveNonSharedRelayPath()
                ) {
                  resolve();
                  return;
                }
                const entry = { minOfflineSeq, resolve };
                directoryOfflineResolvers.add(entry);
                disarmAttemptDirectoryOffline = () => {
                  directoryOfflineResolvers.delete(entry);
                  disarmAttemptDirectoryOffline = () => undefined;
                };
              };
              return new Promise<void>((resolve) => {
                if (routedToSession) {
                  arm(activeAttemptSessionAttachedSeq, resolve);
                } else {
                  const prevOnSelected = onDispatchSessionSelected;
                  let sessionEntryDisarm: (() => void) | null = null;
                  if (inSessionRecovery) {
                    // During recovery raw fallback, watch any offline roster update immediately;
                    // if `openOnPrimary` or `sessionWait` later selects a fresher session, re-arm
                    // against that session's attach seq so an older offline snapshot cannot abort it.
                    arm(0, resolve);
                    sessionEntryDisarm = disarmAttemptDirectoryOffline;
                  }
                  onDispatchSessionSelected = (selectedSession: unknown) => {
                    onDispatchSessionSelected = prevOnSelected;
                    prevOnSelected?.(selectedSession);
                    sessionEntryDisarm?.();
                    sessionEntryDisarm = null;
                    arm(activeAttemptSessionAttachedSeq, resolve);
                  };
                  const currentDisarm = disarmAttemptDirectoryOffline;
                  disarmAttemptDirectoryOffline = () => {
                    onDispatchSessionSelected = prevOnSelected;
                    sessionEntryDisarm?.();
                    sessionEntryDisarm = null;
                    currentDisarm();
                    disarmAttemptDirectoryOffline = () => undefined;
                  };
                }
              });
            };
            for (;;) {
              const racers: Promise<AttemptOutcome>[] = [
                makeAnyAcceptedPromise().then((entry) => ({
                  kind: 'accepted' as const,
                  accepted: entry.accepted,
                  isLive: entry.isLive,
                })),
                attemptAccepted,
                retryOutcome,
                invalidatedOutcome,
                deadlineExceeded,
                makeAttemptDirectoryOfflinePromise().then(() => ({
                  kind: 'directory-offline' as const,
                })),
              ];
              if (inSessionRecovery) {
                racers.push(
                  makeRemoteDisabledPromise().then(() => ({ kind: 'remote-disabled' as const })),
                  ...fallbackRacers,
                );
              }
              outcome = await Promise.race(racers);
              disarmAttemptDirectoryOffline();
              if (outcome.kind === 'remote-disabled') {
                if (!isCurrentAttempt()) {
                  throw makeInvalidatedError();
                }
                if (!isRemoteControlDisabledNow()) {
                  // Stale disable notification (remote control already re-enabled before this
                  // race settled): keep awaiting the still-live handshake without sending a
                  // permanent 'toggle-off' close or issuing a duplicate link-open.
                  continue;
                }
              }
              if (outcome.kind === 'directory-offline') {
                if (!isCurrentAttempt()) {
                  throw makeInvalidatedError();
                }
                const minOfflineSeq = routedToSession ? activeAttemptSessionAttachedSeq : 0;
                if (
                  (!inSessionRecovery && !routedToSession) ||
                  !directoryConfirmedOffline ||
                  directoryOfflineSeq <= minOfflineSeq ||
                  hasLiveNonSharedRelayPath()
                ) {
                  // Stale offline roster notification (already online again, older than this
                  // session, or on direct/TURN): keep awaiting the still-live handshake without
                  // duplicating it.
                  continue;
                }
              }
              break;
            }
            if (outcome.kind === 'accepted') {
              if (outcome.isLive()) {
                return finishAccepted(outcome.accepted);
              }
              acceptedEntry = null;
              if (routedToSession || Boolean(this.sessionLinks?.knowsOutbound(deviceId))) {
                throw Object.assign(new Error('Agent-Net session dropped during link-open'), {
                  code: 'DEVICE_OFFLINE',
                });
              }
              if (!isCurrentAttempt()) {
                attemptAborted = true;
                throw makeInvalidatedError();
              }
              if (sessionDropRetries > 0 || attemptWroteToAgentNet) {
                // Reject a fallback accept whose Agent-Net channel already dropped or rotated:
                // cancel locally without triggering a dial and continue recovery on the new path.
                this.remoteDisabledClosedPeers.add(deviceId);
                this.closeLinkWithoutAgentNetDial(client, deviceId, 'transport-timeout');
                continue;
              }
              return finishAccepted(outcome.accepted);
            }
          } catch (attemptError) {
            const liveAccepted = takeLiveAccepted();
            if (liveAccepted !== null) return finishAccepted(liveAccepted);
            const attemptCode =
              attemptError && typeof attemptError === 'object'
                ? (attemptError as { code?: unknown }).code
                : undefined;
            const usedAgentNetSession =
              routedToSession || Boolean(this.sessionLinks?.knowsOutbound(deviceId));
            const legacy = this.routedClient?.legacyConnection?.() ?? null;
            const routedOnLegacy = Boolean(
              legacy && this.routedClient?.connectionFor(deviceId) === legacy,
            );
            const currentSession = this.agentNetSocket?.session?.(deviceId) ?? null;
            const currentConnectionId = this.peerConnectionId.get(deviceId);
            const sessionAttachedSeq = this.peerSessionAttachedSeq.get(deviceId) ?? 0;
            const hasLiveReplacementSession =
              currentSession !== null &&
              currentSession !== activeAttemptSession &&
              Boolean(this.sessionLinks?.available(deviceId)) &&
              (!directoryConfirmedOffline || sessionAttachedSeq > directoryOfflineSeq);
            const hasLiveReplacement =
              hasLiveReplacementSession ||
              (hasLiveNonSharedRelayPath() && currentConnectionId !== connectionIdBeforeAttempt);
            const waitBudgetMs = Math.min(recoveryWaitRemainingMs, Math.max(0, remainingBudgetMs()));
            const canRetrySessionDrop =
              (attemptCode === 'DEVICE_OFFLINE' ||
                (attemptCode === 'LINK_NOT_OPEN' && usedAgentNetSession)) &&
              !attemptWroteToAgentNet &&
              (!routedOnLegacy || usedAgentNetSession) &&
              (!directoryConfirmedOffline || hasLiveReplacement) &&
              sessionDropRetries < MAX_AGENT_NET_SESSION_DROP_RETRIES &&
              isCurrentAttempt() &&
              remainingBudgetMs() > 0 &&
              (waitBudgetMs > 0 || hasLiveReplacement) &&
              Boolean(
                this.agentNetSocket &&
                  !this.agentNetRefused &&
                  (hasLiveReplacement || this.agentNetSocket.canConnectSession?.(deviceId)),
              );
            if (!canRetrySessionDrop) {
              throw attemptError;
            }
            if (isRemoteControlDisabledNow()) {
              throw makeRemoteDisabledError();
            }
            if (hasLiveReplacement) {
              // A fresh authenticated replacement session/path supersedes an older offline roster
              // snapshot; only an offline update arriving after this replacement may cancel it.
              directoryConfirmedOffline = false;
            }
            lastAttemptUsedAgentNetSession = usedAgentNetSession;
            sessionDropRetries += 1;
            this.log(
              'info',
              `Waiting for Agent-Net session recovery for ${deviceId.slice(0, 8)}… after transient ${String(attemptCode)} during link-open`,
            );
            const waitStartedAt = performance.now();
            const recovery = await this.waitForAgentNetSessionRecovery(
              deviceId,
              activeAttemptSession,
              connectionIdBeforeAttempt,
              isCurrentAttempt,
              () => directoryConfirmedOffline,
              isRemoteControlDisabledNow,
              makeRemoteDisabledPromise(),
              makeAnyAcceptedPromise(),
              deadlineExceeded,
              waitBudgetMs,
            );
            recoveryWaitRemainingMs = Math.max(
              0,
              recoveryWaitRemainingMs - Math.max(0, performance.now() - waitStartedAt),
            );
            const liveAcceptedAfterRecovery = takeLiveAccepted();
            if (liveAcceptedAfterRecovery !== null) {
              return finishAccepted(liveAcceptedAfterRecovery);
            }
            if (!isCurrentAttempt()) {
              throw makeInvalidatedError();
            }
            if (recovery === 'remote-disabled') {
              if (!isRemoteControlDisabledNow() && remainingBudgetMs() > 0) {
                continue;
              }
              throw makeRemoteDisabledError();
            }
            if (recovery === 'offline') {
              throw Object.assign(new Error('Target device is offline'), {
                code: 'DEVICE_OFFLINE',
              });
            }
            if (recovery === 'invalidated' || !isCurrentAttempt()) {
              throw makeInvalidatedError();
            }
            continue;
          }
          if (outcome.kind === 'remote-disabled') {
            if (!isCurrentAttempt()) {
              throw makeInvalidatedError();
            }
            this.remoteDisabledClosedPeers.add(deviceId);
            this.closeLinkWithoutAgentNetDial(client, deviceId, 'toggle-off');
            attemptAborted = true;
            throw makeRemoteDisabledError();
          }
          if (outcome.kind === 'directory-offline') {
            if (!isCurrentAttempt()) {
              throw makeInvalidatedError();
            }
            const currentSession = this.agentNetSocket?.session?.(deviceId) ?? null;
            const currentSessionAttachedSeq = this.peerSessionAttachedSeq.get(deviceId) ?? 0;
            const hasFresherReplacementSession =
              currentSession !== null &&
              currentSession !== activeAttemptSession &&
              Boolean(this.sessionLinks?.available(deviceId)) &&
              currentSessionAttachedSeq > directoryOfflineSeq;
            const fallbackCarrierBusy = !routedToSession && isFallbackCarrierBusy();
            if (
              hasFresherReplacementSession &&
              sessionDropRetries < MAX_AGENT_NET_SESSION_DROP_RETRIES &&
              !fallbackCarrierBusy
            ) {
              if (!routedToSession) {
                // Retire any idle in-flight raw Device-Link fallback handshake on its originating
                // carrier before opening on the newer session so a late raw accept or
                // `LINK_OPEN_LOST` resend cannot leave two concurrent handshakes for the peer.
                retireFallbackHandshake();
              }
              directoryConfirmedOffline = false;
              lastAttemptUsedAgentNetSession = true;
              sessionDropRetries += 1;
              continue;
            }
            if (attemptWroteToAgentNet || !this.sessionLinks?.hasPendingRequestsTo(deviceId)) {
              if (!routedToSession) {
                if (!fallbackCarrierBusy) {
                  retireFallbackHandshake();
                }
              } else if (currentSession === activeAttemptSession) {
                this.remoteDisabledClosedPeers.add(deviceId);
                this.closeLinkWithoutAgentNetDial(
                  this.sessionLinks ?? client,
                  deviceId,
                  'transport-timeout',
                );
              }
            } else {
              // Preserve AgentNetSessionLinks's pending-write recovery state (skip closeLink,
              // which sets outboundClosed=true), but bump the offer key-order revision so a
              // subsequent open on this same session supersedes the abandoned handshake instead
              // of joining it.
              this.abandonedSessionOpenRevision.set(
                deviceId,
                (this.abandonedSessionOpenRevision.get(deviceId) ?? 0) + 1,
              );
            }
            attemptAborted = true;
            throw Object.assign(new Error('Target device is offline'), {
              code: 'DEVICE_OFFLINE',
            });
          }
          if (outcome.kind === 'channel-dropped') {
            if (!isCurrentAttempt()) {
              attemptAborted = true;
              throw makeInvalidatedError();
            }
            // Cancel the abandoned raw Device-Link handshake locally so LINK_OPEN_LOST cannot
            // resend it, without emitting a link-close frame over the dropped Agent-Net route
            // (which would queue in AgentNetSocket.route() and trigger an immediate dial()).
            this.remoteDisabledClosedPeers.add(deviceId);
            this.closeLinkWithoutAgentNetDial(client, deviceId, 'transport-timeout');
            continue;
          }
          if (outcome.kind === 'session-ready') {
            if (!isCurrentAttempt()) {
              attemptAborted = true;
              throw makeInvalidatedError();
            }
            // A replacement Agent-Net session finished negotiating while the raw fallback open
            // was still unanswered: cancel the raw fallback handshake on its originating carrier
            // and open on the session within the existing deadline.
            retireFallbackHandshake();
            continue;
          }
          if (outcome.kind === 'invalidated' || !isCurrentAttempt()) {
            attemptAborted = true;
            throw makeInvalidatedError();
          }
          if (routedToSession || Boolean(this.sessionLinks?.knowsOutbound(deviceId))) {
            lastAttemptUsedAgentNetSession = true;
          }
          const remainingMs = remainingBudgetMs();
          if (remainingMs <= 0) {
            const liveAccepted = takeLiveAccepted();
            if (liveAccepted !== null) return finishAccepted(liveAccepted);
            if (!isAttemptCarrierStillLive()) {
              const finalAccepted = (
                await Promise.race([makeAnyAcceptedPromise(), deadlineExceeded])
              ).accepted;
              return finishAccepted(finalAccepted);
            }
            const settled = await Promise.race([
              makeAnyAcceptedPromise().then((entry) => entry.accepted),
              attempt,
              deadlineExceeded,
            ]);
            return finishAccepted(settled);
          }
          this.log(
            'info',
            outcome.reason === 'replaced'
              ? `Re-sending link-open to ${deviceId.slice(0, 8)}… on its replaced Agent-Net connection`
              : `Re-sending link-open to ${deviceId.slice(0, 8)}… after transient peer reset`,
          );
        } finally {
          dispatchActive = false;
          disarmAttemptDirectoryOffline();
          onDispatchSessionSelected = null;
          stopWatchingFallbackDisconnect();
          stopWatchingFallbackDisconnect = () => undefined;
          stopWatchingFallbackSessionReady();
          stopWatchingFallbackSessionReady = () => undefined;
          if (!returnedAccepted && this.sessionLinks?.ownsOutbound(deviceId)) {
            const activeSession = this.agentNetSocket?.session?.(deviceId) ?? null;
            if (activeSession !== null) onSessionTried?.(activeSession);
          }
          this.watchLinkOpenConnection(deviceId, watcher, false);
        }
      }
    } catch (error) {
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (code === 'INVOKE_TIMEOUT' && wroteToAgentNet) {
        this.notifyAgentNetRelayStalledIfApplicable(deviceId);
      }
      throw error;
    } finally {
      if (!returnedAccepted) attemptAborted = true;
      this.watchPeerLinkInvalidated(deviceId, onAttemptInvalidated, false);
      this.watchPeerRemoteDisabled(deviceId, onRemoteDisabled, false);
      this.agentNetDirectoryWaiters.delete(onAttemptDirectoryUpdate);
      this.watchAgentNetPeerReady(deviceId, notifyDirectoryOfflineIfApplicable, false);
      this.watchAgentNetPeerDisconnected(deviceId, notifyDirectoryOfflineIfApplicable, false);
      acceptedResolvers.clear();
      remoteDisabledResolvers.clear();
      directoryOfflineResolvers.clear();
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (this.openLinkAttempts.get(deviceId) === attemptMeta) {
        if (prevAttemptMeta !== undefined) {
          this.openLinkAttempts.set(deviceId, prevAttemptMeta);
        } else {
          this.openLinkAttempts.delete(deviceId);
        }
      }
    }
  }

  private waitForSessionRouteWithinBudget(
    deviceId: string,
    remainingBudgetMs: () => number,
    isCurrentAttempt: () => boolean,
    attemptInvalidated?: Promise<void>,
  ): Promise<void> | null {
    const sessionLinks = this.sessionLinks;
    const routed = this.routedClient;
    if (!sessionLinks || !routed) return null;
    const nextWait = (): Promise<void> | null => {
      if (
        !isCurrentAttempt() ||
        sessionLinks.ownsOutbound(deviceId) ||
        sessionLinks.available(deviceId) ||
        sessionLinks.sessionPendingMs(deviceId) <= 0 ||
        routed.getReliableSendQueueDepth(deviceId) > 0 ||
        routed.hasPendingRequestsTo(deviceId)
      ) {
        return null;
      }
      return sessionLinks.sessionWait(deviceId);
    };
    const firstWait = nextWait();
    if (!firstWait) return null;
    return (async () => {
      let canceled = false;
      void attemptInvalidated?.then(() => {
        canceled = true;
      });
      let wait: Promise<void> | null = firstWait;
      while (wait && !canceled) {
        const waitBudgetMs = remainingBudgetMs();
        if (waitBudgetMs <= 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const racers: Promise<void>[] = [
            wait,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, waitBudgetMs);
            }),
          ];
          if (attemptInvalidated) racers.push(attemptInvalidated);
          await Promise.race(racers);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (canceled || !isCurrentAttempt() || remainingBudgetMs() <= 0) return;
        wait = nextWait();
      }
    })();
  }

  private watchLinkOpenConnection(
    deviceId: string,
    watcher: {
      onWritten: (connectionId: number) => void;
      onQueued: () => void;
      onChannelAdopted: (connectionId: number) => void;
      onReplaced: (replacedConnectionId: number) => void;
      onTransientClose: () => void;
    },
    watch: boolean,
  ): void {
    let waiters = this.linkOpenConnectionReplaced.get(deviceId);
    if (watch) {
      if (!waiters) {
        waiters = new Set();
        this.linkOpenConnectionReplaced.set(deviceId, waiters);
      }
      waiters.add(watcher);
      return;
    }
    waiters?.delete(watcher);
    if (waiters?.size === 0) this.linkOpenConnectionReplaced.delete(deviceId);
  }

  private noteAgentNetLinkOpenWritten(deviceId: string, connectionId: number): void {
    for (const watcher of [...(this.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
      watcher.onWritten(connectionId);
    }
  }

  private noteAgentNetLinkOpenQueued(deviceId: string): void {
    for (const watcher of [...(this.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
      watcher.onQueued();
    }
  }

  private noteAgentNetChannelAdopted(deviceId: string, connectionId: number): void {
    for (const watcher of [...(this.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
      watcher.onChannelAdopted(connectionId);
    }
  }

  private closeLinkWithoutAgentNetDial(
    client: { closeLink: RoutedDeviceLinkClient['closeLink'] },
    deviceId: string,
    reason: Parameters<RoutedDeviceLinkClient['closeLink']>[1],
  ): void {
    // When no live Agent-Net channel exists, suppress outbound Agent-Net link-close frames so
    // canceling local DeviceLinkClient handshake state does not queue a frame in
    // AgentNetSocket.route() and trigger an immediate dial() bypassing per-peer redial backoff.
    const suppressOnDroppedAgentNet = !this.peerConnectionId.has(deviceId);
    if (suppressOnDroppedAgentNet) {
      this.suppressAgentNetLinkClosePeers.add(deviceId);
    }
    try {
      client.closeLink(deviceId, reason, 'outbound');
    } finally {
      if (suppressOnDroppedAgentNet) {
        this.suppressAgentNetLinkClosePeers.delete(deviceId);
      }
    }
  }

  private noteAgentNetTransientLinkClose(deviceId: string): void {
    for (const watcher of [...(this.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
      watcher.onTransientClose();
    }
  }

  private noteAgentNetConnectionReplaced(deviceId: string, replacedConnectionId: number): void {
    for (const watcher of [...(this.linkOpenConnectionReplaced.get(deviceId) ?? [])]) {
      watcher.onReplaced(replacedConnectionId);
    }
    this.reopenCachedAgentNetLink(deviceId, 'agent-net-connection-replaced');
  }

  private reopenCachedAgentNetLink(
    deviceId: string,
    reason: 'agent-net-connection-replaced' | 'agent-net-reconnected',
  ): void {
    const client = this.client;
    if (!client || this.openingLinks.has(deviceId)) return;
    if (this.isPeerOutboundExplicitlyClosed(deviceId)) {
      return;
    }
    // Agent-Net session peers recover via `SESSION_REPLACED` -> `sessionLinks.reopenLink`.
    if (this.sessionLinks?.knowsOutbound(deviceId) && !this.remoteDisabledClosedPeers.has(deviceId)) {
      return;
    }
    // Replacing an Agent-Net peer channel does not affect peers currently routed on the legacy relay.
    const legacy = this.routedClient?.legacyConnection?.() ?? null;
    if (legacy && this.routedClient?.connectionFor(deviceId) === legacy) {
      return;
    }
    const hasActiveLinkIntent =
      this.linkedDevices.has(deviceId) ||
      this.hasRecoveryIntent(deviceId) ||
      Boolean(this.routedClient?.hasPendingRequestsTo(deviceId));
    if (!hasActiveLinkIntent) return;
    this.invalidatePeerLink(deviceId, { preserveTopics: true });
    this.reopenPeerLinkIfEligible(deviceId, reason);
  }

  /**
   * Classifies the underlying Device-Link carrier that `client.openLink(deviceId)` would send on
   * right now:
   * - `ready`: a usable route (handoff-eligible Agent-Net session, online carrier, or offline
   *   direct path) is already up.
   * - `wait`: the selected carrier is connecting/reconnecting and can be awaited.
   * - `unavailable`: no usable or connecting carrier exists (e.g. stopped).
   *
   * Queries `this.routedClient.connectionFor(deviceId)` directly rather than the session-routing
   * facade so a dropped session's generation view cannot mask a legacy-pinned route.
   */
  private selectOpenLinkWaitTarget(
    client: PeerLinks,
    deviceId: string,
  ):
    | { kind: 'ready' }
    | { kind: 'unavailable' }
    | {
        kind: 'wait';
        target: ReturnType<PeerLinks['connectionFor']>;
        canWakeViaAgentNet: boolean;
        canWakeViaCompatLegacy: boolean;
      } {
    const anSocket = this.agentNetSocket && !this.agentNetRefused ? this.agentNetSocket : null;
    const canHandoffToSession =
      !this.routedClient ||
      (this.routedClient.getReliableSendQueueDepth(deviceId) === 0 &&
        !this.routedClient.hasPendingRequestsTo(deviceId));
    if (anSocket?.session?.(deviceId) && canHandoffToSession) return { kind: 'ready' };

    const routedConnection =
      typeof this.routedClient?.connectionFor === 'function'
        ? this.routedClient.connectionFor(deviceId)
        : typeof client.connectionFor === 'function'
          ? client.connectionFor(deviceId)
          : null;
    const rawLegacy = this.routedClient?.legacyConnection?.() ?? null;
    const legacy = rawLegacy && rawLegacy.getStatus() !== 'stopped' ? rawLegacy : null;
    const legacyStoppedForFallback = Boolean(
      rawLegacy && !legacy && this.stoppedLegacyForFallback === rawLegacy,
    );
    const matchesLegacyProbe = Boolean(
      anSocket
        ? anSocket.knowsPeer?.(deviceId) && !anSocket.supports?.(deviceId)
        : this.isKnownAgentNetPeer(deviceId) && !this.previousAgentNetOnlinePeers.has(deviceId),
    );
    if (rawLegacy && !legacy && !legacyStoppedForFallback && matchesLegacyProbe) {
      return { kind: 'unavailable' };
    }
    const willProbeLegacy = Boolean(legacy && matchesLegacyProbe);
    const effectiveRoutedConnection =
      legacyStoppedForFallback && routedConnection === rawLegacy
        ? this.routedClient
        : routedConnection;
    const target =
      legacy && (effectiveRoutedConnection === legacy || willProbeLegacy)
        ? legacy
        : effectiveRoutedConnection;
    if (!target || typeof target.waitUntilOnline !== 'function') return { kind: 'unavailable' };
    const status = target.getStatus();
    if (status === 'stopped') return { kind: 'unavailable' };
    if (status === 'online' || target.hasOfflineDirectPath?.(deviceId)) return { kind: 'ready' };

    return {
      kind: 'wait',
      target,
      canWakeViaAgentNet: Boolean(!this.agentNetRefused && target === legacy),
      canWakeViaCompatLegacy: Boolean(
        !this.agentNetRefused && target === this.routedClient && legacyStoppedForFallback,
      ),
    };
  }

  /**
   * Calls `openLinkAcrossReplacedConnections` directly so cached carrier rejections (such as
   * `REMOTE_DISABLED`) always fail immediately without blocking on a reconnect wait. Only when
   * `openLink` fails with `NOT_CONNECTED` while the underlying carrier is mid-reconnect (or after
   * a usable replacement route has just become ready) does it wait/retry within a bounded budget.
   */
  /**
   * Awaits a preliminary `AgentNetSocket.connectSession()` bounded by the shared `ensureLink`
   * deadline and peer invalidation. Rejects with pre-dispatch `NOT_CONNECTED` (never
   * `INVOKE_TIMEOUT`) if the overall 30s deadline elapses while the dial is still pending, and
   * settles immediately if the attempt is invalidated (e.g. peer revoked or closed).
   */
  private awaitAgentNetConnectSessionWithinBudget(
    deviceId: string,
    totalMonotonicDeadline: number,
    totalWallDeadline: number,
    attemptInvalidated: Promise<void>,
    isCurrentAttempt: () => boolean,
  ): Promise<void> | undefined {
    if (!this.agentNetSocket || this.agentNetRefused) return undefined;
    const rawConnect = this.agentNetSocket.connectSession?.(deviceId);
    if (!rawConnect) return undefined;
    const dialBudgetMs = Math.min(
      totalMonotonicDeadline - performance.now(),
      totalWallDeadline - Date.now(),
    );
    if (dialBudgetMs <= 0) {
      rawConnect.catch(() => false);
      return Promise.reject(
        Object.assign(new Error('not connected to relay'), {
          code: 'NOT_CONNECTED',
        }),
      );
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(dialTimer);
        if (err) reject(err);
        else resolve();
      };
      const dialTimer = setTimeout(() => {
        finish(
          Object.assign(new Error('not connected to relay'), {
            code: 'NOT_CONNECTED',
          }),
        );
      }, dialBudgetMs);
      void attemptInvalidated.then(() => {
        if (!isCurrentAttempt()) {
          finish(
            Object.assign(new Error('Control link attempt superseded or closed'), {
              code: 'LINK_NOT_OPEN',
            }),
          );
        }
      });
      rawConnect.then(
        () => finish(),
        () => finish(),
      );
    });
  }

  private async openLinkWaitingForReconnect(
    client: PeerLinks,
    deviceId: string,
    isCurrentAttempt: () => boolean,
    undoStrayOpen?: () => void,
    onSessionTried?: (session: unknown) => void,
    commitAccepted?: (accepted: LinkAcceptPayload) => void,
    totalMonotonicDeadline = performance.now() + LINK_OPEN_BUDGET_MS,
    totalWallDeadline = Date.now() + LINK_OPEN_BUDGET_MS,
    attemptInvalidated: Promise<void> = new Promise<void>(() => undefined),
  ): Promise<LinkAcceptPayload> {
    const deadline = Date.now() + CONNECT_READY_TIMEOUT_MS;
    let readyRetries = 0;
    for (;;) {
      const openBudgetMs = Math.min(
        LINK_OPEN_BUDGET_MS,
        totalMonotonicDeadline - performance.now(),
        totalWallDeadline - Date.now(),
      );
      if (openBudgetMs <= 0) {
        throw Object.assign(new Error('not connected to relay'), {
          code: 'NOT_CONNECTED',
        });
      }
      try {
        return await this.openLinkAcrossReplacedConnections(
          client,
          deviceId,
          isCurrentAttempt,
          undoStrayOpen,
          onSessionTried,
          commitAccepted,
          openBudgetMs,
        );
      } catch (error) {
        const code =
          error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        if (code !== 'NOT_CONNECTED' || !isCurrentAttempt()) {
          throw error;
        }
        const remainingMs = Math.min(
          deadline - Date.now(),
          totalMonotonicDeadline - performance.now(),
          totalWallDeadline - Date.now(),
        );
        if (remainingMs <= 0) {
          throw error;
        }
        const step = this.selectOpenLinkWaitTarget(client, deviceId);
        if (step.kind === 'unavailable') {
          throw error;
        }
        if (step.kind === 'ready') {
          if (readyRetries >= 1) throw error;
          readyRetries += 1;
          continue;
        }
        readyRetries = 0;
        const invalidatedRace = attemptInvalidated.then(() => 'invalidated' as const);
        try {
          if (!step.canWakeViaAgentNet && !step.canWakeViaCompatLegacy) {
            const waitOnline = step.target.waitUntilOnline(remainingMs).then(() => 'online' as const);
            const winner = await Promise.race([waitOnline, invalidatedRace]);
            if (winner === 'invalidated') {
              waitOnline.catch(() => undefined);
              if (!isCurrentAttempt()) {
                throw Object.assign(new Error('Control link attempt superseded or closed'), {
                  code: 'LINK_NOT_OPEN',
                });
              }
              await waitOnline;
            }
          } else if (step.canWakeViaCompatLegacy) {
            const waitedTarget = step.target;
            let onCompatReady!: () => void;
            const compatReady = new Promise<'compat-legacy'>((resolve) => {
              onCompatReady = () => {
                const next = this.selectOpenLinkWaitTarget(client, deviceId);
                if (next.kind === 'ready' || (next.kind === 'wait' && next.target !== waitedTarget)) {
                  resolve('compat-legacy');
                }
              };
            });
            this.watchCompatLegacyOnline(onCompatReady, true);
            const waitOnline = step.target.waitUntilOnline(remainingMs).then(() => 'primary' as const);
            try {
              const winner = await Promise.race([waitOnline, compatReady, invalidatedRace]);
              if (winner === 'compat-legacy' || winner === 'invalidated') {
                waitOnline.catch(() => undefined);
                if (!isCurrentAttempt()) {
                  throw Object.assign(new Error('Control link attempt superseded or closed'), {
                    code: 'LINK_NOT_OPEN',
                  });
                }
              }
            } finally {
              this.watchCompatLegacyOnline(onCompatReady, false);
            }
          } else {
            const waitedTarget = step.target;
            let onPeerReady!: () => void;
            const peerReady = new Promise<'agent-net'>((resolve) => {
              onPeerReady = () => {
                const next = this.selectOpenLinkWaitTarget(client, deviceId);
                if (next.kind !== 'wait' || next.target !== waitedTarget) {
                  resolve('agent-net');
                }
              };
            });
            this.watchAgentNetPeerReady(deviceId, onPeerReady, true);
            const waitOnline = step.target.waitUntilOnline(remainingMs).then(() => 'legacy' as const);
            try {
              const winner = await Promise.race([waitOnline, peerReady, invalidatedRace]);
              if (winner === 'invalidated') {
                waitOnline.catch(() => undefined);
                if (!isCurrentAttempt()) {
                  throw Object.assign(new Error('Control link attempt superseded or closed'), {
                    code: 'LINK_NOT_OPEN',
                  });
                }
              } else if (winner === 'agent-net') {
                waitOnline.catch(() => undefined);
                if (!isCurrentAttempt()) {
                  throw Object.assign(new Error('Control link attempt superseded or closed'), {
                    code: 'LINK_NOT_OPEN',
                  });
                }
                if (!this.agentNetSocket?.session?.(deviceId)) {
                  const wakeDial = this.awaitAgentNetConnectSessionWithinBudget(
                    deviceId,
                    totalMonotonicDeadline,
                    totalWallDeadline,
                    attemptInvalidated,
                    isCurrentAttempt,
                  );
                  if (wakeDial) {
                    await wakeDial;
                  }
                }
              }
            } finally {
              this.watchAgentNetPeerReady(deviceId, onPeerReady, false);
            }
          }
        } catch (waitError) {
          const waitCode =
            waitError && typeof waitError === 'object' ? (waitError as { code?: unknown }).code : undefined;
          // If the compatibility client we were awaiting was stopped during a primary fallback
          // handoff and another usable/connecting carrier (e.g. the connecting primary fallback)
          // is now selected within the original readiness budget, switch to it instead of failing.
          if (waitCode === 'NOT_CONNECTED' && isCurrentAttempt() && deadline - Date.now() > 0) {
            const nextStep = this.selectOpenLinkWaitTarget(client, deviceId);
            if (
              nextStep.kind === 'ready' ||
              (nextStep.kind === 'wait' && nextStep.target !== step.target)
            ) {
              continue;
            }
          }
          // Preserve the original local readiness error (`not connected to relay`) on wait timeout
          // so BrowserThreadAggregator keeps it out of 15s runner backoff.
          if (waitCode === 'NOT_CONNECTED') throw error;
          throw waitError;
        }
        if (!isCurrentAttempt()) {
          throw Object.assign(new Error('Control link attempt superseded or closed'), {
            code: 'LINK_NOT_OPEN',
          });
        }
      }
    }
  }

  private watchAgentNetPeerReady(deviceId: string, onReady: () => void, watch: boolean): void {
    let waiters = this.agentNetPeerReadyWaiters.get(deviceId);
    if (watch) {
      if (!waiters) {
        waiters = new Set();
        this.agentNetPeerReadyWaiters.set(deviceId, waiters);
      }
      waiters.add(onReady);
      return;
    }
    waiters?.delete(onReady);
    if (waiters?.size === 0) this.agentNetPeerReadyWaiters.delete(deviceId);
  }

  private noteAgentNetPeerReady(deviceId: string): void {
    for (const notify of [...(this.agentNetPeerReadyWaiters.get(deviceId) ?? [])]) {
      notify();
    }
  }

  private watchCompatLegacyOnline(onOnline: () => void, watch: boolean): void {
    if (watch) {
      this.compatLegacyOnlineWaiters.add(onOnline);
    } else {
      this.compatLegacyOnlineWaiters.delete(onOnline);
    }
  }

  private noteCompatLegacyOnline(): void {
    for (const notify of [...this.compatLegacyOnlineWaiters]) {
      notify();
    }
  }

  peerSupportsCapability(deviceId: string, capability: string): boolean | undefined {
    const link = this.linkedDevices.get(deviceId);
    if (!link) return undefined;
    return (
      Array.isArray(link.accepted.capabilities) &&
      link.accepted.capabilities.includes(capability)
    );
  }

  private watchAgentNetPeerDisconnected(deviceId: string, onDisconnected: () => void, watch: boolean): void {
    let waiters = this.agentNetPeerDisconnectedWaiters.get(deviceId);
    if (watch) {
      if (!waiters) {
        waiters = new Set();
        this.agentNetPeerDisconnectedWaiters.set(deviceId, waiters);
      }
      waiters.add(onDisconnected);
      return;
    }
    waiters?.delete(onDisconnected);
    if (waiters?.size === 0) this.agentNetPeerDisconnectedWaiters.delete(deviceId);
  }

  private noteAgentNetPeerDisconnected(deviceId: string): void {
    for (const notify of [...(this.agentNetPeerDisconnectedWaiters.get(deviceId) ?? [])]) {
      notify();
    }
  }

  private noteAgentNetDirectoryUpdated(directory?: readonly DeviceView[]): void {
    const prevOnline = this.agentNetRosterOnline;
    const newlyOnline: string[] = [];
    const snapshotSeq = ++this.agentNetTopologySeq;
    this.lastAgentNetDirectorySeq = snapshotSeq;
    if (Array.isArray(directory)) {
      this.preserveKnownAgentNetPeersFromSocket(this.agentNetSocket);
      const next = new Map<string, boolean>();
      for (const view of directory) {
        const id = view?.certificate?.deviceId;
        if (typeof id === 'string') {
          this.knownAgentNetPeerIds.add(id);
          this.removedAgentNetPeers.delete(id);
          if (view.certificate) {
            this.knownAgentNetPeers.set(id, view.certificate);
          }
          const isOnline = view.online === true;
          next.set(id, isOnline);
          if (isOnline) {
            if (this.authenticatedPeerAgentNetMode.get(id) === false) {
              this.authenticatedPeerAgentNetMode.delete(id);
            }
            this.peerDirectoryOfflineSeq.delete(id);
            if (prevOnline !== null && prevOnline.get(id) !== true) {
              newlyOnline.push(id);
            }
          } else {
            this.peerDirectoryOfflineSeq.set(id, snapshotSeq);
          }
        }
      }
      for (const id of this.knownAgentNetPeerIds) {
        if (!next.has(id)) this.removedAgentNetPeers.add(id);
      }
      for (const id of this.knownAgentNetPeers.keys()) {
        if (!next.has(id)) this.removedAgentNetPeers.add(id);
      }
      for (const id of [...this.peerDirectoryOfflineSeq.keys()]) {
        if (!next.has(id)) this.peerDirectoryOfflineSeq.delete(id);
      }
      this.agentNetRosterOnline = next;
    }
    for (const notify of [...this.agentNetDirectoryWaiters]) {
      notify(directory);
    }
    for (const deviceId of newlyOnline) {
      if (
        !this.linkedDevices.has(deviceId) &&
        this.hasRecoveryIntent(deviceId) &&
        this.peerConnectionId.has(deviceId)
      ) {
        if (this.openingLinks.has(deviceId)) {
          // Preserve the roster-online transition until the unwinding attempt leaves openingLinks,
          // because identical subsequent roster snapshots will no longer look like newlyOnline.
          this.deferredDirectoryReopenPeers.add(deviceId);
        } else if (this.sessionLinks?.available(deviceId)) {
          this.recoverPeerLink(deviceId, 'session-reopen', { reopen: true });
        } else {
          this.reopenCachedAgentNetLink(deviceId, 'agent-net-reconnected');
        }
      }
    }
  }

  private watchPeerLinkInvalidated(
    deviceId: string,
    onInvalidated: (reason?: string) => void,
    watch: boolean,
  ): void {
    let waiters = this.peerLinkInvalidatedWaiters.get(deviceId);
    if (watch) {
      if (!waiters) {
        waiters = new Set();
        this.peerLinkInvalidatedWaiters.set(deviceId, waiters);
      }
      waiters.add(onInvalidated);
      return;
    }
    waiters?.delete(onInvalidated);
    if (waiters?.size === 0) this.peerLinkInvalidatedWaiters.delete(deviceId);
  }

  private notePeerLinkInvalidated(deviceId: string, reason?: string): void {
    for (const notify of [...(this.peerLinkInvalidatedWaiters.get(deviceId) ?? [])]) {
      notify(reason);
    }
  }

  private watchPeerRemoteDisabled(deviceId: string, onDisabled: () => void, watch: boolean): void {
    let waiters = this.peerRemoteDisabledWaiters.get(deviceId);
    if (watch) {
      if (!waiters) {
        waiters = new Set();
        this.peerRemoteDisabledWaiters.set(deviceId, waiters);
      }
      waiters.add(onDisabled);
      return;
    }
    waiters?.delete(onDisabled);
    if (waiters?.size === 0) this.peerRemoteDisabledWaiters.delete(deviceId);
  }

  private notePeerRemoteDisabled(deviceId: string): void {
    for (const notify of [...(this.peerRemoteDisabledWaiters.get(deviceId) ?? [])]) {
      notify();
    }
  }

  private hasLiveNonSharedRelayPath(deviceId: string): boolean {
    if (!this.peerConnectionId.has(deviceId)) return false;
    const snap = this.agentNetSocket?.peerSnapshot?.(deviceId);
    if (snap && typeof snap.usesSharedRelay === 'boolean') {
      return !snap.usesSharedRelay;
    }
    return this.agentNetSocket?.pathTo?.(deviceId) === 'direct';
  }

  /**
   * Waits for Agent-Net's own scheduled redial or an incoming peer redial to establish a fresh
   * channel/session without calling `connectSession()` (which would bypass peer redial backoff).
   * Wakes immediately on attempt invalidation (`closeDevice`, `stop`, permanent `link-close`),
   * remote-control disablement, or confirmed directory offline so callers never hang waiting on an
   * unrelated dial or the 30s budget.
   */
  private async waitForAgentNetSessionRecovery(
    deviceId: string,
    sessionBeforeAttempt: unknown,
    connectionIdBeforeAttempt: number | undefined,
    isCurrentAttempt: () => boolean,
    isDirectoryConfirmedOffline: () => boolean,
    isRemoteControlDisabled: () => boolean,
    remoteDisabled: Promise<void>,
    anyAccepted: Promise<unknown>,
    deadlineExceeded: Promise<never>,
    waitBudgetMs: number,
  ): Promise<'ready' | 'offline' | 'invalidated' | 'remote-disabled'> {
    const waitDeadline = performance.now() + Math.max(0, waitBudgetMs);
    const evaluate = (
      fromDirectory: boolean,
      directory?: readonly DeviceView[],
    ): 'ready' | 'offline' | 'invalidated' | 'remote-disabled' | null => {
      if (!isCurrentAttempt()) {
        return 'invalidated';
      }
      if (isRemoteControlDisabled()) {
        return 'remote-disabled';
      }
      const socket = this.agentNetSocket && !this.agentNetRefused ? this.agentNetSocket : null;
      if (!socket) return 'invalidated';
      const directoryOffline = fromDirectory
        ? Array.isArray(directory)
          ? this.isAgentNetRosterConfirmedOffline(deviceId)
          : !socket.supports?.(deviceId)
        : isDirectoryConfirmedOffline();
      // `onDirectory` reflects an authoritative roster refresh from the relay: even if a doomed
      // scheduled redial still keeps `canConnectSession()` temporarily true via `dialing`,
      // `supports()` (or the live roster entry) is already offline when the peer left the relay.
      // Exempt live direct / TURN paths (`usesSharedRelay === false`), which stay usable across a
      // shared-relay disconnect.
      if (!this.hasLiveNonSharedRelayPath(deviceId) && directoryOffline) {
        return 'offline';
      }
      const nextSession = socket.session?.(deviceId) ?? null;
      const nextConnectionId = this.peerConnectionId.get(deviceId);
      if (
        (nextSession !== null &&
          nextSession !== sessionBeforeAttempt &&
          Boolean(this.sessionLinks?.available(deviceId))) ||
        (nextConnectionId !== undefined && nextConnectionId !== connectionIdBeforeAttempt)
      ) {
        return 'ready';
      }
      if (!this.hasLiveNonSharedRelayPath(deviceId) && !socket.canConnectSession?.(deviceId)) {
        return 'offline';
      }
      return null;
    };

    const immediate = evaluate(false);
    if (immediate !== null) return immediate;
    if (waitBudgetMs <= 0) return 'offline';

    let resolveOutcome:
      | ((outcome: 'ready' | 'offline' | 'timeout' | 'invalidated' | 'remote-disabled') => void)
      | null = null;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    const onStateChange = () => {
      const next = evaluate(false);
      if (next !== null) resolveOutcome?.(next);
    };
    const onDirectoryUpdate = (directory?: readonly DeviceView[]) => {
      const next = evaluate(true, directory);
      if (next !== null) resolveOutcome?.(next);
    };
    this.watchAgentNetPeerReady(deviceId, onStateChange, true);
    this.watchAgentNetPeerDisconnected(deviceId, onStateChange, true);
    this.watchPeerLinkInvalidated(deviceId, onStateChange, true);
    this.agentNetDirectoryWaiters.add(onDirectoryUpdate);
    try {
      for (;;) {
        const remainingMs = Math.max(0, waitDeadline - performance.now());
        if (remainingMs <= 0) {
          const finalState = evaluate(false);
          return finalState === 'ready' ||
            finalState === 'invalidated' ||
            finalState === 'remote-disabled'
            ? finalState
            : 'offline';
        }
        const wait = new Promise<'ready' | 'offline' | 'timeout' | 'invalidated' | 'remote-disabled'>(
          (resolve) => {
            resolveOutcome = resolve;
          },
        );
        waitTimer = setTimeout(() => resolveOutcome?.('timeout'), remainingMs);
        let outcome: 'ready' | 'offline' | 'timeout' | 'invalidated' | 'remote-disabled' | 'accepted';
        try {
          outcome = await Promise.race([
            wait,
            remoteDisabled.then(() => 'remote-disabled' as const),
            anyAccepted.then(() => 'accepted' as const),
            deadlineExceeded,
          ]);
        } finally {
          resolveOutcome = null;
          if (waitTimer !== undefined) {
            clearTimeout(waitTimer);
            waitTimer = undefined;
          }
        }
        if (outcome === 'accepted') return 'ready';
        if (outcome === 'remote-disabled') {
          return isCurrentAttempt() ? 'remote-disabled' : 'invalidated';
        }
        // Recheck latest roster and carrier state after waking so a stale state-change wake
        // (e.g. offline -> online+session or ready -> shared-relay offline in the same turn)
        // never rejects a live replacement or dispatches a doomed open on a confirmed offline peer.
        const latest = evaluate(false);
        if (outcome === 'timeout') {
          return latest === 'ready' || latest === 'invalidated' || latest === 'remote-disabled'
            ? latest
            : 'offline';
        }
        if (latest !== null) return latest;
      }
    } finally {
      resolveOutcome = null;
      if (waitTimer !== undefined) clearTimeout(waitTimer);
      this.watchAgentNetPeerReady(deviceId, onStateChange, false);
      this.watchAgentNetPeerDisconnected(deviceId, onStateChange, false);
      this.watchPeerLinkInvalidated(deviceId, onStateChange, false);
      this.agentNetDirectoryWaiters.delete(onDirectoryUpdate);
    }
  }

  /**
   * Stateless wire-level guard for plaintext Device-Link WebSockets (`fallbackWs` and
   * `compatLegacy`). Because `DeviceLinkClient` skips `preSend` when replaying previously written
   * reliable frames (`writtenPreviously=true`), checking the actual invoke channel right before
   * every plaintext socket write guarantees an unauthorized `device-link:media:fetch` frame can
   * never leave the browser in plaintext — without guessing transport ACK acceptance or disturbing
   * unrelated invokes.
   */
  /**
   * Reliable `(dst, streamId, seq)` media frames previously written or rejected on a plaintext
   * `DeviceLinkClient` connection. Lets `guardPlaintextMediaSocket` distinguish a genuinely
   * replayable media frame from an initial send that `DeviceLinkClient` rolls back cleanly, so
   * unrelated pending chat/subscription frames on the same peer link are never disrupted.
   */
  private readonly plaintextMediaFrameHistory = new WeakMap<
    DeviceLinkClient,
    { written: Set<string>; rejected: Set<string> }
  >();

  private getPlaintextMediaFrameHistory(conn: DeviceLinkClient): {
    written: Set<string>;
    rejected: Set<string>;
  } {
    let entry = this.plaintextMediaFrameHistory.get(conn);
    if (!entry) {
      entry = { written: new Set(), rejected: new Set() };
      this.plaintextMediaFrameHistory.set(conn, entry);
    }
    return entry;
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
    const guardedChannelOf = (channel: unknown): string | null =>
      channel === DL_MEDIA_FETCH_CHANNEL || channel === DEVICE_REMOTE_SETTINGS_CHANNEL ? channel : null;
    const extractMediaInvoke = (
      data: string,
    ): {
      dst: string;
      channel: string;
      reliable: boolean;
      frameKey: string | null;
      rejectKey: string | null;
    } | null => {
      if (
        typeof data !== 'string' ||
        (!data.includes(DL_MEDIA_FETCH_CHANNEL) && !data.includes(DEVICE_REMOTE_SETTINGS_CHANNEL))
      ) {
        return null;
      }
      let env: Envelope;
      try {
        env = JSON.parse(data) as Envelope;
      } catch {
        return null;
      }
      if (env.kind !== 'invoke' || typeof env.dst !== 'string') return null;
      const parsed = parseTransportPayload(env.payload);
      if (parsed) {
        const frameKey = `${env.dst}\0${parsed.meta.streamId}\0${parsed.meta.seq}`;
        const rejectKey = `${frameKey}\0${typeof env.id === 'string' ? env.id : ''}`;
        if (parsed.meta.segment) {
          if (parsed.meta.segment.index !== 0) return null;
          const channel = guardedChannelOf(/^\{\s*"channel"\s*:\s*"([^"]+)"/.exec(parsed.data)?.[1]);
          return channel ? { dst: env.dst, channel, reliable: true, frameKey, rejectKey } : null;
        }
        try {
          const inner = JSON.parse(parsed.data) as { channel?: unknown };
          const channel = guardedChannelOf(inner?.channel);
          return channel ? { dst: env.dst, channel, reliable: true, frameKey, rejectKey } : null;
        } catch {
          return null;
        }
      }
      const channel = guardedChannelOf((env.payload as { channel?: unknown } | undefined)?.channel);
      return channel ? { dst: env.dst, channel, reliable: false, frameKey: null, rejectKey: null } : null;
    };

    const recordBounded = (set: Set<string>, key: string) => {
      if (set.size >= 256) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
      }
      set.add(key);
    };

    const assertPlaintextMediaAllowed = (data: string): { conn: DeviceLinkClient | null; frameKey: string | null } | null => {
      const match = extractMediaInvoke(data);
      if (!match) return null;
      const settings = match.channel === DEVICE_REMOTE_SETTINGS_CHANNEL;
      const refusal = settings ? 'DEVICE_SETTINGS_ENCRYPTED_ROUTE_REQUIRED' : 'AGENT_NET_ENCRYPTED_MEDIA_REQUIRED';
      if (!isCurrent()) {
        throw new Error(refusal);
      }
      const conn = match.reliable ? resolveConn() : null;
      if (
        !settings &&
        (!this.isKnownAgentNetPeer(match.dst) || this.isPeerAgentNetFallbackAuthenticated(match.dst))
      ) {
        return match.reliable && match.frameKey ? { conn, frameKey: match.frameKey } : null;
      }
      if (match.reliable && conn && match.frameKey && match.rejectKey) {
        const history = this.getPlaintextMediaFrameHistory(conn);
        // Include `env.id` in `rejectKey` so a fresh request reusing a rolled-back `seq` after
        // initial rejection is not misclassified as a replay of the earlier rejected frame.
        const isReplay = history.written.has(match.frameKey) || history.rejected.has(match.rejectKey);
        if (!isReplay) {
          // First rejection of an unwritten frame: let `DeviceLinkClient` roll back `!pending.sent`
          // cleanly without disrupting unrelated pending frames on this peer link.
          recordBounded(history.rejected, match.rejectKey);
        } else {
          // This exact reliable media sequence was previously written (or the same request ID
          // remained queued across retries); retire the unauthorized plaintext carrier cleanly.
          history.written.delete(match.frameKey);
          history.rejected.delete(match.rejectKey);
          const dst = match.dst;
          queueMicrotask(() => {
            if (!isCurrent()) return;
            if (
              !this.isOutboundOnAgentNetSession(dst) &&
              this.routedClient?.connectionFor?.(dst) === conn
            ) {
              this.remoteDisabledClosedPeers.add(dst);
              this.invalidatePeerLink(dst, { preserveTopics: true });
            }
            if (conn === this.routedClient) {
              DeviceLinkClient.prototype.closeLink.call(conn, dst, 'transport-timeout');
            } else {
              conn.closeLink(dst, 'transport-timeout');
            }
          });
        }
      }
      throw new Error(refusal);
    };

    const recordWritten = (written: { conn: DeviceLinkClient | null; frameKey: string | null } | null) => {
      if (written?.conn && written.frameKey) {
        const history = this.getPlaintextMediaFrameHistory(written.conn);
        recordBounded(history.written, written.frameKey);
      }
    };

    const rawSend = ws.send.bind(ws);
    ws.send = (data: string) => {
      const written = assertPlaintextMediaAllowed(data);
      rawSend(data);
      recordWritten(written);
    };
    if (typeof ws.sendGuarded === 'function') {
      const rawSendGuarded = ws.sendGuarded.bind(ws);
      ws.sendGuarded = (data: string, wireGuard: WsWireGuard) => {
        const written = assertPlaintextMediaAllowed(data);
        rawSendGuarded(data, wireGuard);
        recordWritten(written);
      };
    }
    return ws;
  }

  isCarrierEndToEndEncrypted(
    deviceId: string,
    carrier: 'session' | 'primary' | 'legacy' | 'other',
  ): boolean {
    if (carrier === 'session') return true;
    return (
      carrier === 'primary' &&
      Boolean(this.primaryEncrypted && !this.agentNetRefused && this.agentNetSocket?.supports(deviceId))
    );
  }

  private classifyOutboundCarrier(deviceId: string): 'session' | 'primary' | 'legacy' | 'other' {
    if (this.isOutboundOnAgentNetSession(deviceId)) return 'session';
    const routedConn =
      typeof this.routedClient?.connectionFor === 'function'
        ? this.routedClient.connectionFor(deviceId)
        : null;
    if (!routedConn) return 'other';
    const legacyConn =
      typeof this.routedClient?.legacyConnection === 'function'
        ? this.routedClient.legacyConnection()
        : null;
    if (legacyConn && routedConn === legacyConn) return 'legacy';
    if (this.routedClient instanceof RoutedDeviceLinkClient) {
      return routedConn === this.routedClient ? 'primary' : 'other';
    }
    return 'primary';
  }

  /**
   * TURN servers for a remote desktop picture from `peerDeviceId`, from the same account-scoped
   * endpoint Mobile and Desktop viewers use. Any failure leaves the public STUN servers.
   */
  loadRemoteDesktopIce(peerDeviceId: string): Promise<DesktopVideoIceConfig> {
    return resolveDesktopVideoIceConfig(() =>
      this.officialFetch<unknown>('device-link', remoteDesktopVideoIcePath(peerDeviceId), {
        timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
      }),
    );
  }

  async invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args: unknown[] = [],
    opts?: {
      timeoutMs?: number;
      /** Gives up sooner than the channel's own budget, for a call that is only useful in time. */
      maxTimeoutMs?: number;
      beforeDispatch?: () => void;
      /** Checked immediately before any initial wire write or deferred/retry transmission. */
      preSend?: () => void;
      /**
       * Checked against the concrete transport (`session` / `primary` / `legacy` / `other`)
       * that owns this queued invocation before dispatch and before every wire write/retry.
       */
      checkCarrier?: (carrier: 'session' | 'primary' | 'legacy' | 'other') => void;
      /** Runs once, when this call's request is first written to the link; never for a call that was refused before that. */
      onRequestWritten?: () => void;
      /** Never answer this call from an earlier identical call's result. */
      noResultCache?: boolean;
    },
  ): Promise<T> {
    const client = this.requireClient();
    const accepted = await this.ensureLink(deviceId);
    if (
      HISTORY_VIEW_CHANNELS.has(channel) &&
      (!Array.isArray(accepted.capabilities) ||
        !accepted.capabilities.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1))
    ) {
      throw new DeviceLinkError(
        'CHANNEL_NOT_ALLOWED',
        '[CHANNEL_NOT_ALLOWED] History view is unavailable',
      );
    }
    opts?.preSend?.();
    opts?.beforeDispatch?.();
    opts?.checkCarrier?.(this.classifyOutboundCarrier(deviceId));
    const defaultTimeoutMs = resolveRemoteInvokeTimeoutMs(channel, args, 'desktop');
    const raisedTimeoutMs =
      typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.max(defaultTimeoutMs ?? 0, opts.timeoutMs)
        : defaultTimeoutMs;
    const timeoutMs =
      typeof opts?.maxTimeoutMs === 'number' && Number.isFinite(opts.maxTimeoutMs) && opts.maxTimeoutMs > 0
        ? Math.min(raisedTimeoutMs ?? opts.maxTimeoutMs, opts.maxTimeoutMs)
        : raisedTimeoutMs;
    const linkEpochBeforeInvoke = this.peerLinkEpochs.get(deviceId) ?? 0;
    const payload = { channel, args };
    const carrierWrapped = Boolean(opts?.checkCarrier && this.carrierWrappedClients.has(client));
    if (carrierWrapped && opts?.checkCarrier) {
      this.carrierPreSendByPayload.set(payload, opts.checkCarrier);
    }
    const fallbackCarrierCheck =
      opts?.checkCarrier && !carrierWrapped
        ? () => opts.checkCarrier!(this.classifyOutboundCarrier(deviceId))
        : undefined;
    const effectivePreSend =
      opts?.preSend || fallbackCarrierCheck
        ? () => {
            opts?.preSend?.();
            fallbackCarrierCheck?.();
          }
        : undefined;
    const effectiveBeforeDispatch =
      opts?.beforeDispatch || fallbackCarrierCheck
        ? () => {
            opts?.beforeDispatch?.();
            fallbackCarrierCheck?.();
          }
        : undefined;
    let result: InvokeResultPayload;
    try {
      result = await client.invoke(
        deviceId,
        payload,
        timeoutMs,
        effectivePreSend || effectiveBeforeDispatch || opts?.onRequestWritten || opts?.noResultCache
          ? {
              ...(effectivePreSend ? { preSend: effectivePreSend } : {}),
              ...(effectiveBeforeDispatch ? { beforeDispatch: effectiveBeforeDispatch } : {}),
              ...(opts?.onRequestWritten ? { onRequestWritten: opts.onRequestWritten } : {}),
              ...(opts?.noResultCache ? { noResultCache: true } : {}),
            }
          : undefined,
      );
    } catch (error) {
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (
        (code === 'PEER_RESET' || code === 'LINK_NOT_OPEN') &&
        (this.peerLinkEpochs.get(deviceId) ?? 0) === linkEpochBeforeInvoke
      ) {
        this.invalidatePeerLink(deviceId, { preserveTopics: true });
      } else if (code === 'INVOKE_TIMEOUT') {
        this.notifyAgentNetRelayStalledIfApplicable(deviceId);
      }
      throw error;
    } finally {
      if (carrierWrapped) {
        this.carrierPreSendByPayload.delete(payload);
      }
    }
    if (!result.ok) {
      const code = result.error?.code ?? 'REMOTE_ERROR';
      const message = result.error?.message ?? 'Remote invocation failed';
      // `deviceAnswered`: the device replied with this error, as opposed to no reply arriving.
      throw Object.assign(new Error(`[${code}] ${message}`), { code, deviceAnswered: true });
    }
    return result.result as T;
  }

  async subscribe(deviceId: string, topics: Topic[], opts?: { force?: boolean }): Promise<void> {
    if (topics.length === 0) return;
    this.checkSuspendWakeBeforeTraffic(deviceId);
    const uniqueTopics = [...new Set(topics)];
    const client = this.requireClient();
    const existing = this.linkedDevices.get(deviceId);
    const linkHealthy = Boolean(existing && !client.needsLinkRecovery(deviceId));
    const pendingForDevice = this.pendingSubscribes.get(deviceId);

    if (!opts?.force) {
      const waitPromises: Promise<void>[] = [];
      const toSend: Topic[] = [];
      for (const topic of uniqueTopics) {
        if (linkHealthy && existing?.topics.has(topic)) continue;
        const inFlight = pendingForDevice?.get(topic);
        if (inFlight) {
          waitPromises.push(inFlight);
        } else {
          toSend.push(topic);
        }
      }
      if (toSend.length === 0) {
        if (waitPromises.length > 0) {
          await Promise.all([...new Set(waitPromises)]);
        }
        return;
      }
      if (toSend.length < uniqueTopics.length) {
        await Promise.all([
          ...new Set(waitPromises),
          this.subscribeTopicsNow(deviceId, toSend),
        ]);
        return;
      }
    }

    await this.subscribeTopicsNow(deviceId, uniqueTopics);
  }

  private async subscribeTopicsNow(deviceId: string, topics: Topic[]): Promise<void> {
    let devicePending = this.pendingSubscribes.get(deviceId);
    if (!devicePending) {
      devicePending = new Map();
      this.pendingSubscribes.set(deviceId, devicePending);
    }
    let resolveRun!: () => void;
    let rejectRun!: (err: unknown) => void;
    const run = new Promise<void>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });
    // Prevent unhandled-rejection noise when no concurrent caller joins `run`;
    // the caller of subscribeTopicsNow receives the rethrown error directly.
    run.catch(() => undefined);
    for (const topic of topics) {
      devicePending.set(topic, run);
    }
    const startGen = this.startGeneration;
    const linkEpoch = this.peerLinkEpochs.get(deviceId) ?? 0;
    try {
      await this.invoke(
        deviceId,
        DL_SUBSCRIBE_CHANNEL,
        [
          {
            topics,
            controllerName: this.auth.deviceName,
            capabilities: CONTROLLER_CAPABILITIES,
          },
        ],
        {
          beforeDispatch: () => {
            const currentPending = this.pendingSubscribes.get(deviceId);
            const stillWanted =
              currentPending !== undefined && topics.some((topic) => currentPending.get(topic) === run);
            if (
              this.startGeneration !== startGen ||
              (this.peerLinkEpochs.get(deviceId) ?? 0) !== linkEpoch ||
              this.isPeerOutboundExplicitlyClosed(deviceId) ||
              !stillWanted
            ) {
              throw Object.assign(new Error('Subscription canceled before dispatch'), {
                code: 'LINK_NOT_OPEN',
              });
            }
          },
        },
      );
      // Only mark subscribed if this request was not invalidated by a link-close or unsubscribe.
      const currentPending = this.pendingSubscribes.get(deviceId);
      const entry = this.linkedDevices.get(deviceId);
      if (entry && currentPending) {
        const rehydrate = this.rehydrateTopics.get(deviceId);
        for (const topic of topics) {
          if (currentPending.get(topic) === run) {
            entry.topics.add(topic);
            rehydrate?.delete(topic);
          }
        }
        if (rehydrate && rehydrate.size === 0) {
          this.rehydrateTopics.delete(deviceId);
        }
      }
      resolveRun();
    } catch (error) {
      rejectRun(error);
      throw error;
    } finally {
      const currentPending = this.pendingSubscribes.get(deviceId);
      if (currentPending) {
        for (const topic of topics) {
          if (currentPending.get(topic) === run) {
            currentPending.delete(topic);
          }
        }
        if (currentPending.size === 0) {
          this.pendingSubscribes.delete(deviceId);
        }
      }
    }
  }

  async unsubscribe(deviceId: string, topics: Topic[]): Promise<void> {
    if (topics.length === 0) return;
    const pendingForDevice = this.pendingSubscribes.get(deviceId);
    if (pendingForDevice) {
      for (const topic of topics) pendingForDevice.delete(topic);
      if (pendingForDevice.size === 0) this.pendingSubscribes.delete(deviceId);
    }
    const rehydrate = this.rehydrateTopics.get(deviceId);
    if (rehydrate) {
      for (const topic of topics) rehydrate.delete(topic);
      if (rehydrate.size === 0) this.rehydrateTopics.delete(deviceId);
    }
    const existingEntry = this.linkedDevices.get(deviceId);
    if (existingEntry) {
      for (const topic of topics) existingEntry.topics.delete(topic);
    }
    await this.invoke(deviceId, DL_UNSUBSCRIBE_CHANNEL, [
      {
        topics,
        controllerName: this.auth.deviceName,
      },
    ]);
    const entry = this.linkedDevices.get(deviceId);
    if (entry) {
      for (const topic of topics) entry.topics.delete(topic);
    }
  }

  async closeDevice(deviceId: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    this.invalidatePeerLink(deviceId, { preserveTopics: false });
    this.authenticatedPeerAgentNetMode.delete(deviceId);
    client.closeLink(deviceId, 'user', 'outbound');
    this.explicitlyClosedPeers.add(deviceId);
  }

  private isKnownAgentNetPeer(deviceId: string): boolean {
    if (this.agentNetRefused) return false;
    return Boolean(
      this.agentNetSocket?.knowsPeer?.(deviceId) ||
        this.knownAgentNetPeers.has(deviceId) ||
        this.knownAgentNetPeerIds.has(deviceId),
    );
  }

  /**
   * True only when the peer explicitly authenticated Agent-Net disabled mode over Device-Link
   * fallback (or Agent-Net itself was refused for this session), and is not currently active on
   * Agent-Net. Unknown or enabled modes stay fail-closed.
   */
  private isPeerAgentNetFallbackAuthenticated(deviceId: string): boolean {
    if (this.agentNetRefused) return true;
    return (
      this.authenticatedPeerAgentNetMode.get(deviceId) === false &&
      this.agentNetSocket?.supports(deviceId) !== true &&
      !this.previousAgentNetOnlinePeers.has(deviceId)
    );
  }

  private async resolvePeerAgentNetCertificate(
    deviceId: string,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ): Promise<{ cert: DeviceCertificate | null; directoryUnavailable: boolean }> {
    if (!this.agentNetApi || !this.agentNetIdentity || this.agentNetRefused) {
      return { cert: null, directoryUnavailable: false };
    }
    const rootKey = this.agentNetApi.rootPublicKey;
    const cached = this.agentNetSocket?.certificateFor(deviceId) ?? this.knownAgentNetPeers.get(deviceId);
    if (cached && verifyAgentNetCertificate(rootKey, cached)) {
      this.knownAgentNetPeers.set(deviceId, cached);
      return { cert: cached, directoryUnavailable: false };
    }
    // Reuse a recent successful directory discovery within the same upload batch so dropping
    // multiple files for a legacy non-Agent-Net peer does not fan out N `/directory` requests.
    const DIRECTORY_DISCOVERY_TTL_MS = 10_000;
    if (this.lastDirectorySuccessAt > 0 && Date.now() - this.lastDirectorySuccessAt < DIRECTORY_DISCOVERY_TTL_MS) {
      return { cert: null, directoryUnavailable: false };
    }
    // Share in-flight directory discovery across concurrent upload slots without letting one
    // caller's abort cancel sibling uploads; failures are never cached.
    const api = this.agentNetApi;
    const startGen = this.startGeneration;
    let flight = this.directoryDiscoveryInFlight;
    if (!flight) {
      const runDirectoryOnce = async (): Promise<boolean> => {
        const directory = await api.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS));
        if (this.startGeneration !== startGen) return false;
        for (const entry of directory) {
          if (verifyAgentNetCertificate(rootKey, entry.certificate)) {
            this.knownAgentNetPeers.set(entry.certificate.deviceId, entry.certificate);
          }
        }
        this.lastDirectorySuccessAt = Date.now();
        return true;
      };
      const nextFlight: { work: Promise<boolean>; waiters: number } = {
        work: Promise.resolve(false),
        waiters: 0,
      };
      nextFlight.work = (async () => {
        try {
          return await runDirectoryOnce();
        } catch (err) {
          if (
            this.startGeneration !== startGen ||
            nextFlight.waiters <= 0 ||
            !isTransientAgentNetMediaError(err, { treatUnabortedAbortAsTimeout: true })
          ) {
            return false;
          }
          await sleepWithAbort(this.mediaRetryDelayMs);
          if (this.startGeneration !== startGen || nextFlight.waiters <= 0) {
            return false;
          }
          try {
            return await runDirectoryOnce();
          } catch {
            return false;
          }
        }
      })().finally(() => {
        if (this.directoryDiscoveryInFlight === nextFlight) {
          this.directoryDiscoveryInFlight = null;
        }
      });
      this.directoryDiscoveryInFlight = nextFlight;
      flight = nextFlight;
    }

    flight.waiters += 1;
    let ok: boolean;
    try {
      ok = await raceWithAbort(flight.work, signal);
    } finally {
      flight.waiters = Math.max(0, flight.waiters - 1);
    }
    assertCurrent();
    if (!ok) {
      return { cert: null, directoryUnavailable: true };
    }
    const discovered = this.knownAgentNetPeers.get(deviceId);
    if (discovered && verifyAgentNetCertificate(rootKey, discovered)) {
      return { cert: discovered, directoryUnavailable: false };
    }
    return { cert: null, directoryUnavailable: false };
  }

  async uploadAttachment(
    deviceId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<NaraSerializedAttachment> {
    const targetId = deviceId.trim();
    if (!targetId) throw new Error('Target device is required');
    if (!Number.isSafeInteger(file.size) || file.size <= 0) {
      throw new Error('Cannot upload an empty file');
    }
    if (file.size > OSS_ATTACHMENT_MAX_BYTES) {
      throw new Error('File exceeds the 2 GB attachment limit');
    }

    let transportTag: 'init' | 'agent-net' | 'legacy-oss' = 'init';
    let uploadStage: 'init' | 'directory' | 'agent-net' | 'legacy-oss' = 'init';
    const uploadStartedAt = Date.now();

    const startGen = this.startGeneration;
    const startRegion = this.auth.getRegion();
    const startUserId = this.auth.getUserId();
    const isSameInitiatingSession = () =>
      this.startGeneration === startGen &&
      this.auth.getRegion() === startRegion &&
      this.auth.getUserId() === startUserId;
    const assertSameSession = () => {
      if (!isSameInitiatingSession()) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };
    const assertCurrent = () => {
      opts?.signal?.throwIfAborted();
      assertSameSession();
    };

    try {
      assertCurrent();
      if (this.startInFlight) {
        await raceWithAbort(this.startInFlight.catch(() => undefined), opts?.signal);
      }
      assertCurrent();
      const inferredMime = resolveUploadMimeType(file.name, file.type || undefined);
      const compressed = await compressBrowserImageForUpload(file, inferredMime, {
        signal: opts?.signal,
      });
      assertCurrent();
      const uploadBlob: Blob = compressed?.blob ?? file;
      const contentType = compressed?.mimeType ?? inferredMime;
      const peerFallbackAuthenticated = this.isPeerAgentNetFallbackAuthenticated(targetId);

      // Avoid racing ahead of Agent-Net member initialization right after page reload or
      // standby-to-leader startup, which would otherwise fall through to legacy OSS (CORS).
      if (
        !peerFallbackAuthenticated &&
        !this.agentNetRefused &&
        (!this.agentNetApi || !this.agentNetIdentity) &&
        startUserId &&
        (this.agentNetMemberInFlight !== null || this.client !== null)
      ) {
        try {
          await raceWithAbort(
            this.ensureAgentNetMemberSingleFlight(startRegion, startUserId, startGen),
            opts?.signal,
          );
        } catch (err) {
          if (opts?.signal?.aborted) throw err;
          assertSameSession();
          const msg = err instanceof Error ? err.message : String(err);
          if (/401|403|DEVICE_REENROLLMENT_REQUIRES_APPROVAL/.test(msg)) {
            this.agentNetRefused = true;
            this.log('warn', `Agent-Net 拒绝此设备 (${msg})，附件上传回退到 Device Link`);
          } else {
            throw err;
          }
        }
        assertCurrent();
      }

      uploadStage = 'directory';
      const { cert: peerCert, directoryUnavailable } = peerFallbackAuthenticated
        ? { cert: null, directoryUnavailable: false }
        : await this.resolvePeerAgentNetCertificate(targetId, assertCurrent, opts?.signal);
      assertCurrent();

      if (
        !peerCert &&
        !peerFallbackAuthenticated &&
        !this.agentNetRefused &&
        (this.isKnownAgentNetPeer(targetId) || directoryUnavailable)
      ) {
        throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
      }

      if (peerCert && this.agentNetApi && this.agentNetIdentity) {
        transportTag = 'agent-net';
        uploadStage = 'agent-net';
        const slot = computeOfficialAgentNetSlot(
          startRegion,
          this.auth.getPublicEndpoints().agentNetApiBaseUrl,
        );
        const uploaded = await uploadBrowserEncryptedMedia({
          api: this.agentNetApi,
          identity: this.agentNetIdentity,
          slot,
          recipientDeviceId: targetId,
          recipientTransportKey: peerCert.transportKey,
          size: uploadBlob.size,
          contentType,
          read: async (offset, length) =>
            new Uint8Array(await uploadBlob.slice(offset, offset + length).arrayBuffer()),
          signal: opts?.signal,
          onProgress: (loaded) => opts?.onProgress?.(loaded, uploadBlob.size),
          assertCurrent,
          chunkRetryDelayMs: this.mediaRetryDelayMs,
          onChunkRetry: (err) => {
            this.log(
              'warn',
              `附件分片上传瞬时失败，正在重试 [agent-net]（${uploadBlob.size} B，peer=${targetId.slice(0, 8)}）：${formatMediaUploadError(err)}`,
            );
          },
        });
        assertCurrent();
        const attachment = buildUploadedAttachment({
          ossKey: uploaded.key,
          name: file.name,
          size: uploadBlob.size,
          sha256: uploaded.sha256,
          mimeType: contentType,
        });
        if (attachment.category === 'image') {
          sentMediaPreviewCache.register(
            [attachment.url ?? attachment.path, `sha256:${attachment.sha256}`],
            uploadBlob,
            attachment.mimeType,
          );
        }
        return attachment;
      }

      transportTag = 'legacy-oss';
      uploadStage = 'legacy-oss';
      const sha256 = await sha256BlobHex(uploadBlob, { signal: opts?.signal });
      assertCurrent();
      const ext = uploadExtForName(file.name, contentType);
      const key =
        uploadBlob.size <= LEGACY_PROXY_UPLOAD_MAX_BYTES
          ? await this.uploadLegacyMediaViaProxy(uploadBlob, contentType, ext, {
              signal: opts?.signal,
              assertCurrent,
              assertSameSession,
            })
          : await this.uploadLegacyMediaDirect(uploadBlob, contentType, ext, {
              signal: opts?.signal,
              assertCurrent,
              assertSameSession,
            });
      try {
        assertCurrent();
        opts?.onProgress?.(uploadBlob.size, uploadBlob.size);
        const attachment = buildUploadedAttachment({
          ossKey: key,
          name: file.name,
          size: uploadBlob.size,
          sha256,
          mimeType: contentType,
        });
        if (attachment.category === 'image') {
          sentMediaPreviewCache.register(
            [attachment.url ?? attachment.path, `sha256:${attachment.sha256}`],
            uploadBlob,
            attachment.mimeType,
          );
        }
        return attachment;
      } catch (err) {
        await this.officialFetch('device-link', '/api/device-link/media', {
          method: 'DELETE',
          body: { key },
          timeoutMs: 5_000,
          assertCurrent: assertSameSession,
        }).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      if (!opts?.signal?.aborted) {
        this.log(
          'warn',
          `附件上传失败 [${transportTag}]（${file.size} B，peer=${targetId.slice(0, 8)}）：${formatMediaUploadError(err)}`,
        );
        const errObj =
          typeof err === 'object' && err !== null
            ? (err as { code?: unknown; status?: unknown; upstreamStatus?: unknown })
            : null;
        if (isSameInitiatingSession()) {
          const diagCode = classifyMediaUploadErrorCode(err);
          const safeErrorCode = sanitizeMediaUploadDiagnosticErrorCode(errObj?.code);
          const errStatus =
            typeof errObj?.status === 'number' && Number.isFinite(errObj.status) ? errObj.status : null;
          const upstreamStatus =
            typeof errObj?.upstreamStatus === 'number' && Number.isFinite(errObj.upstreamStatus)
              ? errObj.upstreamStatus
              : null;
          diagnosticsReporter.record({
            level: 'error',
            category: 'media-error',
            code: diagCode,
            message: `Attachment upload failed (${diagCode})`,
            runnerId: targetId,
            meta: {
              transport: transportTag,
              stage: uploadStage,
              status: errStatus,
              ...(upstreamStatus !== null ? { upstreamStatus } : {}),
              ...(safeErrorCode !== null ? { errorCode: safeErrorCode } : {}),
              sizeBucket: bucketMediaSizeBytes(file.size),
              durationMs: Math.max(0, Date.now() - uploadStartedAt),
            },
          });
        }
      }
      throw err;
    }
  }

  private async uploadLegacyMediaDirect(
    uploadBlob: Blob,
    contentType: string,
    ext: string,
    opts: { signal?: AbortSignal; assertCurrent: () => void; assertSameSession: () => void },
  ): Promise<string> {
    const presigned = await this.officialFetch<{
      putUrl?: string;
      key?: string;
      accelerateUrl?: string;
    }>('device-link', '/api/device-link/media/presign-put', {
      method: 'POST',
      body: {
        size: uploadBlob.size,
        contentType,
        ext,
      },
      timeoutMs: 12_000,
      signal: opts.signal,
      assertCurrent: opts.assertCurrent,
    });
    if (!presigned?.putUrl || !presigned?.key) {
      throw new Error('Invalid attachment upload URL');
    }

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'x-oss-object-acl': 'private',
    };
    const cleanupPresignedObject = async () => {
      await this.officialFetch('device-link', '/api/device-link/media', {
        method: 'DELETE',
        body: { key: presigned.key },
        timeoutMs: 5_000,
        assertCurrent: opts.assertSameSession,
      }).catch(() => undefined);
    };
    const urls = [
      presigned.putUrl,
      ...(presigned.accelerateUrl && presigned.accelerateUrl !== presigned.putUrl
        ? [presigned.accelerateUrl]
        : [presigned.putUrl]),
    ];

    try {
      let uploadedOk = false;
      let lastError: unknown;
      for (let attempt = 0; attempt < urls.length; attempt += 1) {
        opts.assertCurrent();
        try {
          const res = await fetch(urls[attempt]!, {
            method: 'PUT',
            headers,
            body: uploadBlob,
            signal: opts.signal,
          });
          opts.assertCurrent();
          if (res.ok) {
            uploadedOk = true;
            break;
          }
          const directCode =
            res.status === 408 || res.status === 504
              ? 'OSS_PUT_TIMEOUT'
              : res.status === 429
                ? 'OSS_PUT_RATE_LIMITED'
                : res.status === 413
                  ? 'MEDIA_TOO_LARGE'
                  : res.status >= 500
                    ? 'OSS_PUT_UPSTREAM_ERROR'
                    : 'OSS_PUT_REJECTED';
          lastError = Object.assign(new Error(`Attachment upload failed (HTTP ${res.status})`), {
            code: directCode,
            status: res.status,
            upstreamStatus: res.status,
          });
          if (res.status !== 408 && res.status !== 429 && res.status < 500) break;
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          lastError = err;
        }
      }
      if (!uploadedOk) {
        throw lastError instanceof Error ? lastError : new Error('Attachment upload failed');
      }
      return presigned.key;
    } catch (err) {
      await cleanupPresignedObject();
      throw err;
    }
  }

  private async uploadLegacyMediaViaProxy(
    uploadBlob: Blob,
    contentType: string,
    ext: string,
    opts: { signal?: AbortSignal; assertCurrent: () => void; assertSameSession: () => void },
  ): Promise<string> {
    opts.assertCurrent();
    const initialToken = await this.awaitBoundedToken(this.auth.getAccessToken(), opts.signal);
    opts.assertCurrent();
    if (!initialToken) {
      throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
        code: 'UNAUTHORIZED',
        status: 401,
      });
    }
    let token: string = initialToken;

    const putOnce = (route: 'default' | 'accelerate', authToken: string): Promise<Response> => {
      opts.assertCurrent();
      const params = new URLSearchParams({ ext });
      if (route === 'accelerate') {
        params.set('route', 'accelerate');
      }
      return fetch(`${this.proxyBase('device-link')}/media-upload?${params.toString()}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: {
          authorization: `Bearer ${authToken}`,
          'content-type': contentType,
        },
        body: uploadBlob,
        signal: opts.signal,
      });
    };

    let route: 'default' | 'accelerate' = 'default';
    let refreshedToken = false;
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      opts.assertCurrent();
      let response = await putOnce(route, token);
      if (!response.ok) {
        opts.assertCurrent();
      }
      if (response.status === 401 && !refreshedToken) {
        refreshedToken = true;
        await response.body?.cancel().catch(() => undefined);
        const refreshed = await this.awaitBoundedToken(this.auth.refreshAccessToken(), opts.signal);
        opts.assertCurrent();
        if (!refreshed) {
          throw Object.assign(new Error(translateRuntime('runtime.errSessionExpired')), {
            code: 'UNAUTHORIZED',
            status: 401,
          });
        }
        token = refreshed;
        response = await putOnce(route, token);
        if (!response.ok) {
          opts.assertCurrent();
        }
      }

      if (response.ok) {
        const headerKey = response.headers.get('x-nara-media-key')?.trim() ?? '';
        let bodyKey = '';
        try {
          const text = await response.text();
          if (text) {
            const raw = JSON.parse(text);
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              const candidate = (raw as { key?: unknown }).key;
              if (typeof candidate === 'string') {
                bodyKey = candidate.trim();
              }
            }
          }
        } catch (err) {
          if (!headerKey) {
            throw err;
          }
          if (opts.signal?.aborted) {
            await this.officialFetch('device-link', '/api/device-link/media', {
              method: 'DELETE',
              body: { key: headerKey },
              timeoutMs: 5_000,
              assertCurrent: opts.assertSameSession,
            }).catch(() => undefined);
            throw err;
          }
        }
        const key = bodyKey || headerKey;
        if (!key) {
          throw Object.assign(new Error('Invalid attachment upload response'), {
            code: 'INVALID_UPLOAD_RESPONSE',
            status: 502,
          });
        }
        return key;
      }

      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        const raw = text ? JSON.parse(text) : null;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
      const cleanupPendingKey =
        typeof parsed?.cleanupPendingKey === 'string' ? parsed.cleanupPendingKey.trim() : '';
      if (cleanupPendingKey) {
        await this.officialFetch('device-link', '/api/device-link/media', {
          method: 'DELETE',
          body: { key: cleanupPendingKey },
          timeoutMs: 5_000,
          assertCurrent: opts.assertSameSession,
        }).catch(() => undefined);
      }
      opts.assertCurrent();

      const code =
        typeof parsed?.code === 'string' && parsed.code.trim()
          ? parsed.code.trim()
          : `HTTP_${response.status}`;
      const message =
        typeof parsed?.error === 'string' && parsed.error.trim()
          ? parsed.error.trim()
          : typeof parsed?.message === 'string' && parsed.message.trim()
            ? parsed.message.trim()
            : `Attachment upload failed (HTTP ${response.status})`;
      const upstreamStatus =
        typeof parsed?.upstreamStatus === 'number' && Number.isFinite(parsed.upstreamStatus)
          ? parsed.upstreamStatus
          : undefined;
      const err = Object.assign(new Error(message), {
        code,
        status: response.status,
        ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      });
      const retryable = parsed?.retryable === true;
      if (attempt === 0 && retryable) {
        const retryAfterMs = parseRetryAfterHeaderMs(response.headers.get('retry-after'));
        if (retryAfterMs !== null) {
          if (retryAfterMs > MAX_LEGACY_UPLOAD_RETRY_AFTER_MS) {
            throw err;
          }
          if (retryAfterMs > 0) {
            await sleepWithAbort(retryAfterMs, opts.signal);
            opts.assertCurrent();
          }
        }
        route = parsed?.hasAccelerate === true ? 'accelerate' : 'default';
        lastError = err;
        continue;
      }
      throw err;
    }

    throw lastError instanceof Error ? lastError : new Error('Attachment upload failed');
  }

  async discardUploadedAttachment(attachment: { path: string }): Promise<void> {
    const ossKey = extractAttachmentOssKey(attachment.path);
    if (!ossKey) return;
    if (isAgentNetMediaReference(ossKey)) {
      const parsed = parseAgentNetMediaKey(ossKey);
      if (parsed && this.agentNetApi) {
        await this.agentNetApi
          .request('DELETE', `/media/${encodeURIComponent(parsed.id)}`, undefined, {
            signal: AbortSignal.timeout(3_000),
          })
          .catch(() => undefined);
      }
      return;
    }
    await this.officialFetch('device-link', '/api/device-link/media', {
      method: 'DELETE',
      body: { key: ossKey },
      timeoutMs: 5_000,
    }).catch(() => undefined);
  }

  private decodeBase64Bytes(base64: string): Uint8Array | null {
    if (!base64) return new Uint8Array(0);
    try {
      const binary = atob(base64);
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        out[i] = binary.charCodeAt(i);
      }
      return out;
    } catch {
      return null;
    }
  }

  private decodeBase64Into(
    base64: string,
    target: Uint8Array,
    offset: number,
    expectedBytes: number,
  ): boolean {
    try {
      const binary = atob(base64);
      if (binary.length !== expectedBytes || offset + expectedBytes > target.byteLength) {
        return false;
      }
      for (let i = 0; i < binary.length; i += 1) {
        target[offset + i] = binary.charCodeAt(i);
      }
      return true;
    } catch {
      return false;
    }
  }

  private isOutboundOnAgentNetSession(deviceId: string): boolean {
    if (this.agentNetRefused || this.isPeerAgentNetFallbackAuthenticated(deviceId)) {
      return false;
    }
    if (!this.routedClient || !this.sessionLinks) {
      return false;
    }
    return outboundOnSession(this.routedClient, this.sessionLinks, deviceId);
  }

  private enqueueFilePeerTransfer<T>(
    deviceId: string,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const prev = this.filePeerQueues.get(deviceId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.filePeerQueues.set(deviceId, tail);
    // Keep the queue occupied until `tail` (including any in-flight `prev`) actually settles,
    // so canceling a queued waiter cannot let a new transfer overlap an already-running one.
    void tail.finally(() => {
      if (this.filePeerQueues.get(deviceId) === tail) {
        this.filePeerQueues.delete(deviceId);
      }
    });

    const run = async (): Promise<T> => {
      try {
        await raceWithAbort(prev, signal);
        signal?.throwIfAborted();
        return await work();
      } finally {
        release();
      }
    };
    return run();
  }

  private async getFilePeerCaps(
    deviceId: string,
    startGen: number,
    signal?: AbortSignal,
  ): Promise<{ supported: boolean; streamTransport: boolean; transientError: unknown }> {
    const epoch = this.peerLinkEpochs.get(deviceId) ?? 0;
    const cached = this.filePeerCaps.get(deviceId);
    if (cached && cached.epoch === epoch) {
      return {
        supported: cached.supported,
        streamTransport: cached.streamTransport,
        transientError: null,
      };
    }

    // Share one in-flight capability probe per device and link epoch so multiple video cards
    // mounting together do not fan out duplicate RPCs and one card cancelling cannot break others.
    let flight = this.filePeerCapsInFlight.get(deviceId);
    if (!flight || flight.epoch !== epoch) {
      const created = {
        epoch,
        promise: this.invoke<{ version?: unknown; streamTransport?: unknown }>(
          deviceId,
          FILE_PEER_CHANNEL,
          [{ action: 'caps' }],
        )
          .then((caps) => {
            if (this.startGeneration !== startGen) {
              return { supported: false, streamTransport: false, transientError: null };
            }
            const supported = Boolean(caps && typeof caps === 'object');
            const streamTransport = caps?.streamTransport === true;
            this.filePeerCaps.set(deviceId, {
              epoch: this.peerLinkEpochs.get(deviceId) ?? epoch,
              supported,
              streamTransport,
            });
            return { supported, streamTransport, transientError: null };
          })
          .catch((error: unknown) => {
            if (this.startGeneration !== startGen) {
              return { supported: false, streamTransport: false, transientError: error };
            }
            const code =
              error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
            if (code === 'CHANNEL_NOT_ALLOWED') {
              this.filePeerCaps.set(deviceId, {
                epoch: this.peerLinkEpochs.get(deviceId) ?? epoch,
                supported: false,
                streamTransport: false,
              });
              return { supported: false, streamTransport: false, transientError: null };
            }
            return { supported: false, streamTransport: false, transientError: error };
          })
          .finally(() => {
            if (this.filePeerCapsInFlight.get(deviceId) === created) {
              this.filePeerCapsInFlight.delete(deviceId);
            }
          }),
      };
      this.filePeerCapsInFlight.set(deviceId, created);
      flight = created;
    }

    const result = await raceWithAbort(flight.promise, signal);
    signal?.throwIfAborted();
    if (this.startGeneration !== startGen) {
      throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
    }
    return result;
  }

  private async fetchMediaViaFilePeer(
    deviceId: string,
    url: string,
    expectedMimeType: string | undefined,
    maxBytes: number,
    startGen: number,
    signal?: AbortSignal,
    preview?: FilePeerPreview,
  ): Promise<{ url: string; mimeType: string; size: number; revoke: () => void }> {
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (this.startGeneration !== startGen) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };

    return this.enqueueFilePeerTransfer(deviceId, signal, async () => {
      assertCurrent();
      // Bind this entire file-stream transfer to the active Agent-Net session so a mid-transfer
      // session drop never recovers onto Device Link and sends file blocks over the control channel.
      const sessionLinks = this.sessionLinks;
      const pinnedStreamId = sessionLinks?.sessionStreamId?.(deviceId) ?? null;
      const isSameSession = (): boolean => {
        if (this.startGeneration !== startGen) return false;
        if (!this.isOutboundOnAgentNetSession(deviceId)) return false;
        if (this.sessionLinks !== sessionLinks) return false;
        if (pinnedStreamId !== null && sessionLinks?.sessionStreamId?.(deviceId) !== pinnedStreamId) {
          return false;
        }
        return true;
      };
      if (!isSameSession()) {
        throw new Error('FILE_PEER_UNAVAILABLE');
      }

      const invokeOnPinnedSession = async <T = unknown>(args: unknown[]): Promise<T> => {
        if (!isSameSession()) {
          throw new Error('FILE_PEER_UNAVAILABLE');
        }
        if (sessionLinks && typeof sessionLinks.invoke === 'function') {
          const timeoutMs = resolveRemoteInvokeTimeoutMs(FILE_PEER_CHANNEL, args, 'desktop');
          const res = await sessionLinks.invoke(
            deviceId,
            { channel: FILE_PEER_CHANNEL, args },
            timeoutMs,
            {
              preSend: () => {
                if (!isSameSession()) {
                  throw new Error('FILE_PEER_UNAVAILABLE');
                }
              },
            },
          );
          if (!res.ok) {
            const code = res.error?.code ?? 'REMOTE_ERROR';
            const message = res.error?.message ?? 'Remote invocation failed';
            throw Object.assign(new Error(`[${code}] ${message}`), { code, deviceAnswered: true });
          }
          return res.result as T;
        }
        return this.invoke<T>(deviceId, FILE_PEER_CHANNEL, args);
      };

      let connection: string | null = null;
      const openStreamConn = async (): Promise<string> => {
        const openPromise = invokeOnPinnedSession<{ connection?: unknown }>([
          { action: 'stream-open' },
        ]);
        // Prevent unhandled rejection if caller aborts before the RPC rejects.
        openPromise.catch(() => undefined);
        let opened: { connection?: unknown };
        try {
          opened = await raceWithAbort(openPromise, signal);
        } catch (err) {
          // If aborted while `stream-open` is still in flight, close the host slot as soon as
          // the late reply arrives within the same account/session.
          void openPromise
            .then((lateOpened) => {
              if (
                typeof lateOpened?.connection === 'string' &&
                lateOpened.connection &&
                isSameSession()
              ) {
                void invokeOnPinnedSession([
                  { action: 'close', connection: lateOpened.connection },
                ]).catch(() => undefined);
              }
            })
            .catch(() => undefined);
          throw err;
        }
        if (typeof opened?.connection !== 'string' || !opened.connection) {
          throw new Error('FILE_PEER_UNAVAILABLE');
        }
        // Record connection before assertCurrent() so `finally` frees it if aborted right on settlement.
        connection = opened.connection;
        assertCurrent();
        return connection;
      };

      try {
        try {
          connection = await openStreamConn();
        } catch (err) {
          if (signal?.aborted || this.startGeneration !== startGen || !isSameSession()) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('FILE_PEER_UNAVAILABLE') && !msg.includes('FILE_PEER_BUSY')) throw err;
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            }, 400);
            const onAbort = () => {
              clearTimeout(timer);
              reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
          });
          assertCurrent();
          connection = await openStreamConn();
        }

        const openedFile = await raceWithAbort(
          invokeOnPinnedSession<{
            ticket?: unknown;
            size?: unknown;
            mimeType?: unknown;
          }>([{ action: 'open', connection, url, ...(preview ? { preview } : {}) }]),
          signal,
        );
        assertCurrent();

        const ticket = typeof openedFile?.ticket === 'string' ? openedFile.ticket : '';
        const size = typeof openedFile?.size === 'number' ? openedFile.size : -1;
        if (!ticket || !Number.isSafeInteger(size) || size < 0) {
          throw new Error('FILE_PEER_UNAVAILABLE');
        }
        if (size > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
          throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
        }
        if (size > maxBytes) {
          throw createMediaExceedsMaxBytesError(size, maxBytes);
        }

        const mimeType =
          typeof openedFile?.mimeType === 'string' && openedFile.mimeType
            ? openedFile.mimeType
            : expectedMimeType || 'application/octet-stream';
        const out = new Uint8Array(size);
        const STREAM_READS_IN_FLIGHT_DIRECT = 4;
        const STREAM_READS_IN_FLIGHT_RELAY = 2;
        const maxInFlight = () =>
          this.agentNetSocket?.pathTo?.(deviceId) === 'direct'
            ? STREAM_READS_IN_FLIGHT_DIRECT
            : STREAM_READS_IN_FLIGHT_RELAY;
        const queue: Array<{ offset: number; bytes: number; data: Promise<unknown> }> = [];
        let next = 0;
        let queuedEnd = false;

        const fill = () => {
          const limit = maxInFlight();
          while (
            queue.length < limit &&
            !queuedEnd &&
            !signal?.aborted &&
            isSameSession()
          ) {
            const bytes = Math.min(FILE_PEER_WRITE_BATCH_BYTES, size - next);
            const data = invokeOnPinnedSession<unknown>([
              {
                action: 'stream-read',
                connection,
                ticket,
                offset: next,
                maxBytes: Math.max(1, bytes),
              },
            ]);
            // Prevent unhandled rejections if an earlier block fails or caller aborts.
            data.catch(() => undefined);
            queue.push({ offset: next, bytes, data });
            next += bytes;
            if (bytes === 0) queuedEnd = true;
          }
        };

        fill();
        while (queue.length > 0) {
          assertCurrent();
          const block = queue.shift()!;
          const base64 = await raceWithAbort(block.data, signal);
          assertCurrent();
          if (typeof base64 !== 'string') {
            throw new Error('FILE_PEER_BLOCK');
          }
          if (block.bytes === 0) {
            if (base64 !== '') {
              throw new Error('FILE_PEER_BLOCK');
            }
            break;
          }
          if (!this.decodeBase64Into(base64, out, block.offset, block.bytes)) {
            throw new Error('FILE_PEER_BLOCK');
          }
          fill();
        }
        if (!queuedEnd) {
          throw new Error('FILE_PEER_UNAVAILABLE');
        }

        assertCurrent();
        const blob = new Blob([out], { type: mimeType });
        const objectUrl = URL.createObjectURL(blob);
        return {
          url: objectUrl,
          mimeType: blob.type || mimeType,
          size,
          revoke: () => URL.revokeObjectURL(objectUrl),
        };
      } finally {
        // Only send `close` on the same pinned session; if the session dropped, the host's
        // `stopFilePeerStreams` already releases session-bound connections automatically.
        if (connection && isSameSession()) {
          void invokeOnPinnedSession([{ action: 'close', connection }]).catch(() => undefined);
        }
      }
    });
  }

  async fetchRemoteMedia(
    deviceId: string,
    url: string,
    opts?: {
      thumbnail?: boolean;
      sha256?: string;
      cacheVersion?: string;
      maxBytes?: number;
      requireBoundedPreflight?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
    const localHit = sentMediaPreviewCache.lookup(url, opts?.sha256);
    if (localHit) {
      return { url: localHit.url, mimeType: localHit.mimeType, size: localHit.size };
    }
    if (!isFetchableDesktopMediaUrl(url)) {
      throw new Error('Media URL cannot be fetched remotely');
    }

    opts?.signal?.throwIfAborted();
    const useThumbnail = opts?.thumbnail !== false;
    const explicitMaxBytes =
      typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
        ? opts.maxBytes
        : null;
    const inMemoryMaxBytes =
      explicitMaxBytes !== null
        ? Math.min(explicitMaxBytes, MAX_BROWSER_IN_MEMORY_MEDIA_BYTES)
        : MAX_BROWSER_IN_MEMORY_MEDIA_BYTES;
    const baseThumbCacheKey = useThumbnail
      ? buildRemoteThumbCacheKey(deviceId, url, opts?.cacheVersion, opts?.sha256)
      : null;
    if (baseThumbCacheKey) {
      const cachedThumb = remoteMediaCache.acquire(baseThumbCacheKey);
      if (cachedThumb) {
        if (explicitMaxBytes !== null && cachedThumb.entry.size > explicitMaxBytes) {
          cachedThumb.release();
          throw createMediaExceedsMaxBytesError(cachedThumb.entry.size, explicitMaxBytes);
        }
        if (cachedThumb.entry.revoke) {
          return {
            url: cachedThumb.entry.url,
            mimeType: cachedThumb.entry.mimeType,
            size: cachedThumb.entry.size,
            revoke: cachedThumb.release,
            ...(typeof cachedThumb.entry.expiresAt === 'number'
              ? { expiresAt: cachedThumb.entry.expiresAt }
              : {}),
          };
        }
        cachedThumb.release();
        return {
          url: cachedThumb.entry.url,
          mimeType: cachedThumb.entry.mimeType,
          size: cachedThumb.entry.size,
          ...(typeof cachedThumb.entry.expiresAt === 'number'
            ? { expiresAt: cachedThumb.entry.expiresAt }
            : {}),
        };
      }
    }
    // Only share the unrestricted thumbnail cache/coalescing slot when no caller-specific
    // `maxBytes` cap or `requireBoundedPreflight` gate is set; bounded/preflight thumbnail callers
    // run independently so they cannot join an unrestricted flight or poison another caller's cap.
    const cacheKey =
      baseThumbCacheKey && explicitMaxBytes === null && !opts?.requireBoundedPreflight
        ? baseThumbCacheKey
        : null;

    const startGen = this.startGeneration;
    const assertCurrent = (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      if (this.startGeneration !== startGen) {
        throw Object.assign(new Error('Session changed'), { code: 'SESSION_CHANGED' });
      }
    };

    const isCacheableMediaUrl = url.startsWith('cindy-media://') || url.startsWith('xdt-image://');
    const cleanupOneOffAgentNetMedia = (key: string) => {
      if (isCacheableMediaUrl || !key || !isAgentNetMediaReference(key) || !this.agentNetApi) {
        return;
      }
      const parsedKey = parseAgentNetMediaKey(key);
      if (!parsedKey) return;
      void this.agentNetApi
        .request('DELETE', `/media/${encodeURIComponent(parsedKey.id)}`, undefined, {
          signal: AbortSignal.timeout(3_000),
        })
        .catch(() => undefined);
    };

    type MediaFetchReply = {
      ossKey?: string;
      mimeType?: string;
      size?: number;
      inlineBase64?: string;
      transferRequired?: boolean;
    };

    const resolveOssKey = async (
      fetched: MediaFetchReply,
      signal?: AbortSignal,
    ): Promise<{
      url: string;
      mimeType: string;
      size: number;
      revoke?: () => void;
      expiresAt?: number;
    }> => {
      const ossKey = typeof fetched?.ossKey === 'string' ? fetched.ossKey : '';
      try {
        assertCurrent(signal);
        if (!ossKey) {
          throw new Error('Remote media fetch returned empty key');
        }

        if (
          typeof fetched.size === 'number' &&
          explicitMaxBytes !== null &&
          fetched.size > explicitMaxBytes
        ) {
          throw createMediaExceedsMaxBytesError(fetched.size, explicitMaxBytes);
        }

        if (isAgentNetMediaReference(ossKey)) {
          if (typeof fetched.size === 'number' && fetched.size > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
            throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
          }
          if (
            (!this.agentNetApi || !this.agentNetIdentity) &&
            !this.agentNetRefused &&
            (this.agentNetMemberInFlight !== null || this.client !== null)
          ) {
            const userId = this.auth.getUserId();
            if (userId) {
              await raceWithAbort(
                this.ensureAgentNetMemberSingleFlight(this.auth.getRegion(), userId, startGen),
                signal,
              ).catch(() => undefined);
              assertCurrent(signal);
            }
          }
          if (!this.agentNetApi || !this.agentNetIdentity) {
            throw new Error('Agent-Net is unavailable for encrypted media');
          }
          const opened = await openBrowserEncryptedMedia({
            api: this.agentNetApi,
            identity: this.agentNetIdentity,
            key: ossKey,
            signal,
            assertCurrent: () => assertCurrent(signal),
          });
          assertCurrent(signal);
          const blob = new Blob([opened.bytes as BlobPart], {
            type: opened.contentType || fetched.mimeType || 'application/octet-stream',
          });
          const objectUrl = URL.createObjectURL(blob);
          return {
            url: objectUrl,
            mimeType: blob.type,
            size: opened.size,
            revoke: () => URL.revokeObjectURL(objectUrl),
          };
        }

        // Never downgrade an Agent-Net peer to plaintext legacy OSS when fetching remote media,
        // unless the peer explicitly authenticated Agent-Net disabled mode over Device-Link fallback.
        if (this.isKnownAgentNetPeer(deviceId) && !this.isPeerAgentNetFallbackAuthenticated(deviceId)) {
          throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
        }

        const signed = await this.officialFetch<{ getUrl?: string }>(
          'device-link',
          '/api/device-link/media/presign-get',
          {
            method: 'POST',
            body: { key: ossKey },
            timeoutMs: 12_000,
            assertCurrent: () => assertCurrent(signal),
          },
        );
        if (!signed?.getUrl) {
          throw new Error('Invalid remote media URL');
        }
        return {
          url: signed.getUrl,
          mimeType: fetched.mimeType || 'application/octet-stream',
          size: typeof fetched.size === 'number' ? fetched.size : 0,
          // Presigned OSS URLs expire; bound cache lifetime so reopening a thread refreshes them.
          expiresAt: Date.now() + 5 * 60_000,
        };
      } finally {
        cleanupOneOffAgentNetMedia(ossKey);
      }
    };

    type OutboundCarrierKind = 'session' | 'primary' | 'legacy' | 'other';

    const requiresEncryptedMediaNow = (): boolean =>
      this.isKnownAgentNetPeer(deviceId) && !this.isPeerAgentNetFallbackAuthenticated(deviceId);

    const isCarrierEncryptedAgentNetNow = (carrier: OutboundCarrierKind): boolean => {
      if (carrier === 'session') return true;
      if (carrier === 'primary') {
        return Boolean(
          this.startGeneration === startGen &&
            this.primaryEncrypted &&
            !this.agentNetRefused &&
            this.agentNetSocket?.supports(deviceId),
        );
      }
      return false;
    };

    const isOutboundOnEncryptedAgentNetNow = (): boolean =>
      isCarrierEncryptedAgentNetNow(this.classifyOutboundCarrier(deviceId));

    const assertMediaCarrierSafe = (carrier: OutboundCarrierKind) => {
      if (requiresEncryptedMediaNow() && !isCarrierEncryptedAgentNetNow(carrier)) {
        throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      }
    };

    const canUseEncryptedUploadFallbackNow = (): boolean =>
      Boolean(this.agentNetApi && this.agentNetIdentity && isOutboundOnEncryptedAgentNetNow());

    const assertEncryptedUploadCarrierSafe = (carrier: OutboundCarrierKind) => {
      if (
        requiresEncryptedMediaNow() &&
        !(this.agentNetApi && this.agentNetIdentity && isCarrierEncryptedAgentNetNow(carrier))
      ) {
        throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      }
    };

    const assertEncryptedUploadRoute = () => {
      if (requiresEncryptedMediaNow() && !canUseEncryptedUploadFallbackNow()) {
        throw new Error('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      }
    };

    const invokeMediaFetchWithLateCleanup = async (
      reqPayload: Record<string, unknown>,
      signal?: AbortSignal,
      checkCarrier?: (carrier: OutboundCarrierKind) => void,
    ): Promise<MediaFetchReply> => {
      assertCurrent(signal);
      // Keep already-written, non-cancellable thumbnail `media:fetch` RPCs coalesced until they
      // settle so scrolling away and back joins the running host RPC instead of starting a second
      // upload, while cancelling abandoned RPCs before their first wire write and keying on
      // `cacheKey` to keep mutable path revisions isolated.
      const coalesceKey =
        cacheKey !== null
          ? `${cacheKey}\0p=${reqPayload.prepareOnly ? 1 : 0}\0t=${reqPayload.thumbnail ? 1 : 0}\0s=${reqPayload.skipCache ? 1 : 0}`
          : null;
      const maybeCleanupAbandoned = (entry: {
        waiters: number;
        settledReply: Record<string, unknown> | null;
        handedOff: boolean;
        cleanedUp: boolean;
      }) => {
        if (entry.cleanedUp || entry.handedOff || entry.waiters !== 0) return;
        const reply = entry.settledReply;
        if (
          this.startGeneration === startGen &&
          typeof reply?.ossKey === 'string' &&
          reply.ossKey
        ) {
          entry.cleanedUp = true;
          if (coalesceKey && this.mediaFetchRpcInFlight.get(coalesceKey) === entry) {
            this.mediaFetchRpcInFlight.delete(coalesceKey);
          }
          cleanupOneOffAgentNetMedia(reply.ossKey);
        }
      };

      let flight = coalesceKey ? this.mediaFetchRpcInFlight.get(coalesceKey) : undefined;
      if (flight && (flight.gen !== startGen || flight.cleanedUp)) {
        flight = undefined;
      }
      if (!flight) {
        const created = {
          gen: startGen,
          waiters: 1,
          written: false,
          settledReply: null as Record<string, unknown> | null,
          handedOff: false,
          cleanedUp: false,
          promise: Promise.resolve({} as MediaFetchReply),
        };
        const checkBeforeWrite = () => {
          if (!created.written && created.waiters === 0) {
            if (coalesceKey && this.mediaFetchRpcInFlight.get(coalesceKey) === created) {
              this.mediaFetchRpcInFlight.delete(coalesceKey);
            }
            throw new DOMException('Aborted', 'AbortError');
          }
          // When tests spy on `controller.invoke` directly (or use an unwrapped mock client),
          // invoke `checkCarrier` here too so `beforeDispatch`/`preSend` guards stay active.
          if (checkCarrier && (!this.client || !this.carrierWrappedClients.has(this.client))) {
            checkCarrier(this.classifyOutboundCarrier(deviceId));
          }
        };
        created.promise = this.invoke<MediaFetchReply>(
          deviceId,
          DL_MEDIA_FETCH_CHANNEL,
          [reqPayload],
          {
            beforeDispatch: checkBeforeWrite,
            preSend: checkBeforeWrite,
            onRequestWritten: () => {
              created.written = true;
            },
            ...(checkCarrier ? { checkCarrier } : {}),
          },
        );
        // Retire the flight from `mediaFetchRpcInFlight` on settlement before cleaning up any
        // abandoned one-off encrypted object so a returning viewer cannot join a deleting key.
        void created.promise.then(
          (late) => {
            if (coalesceKey && this.mediaFetchRpcInFlight.get(coalesceKey) === created) {
              this.mediaFetchRpcInFlight.delete(coalesceKey);
            }
            created.settledReply = late;
            maybeCleanupAbandoned(created);
          },
          () => {
            if (coalesceKey && this.mediaFetchRpcInFlight.get(coalesceKey) === created) {
              this.mediaFetchRpcInFlight.delete(coalesceKey);
            }
          },
        );
        if (coalesceKey) {
          this.mediaFetchRpcInFlight.set(coalesceKey, created);
        }
        flight = created;
      } else {
        flight.waiters += 1;
      }

      const activeFlight = flight;
      let releasedWaiter = false;
      const releaseWaiter = () => {
        if (releasedWaiter) return;
        releasedWaiter = true;
        activeFlight.waiters = Math.max(0, activeFlight.waiters - 1);
      };
      // Decrement `waiters` synchronously when the caller aborts so an already-open `ensureLink()`
      // continuation running in the next microtask immediately sees `waiters === 0` before dispatch.
      const onSignalAbort = () => {
        releaseWaiter();
        maybeCleanupAbandoned(activeFlight);
      };
      if (signal?.aborted) {
        onSignalAbort();
        assertCurrent(signal);
      }
      signal?.addEventListener('abort', onSignalAbort, { once: true });

      let reply: MediaFetchReply;
      try {
        reply = (await raceWithAbort(activeFlight.promise, signal)) as MediaFetchReply;
      } catch (error) {
        releaseWaiter();
        maybeCleanupAbandoned(activeFlight);
        throw error;
      } finally {
        signal?.removeEventListener('abort', onSignalAbort);
      }
      releaseWaiter();
      if (signal?.aborted || this.startGeneration !== startGen) {
        if (!activeFlight.settledReply) {
          activeFlight.settledReply = reply;
        }
        maybeCleanupAbandoned(activeFlight);
        assertCurrent(signal);
      }
      activeFlight.handedOff = true;
      return reply;
    };

    const fetchViaUploadOnce = async (
      skipCache: boolean,
      signal?: AbortSignal,
      includeThumbnail = useThumbnail,
    ) => {
      assertCurrent(signal);
      assertEncryptedUploadRoute();
      const fetched = await invokeMediaFetchWithLateCleanup(
        {
          url,
          ...(includeThumbnail ? { thumbnail: true } : {}),
          ...(skipCache ? { skipCache: true } : {}),
        },
        signal,
        assertEncryptedUploadCarrierSafe,
      );

      if (typeof fetched?.inlineBase64 === 'string' && fetched.inlineBase64.length > 0) {
        const compactBase64 = fetched.inlineBase64.replace(/\s+/g, '');
        const padding = compactBase64.endsWith('==') ? 2 : compactBase64.endsWith('=') ? 1 : 0;
        const decodedSize = Math.max(0, Math.floor((compactBase64.length * 3) / 4) - padding);
        const size = typeof fetched.size === 'number' ? fetched.size : decodedSize;
        const effectiveSize = Math.max(size, decodedSize);
        if (explicitMaxBytes !== null && effectiveSize > explicitMaxBytes) {
          throw createMediaExceedsMaxBytesError(effectiveSize, explicitMaxBytes);
        }
        if (effectiveSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
          throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
        }
        const mimeType = fetched.mimeType || 'image/webp';
        return {
          url: `data:${mimeType};base64,${fetched.inlineBase64}`,
          mimeType,
          size: effectiveSize,
        };
      }

      return resolveOssKey(fetched, signal);
    };

    const runUploadWithRetry = async (signal?: AbortSignal, includeThumbnail = useThumbnail) => {
      try {
        return await fetchViaUploadOnce(false, signal, includeThumbnail);
      } catch (error) {
        const status =
          error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
        const code =
          error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        if (status === 404 || code === 'NOT_FOUND') {
          return fetchViaUploadOnce(true, signal, includeThumbnail);
        }
        throw error;
      }
    };

    const isFilePeerTransportStallError = (error: unknown): boolean => {
      if (!error || typeof error !== 'object') return false;
      const code = (error as { code?: unknown }).code;
      return code === 'INVOKE_TIMEOUT' || code === 'BACKPRESSURE';
    };

    const isFilePeerRecoverableError = (error: unknown): boolean => {
      if (!error || typeof error !== 'object') return false;
      const err = error as { code?: unknown; message?: unknown };
      if (err.code === 'SESSION_CHANGED' || err.code === 'MEDIA_EXCEEDS_MAX_BYTES') return false;
      if (isFilePeerTransportStallError(error)) return true;
      const msg = typeof err.message === 'string' ? err.message : '';
      return (
        err.code === 'CHANNEL_NOT_ALLOWED' ||
        msg.includes('FILE_PEER_UNAVAILABLE') ||
        msg.includes('FILE_PEER_BUSY') ||
        msg.includes('FILE_PEER_BLOCK') ||
        msg.includes('FILE_PEER_TIMEOUT')
      );
    };

    const fetchViaPrepareOrFilePeer = async (
      signal?: AbortSignal,
      prepareOpts?: {
        includeThumbnail?: boolean;
        previewFilePeer?: boolean;
        retryThumbnailOnUpload?: boolean;
        onTransferRequired?: () => void;
      },
    ) => {
      assertCurrent(signal);
      const includeThumbnail = prepareOpts?.includeThumbnail === true;
      const previewFilePeer = prepareOpts?.previewFilePeer ?? includeThumbnail;
      // Automatic previews must not trigger unbounded uploads on older hosts that ignore `prepareOnly`.
      let preflightCaps: { supported: boolean; streamTransport: boolean; transientError: unknown } | null = null;
      if (opts?.requireBoundedPreflight) {
        preflightCaps = await this.getFilePeerCaps(deviceId, startGen, signal);
        assertCurrent(signal);
        if (preflightCaps.transientError) {
          throw preflightCaps.transientError;
        }
        if (!preflightCaps.supported) {
          throw createMediaPreflightUnsupportedError();
        }
      }

      // Let `invoke()` / `ensureLink()` finish any in-progress link handshake or compatibility probe
      // before validating the selected carrier via `beforeDispatch` / `preSend` / `checkCarrier` and
      // the plaintext socket wire guard right before any frame hits the wire.
      const prepared = await invokeMediaFetchWithLateCleanup(
        {
          url,
          prepareOnly: true,
          ...(includeThumbnail ? { thumbnail: true } : {}),
        },
        signal,
        assertMediaCarrierSafe,
      );

      if (
        typeof prepared?.inlineBase64 === 'string' &&
        (prepared.inlineBase64.length > 0 || prepared.size === 0)
      ) {
        const compactBase64 = prepared.inlineBase64.replace(/\s+/g, '');
        const padding = compactBase64.endsWith('==') ? 2 : compactBase64.endsWith('=') ? 1 : 0;
        const estimatedDecodedSize =
          compactBase64.length > 0
            ? Math.max(0, Math.floor((compactBase64.length * 3) / 4) - padding)
            : 0;
        const declaredSize = typeof prepared.size === 'number' ? prepared.size : estimatedDecodedSize;
        const preCheckSize = Math.max(declaredSize, estimatedDecodedSize);
        if (explicitMaxBytes !== null && preCheckSize > explicitMaxBytes) {
          throw createMediaExceedsMaxBytesError(preCheckSize, explicitMaxBytes);
        }
        if (preCheckSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
          throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
        }
        if (includeThumbnail && prepared.inlineBase64.length > 0) {
          const mimeType = prepared.mimeType || 'image/webp';
          return {
            url: `data:${mimeType};base64,${prepared.inlineBase64}`,
            mimeType,
            size: preCheckSize,
          };
        }
        const bytes = this.decodeBase64Bytes(prepared.inlineBase64);
        if (!bytes) {
          throw new Error('Invalid inline media payload');
        }
        const effectiveSize = Math.max(declaredSize, bytes.byteLength);
        if (explicitMaxBytes !== null && effectiveSize > explicitMaxBytes) {
          throw createMediaExceedsMaxBytesError(effectiveSize, explicitMaxBytes);
        }
        if (effectiveSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
          throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
        }
        const mimeType = prepared.mimeType || 'application/octet-stream';
        const blob = new Blob([bytes as BlobPart], { type: mimeType });
        const objectUrl = URL.createObjectURL(blob);
        return {
          url: objectUrl,
          mimeType: blob.type || mimeType,
          size: bytes.byteLength,
          revoke: () => URL.revokeObjectURL(objectUrl),
        };
      }

      if (prepared?.transferRequired === true) {
        prepareOpts?.onTransferRequired?.();
        const declaredSize = typeof prepared.size === 'number' ? prepared.size : 0;
        // For thumbnail preview streams (`open.preview`), `declaredSize` is the original file
        // while `open` may return a smaller WebP preview; enforce `maxBytes` on `openedFile.size`
        // inside `fetchMediaViaFilePeer` before allocating or reading bytes.
        if (!previewFilePeer && explicitMaxBytes !== null && declaredSize > explicitMaxBytes) {
          throw createMediaExceedsMaxBytesError(declaredSize, explicitMaxBytes);
        }

        if (this.isOutboundOnAgentNetSession(deviceId)) {
          const caps = preflightCaps ?? (await this.getFilePeerCaps(deviceId, startGen, signal));
          if (caps.streamTransport) {
            if (!previewFilePeer && declaredSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
              throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
            }
            try {
              return await this.fetchMediaViaFilePeer(
                deviceId,
                url,
                prepared.mimeType,
                inMemoryMaxBytes,
                startGen,
                signal,
                previewFilePeer
                  ? { maxWidth: FILE_PEER_PREVIEW_DEFAULT_WIDTH, format: 'webp' }
                  : undefined,
              );
            } catch (error) {
              const uploadBlockedByOriginalSize =
                (explicitMaxBytes !== null && declaredSize > explicitMaxBytes) ||
                (requiresEncryptedMediaNow() && declaredSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES);
              if (
                signal?.aborted ||
                this.startGeneration !== startGen ||
                !isFilePeerRecoverableError(error) ||
                (isFilePeerTransportStallError(error) && uploadBlockedByOriginalSize) ||
                (requiresEncryptedMediaNow() && !canUseEncryptedUploadFallbackNow())
              ) {
                throw error;
              }
            }
          }
        }
        if (explicitMaxBytes !== null && declaredSize > explicitMaxBytes) {
          throw createMediaExceedsMaxBytesError(declaredSize, explicitMaxBytes);
        }
        // Fail closed before issuing an upload-capable `media:fetch` RPC when a known Agent-Net
        // peer cannot guarantee an encrypted Agent-Net media upload (e.g., session dropped onto
        // Device Link without authenticated fallback or missing Agent-Net decryption identity).
        assertEncryptedUploadRoute();
        // Once `filePeer` preview/streaming is unavailable, an encrypted Agent-Net upload would
        // be decrypted into browser memory by `resolveOssKey`; fail before asking the host to
        // upload an original that exceeds `MAX_BROWSER_IN_MEMORY_MEDIA_BYTES`.
        if (requiresEncryptedMediaNow() && declaredSize > MAX_BROWSER_IN_MEMORY_MEDIA_BYTES) {
          throw new Error('MEDIA_TOO_LARGE_FOR_BROWSER');
        }
        // When `prepareOnly` already requested `thumbnail: true`, `transferRequired` means the host
        // already attempted thumbnail rendering and fell through to full transfer, so omit
        // `thumbnail: true` to avoid a duplicate render. When `requireBoundedPreflight` skipped
        // `thumbnail: true` on `prepareOnly`, request it now so the host can return a small inline
        // WebP instead of uploading the full original.
        return runUploadWithRetry(signal, prepareOpts?.retryThumbnailOnUpload === true);
      }

      // Compatibility path: older host ignored `prepareOnly` and returned an OSS key directly.
      // Preserve one-shot stale-cache recovery (`skipCache: true`) on 404/NOT_FOUND.
      try {
        return await resolveOssKey(prepared, signal);
      } catch (error) {
        const status =
          error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
        const code =
          error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        if (status === 404 || code === 'NOT_FOUND') {
          return fetchViaUploadOnce(true, signal);
        }
        throw error;
      }
    };

    const runFetch = async (signal?: AbortSignal) => {
      // For `requireBoundedPreflight`, omit `thumbnail: true` from `prepareOnly` because older
      // hosts that support `file-peer caps` but predate #16218 skip `prepareOnly` when `thumbnail`
      // is set and fall through to an unbounded upload; still request file-peer WebP preview if
      // `useThumbnail` is true.
      if (!useThumbnail || opts?.requireBoundedPreflight) {
        return fetchViaPrepareOrFilePeer(signal, {
          includeThumbnail: false,
          previewFilePeer: useThumbnail,
          retryThumbnailOnUpload: useThumbnail,
        });
      }
      // Send `prepareOnly: true` alongside `thumbnail: true` so current hosts return
      // `inlineBase64` or `transferRequired: true` for non-thumbnailable media (e.g. GIFs)
      // instead of falling through to a slow plaintext OSS upload.
      let sawTransferRequired = false;
      try {
        return await fetchViaPrepareOrFilePeer(signal, {
          includeThumbnail: true,
          onTransferRequired: () => {
            sawTransferRequired = true;
          },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const shouldRescueEncryptedPeer =
          !sawTransferRequired &&
          this.isKnownAgentNetPeer(deviceId) &&
          !this.isPeerAgentNetFallbackAuthenticated(deviceId) &&
          isOutboundOnEncryptedAgentNetNow() &&
          (msg.includes('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED') ||
            msg.includes('AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED'));
        if (!shouldRescueEncryptedPeer || signal?.aborted || this.startGeneration !== startGen) {
          throw error;
        }
        // Older hosts (pre-#16218) skip `prepareOnly` when `thumbnail: true` is set; retry
        // once without `thumbnail` so they honor `prepareOnly` and stream over filePeer.
        try {
          return await fetchViaPrepareOrFilePeer(signal);
        } catch {
          throw error;
        }
      }
    };

    if (cacheKey) {
      // Share one in-flight thumbnail load across concurrent viewers with a ref-counted abort
      // signal: one viewer leaving keeps the transfer alive for other viewers, while the last
      // viewer leaving aborts queued/in-flight filePeer streams and frees the device queue.
      const acquired = await remoteMediaCache.acquireOrLoad(
        cacheKey,
        (loadSignal) => runFetch(loadSignal),
        opts?.signal,
      );
      try {
        assertCurrent(opts?.signal);
      } catch (error) {
        acquired.release();
        throw error;
      }
      if (acquired.entry.revoke) {
        return {
          url: acquired.entry.url,
          mimeType: acquired.entry.mimeType,
          size: acquired.entry.size,
          revoke: acquired.release,
          ...(typeof acquired.entry.expiresAt === 'number'
            ? { expiresAt: acquired.entry.expiresAt }
            : {}),
        };
      }
      acquired.release();
      return {
        url: acquired.entry.url,
        mimeType: acquired.entry.mimeType,
        size: acquired.entry.size,
        ...(typeof acquired.entry.expiresAt === 'number'
          ? { expiresAt: acquired.entry.expiresAt }
          : {}),
      };
    }

    return runFetch(opts?.signal);
  }
}
