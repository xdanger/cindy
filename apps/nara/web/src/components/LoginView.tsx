import { useEffect, useState } from 'react';
import { Building2, ExternalLink, Globe, Loader2, Mail, ShieldCheck, Smartphone } from 'lucide-react';
import type { ProviderConfig, SocialProvider } from '@cindy/auth-client';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import { REGION_PUBLIC_ENDPOINTS } from '../net/browserAuth';
import type { PendingSsoLogin, SsoDiscovery } from '../types';
import { TurnstileChallengeModal } from './TurnstileChallengeModal';

type LoginTab = 'email' | 'phone' | 'sso';

export function reconcileLoginTab(current: LoginTab, cfg: ProviderConfig): LoginTab {
  if (current === 'sso') return 'sso';
  if (current === 'email' && cfg.email) return 'email';
  if (current === 'phone' && cfg.phone) return 'phone';
  if (cfg.email) return 'email';
  if (cfg.phone) return 'phone';
  return 'sso';
}

const DEFAULT_PROVIDERS: Record<'cn' | 'global', ProviderConfig> = {
  cn: {
    region: 'cn',
    attribution: 'phone',
    email: false,
    phone: true,
    social: ['wechat', 'apple'],
  },
  global: {
    region: 'global',
    attribution: 'email',
    email: true,
    phone: false,
    social: ['google', 'apple'],
  },
};

const SOCIAL_META: Record<SocialProvider, { labelKey: MessageKey; badge: string }> = {
  google: { labelKey: 'login.social.google', badge: 'G' },
  apple: { labelKey: 'login.social.apple', badge: '' },
  wechat: { labelKey: 'login.social.wechat', badge: 'W' },
};

