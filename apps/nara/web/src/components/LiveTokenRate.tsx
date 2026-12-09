import { ArrowDown } from 'lucide-react';
import { formatLocalizedNumber, useI18n } from '../i18n';
import { formatLiveTokenCount, formatTokenRate, type LiveGeneration } from '../liveGeneration';
import { useLiveTokenRate } from '../useLiveTokenRate';

export function LiveTokenRate({
  threadId,
  generation,
  paused,
}: {
  threadId: string;
  generation: LiveGeneration | null;
  paused: boolean;
}) {
  const { t, locale } = useI18n();
  const { tokens, rate } = useLiveTokenRate(threadId, generation, paused);
  const rateText = formatTokenRate(rate);
  if (tokens <= 0 && rateText === null) return null;
  const tokenText = tokens > 0 ? formatLiveTokenCount(tokens) : null;
  const label = [
    tokenText !== null ? t('thread.liveRate.tokens', { tokens: formatLocalizedNumber(Math.round(tokens), locale) }) : null,
    rateText !== null ? t('thread.liveRate.rate', { rate: rateText }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="nara-live-rate-anchor">
      <div className="nara-live-rate" title={label} aria-label={label} data-live-rate>
        {tokenText !== null && (
          <span className="nara-live-rate-tokens">
            <ArrowDown size={11} className="nara-live-rate-icon" aria-hidden="true" />
            <span className="nara-live-rate-count">{tokenText}</span>
          </span>
        )}
        {tokenText !== null && rateText !== null && (
          <span className="nara-live-rate-sep" aria-hidden="true">
            ·
          </span>
        )}
        {rateText !== null && (
          <span className="nara-live-rate-speed">{t('thread.liveRate.rate', { rate: rateText })}</span>
        )}
      </div>
    </div>
  );
}
