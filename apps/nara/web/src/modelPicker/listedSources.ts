import {
  effectiveSubscriptionAccountKeys,
  listedSourceFolds,
  type ProviderView,
} from '@cindy/model-providers';
import type { ModelPickerCatalog, ModelPickerItem, ModelPickerSources } from '../modelPickerPure';

export interface ListedSourceCurrent {
  agentDeviceId?: string | null;
  providerId: string;
}

function hasLoginIdentity(provider: ProviderView): boolean {
  return Boolean(
    effectiveSubscriptionAccountKeys(provider)?.length ||
      provider.subscriptionAccount?.identity?.trim() ||
      provider.openAiAccount?.identity?.trim(),
  );
}

function sourceKey(deviceId: string | null | undefined, providerId: string): string {
  return `${deviceId ?? ''}\n${providerId}`;
}

function rowCovers(representative: ModelPickerItem, row: ModelPickerItem): boolean {
  return row.harnesses.every((harness) => {
    const match = representative.harnesses.find((candidate) => candidate.id === harness.id);
    return (
      !!match &&
      harness.efforts.every((effort) => match.efforts.includes(effort)) &&
      (!harness.supportsFastMode || match.supportsFastMode) &&
      (!harness.supportsUltrafastMode || match.supportsUltrafastMode)
    );
  });
}

function finalRepresentative(
  folds: ReturnType<typeof listedSourceFolds>,
  deviceId: string | null | undefined,
  providerId: string,
) {
  let ref = folds.foldedInto.get(sourceKey(deviceId, providerId));
  for (let hop = 0; ref && hop < 8; hop += 1) {
    const next = folds.foldedInto.get(sourceKey(ref.deviceId, ref.providerId));
    if (!next) break;
    ref = next;
  }
  return ref ?? null;
}

function listedSourcePolicy(
  catalog: ModelPickerCatalog,
  sources: ModelPickerSources,
  current: ListedSourceCurrent | null,
) {
  const currentRef = current?.providerId
    ? { deviceId: current.agentDeviceId ?? null, providerId: current.providerId }
    : null;
  const base = sources.base.filter((provider) => !(provider as { group?: unknown }).group);
  const folds = listedSourceFolds({
    base: base.filter(hasLoginIdentity),
    others: sources.others.map((other) => ({
      deviceId: other.deviceId,
      providers: other.providers.filter(hasLoginIdentity),
    })),
    current: currentRef,
    honorRunLocation: true,
  });
  const notSubscription = (provider: ProviderView) =>
    !!provider.auth?.method && provider.auth.method !== 'oauth';
  const disconnectedBase = base.filter(
    (provider) => !provider.connected && !notSubscription(provider),
  );
  const sourceAsks = new Map<string, string>();
  const inheritedAsk = new Map<string, string>();
  for (const other of disconnectedBase.length > 0 ? sources.others : []) {
    for (const provider of other.providers) {
      if (notSubscription(provider)) continue;
      const key = sourceKey(other.deviceId, provider.id);
      const ask = listedSourceFolds({
        base: disconnectedBase,
        others: [{ deviceId: other.deviceId, providers: [provider] }],
        current: currentRef?.deviceId === null ? currentRef : null,
        honorRunLocation: true,
      }).askBeforeUse.get(key);
      if (!ask) continue;
      sourceAsks.set(key, ask);
      const ref = finalRepresentative(folds, other.deviceId, provider.id);
      if (ref?.deviceId) inheritedAsk.set(sourceKey(ref.deviceId, ref.providerId), ask);
    }
  }
  const isFolded = (item: ModelPickerItem): boolean => {
    if (item.kind !== 'builtin' || item.section !== 'other') return false;
    const ref = finalRepresentative(folds, item.agentDeviceId, item.providerId);
    return (
      !!ref &&
      catalog.otherItems.some(
        (row) =>
          row.kind === 'builtin' &&
          (row.agentDeviceId ?? null) === ref.deviceId &&
          row.providerId === ref.providerId &&
          row.modelId === item.modelId &&
          rowCovers(row, item),
      )
    );
  };
  const askFor = (item: ModelPickerItem): string | undefined => {
    if (item.kind !== 'builtin' || !item.agentDeviceId) return undefined;
    if (currentRef?.deviceId === item.agentDeviceId && currentRef.providerId === item.providerId) {
      return undefined;
    }
    const key = sourceKey(item.agentDeviceId, item.providerId);
    const ref = finalRepresentative(folds, item.agentDeviceId, item.providerId);
    const refKey = ref?.deviceId ? sourceKey(ref.deviceId, ref.providerId) : null;
    return (
      sourceAsks.get(key) ??
      inheritedAsk.get(key) ??
      (refKey ? (sourceAsks.get(refKey) ?? inheritedAsk.get(refKey)) : undefined)
    );
  };
  return { isFolded, askFor };
}

export function listedModelCatalog(
  catalog: ModelPickerCatalog,
  current: ListedSourceCurrent | null,
): ModelPickerCatalog {
  const sources: ModelPickerSources | undefined = catalog.sources;
  if (!sources) return catalog;
  const { isFolded, askFor } = listedSourcePolicy(catalog, sources, current);
  const annotate = (item: ModelPickerItem): ModelPickerItem => {
    const baseProviderId = askFor(item);
    if (!baseProviderId) return item;
    const baseProvider = sources.base.find((provider) => provider.id === baseProviderId);
    return { ...item, askBeforeUse: { providerName: baseProvider?.name || baseProviderId } };
  };
  const changed = catalog.allItems.some((item) => isFolded(item) || askFor(item) !== undefined);
  if (!changed) return catalog;
  const primaryItems = catalog.primaryItems.map(annotate);
  const otherItems = catalog.otherItems.filter((item) => !isFolded(item)).map(annotate);
  return { ...catalog, primaryItems, otherItems, allItems: [...primaryItems, ...otherItems] };
}

export function unavailableSourceItemIds(catalog: ModelPickerCatalog): Set<string> {
  if (!catalog.sources) return new Set();
  const { askFor } = listedSourcePolicy(catalog, catalog.sources, null);
  return new Set(
    catalog.allItems.filter((item) => askFor(item) !== undefined).map((item) => item.id),
  );
}
