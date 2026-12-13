import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import {
  chatEligibleSourcesForModel,
  isCindyAutoModelId,
  isCindyDistributedProvider,
  isModelSelectableForNewRoute,
  providerCatalogId,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import { normalizeWorkingDirPrefKey } from '../net/localCache';
import {
  getHarnessLabel,
  inferModelIconKind,
  isGeminiModel,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  normalizeModelSpeed,
  type BuiltinAgentKind,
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

interface ProductDefaultPolicy {
  readonly providerId: 'openai' | 'anthropic' | 'xd';
  readonly accessKind: 'subscription' | 'managed';
  readonly agents: readonly BuiltinAgentKind[];
  readonly modelIds: readonly string[];
  readonly fallbackModelIds?: readonly string[];
  readonly allowOtherModels?: boolean;
  readonly followsSilentSwitch?: boolean;
  readonly serverMarkedAuto?: boolean;
}

const PRODUCT_DEFAULT_POLICIES: readonly ProductDefaultPolicy[] = [
  {
    providerId: 'openai',
    accessKind: 'subscription',
    agents: ['codex'],
    modelIds: [
      'gpt-6.3-astra',
      'chatgpt/gpt-6.3-astra',
      'gpt-6.2-astra',
      'chatgpt/gpt-6.2-astra',
      'gpt-6-astra',
      'chatgpt/gpt-6-astra',
    ],
    fallbackModelIds: ['gpt-6.2-sol', 'chatgpt/gpt-6.2-sol'],
  },
  {
    providerId: 'anthropic',
    accessKind: 'subscription',
    agents: ['claude-code'],
    modelIds: ['claude-opus-5-5', 'anthropic/claude-opus-5-5'],
  },
  {
    providerId: 'xd',
    accessKind: 'managed',
    agents: ['pi'],
    modelIds: ['auto'],
    allowOtherModels: false,
    serverMarkedAuto: true,
    followsSilentSwitch: true,
  },
];

type DefaultModelSearchPass = 'serverMarkedAuto' | 'preferred' | 'fallback' | 'other';

function byModelSortOrder(a: CatalogModel, b: CatalogModel): number {
  return (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER);
}

function isServerMarkedAutoModel(model: CatalogModel, agent: BuiltinAgentKind): boolean {
  return isCindyAutoModelId(model.id) && (model.newSessionDefault?.includes(agent) ?? false);
}

function providerDefaultCatalogId(provider: ProviderView): string {
  return provider.auth ? providerCatalogId(provider) : provider.id;
}

function isAvailableDefaultProvider(provider: ProviderView): boolean {
  return provider.connected && !provider.suspended && !provider.modelDiscoveryFailure;
}

function findRecommendedDefaultSelection(
  listed: ModelPickerCatalog,
  catalog: ModelPickerCatalog,
  usable: (item: ModelPickerItem) => boolean,
): ModelSelectionState | null {
  const baseProviders = catalog.sources?.base;
  if (!baseProviders || baseProviders.length === 0) return null;
  const usableLocalItems = listed.otherItems.filter(
    (item) => item.kind === 'builtin' && !item.agentDeviceId && usable(item),
  );
  if (usableLocalItems.length === 0) return null;

  const findItemForCandidate = (
    providerId: string,
    agent: BuiltinAgentKind,
    modelId: string,
  ): ModelSelectionState | null => {
    for (const item of usableLocalItems) {
      if (item.providerId !== providerId) continue;
      const harness = item.harnesses.find(
        (candidate) =>
          candidate.id === agent &&
          (candidate.wireModelId === modelId || item.modelId === modelId),
      );
      if (!harness) continue;
      return {
        itemId: item.id,
        harness: harness.id,
        effort: harness.defaultEffort,
        speed: false,
      };
    }
    return null;
  };

  for (const policy of PRODUCT_DEFAULT_POLICIES) {
    const isPolicyProvider = (candidate: ProviderView) =>
      providerDefaultCatalogId(candidate) === policy.providerId;
    const matchingProviders = baseProviders
      .filter(
        (candidate) =>
          ((isPolicyProvider(candidate) && candidate.access?.kind === policy.accessKind) ||
            (policy.serverMarkedAuto === true && isCindyDistributedProvider(candidate))) &&
          isAvailableDefaultProvider(candidate),
      )
      .sort((a, b) => Number(isPolicyProvider(b)) - Number(isPolicyProvider(a)));
    if (matchingProviders.length === 0) continue;

    const passes: DefaultModelSearchPass[] = [
      ...(policy.serverMarkedAuto ? ['serverMarkedAuto' as const] : []),
      'preferred',
      ...(policy.fallbackModelIds ? ['fallback' as const] : []),
      ...(policy.allowOtherModels === false ? [] : ['other' as const]),
    ];
    const searchAgents = (provider: ProviderView): readonly BuiltinAgentKind[] =>
      policy.followsSilentSwitch && isPolicyProvider(provider)
        ? [
            ...policy.agents,
            ...(provider.agents ?? []).filter((agent) => !policy.agents.includes(agent)),
          ]
        : policy.agents;

    for (const pass of passes) {
      for (const provider of matchingProviders) {
        for (const agent of searchAgents(provider)) {
          const silentSwitchTarget = !policy.agents.includes(agent);
          const models = (provider.models[agent] ?? []).filter(
            (model) => !silentSwitchTarget || model.silentSwitch === true,
          );
          if (models.length === 0) continue;
          const ids = pass === 'fallback' ? policy.fallbackModelIds! : policy.modelIds;
          const candidates =
            pass === 'serverMarkedAuto'
              ? models
                  .filter((model) => isServerMarkedAutoModel(model, agent))
                  .sort(byModelSortOrder)
              : pass === 'preferred' || pass === 'fallback'
                ? ids
                    .map((id) => models.find((model) => model.id === id))
                    .filter((model): model is CatalogModel => model !== undefined)
                : models.slice().sort(byModelSortOrder);

          for (const model of candidates) {
            if (!isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })) {
              continue;
            }
            if (
              silentSwitchTarget &&
              chatEligibleSourcesForModel([provider], model.id, agent).length === 0
            ) {
              continue;
            }
            const matched = findItemForCandidate(provider.id, agent, model.id);
            if (matched) return matched;
          }
        }
      }
    }
  }
  return null;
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
  const usableFavorite = listed.primaryItems.find(
    (item) => item.section === 'favorite' && usable(item),
  );
  if (usableFavorite) return selectionForItem(usableFavorite);
  const recommended = findRecommendedDefaultSelection(listed, catalog, usable);
  if (recommended) return recommended;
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
