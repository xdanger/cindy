/**
 * Browser-side multi-region (`cn` / `global`) Cindy authentication manager.
 *
 * All credentials (`refreshToken`, `deviceId`) live exclusively in the user's browser;
 * HTTP requests route through the thin stateless Cloudflare Worker `/proxy/{region}/auth`.
 */
import {
  AuthApiError,
  CindyAuthClient,
  type AuthFetch,
  type AuthMembership,
  type AuthRegion,
  type LoginOutcome,
  type ProviderConfig,
  type SocialProvider,
  type SsoOrgDiscovery,
} from '@cindy/auth-client';
import { toBase64Url } from '@cindy/agent-net/portable';
import { SingleFlight } from '../asyncPrimitives';
import { randomBytes, randomUuid, sha256Base64Url } from './browserCrypto';
import { translateRuntime } from '../i18n/runtimeBridge';
import '../modelNameCache';
import { REGION_PUBLIC_ENDPOINTS } from '../regionEndpoints';
import {
  invalidateAccountStores,
  matchesEncodedScopeKey,
  registerAccountStorePrefix,
} from '../scopedStorage';
import '../threadFilters';

registerAccountStorePrefix('nara_default_permission_mode_v1:');
registerAccountStorePrefix('nara_last_model_selection_v2:');
registerAccountStorePrefix('nara_thread_tabs_v2:', (key, scope) =>
  matchesEncodedScopeKey('nara_thread_tabs_v2:', key, scope, true),
);
registerAccountStorePrefix('nara:agent-net-prompt-dismissed:v1:', (key, scope) =>
  matchesEncodedScopeKey('nara:agent-net-prompt-dismissed:v1:', key, scope),
);
registerAccountStorePrefix('nara.pluginDraft.v1:');
registerAccountStorePrefix('nara.pluginOauthIdentity.v1:');
registerAccountStorePrefix('nara.pluginOauthIdentity.v1.', () => false);
registerAccountStorePrefix('nara_provider_usage_v1:');
import type { AuthState, PendingSsoLogin, SsoDiscovery } from '../types';

const STORAGE_DEVICE_ID = 'nara_browser_device_id_v1';
const STORAGE_REGION = 'nara_region_v1';
const STORAGE_SESSION_PREFIX = 'nara_auth_session_v1_';
const BROWSER_AUTH_TIMEOUT_MS = 5 * 60_000;
/**
 * Per-request HTTP timeout for Cindy auth API calls (SSO discovery, token refresh, code exchange).
 * Sized above the 15s desktop default so slow cross-border or satellite Wi-Fi links finish TLS +
 * JSON round-trips instead of failing prematurely, while staying below TabSyncHub's 35s RPC limit.
 */
export const AUTH_REQUEST_TIMEOUT_MS = 25_000;

export { REGION_PUBLIC_ENDPOINTS };

export interface PendingCodeChallenge {
  challengeId: string;
  status: 'select_account' | 'sso_verification_required' | 'binding_required' | 'ok' | 'error';
  error?: string;
  accounts?: Array<{ id: string; displayName: string; orgName?: string | null; kind?: string }>;
  verificationTarget?: string;
  verificationChannel?: string;
  bindType?: string;
}

interface PendingAuthInternal {
  view: PendingSsoLogin;
  abort: AbortController;
  updatedAt: number;
  loginTicket?: string;
  verificationTicket?: string;
}

interface StoredBrowserSession {
  version: 1;
  region: AuthRegion;
  deviceId: string;
  refreshToken: string;
  membership?: AuthMembership;
}

function normalizeAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^https:\/\//i.test(trimmed) ? trimmed : null;
}

function parseStoredMembership(raw: unknown): AuthMembership | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  if (!id) return null;
  const displayName = typeof rec.displayName === 'string' ? rec.displayName : '';
  const kind = rec.kind === 'org' ? 'org' : rec.kind === 'personal' ? 'personal' : null;
  const role =
    rec.role === 'owner' || rec.role === 'admin' || rec.role === 'member' ? rec.role : null;
  if (!kind || !role) return null;
  const hasAvatarUrl =
    'avatarUrl' in rec && (typeof rec.avatarUrl === 'string' || rec.avatarUrl === null);
  return {
    id,
    displayName,
    kind,
    role,
    email: typeof rec.email === 'string' ? rec.email : null,
    orgId: typeof rec.orgId === 'string' ? rec.orgId : null,
    orgName: typeof rec.orgName === 'string' ? rec.orgName : null,
    ...(hasAvatarUrl ? { avatarUrl: normalizeAvatarUrl(rec.avatarUrl) } : {}),
  };
}

