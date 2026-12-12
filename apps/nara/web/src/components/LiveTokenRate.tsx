import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { formatLocalizedNumber, useI18n } from '../i18n';
import { formatLiveTokenCount, formatTokenRate, type LiveGeneration } from '../liveGeneration';
import { meterLevels } from '../liveMeter';
import type { ThreadLiveTelemetrySource } from '../threadSessionStore';
import { useLiveTokenRate } from '../useLiveTokenRate';

export const LIVE_METER_EXIT_MS = 340;
const RATE_SLOT = '\u0000';
const NOOP_UNSUBSCRIBE = () => undefined;

function subscribeNoop(): () => void {
  return NOOP_UNSUBSCRIBE;
}

function getFalseSnapshot(): boolean {
  return false;
}

function getTrueSnapshot(): boolean {
  return true;
}

function subscribeDocumentVisibility(listener: () => void): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return NOOP_UNSUBSCRIBE;
  }
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

function getDocumentVisibleSnapshot(): boolean {
  if (typeof document === 'undefined') return true;
  return document.hidden !== true && document.visibilityState !== 'hidden';
}

export function useThreadLiveGeneration(
  threadId: string,
  generation: LiveGeneration | null,
  telemetrySource: ThreadLiveTelemetrySource | null,
  visible: boolean,
): { generation: LiveGeneration | null; enabled: boolean } {
  const docVisible = useSyncExternalStore(
    visible ? subscribeDocumentVisibility : subscribeNoop,
    visible ? getDocumentVisibleSnapshot : getFalseSnapshot,
    getTrueSnapshot,
  );
  const enabled = visible && docVisible;
  const frozenRef = useRef<{
    source: ThreadLiveTelemetrySource | null;
    threadId: string;
    generation: LiveGeneration | null;
  } | null>(null);

  const subscribeTelemetry = useCallback(
    (listener: () => void) =>
      telemetrySource && enabled ? telemetrySource.subscribe(listener) : NOOP_UNSUBSCRIBE,
    [enabled, telemetrySource],
  );

  const getTelemetrySnapshot = useCallback((): LiveGeneration | null => {
    if (!telemetrySource) return null;
    if (!enabled) {
      const frozen = frozenRef.current;
      return frozen && frozen.source === telemetrySource && frozen.threadId === threadId
        ? frozen.generation
        : null;
    }
    const snap = telemetrySource.getSnapshot();
    return snap?.threadId === threadId ? snap.generation : null;
  }, [enabled, telemetrySource, threadId]);

  const subscribedGeneration = useSyncExternalStore(
    subscribeTelemetry,
    getTelemetrySnapshot,
    getTelemetrySnapshot,
  );

  const resolvedGeneration = telemetrySource
    ? subscribedGeneration
    : enabled
      ? generation
      : frozenRef.current &&
          frozenRef.current.source === null &&
          frozenRef.current.threadId === threadId
        ? frozenRef.current.generation
        : null;

  useLayoutEffect(() => {
    if (enabled) {
      frozenRef.current = {
        source: telemetrySource,
        threadId,
        generation: resolvedGeneration,
      };
    } else if (
      frozenRef.current &&
      (frozenRef.current.source !== telemetrySource || frozenRef.current.threadId !== threadId)
    ) {
      frozenRef.current = null;
    }
  }, [enabled, resolvedGeneration, telemetrySource, threadId]);

  return { generation: resolvedGeneration, enabled };
}

export function useHasThreadLiveGeneration(
  threadId: string,
  generation: LiveGeneration | null,
  telemetrySource: ThreadLiveTelemetrySource | null,
  enabled: boolean,
): boolean {
  const subscribeTelemetry = useCallback(
    (listener: () => void) =>
      telemetrySource && enabled ? telemetrySource.subscribe(listener) : NOOP_UNSUBSCRIBE,
    [enabled, telemetrySource],
  );
  const getHasTelemetrySnapshot = useCallback((): boolean => {
    if (!telemetrySource || !enabled) return false;
    const snap = telemetrySource.getSnapshot();
    return Boolean(snap?.threadId === threadId && snap.generation);
  }, [enabled, telemetrySource, threadId]);
  const hasSubscribed = useSyncExternalStore(
    subscribeTelemetry,
    getHasTelemetrySnapshot,
    getHasTelemetrySnapshot,
  );
  return telemetrySource ? hasSubscribed : enabled && generation !== null;
}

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
  telemetrySource,
  paused,
  visible,
  onView,
}: {
  threadId: string;
  generation: LiveGeneration | null;
  telemetrySource: ThreadLiveTelemetrySource | null;
  paused: boolean;
  visible: boolean;
  onView: (view: MeterView | null) => void;
}) {
  const { t, locale } = useI18n();
  const { generation: activeGeneration, enabled } = useThreadLiveGeneration(
    threadId,
    generation,
    telemetrySource,
    visible,
  );
  const { tokens, rate, recentRates, streaming } = useLiveTokenRate(
    threadId,
    activeGeneration,
    paused,
    { visible: enabled },
  );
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
  }, [onView, threadId, viewKey]);
  useLayoutEffect(() => () => onView(null), [onView]);
  return null;
}

export function LiveTokenRate({
  threadId,
  generation = null,
  telemetrySource = null,
  paused,
  active = true,
  visible = true,
}: {
  threadId: string;
  generation?: LiveGeneration | null;
  telemetrySource?: ThreadLiveTelemetrySource | null;
  paused: boolean;
  active?: boolean;
  visible?: boolean;
}) {
  const [meter, setMeter] = useState<{ threadId: string; view: MeterView | null; leaving: boolean }>({
    threadId,
    view: null,
    leaving: false,
  });
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const visibleMeter =
    meter.threadId === threadId ? meter : { threadId, view: null, leaving: false };
  const onView = useCallback((view: MeterView | null) => {
    const currentThreadId = threadIdRef.current;
    setMeter((current) => {
      const sameThread = current.threadId === currentThreadId;
      if (view) return { threadId: currentThreadId, view, leaving: false };
      if (!sameThread) return { threadId: currentThreadId, view: null, leaving: false };
      return current.view && !current.leaving
        ? { threadId: currentThreadId, view: current.view, leaving: true }
        : current;
    });
  }, []);
  useEffect(() => {
    if (!visibleMeter.leaving) return;
    const timer = window.setTimeout(
      () =>
        setMeter((current) =>
          current.threadId === threadId && current.leaving
            ? { threadId, view: null, leaving: false }
            : current,
        ),
      LIVE_METER_EXIT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [threadId, visibleMeter.leaving]);

  return (
    <>
      {active && (
        <LiveMeterSource
          threadId={threadId}
          generation={generation}
          telemetrySource={telemetrySource}
          paused={paused}
          visible={visible}
          onView={onView}
        />
      )}
      {visibleMeter.view && <Meter view={visibleMeter.view} leaving={visibleMeter.leaving} />}
    </>
  );
}
