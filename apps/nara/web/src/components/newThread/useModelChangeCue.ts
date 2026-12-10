import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModelSpeed } from '../../types';
import type { ModelChangeCue } from '../ModelPicker';
import type {
  ResolvedModelSelection,
  ShownModelSnapshot,
} from './types';
import type { NewThreadSharedRefs } from './sharedRefs';

export function useModelChangeCue({
  executorId,
  resolvedModel,
  isModelPickerOpen,
  refs,
}: {
  executorId: string;
  resolvedModel: ResolvedModelSelection | null;
  isModelPickerOpen: boolean;
  refs: NewThreadSharedRefs;
}): {
  modelChangeCue: ModelChangeCue | null;
  currentShownModel: ShownModelSnapshot | null;
} {
  const [modelChangeCue, setModelChangeCue] = useState<ModelChangeCue | null>(null);
  const modelChangeCueSeqRef = useRef(0);

  const shownModelRouteKey = useMemo(
    () =>
      resolvedModel
        ? JSON.stringify([
            resolvedModel.item.displayName,
            resolvedModel.item.providerId,
            resolvedModel.item.agentDeviceId ?? '',
            resolvedModel.item.modelId,
            resolvedModel.harness.id,
          ])
        : null,
    [resolvedModel],
  );
  const shownModelName = resolvedModel?.item.displayName ?? '';
  const shownModelEffort = resolvedModel
    ? resolvedModel.harness.efforts.length > 0
      ? resolvedModel.effort
      : ''
    : '';
  const shownModelSpeed: ModelSpeed = resolvedModel?.speed ?? false;

  useEffect(() => {
    setModelChangeCue(null);
  }, [executorId]);

  useEffect(() => {
    const armed = refs.dirPickShownModel;
    if (!armed) return;
    if (armed.executorId !== executorId) {
      refs.dirPickShownModel = null;
      return;
    }
    if (shownModelRouteKey === null) {
      setModelChangeCue(null);
      return;
    }
    if (isModelPickerOpen) return;
    const nextShown: ShownModelSnapshot = {
      routeKey: shownModelRouteKey,
      displayName: shownModelName,
      effort: shownModelEffort,
      speed: shownModelSpeed,
    };
    if (armed.shown !== null) {
      const nameChanged = armed.shown.displayName !== nextShown.displayName;
      const effortChanged = armed.shown.effort !== nextShown.effort;
      const speedChanged = armed.shown.speed !== nextShown.speed;
      const routeOnlyChanged =
        armed.shown.routeKey !== nextShown.routeKey &&
        !nameChanged &&
        !effortChanged &&
        !speedChanged;
      const modelChanged = nameChanged || routeOnlyChanged;
      if (modelChanged || effortChanged || speedChanged) {
        modelChangeCueSeqRef.current += 1;
        setModelChangeCue({
          id: modelChangeCueSeqRef.current,
          model: modelChanged,
          effort: effortChanged,
          speed: speedChanged,
        });
      }
    }
    armed.shown = nextShown;
  }, [
    shownModelRouteKey,
    shownModelName,
    shownModelEffort,
    shownModelSpeed,
    executorId,
    isModelPickerOpen,
    refs,
  ]);

  const currentShownModel: ShownModelSnapshot | null =
    shownModelRouteKey !== null
      ? {
          routeKey: shownModelRouteKey,
          displayName: shownModelName,
          effort: shownModelEffort,
          speed: shownModelSpeed,
        }
      : null;

  return { modelChangeCue, currentShownModel };
}
