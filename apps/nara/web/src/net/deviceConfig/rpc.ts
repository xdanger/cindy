import { providerPickerListArgs } from '@cindy/device-link';
import { isExplicitUnsupportedChannelError as isExplicitUnsupportedError } from '../channelErrors';
import { getOrCreateDeviceState, isDeviceActive, markStale } from './state';
import type {
  ConfigDomain,
  DeviceConfigContext,
  InternalDeviceState,
  RemoteCatalogReadResult,
} from './types';

export function runCoalesced<T>(
  ctx: DeviceConfigContext,
  deviceId: string,
  domain: string,
  task: () => Promise<T>,
  mode: 'join' | 'trailing' = 'join',
): Promise<T> {
  const startGen = ctx.deps.getScopeGeneration();
  return ctx.slots.run(`${deviceId}::${domain}`, task, {
    mode,
    shouldRerun: () => ctx.deps.getScopeGeneration() === startGen && isDeviceActive(ctx, deviceId),
    onRerunSkipped: () => {
      if (ctx.deps.getScopeGeneration() !== startGen) return;
      const st = ctx.devices.get(deviceId);
      if (st) {
        const staleDomain: ConfigDomain = domain.startsWith('remotePlugins:')
          ? 'remoteCatalogs'
          : (domain as ConfigDomain);
        markStale(ctx, st, staleDomain);
      }
    },
  }) as Promise<T>;
}

export interface DomainReadFence {
  readonly state: InternalDeviceState;
  readonly startGen: number;
  isCurrent: () => boolean;
  isScopeCurrent: () => boolean;
  isLinkCurrent: () => boolean;
}

export function runDomainRefresh<T>(
  ctx: DeviceConfigContext,
  deviceId: string,
  domain: ConfigDomain,
  mode: 'join' | 'trailing',
  task: (fence: DomainReadFence) => Promise<T>,
  beforeRun?: (state: InternalDeviceState) => void,
): Promise<T> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  beforeRun?.(state);
  const startGen = ctx.deps.getScopeGeneration();
  return runCoalesced(
    ctx,
    deviceId,
    domain,
    () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, domain);
      return task({
        state,
        startGen,
        isCurrent: () => isReadStillCurrent(ctx, state, startGen, startLinkEpoch, domain, startDomainVersion),
        isScopeCurrent: () => ctx.deps.getScopeGeneration() === startGen,
        isLinkCurrent: () => ctx.deps.getScopeGeneration() === startGen && state.linkEpoch === startLinkEpoch,
      });
    },
    mode,
  );
}

export async function fetchProvidersFor(
  ctx: DeviceConfigContext,
  targetDeviceId: string,
  onError?: (msg: string) => void,
): Promise<unknown> {
  let useBareArgs = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await ctx.deps.invoke<unknown>(
        targetDeviceId,
        'maker:provider:list',
        useBareArgs ? [] : providerPickerListArgs(),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!useBareArgs && /INVALID_PARAMS/i.test(msg)) {
        useBareArgs = true;
        continue;
      }
      if (/MODEL_VISIBILITY_NOT_READY/i.test(msg) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
        continue;
      }
      onError?.(msg);
      return null;
    }
  }
  onError?.('provider list failed');
  return null;
}

export async function readViaTaskRunner<T>(
  ctx: DeviceConfigContext,
  deviceId: string,
  agentDeviceId: string,
  channel: string,
  args: unknown[],
): Promise<RemoteCatalogReadResult<T>> {
  try {
    const data = await ctx.deps.invoke<T>(deviceId, 'maker:model-catalog:read', [
      { op: 'read', agentDeviceId, channel, args },
    ]);
    return { status: 'ok', data };
  } catch (err) {
    return { status: isExplicitUnsupportedError(err) ? 'unsupported' : 'transient' };
  }
}

export function persistIfValid(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
  startGen: number,
): void {
  if (ctx.deps.getScopeGeneration() !== startGen) return;
  if (state.meta.agentsLoadError) return;
  ctx.deps.onMetaUpdated(state.deviceId, state.meta, {
    workdirs: !state.workdirsConfirmed,
    projectAliases: !state.projectAliasesConfirmed,
    agents: !state.agentsConfirmed,
    providers: !state.providersConfirmed,
    favorites: !state.favoritesConfirmed,
    pluginEngines: !state.pluginEnginesConfirmed,
    remoteCatalogs: !state.remoteCatalogsConfirmed,
  });
}

export function getDomainVersion(state: InternalDeviceState, domain: ConfigDomain): number {
  return state.domainVersions.get(domain) ?? 0;
}

export const WORKDIR_PICKER_REFRESH_BASE_MS = 30_000;
export const WORKDIR_PICKER_REFRESH_MAX_MS = 5 * 60_000;

export interface WorkdirReadPacing {
  lastStartedAt: number | null;
  consecutiveFailures: number;
}

export function createWorkdirReadPacing(): WorkdirReadPacing {
  return { lastStartedAt: null, consecutiveFailures: 0 };
}

export function workdirPickerRefreshIntervalMs(consecutiveFailures: number): number {
  const failures = Math.max(0, Math.floor(consecutiveFailures));
  return Math.min(WORKDIR_PICKER_REFRESH_BASE_MS * 2 ** failures, WORKDIR_PICKER_REFRESH_MAX_MS);
}

export function canAutoRefreshWorkdirs(pacing: WorkdirReadPacing, now: number): boolean {
  if (pacing.lastStartedAt === null) return true;
  const elapsed = now - pacing.lastStartedAt;
  return elapsed < 0 || elapsed >= workdirPickerRefreshIntervalMs(pacing.consecutiveFailures);
}

export function noteWorkdirReadStarted(pacing: WorkdirReadPacing, now: number): void {
  pacing.lastStartedAt = now;
}

export function noteWorkdirReadSettled(pacing: WorkdirReadPacing, ok: boolean): void {
  pacing.consecutiveFailures = ok ? 0 : pacing.consecutiveFailures + 1;
}

export function isReadStillCurrent(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
  startGen: number,
  startLinkEpoch: number,
  domain: ConfigDomain,
  startDomainVersion: number,
): boolean {
  return (
    ctx.deps.getScopeGeneration() === startGen &&
    ctx.devices.get(state.deviceId) === state &&
    state.linkEpoch === startLinkEpoch &&
    getDomainVersion(state, domain) === startDomainVersion
  );
}
