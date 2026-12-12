import {
  parseSyncedProjectOrderSnapshot,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
} from '@cindy/maker-shared/project-order-sync';
import { classifySyncErrorCode, diagnosticsReporter } from '../../diagnosticsReporter';
import type { NaraProjectOrderSnapshot, RunnerProjectAliasesSnapshot } from '../../types';
import {
  extractErrorCode,
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError as isExplicitUnsupportedError,
} from '../channelErrors';
import { parseHostProjectAliases } from '../projectNaming';
import {
  extractVisibleWorkdirs,
  isValidWorkdirsPayload,
  parseProjectOrder,
  projectAliasesSnapshotsEqual,
} from './parsers';
import {
  canAutoRefreshWorkdirs,
  getDomainVersion,
  isReadStillCurrent,
  noteWorkdirReadSettled,
  noteWorkdirReadStarted,
  persistIfValid,
  runCoalesced,
  runDomainRefresh,
} from './rpc';
import { emitDeviceChange, getOrCreateDeviceState, runnerPlatformFor } from './state';
import {
  PROJECT_ALIASES_FRESH_TTL_MS,
  PROJECT_ORDER_FRESH_TTL_MS,
  type DeviceConfigContext,
} from './types';

function clearMetaWorkdirsError<T extends { workdirsLoadError?: string | null }>(
  meta: T,
): Omit<T, 'workdirsLoadError'> {
  const { workdirsLoadError: _ignored, ...rest } = meta;
  return rest;
}

function recordWorkdirFailureDiagnostic(
  ctx: DeviceConfigContext,
  deviceId: string,
  errorCode: string,
  startedAt: number,
  consecutiveFailures: number,
  reason: string,
): void {
  const now = Date.now();
  const durationMs = Math.max(0, now - startedAt);
  ctx.deps.recordLog(
    'warn',
    `workdirs(${deviceId.slice(0, 8)}…): ${reason} (${errorCode}, ${durationMs}ms, failures=${consecutiveFailures})`,
  );
  diagnosticsReporter.record({
    ts: now,
    level: 'warn',
    category: 'sync-error',
    code: errorCode,
    runnerId: deviceId,
    message: 'Project directory list read failed',
    meta: {
      source: 'device-config',
      phase: 'workdirs',
      durationMs,
      retryCount: consecutiveFailures,
    },
  });
}

