import { useEffect, useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { api } from '../api';
import type { PendingSsoLogin, SsoDiscovery } from '../types';

export function LoginView({
  region,
  onAuthenticated,
}: {
  region: 'cn' | 'global';
  onAuthenticated: () => void;
}) {
  const [org, setOrg] = useState(() => localStorage.getItem('nara_last_org') || localStorage.getItem('cindy_wc_last_org') || '');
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

  const handleVerifyCode = async () => {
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
        <div>
          <div className="nara-page-kicker">Nara · {region.toUpperCase()}</div>
          <h1>登录 Cindy 账号</h1>
          <p className="nara-page-sub">
            通过企业 SSO 加入同账号 Agent-Net 加密网络，统一访问所有在线 Runner 上的对话。
          </p>
        </div>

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

        {pending?.status === 'polling' && (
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
              <span>等待浏览器完成 {pending.orgName} SSO 授权…</span>
            </div>
            <a
              href={pending.authorizeUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="nara-btn-secondary"
              style={{ textDecoration: 'none', justifyContent: 'center' }}
            >
              <ExternalLink size={13} />
              <span>在当前浏览器打开授权页</span>
            </a>
          </div>
        )}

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
                onClick={() => void handleVerifyCode()}
                disabled={busy}
              >
                确认
              </button>
            </div>
          </div>
        )}

        {error && <div className="nara-msg-error">{error}</div>}
      </div>
    </div>
  );
}
