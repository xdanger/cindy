import {
  parseSyncedProjectOrderSnapshot,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
} from '@cindy/maker-shared/project-order-sync';
import type { NaraProjectOrderSnapshot, RunnerProjectAliasesSnapshot } from '../../types';
import { isExplicitUnsupportedChannelError as isExplicitUnsupportedError } from '../channelErrors';
import { parseHostProjectAliases } from '../projectNaming';
import {
  extractVisibleWorkdirs,
  parseProjectOrder,
  projectAliasesSnapshotsEqual,
} from './parsers';
import { getDomainVersion, isReadStillCurrent, persistIfValid, runCoalesced } from './rpc';
import { emitDeviceChange, getOrCreateDeviceState, runnerPlatformFor } from './state';
import {
  PROJECT_ALIASES_FRESH_TTL_MS,
  PROJECT_ORDER_FRESH_TTL_MS,
  type DeviceConfigContext,
} from './types';

export function refreshWorkdirs(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<string[]> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const startGen = ctx.deps.getScopeGeneration();
  return runCoalesced(
    ctx,
    deviceId,
    'workdirs',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'workdirs');
      state.workdirsLoading = true;
      try {
        const raw = await ctx.deps.invoke<unknown[]>(
          deviceId,
          'local-db:recent-workdirs:list',
          [],
        );
        const safeRaw = Array.isArray(raw) ? raw : [];
        const dirs = extractVisibleWorkdirs(safeRaw);
        if (isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'workdirs', startDomainVersion)) {
          state.workdirsConfirmed = true;
          state.workdirsLive = true;
          state.staleDomains.delete('workdirs');
          state.meta = { ...state.meta, workdirs: safeRaw };
          persistIfValid(ctx, state, startGen);
          emitDeviceChange(ctx, deviceId, ['workdirs']);
        }
        return dirs;
      } catch (err) {
        if (ctx.deps.getScopeGeneration() === startGen) {
          state.staleDomains.add('workdirs');
        }
        throw err;
      } finally {
        if (ctx.deps.getScopeGeneration() === startGen) {
          state.workdirsLoading = false;
        }
      }
    },
    mode,
  );
}

export function refreshProjectAliasesDetailed(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
  opts: { persist?: boolean; platform?: string } = {},
): Promise<{ ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null }> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const startGen = ctx.deps.getScopeGeneration();
  const shouldPersist = opts.persist !== false;
  return runCoalesced(
    ctx,
    deviceId,
    'projectAliases',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'projectAliases');
      const fallbackPlatform = opts.platform?.trim() || runnerPlatformFor(ctx, deviceId);
      const commitSnapshot = (
        snapshot: RunnerProjectAliasesSnapshot,
      ): { ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null } => {
        if (
          isReadStillCurrent(
            ctx,
            state,
            startGen,
            startLinkEpoch,
            'projectAliases',
            startDomainVersion,
          )
        ) {
          const changed = !projectAliasesSnapshotsEqual(state.meta.projectAliases, snapshot);
          state.projectAliasesConfirmed = true;
          state.projectAliasesLive = true;
          state.projectAliasesFetchedAt = Date.now();
          state.staleDomains.delete('projectAliases');
          state.meta = { ...state.meta, projectAliases: snapshot };
          if (shouldPersist) {
            persistIfValid(ctx, state, startGen);
          }
          if (changed) {
            emitDeviceChange(ctx, deviceId, ['projectAliases']);
          }
          return { ok: true, snapshot };
        }
        return { ok: false, snapshot: null };
      };
      try {
        const raw = await ctx.deps.invoke<unknown>(
          deviceId,
          'sidebar-settings:get-project-aliases',
          [],
        );
        const parsed = parseHostProjectAliases(raw, fallbackPlatform);
        return commitSnapshot({
          platform: parsed.platform,
          aliases: [...parsed.aliases.entries()],
          ...(parsed.icons.size > 0 ? { icons: [...parsed.icons.entries()] } : {}),
        });
      } catch (err) {
        if (isExplicitUnsupportedError(err)) {
          try {
            const legacy = await ctx.deps.invoke<unknown>(
              deviceId,
              'local-db:project-aliases:list',
              [],
            );
            const parsed = parseHostProjectAliases(legacy, fallbackPlatform);
            return commitSnapshot({
              platform: parsed.platform,
              aliases: [...parsed.aliases.entries()],
            });
          } catch (legacyErr) {
            if (isExplicitUnsupportedError(legacyErr)) {
              return commitSnapshot({ platform: fallbackPlatform, aliases: [] });
            }
            if (ctx.deps.getScopeGeneration() === startGen) {
              state.staleDomains.add('projectAliases');
            }
            return { ok: false, snapshot: null };
          }
        }
        if (ctx.deps.getScopeGeneration() === startGen) {
          state.staleDomains.add('projectAliases');
        }
        return { ok: false, snapshot: null };
      }
    },
    mode,
  );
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
