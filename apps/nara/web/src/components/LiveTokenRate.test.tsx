// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { clearRateHistoryCache } from '@cindy/maker-shared/usage-format';
import { I18nProvider } from '../i18n';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import { LiveTokenRate } from './LiveTokenRate';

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
  });

  const render = (generation: LiveGeneration | null, paused = false) => {
    act(() => {
      root.render(
        <I18nProvider>
          <LiveTokenRate threadId="device-1::session-1" generation={generation} paused={paused} />
        </I18nProvider>,
      );
    });
    return container.querySelector('[data-live-rate]');
  };

  const measured = (rate: number) => {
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
          streaming: true,
          measurement: { latest: { kind: 'stream', rate, atMs: 4_000, measuredAt: now }, average: rate },
        },
      },
      now,
    );
  };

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
    expect(render(measured(42), true)?.textContent).toBe('12.3k');
  });
});
