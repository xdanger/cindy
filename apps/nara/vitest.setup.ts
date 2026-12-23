import { afterEach, beforeEach } from 'vitest';
import { invalidateAllAccountStores } from './web/src/scopedStorage';

function createMemoryStorage(): { storage: Storage; reset: () => void } {
  const store = new Map<string, string>();
  const getItem = (key: string) => store.get(key) ?? null;
  const setItem = (key: string, value: string) => {
    store.set(key, String(value));
  };
  const removeItem = (key: string) => {
    store.delete(key);
  };
  const clear = () => {
    store.clear();
  };
  const key = (index: number) => [...store.keys()][index] ?? null;

  const storage = {} as Storage;
  const restoreProperties = () => {
    Object.defineProperties(storage, {
      getItem: { value: getItem, configurable: true, writable: true, enumerable: true },
      setItem: { value: setItem, configurable: true, writable: true, enumerable: true },
      removeItem: { value: removeItem, configurable: true, writable: true, enumerable: true },
      clear: { value: clear, configurable: true, writable: true, enumerable: true },
      key: { value: key, configurable: true, writable: true, enumerable: true },
      length: { get: () => store.size, configurable: true, enumerable: true },
    });
  };
  restoreProperties();

  return {
    storage,
    reset: () => {
      store.clear();
      restoreProperties();
    },
  };
}

function installStorage(storage: Storage): void {
  const descriptor: PropertyDescriptor = {
    value: storage,
    configurable: true,
    writable: true,
  };
  Object.defineProperty(globalThis, 'localStorage', descriptor);
  if (typeof window !== 'undefined' && (window as unknown) !== globalThis) {
    Object.defineProperty(window, 'localStorage', descriptor);
  }
}

if (typeof window !== 'undefined') {
  const { storage, reset } = createMemoryStorage();
  installStorage(storage);

  const resetStorage = () => {
    reset();
    installStorage(storage);
    invalidateAllAccountStores({ storage });
  };

  beforeEach(resetStorage);
  afterEach(resetStorage);
}
