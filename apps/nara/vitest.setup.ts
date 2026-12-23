import { afterEach, beforeEach } from 'vitest';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

function installMemoryLocalStorage(): void {
  const storage = createMemoryStorage();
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
  installMemoryLocalStorage();

  beforeEach(() => {
    installMemoryLocalStorage();
  });

  afterEach(() => {
    installMemoryLocalStorage();
  });
}
