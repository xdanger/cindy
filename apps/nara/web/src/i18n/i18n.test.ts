import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { en, type MessageCatalog, type MessageKey } from './en';
import {
  AUTO_MATCH_LOCALES,
  SUPPORTED_LOCALES,
  capitalizeFirstLocalized,
  findBestLocaleMatch,
  formatAutomationDisplayName,
  formatLocalizedBytes,
  formatLocalizedIsoDate,
  formatLocalizedList,
  formatThreadDisplayTitle,
  getLocaleFallbackChain,
  isClassicalLocale,
  loadAllLocaleCatalogs,
  loadLocaleCatalog,
  matchBrowserLocale,
  modernLocaleOf,
  resolveLoadedLocale,
  translate,
  translatePlural,
  type SupportedLocale,
} from './index';

const require = createRequire(import.meta.url);
const cindyRepoRoot = path.resolve(
  fs.realpathSync(path.dirname(require.resolve('@cindy/model-providers/catalog'))),
  '..',
  '..',
  '..',
);

interface GlossaryTerm {
  id: string;
  en: string;
  status: string;
  checkCase?: boolean;
  translations?: Record<string, string>;
  alsoAllowed?: Record<string, Array<{ text: string }>>;
  forbidden?: Record<string, Array<{ text: string; whenEn?: string }>>;
  exempt?: string[];
}

interface GlossaryFile {
  terms: GlossaryTerm[];
  englishCopyExempt?: Record<string, string[]>;
}

const DESKTOP_LOCALES: readonly SupportedLocale[] = [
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
];

const EUROPEAN_QUOTE_LOCALES = new Set<SupportedLocale>(['es', 'fr', 'de', 'pt-PT', 'pt-BR']);

