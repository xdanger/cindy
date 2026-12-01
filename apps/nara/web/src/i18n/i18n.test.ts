import { describe, expect, it } from 'vitest';
import { en } from './en';
import { zhCN } from './zhCN';
import { findBestLocaleMatch, matchBrowserLocale, resolveLocaleMatch, translate } from './index';

describe('Nara i18n', () => {
  it('matches browser language preferences and falls back to English for unsupported locales', () => {
    expect(matchBrowserLocale(['zh-CN', 'en-US'])).toBe('zh-CN');
    expect(matchBrowserLocale(['zh-Hans-CN'])).toBe('zh-CN');
    expect(matchBrowserLocale(['zh-TW'])).toBe('zh-CN');
    expect(matchBrowserLocale(['en-GB', 'zh-CN'])).toBe('en');
    expect(matchBrowserLocale(['fr-FR', 'de-DE'])).toBe('en');
    expect(matchBrowserLocale(['ja-JP', 'zh-CN'])).toBe('zh-CN');
    expect(matchBrowserLocale([])).toBe('en');
    expect(matchBrowserLocale(null)).toBe('en');
  });

  it('resolves multi-locale BCP-47 tags including Chinese script variants and primary language fallback', () => {
    const multi = ['en', 'zh-CN', 'zh-TW', 'ja', 'pt-BR'] as const;
    expect(findBestLocaleMatch('zh-HK', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-Hant-MO', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-Hans-SG', multi)).toBe('zh-CN');
    expect(findBestLocaleMatch('zh-Hans-HK', multi)).toBe('zh-CN');
    expect(findBestLocaleMatch('zh-Hant-CN', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-Hant-x-lzh', multi)).toBe('zh-TW');
    expect(findBestLocaleMatch('zh-x-tw', multi)).toBe('zh-CN');
    expect(findBestLocaleMatch('ja-JP', multi)).toBe('ja');
    expect(findBestLocaleMatch('pt-PT', multi)).toBe('pt-BR');
    expect(findBestLocaleMatch('ko-KR', multi)).toBeNull();
    expect(resolveLocaleMatch('ko-KR', multi)).toBe('en');
  });

  it('interpolates parameters cleanly across locales', () => {
    expect(translate('en', 'account.statusBadgeOnline', { count: 2 })).toBe('2 online');
    expect(translate('zh-CN', 'account.statusBadgeOnline', { count: 2 })).toBe('2 台在线');
  });

  it('keeps complete key parity and placeholder parity between en and zh-CN catalogs', () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);

    for (const key of enKeys as Array<keyof typeof en>) {
      const enPlaceholders = [...en[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const zhPlaceholders = [...zhCN[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      expect(zhPlaceholders, `Placeholder mismatch for ${key}`).toEqual(enPlaceholders);
      expect(en[key].trim().length, `Empty en copy for ${key}`).toBeGreaterThan(0);
      expect(zhCN[key].trim().length, `Empty zh-CN copy for ${key}`).toBeGreaterThan(0);
    }
  });
});
