import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  detectBrowserLocale,
  isLocaleLoaded,
  loadLocaleCatalog,
  loadLocalePreference,
  resolveEffectiveLocale,
  resolveLoadedLocale,
  setCurrentActiveLocale,
  syncRuntimeI18nBridge,
  translate,
  translatePlural,
  type LocalePreference,
  type MessageKey,
  type SupportedLocale,
} from './core';

export * from './core';

/**
 * Renders a localized placeholder only when a thread has no saved title (`''` / null / undefined),
 * preserving any explicit user-saved title verbatim even if it reads `"Untitled thread"`.
 */
export function formatThreadDisplayTitle(
  title: string | null | undefined,
  t: I18nContextValue['t'],
): string {
  const trimmed = title?.trim();
  return trimmed || t('thread.untitled');
}

/**
 * Renders a localized placeholder only when an automation has no saved name (`''` / null / undefined),
 * preserving any explicit user-saved name verbatim even if it reads `"Untitled automation"`.
 */
export function formatAutomationDisplayName(
  name: string | null | undefined,
  t: I18nContextValue['t'],
): string {
  const trimmed = name?.trim();
  return trimmed || t('automations.untitled');
}

export interface LocaleLoadError {
  locale: SupportedLocale;
  pref: LocalePreference;
}

export interface I18nContextValue {
  locale: SupportedLocale;
  localePref: LocalePreference;
  pendingLocalePref: LocalePreference | null;
  localeLoadError: LocaleLoadError | null;
  browserLocale: SupportedLocale;
  setLocalePref: (pref: LocalePreference) => void;
  retryLocaleLoad: () => void;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  tp: (
    count: number,
    oneKey: MessageKey,
    otherKey: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
}

const I18nContext = /*#__PURE__*/ createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  localePref: 'auto',
  pendingLocalePref: null,
  localeLoadError: null,
  browserLocale: DEFAULT_LOCALE,
  setLocalePref: () => undefined,
  retryLocaleLoad: () => undefined,
  t: (key, params) => translate(DEFAULT_LOCALE, key, params),
  tp: (count, oneKey, otherKey, params) => translatePlural(DEFAULT_LOCALE, count, oneKey, otherKey, params),
});

function persistLocalePreference(next: LocalePreference): void {
  try {
    if (next === 'auto') {
      localStorage.removeItem(LOCALE_STORAGE_KEY);
    } else {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [localePref, setLocalePrefState] = useState<LocalePreference>(loadLocalePreference);
  const [pendingLocalePref, setPendingLocalePref] = useState<LocalePreference | null>(null);
  const [localeLoadError, setLocaleLoadError] = useState<LocaleLoadError | null>(null);
  const [browserLocale, setBrowserLocale] = useState<SupportedLocale>(detectBrowserLocale);
  const requestedLocale: SupportedLocale = resolveEffectiveLocale(localePref, browserLocale);

  // Keep the last fully-loaded locale active while a new chunk is fetching so switching
  // languages never briefly flashes English or drops a working locale on failure.
  const [displayLocale, setDisplayLocale] = useState<SupportedLocale>(() =>
    resolveLoadedLocale(requestedLocale),
  );
  const [catalogRevision, setCatalogRevision] = useState(0);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const browserLocaleRef = useRef(browserLocale);
  browserLocaleRef.current = browserLocale;

  useEffect(() => {
    mountedRef.current = true;
    syncRuntimeI18nBridge();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onLanguageChange = () => setBrowserLocale(detectBrowserLocale());
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === LOCALE_STORAGE_KEY) {
        loadSeqRef.current += 1;
        setPendingLocalePref(null);
        setLocaleLoadError(null);
        setLocalePrefState(loadLocalePreference());
      }
    };
    window.addEventListener('languagechange', onLanguageChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('languagechange', onLanguageChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Reconcile initial startup (e.g. if ensureInitialLocaleReady timed out) or external
  // browserLocale / cross-tab storage updates without overriding an explicit user switch.
  useEffect(() => {
    if (pendingLocalePref !== null) return;
    if (isLocaleLoaded(requestedLocale)) {
      loadSeqRef.current += 1;
      setDisplayLocale(resolveLoadedLocale(requestedLocale));
      setLocaleLoadError((prev) => (prev && prev.locale === requestedLocale ? null : prev));
      return;
    }
    const seq = ++loadSeqRef.current;
    let cancelled = false;
    void loadLocaleCatalog(requestedLocale).then((loaded) => {
      if (cancelled || !mountedRef.current || loadSeqRef.current !== seq) return;
      if (loaded) {
        setDisplayLocale(resolveLoadedLocale(requestedLocale));
        setCatalogRevision((rev) => rev + 1);
        setLocaleLoadError(null);
      } else {
        setLocaleLoadError({ locale: requestedLocale, pref: localePref });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [requestedLocale, localePref, pendingLocalePref]);

  useEffect(() => {
    setCurrentActiveLocale(displayLocale);
    syncRuntimeI18nBridge();
    if (typeof document !== 'undefined') {
      document.documentElement.lang = displayLocale;
      document.title = translate(displayLocale, 'app.title');
    }
  }, [displayLocale, catalogRevision]);

  const setLocalePref = useCallback((next: LocalePreference) => {
    const target = resolveEffectiveLocale(next, browserLocaleRef.current);
    const seq = ++loadSeqRef.current;
    setLocaleLoadError(null);

    if (isLocaleLoaded(target)) {
      setPendingLocalePref(null);
      setLocalePrefState(next);
      persistLocalePreference(next);
      setDisplayLocale(resolveLoadedLocale(target));
      return;
    }

    setPendingLocalePref(next);
    void loadLocaleCatalog(target).then((loaded) => {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setPendingLocalePref(null);
      if (loaded) {
        setLocalePrefState(next);
        persistLocalePreference(next);
        setDisplayLocale(resolveLoadedLocale(target));
        setCatalogRevision((rev) => rev + 1);
        setLocaleLoadError(null);
      } else {
        // Keep the last usable locale and persisted preference intact so Settings stays accurate
        // and the user can retry or pick the same option again.
        setLocaleLoadError({ locale: target, pref: next });
      }
    });
  }, []);

  const retryLocaleLoad = useCallback(() => {
    if (!localeLoadError) return;
    setLocalePref(localeLoadError.pref);
  }, [localeLoadError, setLocalePref]);

  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) => translate(displayLocale, key, params),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayLocale, catalogRevision],
  );

  const tp = useCallback(
    (
      count: number,
      oneKey: MessageKey,
      otherKey: MessageKey,
      params?: Record<string, string | number>,
    ) => translatePlural(displayLocale, count, oneKey, otherKey, params),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayLocale, catalogRevision],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale: displayLocale,
      localePref,
      pendingLocalePref,
      localeLoadError,
      browserLocale,
      setLocalePref,
      retryLocaleLoad,
      t,
      tp,
    }),
    [
      displayLocale,
      localePref,
      pendingLocalePref,
      localeLoadError,
      browserLocale,
      setLocalePref,
      retryLocaleLoad,
      t,
      tp,
    ],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
