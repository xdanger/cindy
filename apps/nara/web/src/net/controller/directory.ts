import { translateRuntime } from '../../i18n/runtimeBridge';
import { preservedLegacyCustomName } from '@cindy/device-link';
import type { DeviceView } from '@cindy/agent-net-protocol';
import {
  DIRECTORY_FETCH_TIMEOUT_MS,
  attachDeviceListSnapshotMeta,
  normalizeLastSeenAt,
  sameConnectionIssue,
} from './constants';
import {
  getPassiveRouteSnapshot,
  overlayPresenceOnDirectory,
  readPeerLinkRttById,
  reconcileDevicesWithLivePresence,
} from './presence';
import type { ControllerContext } from './types';
import type { RunnerDevice } from '../../types';

interface ValidDeviceLinkRow {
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
}

interface DeviceLinkDirectoryFetchResult {
  ok: boolean;
  devices: ValidDeviceLinkRow[];
  partial: boolean;
  relayMembershipConfirmed: boolean;
}

interface AgentNetDirectoryFetchResult {
  ok: boolean;
  directory: DeviceView[];
  revoked: boolean;
}

function fetchLegacyDeviceLinkDirectory(
  ctx: ControllerContext,
): Promise<DeviceLinkDirectoryFetchResult> {
  return ctx
    .officialFetch<{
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
        ctx.log('warn', translateRuntime('runtime.errInvalidDeviceList'));
        return {
          ok: false,
          devices: [],
          partial: false,
          relayMembershipConfirmed: false,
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
        ctx.log('warn', translateRuntime('runtime.errInvalidDeviceList'));
      }
      return {
        ok: true,
        devices: validDevices,
        partial: serverPartial || hasMalformedRow,
        relayMembershipConfirmed: !serverPartial,
      };
    })
    .catch((error) => {
      ctx.log('warn', `拉取设备目录失败：${error instanceof Error ? error.message : String(error)}`);
      return {
        ok: false,
        devices: [],
        partial: false,
        relayMembershipConfirmed: false,
      };
    });
}

function fetchAgentNetDirectory(
  ctx: ControllerContext,
  expected: boolean,
): Promise<AgentNetDirectoryFetchResult> {
  if (!expected) {
    return Promise.resolve({ ok: false, directory: [], revoked: false });
  }
  return ctx
    .agentNetApi!.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS))
    .then((directory) => ({ ok: true, directory, revoked: false }))
    .catch((error) => {
      const code =
        error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      const msg = error instanceof Error ? error.message : String(error);
      const revoked = code === 'DEVICE_REVOKED' || /\bDEVICE_REVOKED\b/.test(msg);
      ctx.log('warn', `拉取 Agent-Net 名册失败：${msg}`);
      return { ok: false, directory: [], revoked };
    });
}

function reconcileDeviceLinkSelfMembership(
  ctx: ControllerContext,
  dlResult: DeviceLinkDirectoryFetchResult,
  params: {
    startGen: number;
    listOnlineEpoch: number;
    listConnEpoch: number | null;
    directorySeq: number;
    selfListedInDeviceLink: boolean;
    compatLegacyOnlineBeforeFetch: boolean;
    deviceLinkFallbackOnlineBeforeFetch: boolean;
  },
): void {
  if (
    ctx.startGeneration !== params.startGen ||
    ctx.statusOnlineEpoch !== params.listOnlineEpoch ||
    (params.listConnEpoch !== null &&
      ctx.routedClient?.getConnectionEpoch?.() !== params.listConnEpoch)
  ) {
    return;
  }
  if (params.selfListedInDeviceLink && !dlResult.relayMembershipConfirmed) {
    ctx.lastDeviceLinkPartialSelfSeenSeq = Math.max(
      ctx.lastDeviceLinkPartialSelfSeenSeq,
      params.directorySeq,
    );
    return;
  }
  if (
    params.selfListedInDeviceLink &&
    dlResult.relayMembershipConfirmed &&
    params.directorySeq >= ctx.lastDeviceLinkSelfCheckSeq
  ) {
    ctx.lastDeviceLinkSelfCheckSeq = params.directorySeq;
    if (ctx.missingSelfDeviceRemovedIssue !== null) {
      const prevIssue = ctx.effectiveIssue();
      ctx.missingSelfDeviceRemovedIssue = null;
      const nextIssue = ctx.effectiveIssue();
      if (!sameConnectionIssue(prevIssue, nextIssue)) {
        ctx.emit({ type: 'issue', data: nextIssue });
      }
    }
    return;
  }
  if (
    !dlResult.partial &&
    !params.selfListedInDeviceLink &&
    params.directorySeq >= ctx.lastDeviceLinkSelfCheckSeq &&
    params.directorySeq >= ctx.lastDeviceLinkPartialSelfSeenSeq
  ) {
    ctx.lastDeviceLinkSelfCheckSeq = params.directorySeq;
    if (
      ctx.status === 'online' &&
      ((params.compatLegacyOnlineBeforeFetch && ctx.primaryEncrypted && !ctx.agentNetRefused) ||
        (params.deviceLinkFallbackOnlineBeforeFetch &&
          !ctx.primaryEncrypted &&
          ctx.agentNetRefused)) &&
      ctx.missingSelfDeviceRemovedIssue === null
    ) {
      const prevIssue = ctx.effectiveIssue();
      ctx.missingSelfDeviceRemovedIssue = {
        kind: 'device-removed',
        detail: 'missing-from-device-list',
        at: Date.now(),
      };
      ctx.log(
        'warn',
        'This browser device is absent from the official Device Link device list; peers will reject Agent-Net handshakes until rejoined',
      );
      const nextIssue = ctx.effectiveIssue();
      if (!sameConnectionIssue(prevIssue, nextIssue)) {
        ctx.emit({ type: 'issue', data: nextIssue });
      }
    }
  }
}

