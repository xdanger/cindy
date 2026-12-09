// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { clearRateHistoryCache } from '@cindy/maker-shared/usage-format';
import { I18nProvider } from '../i18n';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import { METER_BARS, METER_FLOOR } from '../liveMeter';
import { LIVE_METER_EXIT_MS, LiveTokenRate } from './LiveTokenRate';

describe('LiveTokenRate', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    clearRateHistoryCache();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const render = (generation: LiveGeneration | null, paused = false, active = true) => {
    act(() => {
      root.render(
        <I18nProvider>
          <LiveTokenRate
            threadId="device-1::session-1"
            generation={generation}
            paused={paused}
            active={active}
          />
        </I18nProvider>,
      );
    });
    return container.querySelector<HTMLElement>('[data-live-rate]');
  };

  const measured = (rate: number, streaming = true) => {
    const now = Date.now();
    return applyLiveGenerationStatus(
      null,
      {
        tokenUsage: 12_345,
        tokenSpeed: {
          rate,
          average: rate,
          tokens: 300,
          elapsedMs: 4_000,
          streaming,
          measurement: { latest: { kind: 'stream', rate, atMs: 4_000, measuredAt: now }, average: rate },
        },
      },
      now,
    );
  };

  const barLevels = (meter: HTMLElement | null) =>
    Array.from(meter?.querySelectorAll<HTMLElement>('.nara-live-meter-bars > i') ?? [], (bar) =>
      Number(bar.style.getPropertyValue('--level')),
    );

  it('shows nothing without usage data', () => {
    expect(render(null)).toBeNull();
    expect(render(applyLiveGenerationStatus(null, { status: 'Thinking' }))).toBeNull();
  });

  it('shows only the token count until a rate is measured', () => {
    const pill = render(applyLiveGenerationStatus(null, { tokenUsage: 1_234 }));
    expect(pill?.textContent).toBe('1.2k');
    expect(pill?.getAttribute('title')).toBe('1,234 tokens');
  });

  it('shows tokens and the live rate side by side', () => {
    const pill = render(measured(42.3));
    expect(pill?.textContent).toBe('12.3k·42.3 tok/s');
    expect(pill?.getAttribute('aria-label')).toBe('12,345 tokens · 42.3 tok/s');
  });

  it('drops the rate while the turn is recovering', () => {
    const meter = render(measured(42), true);
    expect(meter?.textContent).toBe('12.3k');
    expect(meter?.dataset.state).toBe('resting');
  });

  it('rests with flat bars while tokens are counted but no speed is measured', () => {
    const meter = render(applyLiveGenerationStatus(null, { tokenUsage: 1_234 }));
    expect(meter?.dataset.state).toBe('resting');
    expect(barLevels(meter)).toEqual(Array.from({ length: METER_BARS }, () => METER_FLOOR));
  });

  it('comes alive while tokens stream, the newest bar on the right', () => {
    const meter = render(measured(42.3));
    expect(meter?.dataset.state).toBe('live');
    expect(barLevels(meter)).toEqual([METER_FLOOR, METER_FLOOR, METER_FLOOR, METER_FLOOR, 1]);
  });

  it('keeps the last measured rate but rests once the stream stops', () => {
    const meter = render(measured(42.3, false));
    expect(meter?.textContent).toBe('12.3k·42.3 tok/s');
    expect(meter?.dataset.state).toBe('resting');
  });

  it('fades out before it leaves', () => {
    vi.useFakeTimers();
    expect(render(measured(42.3))?.dataset.state).toBe('live');
    const leaving = render(measured(42.3), false, false);
    expect(leaving?.dataset.state).toBe('leaving');
    expect(leaving?.getAttribute('aria-hidden')).toBe('true');
    expect(leaving?.textContent).toBe('12.3k·42.3 tok/s');
    act(() => {
      vi.advanceTimersByTime(LIVE_METER_EXIT_MS);
    });
    expect(container.querySelector('[data-live-rate]')).toBeNull();
  });

  it('comes straight back if it is needed again while leaving', () => {
    vi.useFakeTimers();
    render(measured(42.3));
    render(measured(42.3), false, false);
    const meters = () => container.querySelectorAll('[data-live-rate]');
    render(measured(42.3));
    expect(meters()).toHaveLength(1);
    expect((meters()[0] as HTMLElement).dataset.state).toBe('live');
  });

  it('never appears when it starts out inactive', () => {
    expect(render(measured(42.3), false, false)).toBeNull();
  });
});
