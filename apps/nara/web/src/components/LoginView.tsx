import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Building2, ExternalLink, Globe, Info, Loader2, Mail, ShieldCheck, Smartphone } from 'lucide-react';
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

const SOCIAL_LABEL_KEYS: Record<SocialProvider, MessageKey> = {
  google: 'login.social.google',
  apple: 'login.social.apple',
  wechat: 'login.social.wechat',
};

function SocialProviderIcon({ provider }: { provider: SocialProvider }) {
  if (provider === 'wechat') {
    return (
      <span className="nara-login-social-icon" aria-hidden="true">
        <svg width="18" height="18" viewBox="4 6 40 36" fill="none">
          <path
            d="M39.0664 35.6885C41.4488 33.9711 43 31.4421 43 28.6088C43 23.4566 37.8195 19.3116 31.5035 19.3116C25.1875 19.3116 20.1109 23.4566 20.1109 28.6088C20.1109 33.761 25.1875 37.9132 31.5035 37.9132C32.8469 37.9132 34.0938 37.7103 35.2293 37.4059C35.6449 37.3045 36.0605 37.4059 36.1645 37.5074L38.7547 38.9204C39.0664 39.1233 39.3781 38.9204 39.2742 38.5146L38.6508 36.29C38.6508 35.9929 38.8586 35.79 39.0664 35.6885ZM27.6738 27.0943C26.8426 27.3117 25.9965 26.8262 25.7738 26.0146C25.5512 25.203 26.0484 24.3769 26.8797 24.1595C27.1395 24.0943 27.4141 24.0943 27.6738 24.1595C28.5051 24.3769 28.9949 25.203 28.7797 26.0146C28.6387 26.5435 28.2156 26.9566 27.6738 27.0943ZM35.3406 27.0943C34.5094 27.3117 33.6633 26.8262 33.4406 26.0146C33.218 25.203 33.7152 24.3769 34.5465 24.1595C34.8062 24.0943 35.0809 24.0943 35.3406 24.1595C36.1719 24.3769 36.6617 25.203 36.4465 26.0146C36.298 26.5435 35.875 26.9566 35.3406 27.0943ZM18.6711 9C11.1082 9 5 14.0507 5 20.2174C5 23.5508 6.75898 26.587 9.66094 28.6088C9.97266 28.8117 10.1805 29.116 10.0766 29.6233L9.34922 32.0508C9.24531 32.5581 9.66094 32.761 9.97266 32.6595L13.0824 30.9421C13.3941 30.7392 13.8098 30.6378 14.218 30.7392C16.9121 31.5508 19.1906 31.3479 19.4949 31.3479C17.0086 22.8551 25.6031 18 32.2309 18.4058C31.1992 13.1449 25.4992 9 18.6711 9ZM14.1141 18.3986C13.1121 18.6305 12.1102 18.029 11.8652 17.058C11.6203 16.087 12.2438 15.1015 13.2383 14.8623C13.5277 14.7971 13.8246 14.7971 14.1141 14.8623C15.116 15.0942 15.732 16.0797 15.4871 17.058C15.3238 17.7247 14.7895 18.2392 14.1141 18.3986ZM23.3246 18.3986C22.3227 18.6305 21.3207 18.029 21.0758 17.058C20.8309 16.087 21.4543 15.1015 22.4488 14.8623C22.7383 14.7971 23.0352 14.7971 23.3246 14.8623C24.3266 15.0942 24.9426 16.0797 24.6977 17.058C24.5418 17.7247 24.0074 18.2392 23.3246 18.3986Z"
            fill="currentColor"
          />
        </svg>
      </span>
    );
  }

  if (provider === 'apple') {
    return (
      <span className="nara-login-social-icon" aria-hidden="true">
        <svg width="17" height="17" viewBox="15.7 13.2 24.6 24.6" fill="none">
          <path
            d="M28.2226562,20.3846154 C29.0546875,20.3846154 30.0976562,19.8048315 30.71875,19.0317864 C31.28125,18.3312142 31.6914062,17.352829 31.6914062,16.3744437 C31.6914062,16.2415766 31.6796875,16.1087095 31.65625,16 C30.7304687,16.0362365 29.6171875,16.640178 28.9492187,17.4494596 C28.421875,18.06548 27.9414062,19.0317864 27.9414062,20.0222505 C27.9414062,20.1671964 27.9648438,20.3121424 27.9765625,20.3604577 C28.0351562,20.3725366 28.1289062,20.3846154 28.2226562,20.3846154 Z M25.2929688,35 C26.4296875,35 26.9335938,34.214876 28.3515625,34.214876 C29.7929688,34.214876 30.109375,34.9758423 31.375,34.9758423 C32.6171875,34.9758423 33.4492188,33.792117 34.234375,32.6325493 C35.1132812,31.3038779 35.4765625,29.9993643 35.5,29.9389701 C35.4179688,29.9148125 33.0390625,28.9122695 33.0390625,26.0979021 C33.0390625,23.6579784 34.9140625,22.5588048 35.0195312,22.474253 C33.7773438,20.6382708 31.890625,20.5899555 31.375,20.5899555 C29.9804688,20.5899555 28.84375,21.4596313 28.1289062,21.4596313 C27.3554688,21.4596313 26.3359375,20.6382708 25.1289062,20.6382708 C22.8320312,20.6382708 20.5,22.5950413 20.5,26.2911634 C20.5,28.5861411 21.3671875,31.013986 22.4335938,32.5842339 C23.3476562,33.9129053 24.1445312,35 25.2929688,35 Z"
            fill="currentColor"
          />
        </svg>
      </span>
    );
  }

  return (
    <span className="nara-login-social-icon" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
        <path
          d="M21.35 11.1H12v2.98h5.36c-.23 1.48-1.68 4.34-5.36 4.34-3.23 0-5.86-2.67-5.86-5.96S8.77 6.5 12 6.5c1.84 0 3.07.78 3.77 1.46l2.57-2.48C16.69 3.94 14.56 3 12 3 7.03 3 3 7.03 3 12s4.03 9 9 9c5.2 0 8.64-3.65 8.64-8.8 0-.59-.06-1.04-.14-1.5z"
          fill="currentColor"
        />
      </svg>
    </span>
  );
}