function mergeLegacyDeviceLinkRows(
  ctx: ControllerContext,
  rows: readonly ValidDeviceLinkRow[],
  params: {
    selfId: string;
    deletedSinceListStart: (deviceId: string) => boolean;
    peerLinkRttById: ReadonlyMap<string, number>;
    byId: Map<string, RunnerDevice>;
    freshDirectoryIds: Set<string>;
    legacyNameMetaById: Map<string, { name: string; selfName?: string | null }>;
  },
): { selfListedInDeviceLink: boolean; hasNonSelfDeviceLinkRunner: boolean } {
  const readOptionalString = (value: unknown): string => (typeof value === 'string' ? value : '');
  let selfListedInDeviceLink = false;
  let hasNonSelfDeviceLinkRunner = false;
  for (const d of rows) {
    const deviceId = d.deviceId;
    if (params.deletedSinceListStart(deviceId)) continue;
    if (deviceId === params.selfId) {
      if (d.strictlyValid) {
        selfListedInDeviceLink = true;
      }
    } else {
      hasNonSelfDeviceLinkRunner = true;
    }
    params.freshDirectoryIds.add(deviceId);
    const online = d.online;
    const name =
      readOptionalString(d.name) ||
      readOptionalString(d.deviceName) ||
      readOptionalString(d.selfName) ||
      deviceId.slice(0, 8);
    const selfName =
      typeof d.selfName === 'string' ? d.selfName : d.selfName === null ? null : undefined;
    params.legacyNameMetaById.set(deviceId, {
      name,
      ...(selfName !== undefined ? { selfName } : {}),
    });
    params.byId.set(deviceId, {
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
      rttMs: online ? (params.peerLinkRttById.get(deviceId) ?? null) : null,
      linked: ctx.linkedDevices.has(deviceId),
      isSelf: deviceId === params.selfId,
    });
  }
  return { selfListedInDeviceLink, hasNonSelfDeviceLinkRunner };
}

