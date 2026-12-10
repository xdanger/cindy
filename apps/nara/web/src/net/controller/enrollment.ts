import { raceWithAbort } from '../../browserUtils';
import { translateRuntime } from '../../i18n/runtimeBridge';
import { PortableAgentNetClient, toBase64Url } from '@cindy/agent-net/portable';
import { enrollmentPayload, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { isTransientAgentNetMediaError } from '../browserMedia';
import {
  createBrowserSigner,
  deriveIdentityFromSeed,
  randomBytes,
  sha256Base64Url,
  signText,
  verifyAgentNetCertificate,
  verifyAgentNetDelegation,
  type BrowserAgentNetIdentity,
} from '../browserCrypto';
import { createProxiedBinarySocket } from '../wsTicketSocket';
import {
  AGENT_NET_STORAGE_PREFIX,
  AUTH_TOKEN_WAIT_TIMEOUT_MS,
  DIRECTORY_DISCOVERY_TTL_MS,
  DIRECTORY_FETCH_TIMEOUT_MS,
  OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS,
  RENEWAL_MARGIN_MS,
  sleepWithAbort,
} from './constants';
import type { ControllerContext, OfficialFetchOptions, StoredAgentNetIdentity } from './types';

export function proxyBase(ctx: ControllerContext, service: 'device-link' | 'agent-net'): string {
  return `${window.location.origin}/proxy/${ctx.auth.getRegion()}/${service}`;
}

export function awaitBoundedToken(
  work: Promise<string | null>,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<string | null>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        Object.assign(new Error('Authentication request timed out'), {
          code: 'REQUEST_TIMEOUT',
        }),
      );
    }, AUTH_TOKEN_WAIT_TIMEOUT_MS);
    work.then(
      (token) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(token);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export async function officialFetch<T>(
  ctx: ControllerContext,
  service: 'device-link' | 'agent-net',
  apiPath: string,
  opts: OfficialFetchOptions = {},
): Promise<T> {
  opts.assertCurrent?.();
  const baseUrl = ctx.proxyBase(service);
  const makeRequest = (token: string) => {
    opts.assertCurrent?.();
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS);
    const signal = opts.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal;
    return fetch(`${baseUrl}${apiPath}`, {
      method: opts.method ?? 'GET',
      credentials: 'same-origin',
      headers: {
        authorization: `Bearer ${token}`,
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal,
    });
  };

  let token = await ctx.awaitBoundedToken(ctx.auth.getAccessToken(), opts.signal);
  opts.assertCurrent?.();
  if (!token) {
    throw Object.assign(new Error(translateRuntime('runtime.errNotSignedIn')), {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  let response = await makeRequest(token);
  opts.assertCurrent?.();
  if (response.status === 401) {
    token = await ctx.awaitBoundedToken(ctx.auth.refreshAccessToken(), opts.signal);
    opts.assertCurrent?.();
    if (!token) {
      throw Object.assign(new Error(translateRuntime('runtime.errSessionExpired')), {
        code: 'UNAUTHORIZED',
        status: 401,
      });
    }
    response = await makeRequest(token);
    opts.assertCurrent?.();
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!response.ok) {
    const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const code =
      (errObj?.error && typeof errObj.error === 'object'
        ? (errObj.error as { code?: string }).code
        : undefined) ??
      (typeof errObj?.code === 'string' ? errObj.code : `HTTP_${response.status}`);
    const msg =
      (errObj?.error && typeof errObj.error === 'object'
        ? (errObj.error as { message?: string }).message
        : undefined) ??
      (typeof errObj?.message === 'string' ? errObj.message : `Request failed (${response.status})`);
    throw Object.assign(new Error(`${code}: ${msg}`), { code, status: response.status });
  }
  return parsed as T;
}

export function identityStorageKey(
  ctx: ControllerContext,
  region: string,
  userId: string,
): string {
  const slot = sha256Base64Url(
    JSON.stringify(['cindy-agent-net/browser-vault/2', region, userId, ctx.auth.deviceId]),
  ).slice(0, 32);
  return AGENT_NET_STORAGE_PREFIX + slot;
}

export function readStoredAgentNetIdentity(key: string): StoredAgentNetIdentity | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAgentNetIdentity>;
    if (parsed?.version === 2 && typeof parsed.seed === 'string') {
      return parsed as StoredAgentNetIdentity;
    }
  } catch {
    return null;
  }
  return null;
}

export function isAgentNetCertificateValid(
  ctx: ControllerContext,
  record: StoredAgentNetIdentity,
  identity: BrowserAgentNetIdentity,
  userId: string,
): boolean {
  const existingCert = record.certificate;
  const existingRoot = record.rootPublicKey;
  return Boolean(
    existingCert &&
      existingRoot &&
      verifyAgentNetCertificate(existingRoot, existingCert) &&
      existingCert.subject === userId &&
      existingCert.deviceId === ctx.auth.deviceId &&
      existingCert.signingKey === identity.signingKey &&
      existingCert.transportKey === identity.transportKey &&
      existingCert.expiresAt - Date.now() > RENEWAL_MARGIN_MS,
  );
}

export function hasValidCachedAgentNetCertificate(
  ctx: ControllerContext,
  region: string = ctx.auth.getRegion(),
  userId: string | null = ctx.auth.getUserId(),
): boolean {
  if (!userId || ctx.agentNetRefused) return false;
  try {
    const key = ctx.identityStorageKey(region, userId);
    const record = readStoredAgentNetIdentity(key);
    if (!record?.certificate || !record.rootPublicKey) return false;
    const identity = deriveIdentityFromSeed(key, record.seed, ctx.auth.deviceId);
    return isAgentNetCertificateValid(ctx, record, identity, userId);
  } catch {
    return false;
  }
}

export function loadStoredAgentNetIdentity(
  ctx: ControllerContext,
  region: string,
  userId: string,
): BrowserAgentNetIdentity | null {
  try {
    const key = ctx.identityStorageKey(region, userId);
    const record = readStoredAgentNetIdentity(key);
    if (!record) return null;
    return deriveIdentityFromSeed(key, record.seed, ctx.auth.deviceId);
  } catch {
    return null;
  }
}

export async function ensureAgentNetMember(
  ctx: ControllerContext,
  region: string,
  userId: string,
  assertCurrent: () => void,
  opts?: { rejoin?: boolean; signal?: AbortSignal },
): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> {
  const key = ctx.identityStorageKey(region, userId);
  let record = readStoredAgentNetIdentity(key);
  if (!record) {
    assertCurrent();
    record = { version: 2, seed: toBase64Url(randomBytes(32)) };
    localStorage.setItem(key, JSON.stringify(record));
  }

  const identity = deriveIdentityFromSeed(key, record.seed, ctx.auth.deviceId);
  ctx.agentNetIdentity = identity;
  const signer = createBrowserSigner(identity);
  const certValid = isAgentNetCertificateValid(ctx, record, identity, userId);
  const forceRejoin = opts?.rejoin === true;

  if (forceRejoin || !certValid) {
    ctx.log(
      'info',
      forceRejoin
        ? '正在向官方 Agent-Net 重新加入并签发本浏览器 E2EE 证书…'
        : '正在向官方 Agent-Net 签发本浏览器 E2EE 证书…',
    );
    const enrollReq = {
      deviceId: identity.deviceId,
      name: ctx.auth.deviceName.slice(0, 64),
      signingKey: identity.signingKey,
      transportKey: identity.transportKey,
    };
    const signature = signText(identity.signingPrivateKey, enrollmentPayload(enrollReq));
    const enrolled = await ctx.officialFetch<{
      rootPublicKey?: string;
      certificate?: DeviceCertificate;
    }>('agent-net', '/api/agent-net/enroll', {
      method: 'POST',
      body: {
        ...enrollReq,
        signature,
        reportRevocation: true,
        ...(forceRejoin ? { rejoin: true } : {}),
      },
      timeoutMs: OFFICIAL_FETCH_DEFAULT_TIMEOUT_MS,
      signal: opts?.signal,
      assertCurrent,
    });
    assertCurrent();
    if (
      typeof enrolled?.rootPublicKey !== 'string' ||
      !verifyAgentNetCertificate(enrolled.rootPublicKey, enrolled.certificate) ||
      enrolled.certificate.subject !== userId ||
      enrolled.certificate.deviceId !== identity.deviceId ||
      enrolled.certificate.signingKey !== identity.signingKey ||
      enrolled.certificate.transportKey !== identity.transportKey
    ) {
      throw new Error('AGENT_NET_ENROLLMENT_INVALID');
    }
    record = {
      version: 2,
      seed: record.seed,
      rootPublicKey: enrolled.rootPublicKey,
      certificate: enrolled.certificate,
    };
    localStorage.setItem(key, JSON.stringify(record));
  }

  const api = new PortableAgentNetClient(
    ctx.proxyBase('agent-net'),
    signer,
    record.certificate!,
    record.rootPublicKey!,
    {
      assertCurrent,
      sha256: (data) => sha256Base64Url(data),
      verifyCertificate: verifyAgentNetCertificate,
      verifyDelegation: verifyAgentNetDelegation,
      createWebSocket: createProxiedBinarySocket,
      fetch: (input, init) => fetch(input, { ...init, credentials: 'same-origin' }),
      ownerPinnedHttp: window.location.protocol === 'http:',
    },
  );

  ctx.agentNetApi = api;
  ctx.agentNetIdentity = identity;
  return { api, identity };
}

export function ensureAgentNetMemberSingleFlight(
  ctx: ControllerContext,
  region: string,
  userId: string,
  generation: number,
): Promise<{ api: PortableAgentNetClient; identity: BrowserAgentNetIdentity }> {
  if (
    ctx.agentNetApi &&
    ctx.agentNetIdentity &&
    ctx.startGeneration === generation &&
    ctx.agentNetApi.certificate.expiresAt - Date.now() > RENEWAL_MARGIN_MS
  ) {
    return Promise.resolve({ api: ctx.agentNetApi, identity: ctx.agentNetIdentity });
  }
  if (ctx.agentNetMemberInFlight && ctx.startGeneration === generation) {
    return ctx.agentNetMemberInFlight;
  }
  const assertCurrent = () => {
    if (
      ctx.startGeneration !== generation ||
      ctx.auth.getRegion() !== region ||
      ctx.auth.getUserId() !== userId
    ) {
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
  };
  const work = ctx.ensureAgentNetMember(region, userId, assertCurrent).finally(() => {
    if (ctx.agentNetMemberInFlight === work) {
      ctx.agentNetMemberInFlight = null;
    }
  });
  ctx.agentNetMemberInFlight = work;
  return work;
}

export function isKnownAgentNetPeer(ctx: ControllerContext, deviceId: string): boolean {
  if (ctx.agentNetRefused) return false;
  return Boolean(
    ctx.agentNetSocket?.knowsPeer?.(deviceId) ||
      ctx.knownAgentNetPeers.has(deviceId) ||
      ctx.knownAgentNetPeerIds.has(deviceId),
  );
}

export function isPeerAgentNetFallbackAuthenticated(
  ctx: ControllerContext,
  deviceId: string,
): boolean {
  if (ctx.agentNetRefused) return true;
  return (
    ctx.authenticatedPeerAgentNetMode.get(deviceId) === false &&
    ctx.agentNetSocket?.supports(deviceId) !== true &&
    !ctx.previousAgentNetOnlinePeers.has(deviceId)
  );
}

export async function resolvePeerAgentNetCertificate(
  ctx: ControllerContext,
  deviceId: string,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<{ cert: DeviceCertificate | null; directoryUnavailable: boolean }> {
  if (!ctx.agentNetApi || !ctx.agentNetIdentity || ctx.agentNetRefused) {
    return { cert: null, directoryUnavailable: false };
  }
  const rootKey = ctx.agentNetApi.rootPublicKey;
  const cached =
    ctx.agentNetSocket?.certificateFor(deviceId) ?? ctx.knownAgentNetPeers.get(deviceId);
  if (cached && verifyAgentNetCertificate(rootKey, cached)) {
    ctx.knownAgentNetPeers.set(deviceId, cached);
    return { cert: cached, directoryUnavailable: false };
  }
  if (
    ctx.lastDirectorySuccessAt > 0 &&
    Date.now() - ctx.lastDirectorySuccessAt < DIRECTORY_DISCOVERY_TTL_MS
  ) {
    return { cert: null, directoryUnavailable: false };
  }
  const api = ctx.agentNetApi;
  const startGen = ctx.startGeneration;
  let flight = ctx.directoryDiscoveryInFlight;
  if (!flight) {
    const runDirectoryOnce = async (): Promise<boolean> => {
      const directory = await api.directory(AbortSignal.timeout(DIRECTORY_FETCH_TIMEOUT_MS));
      if (ctx.startGeneration !== startGen) return false;
      for (const entry of directory) {
        if (verifyAgentNetCertificate(rootKey, entry.certificate)) {
          ctx.knownAgentNetPeers.set(entry.certificate.deviceId, entry.certificate);
        }
      }
      ctx.lastDirectorySuccessAt = Date.now();
      return true;
    };
    const nextFlight: { work: Promise<boolean>; waiters: number } = {
      work: Promise.resolve(false),
      waiters: 0,
    };
    nextFlight.work = (async () => {
      try {
        return await runDirectoryOnce();
      } catch (err) {
        if (
          ctx.startGeneration !== startGen ||
          nextFlight.waiters <= 0 ||
          !isTransientAgentNetMediaError(err, { treatUnabortedAbortAsTimeout: true })
        ) {
          return false;
        }
        await sleepWithAbort(ctx.mediaRetryDelayMs);
        if (ctx.startGeneration !== startGen || nextFlight.waiters <= 0) {
          return false;
        }
        try {
          return await runDirectoryOnce();
        } catch {
          return false;
        }
      }
    })().finally(() => {
      if (ctx.directoryDiscoveryInFlight === nextFlight) {
        ctx.directoryDiscoveryInFlight = null;
      }
    });
    ctx.directoryDiscoveryInFlight = nextFlight;
    flight = nextFlight;
  }

  flight.waiters += 1;
  let ok: boolean;
  try {
    ok = await raceWithAbort(flight.work, signal);
  } finally {
    flight.waiters = Math.max(0, flight.waiters - 1);
  }
  assertCurrent();
  if (!ok) {
    return { cert: null, directoryUnavailable: true };
  }
  const discovered = ctx.knownAgentNetPeers.get(deviceId);
  if (discovered && verifyAgentNetCertificate(rootKey, discovered)) {
    return { cert: discovered, directoryUnavailable: false };
  }
  return { cert: null, directoryUnavailable: false };
}