export function LoginView({
  region,
  onRegionChange,
  onAuthenticated,
}: {
  region: 'cn' | 'global';
  onRegionChange: (next: 'cn' | 'global') => Promise<void>;
  onAuthenticated: () => void;
}) {
  const { t, locale } = useI18n();
  const [providers, setProviders] = useState<ProviderConfig>(() => DEFAULT_PROVIDERS[region]);
  const [tab, setTab] = useState<LoginTab>(() => (region === 'cn' ? 'phone' : 'email'));
  const [identifier, setIdentifier] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [loginCode, setLoginCode] = useState('');
  const [org, setOrg] = useState(
    () => localStorage.getItem('nara_last_org') || localStorage.getItem('cindy_wc_last_org') || '',
  );
  const [discovery, setDiscovery] = useState<SsoDiscovery | null>(null);
  const [pending, setPending] = useState<PendingSsoLogin | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [captchaAction, setCaptchaAction] = useState<'email_request_code' | 'phone_request_code' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setProviders(DEFAULT_PROVIDERS[region]);
    setTab((prev) => {
      if (prev === 'sso') return 'sso';
      return region === 'cn' ? 'phone' : 'email';
    });
    void api
      .getProviders()
      .then((cfg) => {
        if (!active) return;
        setProviders(cfg);
        setTab((prev) => reconcileLoginTab(prev, cfg));
      })
      .catch(() => {
        // Keep regional defaults if provider discovery is temporarily unreachable
      });
    return () => {
      active = false;
    };
  }, [region]);

  useEffect(() => {
    if (!pending || pending.status !== 'polling') return;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const next = await api.getSsoStatus(pending.loginId);
        if (!active) return;
        setPending(next);
        if (next.status === 'ok') {
          onAuthenticated();
        } else if (next.status === 'binding_required') {
          setError(next.error || t('login.errBindingRequired'));
        } else if (next.status === 'error' && next.error) {
          setError(next.error);
        }
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    }, 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [pending, onAuthenticated, t]);

  const resetTransient = () => {
    setPending(null);
    setDiscovery(null);
    setError(null);
    setCodeSent(false);
    setLoginCode('');
    setVerifyCode('');
    setCaptchaAction(null);
  };

  const handleSwitchRegion = async (next: 'cn' | 'global') => {
    if (next === region || busy) return;
    setBusy(true);
    resetTransient();
    try {
      await onRegionChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartSocial = async (provider: SocialProvider) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setPending(null);
    setDiscovery(null);
    try {
      const started = await api.startSocial(provider);
      setPending(started);
      if (started.authorizeUrl) {
        window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const sendCodeWithOptionalCaptcha = async (
    kind: 'email' | 'phone',
    captchaToken?: string,
  ) => {
    setBusy(true);
    setError(null);
    setPending(null);
    try {
      await api.requestCode(kind, identifier.trim(), captchaToken);
      setCodeSent(true);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (!captchaToken && (code === 'CAPTCHA_REQUIRED' || code === 'CAPTCHA_INVALID')) {
        setCaptchaAction(kind === 'email' ? 'email_request_code' : 'phone_request_code');
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestCode = async () => {
    const kind = tab === 'phone' ? 'phone' : 'email';
    if (!identifier.trim()) {
      setError(kind === 'email' ? t('login.errEnterEmail') : t('login.errEnterPhone'));
      return;
    }
    const action = kind === 'email' ? 'email_request_code' : 'phone_request_code';
    const requiresCaptcha = providers.captcha?.requiredFor.includes(action) ?? false;
    if (requiresCaptcha) {
      setError(null);
      setCaptchaAction(action);
      return;
    }
    await sendCodeWithOptionalCaptcha(kind);
  };

  const handleVerifyLoginCode = async () => {
    const kind = tab === 'phone' ? 'phone' : 'email';
    if (!identifier.trim() || !loginCode.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.verifyCode(kind, identifier.trim(), loginCode.trim());
      setPending(next);
      if (next.status === 'ok') onAuthenticated();
      else if (next.error) setError(next.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDiscover = async () => {
    const trimmed = org.trim();
    if (!trimmed) {
      setError(t('login.errEnterOrg'));
      return;
    }
    localStorage.setItem('nara_last_org', trimmed);
    setBusy(true);
    setError(null);
    setPending(null);
    try {
      const res = await api.discoverSso(trimmed);
      setDiscovery(res);
      if (res.connections.length === 1) {
        const started = await api.startSso(trimmed, res.connections[0]!.connectionId);
        setPending(started);
        if (started.authorizeUrl) {
          window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartConnection = async (connectionId: string) => {
    setBusy(true);
    setError(null);
    setPending(null);
    try {
      const started = await api.startSso(org.trim(), connectionId);
      setPending(started);
      if (started.authorizeUrl) {
        window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectAccount = async (accountId: string) => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.selectSsoAccount(pending.loginId, accountId);
      setPending(next);
      if (next.status === 'ok') onAuthenticated();
      else if (next.status === 'binding_required') {
        setError(next.error || t('login.errBindingRequired'));
      } else if (next.error) {
        setError(next.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerifySsoCode = async () => {
    if (!pending || !verifyCode.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.verifySsoCode(pending.loginId, verifyCode.trim());
      setPending(next);
      if (next.status === 'ok') onAuthenticated();
      else if (next.status === 'binding_required') {
        setError(next.error || t('login.errBindingRequired'));
      } else if (next.error) {
        setError(next.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const visibleTabs: Array<{ id: LoginTab; label: string; icon: typeof Mail }> = [];
  if (providers.email) visibleTabs.push({ id: 'email', label: t('login.tab.email'), icon: Mail });
  if (providers.phone) visibleTabs.push({ id: 'phone', label: t('login.tab.phone'), icon: Smartphone });
  visibleTabs.push({ id: 'sso', label: t('login.tab.sso'), icon: Building2 });

  const socialOrder: SocialProvider[] =
    region === 'global'
      ? (['google', 'apple', 'wechat'] as const).filter((p) => providers.social.includes(p))
      : (['wechat', 'apple', 'google'] as const).filter((p) => providers.social.includes(p));

  const authBaseUrl = REGION_PUBLIC_ENDPOINTS[region].authApiBaseUrl;

  return (
    <div className="nara-login-shell">
      <div className="nara-login-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
          <div>
            <div className="nara-page-kicker">{t('login.kicker')}</div>
            <h1>{t('login.title')}</h1>
          </div>
          <div style={{ display: 'inline-flex', gap: 4, background: 'var(--nara-subtle)', padding: 3, borderRadius: 8 }}>
            <button
              type="button"
              className={region === 'cn' ? 'nara-btn-primary' : 'nara-btn-secondary'}
              style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
              onClick={() => void handleSwitchRegion('cn')}
              disabled={busy}
            >
              {t('login.regionCn')}
            </button>
            <button
              type="button"
              className={region === 'global' ? 'nara-btn-primary' : 'nara-btn-secondary'}
              style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
              onClick={() => void handleSwitchRegion('global')}
              disabled={busy}
            >
              <Globe size={11} />
              <span>{t('login.regionGlobal')}</span>
            </button>
          </div>
        </div>

        <p className="nara-page-sub" style={{ marginTop: -6 }}>
          {t('login.subtitle')}
        </p>

        {socialOrder.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              {socialOrder.map((provider) => {
                const meta = SOCIAL_META[provider];
                return (
                  <button
                    key={provider}
                    type="button"
                    className="nara-btn-secondary"
                    style={{ flex: 1, height: 38, justifyContent: 'center', fontWeight: 500 }}
                    onClick={() => void handleStartSocial(provider)}
                    disabled={busy}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: 18,
                        height: 18,
                        borderRadius: 4,
                        background: 'var(--nara-subtle)',
                        fontSize: 12,
                        fontWeight: 700,
                      }}
                    >
                      {meta.badge}
                    </span>
                    <span>{t(meta.labelKey)}</span>
                  </button>
                );
              })}
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 11.5,
                color: 'var(--nara-fg-muted)',
              }}
            >
              <span style={{ flex: 1, height: 1, background: 'var(--nara-border)' }} />
              <span>{t('login.orDivider')}</span>
              <span style={{ flex: 1, height: 1, background: 'var(--nara-border)' }} />
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: 6 }}>
          {visibleTabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={tab === id ? 'nara-btn-primary' : 'nara-btn-secondary'}
              style={{ flex: 1, height: 32, justifyContent: 'center', fontSize: 12.5 }}
              onClick={() => {
                setTab(id);
                resetTransient();
              }}
              disabled={busy}
            >
              <Icon size={13} />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {(tab === 'email' || tab === 'phone') && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }} htmlFor="nara-identifier">
              {tab === 'email' ? t('login.emailLabel') : t('login.phoneLabel')}
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="nara-identifier"
                className="nara-input"
                type={tab === 'email' ? 'email' : 'tel'}
                placeholder={tab === 'email' ? t('login.emailPlaceholder') : t('login.phonePlaceholder')}
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !codeSent) void handleRequestCode();
                }}
                disabled={busy}
              />
              <button
                type="button"
                className="nara-btn-secondary"
                style={{ height: 36, flexShrink: 0 }}
                onClick={() => void handleRequestCode()}
                disabled={busy}
              >
                {busy && !codeSent ? (
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={14} />
                  </span>
                ) : codeSent ? (
                  t('login.resendCode')
                ) : (
                  t('login.sendCode')
                )}
              </button>
            </div>

            {codeSent && (
              <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                <input
                  className="nara-input"
                  placeholder={t('login.codePlaceholder')}
                  value={loginCode}
                  onChange={(e) => setLoginCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleVerifyLoginCode();
                  }}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="nara-btn-primary"
                  style={{ height: 36, flexShrink: 0 }}
                  onClick={() => void handleVerifyLoginCode()}
                  disabled={busy || !loginCode.trim()}
                >
                  {busy ? (
                    <span className="nara-spin" aria-hidden="true">
                      <Loader2 size={14} />
                    </span>
                  ) : (
                    t('login.signIn')
                  )}
                </button>
              </div>
            )}
          </div>
        )}

        {tab === 'sso' && (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }} htmlFor="nara-org">
                {t('login.ssoOrgLabel')}
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  id="nara-org"
                  className="nara-input"
                  placeholder={t('login.ssoOrgPlaceholder')}
                  value={org}
                  onChange={(e) => setOrg(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleDiscover();
                  }}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="nara-btn-primary"
                  style={{ height: 36, flexShrink: 0 }}
                  onClick={() => void handleDiscover()}
                  disabled={busy}
                >
                  {busy ? (
                    <span className="nara-spin" aria-hidden="true">
                      <Loader2 size={14} />
                    </span>
                  ) : (
                    t('login.continue')
                  )}
                </button>
              </div>
            </div>

            {discovery && discovery.connections.length > 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }}>
                  {t('login.ssoChooseMethod', { org: discovery.orgName })}
                </div>
                {discovery.connections.map((conn) => (
                  <button
                    key={conn.connectionId}
                    type="button"
                    className="nara-btn-secondary"
                    style={{ justifyContent: 'space-between', height: 36 }}
                    onClick={() => void handleStartConnection(conn.connectionId)}
                    disabled={busy}
                  >
                    <span>{conn.connectionName}</span>
                    <span style={{ fontSize: 11.5, color: 'var(--nara-fg-muted)' }}>{conn.protocol || 'SSO'}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {pending?.status === 'polling' && pending.authorizeUrl && (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 10,
              border: '1px solid var(--nara-border)',
              background: 'var(--nara-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              fontSize: 13,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={14} />
              </span>
              <span>{t('login.ssoWaiting', { org: pending.orgName ?? '' })}</span>
            </div>
            <a
              href={pending.authorizeUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="nara-btn-primary"
              style={{ textDecoration: 'none', justifyContent: 'center' }}
            >
              <ExternalLink size={13} />
              <span>{t('login.ssoOpenPage', { org: pending.orgName ?? '' })}</span>
            </a>
          </div>
        )}

        {pending?.status === 'select_account' && pending.accounts && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 12.5, fontWeight: 500 }}>{t('login.selectAccount')}</div>
            {pending.accounts.map((acc) => (
              <button
                key={acc.id}
                type="button"
                className="nara-btn-secondary"
                style={{ justifyContent: 'space-between', height: 36 }}
                onClick={() => void handleSelectAccount(acc.id)}
                disabled={busy}
              >
                <span>{acc.displayName}</span>
                <span style={{ fontSize: 11.5, color: 'var(--nara-fg-muted)' }}>
                  {acc.orgName || acc.kind || ''}
                </span>
              </button>
            ))}
          </div>
        )}

        {pending?.status === 'sso_verification_required' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12.5 }}>
              {t('login.secondaryVerify', {
                channel: pending.verificationChannel ?? '',
                target: pending.verificationTarget ?? '',
              })}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="nara-input"
                placeholder={t('login.verifyCodePlaceholder')}
                value={verifyCode}
                onChange={(e) => setVerifyCode(e.target.value)}
              />
              <button
                type="button"
                className="nara-btn-secondary"
                style={{ height: 36, flexShrink: 0 }}
                onClick={() => void api.requestSsoCode(pending.loginId)}
              >
                {t('login.sendCode')}
              </button>
              <button
                type="button"
                className="nara-btn-primary"
                style={{ height: 36, flexShrink: 0 }}
                onClick={() => void handleVerifySsoCode()}
                disabled={busy}
              >
                {t('login.confirm')}
              </button>
            </div>
          </div>
        )}

        {error ? (
          <div className="nara-msg-error" role="alert">
            {error}
          </div>
        ) : pending?.status === 'binding_required' ? (
          <div className="nara-msg-error" role="alert">
            {pending.error || t('login.errBindingRequired')}
          </div>
        ) : null}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11.5,
            color: 'var(--nara-fg-muted)',
            paddingTop: 4,
            borderTop: '1px solid var(--nara-border)',
          }}
        >
          <ShieldCheck size={13} />
          <span>{t('login.e2eeFooter')}</span>
        </div>
      </div>

      <TurnstileChallengeModal
        open={captchaAction !== null}
        authBaseUrl={authBaseUrl}
        action={captchaAction ?? 'email_request_code'}
        locale={locale}
        onToken={(token) => {
          const kind = captchaAction === 'phone_request_code' ? 'phone' : 'email';
          setCaptchaAction(null);
          void sendCodeWithOptionalCaptcha(kind, token);
        }}
        onError={(code) => {
          setCaptchaAction(null);
          setError(t('login.errCaptcha', { code }));
        }}
        onCancel={() => setCaptchaAction(null)}
      />
    </div>
  );
}
