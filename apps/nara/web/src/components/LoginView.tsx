import { useEffect, useState } from 'react';
import { Building2, ExternalLink, Globe, Loader2, Mail, ShieldCheck, Smartphone } from 'lucide-react';
import type { ProviderConfig, SocialProvider } from '@cindy/auth-client';
import { api } from '../api';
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

const SOCIAL_META: Record<SocialProvider, { label: string; badge: string }> = {
  google: { label: '使用 Google 登录', badge: 'G' },
  apple: { label: '使用 Apple 登录', badge: '' },
  wechat: { label: '使用微信登录', badge: '微' },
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
          setError(next.error || '该账号尚未绑定 Cindy 账号，请先在 Cindy 桌面端完成绑定后再登录。');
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
  }, [pending, onAuthenticated]);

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
      setError(kind === 'email' ? '请输入邮箱地址' : '请输入手机号');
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
      setError('请输入企业标识（例如 xd 或企业域名）');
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
        setError(next.error || '该账号尚未绑定 Cindy 账号，请先在 Cindy 桌面端完成绑定后再登录。');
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
        setError(next.error || '该账号尚未绑定 Cindy 账号，请先在 Cindy 桌面端完成绑定后再登录。');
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
  if (providers.email) visibleTabs.push({ id: 'email', label: '邮箱', icon: Mail });
  if (providers.phone) visibleTabs.push({ id: 'phone', label: '手机', icon: Smartphone });
  visibleTabs.push({ id: 'sso', label: '企业 SSO', icon: Building2 });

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
            <div className="nara-page-kicker">RunCindy · E2EE Web</div>
            <h1>登录 Cindy 账号</h1>
          </div>
          <div style={{ display: 'inline-flex', gap: 4, background: 'var(--nara-subtle)', padding: 3, borderRadius: 8 }}>
            <button
              type="button"
              className={region === 'cn' ? 'nara-btn-primary' : 'nara-btn-secondary'}
              style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
              onClick={() => void handleSwitchRegion('cn')}
              disabled={busy}
            >
              CN
            </button>
            <button
              type="button"
              className={region === 'global' ? 'nara-btn-primary' : 'nara-btn-secondary'}
              style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
              onClick={() => void handleSwitchRegion('global')}
              disabled={busy}
            >
              <Globe size={11} />
              <span>Global</span>
            </button>
          </div>
        </div>

        <p className="nara-page-sub" style={{ marginTop: -6 }}>
          密钥仅保留在当前浏览器内，通过 WASM 端到端加密直连你账号下运行中的 Cindy 设备。
        </p>

        {/* Social quick sign-in buttons (Google / Apple on Global; WeChat / Apple on CN) */}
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
                    <span>{meta.label}</span>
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
              <span>或使用其他方式</span>
              <span style={{ flex: 1, height: 1, background: 'var(--nara-border)' }} />
            </div>
          </div>
        )}

        {/* Login method tabs */}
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

        {/* Email / Phone verification code login */}
        {(tab === 'email' || tab === 'phone') && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }} htmlFor="nara-identifier">
              {tab === 'email' ? '邮箱地址' : '手机号（含区号或大陆 11 位）'}
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="nara-identifier"
                className="nara-input"
                type={tab === 'email' ? 'email' : 'tel'}
                placeholder={tab === 'email' ? 'you@example.com' : '+8613800138000'}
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
                {busy && !codeSent ? <Loader2 size={14} className="nara-spin" /> : codeSent ? '重发' : '发验证码'}
              </button>
            </div>

            {codeSent && (
              <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                <input
                  className="nara-input"
                  placeholder="输入 6 位验证码"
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
                  {busy ? <Loader2 size={14} className="nara-spin" /> : '登录'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Enterprise SSO login */}
        {tab === 'sso' && (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }} htmlFor="nara-org">
                企业标识（组织名 / slug / 企业域名）
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  id="nara-org"
                  className="nara-input"
                  placeholder="例如 xd 或 company.com"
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
                  {busy ? <Loader2 size={14} className="nara-spin" /> : '继续'}
                </button>
              </div>
            </div>

            {discovery && discovery.connections.length > 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, color: 'var(--nara-fg-muted)' }}>
                  选择 {discovery.orgName} 的登录方式：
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

        {/* Shared polling card for Social & Enterprise SSO hosted callback */}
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
              <Loader2 size={14} className="nara-spin" />
              <span>等待完成 {pending.orgName} 授权…</span>
            </div>
            <a
              href={pending.authorizeUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="nara-btn-primary"
              style={{ textDecoration: 'none', justifyContent: 'center' }}
            >
              <ExternalLink size={13} />
              <span>打开 {pending.orgName} 授权页</span>
            </a>
          </div>
        )}

        {/* Shared post-auth challenges (select_account / secondary verification) */}
        {pending?.status === 'select_account' && pending.accounts && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 12.5, fontWeight: 500 }}>请选择要登录的账号：</div>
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
              需要二次验证（{pending.verificationChannel}：{pending.verificationTarget}）
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="nara-input"
                placeholder="输入验证码"
                value={verifyCode}
                onChange={(e) => setVerifyCode(e.target.value)}
              />
              <button
                type="button"
                className="nara-btn-secondary"
                style={{ height: 36, flexShrink: 0 }}
                onClick={() => void api.requestSsoCode(pending.loginId)}
              >
                发码
              </button>
              <button
                type="button"
                className="nara-btn-primary"
                style={{ height: 36, flexShrink: 0 }}
                onClick={() => void handleVerifySsoCode()}
                disabled={busy}
              >
                确认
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
            {pending.error || '该账号尚未绑定 Cindy 账号，请先在 Cindy 桌面端完成绑定后再登录。'}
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
          <span>零知识端到端加密：服务端不保存密钥，也不解密任何会话内容</span>
        </div>
      </div>

      <TurnstileChallengeModal
        open={captchaAction !== null}
        authBaseUrl={authBaseUrl}
        action={captchaAction ?? 'email_request_code'}
        locale={region === 'cn' ? 'zh-CN' : 'en-US'}
        onToken={(token) => {
          const kind = captchaAction === 'phone_request_code' ? 'phone' : 'email';
          setCaptchaAction(null);
          void sendCodeWithOptionalCaptcha(kind, token);
        }}
        onError={(code) => {
          setCaptchaAction(null);
          setError(`人机验证未完成（${code}），可改用上方 Google / Apple / 微信快捷登录`);
        }}
        onCancel={() => setCaptchaAction(null)}
      />
    </div>
  );
}
