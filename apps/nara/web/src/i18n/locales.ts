export const DEFAULT_LOCALE = 'en' as const;

/**
 * UI-supported concrete locales — aligned with Cindy Desktop (`apps/desktop/src/shared/locale.ts`).
 * Keep `'en'` first as the canonical statically bundled fallback catalog.
 */
export const SUPPORTED_LOCALES = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt-PT',
  'pt-BR',
  'zh-Hant-x-lzh',
  'zh-Hans-x-lzh',
] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export type LazyLocale = Exclude<SupportedLocale, typeof DEFAULT_LOCALE>;
export type LocalePreference = 'auto' | SupportedLocale;

/**
 * Classical editions of a modern locale (文言 for Chinese).
 * They are only ever chosen by hand — browser language auto-detection never selects them.
 * Intl formatting, server-facing locales, and authored content follow the modern base locale.
 */
export const CLASSICAL_LOCALE_BASE = {
  'zh-Hant-x-lzh': 'zh-TW',
  'zh-Hans-x-lzh': 'zh-CN',
} as const satisfies Partial<Record<SupportedLocale, SupportedLocale>>;
export type ClassicalLocale = keyof typeof CLASSICAL_LOCALE_BASE;

export function isClassicalLocale(locale: string | null | undefined): locale is ClassicalLocale {
  return typeof locale === 'string' && Object.prototype.hasOwnProperty.call(CLASSICAL_LOCALE_BASE, locale);
}

/** The modern locale behind a classical edition; other locales return themselves. */
export function modernLocaleOf(locale: SupportedLocale): SupportedLocale {
  return isClassicalLocale(locale) ? CLASSICAL_LOCALE_BASE[locale] : locale;
}

/** Modern locales eligible for automatic browser language matching (excludes classical editions). */
export const AUTO_MATCH_LOCALES: readonly SupportedLocale[] = SUPPORTED_LOCALES.filter(
  (locale) => !isClassicalLocale(locale),
);

/**
 * Native display names for each concrete locale.
 * Chinese variants always use script-based names (never region names), aligned with Desktop.
 */
export const LOCALE_DISPLAY_NAMES: Readonly<Record<SupportedLocale, string>> = {
  en: 'English',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  'pt-PT': 'Português (Portugal)',
  'pt-BR': 'Português (Brasil)',
  'zh-Hant-x-lzh': '文言（繁體）',
  'zh-Hans-x-lzh': '文言（简体）',
};

/** Single menu entry label for the Classical Chinese editions in Settings (matches Desktop). */
export const CLASSICAL_LOCALE_MENU_LABEL = '文言';

/** Fallback lookup chain for catalog resolution (classical falls back to its modern Chinese base before English). */
export function getLocaleFallbackChain(locale: SupportedLocale): readonly SupportedLocale[] {
  if (locale === 'zh-Hant-x-lzh') return ['zh-Hant-x-lzh', 'zh-TW', DEFAULT_LOCALE];
  if (locale === 'zh-Hans-x-lzh') return ['zh-Hans-x-lzh', 'zh-CN', DEFAULT_LOCALE];
  if (locale === DEFAULT_LOCALE) return [DEFAULT_LOCALE];
  return [locale, DEFAULT_LOCALE];
}

const SUPPORTED_LOCALE_SET: ReadonlySet<string> = new Set(SUPPORTED_LOCALES);
const TRADITIONAL_CHINESE_REGIONS = new Set(['tw', 'hk', 'mo']);
const SIMPLIFIED_CHINESE_REGIONS = new Set(['cn', 'sg']);

export function isSupportedLocale(value: string | null | undefined): value is SupportedLocale {
  return typeof value === 'string' && SUPPORTED_LOCALE_SET.has(value);
}

function normalizeLocaleTag(tag: string): string {
  const trimmed = tag.trim();
  // Reject internal line breaks before dropping POSIX suffixes so invalid tags stay invalid.
  if (!trimmed || /[\r\n\u2028\u2029]/u.test(trimmed)) return '';
  // POSIX locales carry a codeset/modifier after the first dot (e.g. `en_US.UTF-8`).
  const withoutCodeset = trimmed.replace(/_/g, '-').split('.', 1)[0] ?? '';
  return withoutCodeset.trim().toLowerCase();
}

