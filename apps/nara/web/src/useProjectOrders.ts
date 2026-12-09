import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { customProjectOrders, type CustomProjectOrders } from './threadFilters';
import type { NaraProjectOrderSnapshot, RunnerDevice } from './types';
import { useMinuteClock } from './useMinuteClock';

interface Known {
  scope: string;
  snapshots: ReadonlyMap<string, NaraProjectOrderSnapshot>;
}

export function useProjectOrders(runners: readonly RunnerDevice[], scope: string): CustomProjectOrders {
  const [known, setKnown] = useState<Known>(() => ({ scope, snapshots: new Map() }));
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const latestRead = useRef(new Map<string, number>());
  const minute = useMinuteClock();

  const deviceIds = useMemo(
    () => runners.map((runner) => runner.deviceId).sort().join('\u0000'),
    [runners],
  );
  const reachableIds = useMemo(
    () =>
      runners
        .filter((runner) => runner.online && runner.remoteControlEnabled)
        .map((runner) => runner.deviceId)
        .sort()
        .join('\u0000'),
    [runners],
  );

  const store = (startScope: string, deviceId: string, snapshot: NaraProjectOrderSnapshot) => {
    setKnown((prev) => {
      const base = prev.scope === startScope ? prev.snapshots : new Map<string, NaraProjectOrderSnapshot>();
      if (base.get(deviceId) === snapshot) return prev;
      return { scope: startScope, snapshots: new Map(base).set(deviceId, snapshot) };
    });
  };

  const readRef = useRef((deviceId: string) => {
    const startScope = scopeRef.current;
    const seq = (latestRead.current.get(deviceId) ?? 0) + 1;
    latestRead.current.set(deviceId, seq);
    void api.getRunnerProjectOrder(deviceId).then(
      (snapshot) => {
        if (scopeRef.current !== startScope || latestRead.current.get(deviceId) !== seq) return;
        if (snapshot) store(startScope, deviceId, snapshot);
      },
      () => undefined,
    );
  });

  const peekCachedRef = useRef((ids: string) => {
    const startScope = scopeRef.current;
    for (const deviceId of ids ? ids.split('\u0000') : []) {
      const cached = api.peekCachedRunnerMeta(deviceId)?.projectOrder;
      if (!cached) continue;
      setKnown((prev) =>
        prev.scope === startScope && prev.snapshots.has(deviceId)
          ? prev
          : {
              scope: startScope,
              snapshots: new Map(prev.scope === startScope ? prev.snapshots : []).set(deviceId, cached),
            },
      );
    }
  });
  const deviceIdsRef = useRef(deviceIds);
  deviceIdsRef.current = deviceIds;

  useEffect(() => {
    setKnown((prev) => (prev.scope === scope ? prev : { scope, snapshots: new Map() }));
  }, [scope]);

  useEffect(() => {
    peekCachedRef.current(deviceIds);
  }, [deviceIds, scope]);

  useEffect(() => {
    for (const deviceId of reachableIds ? reachableIds.split('\u0000') : []) readRef.current(deviceId);
  }, [reachableIds, scope, minute]);

  useEffect(
    () =>
      api.subscribeEvents((event) => {
        if (event.type === 'device-config' && event.data.domains.includes('projectOrder')) {
          readRef.current(event.data.deviceId);
        } else if (event.type === 'cache-hydrated') {
          peekCachedRef.current(deviceIdsRef.current);
        }
      }),
    [],
  );

  return useMemo(
    () => customProjectOrders(known.scope === scope ? known.snapshots : new Map()),
    [known, scope],
  );
}
