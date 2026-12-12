// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { clearRateHistoryCache } from '@cindy/maker-shared/usage-format';
import { I18nProvider } from '../i18n';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import { METER_BARS, METER_FLOOR } from '../liveMeter';
import { ThreadSessionStore } from '../threadSessionStore';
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

  it('subscribes directly to telemetrySource, respects visible and document.hidden gating, and avoids cross-thread leaks', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('device-1::session-1');
    const subscribeSpy = vi.fn(store.telemetrySource.subscribe);
    const trackedSource = {
      subscribe: subscribeSpy,
      getSnapshot: store.telemetrySource.getSnapshot,
    };

    const measuredAt = (tokenUsage: number, rate: number, atMs: number) =>
      applyLiveGenerationStatus(
        null,
        {
          tokenUsage,
          tokenSpeed: {
            rate,
            average: rate,
            tokens: 300,
            elapsedMs: atMs,
            streaming: true,
            measurement: {
              latest: { kind: 'stream', rate, atMs, measuredAt: atMs },
              average: rate,
            },
          },
        },
        atMs,
      );

    let parentRenders = 0;
    function Shell({ threadId, visible }: { threadId: string; visible: boolean }) {
      parentRenders += 1;
      return (
        <I18nProvider>
          <LiveTokenRate
            threadId={threadId}
            telemetrySource={trackedSource}
            paused={false}
            active={true}
            visible={visible}
          />
        </I18nProvider>
      );
    }

    const baseNow = Date.now();
    act(() => {
      store.patch({
        liveGeneration: {
          threadId: 'device-1::session-1',
          generation: measuredAt(2_000, 30, baseNow),
        },
      });
      root.render(<Shell threadId="device-1::session-1" visible={true} />);
    });

    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('2.0k·30 tok/s');
    const rendersBeforeTicks = parentRenders;

    act(() => {
      store.patch({
        liveGeneration: {
          threadId: 'device-1::session-1',
          generation: measuredAt(4_500, 48.5, baseNow + 250),
        },
      });
    });

    expect(parentRenders).toBe(rendersBeforeTicks);
    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('4.5k·48.5 tok/s');

    act(() => {
      root.render(<Shell threadId="device-1::session-1" visible={false} />);
    });
    const subscribeCountWhileHidden = subscribeSpy.mock.calls.length;

    act(() => {
      store.patch({
        liveGeneration: {
          threadId: 'device-1::session-1',
          generation: measuredAt(8_000, 62, baseNow + 500),
        },
      });
    });
    expect(subscribeSpy).toHaveBeenCalledTimes(subscribeCountWhileHidden);
    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('4.5k·48.5 tok/s');

    act(() => {
      root.render(<Shell threadId="device-1::session-1" visible={true} />);
    });
    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('8.0k·62 tok/s');

    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    });
    try {
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      act(() => {
        store.patch({
          liveGeneration: {
            threadId: 'device-1::session-1',
            generation: measuredAt(11_000, 75, baseNow + 750),
          },
        });
      });
      expect(container.querySelector('[data-live-rate]')?.textContent).toBe('8.0k·62 tok/s');

      act(() => {
        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(container.querySelector('[data-live-rate]')?.textContent).toBe('11.0k·75 tok/s');
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
      else delete (document as unknown as { hidden?: boolean }).hidden;
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      } else {
        delete (document as unknown as { visibilityState?: string }).visibilityState;
      }
    }

    act(() => {
      root.render(<Shell threadId="device-1::session-2" visible={true} />);
    });
    expect(container.querySelector('[data-live-rate]')).toBeNull();
  });

  it('invalidates pre-retry rate history when recovery starts and finishes while hidden on a counters-only host', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('device-1::session-1');
    const baseNow = Date.now();
    const genStart = applyLiveGenerationStatus(
      null,
      { tokenUsage: 2_000, outputTokens: 100, generationDurationMs: 1_000 },
      baseNow,
    );
    const genNext = applyLiveGenerationStatus(
      genStart,
      { tokenUsage: 2_200, outputTokens: 300, generationDurationMs: 3_000 },
      baseNow + 2_000,
    );

    const renderMeter = (paused: boolean, visible: boolean) => {
      act(() => {
        root.render(
          <I18nProvider>
            <LiveTokenRate
              threadId="device-1::session-1"
              telemetrySource={store.telemetrySource}
              paused={paused}
              active={true}
              visible={visible}
            />
          </I18nProvider>,
        );
      });
    };

    act(() => {
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: genStart } });
    });
    renderMeter(false, true);
    act(() => {
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: genNext } });
    });
    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('2.2k·100 tok/s');

    renderMeter(false, false);
    renderMeter(true, false);
    renderMeter(false, false);
    renderMeter(false, true);

    const meter = container.querySelector<HTMLElement>('[data-live-rate]');
    expect(meter?.textContent).toBe('2.2k');
    expect(meter?.dataset.state).toBe('resting');
  });

  it('does not resurrect a stale counters-only rate after a long hidden gap with refreshed receivedAt', () => {
    vi.useFakeTimers();
    const t0 = 1_000_000;
    vi.setSystemTime(t0);
    const store = new ThreadSessionStore(true);
    store.setThreadId('device-1::session-1');

    const gen1 = applyLiveGenerationStatus(
      null,
      { tokenUsage: 2_000, outputTokens: 100, generationDurationMs: 1_000 },
      t0,
    );
    const gen2 = applyLiveGenerationStatus(
      gen1,
      { tokenUsage: 2_200, outputTokens: 300, generationDurationMs: 3_000 },
      t0 + 2_000,
    );

    const renderMeter = (visible: boolean) => {
      act(() => {
        root.render(
          <I18nProvider>
            <LiveTokenRate
              threadId="device-1::session-1"
              telemetrySource={store.telemetrySource}
              paused={false}
              active={true}
              visible={visible}
            />
          </I18nProvider>,
        );
      });
    };

    act(() => {
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: gen1 } });
    });
    renderMeter(true);
    act(() => {
      vi.setSystemTime(t0 + 2_000);
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: gen2 } });
    });
    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('2.2k·100 tok/s');

    renderMeter(false);
    const genWhileHidden = applyLiveGenerationStatus(
      gen2,
      { tokenUsage: 2_500, outputTokens: 500, generationDurationMs: 5_000 },
      t0 + 4_000,
    );
    const genAfterLongTool = applyLiveGenerationStatus(
      genWhileHidden,
      { isRunning: true },
      t0 + 75_000,
    );
    act(() => {
      vi.setSystemTime(t0 + 75_000);
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: genAfterLongTool } });
    });

    renderMeter(true);
    const resumedMeter = container.querySelector<HTMLElement>('[data-live-rate]');
    expect(resumedMeter?.textContent).toBe('2.5k');
    expect(resumedMeter?.dataset.state).toBe('resting');

    const genFresh = applyLiveGenerationStatus(
      genAfterLongTool,
      { tokenUsage: 2_700, outputTokens: 700, generationDurationMs: 7_000 },
      t0 + 77_000,
    );
    act(() => {
      vi.setSystemTime(t0 + 77_000);
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: genFresh } });
    });
    const freshMeter = container.querySelector<HTMLElement>('[data-live-rate]');
    expect(freshMeter?.textContent).toBe('2.7k·100 tok/s');
    expect(freshMeter?.dataset.state).toBe('live');
  });

  it('preserves a fresh counter-based rate across a brief hide and resume when counters do not change', () => {
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    const store = new ThreadSessionStore(true);
    store.setThreadId('device-1::session-1');

    const gen1 = applyLiveGenerationStatus(
      null,
      { tokenUsage: 2_000, outputTokens: 100, generationDurationMs: 1_000 },
      t0,
    );
    const gen2 = applyLiveGenerationStatus(
      gen1,
      { tokenUsage: 2_200, outputTokens: 300, generationDurationMs: 3_000 },
      t0 + 2_000,
    );

    const renderMeter = (visible: boolean) => {
      act(() => {
        root.render(
          <I18nProvider>
            <LiveTokenRate
              threadId="device-1::session-1"
              generation={null}
              telemetrySource={store.telemetrySource}
              active={true}
              visible={visible}
            />
          </I18nProvider>,
        );
      });
    };

    act(() => {
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: gen1 } });
    });
    renderMeter(true);
    act(() => {
      vi.setSystemTime(t0 + 2_000);
      store.patch({ liveGeneration: { threadId: 'device-1::session-1', generation: gen2 } });
    });
    expect(container.querySelector('[data-live-rate]')?.textContent).toBe('2.2k·100 tok/s');

    renderMeter(false);
    vi.setSystemTime(t0 + 2_500);
    renderMeter(true);
    const resumedMeter = container.querySelector<HTMLElement>('[data-live-rate]');
    expect(resumedMeter?.textContent).toBe('2.2k·100 tok/s');
    expect(resumedMeter?.dataset.state).toBe('live');
  });
});