describe('Nara i18n', () => {
  let catalogs: Readonly<Record<SupportedLocale, MessageCatalog>>;

  beforeAll(async () => {
    catalogs = await loadAllLocaleCatalogs();
  });

  // Test value:
  // - Production entry & observable result: `SUPPORTED_LOCALES`, `matchBrowserLocale`, `findBestLocaleMatch`, `isClassicalLocale`, `modernLocaleOf`, `getLocaleFallbackChain`.
  // - Rule basis: Align Nara's supported locale set and matching semantics with Cindy Desktop (`apps/desktop/src/shared/locale.ts`) and `docs/dev-rules/engineering-conventions.md` §5.
  // - Coverage gap: Prior tests only covered `en` and `zh-CN`; never verified `pt-PT` vs `pt-BR`, `zh-TW` script/region precedence, POSIX suffixes, or that classical Chinese is never auto-matched.
  // - Minimal failing input: `matchBrowserLocale(['zh-Hant-x-lzh'])` or `matchBrowserLocale(['pt'])` or `matchBrowserLocale(['zh-TW'])`.
  // - Tier: unit
  it('aligns supported locales and browser matching rules with Cindy Desktop', () => {
    expect(SUPPORTED_LOCALES).toEqual(DESKTOP_LOCALES);
    expect(AUTO_MATCH_LOCALES).not.toContain('zh-Hant-x-lzh');
    expect(AUTO_MATCH_LOCALES).not.toContain('zh-Hans-x-lzh');

    expect(matchBrowserLocale(['zh-CN', 'en-US'])).toBe('zh-CN');
    expect(matchBrowserLocale(['zh-Hans-CN'])).toBe('zh-CN');
    expect(matchBrowserLocale(['zh-Hans-HK'])).toBe('zh-CN');
    expect(matchBrowserLocale(['zh-TW'])).toBe('zh-TW');
    expect(matchBrowserLocale(['zh-HK'])).toBe('zh-TW');
    expect(matchBrowserLocale(['zh-Hant-CN'])).toBe('zh-TW');
    expect(matchBrowserLocale(['zh'])).toBe('zh-CN');
    expect(matchBrowserLocale(['ja-JP', 'zh-CN'])).toBe('ja');
    expect(matchBrowserLocale(['ko-KR'])).toBe('ko');
    expect(matchBrowserLocale(['es-MX'])).toBe('es');
    expect(matchBrowserLocale(['fr-CA'])).toBe('fr');
    expect(matchBrowserLocale(['de-AT'])).toBe('de');
    expect(matchBrowserLocale(['pt-BR'])).toBe('pt-BR');
    expect(matchBrowserLocale(['pt-PT'])).toBe('pt-PT');
    expect(matchBrowserLocale(['pt'])).toBe('pt-PT');
    expect(matchBrowserLocale(['pt-AO'])).toBe('pt-PT');
    expect(matchBrowserLocale(['en_US.UTF-8'])).toBe('en');
    expect(matchBrowserLocale(['en-GB', 'zh-CN'])).toBe('en');
    expect(matchBrowserLocale(['ru-RU'])).toBe('en');
    expect(matchBrowserLocale([])).toBe('en');
    expect(matchBrowserLocale(null)).toBe('en');

    // Classical Chinese must NEVER be auto-matched from browser preferences; falls back to modern base.
    expect(matchBrowserLocale(['zh-Hant-x-lzh'])).toBe('zh-TW');
    expect(matchBrowserLocale(['zh-Hans-x-lzh'])).toBe('zh-CN');

    // Invalid tags with line breaks are rejected cleanly.
    expect(matchBrowserLocale(['zh-CN\nfr'])).toBe('en');

    // Explicit script subtags take precedence over conflicting regions and ignore singleton extensions.
    const multi = ['en', 'zh-CN', 'zh-TW', 'ja', 'pt-PT', 'pt-BR'] as const;
    expect(findBestLocaleMatch('zh-HK', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-Hant-CN', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-Hans-SG', multi)).toBe('zh-CN');
    expect(findBestLocaleMatch('zh-Hans-HK', multi)).toBe('zh-CN');
    expect(findBestLocaleMatch('zh-Hant-x-lzh', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-Hans-x-lzh', multi)).toBe('zh-CN');
    expect(findBestLocaleMatch('zh-x-tw', multi)).toBe('zh-CN');

    // Classical base & fallback chains match Desktop.
    expect(isClassicalLocale('zh-Hant-x-lzh')).toBe(true);
    expect(isClassicalLocale('zh-Hans-x-lzh')).toBe(true);
    expect(isClassicalLocale('zh-TW')).toBe(false);
    expect(modernLocaleOf('zh-Hant-x-lzh')).toBe('zh-TW');
    expect(modernLocaleOf('zh-Hans-x-lzh')).toBe('zh-CN');
    expect(modernLocaleOf('ja')).toBe('ja');
    expect(getLocaleFallbackChain('zh-Hant-x-lzh')).toEqual(['zh-Hant-x-lzh', 'zh-TW', 'en']);
    expect(getLocaleFallbackChain('zh-Hans-x-lzh')).toEqual(['zh-Hans-x-lzh', 'zh-CN', 'en']);
    expect(getLocaleFallbackChain('fr')).toEqual(['fr', 'en']);
  });

  // Test value:
  // - Production entry & observable result: `loadLocaleCatalog`, `translate`, `translatePlural`, and `format.ts` helpers.
  // - Rule basis: Lazy-loaded locale packs, pluralization without `(s)` hacks, and `modernLocaleOf` Intl formatting for Classical Chinese.
  // - Coverage gap: Prior tests had no pluralization, no Intl formatting checks, and no Classical Chinese formatting check.
  // - Minimal failing input: `translatePlural('en', 1, ...)` vs `2`, or `formatLocalizedIsoDate('2026-11-30', 'zh-Hant-x-lzh')`.
  // - Tier: unit
  it('interpolates parameters, selects plural forms, and formats dates/bytes/lists across locales', async () => {
    await loadLocaleCatalog('zh-Hant-x-lzh');

    expect(translate('en', 'account.statusBadgeOnline', { count: 2 })).toBe('2 online');
    expect(translate('zh-CN', 'account.statusBadgeOnline', { count: 2 })).toBe('2 台在线');
    expect(translate('zh-TW', 'account.statusBadgeOnline', { count: 2 })).toBeTruthy();
    expect(translate('ja', 'codeBlock.copy')).not.toBe('复制');
    expect(translate('en', 'codeBlock.copy')).toBe('Copy');

    expect(translatePlural('en', 1, 'thread.queueAttachmentCountOne', 'thread.queueAttachmentCount')).toBe(
      '1 attachment',
    );
    expect(translatePlural('en', 3, 'thread.queueAttachmentCountOne', 'thread.queueAttachmentCount')).toBe(
      '3 attachments',
    );
    expect(
      translatePlural('en', 1, 'automations.thread.indicatorCountOne', 'automations.thread.indicatorCount'),
    ).toBe('1 automation');
    expect(
      translatePlural('en', 2, 'automations.thread.indicatorCountOne', 'automations.thread.indicatorCount'),
    ).toBe('2 automations');

    expect(
      (['de', 'es', 'fr', 'pt-BR', 'pt-PT', 'zh-CN'] as const).map((locale) =>
        translatePlural(locale, 1, 'turnChanges.moreFilesOne', 'turnChanges.moreFiles'),
      ),
    ).toEqual([
      '+1 weitere Datei',
      '+1 archivo más',
      '+1 autre fichier',
      '+1 arquivo',
      '+1 ficheiro',
      '另有 1 个文件',
    ]);

    expect(formatLocalizedBytes(0, 'en')).toBe('0 B');
    expect(formatLocalizedBytes(1536, 'en')).toBe('1.5 KB');
    expect(formatLocalizedBytes(1536, 'de')).toBe('1,5 KB');
    expect(formatLocalizedIsoDate('2026-11-30', 'zh-Hant-x-lzh')).toBe(
      formatLocalizedIsoDate('2026-11-30', 'zh-TW'),
    );
    expect(formatLocalizedList(['Follow up', 'Important'], 'en')).toBe('Follow up, Important');
    expect(formatLocalizedList(['重要', '待跟进'], 'zh-CN')).toBe('重要、待跟进');
    expect(formatLocalizedList(['重要', 'フォロー'], 'ja')).toBe('重要、フォロー');
    expect(capitalizeFirstLocalized('ran 1 command', 'en')).toBe('Ran 1 command');
    expect(capitalizeFirstLocalized('exécuté 1 commande', 'fr')).toBe('Exécuté 1 commande');
    expect(capitalizeFirstLocalized('运行了 1 条命令', 'zh-CN')).toBe('运行了 1 条命令');
    expect(translate('de', 'automations.cadence.weekdaysAt', { time: '09:00' })).toBe('Mo–Fr 09:00');
    expect(translate('fr', 'automations.cadence.weekdaysAt', { time: '09:00' })).toBe('Lun–Ven 09:00');
    expect(translate('es', 'automations.cadence.weekdaysAt', { time: '09:00' })).toBe('Lun–Vie 09:00');
    expect(translate('pt-PT', 'automations.cadence.weekdaysAt', { time: '09:00' })).toBe('Seg–Sex 09:00');
    expect(translate('pt-BR', 'automations.cadence.weekdaysAt', { time: '09:00' })).toBe('Seg–Sex 09:00');
    expect(translate('zh-CN', 'automations.cadence.weekdaysAt', { time: '09:00' })).toBe('周一至周五 09:00');
    expect(translate('fr', 'threadMenu.archiveModal.discardAndArchive')).toBe(
      'Supprimer les modifications et archiver',
    );
    expect(resolveLoadedLocale('zh-Hant-x-lzh')).toBe('zh-Hant-x-lzh');
    expect(
      formatThreadDisplayTitle('', (key, params) => translate('fr', key, params)),
    ).toBe(translate('fr', 'thread.untitled'));
    expect(
      formatThreadDisplayTitle('Untitled thread', (key, params) => translate('fr', key, params)),
    ).toBe('Untitled thread');
    expect(
      formatAutomationDisplayName('', (key, params) => translate('ja', key, params)),
    ).toBe(translate('ja', 'automations.untitled'));
    expect(
      formatAutomationDisplayName('Untitled automation', (key, params) => translate('ja', key, params)),
    ).toBe('Untitled automation');
  });

  // Test value:
  // - Production entry & observable result: All 12 loaded locale catalogs in `apps/nara/web/src/i18n/locales/`.
  // - Rule basis: `docs/dev-rules/engineering-conventions.md` §5 key & placeholder parity across all supported locales.
  // - Coverage gap: Previously checked only `en` vs `zh-CN`.
  // - Minimal failing input: Missing key, extra key, empty string, or mismatched `{param}` in any of the 12 catalogs.
  // - Tier: unit
  it('keeps complete key parity, placeholder parity, and non-empty values across all 12 locales', () => {
    const enKeys = Object.keys(en).sort() as MessageKey[];
    expect(enKeys.length).toBeGreaterThan(650);

    for (const locale of SUPPORTED_LOCALES) {
      const dict = catalogs[locale];
      const keys = Object.keys(dict).sort();
      expect(keys, `Key mismatch for locale ${locale}`).toEqual(enKeys);

      for (const key of enKeys) {
        const enVal = en[key];
        const val = dict[key];
        expect(typeof val, `Non-string value for ${locale}:${key}`).toBe('string');
        expect(val.trim().length, `Empty copy for ${locale}:${key}`).toBeGreaterThan(0);

        const enPlaceholders = [...enVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        const locPlaceholders = [...val.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        expect(locPlaceholders, `Placeholder mismatch for ${locale}:${key}`).toEqual(enPlaceholders);
      }
    }
  });

  // Test value:
  // - Production entry & observable result: All 12 Nara catalogs validated against Cindy's authoritative `i18n/glossary.json` and `scripts/shared/glossary-rules.mjs`.
  // - Rule basis: `docs/dev-rules/engineering-conventions.md` §5.1 (forbidden terms, case standards, CJK full-width punctuation, ellipsis, English copy rules, European prose quotes).
  // - Coverage gap: Root `pnpm check:i18n-glossary` only scans Desktop/Mobile locale JSONs; Nara's `.ts` catalogs had zero glossary guard coverage and accumulated violations (`思考深度`, `忽略`, `执行中`, straight quotes, `please`).
  // - Minimal failing input: Any catalog entry containing a decided forbidden term, half-width CJK punctuation, `...`, or straight prose quotes.
  // - Tier: unit
  it('passes Cindy glossary, punctuation, English copy, and European quote rules across all 12 locales', async () => {
    const glossaryPath = path.join(cindyRepoRoot, 'i18n', 'glossary.json');
    const rulesUrl = pathToFileURL(path.join(cindyRepoRoot, 'scripts', 'shared', 'glossary-rules.mjs'));
    const glossary = JSON.parse(fs.readFileSync(glossaryPath, 'utf8')) as GlossaryFile;
    const rules = (await import(rulesUrl.href)) as {
      ELLIPSIS_LOCALES: Set<string>;
      HALFWIDTH_PUNCT_LOCALES: Set<string>;
      caseStandardFor: (term: GlossaryTerm, locale: string) => string | null;
      countStraightProseQuotes: (text: string) => number;
      findCaseMismatch: (text: string, standard: string) => string | null;
      findEnglishCopyIssues: (text: string) => Array<{ rule: string; detail: string }>;
      findHalfWidthPunct: (text: string) => string | null;
      hasAsciiEllipsis: (text: string) => boolean;
      normalizeForPunctuation: (text: string) => string;
      occursIn: (text: string, term: string) => boolean;
      sourceMentions: (source: string, word: string) => boolean;
      stripNonProse: (text: string) => string;
    };

    const decidedTerms = glossary.terms.filter((term) => term.status === 'decided');
    const naraGlossaryExempt = new Set([
      'session:login.errSessionExpired',
      'session:login.errVerifyExpired',
      'session:runtime.errSessionExpired',
      'session:status.devices.renameErrSessionChanged',
      'session:messageActionBar.forkErrors.codexStateUnavailable',
      'session:messageActionBar.forkErrors.unsupportedHistory',
      'agent-session:messageActionBar.forkErrors.unsupportedHistory',
    ]);
    const violations: string[] = [];

    // Normalize Nara `{param}` placeholders to `{{param}}` so Desktop's `stripNonProse` and
    // `normalizeForPunctuation` treat them identically to i18next interpolations.
    const toI18nextPlaceholders = (text: string) => text.replace(/\{(\w+)\}/g, '{{$1}}');

    for (const locale of SUPPORTED_LOCALES) {
      const dict = catalogs[locale];
      for (const key of Object.keys(en) as MessageKey[]) {
        const rawText = dict[key];
        const adaptedText = toI18nextPlaceholders(rawText);
        const enSource = rules.stripNonProse(toI18nextPlaceholders(en[key]));
        const prose = rules.stripNonProse(adaptedText);

        // 1. Ellipsis rule (all 12 locales)
        if (rules.ELLIPSIS_LOCALES.has(locale) && rules.hasAsciiEllipsis(prose)) {
          violations.push(`${locale}:${key} [ascii-ellipsis] ${rawText}`);
        }

        // 2. CJK half-width punctuation rule
        if (rules.HALFWIDTH_PUNCT_LOCALES.has(locale)) {
          const punctText = rules.normalizeForPunctuation(adaptedText);
          const badPunct = rules.findHalfWidthPunct(punctText);
          if (badPunct) {
            violations.push(`${locale}:${key} [halfwidth-punct:${badPunct}] ${rawText}`);
          }
        }

        // 3. English copy rules (en only)
        if (locale === 'en') {
          for (const issue of rules.findEnglishCopyIssues(adaptedText)) {
            violations.push(`${locale}:${key} [${issue.rule}:${issue.detail}] ${rawText}`);
          }
        }

        // 4. European prose straight quotes (es, fr, de, pt-PT, pt-BR)
        if (EUROPEAN_QUOTE_LOCALES.has(locale) && rules.countStraightProseQuotes(adaptedText) > 0) {
          violations.push(`${locale}:${key} [straight-quote] ${rawText}`);
        }

        // 5. Decided glossary terms: forbidden translations & case standards
        for (const term of decidedTerms) {
          const forbiddenList = naraGlossaryExempt.has(`${term.id}:${key}`) ? [] : (term.forbidden?.[locale] ?? []);
          for (const entry of forbiddenList) {
            if (entry.whenEn && !rules.sourceMentions(enSource, entry.whenEn)) continue;
            if (rules.occursIn(prose, entry.text)) {
              violations.push(
                `${locale}:${key} [glossary:${term.id}:forbidden "${entry.text}"] ${rawText} (en: ${en[key]})`,
              );
            }
          }

          const caseStd = rules.caseStandardFor(term, locale);
          if (caseStd) {
            const mismatch = rules.findCaseMismatch(prose, caseStd);
            if (mismatch) {
              violations.push(
                `${locale}:${key} [glossary:${term.id}:case "${mismatch}" != "${caseStd}"] ${rawText}`,
              );
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
