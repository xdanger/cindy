import {
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  type ModelPickerItem,
  type PickerHarnessId,
  type ThreadModelRoute,
} from '../../modelPickerPure';

export type ErrorModelRecoveryRequirement = 'different-route' | 'different-engine';

function normalizeTrimmed(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || null;
}

export function hasAlternativeModelForError(opts: {
  items: readonly ModelPickerItem[];
  currentRoute: ThreadModelRoute;
  localDeviceId: string;
  requirement: ErrorModelRecoveryRequirement;
}): boolean {
  const { items, currentRoute, localDeviceId, requirement } = opts;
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
      if (requirement === 'different-engine') {
        if (
          !currentHarness ||
          harness.id !== currentHarness ||
          (currentHarness === 'acp' &&
            currentProviderId !== null &&
            itemProviderId !== null &&
            itemProviderId !== currentProviderId)
        ) {
          return true;
        }
        continue;
      }
      const targetModel = normalizeTrimmed(harness.wireModelId || item.modelId);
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
