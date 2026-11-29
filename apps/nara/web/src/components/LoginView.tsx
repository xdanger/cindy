import { useEffect, useState } from 'react';
import { ExternalLink, Globe, Loader2, Mail, ShieldCheck, Smartphone, Building2 } from 'lucide-react';
import { api } from '../api';
import type { PendingSsoLogin, SsoDiscovery } from '../types';

type LoginTab = 'email' | 'phone' | 'sso';

export function LoginView({
  region,
  onRegionChange,
  onAuthenticated,
}: {
  region: 'cn' | 'global';
  onRegionChange: (next: 'cn' | 'global') => Promise<void>;
  onAuthenticated: () => void;
}) {
  const [tab, setTab] = useState<LoginTab>(() => (region === 'cn' ? 'sso' : 'email'));
  const [identifier, setIdentifier] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [loginCode, setLoginCode] = useState('');
  const [org, setOrg] = useState(
    () => localStorage.getItem('nara_last_org') || localStorage.getItem('cindy_wc_last_org') || '',
  );
  const [discovery, setDiscovery] = useState<SsoDiscovery | null>(null);
  const [pending, setPending] = useState<PendingSsoLogin | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  const handleRequestCode = async () => {
    const kind = tab === 'phone' ? 'phone' : 'email';
    if (!identifier.trim()) {
      setError(kind === 'email' ? '请输入邮箱地址' : '请输入手机号');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.requestCode(kind, identifier.trim());
      setCodeSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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
    try {
      const res = await api.discoverSso(trimmed);
      setDiscovery(res);
      if (res.connections.length === 1) {
        const started = await api.startSso(trimmed, res.connections[0]!.connectionId);
        setPending(started);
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
    try {
      const started = await api.startSso(org.trim(), connectionId);
      setPending(started);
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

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

        {/* Login method tabs */}
        <div style={{ display: 'flex', gap: 6 }}>
          {(
            [
              { id: 'email', label: '邮箱', icon: Mail },
              { id: 'phone', label: '手机', icon: Smartphone },
              { id: 'sso', label: '企业 SSO', icon: Building2 },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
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
                  <span>等待完成 {pending.orgName} SSO 授权…</span>
                </div>
                <a
                  href={pending.authorizeUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="nara-btn-primary"
                  style={{ textDecoration: 'none', justifyContent: 'center' }}
                >
                  <ExternalLink size={13} />
                  <span>前往 {pending.orgName} 完成授权</span>
                </a>
              </div>
            )}
          </>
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

        {error && <div className="nara-msg-error">{error}</div>}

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
    </div>
  );
}
