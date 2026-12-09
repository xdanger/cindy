import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { formatLocalizedNumber, useI18n } from '../i18n';
import { formatLiveTokenCount, formatTokenRate, type LiveGeneration } from '../liveGeneration';
import { meterLevels } from '../liveMeter';
import { useLiveTokenRate } from '../useLiveTokenRate';

export const LIVE_METER_EXIT_MS = 340;
const RATE_SLOT = '\u0000';

interface MeterView {
  tokenText: string | null;
  rateText: string | null;
  rateLead: string;
  rateUnit: string;
  label: string;
  levels: number[];
  live: boolean;
}

function Meter({ view, leaving }: { view: MeterView; leaving: boolean }) {
  return (
    <div
      className="nara-live-meter"
      title={leaving ? undefined : view.label}
      aria-label={leaving ? undefined : view.label}
      aria-hidden={leaving || undefined}
      data-live-rate
      data-state={leaving ? 'leaving' : view.live ? 'live' : 'resting'}
    >
      {view.tokenText !== null && view.rateText !== null && (
        <span className="nara-live-meter-aside">
          <span className="nara-live-meter-count">{view.tokenText}</span>
          <span className="nara-live-meter-sep" aria-hidden="true">
            ·
          </span>
        </span>
      )}
      <span className="nara-live-meter-main">
        {view.rateText !== null ? (
          <span className="nara-live-meter-rate">
            <span className="nara-live-meter-num">
              {view.rateLead}
              {view.rateText}
            </span>
            <span className="nara-live-meter-unit">{view.rateUnit}</span>
          </span>
        ) : (
          <span className="nara-live-meter-count">{view.tokenText}</span>
        )}
        <span className="nara-live-meter-bars" aria-hidden="true">
          {view.levels.map((level, index) => (
            <i key={index} style={{ '--level': level, '--i': index } as CSSProperties} />
          ))}
        </span>
      </span>
    </div>
  );
}

function LiveMeterSource({
  threadId,
  generation,
  paused,
  onView,
}: {
  threadId: string;
  generation: LiveGeneration | null;
  paused: boolean;
  onView: (view: MeterView | null) => void;
}) {
  const { t, locale } = useI18n();
  const { tokens, rate, recentRates, streaming } = useLiveTokenRate(threadId, generation, paused);
  const rateText = formatTokenRate(rate);
  const tokenText = tokens > 0 ? formatLiveTokenCount(tokens) : null;
  const [rateLead = '', rateUnit = ''] = t('thread.liveRate.rate', { rate: RATE_SLOT }).split(RATE_SLOT);
  const label = [
    tokenText !== null ? t('thread.liveRate.tokens', { tokens: formatLocalizedNumber(Math.round(tokens), locale) }) : null,
    rateText !== null ? t('thread.liveRate.rate', { rate: rateText }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const view: MeterView | null =
    tokenText !== null || rateText !== null
      ? {
          tokenText,
          rateText,
          rateLead,
          rateUnit,
          label,
          levels: meterLevels(rateText !== null ? recentRates : []),
          live: streaming,
        }
      : null;
  const viewRef = useRef(view);
  viewRef.current = view;
  const viewKey = view ? `${view.label}|${view.levels.join(',')}|${view.live}` : null;
  useLayoutEffect(() => {
    onView(viewRef.current);
  }, [onView, viewKey]);
  useLayoutEffect(() => () => onView(null), [onView]);
  return null;
}

export function LiveTokenRate({
  threadId,
  generation,
  paused,
  active = true,
}: {
  threadId: string;
  generation: LiveGeneration | null;
  paused: boolean;
  active?: boolean;
}) {
  const [meter, setMeter] = useState<{ view: MeterView | null; leaving: boolean }>({ view: null, leaving: false });
  const onView = useCallback((view: MeterView | null) => {
    setMeter((current) => {
      if (view) return { view, leaving: false };
      return current.view && !current.leaving ? { view: current.view, leaving: true } : current;
    });
  }, []);
  useEffect(() => {
    if (!meter.leaving) return;
    const timer = window.setTimeout(() => setMeter({ view: null, leaving: false }), LIVE_METER_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [meter.leaving]);

  return (
    <>
      {active && <LiveMeterSource threadId={threadId} generation={generation} paused={paused} onView={onView} />}
      {meter.view && <Meter view={meter.view} leaving={meter.leaving} />}
    </>
  );
}
