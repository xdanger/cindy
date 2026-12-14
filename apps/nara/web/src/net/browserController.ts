import {
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  remoteDesktopVideoIcePath,
  resolveDesktopVideoIceConfig,
  type DesktopVideoIceConfig,
} from '@cindy/device-link';
import type { ControllerStatus, RunnerDevice } from '../types';
import type { BrowserAuth } from './browserAuth';
import {
  bindContextMethods,
  installContextMethods,
  type BoundContextMethods,
} from './contextBind';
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
import * as enrollment from './controller/enrollment';
import * as lifecycle from './controller/lifecycle';
import { buildLinkOpenPayload, ensureControllerLink } from './controller/linkConnector';
import { isCarrierEndToEndEncrypted } from './controller/mediaGuard';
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
import * as suspendWatch from './controller/suspendWatch';
import {
  createControllerState,
  type ControllerContext,
  type ControllerInvokeOptions,
  type OfficialFetchOptions,
  type StartControllerOptions,
  type StopControllerOptions,
} from './controller/types';
import { getCoreWasmUrl, preloadCoreWasmModule } from './controller/wasmLoader';
import type { BrowserControllerEvent } from './runtimeContract';

export type { BrowserControllerEvent, DeviceListSnapshotMeta, DirectoryPresenceMergeInput };
export {
  AUTH_TOKEN_WAIT_TIMEOUT_MS,
  DEFAULT_MEDIA_RETRY_DELAY_MS,
  DIRECTORY_FETCH_TIMEOUT_MS,
  LINK_OPEN_BUDGET_MS,
  OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS,
  attachDeviceListSnapshotMeta,
  getCoreWasmUrl,
  getDeviceListSnapshotMeta,
  overlayPresenceOnDirectory,
  preloadCoreWasmModule,
};

const PUBLIC_CONTROLLER_METHODS = {
  hasNewerOnlinePresence,
  reconcileDevicesWithLivePresence,
  hasValidCachedAgentNetCertificate: enrollment.hasValidCachedAgentNetCertificate,
  rejoinDevice: rejoinControllerDevice,
  listDevices: listControllerDevices,
  renameDevice: renameControllerDevice,
  deleteDevice: deleteControllerDevice,
  ensureLink: ensureControllerLink,
  isCarrierEndToEndEncrypted,
  subscribe: subscribeController,
  unsubscribe: unsubscribeController,
  closeDevice: closeControllerDevice,
  uploadAttachment: uploadControllerAttachment,
  discardUploadedAttachment: discardControllerUploadedAttachment,
  fetchRemoteMedia: fetchControllerRemoteMedia,
};

