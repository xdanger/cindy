import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { normalizeWorkingDirPrefKey } from '../net/localCache';
import {
  getHarnessLabel,
  inferModelIconKind,
  isGeminiModel,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  normalizeModelSpeed,
  type FallbackModelDisplay,
  type ModelIconKind,
  type ModelPickerCatalog,
  type ModelPickerItem,
  type ModelSelectionState,
  type PickerHarnessId,
  type PickerHarnessOption,
  type ResolvedModelSelection,
  type ThreadModelRoute,
} from '../modelPickerPure';
import type { UnifiedThread } from '../types';
import { reconcileEffortForHarness, reconcileSpeedForHarness } from './items';
import { listedModelCatalog, unavailableSourceItemIds } from './listedSources';

export function selectionForItem(item: ModelPickerItem): ModelSelectionState {
  return {
    itemId: item.id,
    harness: item.defaultHarness,
    effort: item.defaultEffort,
    speed: item.defaultSpeed,
  };
}

export function switchSelectionHarness(
  item: ModelPickerItem,
  current: ModelSelectionState,
  nextHarnessId: PickerHarnessId,
): ModelSelectionState {
  const target = item.harnesses.find((h) => h.id === nextHarnessId);
  if (!target) return current;
  return {
    itemId: item.id,
    harness: target.id,
    effort: reconcileEffortForHarness(current.effort, target),
    speed: reconcileSpeedForHarness(current.speed, target),
  };
}

export function usesUnavailableSourceCopy(
  selection: ModelSelectionState,
  catalog: ModelPickerCatalog,
): boolean {
  return unavailableSourceItemIds(catalog).has(selection.itemId);
}

export function reconcileModelSelection(
  current: ModelSelectionState | null,
  catalog: ModelPickerCatalog,
  opts: { allowFallback?: boolean } = {},
): ModelSelectionState | null {
  const allowFallback = opts.allowFallback ?? true;
  if (catalog.allItems.length === 0) return current && !allowFallback ? current : null;
  if (current) {
    const matched = catalog.allItems.find((item) => item.id === current.itemId && !item.offline);
    if (matched) {
      const exactHarness = matched.harnesses.find((h) => h.id === current.harness);
      if (exactHarness) {
        return {
          itemId: matched.id,
          harness: exactHarness.id,
          effort: reconcileEffortForHarness(current.effort, exactHarness),
          speed: reconcileSpeedForHarness(current.speed, exactHarness),
        };
      }
      if (!allowFallback) {
        return current;
      }
      const fallbackHarness =
        matched.harnesses.find((h) => h.id === matched.defaultHarness) ?? matched.harnesses[0];
      if (fallbackHarness) {
        return {
          itemId: matched.id,
          harness: fallbackHarness.id,
          effort: reconcileEffortForHarness(current.effort, fallbackHarness),
          speed: reconcileSpeedForHarness(current.speed, fallbackHarness),
        };
      }
    }
    if (!allowFallback) {
      return current;
    }
  }
  const listed = listedModelCatalog(catalog, null);
  const usable = (item: ModelPickerItem) => !item.offline && !item.askBeforeUse;
  const fallback = listed.primaryItems.find(usable) ?? listed.otherItems.find(usable);
  return fallback ? selectionForItem(fallback) : null;
}

export function resolveSelectedModel(
  selection: ModelSelectionState | null,
  catalog: ModelPickerCatalog,
): ResolvedModelSelection | null {
  if (!selection) return null;
  const item = catalog.allItems.find((candidate) => candidate.id === selection.itemId);
  if (!item || item.offline) return null;
  const harness = item.harnesses.find((h) => h.id === selection.harness);
  if (!harness) return null;
  return {
    item,
    harness,
    effort: reconcileEffortForHarness(selection.effort, harness),
    speed: reconcileSpeedForHarness(selection.speed, harness),
  };
}

export function filterModelItems(
  items: readonly ModelPickerItem[],
  query: string,
): ModelPickerItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter(
    (item) =>
      item.displayName.toLowerCase().includes(q) ||
      item.modelId.toLowerCase().includes(q) ||
      item.providerName.toLowerCase().includes(q) ||
      (item.kind === 'plugin' && item.harnesses.some((h) => h.label.toLowerCase().includes(q))) ||
      (item.agentDeviceName?.toLowerCase().includes(q) ?? false) ||
      (item.description?.toLowerCase().includes(q) ?? false),
  );
}

