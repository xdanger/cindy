import { useEffect, useRef } from 'react';
import { registerAccountCacheReset } from '../../accountCacheReset';
import {
  listedModelCatalog,
  resolveSelectedModel,
  type ListedSourceCurrent,
} from '../../modelPicker';
import {
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  PLUGIN_ENGINE_PROVIDER_PREFIX,
  type ModelPickerCatalog,
  type ModelPickerItem,
  type ModelSelectionState,
  type PickerHarnessId,
  type ThreadModelRoute,
} from '../../modelPickerPure';

export type ErrorModelRecoveryRequirement = 'different-route' | 'different-engine';

export type HasAlternativeModelForErrorOptions = (
  | {
      catalog: ModelPickerCatalog;
      selection?: ModelSelectionState | null;
      currentSource?: ListedSourceCurrent | null;
      items?: never;
    }
  | {
      items: readonly ModelPickerItem[];
      catalog?: never;
      selection?: never;
      currentSource?: never;
    }
) & {
  currentRoute: ThreadModelRoute;
  localDeviceId: string;
  requirement: ErrorModelRecoveryRequirement;
};

export function resolveListedCatalogForPicker(opts: {
  catalog: ModelPickerCatalog;
  selection?: ModelSelectionState | null;
  currentSource?: ListedSourceCurrent | null;
}): ModelPickerCatalog {
  const { catalog, selection = null, currentSource = null } = opts;
  const resolvedItem = resolveSelectedModel(selection, catalog)?.item ?? null;
  const currentProviderId = resolvedItem
    ? resolvedItem.kind === 'builtin'
      ? resolvedItem.providerId
      : ''
    : (currentSource?.providerId ?? '');
  const currentDeviceId = resolvedItem
    ? (resolvedItem.agentDeviceId ?? null)
    : (currentSource?.agentDeviceId ?? null);
  return listedModelCatalog(
    catalog,
    currentProviderId
      ? { agentDeviceId: currentDeviceId, providerId: currentProviderId }
      : null,
  );
}

function normalizeTrimmed(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || null;
}

function isValidHostProviderId(value: string): boolean {
  if (value.length === 0 || value.length > 128) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x40 || /\s/.test(value[i]!)) {
      return false;
    }
  }
  return true;
}

export function normalizeAcpEngineIdentity(providerId: string | null | undefined): string | null {
  const trimmed = normalizeTrimmed(providerId);
  if (!trimmed) return null;
  if (!trimmed.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return trimmed;
  const raw = trimmed.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at >= 0) {
    const base = raw.slice(0, at);
    const hostProvider = raw.slice(at + 1);
    if (!isValidHostProviderId(hostProvider)) return trimmed;
    const separator = base.lastIndexOf(':');
    if (separator <= 0 || separator >= base.length - 1) return trimmed;
    const harness = base.slice(separator + 1);
    return harness.includes('~') ? trimmed : `${PLUGIN_ENGINE_PROVIDER_PREFIX}${base}`;
  }
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator >= raw.length - 1) return trimmed;
  const harness = raw.slice(separator + 1);
  const tilde = harness.indexOf('~');
  if (tilde < 0) return trimmed;
  return tilde > 0 && /^[a-z0-9]{8}$/.test(harness.slice(tilde + 1))
    ? `${PLUGIN_ENGINE_PROVIDER_PREFIX}${raw.slice(0, separator + 1 + tilde)}`
    : trimmed;
}

export function isDifferentEngineRoute(
  fromRoute: ThreadModelRoute,
  toRoute: ThreadModelRoute,
  localDeviceId: string,
): boolean {
  const fromHarness = normalizeAgentKindToHarness(fromRoute.agentKind);
  const toHarness = normalizeAgentKindToHarness(toRoute.agentKind);
  if (!fromHarness || !toHarness) return false;
  if (fromHarness !== toHarness) return true;
  const fromDevice = normalizeAgentDeviceId(fromRoute.agentDeviceId, localDeviceId);
  const toDevice = normalizeAgentDeviceId(toRoute.agentDeviceId, localDeviceId);
  if (fromDevice !== toDevice) return true;
  if (fromHarness === 'acp') {
    const fromAcp = normalizeAcpEngineIdentity(fromRoute.providerId);
    const toAcp = normalizeAcpEngineIdentity(toRoute.providerId);
    if (fromAcp !== null && toAcp !== null && fromAcp !== toAcp) {
      return true;
    }
  }
  return false;
}