const CONTROLLER_COORDINATORS = {
  checkSuspendWakeBeforeTraffic: suspendWatch.checkSuspendWakeBeforeTraffic,
  installLifecycleListeners: suspendWatch.installLifecycleListeners,
  disposeLifecycleListeners: suspendWatch.disposeLifecycleListeners,
  consumePendingSuspendEvidence: suspendWatch.consumePendingSuspendEvidence,
  proxyBase: enrollment.proxyBase,
  awaitBoundedToken: (_ctx: ControllerContext, work: Promise<string | null>, signal?: AbortSignal) =>
    enrollment.awaitBoundedToken(work, signal),
  identityStorageKey: enrollment.identityStorageKey,
  loadStoredAgentNetIdentity: enrollment.loadStoredAgentNetIdentity,
  ensureAgentNetMember: enrollment.ensureAgentNetMember,
  ensureAgentNetMemberSingleFlight: enrollment.ensureAgentNetMemberSingleFlight,
  isKnownAgentNetPeer: enrollment.isKnownAgentNetPeer,
  isPeerAgentNetFallbackAuthenticated: enrollment.isPeerAgentNetFallbackAuthenticated,
  resolvePeerAgentNetCertificate: enrollment.resolvePeerAgentNetCertificate,
  stopInternal: stopControllerInternal,
  preserveKnownAgentNetPeersFromSocket: lifecycle.preserveKnownAgentNetPeersFromSocket,
  resetAgentNetSocketState: lifecycle.resetAgentNetSocketState,
  invalidatePeerLink: lifecycle.invalidatePeerLink,
  invalidateAllPeerLinks: lifecycle.invalidateAllPeerLinks,
  isPeerOutboundExplicitlyClosed: lifecycle.isPeerOutboundExplicitlyClosed,
  isAgentNetRosterConfirmedOffline: lifecycle.isAgentNetRosterConfirmedOffline,
  reopenPeerLinkIfEligible: lifecycle.reopenPeerLinkIfEligible,
  hasRecoveryIntent: lifecycle.hasRecoveryIntent,
  recoverPeerLink: lifecycle.recoverPeerLink,
  notifyAgentNetRelayStalledIfApplicable: lifecycle.notifyAgentNetRelayStalledIfApplicable,
  handleInboundPush: lifecycle.handleInboundPush,
  applyAgentNetDirectoryRevoked: lifecycle.applyAgentNetDirectoryRevoked,
  closeLinkWithoutAgentNetDial: lifecycle.closeLinkWithoutAgentNetDial,
  reopenCachedAgentNetLink: lifecycle.reopenCachedAgentNetLink,
  hasLiveNonSharedRelayPath: lifecycle.hasLiveNonSharedRelayPath,
  buildLinkOpenPayload,
  requireClient,
};

export interface BrowserNaraController
  extends BoundContextMethods<ControllerContext, typeof PUBLIC_CONTROLLER_METHODS> {}

export class BrowserNaraController {
  static {
    installContextMethods(
      BrowserNaraController.prototype,
      (instance: BrowserNaraController) => instance.state,
      PUBLIC_CONTROLLER_METHODS,
    );
  }

  readonly state: ControllerContext;

  constructor(private readonly auth: BrowserAuth) {
    const baseState = createControllerState(auth, DEFAULT_MEDIA_RETRY_DELAY_MS);
    const state: ControllerContext = Object.assign(
      baseState,
      bindContextMethods(baseState as ControllerContext, CONTROLLER_COORDINATORS),
      {
        officialFetch: <T>(
          service: 'device-link' | 'agent-net',
          apiPath: string,
          ...rest: [opts?: OfficialFetchOptions]
        ) => enrollment.officialFetch<T>(state, service, apiPath, ...rest),
        getStatusSnapshot: () => this.getStatusSnapshot(),
        checkSuspendWake: () => this.checkSuspendWake(),
        hasValidCachedAgentNetCertificate: (...rest: [region?: string, userId?: string | null]) =>
          this.hasValidCachedAgentNetCertificate(...rest),
        start: (...rest: [opts?: StartControllerOptions]) => this.start(...rest),
        stop: (...rest: [opts?: StopControllerOptions]) => this.stop(...rest),
        peerSupportsCapability: (deviceId: string, capability: string) =>
          this.peerSupportsCapability(deviceId, capability),
        ensureLink: (deviceId: string, ...rest: [opts?: { autoRecovery?: boolean }]) =>
          this.ensureLink(deviceId, ...rest),
        invoke: <T = unknown>(
          deviceId: string,
          channel: string,
          ...rest: [args?: unknown[], opts?: ControllerInvokeOptions]
        ) => this.invoke<T>(deviceId, channel, ...rest),
        subscribe: (
          deviceId: string,
          topics: Parameters<typeof subscribeController>[2],
          ...rest: [opts?: { force?: boolean }]
        ) => this.subscribe(deviceId, topics, ...rest),
        closeDevice: (deviceId: string) => this.closeDevice(deviceId),
      },
    );
    this.state = state;
  }

  onEvent(listener: (event: BrowserControllerEvent) => void): () => void {
    this.state.listeners.add(listener);
    return () => {
      this.state.listeners.delete(listener);
    };
  }

  recordLog(level: 'info' | 'warn' | 'error', message: string): void {
    this.state.log(level, message);
  }

