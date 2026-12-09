import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { formatLocalizedNumber, useI18n } from '../i18n';
import { formatLiveTokenCount, formatTokenRate, type LiveGeneration } from '../liveGeneration';
import { meterLevels, pushMeterSample, type MeterSample } from '../liveMeter';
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
      {view.tokenText !== null && <span className="nara-live-meter-count">{view.tokenText}</span>}
      {view.tokenText !== null && view.rateText !== null && (
        <span className="nara-live-meter-sep" aria-hidden="true">
          ·
        </span>
      )}
      {view.rateText !== null && (
        <span className="nara-live-meter-rate">
          <span className="nara-live-meter-num">
            {view.rateLead}
            {view.rateText}
          </span>
          <span className="nara-live-meter-unit">{view.rateUnit}</span>
        </span>
      )}
      <span className="nara-live-meter-bars" aria-hidden="true">
        {view.levels.map((level, index) => (
          <i key={index} style={{ '--level': level, '--i': index } as CSSProperties} />
        ))}
      </span>
    </div>
  );
}

function LiveMeterBody({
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
  const { tokens, rate, sampledAt, streaming } = useLiveTokenRate(threadId, generation, paused);
  const turn = generation?.startedAt ?? null;
  const [meter, setMeter] = useState<{ turn: number | null; samples: MeterSample[] }>({ turn, samples: [] });
  useEffect(() => {
    if (rate === null || sampledAt === null) return;
    setMeter((previous) => {
      const base = previous.turn === turn ? previous.samples : [];
      const samples = pushMeterSample(base, { at: sampledAt, rate });
      return samples === previous.samples ? previous : { turn, samples };
    });
  }, [rate, sampledAt, turn]);

  const rateText = formatTokenRate(rate);
  const tokenText = tokens > 0 ? formatLiveTokenCount(tokens) : null;
  const hasData = tokenText !== null || rateText !== null;
  const [rateLead = '', rateUnit = ''] = t('thread.liveRate.rate', { rate: RATE_SLOT }).split(RATE_SLOT);
  const label = [
    tokenText !== null ? t('thread.liveRate.tokens', { tokens: formatLocalizedNumber(Math.round(tokens), locale) }) : null,
    rateText !== null ? t('thread.liveRate.rate', { rate: rateText }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const view: MeterView | null = hasData
    ? {
        tokenText,
        rateText,
        rateLead,
        rateUnit,
        label,
        levels: meterLevels(meter.turn === turn && rateText !== null ? meter.samples : []),
        live: streaming,
      }
    : null;
  const viewRef = useRef(view);
  viewRef.current = view;
  const viewKey = view ? `${view.label}|${view.levels.join(',')}|${view.live}` : null;
  useEffect(() => {
    onView(viewRef.current);
  }, [onView, viewKey]);
  useEffect(() => () => onView(null), [onView]);

  return view ? <Meter view={view} leaving={false} /> : null;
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
  const lastView = useRef<MeterView | null>(null);
  const [ghost, setGhost] = useState<MeterView | null>(null);
  const onView = useCallback((view: MeterView | null) => {
    if (view) {
      lastView.current = view;
      setGhost(null);
      return;
    }
    const last = lastView.current;
    lastView.current = null;
    if (last) setGhost(last);
  }, []);
  useEffect(() => {
    if (!ghost) return;
    const timer = window.setTimeout(() => setGhost(null), LIVE_METER_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [ghost]);

  return (
    <>
      {active && <LiveMeterBody threadId={threadId} generation={generation} paused={paused} onView={onView} />}
      {ghost && <Meter view={ghost} leaving />}
    </>
  );
}