export function isDifferentModelRoute(
  fromRoute: ThreadModelRoute,
  toRoute: ThreadModelRoute,
  localDeviceId: string,
): boolean {
  const fromModel = normalizeTrimmed(fromRoute.model);
  const toModel = normalizeTrimmed(toRoute.model);
  if (fromModel !== null && toModel !== null && fromModel !== toModel) return true;
  if (
    fromModel !== null &&
    toModel !== null &&
    normalizeTrimmed(fromRoute.providerId) !== normalizeTrimmed(toRoute.providerId)
  ) {
    return true;
  }
  return isDifferentEngineRoute(fromRoute, toRoute, localDeviceId);
}

const MAX_FAILED_ROUTE_EPISODES = 128;
const failedRouteByEpisode = new Map<string, ThreadModelRoute>();

export function clearFailedRouteEpisodes(): void {
  failedRouteByEpisode.clear();
}

registerAccountCacheReset(clearFailedRouteEpisodes);

export function useTurnPolicyFailedRoute(
  episodeKey: string | null,
  committedRoute: ThreadModelRoute,
  persistAcrossRemount = true,
): ThreadModelRoute {
  const localEpisodeRef = useRef<{ key: string; route: ThreadModelRoute } | null>(null);
  const failedRoute =
    episodeKey === null
      ? committedRoute
      : persistAcrossRemount
        ? (failedRouteByEpisode.get(episodeKey) ?? committedRoute)
        : localEpisodeRef.current?.key === episodeKey
          ? localEpisodeRef.current.route
          : committedRoute;
  useEffect(() => {
    if (episodeKey === null) {
      localEpisodeRef.current = null;
      return;
    }
    if (!persistAcrossRemount) {
      if (localEpisodeRef.current?.key !== episodeKey) {
        localEpisodeRef.current = { key: episodeKey, route: committedRoute };
      }
      return;
    }
    const existing = failedRouteByEpisode.get(episodeKey);
    if (existing !== undefined) {
      failedRouteByEpisode.delete(episodeKey);
      failedRouteByEpisode.set(episodeKey, existing);
      return;
    }
    if (failedRouteByEpisode.size >= MAX_FAILED_ROUTE_EPISODES) {
      const oldestKey = failedRouteByEpisode.keys().next().value;
      if (oldestKey !== undefined) {
        failedRouteByEpisode.delete(oldestKey);
      }
    }
    failedRouteByEpisode.set(episodeKey, committedRoute);
  }, [episodeKey, committedRoute, persistAcrossRemount]);
  return failedRoute;
}

export function hasAlternativeModelForError(opts: HasAlternativeModelForErrorOptions): boolean {
  const { currentRoute, localDeviceId, requirement } = opts;
  const items = opts.catalog
    ? resolveListedCatalogForPicker({
        catalog: opts.catalog,
        selection: opts.selection,
        currentSource: opts.currentSource,
      }).allItems
    : opts.items;
  const currentHarness = normalizeAgentKindToHarness(currentRoute.agentKind);
  const currentModel = normalizeTrimmed(currentRoute.model);
  const currentProviderId = normalizeTrimmed(currentRoute.providerId);
  const currentAgentDeviceId = normalizeAgentDeviceId(currentRoute.agentDeviceId, localDeviceId);

  for (const item of items) {
    if (item.offline) continue;
    const itemProviderId = normalizeTrimmed(item.providerId);
    const itemAgentDeviceId = normalizeAgentDeviceId(item.agentDeviceId, localDeviceId);
    const harnesses: ReadonlyArray<{ id: PickerHarnessId; wireModelId: string }> =
      item.harnesses.length > 0
        ? item.harnesses
        : [{ id: item.defaultHarness, wireModelId: item.modelId }];

    for (const harness of harnesses) {
      const targetModel = normalizeTrimmed(harness.wireModelId || item.modelId);
      if (requirement === 'different-engine') {
        if (
          !currentHarness ||
          isDifferentEngineRoute(
            currentRoute,
            {
              agentKind: harness.id,
              model: targetModel,
              providerId: itemProviderId,
              agentDeviceId: itemAgentDeviceId,
            },
            localDeviceId,
          )
        ) {
          return true;
        }
        continue;
      }
      const sameRoute =
        currentHarness !== null &&
        currentModel !== null &&
        harness.id === currentHarness &&
        targetModel === currentModel &&
        itemProviderId === currentProviderId &&
        itemAgentDeviceId === currentAgentDeviceId;
      if (!sameRoute) {
        return true;
      }
    }
  }
  return false;
}
