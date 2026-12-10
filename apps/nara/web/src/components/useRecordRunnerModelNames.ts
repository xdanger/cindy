import { useEffect, useRef } from 'react';
import {
  readModelNameInvalidationGenerations,
  recordRunnerMetaModelNames,
  type ModelNameInvalidationGenerations,
} from '../modelNameCache';
import type { RunnerMetaResponse } from '../types';

export function useRecordRunnerModelNames(
  accountScope: string,
  executorId: string,
  runnerMeta: RunnerMetaResponse | null,
): ModelNameInvalidationGenerations {
  const genRef = useRef<{
    scope: string;
    gens: ModelNameInvalidationGenerations;
  } | null>(null);
  if (!genRef.current || genRef.current.scope !== accountScope) {
    genRef.current = {
      scope: accountScope,
      gens: readModelNameInvalidationGenerations(accountScope),
    };
  }

  useEffect(() => {
    if (
      accountScope &&
      executorId &&
      runnerMeta &&
      runnerMeta.deviceId === executorId &&
      !runnerMeta.agentsLoadError
    ) {
      recordRunnerMetaModelNames(accountScope, runnerMeta, {
        deviceId: executorId,
        expectedGenerations: genRef.current?.gens,
        replaceRemoteCatalogs: false,
      });
    }
  }, [accountScope, executorId, runnerMeta]);

  return genRef.current.gens;
}
