import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  AuthApiError,
  CindyAuthClient,
  parseAuthSessionRecord,
  type AuthFetch,
  type AuthMembership,
  type LoginOutcome,
  type SsoOrgDiscovery,
} from '@cindy/auth-client';
import { hostOutbound } from '../../apps/host/src/outbound.mjs';
import { readSessionDeviceId, serializeHostSession } from '../../apps/host/src/auth/device-identity.mjs';
import {
  createDesktopPollCredentials,
  runHostedCallbackPolling,
} from '../../apps/desktop/src/main/authHostedCallback.ts';
import { getControllerCredentialStore, type WebControllerConfig } from './config.ts';

const SESSION_CREDENTIAL_KEY = 'web-controller-auth-session';
const BROWSER_AUTH_TIMEOUT_MS = 5 * 60_000;

export interface AuthStateSnapshot {
  authenticated: boolean;
  region: 'cn' | 'global';
  deviceId: string;
  deviceName: string;
  user: {
    id: string;
    displayName: string;
    email: string | null;
    kind: 'personal' | 'org';
    orgId: string | null;
    orgName: string | null;
    role: string;
  } | null;
  error: string | null;
}

export interface PendingSsoLoginView {
  loginId: string;
  org: string;
  orgName: string;
  connectionId: string;
  connectionName: string;
  authorizeUrl: string;
  status: 'polling' | 'select_account' | 'sso_verification_required' | 'binding_required' | 'ok' | 'error';
  error?: string;
  accounts?: Array<{ id: string; displayName: string; orgName?: string | null; kind?: string }>;
  verificationTarget?: string;
  verificationChannel?: string;
  bindType?: string;
}

interface PendingSsoLoginInternal {
  view: PendingSsoLoginView;
  abort: AbortController;
  loginTicket?: string;
  verificationTicket?: string;
}

