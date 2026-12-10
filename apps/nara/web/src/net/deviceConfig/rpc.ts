import { providerPickerListArgs } from '@cindy/device-link';
import { isExplicitUnsupportedChannelError as isExplicitUnsupportedError } from '../channelErrors';
import { isDeviceActive, markStale } from './state';
import type {
  CoalescedSlot,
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
  const key = `${deviceId}::${domain}`;
  let slot = ctx.slots.get(key) as CoalescedSlot<T> | undefined;
  if (!slot) {
    slot = { inFlight: null, dirty: false, invalidatedInFlight: false };
    ctx.slots.set(key, slot as CoalescedSlot<unknown>);
  }
  if (slot.inFlight) {
    if (mode === 'trailing' || slot.invalidatedInFlight) {
      slot.dirty = true;
    }
    return slot.inFlight;
  }

  const startGen = ctx.deps.getScopeGeneration();
  const runPass = (): Promise<T> => {
    slot!.dirty = false;
    slot!.invalidatedInFlight = false;
    const promise = task().finally(() => {
      if (ctx.deps.getScopeGeneration() !== startGen) {
        if (slot!.inFlight === promise) {
          slot!.inFlight = null;
          slot!.dirty = false;
          slot!.invalidatedInFlight = false;
        }
        return;
      }
      if (slot!.inFlight === promise) {
        if (slot!.dirty) {
          if (isDeviceActive(ctx, deviceId)) {
            void runPass().catch(() => undefined);
          } else {
            slot!.inFlight = null;
            slot!.dirty = false;
            slot!.invalidatedInFlight = false;
            const st = ctx.devices.get(deviceId);
            if (st) {
              const staleDomain: ConfigDomain = domain.startsWith('remotePlugins:')
                ? 'remoteCatalogs'
                : (domain as ConfigDomain);
              markStale(ctx, st, staleDomain);
            }
          }
        } else {
          slot!.inFlight = null;
        }
      }
    });
    slot!.inFlight = promise;
    return promise;
  };

  return runPass();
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