function mergeAgentNetDirectoryRows(
  ctx: ControllerContext,
  directory: readonly DeviceView[],
  params: {
    selfId: string;
    listPartialRenameEpoch: number;
    deletedSinceListStart: (deviceId: string) => boolean;
    peerLinkRttById: ReadonlyMap<string, number>;
    byId: Map<string, RunnerDevice>;
    freshDirectoryIds: Set<string>;
    legacyNameMetaById: ReadonlyMap<string, { name: string; selfName?: string | null }>;
  },
): void {
  ctx.lastDirectorySuccessAt = Date.now();
  for (const entry of directory) {
    const id = entry.certificate.deviceId;
    if (params.deletedSinceListStart(id)) continue;
    ctx.knownAgentNetPeers.set(id, entry.certificate);
    params.freshDirectoryIds.add(id);
    const existing = params.byId.get(id);
    const online = Boolean(entry.online) || Boolean(existing?.online);
    const transport: RunnerDevice['transport'] = ctx.isPeerAgentNetFallbackAuthenticated(id)
      ? 'device-link'
      : 'agent-net';
    const snap = getPassiveRouteSnapshot(ctx, id, transport, params.peerLinkRttById);
    const partialV2 = ctx.partialV2Renames.get(id);
    const entryName = entry.name ?? '';
    const entrySelf = entry.selfName ?? null;
    let skipLegacyPreserve = false;
    let partialOverrideName: string | null = null;
    if (partialV2 !== undefined) {
      if (partialV2.epoch > params.listPartialRenameEpoch) {
        skipLegacyPreserve = true;
        partialOverrideName = partialV2.name;
      } else if (entryName !== partialV2.name || existing?.name === partialV2.name) {
        ctx.partialV2Renames.delete(id);
      } else {
        skipLegacyPreserve = true;
      }
    }
    const preserved = skipLegacyPreserve
      ? null
      : preservedLegacyCustomName(params.legacyNameMetaById.get(id), {
          name: entryName,
          selfName: entrySelf,
        });
    params.byId.set(id, {
      deviceId: id,
      name: partialOverrideName || preserved || entryName || existing?.name || id.slice(0, 8),
      online,
      remoteControlEnabled:
        Boolean(entry.remoteControlEnabled) || Boolean(existing?.remoteControlEnabled),
      busy: entry.busy === true || Boolean(existing?.busy),
      platform: entry.platform || existing?.platform || 'desktop',
      appVersion: entry.appVersion || existing?.appVersion || '',
      lastSeenAt: Math.max(normalizeLastSeenAt(entry.lastSeenAt), existing?.lastSeenAt ?? 0),
      transport,
      path: transport === 'agent-net' ? (snap?.path ?? 'relay') : null,
      relayVia: transport === 'agent-net' && snap?.path === 'relay' ? (snap.relayVia ?? null) : null,
      rttMs: online ? (snap?.rttMs ?? null) : null,
      linked: ctx.linkedDevices.has(id),
      isSelf: id === params.selfId,
    });
  }
}

