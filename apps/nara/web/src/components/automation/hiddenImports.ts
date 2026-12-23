import { useCallback, useState } from 'react';
import { createScopedStore } from '../../scopedStorage';

const LIMIT = 200;

const store = createScopedStore<string[]>({
  key: 'nara:automation-import-hidden:v1',
  defaultValue: () => [],
  decode: (raw) => {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  },
  encode: (keys) => (keys.length > 0 ? JSON.stringify(keys.slice(-LIMIT)) : null),
});

export const importVersionKey = (deviceId: string, workingDir: string, configHash: string) =>
  JSON.stringify([deviceId, workingDir, configHash]);

export function useHiddenImports() {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set(store.get()));
  const hide = useCallback((key: string) => {
    store.set([...store.get({ fresh: true }).filter((item) => item !== key), key]);
    setHidden((current) => new Set([...current, key]));
  }, []);
  return { hidden, hide };
}