function getOrCreateBrowserDeviceId(): string {
  const existing = localStorage.getItem(STORAGE_DEVICE_ID)?.trim();
  if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) return existing;
  const created = randomUuid();
  localStorage.setItem(STORAGE_DEVICE_ID, created);
  return created;
}

export function detectBrowserDeviceName(
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
): string {
  let browser = 'Browser';
  if (/Edg(?:A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/(?:Chrome|CriOS)\//.test(ua) && !/Chromium\//.test(ua)) browser = 'Chrome';
  else if (/(?:Firefox|FxiOS)\//.test(ua)) browser = 'Firefox';
  else if (/Safari\//.test(ua) && !/Chromium\//.test(ua)) browser = 'Safari';

  let os = '';
  if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux/.test(ua)) os = 'Linux';

  return os ? `Cindy Web (${browser} · ${os})` : `Cindy Web (${browser})`;
}

function createBrowserAuthFetch(): AuthFetch {
  return async (input, init) => {
    const response = await fetch(input, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
      credentials: 'same-origin',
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

function projectUser(membership: AuthMembership | null): AuthState['user'] {
  if (!membership) return null;
  return {
    id: membership.id,
    displayName: membership.displayName,
    avatarUrl: normalizeAvatarUrl(membership.avatarUrl),
    email: membership.email,
    kind: membership.kind,
    orgId: membership.orgId,
    orgName: membership.orgName,
    role: membership.role,
  };
}

function readStoredSession(region: AuthRegion, deviceId: string): StoredBrowserSession | null {
  const raw = localStorage.getItem(STORAGE_SESSION_PREFIX + region);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredBrowserSession>;
    if (
      parsed?.version !== 1 ||
      parsed.region !== region ||
      parsed.deviceId !== deviceId ||
      typeof parsed.refreshToken !== 'string' ||
      !parsed.refreshToken
    ) {
      return null;
    }
    const membership = parseStoredMembership(parsed.membership);
    return {
      version: 1,
      region,
      deviceId,
      refreshToken: parsed.refreshToken,
      ...(membership ? { membership } : {}),
    };
  } catch {
    return null;
  }
}

function hasExplicitStoredRegion(): boolean {
  const saved = localStorage.getItem(STORAGE_REGION);
  return saved === 'global' || saved === 'cn';
}

function isSsoOrgNotFoundError(error: unknown): boolean {
  return (
    error instanceof AuthApiError &&
    (error.code === 'ORG_SSO_NOT_FOUND' || error.code === 'ORG_NOT_FOUND')
  );
}

function getLegacyLocaleRegion(): AuthRegion {
  const lang = typeof navigator !== 'undefined' ? navigator.language.toLowerCase() : '';
  return lang.startsWith('zh') ? 'cn' : 'global';
}

function readInitialRegionState(deviceId: string): {
  region: AuthRegion;
  skipImplicitAutoRestore: boolean;
} {
  const saved = localStorage.getItem(STORAGE_REGION);
  if (saved === 'global' || saved === 'cn') {
    return { region: saved, skipImplicitAutoRestore: false };
  }
  const legacyRegion = getLegacyLocaleRegion();
  if (readStoredSession(legacyRegion, deviceId) !== null) {
    return { region: legacyRegion, skipImplicitAutoRestore: false };
  }
  // Default unauthenticated startup to Global, but never auto-restore a dormant
  // Global session that the previous locale-based client would not have selected.
  const hasDormantGlobalSession =
    legacyRegion !== 'global' && readStoredSession('global', deviceId) !== null;
  return { region: 'global', skipImplicitAutoRestore: hasDormantGlobalSession };
}

export class BrowserAuth {
  private region: AuthRegion;
  private skipImplicitAutoRestore: boolean;
  readonly deviceId: string;
  readonly deviceName: string;
  private client: CindyAuthClient;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private membership: AuthMembership | null = null;
  private hydratedFromCacheOnly = false;
  private refreshRetryAfterAt = 0;
  private lastError: string | null = null;
  private readonly refreshFlight = new SingleFlight<string, string | null>();
  private sessionGeneration = 0;
  private pendingLogins = new Map<string, PendingAuthInternal>();
  private listeners = new Set<(state: AuthState) => void>();

  constructor() {
    this.deviceId = getOrCreateBrowserDeviceId();
    const initial = readInitialRegionState(this.deviceId);
    this.region = initial.region;
    this.skipImplicitAutoRestore = initial.skipImplicitAutoRestore;
    this.deviceName = detectBrowserDeviceName();
    this.client = this.buildClient(this.region);
  }

  private buildClient(region: AuthRegion, locale?: string): CindyAuthClient {
    const baseUrl = `${window.location.origin}/proxy/${region}/auth`;
    return new CindyAuthClient({
      baseUrl,
      region,
      deviceId: this.deviceId,
      clientType: 'desktop',
      locale: locale ?? (region === 'cn' ? 'zh-CN' : 'en-US'),
      timeoutMs: AUTH_REQUEST_TIMEOUT_MS,
      fetch: createBrowserAuthFetch(),
    });
  }

  onChange(listener: (state: AuthState) => void): () => void {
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
        // isolate listener failures
      }
    }
  }

  getRegion(): AuthRegion {
    return this.region;
  }

  getPublicEndpoints() {
    return REGION_PUBLIC_ENDPOINTS[this.region];
  }

  /**
   * Synchronizes this instance's region from `localStorage` without clearing persisted
   * credentials (used before a Follower promoted to Leader restores the shared session).
   */
  syncRegionFromStorage(
    preferredRegion?: AuthRegion,
    opts?: { skipSessionRestore?: boolean },
  ): AuthRegion {
    const initial = readInitialRegionState(this.deviceId);
    const target = preferredRegion ?? initial.region;
    if (opts?.skipSessionRestore) {
      this.skipImplicitAutoRestore = true;
    } else if (preferredRegion || !initial.skipImplicitAutoRestore) {
      this.skipImplicitAutoRestore = false;
    }
    if (this.region !== target) {
      this.sessionGeneration += 1;
      for (const pending of this.pendingLogins.values()) pending.abort.abort();
      this.pendingLogins.clear();
      this.region = target;
      this.accessToken = null;
      this.refreshToken = null;
      this.membership = null;
      this.hydratedFromCacheOnly = false;
      this.refreshRetryAfterAt = 0;
      this.lastError = null;
      this.refreshFlight.clear();
      this.client = this.buildClient(target);
    }
    return this.region;
  }

  async setRegion(next: AuthRegion, opts?: { skipSessionRestore?: boolean }): Promise<AuthState> {
    if (this.region === next && (opts?.skipSessionRestore || !this.skipImplicitAutoRestore)) {
      return this.getState();
    }
    this.sessionGeneration += 1;
    for (const pending of this.pendingLogins.values()) pending.abort.abort();
    this.pendingLogins.clear();
    this.region = next;
    if (opts?.skipSessionRestore) {
      // Keep cross-region SSO switches temporary until authentication succeeds so a reload
      // before completion never auto-restores an unrelated dormant session in the target region.
      this.skipImplicitAutoRestore = true;
    } else {
      this.skipImplicitAutoRestore = false;
      localStorage.setItem(STORAGE_REGION, next);
    }
    this.accessToken = null;
    this.refreshToken = null;
    this.membership = null;
    this.hydratedFromCacheOnly = false;
    this.refreshRetryAfterAt = 0;
    this.lastError = null;
    this.refreshFlight.clear();
    this.client = this.buildClient(next);
    this.emit();
    if (opts?.skipSessionRestore) {
      return this.getState();
    }
    return this.restoreSession();
  }

  getState(): AuthState {
    return {
      authenticated: Boolean(this.membership && (this.accessToken || this.refreshToken)),
      region: this.region,
      ...(this.skipImplicitAutoRestore ? { skipSessionRestore: true } : {}),
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      user: projectUser(this.membership),
      error: this.lastError,
    };
  }

  /**
   * True when the session was optimistically hydrated from persisted localStorage
   * credentials and has not yet completed a live network token refresh.
   */
  isSessionCachedOnly(): boolean {
    return this.hydratedFromCacheOnly && !this.accessToken;
  }

  /**
   * Synchronously hydrates the last known authenticated membership from localStorage
   * so cold restarts after killing the browser can read IndexedDB caches immediately
   * without blocking on the network token refresh.
   */
  hydratePersistedSession(): AuthState | null {
    if (this.skipImplicitAutoRestore) return null;
    if (this.accessToken && this.membership) return this.getState();
    const stored = readStoredSession(this.region, this.deviceId);
    if (!stored?.membership) return null;
    this.refreshToken = stored.refreshToken;
    this.membership = stored.membership;
    this.hydratedFromCacheOnly = !this.accessToken;
    return this.getState();
  }

  getUserId(): string | null {
    return this.membership?.id ?? null;
  }

  async getAccessToken(): Promise<string | null> {
    if (this.accessToken) return this.accessToken;
    return this.refreshAccessToken();
  }

  async getProviders(): Promise<ProviderConfig> {
    return this.client.getProviders();
  }

  private readPersistedRefreshToken(region: AuthRegion): string | null {
    return readStoredSession(region, this.deviceId)?.refreshToken ?? null;
  }

  hasPersistedSession(): boolean {
    return Boolean(this.readPersistedRefreshToken(this.region));
  }

  /** Remaining milliseconds until the server-mandated refresh cooldown expires (0 if none). */
  getRefreshRetryAfterMs(): number {
    return Math.max(0, this.refreshRetryAfterAt - Date.now());
  }

  async restoreSession(): Promise<AuthState> {
    if (this.skipImplicitAutoRestore) return this.getState();
    const stored = readStoredSession(this.region, this.deviceId);
    if (!stored) return this.getState();
    const startRegion = this.region;
    const startSessionGen = this.sessionGeneration;
    const hadExplicitRegion = hasExplicitStoredRegion();
    try {
      if (!this.refreshToken) {
        this.refreshToken = stored.refreshToken;
      }
      await this.refreshAccessToken();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.emit();
    }
    if (
      startRegion === 'cn' &&
      !hadExplicitRegion &&
      !hasExplicitStoredRegion() &&
      this.region === 'cn' &&
      this.sessionGeneration === startSessionGen &&
      !this.accessToken &&
      this.refreshToken === null &&
      readStoredSession('cn', this.deviceId) === null
    ) {
      this.accessToken = null;
      this.refreshToken = null;
      this.membership = null;
      this.region = 'global';
      this.skipImplicitAutoRestore = readStoredSession('global', this.deviceId) !== null;
      this.lastError = null;
      this.client = this.buildClient('global');
      this.emit();
    }
    return this.getState();
  }

  refreshAccessToken(): Promise<string | null> {
    const existing = this.refreshFlight.get('refresh');
    if (existing) return existing;
    if (this.refreshRetryAfterAt > Date.now()) {
      return Promise.resolve(null);
    }
    const targetRegion = this.region;
    const storedSession = readStoredSession(targetRegion, this.deviceId);
    const latestStored = storedSession?.refreshToken ?? null;
    const adoptedRotatedSession = Boolean(latestStored && latestStored !== this.refreshToken);
    if (latestStored) {
      this.refreshToken = latestStored;
    }
    if (!this.refreshToken) return Promise.resolve(null);
    const tokenToRefresh = this.refreshToken;
    const storedMembership = storedSession?.membership ?? null;
    const startSessionGen = this.sessionGeneration;
    return this.refreshFlight.run('refresh', async () => {
      try {
        const pair = await this.client.refresh(tokenToRefresh);
        if (this.region !== targetRegion || this.sessionGeneration !== startSessionGen) {
          return null;
        }
        this.accessToken = pair.accessToken;
        this.refreshToken = pair.refreshToken || tokenToRefresh;
        this.adoptMembership(pair.membership, storedMembership, adoptedRotatedSession);
        this.hydratedFromCacheOnly = false;
        this.refreshRetryAfterAt = 0;
        this.lastError = null;
        this.persistRefreshToken(this.refreshToken);
        this.emit();
        return this.accessToken;
      } catch (error) {
        if (this.region !== targetRegion || this.sessionGeneration !== startSessionGen) {
          return null;
        }
        if (
          error instanceof AuthApiError &&
          typeof error.retryAt === 'number' &&
          error.retryAt > Date.now()
        ) {
          this.refreshRetryAfterAt = Math.max(this.refreshRetryAfterAt, error.retryAt);
        }
        if (error instanceof AuthApiError && (error.statusCode === 401 || error.statusCode === 403)) {
          // If another tab rotated the refresh token concurrently, do not wipe the newer token
          // from `localStorage`; adopt it and retry once.
          const newerSession = readStoredSession(targetRegion, this.deviceId);
          const newerStored = newerSession?.refreshToken ?? null;
          if (newerStored && newerStored !== tokenToRefresh) {
            this.refreshToken = newerStored;
            try {
              const pair = await this.client.refresh(newerStored);
              if (this.region !== targetRegion || this.sessionGeneration !== startSessionGen) {
                return null;
              }
              this.accessToken = pair.accessToken;
              this.refreshToken = pair.refreshToken || newerStored;
              this.adoptMembership(pair.membership, newerSession?.membership ?? null, true);
              this.hydratedFromCacheOnly = false;
              this.refreshRetryAfterAt = 0;
              this.lastError = null;
              this.persistRefreshToken(this.refreshToken);
              this.emit();
              return this.accessToken;
            } catch (retryErr) {
              if (this.region !== targetRegion || this.sessionGeneration !== startSessionGen) {
                return null;
              }
              if (
                retryErr instanceof AuthApiError &&
                typeof retryErr.retryAt === 'number' &&
                retryErr.retryAt > Date.now()
              ) {
                this.refreshRetryAfterAt = Math.max(this.refreshRetryAfterAt, retryErr.retryAt);
              }
              // Only clear persisted credentials if the retry with the newer token ALSO received
              // a definitive 401/403 rejection. Preserve valid credentials on transient 5xx/network errors.
              if (!(retryErr instanceof AuthApiError && (retryErr.statusCode === 401 || retryErr.statusCode === 403))) {
                this.lastError = retryErr instanceof Error ? retryErr.message : String(retryErr);
                this.emit();
                return null;
              }
            }
          }
          this.accessToken = null;
          this.refreshToken = null;
          this.membership = null;
          this.hydratedFromCacheOnly = false;
          this.refreshRetryAfterAt = 0;
          const currentStored = this.readPersistedRefreshToken(targetRegion);
          if (!currentStored || currentStored === tokenToRefresh || currentStored === newerStored) {
            const rejectedSession = readStoredSession(targetRegion, this.deviceId);
            const rejectedUserId = rejectedSession?.membership?.id?.trim();
            if (rejectedUserId) {
              const rejectedScope = `${targetRegion}:${rejectedUserId}`;
              invalidateAccountStores(rejectedScope);
            }
            this.clearPersistedSession();
          }
        }
        this.lastError = error instanceof Error ? error.message : String(error);
        this.emit();
        return null;
      }
    });
  }

  async requestVerificationCode(kind: 'email' | 'phone', identifier: string, captchaToken?: string): Promise<void> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      throw new Error(translateRuntime(kind === 'email' ? 'login.errEnterEmail' : 'login.errEnterPhone'));
    }
    await this.client.requestCode(kind, trimmed, captchaToken ? { captchaToken } : {});
  }

  async verifyLoginCode(kind: 'email' | 'phone', identifier: string, code: string): Promise<PendingSsoLogin> {
    const outcome = await this.client.verifyCode(kind, identifier.trim(), code.trim());
    for (const old of this.pendingLogins.values()) old.abort.abort();
    this.pendingLogins.clear();
    const loginId = randomUuid();
    const entry: PendingAuthInternal = {
      view: {
        loginId,
        org: identifier.trim(),
        orgName: translateRuntime(kind === 'email' ? 'login.provider.email' : 'login.provider.phone'),
        connectionId: kind,
        connectionName: kind,
        authorizeUrl: '',
        status: 'polling',
      },
      abort: new AbortController(),
      updatedAt: Date.now(),
    };
    this.pendingLogins.set(loginId, entry);
    this.applyLoginOutcome(entry, outcome);
    return { ...entry.view };
  }

  async startSocialLogin(provider: SocialProvider): Promise<PendingSsoLogin> {
    for (const old of this.pendingLogins.values()) old.abort.abort();
    this.pendingLogins.clear();

    const verifier = toBase64Url(randomBytes(32));
    const challenge = sha256Base64Url(verifier);
    const pollSecret = toBase64Url(randomBytes(32));
    const clientState = sha256Base64Url(pollSecret);

    const publicEndpoints = REGION_PUBLIC_ENDPOINTS[this.region];
    const directClient = new CindyAuthClient({
      baseUrl: publicEndpoints.authApiBaseUrl,
      region: this.region,
      deviceId: this.deviceId,
      clientType: 'desktop',
      locale: this.region === 'cn' ? 'zh-CN' : 'en-US',
      fetch: createBrowserAuthFetch(),
    });
    const authorizeUrl = directClient.buildAuthorizeUrl({
      kind: 'social',
      providerOrConnectionId: provider,
      redirectUri: publicEndpoints.authDesktopCallbackUrl,
      codeChallenge: challenge,
      state: clientState,
    });

    const providerLabel: Record<SocialProvider, string> = {
      google: 'Google',
      apple: 'Apple',
      wechat: translateRuntime('login.provider.wechat'),
    };

    const loginId = randomUuid();
    const abort = new AbortController();
    const entry: PendingAuthInternal = {
      view: {
        loginId,
        org: provider,
        orgName: providerLabel[provider],
        connectionId: provider,
        connectionName: providerLabel[provider],
        authorizeUrl,
        status: 'polling',
      },
      abort,
      updatedAt: Date.now(),
    };
    this.pendingLogins.set(loginId, entry);

    void this.pollAuthorizationLoop(entry, pollSecret, verifier);
    return { ...entry.view };
  }

  async discoverSso(org: string): Promise<SsoOrgDiscovery> {
    const trimmed = org.trim();
    if (!trimmed) throw new Error(translateRuntime('login.errEnterOrg'));
    const currentRegion = this.region;
    const primaryClient = this.client;
    try {
      return await primaryClient.discoverSsoOrg(trimmed);
    } catch (primaryError) {
      if (!isSsoOrgNotFoundError(primaryError)) {
        throw primaryError;
      }
      const fallbackRegion: AuthRegion = currentRegion === 'cn' ? 'global' : 'cn';
      const primaryLocale = currentRegion === 'cn' ? 'zh-CN' : 'en-US';
      try {
        return await this.buildClient(fallbackRegion, primaryLocale).discoverSsoOrg(trimmed);
      } catch (fallbackError) {
        if (isSsoOrgNotFoundError(fallbackError)) {
          throw primaryError;
        }
        throw fallbackError;
      }
    }
  }

  async startSsoLogin(input: {
    org: string;
    connectionId?: string;
    discovery?: SsoDiscovery;
  }): Promise<PendingSsoLogin> {
    const trimmed = input.org.trim();
    if (!trimmed) throw new Error(translateRuntime('login.errEnterOrg'));
    const discovery =
      input.discovery &&
      input.discovery.region === this.region &&
      input.discovery.connections.length > 0
        ? input.discovery
        : await this.client.discoverSsoOrg(trimmed);
    const connection = input.connectionId
      ? discovery.connections.find((c) => c.connectionId === input.connectionId)
      : discovery.connections[0];
    if (!connection) {
      throw new Error(
        translateRuntime('login.errSsoNotFound', {
          options: discovery.connections.map((c) => c.connectionId).join(', '),
        }),
      );
    }

    for (const old of this.pendingLogins.values()) old.abort.abort();
    this.pendingLogins.clear();

    const verifier = toBase64Url(randomBytes(32));
    const challenge = sha256Base64Url(verifier);
    const pollSecret = toBase64Url(randomBytes(32));
    const clientState = sha256Base64Url(pollSecret);

    // The authorize URL must open directly on the official auth-server origin (not `/proxy/...`)
    // so IdP cookies and SSO redirects work naturally in the user's browser tab.
    const publicEndpoints = REGION_PUBLIC_ENDPOINTS[this.region];
    const directClient = new CindyAuthClient({
      baseUrl: publicEndpoints.authApiBaseUrl,
      region: this.region,
      deviceId: this.deviceId,
      clientType: 'desktop',
      locale: this.region === 'cn' ? 'zh-CN' : 'en-US',
      fetch: createBrowserAuthFetch(),
    });
    const authorizeUrl = directClient.buildAuthorizeUrl({
      kind: 'sso',
      providerOrConnectionId: connection.connectionId,
      redirectUri: publicEndpoints.authDesktopCallbackUrl,
      codeChallenge: challenge,
      state: clientState,
    });

    const loginId = randomUuid();
    const abort = new AbortController();
    const entry: PendingAuthInternal = {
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
      updatedAt: Date.now(),
    };
    this.pendingLogins.set(loginId, entry);

    void this.pollAuthorizationLoop(entry, pollSecret, verifier);
    return { ...entry.view };
  }

  private async pollAuthorizationLoop(
    entry: PendingAuthInternal,
    pollSecret: string,
    verifier: string,
  ): Promise<void> {
    const startedAt = Date.now();
    let consecutiveFailures = 0;
    const { signal } = entry.abort;

    while (!signal.aborted) {
      if (Date.now() - startedAt >= BROWSER_AUTH_TIMEOUT_MS) {
        entry.view.status = 'error';
        entry.view.error = translateRuntime('login.errSsoTimeout');
        return;
      }
      try {
        const poll = await this.client.pollDesktopAuthorization(pollSecret, { signal });
        consecutiveFailures = 0;
        if (signal.aborted) return;
        if (poll.status === 'ok') {
          const outcome = await this.client.exchangeAuthorizationCode(poll.code, verifier);
          if (!signal.aborted) this.applyLoginOutcome(entry, outcome);
          return;
        }
        if (poll.status === 'error') {
          entry.view.status = 'error';
          entry.view.error = translateRuntime('login.errSsoFailed', { error: poll.error });
          return;
        }
        if (poll.status === 'expired') {
          entry.view.status = 'error';
          entry.view.error = translateRuntime('login.errAuthExpired');
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        consecutiveFailures += 1;
        if (consecutiveFailures >= 8) {
          entry.view.status = 'error';
          entry.view.error = error instanceof Error ? error.message : String(error);
          return;
        }
      }

      const delayMs = Date.now() - startedAt >= 30_000 ? 2_000 : 1_000;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  getPendingLogin(loginId: string): PendingSsoLogin | null {
    const entry = this.pendingLogins.get(loginId);
    return entry ? { ...entry.view } : null;
  }

  hasRefreshInFlight(): boolean {
    return this.refreshFlight.has('refresh');
  }

  async waitForRefreshInFlight(timeoutMs: number): Promise<boolean> {
    const pending = this.refreshFlight.get('refresh');
    if (!pending) return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        pending.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  hasActivePendingLogin(): boolean {
    const now = Date.now();
    for (const [loginId, entry] of this.pendingLogins.entries()) {
      const status = entry.view.status;
      if (status === 'ok' || status === 'error' || status === 'binding_required') {
        continue;
      }
      if (now - entry.updatedAt >= BROWSER_AUTH_TIMEOUT_MS) {
        entry.abort.abort();
        this.pendingLogins.delete(loginId);
        continue;
      }
      return true;
    }
    return false;
  }

  async selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin> {
    const entry = this.pendingLogins.get(loginId);
    if (!entry || !entry.loginTicket) {
      throw new Error(translateRuntime('login.errSessionExpired'));
    }
    const outcome = await this.client.selectAccount(entry.loginTicket, accountId);
    this.applyLoginOutcome(entry, outcome);
    return { ...entry.view };
  }

  async requestSsoVerificationCode(loginId: string): Promise<void> {
    const entry = this.pendingLogins.get(loginId);
    if (!entry || !entry.verificationTicket) {
      throw new Error(translateRuntime('login.errVerifyExpired'));
    }
    entry.updatedAt = Date.now();
    await this.client.requestSsoVerificationCode(entry.verificationTicket);
  }

  async verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin> {
    const entry = this.pendingLogins.get(loginId);
    if (!entry || !entry.verificationTicket) {
      throw new Error(translateRuntime('login.errVerifyExpired'));
    }
    const outcome = await this.client.verifySsoVerification(entry.verificationTicket, code.trim());
    this.applyLoginOutcome(entry, outcome);
    return { ...entry.view };
  }

  private applyLoginOutcome(entry: PendingAuthInternal, outcome: LoginOutcome): void {
    entry.updatedAt = Date.now();
    if (outcome.status === 'ok') {
      for (const [id, other] of this.pendingLogins.entries()) {
        if (id !== entry.view.loginId) {
          other.abort.abort();
          this.pendingLogins.delete(id);
        }
      }
      this.accessToken = outcome.accessToken;
      this.refreshToken = outcome.refreshToken;
      this.adoptMembership(outcome.membership);
      this.hydratedFromCacheOnly = false;
      this.refreshRetryAfterAt = 0;
      this.lastError = null;
      localStorage.setItem(STORAGE_REGION, this.region);
      this.persistRefreshToken(outcome.refreshToken);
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
      entry.view.error = translateRuntime('login.errBindTypeRequired', {
        bindType: outcome.bindType,
      });
      return;
    }
    entry.view.status = 'error';
    entry.view.error = translateRuntime('login.errUnsupportedOutcome', {
      status: String((outcome as { status?: unknown }).status),
    });
  }

  /**
   * Clears in-memory auth state and persisted local session without issuing a
   * server logout request (used when a sibling tab has already signed out).
   */
  clearLocalSession(): boolean {
    this.sessionGeneration += 1;
    this.refreshFlight.clear();
    for (const pending of this.pendingLogins.values()) pending.abort.abort();
    this.pendingLogins.clear();
    const wasAuthed = Boolean(this.accessToken || this.refreshToken || this.membership);
    this.accessToken = null;
    this.refreshToken = null;
    this.membership = null;
    this.hydratedFromCacheOnly = false;
    this.refreshRetryAfterAt = 0;
    this.lastError = null;
    try {
      this.clearPersistedSession();
    } catch {
      // ignore storage errors
    }
    if (wasAuthed) {
      this.emit();
      return true;
    }
    return false;
  }

  async logout(): Promise<void> {
    this.sessionGeneration += 1;
    this.refreshFlight.clear();
    for (const pending of this.pendingLogins.values()) pending.abort.abort();
    this.pendingLogins.clear();
    const token = this.accessToken;
    this.accessToken = null;
    this.refreshToken = null;
    this.membership = null;
    this.hydratedFromCacheOnly = false;
    this.refreshRetryAfterAt = 0;
    this.lastError = null;
    this.clearPersistedSession();
    if (token) {
      await this.client.logout(token).catch(() => undefined);
    }
    this.emit();
  }

  private adoptMembership(
    incoming: AuthMembership,
    fallback: AuthMembership | null = null,
    preferFallback = false,
  ): void {
    const candidates = preferFallback ? [fallback, this.membership] : [this.membership, fallback];
    const previousAvatar = candidates.find(
      (candidate) => candidate?.id === incoming.id && candidate.avatarUrl !== undefined,
    )?.avatarUrl;
    const avatarUrl =
      incoming.avatarUrl !== undefined ? normalizeAvatarUrl(incoming.avatarUrl) : previousAvatar;
    this.membership = avatarUrl !== undefined ? { ...incoming, avatarUrl } : { ...incoming };
  }

  private persistRefreshToken(refreshToken: string): void {
    const membership = this.membership
      ? {
          id: this.membership.id,
          displayName: this.membership.displayName,
          kind: this.membership.kind,
          role: this.membership.role,
          email: this.membership.email,
          orgId: this.membership.orgId,
          orgName: this.membership.orgName,
          ...(this.membership.avatarUrl !== undefined
            ? { avatarUrl: normalizeAvatarUrl(this.membership.avatarUrl) }
            : {}),
        }
      : undefined;
    const record: StoredBrowserSession = {
      version: 1,
      region: this.region,
      deviceId: this.deviceId,
      refreshToken,
      ...(membership ? { membership } : {}),
    };
    this.skipImplicitAutoRestore = false;
    if (!hasExplicitStoredRegion()) {
      localStorage.setItem(STORAGE_REGION, this.region);
    }
    localStorage.setItem(STORAGE_SESSION_PREFIX + this.region, JSON.stringify(record));
  }

  private clearPersistedSession(): void {
    localStorage.removeItem(STORAGE_SESSION_PREFIX + this.region);
  }
}