export async function listControllerDevices(ctx: ControllerContext): Promise<RunnerDevice[]> {
  const startGen = ctx.startGeneration;
  const directorySeq = ++ctx.directorySnapshotSeq;
  const listSuspendEpoch = ctx.checkSuspendWake();
  const byId = new Map<string, RunnerDevice>();
  const freshDirectoryIds = new Set<string>();
  const selfId = ctx.auth.deviceId;
  const listEpoch = ctx.presenceEpoch;
  const listOnlineEpoch = ctx.statusOnlineEpoch;
  const listConnEpoch = ctx.routedClient?.getConnectionEpoch?.() ?? null;
  const listPartialRenameEpoch = ctx.partialV2RenameEpoch;
  const listRenameEpoch = ctx.deviceRenameEpoch;
  const listDeleteEpoch = ctx.deviceDeleteEpoch;

  const compatLegacyOnlineBeforeFetch = ctx.compatLegacyReachedOnline;
  const deviceLinkFallbackOnlineBeforeFetch =
    ctx.status === 'online' && !ctx.primaryEncrypted && ctx.agentNetRefused;
  const agentNetDirectoryExpected = Boolean(ctx.agentNetApi && !ctx.agentNetRefused);

  const [dlResult, anResult] = await Promise.all([
    fetchLegacyDeviceLinkDirectory(ctx),
    fetchAgentNetDirectory(ctx, agentNetDirectoryExpected),
  ]);

  if (ctx.checkSuspendWake() !== listSuspendEpoch) {
    if (anResult.revoked) {
      const selfListed =
        dlResult.ok &&
        dlResult.relayMembershipConfirmed &&
        dlResult.devices.some((d) => d.deviceId === selfId && d.strictlyValid);
      ctx.applyAgentNetDirectoryRevoked(startGen, selfListed);
    }
    const preserved = ctx.lastDirectorySnapshot
      ? reconcileDevicesWithLivePresence(
          ctx,
          ctx.lastDirectorySnapshot.runners,
          ctx.lastDirectorySnapshot.presenceEpoch,
        )
      : [];
    return attachDeviceListSnapshotMeta(preserved, {
      seq: directorySeq,
      directoryConfirmed: false,
      allDirectoriesConfirmed: false,
      presenceEpoch: ctx.presenceEpoch,
      interruptedBySuspend: true,
    });
  }

  const deletedSinceListStart = (deviceId: string): boolean =>
    (ctx.recentDeviceDeletes.get(deviceId) ?? 0) > listDeleteEpoch;
  const peerLinkRttById = readPeerLinkRttById(ctx);
  const legacyNameMetaById = new Map<string, { name: string; selfName?: string | null }>();
  let selfListedInDeviceLink = false;
  let hasNonSelfDeviceLinkRunner = false;

  if (dlResult.ok) {
    const merged = mergeLegacyDeviceLinkRows(ctx, dlResult.devices, {
      selfId,
      deletedSinceListStart,
      peerLinkRttById,
      byId,
      freshDirectoryIds,
      legacyNameMetaById,
    });
    selfListedInDeviceLink = merged.selfListedInDeviceLink;
    hasNonSelfDeviceLinkRunner = merged.hasNonSelfDeviceLinkRunner;
    reconcileDeviceLinkSelfMembership(ctx, dlResult, {
      startGen,
      listOnlineEpoch,
      listConnEpoch,
      directorySeq,
      selfListedInDeviceLink,
      compatLegacyOnlineBeforeFetch,
      deviceLinkFallbackOnlineBeforeFetch,
    });
  }

  const dlDirectoryConfirmed =
    dlResult.ok && (!dlResult.partial || hasNonSelfDeviceLinkRunner);
  const directoryConfirmed = dlDirectoryConfirmed || anResult.ok;
  const allDirectoriesConfirmed =
    dlResult.ok && !dlResult.partial && (!agentNetDirectoryExpected || anResult.ok);

  if (anResult.revoked) {
    ctx.applyAgentNetDirectoryRevoked(
      startGen,
      dlResult.ok && dlResult.relayMembershipConfirmed && selfListedInDeviceLink,
    );
  }
  if (anResult.ok) {
    mergeAgentNetDirectoryRows(ctx, anResult.directory, {
      selfId,
      listPartialRenameEpoch,
      deletedSinceListStart,
      peerLinkRttById,
      byId,
      freshDirectoryIds,
      legacyNameMetaById,
    });
  }

  overlayPresenceOnDirectory({
    byId,
    freshDirectoryIds,
    presenceById: ctx.presenceById,
    listEpoch,
    selfId,
    linkedDevices: ctx.linkedDevices,
    getRouteSnapshot: (id, transport) => getPassiveRouteSnapshot(ctx, id, transport, peerLinkRttById),
    isAgentNetSupported: (id) => ctx.agentNetSocket?.supports(id) === true,
  });

  for (const [id, device] of byId.entries()) {
    const floor = ctx.latestSeenAtByDevice.get(id) ?? 0;
    const best = Math.max(device.lastSeenAt, floor);
    if (best > floor) {
      ctx.latestSeenAtByDevice.set(id, best);
    }
    if (best !== device.lastSeenAt) {
      byId.set(id, { ...device, lastSeenAt: best });
    }
  }

  if (ctx.deviceRenameEpoch !== listRenameEpoch) {
    for (const [id, entry] of ctx.recentDeviceRenames.entries()) {
      if (entry.epoch > listRenameEpoch) {
        const cur = byId.get(id);
        if (cur && cur.name !== entry.name) {
          byId.set(id, { ...cur, name: entry.name });
        }
      }
    }
  }

  if (ctx.deviceDeleteEpoch !== listDeleteEpoch) {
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
  const snapshotPresenceEpoch = ctx.presenceEpoch;
  const superseded = directorySeq < ctx.lastDirectoryCompletedSeq;
  if (
    ctx.startGeneration === startGen &&
    ctx.statusOnlineEpoch === listOnlineEpoch &&
    directorySeq >= ctx.lastDirectoryCompletedSeq
  ) {
    ctx.lastDirectoryCompletedSeq = directorySeq;
    if (directoryConfirmed) {
      ctx.lastDirectorySnapshot = {
        seq: directorySeq,
        runners: devices.map((r) => ({ ...r })),
        directoryConfirmed,
        directoryComplete: allDirectoriesConfirmed,
        presenceEpoch: snapshotPresenceEpoch,
        suspendWakeEpoch: listSuspendEpoch,
      };
    } else {
      ctx.lastDirectorySnapshot = null;
    }
  }
  if (!superseded && ctx.status === 'online' && ctx.statusOnlineEpoch === listOnlineEpoch) {
    ctx.emit({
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