export function matchThreadModelSelection(
  route: ThreadModelRoute | null | undefined,
  catalog: ModelPickerCatalog,
  opts?: { localDeviceId?: string | null },
): ModelSelectionState | null {
  if (!route || catalog.allItems.length === 0) return null;
  const harnessId = normalizeAgentKindToHarness(route.agentKind);
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  if (!harnessId || !model) return null;

  const providerId =
    typeof route.providerId === 'string' && route.providerId.trim()
      ? route.providerId.trim()
      : null;
  const agentDeviceId = normalizeAgentDeviceId(route.agentDeviceId, opts?.localDeviceId);
  const effort = typeof route.effort === 'string' ? route.effort.trim() : '';
  const speed = normalizeModelSpeed(route.fastMode);

  let best: { item: ModelPickerItem; harness: PickerHarnessOption; score: number } | null = null;
  for (const item of catalog.allItems) {
    if (item.offline) continue;
    const itemDeviceId = normalizeAgentDeviceId(item.agentDeviceId, opts?.localDeviceId);
    if (itemDeviceId !== agentDeviceId) continue;

    const harness = item.harnesses.find((h) => h.id === harnessId);
    if (!harness) continue;

    const modelMatches = item.modelId === model || harness.wireModelId === model;
    if (!modelMatches) continue;

    const exactProvider = providerId !== null && item.providerId === providerId;
    if (harnessId === 'acp' && providerId !== null && !exactProvider) continue;
    if (providerId !== null && !exactProvider && item.providerId) continue;

    let score = 0;
    if (exactProvider) score += 100;
    if (item.section !== 'other') score += 40;
    if (effort && item.defaultEffort === effort) score += 12;
    if (item.defaultSpeed === speed) score += 10;
    if (item.defaultHarness === harnessId) score += 5;
    if (harness.wireModelId === model) score += 2;

    if (!best || score > best.score) {
      best = { item, harness, score };
    }
  }

  if (!best) return null;
  return {
    itemId: best.item.id,
    harness: best.harness.id,
    effort: reconcileEffortForHarness(effort || undefined, best.harness),
    speed: reconcileSpeedForHarness(speed, best.harness),
  };
}

export function findLastThreadModelSelectionForDir(opts: {
  threads: readonly Pick<
    UnifiedThread,
    | 'executorId'
    | 'workingDir'
    | 'projectDir'
    | 'workspaceKind'
    | 'remoteHostId'
    | 'isBuddyThread'
    | 'isAutomationThread'
    | 'orcaRole'
    | 'source'
    | 'agentKind'
    | 'model'
    | 'providerId'
    | 'agentDeviceId'
    | 'effort'
    | 'fastMode'
    | 'createdAt'
    | 'updatedAt'
  >[];
  executorId: string;
  workingDir: string;
  catalog: ModelPickerCatalog;
}): ModelSelectionState | null {
  if (!opts.executorId || opts.catalog.allItems.length === 0 || opts.threads.length === 0) {
    return null;
  }
  const targetDirKey = normalizeWorkingDirPrefKey(opts.workingDir);
  const candidates = opts.threads.filter((th) => {
    if (th.executorId !== opts.executorId) return false;
    if (th.remoteHostId) return false;
    if (th.isBuddyThread || th.isAutomationThread) return false;
    if (th.orcaRole === 'worker') return false;
    if (typeof th.source === 'string' && th.source.trim().toLowerCase() === 'bot') return false;
    if (!th.agentKind || !th.model) return false;
    const workKey = normalizeWorkingDirPrefKey(th.workingDir);
    const projKey = normalizeWorkingDirPrefKey(th.projectDir);
    const isDialogueThread =
      th.workspaceKind === 'dialogue' || (workKey === '' && projKey === '');
    if (targetDirKey === '') {
      return isDialogueThread;
    }
    if (isDialogueThread) return false;
    return workKey === targetDirKey || projKey === targetDirKey;
  });
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aRecency = Math.max(a.updatedAt || 0, a.createdAt || 0);
    const bRecency = Math.max(b.updatedAt || 0, b.createdAt || 0);
    if (bRecency !== aRecency) return bRecency - aRecency;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  const askIds = unavailableSourceItemIds(opts.catalog);
  for (const th of candidates) {
    const matched = matchThreadModelSelection(
      {
        agentKind: th.agentKind,
        model: th.model,
        providerId: th.providerId,
        agentDeviceId: th.agentDeviceId,
        effort: th.effort,
        fastMode: th.fastMode,
      },
      opts.catalog,
      { localDeviceId: opts.executorId },
    );
    if (matched && !askIds.has(matched.itemId)) return matched;
  }
  return null;
}

