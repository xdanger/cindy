import { beforeAll, describe, expect, it } from 'vitest';
import { formatWorkerModelSummary } from './components/ThreadHoverCard';
import { formatEffortLabel, getEffortLabelKey } from './effortLabel';
import {
  loadAllLocaleCatalogs,
  SUPPORTED_LOCALES,
  translate,
  type MessageKey,
  type SupportedLocale,
} from './i18n';

const EXPECTED_PERSISTENT: Readonly<Record<SupportedLocale, string>> = {
  en: 'Persistent',
  de: 'Dauerhaft',
  es: 'Persistente',
  fr: 'Persistant',
  ja: '持続',
  ko: '지속',
  'pt-BR': 'Persistente',
  'pt-PT': 'Persistente',
  'zh-CN': '持久',
  'zh-TW': '持久',
  'zh-Hans-x-lzh': '恒久',
  'zh-Hant-x-lzh': '恆久',
};

describe('effortLabel', () => {
  beforeAll(async () => {
    await loadAllLocaleCatalogs();
  });

  it('localizes persistent across all 12 Nara locales without raw English leakage', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const t = (key: MessageKey) => translate(locale, key);
      expect(formatEffortLabel('persistent', t)).toBe(EXPECTED_PERSISTENT[locale]);
      expect(formatEffortLabel(' PERSISTENT ', t)).toBe(EXPECTED_PERSISTENT[locale]);
      if (locale !== 'en') {
        expect(formatEffortLabel('persistent', t)).not.toBe('Persistent');
        expect(formatEffortLabel('persistent', t)).not.toBe('persistent');
      }
    }
  });

  it('resolves all known effort tiers and safely falls back for unknown or prototype keys', () => {
    const tEn = (key: MessageKey) => translate('en', key);
    expect(getEffortLabelKey('minimal')).toBe('newThread.effort.minimal');
    expect(getEffortLabelKey('low')).toBe('newThread.effort.low');
    expect(getEffortLabelKey('medium')).toBe('newThread.effort.medium');
    expect(getEffortLabelKey('high')).toBe('newThread.effort.high');
    expect(getEffortLabelKey('xhigh')).toBe('newThread.effort.xhigh');
    expect(getEffortLabelKey('max')).toBe('newThread.effort.max');
    expect(getEffortLabelKey('ultra')).toBe('newThread.effort.ultra');
    expect(getEffortLabelKey('persistent')).toBe('newThread.effort.persistent');
    expect(getEffortLabelKey('constructor')).toBeUndefined();
    expect(getEffortLabelKey('__proto__')).toBeUndefined();
    expect(getEffortLabelKey('')).toBeUndefined();
    expect(getEffortLabelKey(null)).toBeUndefined();

    expect(formatEffortLabel('custom', tEn)).toBe('Custom');
    expect(formatEffortLabel('', tEn)).toBe('');
    expect(formatEffortLabel('   ', tEn)).toBe('');
  });

  it('formats worker hover summaries with localized persistent effort', () => {
    const tZh = (key: MessageKey) => translate('zh-CN', key);
    const tEn = (key: MessageKey) => translate('en', key);
    const worker = {
      model: 'openai/gpt-6.2-astra',
      effort: 'persistent',
      orcaRole: 'worker' as const,
      orcaRemoteLead: null,
    };
    expect(formatWorkerModelSummary(worker, false, tZh)).toBe('gpt-6.2-astra\u00a0·\u00a0持久');
    expect(formatWorkerModelSummary(worker, false, tEn)).toBe('gpt-6.2-astra\u00a0·\u00a0Persistent');
    expect(formatWorkerModelSummary({ ...worker, effort: 'unknown' }, false, tZh)).toBe(
      'gpt-6.2-astra',
    );
  });
});
