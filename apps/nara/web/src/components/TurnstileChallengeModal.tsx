import { useEffect, useMemo, useRef } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { CAPTCHA_CHALLENGE_PAGE_PATH } from '@cindy/auth-client';

const MAX_CAPTCHA_TOKEN_LENGTH = 2048;

export type TurnstileChallengeAction = 'email_request_code' | 'phone_request_code';

export type CaptchaPostMessageResult =
  | { ok: true; token: string }
  | { ok: false; code: string };

export interface TurnstileChallengeModalProps {
  open: boolean;
  authBaseUrl: string;
  action: TurnstileChallengeAction;
  locale: string;
  onToken: (token: string) => void;
  onError: (code: string) => void;
  onCancel: () => void;
}

export function buildCaptchaChallengeUrl(
  authBaseUrl: string,
  action: string,
  theme: 'light' | 'dark',
  locale: string,
): string {
  const origin = new URL(authBaseUrl).origin;
  const url = new URL(CAPTCHA_CHALLENGE_PAGE_PATH, origin);
  url.searchParams.set('action', action);
  url.searchParams.set('theme', theme);
  url.searchParams.set('lang', locale);
  return url.toString();
}

export function parseCaptchaPostMessage(
  event: { origin: string; source: unknown; data: unknown },
  expectedOrigin: string,
  expectedSource: unknown,
): CaptchaPostMessageResult | null {
  if (!expectedOrigin || event.origin !== expectedOrigin) {
    return null;
  }
  if (expectedSource === null || expectedSource === undefined || event.source !== expectedSource) {
    return null;
  }
  const raw = event.data;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const data = raw as Record<string, unknown>;
  if (data.type !== 'cindy-captcha') {
    return null;
  }
  if (data.ok === true) {
    if (
      typeof data.token === 'string' &&
      data.token.length >= 1 &&
      data.token.length <= MAX_CAPTCHA_TOKEN_LENGTH
    ) {
      return { ok: true, token: data.token };
    }
    return null;
  }
  if (data.ok === false) {
    return {
      ok: false,
      code: typeof data.code === 'string' && data.code ? data.code : 'error',
    };
  }
  return null;
}

function resolveChallengeTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const explicit = document.documentElement.getAttribute('data-theme');
    if (explicit === 'dark' || explicit === 'light') {
      return explicit;
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function TurnstileChallengeModal({
  open,
  authBaseUrl,
  action,
  locale,
  onToken,
  onError,
  onCancel,
}: TurnstileChallengeModalProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onTokenRef = useRef(onToken);
  const onErrorRef = useRef(onError);
  const onCancelRef = useRef(onCancel);
  onTokenRef.current = onToken;
  onErrorRef.current = onError;
  onCancelRef.current = onCancel;

  const { expectedOrigin, challengeUrl } = useMemo(() => {
    if (!open) {
      return { expectedOrigin: '', challengeUrl: '' };
    }
    try {
      const origin = new URL(authBaseUrl).origin;
      const theme = resolveChallengeTheme();
      return {
        expectedOrigin: origin,
        challengeUrl: buildCaptchaChallengeUrl(authBaseUrl, action, theme, locale),
      };
    } catch {
      return { expectedOrigin: '', challengeUrl: '' };
    }
  }, [open, authBaseUrl, action, locale]);

  useEffect(() => {
    if (!open || !expectedOrigin) return;
    let settled = false;

    const handleMessage = (event: MessageEvent) => {
      if (settled) return;
      const result = parseCaptchaPostMessage(
        event,
        expectedOrigin,
        iframeRef.current?.contentWindow ?? null,
      );
      if (!result) return;
      settled = true;
      if (result.ok) {
        onTokenRef.current(result.token);
      } else {
        onErrorRef.current(result.code);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancelRef.current();
      }
    };

    window.addEventListener('message', handleMessage);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('message', handleMessage);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, expectedOrigin, challengeUrl]);

  if (!open) return null;

  const isZh = locale.toLowerCase().startsWith('zh');

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="人机验证 / Security Verification"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="nara-login-card"
        style={{
          boxShadow: 'var(--nara-shadow-modal)',
          padding: 20,
          gap: 12,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 14,
              fontWeight: 600,
              color: 'var(--nara-fg)',
            }}
          >
            <ShieldCheck size={16} style={{ color: 'var(--nara-fg-secondary)', flexShrink: 0 }} />
            <span>人机验证 / Security Verification</span>
          </div>
          <button
            type="button"
            className="nara-btn-secondary"
            style={{ height: 28, padding: '0 10px', fontSize: 12, flexShrink: 0 }}
            onClick={onCancel}
            aria-label="Cancel"
          >
            <X size={13} />
            <span>{isZh ? '取消' : 'Cancel'}</span>
          </button>
        </div>

        {challengeUrl ? (
          <iframe
            ref={iframeRef}
            src={challengeUrl}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            title="Turnstile Verification"
            style={{
              width: '100%',
              height: 220,
              border: 0,
              borderRadius: 10,
              background: 'var(--nara-subtle)',
            }}
          />
        ) : (
          <div className="nara-msg-error">
            {isZh
              ? '认证服务地址无效，无法加载人机验证。'
              : 'Invalid auth server URL; unable to load verification.'}
          </div>
        )}

        <div
          style={{
            fontSize: 11.5,
            lineHeight: 1.5,
            color: 'var(--nara-fg-muted)',
          }}
        >
          {isZh
            ? '若验证框无法嵌入加载，请确认 auth-server 已为 https://runcindy.com 开启 frame-ancestors 与 postMessage 支持。'
            : 'If the challenge fails to embed, ensure auth-server has frame-ancestors and postMessage enabled for https://runcindy.com.'}
        </div>
      </div>
    </div>
  );
}
