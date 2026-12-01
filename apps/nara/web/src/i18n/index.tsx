import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { en, type MessageCatalog, type MessageKey } from './en';
import { selectPluralCategory } from './format';
import {
  AUTO_MATCH_LOCALES,
  CLASSICAL_LOCALE_BASE,
  CLASSICAL_LOCALE_MENU_LABEL,
  DEFAULT_LOCALE,
  LOCALE_DISPLAY_NAMES,
  SUPPORTED_LOCALES,
  findBestLocaleMatch,
  getLocaleFallbackChain,
  isClassicalLocale,
  isSupportedLocale,
  modernLocaleOf,
  resolveLocaleMatch,
  type ClassicalLocale,
  type LazyLocale,
  type LocalePreference,
  type SupportedLocale,
} from './locales';

export {
  AUTO_MATCH_LOCALES,
  CLASSICAL_LOCALE_BASE,
  CLASSICAL_LOCALE_MENU_LABEL,
  DEFAULT_LOCALE,
  LOCALE_DISPLAY_NAMES,
  SUPPORTED_LOCALES,
  findBestLocaleMatch,
  getLocaleFallbackChain,
  isClassicalLocale,
  isSupportedLocale,
  modernLocaleOf,
  resolveLocaleMatch,
  type ClassicalLocale,
  type LazyLocale,
  type LocalePreference,
  type MessageCatalog,
  type MessageKey,
  type SupportedLocale,
};

export * from './format';

type LocaleModule = { default: MessageCatalog };

// Every import path is a static literal so Vite splits each non-English locale into its own chunk
// (aligned with Cindy Desktop `apps/desktop/src/renderer/i18n/index.ts`).
const LOCALE_LOADERS: Readonly<Record<LazyLocale, () => Promise<LocaleModule>>> = {
  'zh-CN': () => import('./locales/zh-CN'),
  'zh-TW': () => import('./locales/zh-TW'),
  ja: () => import('./locales/ja'),
  ko: () => import('./locales/ko'),
  es: () => import('./locales/es'),
  fr: () => import('./locales/fr'),
  de: () => import('./locales/de'),
  'pt-PT': () => import('./locales/pt-PT'),
  'pt-BR': () => import('./locales/pt-BR'),
  'zh-Hant-x-lzh': () => import('./locales/zh-Hant-x-lzh'),
  'zh-Hans-x-lzh': () => import('./locales/zh-Hans-x-lzh'),
};

const LOADED_CATALOGS = new Map<SupportedLocale, MessageCatalog>([['en', en]]);
const IN_FLIGHT_LOADS = new Map<SupportedLocale, Promise<void>>();

export const LOCALE_STORAGE_KEY = 'nara_locale';

let currentActiveLocale: SupportedLocale | null = null;

/**
 * Matches a browser language list (e.g. `navigator.languages`) to a modern supported locale.
 * Classical Chinese editions are never auto-matched from browser preferences; falls back to `'en'`.
 */
export function matchBrowserLocale(languages: readonly string[] | undefined | null): SupportedLocale {
  if (!languages || languages.length === 0) return DEFAULT_LOCALE;
  for (const raw of languages) {
    const matched = findBestLocaleMatch(raw, AUTO_MATCH_LOCALES);
    if (matched) return matched;
  }
  return DEFAULT_LOCALE;
}

export function detectBrowserLocale(): SupportedLocale {
  if (typeof navigator === 'undefined') return DEFAULT_LOCALE;
  const list =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : [];
  return matchBrowserLocale(list);
}

export function loadLocalePreference(): LocalePreference {
  try {
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isSupportedLocale(raw)) return raw;
  } catch {
    // Ignore storage read failures
  }
  return 'auto';
}

export function resolveEffectiveLocale(
  pref: LocalePreference = loadLocalePreference(),
  browser: SupportedLocale = detectBrowserLocale(),
): SupportedLocale {
  return pref === 'auto' ? browser : pref;
}

/**
 * Returns the active UI locale for non-React callers (auth/runtime errors, telemetry, etc.).
 */
