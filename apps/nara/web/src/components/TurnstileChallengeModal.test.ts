// Basis: Nara Option A Turnstile verification embeds auth-server's hosted /captcha/turnstile iframe and consumes cross-origin postMessage results.
// Coverage gap: verifies challenge URL construction for Global/CN auth origins and strict origin, source, payload, and token-bound validation for postMessage events.
// Minimal failing input: cross-origin postMessage with mismatched origin/source, empty or >2048-char token, unrelated type, or ok:false error payload.
// Tier: unit
import { describe, expect, it } from 'vitest';
import {
  buildCaptchaChallengeUrl,
  parseCaptchaPostMessage,
} from './TurnstileChallengeModal';

describe('buildCaptchaChallengeUrl', () => {
  it('builds challenge URL for global auth.cindy.app', () => {
    expect(
      buildCaptchaChallengeUrl(
        'https://auth.cindy.app',
        'email_request_code',
        'light',
        'en-US',
      ),
    ).toBe(
      'https://auth.cindy.app/captcha/turnstile?action=email_request_code&theme=light&lang=en-US',
    );
  });

  it('builds challenge URL for CN auth.cindy.com.cn and normalizes base path/trailing slash', () => {
    expect(
      buildCaptchaChallengeUrl(
        'https://auth.cindy.com.cn/',
        'phone_request_code',
        'dark',
        'zh-CN',
      ),
    ).toBe(
      'https://auth.cindy.com.cn/captcha/turnstile?action=phone_request_code&theme=dark&lang=zh-CN',
    );
  });
});

describe('parseCaptchaPostMessage', () => {
  const expectedOrigin = 'https://auth.cindy.app';
  const iframeWindow = { name: 'turnstile-iframe' };

  it('accepts valid cindy-captcha ok:true token from exact origin and iframe source', () => {
    const result = parseCaptchaPostMessage(
      {
        origin: expectedOrigin,
        source: iframeWindow,
        data: { type: 'cindy-captcha', ok: true, token: 'turnstile-token-123' },
      },
      expectedOrigin,
      iframeWindow,
    );
    expect(result).toEqual({ ok: true, token: 'turnstile-token-123' });

    const maxToken = 'a'.repeat(2048);
    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: true, token: maxToken },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toEqual({ ok: true, token: maxToken });
  });

  it('rejects wrong origin or wrong/null source', () => {
    expect(
      parseCaptchaPostMessage(
        {
          origin: 'https://evil.example.com',
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: true, token: 'tok-1' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: { name: 'other-window' },
          data: { type: 'cindy-captcha', ok: true, token: 'tok-1' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: null,
          data: { type: 'cindy-captcha', ok: true, token: 'tok-1' },
        },
        expectedOrigin,
        null,
      ),
    ).toBeNull();
  });

  it('rejects empty tokens, oversized tokens (>2048), and non-string tokens', () => {
    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: true, token: '' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: true, token: 'a'.repeat(2049) },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: true, token: 12345 },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();
  });

  it('ignores unrelated message types and non-object payloads', () => {
    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'other-message', ok: true, token: 'tok-1' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: 'cindy-captcha',
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: null,
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toBeNull();
  });

  it('maps ok:false error payloads cleanly and falls back to "error"', () => {
    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: false, code: 'expired' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toEqual({ ok: false, code: 'expired' });

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: false, code: '' },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toEqual({ ok: false, code: 'error' });

    expect(
      parseCaptchaPostMessage(
        {
          origin: expectedOrigin,
          source: iframeWindow,
          data: { type: 'cindy-captcha', ok: false },
        },
        expectedOrigin,
        iframeWindow,
      ),
    ).toEqual({ ok: false, code: 'error' });
  });
});