function createAuthFetch(): AuthFetch {
  return async (input, init) => {
    const response = await hostOutbound.outboundFetch(input, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
    });
    return {
      ok: response.ok,
      status: response.status,
      headers: { get: (name: string) => response.headers.get(name) },
      json: () => response.json(),
      text: () => response.text(),
    };
  };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function openSystemBrowser(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function projectUser(membership: AuthMembership | null): AuthStateSnapshot['user'] {
  if (!membership) return null;
  return {
    id: membership.id,
    displayName: membership.displayName,
    email: membership.email,
    kind: membership.kind,
    orgId: membership.orgId,
    orgName: membership.orgName,
    role: membership.role,
  };
}

export class WebControllerAuth {
  private readonly client: CindyAuthClient;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private membership: AuthMembership | null = null;
  private lastError: string | null = null;
  private refreshInFlight: Promise<string | null> | null = null;
  private pendingLogins = new Map<string, PendingSsoLoginInternal>();
  private listeners = new Set<(state: AuthStateSnapshot) => void>();

  constructor(private readonly config: WebControllerConfig) {
    this.client = new CindyAuthClient({
      baseUrl: config.endpoints.authApiBaseUrl,
      region: config.region,
      deviceId: config.deviceId,
      clientType: 'desktop',
      locale: 'zh-CN',
      fetch: createAuthFetch(),
    });
  }

  onChange(listener: (state: AuthStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getState();
    for (const listener of [...this.listeners]) {
      try {
        listener(snap);
      } catch {
        // isolate listener errors
      }
    }
  }

  getState(): AuthStateSnapshot {
    return {
      authenticated: Boolean(this.accessToken && this.membership),
      region: this.config.region,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      user: projectUser(this.membership),
      error: this.lastError,
    };
  }

  getUserId(): string | null {
    return this.membership?.id ?? null;
  }

  async getAccessToken(): Promise<string | null> {
    if (this.accessToken) return this.accessToken;
    return this.refreshAccessToken();
  }

  async restoreSession(): Promise<AuthStateSnapshot> {
    try {
      const store = await getControllerCredentialStore(this.config.dataDir);
      const raw = store.read(SESSION_CREDENTIAL_KEY);
      if (!raw) return this.getState();
      const parsed = parseAuthSessionRecord(raw);
      const boundDevice = readSessionDeviceId(raw);
      if (!parsed || parsed.realm !== this.config.region || (boundDevice && boundDevice !== this.config.deviceId)) {
        return this.getState();
      }
      this.refreshToken = parsed.refreshToken;
      await this.refreshAccessToken();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.emit();
    }
    return this.getState();
  }

  async refreshAccessToken(): Promise<string | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    if (!this.refreshToken) return null;
    const tokenToRefresh = this.refreshToken;
    this.refreshInFlight = (async () => {
      try {
        const pair = await this.client.refresh(tokenToRefresh);
        this.accessToken = pair.accessToken;
        this.refreshToken = pair.refreshToken || tokenToRefresh;
        this.membership = pair.membership;
        this.lastError = null;
        await this.persistRefreshToken(this.refreshToken);
        this.emit();
        return this.accessToken;
      } catch (error) {
        if (error instanceof AuthApiError && (error.statusCode === 401 || error.statusCode === 403)) {
          this.accessToken = null;
          this.refreshToken = null;
          this.membership = null;
          await this.clearPersistedSession();
        }
        this.lastError = error instanceof Error ? error.message : String(error);
        this.emit();
        return null;
      } finally {
        this.refreshInFlight = null;
      }
    })();
    return this.refreshInFlight;
  }

  async discoverSso(org: string): Promise<SsoOrgDiscovery> {
    const trimmed = org.trim();
    if (!trimmed) throw new Error('请输入企业标识（组织名、slug 或企业域名）');
    return this.client.discoverSsoOrg(trimmed);
  }

  async startSsoLogin(input: {
    org: string;
    connectionId?: string;
    openBrowser?: boolean;
  }): Promise<PendingSsoLoginView> {
    const discovery = await this.discoverSso(input.org);
    const connection = input.connectionId
      ? discovery.connections.find((c) => c.connectionId === input.connectionId)
      : discovery.connections[0];
    if (!connection) {
      throw new Error(`未找到指定的 SSO 连接（可选：${discovery.connections.map((c) => c.connectionId).join(', ')}）`);
    }

    // Cancel older pending SSO attempts so we don't leak pollers.
    for (const old of this.pendingLogins.values()) {
      old.abort.abort();
    }
    this.pendingLogins.clear();

    const { verifier, challenge } = pkce();
    const { clientState, pollSecret } = createDesktopPollCredentials();
    const authorizeUrl = this.client.buildAuthorizeUrl({
      kind: 'sso',
      providerOrConnectionId: connection.connectionId,
      redirectUri: this.config.endpoints.authDesktopCallbackUrl,
      codeChallenge: challenge,
      state: clientState,
    });

    const loginId = crypto.randomUUID();
    const abort = new AbortController();
    const entry: PendingSsoLoginInternal = {
      view: {
        loginId,
        org: input.org.trim(),
        orgName: discovery.orgName,
        connectionId: connection.connectionId,
        connectionName: connection.connectionName,
        authorizeUrl,
        status: 'polling',
      },
      abort,
    };
    this.pendingLogins.set(loginId, entry);

    if (input.openBrowser !== false) {
      void openSystemBrowser(authorizeUrl).catch(() => undefined);
    }

    void (async () => {
      try {
        const result = await runHostedCallbackPolling({
          poll: () => this.client.pollDesktopAuthorization(pollSecret, { signal: abort.signal }),
          sleep: (ms) =>
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, ms);
              abort.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            }),
          now: Date.now,
          signal: abort.signal,
          timeoutMs: BROWSER_AUTH_TIMEOUT_MS,
        });
        if (abort.signal.aborted) return;
        if ('error' in result) {
          entry.view.status = 'error';
          entry.view.error = `SSO 授权失败：${result.error}`;
          return;
        }
        const outcome = await this.client.exchangeAuthorizationCode(result.code, verifier);
        await this.applyLoginOutcome(entry, outcome);
      } catch (error) {
        if (abort.signal.aborted) return;
        entry.view.status = 'error';
        entry.view.error = error instanceof Error ? error.message : String(error);
      }
    })();

    return { ...entry.view };
  }

  getPendingLogin(loginId: string): PendingSsoLoginView | null {
    const entry = this.pendingLogins.get(loginId);
    return entry ? { ...entry.view } : null;
  }

  async selectAccount(loginId: string, accountId: string): Promise<PendingSsoLoginView> {
    const entry = this.pendingLogins.get(loginId);
    if (!entry || !entry.loginTicket) throw new Error('登录会话已过期，请重新发起 SSO 登录');
    const outcome = await this.client.selectAccount(entry.loginTicket, accountId);
    await this.applyLoginOutcome(entry, outcome);
    return { ...entry.view };
  }

  async requestSsoVerificationCode(loginId: string): Promise<void> {
    const entry = this.pendingLogins.get(loginId);
    if (!entry || !entry.verificationTicket) throw new Error('验证会话已过期，请重新发起 SSO 登录');
    await this.client.requestSsoVerificationCode(entry.verificationTicket);
  }

  async verifySsoCode(loginId: string, code: string): Promise<PendingSsoLoginView> {
    const entry = this.pendingLogins.get(loginId);
    if (!entry || !entry.verificationTicket) throw new Error('验证会话已过期，请重新发起 SSO 登录');
    const outcome = await this.client.verifySsoVerification(entry.verificationTicket, code.trim());
    await this.applyLoginOutcome(entry, outcome);
    return { ...entry.view };
  }

  private async applyLoginOutcome(entry: PendingSsoLoginInternal, outcome: LoginOutcome): Promise<void> {
    if (outcome.status === 'ok') {
      this.accessToken = outcome.accessToken;
      this.refreshToken = outcome.refreshToken;
      this.membership = outcome.membership;
      this.lastError = null;
      await this.persistRefreshToken(outcome.refreshToken);
      entry.view.status = 'ok';
      delete entry.view.error;
      this.emit();
      return;
    }
    if (outcome.status === 'select_account') {
      entry.loginTicket = outcome.loginTicket;
      entry.view.status = 'select_account';
      entry.view.accounts = outcome.accounts.map((acc) => ({
        id: acc.id,
        displayName: acc.displayName,
        orgName: acc.orgName,
        kind: acc.kind,
      }));
      return;
    }
    if (outcome.status === 'sso_verification_required') {
      entry.verificationTicket = outcome.verificationTicket;
      entry.view.status = 'sso_verification_required';
      entry.view.verificationChannel = outcome.channel;
      entry.view.verificationTarget = outcome.targetMasked;
      return;
    }
    if (outcome.status === 'binding_required') {
      entry.view.status = 'binding_required';
      entry.view.bindType = outcome.bindType;
      entry.view.error = `账号需先在 Cindy 桌面端完成 ${outcome.bindType} 绑定`;
      return;
    }
    entry.view.status = 'error';
    entry.view.error = `未支持的登录结果状态：${String((outcome as { status?: unknown }).status)}`;
  }

  async logout(): Promise<void> {
    for (const pending of this.pendingLogins.values()) pending.abort.abort();
    this.pendingLogins.clear();
    const token = this.accessToken;
    this.accessToken = null;
    this.refreshToken = null;
    this.membership = null;
    this.lastError = null;
    await this.clearPersistedSession();
    if (token) {
      await this.client.logout(token).catch(() => undefined);
    }
    this.emit();
  }

  private async persistRefreshToken(refreshToken: string): Promise<void> {
    const store = await getControllerCredentialStore(this.config.dataDir);
    store.write(SESSION_CREDENTIAL_KEY, serializeHostSession(this.config.region, refreshToken, this.config.deviceId));
  }

  private async clearPersistedSession(): Promise<void> {
    try {
      const store = await getControllerCredentialStore(this.config.dataDir);
      store.remove(SESSION_CREDENTIAL_KEY);
    } catch {
      // ignore if store unavailable on logout
    }
  }
}