/**
 * Matches a single BCP-47 language tag against a list of available locales.
 * Returns the matched entry from `available` (preserving its canonical casing),
 * or `null` when no language family in `available` matches.
 */
export function findBestLocaleMatch<T extends string>(
  requested: string | null | undefined,
  available: readonly T[],
): T | null {
  if (!requested || typeof requested !== 'string' || available.length === 0) return null;
  const normalized = normalizeLocaleTag(requested);
  if (!normalized) return null;

  const byNormalized = new Map<string, T>();
  for (const candidate of available) {
    const key = normalizeLocaleTag(candidate);
    if (key && !byNormalized.has(key)) {
      byNormalized.set(key, candidate);
    }
  }

  // 1. Exact match
  const exact = byNormalized.get(normalized);
  if (exact) return exact;

  const parts = normalized.split('-').filter(Boolean);
  const primary = parts[0];
  if (!primary) return null;

  const rest = parts.slice(1);
  const singletonIdx = rest.findIndex((sub) => sub.length === 1);
  const coreSubtags = singletonIdx >= 0 ? rest.slice(0, singletonIdx) : rest;

  // 2. Script/region-aware preference for Chinese variants when multiple exist.
  //    Honor an explicit script subtag (Hans / Hant) ahead of region inference,
  //    ignoring extension/private-use subtags after any BCP-47 singleton (e.g. `-x-`, `-u-`).
  if (primary === 'zh') {
    const explicitScript = coreSubtags.find((sub) => sub === 'hant' || sub === 'hans');
    const wantTrad =
      explicitScript === 'hant' ||
      (!explicitScript && coreSubtags.some((sub) => TRADITIONAL_CHINESE_REGIONS.has(sub)));
    const wantSimp =
      explicitScript === 'hans' ||
      (!explicitScript && coreSubtags.some((sub) => SIMPLIFIED_CHINESE_REGIONS.has(sub)));
    if (wantTrad) {
      const trad = byNormalized.get('zh-tw') ?? byNormalized.get('zh-hant');
      if (trad) return trad;
    }
    if (wantSimp) {
      const simp = byNormalized.get('zh-cn') ?? byNormalized.get('zh-hans');
      if (simp) return simp;
    }
    // Bare `zh` follows the mainland default when zh-CN exists (matches Desktop).
    const defaultZh = byNormalized.get('zh-cn') ?? byNormalized.get('zh-hans');
    if (defaultZh) return defaultZh;
  }

  // 2b. Portuguese has two independent catalogs (`pt-PT` and `pt-BR`).
  //     Explicit Brazil selects `pt-BR`; bare `pt` and other Lusophone regions use `pt-PT`
  //     (falling back to `pt-BR` only when `pt-PT` is absent). Matches Desktop.
  if (primary === 'pt') {
    const isBrazil = coreSubtags.includes('br');
    if (isBrazil) {
      const br = byNormalized.get('pt-br');
      if (br) return br;
    } else {
      const pt = byNormalized.get('pt-pt');
      if (pt) return pt;
    }
  }

  // 3. Progressive subtag stripping (e.g. `en-US` -> `en`, `zh-Hans-CN` -> `zh-Hans` -> `zh`)
  for (let len = parts.length - 1; len >= 1; len -= 1) {
    const prefix = parts.slice(0, len).join('-');
    const match = byNormalized.get(prefix);
    if (match) return match;
  }

  // 4. Primary language family fallback (e.g. `zh-TW` -> `zh-CN` when only `zh-CN` exists)
  for (const candidate of available) {
    const candidatePrimary = normalizeLocaleTag(candidate).split('-')[0];
    if (candidatePrimary === primary) {
      return candidate;
    }
  }

  return null;
}

/**
 * Resolves a requested locale against `available`, falling back to `fallback`
 * (when present in `available`) or the first available entry.
 */
export function resolveLocaleMatch<T extends string>(
  requested: string | null | undefined,
  available: readonly T[],
  fallback: string = DEFAULT_LOCALE,
): T | null {
  if (available.length === 0) return null;
  const matched = findBestLocaleMatch(requested, available);
  if (matched) return matched;
  const fallbackMatch = findBestLocaleMatch(fallback, available);
  return fallbackMatch ?? available[0] ?? null;
}
