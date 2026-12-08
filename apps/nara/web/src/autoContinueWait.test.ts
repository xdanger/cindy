import { describe, expect, it } from 'vitest';
import {
  autoContinueCountdownSeconds,
  formatAutoContinueTime,
  formatAutoContinueWait,
  readNetworkRecoveryWait,
  readUsageLimitWait,
  resolveAutoContinueWait,
} from './autoContinueWait';
import { translate } from './i18n/core';

const GEMINI_RATE_LIMIT_ERROR = JSON.stringify({
  error: {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    message:
      'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count. Generate content input tokens per minute limit exceeded. Please retry in 56.6s.',
  },
});

describe('readUsageLimitWait', () => {
  it('keeps a positive resume time', () => {
    expect(readUsageLimitWait({ resumeAt: 1_700_000_000_000 })).toEqual({ resumeAt: 1_700_000_000_000 });
  });

  it.each([
    null,
    undefined,
    'x',
    [],
    {},
    { resumeAt: 0 },
    { resumeAt: -1 },
    { resumeAt: Number.NaN },
    { resumeAt: '1' },
    { resumeAt: Number.MAX_SAFE_INTEGER },
  ])(
    'drops %j',
    (raw) => {
      expect(readUsageLimitWait(raw)).toBeNull();
    },
  );
});

describe('readNetworkRecoveryWait', () => {
  it.each(['network', 'remote-device'] as const)('keeps the %s reason', (reason) => {
    expect(readNetworkRecoveryWait({ expiresAt: 42, reason })).toEqual({ expiresAt: 42, reason });
  });

  it('drops an unknown reason but keeps the wait', () => {
    expect(readNetworkRecoveryWait({ expiresAt: 42, reason: 'satellite' })).toEqual({ expiresAt: 42 });
  });

  it.each([null, {}, { expiresAt: 0 }, { expiresAt: Number.POSITIVE_INFINITY }, { reason: 'network' }])(
    'drops %j',
    (raw) => {
      expect(readNetworkRecoveryWait(raw)).toBeNull();
    },
  );
});

describe('resolveAutoContinueWait', () => {
  it('shows nothing without an error', () => {
    expect(
      resolveAutoContinueWait({ error: null, networkRecoveryWait: { expiresAt: 1, reason: 'network' } }),
    ).toBeNull();
    expect(resolveAutoContinueWait(null)).toBeNull();
  });

  it('shows nothing when no wait is pending', () => {
    expect(resolveAutoContinueWait({ error: 'boom' })).toBeNull();
  });

  it('prefers the usage limit wait over a network wait', () => {
    expect(
      resolveAutoContinueWait({
        error: 'usage limit',
        usageLimitWait: { resumeAt: 10 },
        networkRecoveryWait: { expiresAt: 20, reason: 'network' },
      }),
    ).toEqual({ kind: 'usage-limit', resumeAt: 10, countdown: false });
  });

  it('counts down for a Gemini rate limit', () => {
    expect(
      resolveAutoContinueWait({ error: GEMINI_RATE_LIMIT_ERROR, usageLimitWait: { resumeAt: 10 } }),
    ).toEqual({ kind: 'usage-limit', resumeAt: 10, countdown: true });
  });

  it.each([
    [{ expiresAt: 20, reason: 'network' as const }, 'network'],
    [{ expiresAt: 20 }, 'network'],
    [{ expiresAt: 20, reason: 'remote-device' as const }, 'remote-device'],
  ])('maps %j to %s', (networkRecoveryWait, kind) => {
    expect(resolveAutoContinueWait({ error: 'fetch failed', networkRecoveryWait }, 10)).toEqual({
      kind,
      expiresAt: 20,
    });
  });

  it('stops promising a network recovery once the host gave up waiting', () => {
    expect(
      resolveAutoContinueWait({ error: 'fetch failed', networkRecoveryWait: { expiresAt: 20 } }, 20),
    ).toBeNull();
  });
});

describe('formatAutoContinueWait', () => {
  const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
    translate('en', key, params);
  const now = new Date(2026, 11, 7, 9, 0, 0).getTime();

  it('names the reconnect the host is waiting for', () => {
    expect(formatAutoContinueWait({ kind: 'network', expiresAt: now }, 'en', t, now)).toBe(
      'Continues automatically when network returns',
    );
    expect(formatAutoContinueWait({ kind: 'remote-device', expiresAt: now }, 'en', t, now)).toBe(
      'Continues automatically when device reconnects',
    );
  });

  it('shows the resume clock for a usage limit', () => {
    const resumeAt = new Date(2026, 11, 7, 14, 30).getTime();
    expect(formatAutoContinueWait({ kind: 'usage-limit', resumeAt, countdown: false }, 'en', t, now)).toBe(
      `Continues automatically at ${formatAutoContinueTime(resumeAt, 'en', now)}`,
    );
  });

  it('counts down the seconds for a Gemini rate limit', () => {
    expect(
      formatAutoContinueWait({ kind: 'usage-limit', resumeAt: now + 29_200, countdown: true }, 'en', t, now),
    ).toBe('Retrying automatically in 30 s');
  });

  it('adds the date when the resume is on another day', () => {
    const resumeAt = new Date(2026, 11, 8, 9, 5).getTime();
    expect(formatAutoContinueTime(resumeAt, 'en', now)).toMatch(/Dec/);
    expect(formatAutoContinueTime(new Date(2026, 11, 7, 9, 5).getTime(), 'en', now)).not.toMatch(/Dec/);
  });

  it('never counts below zero', () => {
    expect(autoContinueCountdownSeconds(now - 5_000, now)).toBe(0);
  });
});