  clearLogs(): void {
    this.state.recentLogs = [];
  }

  getStatusSnapshot(): ControllerStatus {
    const s = this.state;
    const activeIssue = s.effectiveIssue();
    return {
      status: s.status,
      primaryEncrypted: s.status === 'online' && s.primaryEncrypted,
      agentNetActive: Boolean(s.agentNetSocket && !s.agentNetRefused),
      issue: activeIssue ? { kind: activeIssue.kind, detail: activeIssue.detail } : null,
      linkedDeviceIds: [...s.linkedDevices.keys()],
      recentLogs: s.recentLogs.slice(-40),
    };
  }

  isPeerUsingCompatibilityRelay(deviceId: string): boolean {
    const s = this.state;
    const legacy = s.routedClient?.legacyConnection?.() ?? null;
    if (!legacy) return false;
    if (s.routedClient?.connectionFor(deviceId) === legacy) return true;
    const socket = s.agentNetSocket && !s.agentNetRefused ? s.agentNetSocket : null;
    return Boolean(socket?.knowsPeer(deviceId) && !socket.supports(deviceId));
  }

  getSuspendWakeEpoch(): number {
    return this.state.suspendWakeEpoch;
  }

  checkSuspendWake(): number {
    suspendWatch.checkSuspendWakeBeforeTraffic(this.state);
    return this.state.suspendWakeEpoch;
  }

  getHiddenSuspendSeq(): number {
    return this.state.hiddenSuspendSeq;
  }

  getLatestDirectorySnapshot(): {
    seq?: number;
    runners: RunnerDevice[];
    directoryConfirmed: boolean;
    directoryComplete: boolean;
    presenceEpoch: number;
    suspendWakeEpoch?: number;
  } | null {
    const snap = this.state.lastDirectorySnapshot;
    if (!snap) return null;
    return {
      seq: snap.seq,
      runners: snap.runners.map((r) => ({ ...r })),
      directoryConfirmed: snap.directoryConfirmed,
      directoryComplete: snap.directoryComplete,
      presenceEpoch: snap.presenceEpoch,
      suspendWakeEpoch: snap.suspendWakeEpoch,
    };
  }

  async start(opts?: StartControllerOptions): Promise<void> {
    const userId = this.auth.getUserId();
    if (!userId) return;
    const s = this.state;
    const scope = `${this.auth.getRegion()}:${userId}`;
    if (s.client && s.startedScope === scope) return;
    if (s.startInFlight && s.startedScope === scope) return s.startInFlight;
    const generation = ++s.startGeneration;
    const work = startControllerInternal(
      s,
      this.auth.getRegion(),
      userId,
      scope,
      generation,
      opts?.preserveAgentNetRefused === true,
      opts?.preserveMediaCache === true,
      opts?.preserveAgentNetRevokedIssue ?? null,
    );
    s.startInFlight = work;
    try {
      await work;
    } finally {
      if (s.startInFlight === work) s.startInFlight = null;
    }
  }

  notifyForegroundResume(): void {
    suspendWatch.handleForegroundResume(this.state, { source: 'visibility', persisted: false });
  }

  stop(opts?: StopControllerOptions): Promise<void> {
    this.state.startGeneration += 1;
    return stopControllerInternal(this.state, true, opts);
  }

  peerSupportsCapability(deviceId: string, capability: string): boolean | undefined {
    const link = this.state.linkedDevices.get(deviceId);
    if (!link) return undefined;
    return (
      Array.isArray(link.accepted.capabilities) &&
      link.accepted.capabilities.includes(capability)
    );
  }

  loadRemoteDesktopIce(peerDeviceId: string): Promise<DesktopVideoIceConfig> {
    return resolveDesktopVideoIceConfig(() =>
      this.state.officialFetch<unknown>('device-link', remoteDesktopVideoIcePath(peerDeviceId), {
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
    return invokeController<T>(this.state, deviceId, channel, args, opts);
  }
}