export function refreshWorkdirs(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
  opts: { paced?: boolean } = {},
): Promise<string[]> {
  if (opts.paced) {
    const existing = ctx.devices.get(deviceId);
    const invalidatedAfterSuccess = Boolean(
      existing &&
        existing.staleDomains.has('workdirs') &&
        existing.workdirPacing.consecutiveFailures === 0,
    );
    if (
      existing &&
      !existing.workdirsLoading &&
      (existing.workdirsUnsupported ||
        (!invalidatedAfterSuccess && !canAutoRefreshWorkdirs(existing.workdirPacing, Date.now())))
    ) {
      return Promise.resolve(extractVisibleWorkdirs(existing.meta.workdirs));
    }
  }
  return runDomainRefresh(
    ctx,
    deviceId,
    'workdirs',
    mode,
    async ({ state, startGen, isCurrent, isScopeCurrent, isLinkCurrent }) => {
      const startedAt = Date.now();
      noteWorkdirReadStarted(state.workdirPacing, startedAt);
      state.workdirsLoading = true;
      try {
        const raw = await ctx.deps.invoke<unknown>(deviceId, 'local-db:recent-workdirs:list', []);
        if (!isValidWorkdirsPayload(raw)) {
          const dirs = extractVisibleWorkdirs(state.meta.workdirs);
          if (isCurrent()) {
            noteWorkdirReadSettled(state.workdirPacing, false);
            state.workdirsLive = true;
            state.workdirsAuthoritative = false;
            state.workdirsLoadFailed = false;
            state.workdirsUnsupported = false;
            state.staleDomains.add('workdirs');
            state.meta = { ...state.meta, workdirsLoadError: 'SYNC_FAILED' };
            recordWorkdirFailureDiagnostic(
              ctx,
              deviceId,
              'SYNC_FAILED',
              startedAt,
              state.workdirPacing.consecutiveFailures,
              'invalid payload',
            );
            emitDeviceChange(ctx, deviceId, ['workdirs']);
          }
          return dirs;
        }
        const dirs = extractVisibleWorkdirs(raw);
        if (isCurrent()) {
          noteWorkdirReadSettled(state.workdirPacing, true);
          state.workdirsConfirmed = true;
          state.workdirsLive = true;
          state.workdirsAuthoritative = true;
          state.workdirsLoadFailed = false;
          state.workdirsUnsupported = false;
          state.staleDomains.delete('workdirs');
          state.meta = { ...clearMetaWorkdirsError(state.meta), workdirs: raw };
          persistIfValid(ctx, state, startGen);
          emitDeviceChange(ctx, deviceId, ['workdirs']);
        }
        return dirs;
      } catch (err) {
        if (isLinkCurrent()) {
          if (isDeviceMissingChannelError(err) || isExplicitUnsupportedError(err)) {
            state.workdirsUnsupported = true;
            state.workdirsAuthoritative = false;
            state.workdirsLoadFailed = false;
            state.staleDomains.add('workdirs');
            state.meta = clearMetaWorkdirsError(state.meta);
          } else {
            noteWorkdirReadSettled(state.workdirPacing, false);
            const message = err instanceof Error ? err.message : String(err);
            const errorCode = classifySyncErrorCode(message, extractErrorCode(err));
            state.workdirsUnsupported = false;
            state.workdirsLoadFailed = true;
            state.staleDomains.add('workdirs');
            state.meta = { ...state.meta, workdirsLoadError: errorCode };
            recordWorkdirFailureDiagnostic(
              ctx,
              deviceId,
              errorCode,
              startedAt,
              state.workdirPacing.consecutiveFailures,
              'load failed',
            );
          }
          emitDeviceChange(ctx, deviceId, ['workdirs']);
        } else if (isScopeCurrent()) {
          state.staleDomains.add('workdirs');
        }
        throw err;
      } finally {
        if (isScopeCurrent()) state.workdirsLoading = false;
      }
    },
  );
}

export function refreshProjectAliasesDetailed(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
  opts: { persist?: boolean; platform?: string } = {},
): Promise<{ ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null }> {
  const shouldPersist = opts.persist !== false;
  return runDomainRefresh(ctx, deviceId, 'projectAliases', mode, async ({ state, startGen, isCurrent, isScopeCurrent }) => {
    const fallbackPlatform = opts.platform?.trim() || runnerPlatformFor(ctx, deviceId);
    const commitSnapshot = (
      snapshot: RunnerProjectAliasesSnapshot,
    ): { ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null } => {
      if (!isCurrent()) return { ok: false, snapshot: null };
      const changed = !projectAliasesSnapshotsEqual(state.meta.projectAliases, snapshot);
      state.projectAliasesConfirmed = true;
      state.projectAliasesLive = true;
      state.projectAliasesFetchedAt = Date.now();
      state.staleDomains.delete('projectAliases');
      state.meta = { ...state.meta, projectAliases: snapshot };
      if (shouldPersist) persistIfValid(ctx, state, startGen);
      if (changed) emitDeviceChange(ctx, deviceId, ['projectAliases']);
      return { ok: true, snapshot };
    };
    const toSnapshot = (raw: unknown) => {
      const parsed = parseHostProjectAliases(raw, fallbackPlatform);
      return {
        platform: parsed.platform,
        aliases: [...parsed.aliases.entries()],
        ...(parsed.icons.size > 0 ? { icons: [...parsed.icons.entries()] } : {}),
      };
    };
    try {
      const raw = await ctx.deps.invoke<unknown>(deviceId, 'sidebar-settings:get-project-aliases', []);
      return commitSnapshot(toSnapshot(raw));
    } catch (err) {
      if (isExplicitUnsupportedError(err)) {
        try {
          const legacy = await ctx.deps.invoke<unknown>(deviceId, 'local-db:project-aliases:list', []);
          const parsed = parseHostProjectAliases(legacy, fallbackPlatform);
          return commitSnapshot({ platform: parsed.platform, aliases: [...parsed.aliases.entries()] });
        } catch (legacyErr) {
          if (isExplicitUnsupportedError(legacyErr)) {
            return commitSnapshot({ platform: fallbackPlatform, aliases: [] });
          }
        }
      }
      if (isScopeCurrent()) state.staleDomains.add('projectAliases');
      return { ok: false, snapshot: null };
    }
  });
}

