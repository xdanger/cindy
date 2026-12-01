// @vitest-environment jsdom
// Test value:
// - Production entry & observable result: `ensureInitialLocaleReady` bounded startup wait and `I18nProvider`
//   failed language switch recovery (keeping active locale intact, exposing error state, and recovering on retry).
// - Rule basis: `docs/dev-rules/engineering-conventions.md` §5 locale loading must never block startup indefinitely
//   or silently drop a working locale to English when a lazy chunk fails to load.
// - Coverage gap: Existing i18n unit tests preloaded all catalogs and never exercised stalled startup or chunk load failure.
// - Minimal failing input: A stalled `fr` loader on startup, and a failing `fr` loader while switching from `de` to `fr`.
// - Tier: unit
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

import {
  I18nProvider,
  LOCALE_STORAGE_KEY,
  ensureInitialLocaleReady,
  loadLocaleCatalog,
  setActiveLocaleForTests,
  setLocaleLoaderForTests,
  useI18n,
  type I18nContextValue,
} from './index';

describe('Nara i18n startup timeout & failed switch recovery', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    localStorage.clear();
    setActiveLocaleForTests(null);
    document.documentElement.lang = 'en';
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    setLocaleLoaderForTests('fr', null);
    setActiveLocaleForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('bounds startup wait when a locale chunk stalls so React can mount with fallback', async () => {
    vi.useFakeTimers();
    localStorage.setItem(LOCALE_STORAGE_KEY, 'fr');

    let resolveChunk: ((mod: { default: typeof import('./locales/fr').default }) => void) | null = null;
    setLocaleLoaderForTests(
      'fr',
      () =>
        new Promise((resolve) => {
          resolveChunk = resolve;
        }),
    );

    const readyPromise = ensureInitialLocaleReady(50);
    await vi.advanceTimersByTimeAsync(60);
    const initialLocale = await readyPromise;

    expect(initialLocale).toBe('en');
    expect(document.documentElement.lang).toBe('en');

    // Clean up pending promise so the loader settles cleanly.
    const realFr = await import('./locales/fr');
    resolveChunk?.(realFr);
    await Promise.resolve();
  });

  it('keeps the active working locale when switching fails and recovers on retry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await loadLocaleCatalog('de');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de');

    let attempts = 0;
    setLocaleLoaderForTests('fr', async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('simulated chunk failure');
      }
      return import('./locales/fr');
    });

    let ctx: I18nContextValue | null = null;
    function Probe() {
      ctx = useI18n();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider>
          <Probe />
        </I18nProvider>,
      );
    });

    expect(ctx!.locale).toBe('de');
    expect(ctx!.localePref).toBe('de');
    expect(ctx!.localeLoadError).toBeNull();

    // First attempt to switch to French fails: German MUST stay active and Settings must not lie.
    await act(async () => {
      ctx!.setLocalePref('fr');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(attempts).toBe(1);
    expect(ctx!.locale).toBe('de');
    expect(ctx!.localePref).toBe('de');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('de');
    expect(ctx!.localeLoadError).toEqual({ locale: 'fr', pref: 'fr' });
    expect(document.documentElement.lang).toBe('de');

    // Retrying succeeds and switches to French cleanly.
    await act(async () => {
      ctx!.retryLocaleLoad();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(attempts).toBe(2);
    expect(ctx!.locale).toBe('fr');
    expect(ctx!.localePref).toBe('fr');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('fr');
    expect(ctx!.localeLoadError).toBeNull();
    expect(document.documentElement.lang).toBe('fr');
  });

  it('invalidates an in-flight switch when another tab updates localStorage to a loaded locale', async () => {
    await loadLocaleCatalog('de');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en');

    let resolveFr: ((mod: { default: typeof import('./locales/fr').default }) => void) | null = null;
    setLocaleLoaderForTests(
      'fr',
      () =>
        new Promise((resolve) => {
          resolveFr = resolve;
        }),
    );

    let ctx: I18nContextValue | null = null;
    function Probe() {
      ctx = useI18n();
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <I18nProvider>
          <Probe />
        </I18nProvider>,
      );
    });

    // Start slow switch to French in this tab.
    await act(async () => {
      ctx!.setLocalePref('fr');
    });
    expect(ctx!.pendingLocalePref).toBe('fr');

    // Another tab switches to already-loaded German and emits storage event.
    await act(async () => {
      localStorage.setItem(LOCALE_STORAGE_KEY, 'de');
      window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'de' }));
    });
    expect(ctx!.locale).toBe('de');
    expect(ctx!.localePref).toBe('de');

    // When the stale French chunk finally finishes, it must NOT overwrite German or localStorage.
    const realFr = await import('./locales/fr');
    await act(async () => {
      resolveFr?.(realFr);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ctx!.locale).toBe('de');
    expect(ctx!.localePref).toBe('de');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('de');
  });
});