export function LoginView({
  region,
  onRegionChange,
  onAuthenticated,
}: {
  region: 'cn' | 'global';
  onRegionChange: (next: 'cn' | 'global', opts?: { skipSessionRestore?: boolean }) => Promise<void>;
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
  const [regionNotice, setRegionNotice] = useState<{ orgName: string; region: 'cn' | 'global' } | null>(null);
  const [pending, setPending] = useState<PendingSsoLogin | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [captchaAction, setCaptchaAction] = useState<'email_request_code' | 'phone_request_code' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cnTabRef = useRef<HTMLButtonElement | null>(null);
  const globalTabRef = useRef<HTMLButtonElement | null>(null);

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
    setRegionNotice(null);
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

  const handleRegionTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (busy) return;
    let next: 'cn' | 'global' | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      next = region === 'global' ? 'cn' : 'global';
    } else if (e.key === 'Home') {
      next = 'global';
    } else if (e.key === 'End') {
      next = 'cn';
    }
    if (!next) return;
    e.preventDefault();
    (next === 'global' ? globalTabRef.current : cnTabRef.current)?.focus();
    void handleSwitchRegion(next);
  };

  const handleStartSocial = async (provider: SocialProvider) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setRegionNotice(null);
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
    setRegionNotice(null);
    setPending(null);
    setDiscovery(null);
    try {
      const res = await api.discoverSso(trimmed);
      if (res.region && res.region !== region) {
        await onRegionChange(res.region, { skipSessionRestore: true });
        setRegionNotice({ orgName: res.orgName, region: res.region });
      }
      setDiscovery(res);
      if (res.connections.length === 1) {
        const started = await api.startSso(trimmed, res.connections[0]!.connectionId, res);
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
      const started = await api.startSso(
        org.trim(),
        connectionId,
        discovery && discovery.region === region ? discovery : undefined,
      );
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
        <div className="nara-login-header">
          <div className="nara-page-kicker">{t('login.kicker')}</div>
          <h1>{t('login.title')}</h1>
        </div>

        <div className="nara-login-methods">
          <div className="nara-login-region-tabs" role="tablist" aria-label={t('login.regionTabsAria')}>
            <button
              ref={globalTabRef}
              id="nara-login-tab-global"
              type="button"
              role="tab"
              tabIndex={region === 'global' ? 0 : -1}
              aria-selected={region === 'global'}
              aria-controls="nara-login-tabpanel"
              aria-disabled={busy || undefined}
              className={`nara-login-region-tab ${region === 'global' ? 'active' : ''}`}
              onClick={() => void handleSwitchRegion('global')}
              onKeyDown={handleRegionTabKeyDown}
            >
              <Globe size={13} aria-hidden="true" />
              <span>{t('login.regionGlobal')}</span>
            </button>
            <button
              ref={cnTabRef}
              id="nara-login-tab-cn"
              type="button"
              role="tab"
              tabIndex={region === 'cn' ? 0 : -1}
              aria-selected={region === 'cn'}
              aria-controls="nara-login-tabpanel"
              aria-disabled={busy || undefined}
              className={`nara-login-region-tab ${region === 'cn' ? 'active' : ''}`}
              onClick={() => void handleSwitchRegion('cn')}
              onKeyDown={handleRegionTabKeyDown}
            >
              <span>{t('login.regionCn')}</span>
            </button>
          </div>

          <div
            id="nara-login-tabpanel"
            className="nara-login-panel"
            role="tabpanel"
            aria-labelledby={region === 'cn' ? 'nara-login-tab-cn' : 'nara-login-tab-global'}
          >
            {socialOrder.length > 0 && (
              <div className="nara-login-social-list">
                {socialOrder.map((provider) => (
                  <button
                    key={provider}
                    type="button"
                    className="nara-btn-secondary nara-login-social-btn"
                    onClick={() => void handleStartSocial(provider)}
                    disabled={busy}
                  >
                    <SocialProviderIcon provider={provider} />
                    <span>{t(SOCIAL_LABEL_KEYS[provider])}</span>
                  </button>
                ))}
              </div>
            )}

            {socialOrder.length > 0 && (
              <div className="nara-login-divider">
                <span className="nara-login-divider-line" />
                <span>{t('login.orDivider')}</span>
                <span className="nara-login-divider-line" />
              </div>
            )}

            <div className="nara-login-method-tabs">
              {visibleTabs.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={tab === id}
                  className={`nara-login-method-tab ${tab === id ? 'active' : ''}`}
                  onClick={() => {
                    setTab(id);
                    resetTransient();
                  }}
                  disabled={busy}
                >
                  <Icon size={13} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {(tab === 'email' || tab === 'phone') && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <label style={{ fontSize: '0.75rem', color: 'var(--nara-fg-muted)' }} htmlFor="nara-identifier">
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
                  <label style={{ fontSize: '0.75rem', color: 'var(--nara-fg-muted)' }} htmlFor="nara-org">
                    {t('login.ssoOrgLabel')}
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      id="nara-org"
                      className="nara-input"
                      placeholder={t('login.ssoOrgPlaceholder')}
                      value={org}
                      onChange={(e) => {
                        setOrg(e.target.value);
                        if (discovery) setDiscovery(null);
                      }}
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

                {regionNotice && (
                  <div className="nara-login-notice" role="status" aria-live="polite">
                    <Info size={14} className="nara-login-notice-icon" aria-hidden="true" />
                    <span>
                      {t('login.ssoRegionSwitched', {
                        org: regionNotice.orgName,
                        region: t(regionNotice.region === 'cn' ? 'login.regionCn' : 'login.regionGlobal'),
                      })}
                    </span>
                  </div>
                )}

                {discovery && discovery.connections.length > 1 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ fontSize: '0.75rem', color: 'var(--nara-fg-muted)' }}>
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
                        <span style={{ fontSize: '0.71875rem', color: 'var(--nara-fg-muted)' }}>{conn.protocol || 'SSO'}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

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
              fontSize: '0.8125rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={14} />
              </span>
              <span>
                {pending.orgName
                  ? t('login.ssoWaiting', { org: pending.orgName })
                  : t('login.ssoWaitingGeneric')}
              </span>
            </div>
            <a
              href={pending.authorizeUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="nara-btn-primary"
              style={{ textDecoration: 'none', justifyContent: 'center' }}
            >
              <ExternalLink size={13} />
              <span>
                {pending.orgName
                  ? t('login.ssoOpenPage', { org: pending.orgName })
                  : t('login.ssoOpenPageGeneric')}
              </span>
            </a>
          </div>
        )}

        {pending?.status === 'select_account' && pending.accounts && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: '0.78125rem', fontWeight: 500 }}>{t('login.selectAccount')}</div>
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
                <span style={{ fontSize: '0.71875rem', color: 'var(--nara-fg-muted)' }}>
                  {acc.orgName ||
                    (acc.kind === 'personal'
                      ? t('login.accountKind.personal')
                      : acc.kind === 'org'
                        ? t('login.accountKind.org')
                        : acc.kind || '')}
                </span>
              </button>
            ))}
          </div>
        )}

        {pending?.status === 'sso_verification_required' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: '0.78125rem' }}>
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

        <div className="nara-login-footer">
          <ShieldCheck size={13} className="nara-login-footer-icon" aria-hidden="true" />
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
