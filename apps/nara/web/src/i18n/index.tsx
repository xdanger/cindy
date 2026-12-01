import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { en, type MessageKey } from './en';
import { zhCN } from './zhCN';
import {
  DEFAULT_LOCALE,
  LOCALE_DISPLAY_NAMES,
  SUPPORTED_LOCALES,
  findBestLocaleMatch,
  isSupportedLocale,
  resolveLocaleMatch,
  type LocalePreference,
  type SupportedLocale,
} from './locales';

export {
  DEFAULT_LOCALE,
  LOCALE_DISPLAY_NAMES,
  SUPPORTED_LOCALES,
  findBestLocaleMatch,
  isSupportedLocale,
  resolveLocaleMatch,
  type LocalePreference,
  type SupportedLocale,
};

const CATALOGS: Readonly<Record<SupportedLocale, Readonly<Record<MessageKey, string>>>> = {
  en,
  'zh-CN': zhCN,
};

const STORAGE_KEY = 'nara_locale';

/**
 * Matches a browser language list (e.g. `navigator.languages`) to a supported locale.
 * Always falls back to `'en'` when no supported language matches.
 */
export function matchBrowserLocale(languages: readonly string[] | undefined | null): SupportedLocale {
  if (!languages || languages.length === 0) return DEFAULT_LOCALE;
  for (const raw of languages) {
    const matched = findBestLocaleMatch(raw, SUPPORTED_LOCALES);
    if (matched) return matched;
  }
  return DEFAULT_LOCALE;
}

export function detectBrowserLocale(): SupportedLocale {
  if (typeof navigator === 'undefined') return DEFAULT_LOCALE;
  const list = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : [];
  return matchBrowserLocale(list);
}

export function loadLocalePreference(): LocalePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (isSupportedLocale(raw)) return raw;
  } catch {
    // Ignore storage read failures
  }
  return 'auto';
}

export function translate(
  locale: SupportedLocale,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const dict = CATALOGS[locale] ?? CATALOGS.en;
  const template = dict[key] ?? CATALOGS.en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? '' : String(value);
  });
}

export interface I18nContextValue {
  locale: SupportedLocale;
  localePref: LocalePreference;
  browserLocale: SupportedLocale;
  setLocalePref: (pref: LocalePreference) => void;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'en',
  localePref: 'auto',
  browserLocale: 'en',
  setLocalePref: () => undefined,
  t: (key, params) => translate('en', key, params),
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [localePref, setLocalePrefState] = useState<LocalePreference>(loadLocalePreference);
  const [browserLocale, setBrowserLocale] = useState<SupportedLocale>(detectBrowserLocale);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onLanguageChange = () => setBrowserLocale(detectBrowserLocale());
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === STORAGE_KEY) {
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

  const locale: SupportedLocale = localePref === 'auto' ? browserLocale : localePref;

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
      document.title = translate(locale, 'app.title');
    }
  }, [locale]);

  const setLocalePref = useCallback((next: LocalePreference) => {
    setLocalePrefState(next);
    try {
      if (next === 'auto') {
        localStorage.removeItem(STORAGE_KEY);
      } else {
        localStorage.setItem(STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, localePref, browserLocale, setLocalePref, t }),
    [locale, localePref, browserLocale, setLocalePref, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export type { MessageKey };