export function getActiveLocale(): SupportedLocale {
  return currentActiveLocale ?? resolveEffectiveLocale();
}

export function setActiveLocaleForTests(locale: SupportedLocale | null): void {
  currentActiveLocale = locale;
}

export function isLocaleLoaded(locale: SupportedLocale): boolean {
  return getLocaleFallbackChain(locale).every((step) => LOADED_CATALOGS.has(step));
}

/**
 * Returns the first locale in `requested`'s fallback chain whose catalog is actually loaded.
 * Prevents `<html lang>` and active locale metadata from advertising a locale whose chunk failed to load.
 */
export function resolveLoadedLocale(requested: SupportedLocale): SupportedLocale {
  for (const step of getLocaleFallbackChain(requested)) {
    if (LOADED_CATALOGS.has(step)) return step;
  }
  return DEFAULT_LOCALE;
}

async function loadSingleCatalog(locale: SupportedLocale): Promise<void> {
  if (LOADED_CATALOGS.has(locale)) return;
  const existing = IN_FLIGHT_LOADS.get(locale);
  if (existing) return existing;

  const loader = LOCALE_LOADERS[locale as LazyLocale];
  if (!loader) return;

  const pending = loader()
    .then((mod) => {
      if (mod?.default) {
        LOADED_CATALOGS.set(locale, mod.default);
      }
    })
    .catch((err) => {
      // Never block UI rendering on a chunk failure; fallback chain serves English or modern base.
      console.warn(`[i18n] failed to load locale "${locale}"`, err);
    })
    .finally(() => {
      IN_FLIGHT_LOADS.delete(locale);
    });

  IN_FLIGHT_LOADS.set(locale, pending);
  return pending;
}

/**
 * Loads `locale` and every catalog in its fallback chain (e.g. `zh-Hant-x-lzh` also loads `zh-TW`).
 */
export async function loadLocaleCatalog(locale: SupportedLocale): Promise<void> {
  const chain = getLocaleFallbackChain(locale);
  await Promise.all(chain.map((step) => loadSingleCatalog(step)));
}

/**
 * Loads all 12 locale catalogs strictly (primarily used by tests and audit checks).
 * Throws if any locale catalog fails to load so audits never silently substitute English.
 */
export async function loadAllLocaleCatalogs(): Promise<Readonly<Record<SupportedLocale, MessageCatalog>>> {
  await Promise.all(SUPPORTED_LOCALES.map((loc) => loadSingleCatalog(loc)));
  const out = {} as Record<SupportedLocale, MessageCatalog>;
  const missing: SupportedLocale[] = [];
  for (const loc of SUPPORTED_LOCALES) {
    const catalog = LOADED_CATALOGS.get(loc);
    if (!catalog) {
      missing.push(loc);
      continue;
    }
    out[loc] = catalog;
  }
  if (missing.length > 0) {
    throw new Error(`Failed to load locale catalog(s): ${missing.join(', ')}`);
  }
  return out;
}

/**
 * Resolves the initial user/browser locale and preloads its catalog before React mounts,
 * ensuring the first paint renders directly in the target language without English flicker.
 */
export async function ensureInitialLocaleReady(): Promise<SupportedLocale> {
  const target = resolveEffectiveLocale();
  await loadLocaleCatalog(target);
  const actual = resolveLoadedLocale(target);
  currentActiveLocale = actual;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = actual;
    document.title = translate(actual, 'app.title');
  }
  return actual;
}

export function translate(
  locale: SupportedLocale,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  let template: string | undefined;
  for (const step of getLocaleFallbackChain(locale)) {
    const dict = LOADED_CATALOGS.get(step);
    const candidate = dict?.[key];
    if (candidate !== undefined) {
      template = candidate;
      break;
    }
  }
  const resolved = template ?? en[key] ?? key;
  if (!params) return resolved;
  return resolved.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? '' : String(value);
  });
}