export function formatFallbackModelDisplay(
  route: ThreadModelRoute | null | undefined,
  cachedDisplay?: { displayName: string; iconKind?: ModelIconKind } | null,
): FallbackModelDisplay | null {
  if (!route) return null;
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  const harness = normalizeAgentKindToHarness(route.agentKind);
  const providerId = typeof route.providerId === 'string' ? route.providerId.trim() : '';
  if (!model && !harness) return null;

  const cachedName =
    model && typeof cachedDisplay?.displayName === 'string' && cachedDisplay.displayName.trim()
      ? cachedDisplay.displayName.trim()
      : '';
  const displayName = cachedName || model || (harness ? getHarnessLabel(harness) : '');
  const isAg = isAntigravityEngine({ providerId, name: providerId });
  const iconKind: ModelIconKind =
    model && cachedDisplay?.iconKind
      ? cachedDisplay.iconKind === 'antigravity'
        ? 'gemini'
        : cachedDisplay.iconKind
      : isGeminiModel({ id: model, displayName }) || isAg
        ? 'gemini'
        : inferModelIconKind(model, displayName, providerId);

  const effort =
    typeof route.effort === 'string' && route.effort.trim() ? route.effort.trim() : undefined;
  const speed = normalizeModelSpeed(route.fastMode);

  return {
    displayName,
    iconKind,
    ...(effort ? { effort } : {}),
    ...(speed !== false ? { speed } : {}),
  };
}

export function filterCatalogForThread(
  catalog: ModelPickerCatalog,
  thread: { remoteHostId?: string | null; agentKind?: string | null },
): ModelPickerCatalog {
  if (!thread.remoteHostId) return catalog;
  const committedHarness = normalizeAgentKindToHarness(thread.agentKind);
  if (!committedHarness) return catalog;

  const filterItem = (item: ModelPickerItem): ModelPickerItem | null => {
    if (item.offline || item.agentDeviceId) return null;
    if (item.section === 'favorite' && item.defaultHarness !== committedHarness) return null;
    const matchingHarnesses = item.harnesses.filter((h) => h.id === committedHarness);
    if (matchingHarnesses.length === 0) return null;
    if (
      matchingHarnesses.length === item.harnesses.length &&
      item.defaultHarness === committedHarness
    ) {
      return item;
    }
    const targetHarness = matchingHarnesses[0]!;
    return {
      ...item,
      harnesses: matchingHarnesses,
      defaultHarness: targetHarness.id,
      defaultEffort: reconcileEffortForHarness(item.defaultEffort, targetHarness),
      defaultSpeed: reconcileSpeedForHarness(item.defaultSpeed, targetHarness),
    };
  };

  const primaryItems = catalog.primaryItems
    .map(filterItem)
    .filter((item): item is ModelPickerItem => item !== null);
  const otherItems = catalog.otherItems
    .map(filterItem)
    .filter((item): item is ModelPickerItem => item !== null);

  return {
    primaryItems,
    otherItems,
    allItems: [...primaryItems, ...otherItems],
    hasPrimarySplit: primaryItems.length > 0,
    availableAgents: catalog.availableAgents.filter((a) => a.id === committedHarness),
    ...(catalog.sources ? { sources: { base: catalog.sources.base, others: [] } } : {}),
    ...(catalog.aliasSources
      ? { aliasSources: { base: catalog.aliasSources.base, others: [] } }
      : {}),
  };
}