export function readProjectOrder(
  ctx: DeviceConfigContext,
  deviceId: string,
): Promise<NaraProjectOrderSnapshot | null> {
  const state = ctx.devices.get(deviceId);
  if (
    state?.projectOrderConfirmed &&
    !state.staleDomains.has('projectOrder') &&
    Date.now() - state.projectOrderFetchedAt < PROJECT_ORDER_FRESH_TTL_MS
  ) {
    return Promise.resolve(state.projectOrderConfirmed);
  }
  const startGen = ctx.deps.getScopeGeneration();
  const target = getOrCreateDeviceState(ctx, deviceId);
  target.tracked = true;
  return runCoalesced(ctx, deviceId, 'projectOrder', async () => {
    const startLinkEpoch = target.linkEpoch;
    for (let attempt = 0; ; attempt += 1) {
      const startDomainVersion = getDomainVersion(target, 'projectOrder');
      let order: NaraProjectOrderSnapshot;
      let unsupported = false;
      try {
        const raw = await ctx.deps.invoke<unknown>(
          deviceId,
          SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
          [],
        );
        const synced = parseSyncedProjectOrderSnapshot(raw);
        if (!synced.authoritative && !synced.ownerStamp) {
          throw new Error('project order not yet readable');
        }
        order = parseProjectOrder(raw) ?? {};
      } catch (err) {
        if (!isExplicitUnsupportedError(err)) {
          if (ctx.deps.getScopeGeneration() === startGen) target.staleDomains.add('projectOrder');
          return target.projectOrderConfirmed;
        }
        order = {};
        unsupported = true;
      }
      if (
        !isReadStillCurrent(ctx, target, startGen, startLinkEpoch, 'projectOrder', startDomainVersion)
      ) {
        const onlyOrderChanged =
          ctx.deps.getScopeGeneration() === startGen &&
          ctx.devices.get(deviceId) === target &&
          target.linkEpoch === startLinkEpoch;
        if (attempt === 0 && onlyOrderChanged) continue;
        return target.projectOrderConfirmed;
      }
      const changed = JSON.stringify(target.meta.projectOrder ?? null) !== JSON.stringify(order);
      const confirmedChanged =
        JSON.stringify(target.projectOrderConfirmed) !== JSON.stringify(order);
      target.projectOrderConfirmed = order;
      target.projectOrderFetchedAt = unsupported ? Number.POSITIVE_INFINITY : Date.now();
      target.staleDomains.delete('projectOrder');
      target.meta = { ...target.meta, projectOrder: order };
      if (changed || confirmedChanged) persistIfValid(ctx, target, startGen);
      if (changed) emitDeviceChange(ctx, deviceId, ['projectOrder']);
      return order;
    }
  });
}

export function refreshProjectAliases(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<RunnerProjectAliasesSnapshot | null> {
  return refreshProjectAliasesDetailed(ctx, deviceId, mode).then((res) =>
    res.ok ? res.snapshot : null,
  );
}

export function fetchProjectAliasesForSync(
  ctx: DeviceConfigContext,
  deviceId: string,
  opts: { force?: boolean; platform?: string } = {},
): Promise<{ ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null }> {
  const state = ctx.devices.get(deviceId);
  if (
    !opts.force &&
    state?.tracked &&
    state.projectAliasesLive &&
    !state.staleDomains.has('projectAliases') &&
    state.meta.projectAliases &&
    state.projectAliasesFetchedAt > 0 &&
    Date.now() - state.projectAliasesFetchedAt < PROJECT_ALIASES_FRESH_TTL_MS
  ) {
    return Promise.resolve({ ok: true, snapshot: state.meta.projectAliases });
  }
  return refreshProjectAliasesDetailed(ctx, deviceId, 'join', {
    persist: false,
    platform: opts.platform,
  });
}