export function translatePlural(
  locale: SupportedLocale,
  count: number,
  oneKey: MessageKey,
  otherKey: MessageKey,
  params?: Record<string, string | number>,
): string {
  const key = selectPluralCategory(count, locale) === 'one' ? oneKey : otherKey;
  return translate(locale, key, { count, ...params });
}

const UNTITLED_THREAD_SENTINEL = 'Untitled thread';
const UNTITLED_AUTOMATION_SENTINEL = 'Untitled automation';

/**
 * Localizes canonical untitled thread placeholders at render time so cached/offline
 * threads always follow the active UI language when switching locales.
 */
export function formatThreadDisplayTitle(
  title: string | null | undefined,
  t: I18nContextValue['t'],
): string {
  const trimmed = title?.trim();
  if (!trimmed || trimmed === UNTITLED_THREAD_SENTINEL) {
    return t('thread.untitled');
  }
  return trimmed;
}

/**
 * Localizes canonical untitled automation placeholders at render time so cached
 * automations always follow the active UI language when switching locales.
 */
export function formatAutomationDisplayName(
  name: string | null | undefined,
  t: I18nContextValue['t'],
): string {
  const trimmed = name?.trim();
  if (!trimmed || trimmed === UNTITLED_AUTOMATION_SENTINEL) {
    return t('automations.untitled');
  }
  return trimmed;
}

export interface I18nContextValue {
  locale: SupportedLocale;
  localePref: LocalePreference;
  browserLocale: SupportedLocale;
  setLocalePref: (pref: LocalePreference) => void;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  tp: (
    count: number,
    oneKey: MessageKey,
    otherKey: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: DEFAULT_LOCALE,
  localePref: 'auto',
  browserLocale: DEFAULT_LOCALE,
  setLocalePref: () => undefined,
  t: (key, params) => translate(DEFAULT_LOCALE, key, params),
  tp: (count, oneKey, otherKey, params) => translatePlural(DEFAULT_LOCALE, count, oneKey, otherKey, params),
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [localePref, setLocalePrefState] = useState<LocalePreference>(loadLocalePreference);
  const [browserLocale, setBrowserLocale] = useState<SupportedLocale>(detectBrowserLocale);
  const requestedLocale: SupportedLocale = resolveEffectiveLocale(localePref, browserLocale);

  // Keep the last fully-loaded locale active while a new chunk is fetching so switching
  // languages never briefly flashes English.
  const [displayLocale, setDisplayLocale] = useState<SupportedLocale>(() =>
    resolveLoadedLocale(requestedLocale),
  );
  const [catalogRevision, setCatalogRevision] = useState(0);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onLanguageChange = () => setBrowserLocale(detectBrowserLocale());
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === LOCALE_STORAGE_KEY) {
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

  useEffect(() => {
    if (isLocaleLoaded(requestedLocale)) {
      loadSeqRef.current += 1;
      setDisplayLocale(resolveLoadedLocale(requestedLocale));
      return;
    }
    const seq = ++loadSeqRef.current;
    let cancelled = false;
    void loadLocaleCatalog(requestedLocale).then(() => {
      if (cancelled || loadSeqRef.current !== seq) return;
      setDisplayLocale(resolveLoadedLocale(requestedLocale));
      setCatalogRevision((rev) => rev + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [requestedLocale]);

  useEffect(() => {
    currentActiveLocale = displayLocale;
    if (typeof document !== 'undefined') {
      document.documentElement.lang = displayLocale;
      document.title = translate(displayLocale, 'app.title');
    }
  }, [displayLocale, catalogRevision]);

  const setLocalePref = useCallback((next: LocalePreference) => {
    setLocalePrefState(next);
    try {
      if (next === 'auto') {
        localStorage.removeItem(LOCALE_STORAGE_KEY);
      } else {
        localStorage.setItem(LOCALE_STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage quota errors
    }
  }, []);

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
    () => ({ locale: displayLocale, localePref, browserLocale, setLocalePref, t, tp }),
    [displayLocale, localePref, browserLocale, setLocalePref, t, tp],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
