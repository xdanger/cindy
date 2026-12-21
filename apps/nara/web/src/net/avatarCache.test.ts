import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthRegion } from '@cindy/auth-client';
import type { AuthState } from '../types';
import {
  BuddyAvatarMemoryCache,
  buddyAvatarCache,
  decodeDataUrlToImageBytes,
  extractAvatarImageBytes,
  resetAvatarCaptureWarningThrottleForTest,
} from './avatarCache';
import { remoteMediaCache } from './browserMedia';
import {
  BrowserNaraRuntime,
  type BrowserAuthPort,
  type BrowserControllerPort,
} from './browserRuntime';
import {
  MAX_SINGLE_AVATAR_BYTES,
  NaraLocalCache,
  type CachedAvatarBlobEntry,
} from './localCache';
import { TabConnectionLeader } from './tabLeader';

const AVATAR_V1 = `cindy-media://blobs/${'1'.repeat(64)}.png`;
const AVATAR_V2 = `cindy-media://blobs/${'2'.repeat(64)}.webp`;
const TINY_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';
const TINY_WEBP_DATA_URL = 'data:image/webp;base64,UklGRh4AAABXRUJQ';

function createPersistentStoreAdapter() {
  const rows = new Map<string, CachedAvatarBlobEntry>();
  const makeCache = (opts: { disabled?: boolean } = {}) => {
    const inner = new NaraLocalCache({ indexedDBFactory: null });
    return {
      ...inner,
      onScopeInvalidated: inner.onScopeInvalidated.bind(inner),
      snapshotInvalidationState: inner.snapshotInvalidationState.bind(inner),
      wasScopeInvalidatedSince: inner.wasScopeInvalidatedSince.bind(inner),
      getPersistedInvalidationSignature: inner.getPersistedInvalidationSignature.bind(inner),
      getThreadsSnapshot: inner.getThreadsSnapshot.bind(inner),
      putThreadsSnapshot: inner.putThreadsSnapshot.bind(inner),
      scheduleThreadsSnapshotWrite: inner.scheduleThreadsSnapshotWrite.bind(inner),
      getRunnerMeta: inner.getRunnerMeta.bind(inner),
      getAllRunnerMeta: inner.getAllRunnerMeta.bind(inner),
      putRunnerMeta: inner.putRunnerMeta.bind(inner),
      deleteRunnerMeta: inner.deleteRunnerMeta.bind(inner),
      getThreadMessages: inner.getThreadMessages.bind(inner),
      scheduleThreadMessagesWrite: inner.scheduleThreadMessagesWrite.bind(inner),
      touchThreadAccess: inner.touchThreadAccess.bind(inner),
      getOlderThreadHistoryPage: inner.getOlderThreadHistoryPage.bind(inner),
      putOlderThreadHistoryPage: inner.putOlderThreadHistoryPage.bind(inner),
      clearThreadHistoryPages: inner.clearThreadHistoryPages.bind(inner),
      deleteThreadData: inner.deleteThreadData.bind(inner),
      getAllUserPrefs: inner.getAllUserPrefs.bind(inner),
      putScopePrefs: inner.putScopePrefs.bind(inner),
      putExecutorComposerPrefs: inner.putExecutorComposerPrefs.bind(inner),
      flushPendingWrites: inner.flushPendingWrites.bind(inner),
      dispose: inner.dispose.bind(inner),
      getAvatarBlob: async (scope: string, deviceId: string, url: string) => {
        if (opts.disabled) return null;
        const hit = rows.get(`${scope}::${deviceId}::${url}`);
        return hit && hit.scope === scope ? hit : null;
      },
      getAllAvatarBlobs: async (scope: string) => {
        if (opts.disabled) return [];
        return [...rows.values()].filter((row) => row.scope === scope);
      },
      putAvatarBlob: async (
        scope: string,
        deviceId: string,
        url: string,
        payload: { bytes: ArrayBuffer | Uint8Array; mimeType: string },
      ) => {
        if (opts.disabled) return false;
        const buf =
          payload.bytes instanceof ArrayBuffer
            ? payload.bytes.slice(0)
            : new Uint8Array(payload.bytes).buffer;
        const now = Date.now();
        const key = `${scope}::${deviceId}::${url}`;
        rows.set(key, {
          key,
          scope,
          deviceId,
          url,
          bytes: buf,
          mimeType: payload.mimeType,
          size: buf.byteLength,
          savedAt: now,
          lastAccessedAt: now,
        });
        return true;
      },
      deleteAvatarBlob: async (scope: string, deviceId: string, url: string) => {
        if (opts.disabled) return false;
        return rows.delete(`${scope}::${deviceId}::${url}`);
      },
      deleteAvatarBlobsForDevice: async (scope: string, deviceId: string) => {
        if (opts.disabled) return false;
        let deleted = false;
        for (const [key, row] of rows) {
          if (row.scope === scope && row.deviceId === deviceId) {
            rows.delete(key);
            deleted = true;
          }
        }
        return deleted;
      },
      touchAvatarAccess: async (scope: string, deviceId: string, url: string) => {
        if (opts.disabled) return false;
        const key = `${scope}::${deviceId}::${url}`;
        const existing = rows.get(key);
        if (!existing || existing.scope !== scope) return false;
        rows.set(key, { ...existing, lastAccessedAt: Date.now() });
        return true;
      },
      clearScope: async (scope: string) => {
        for (const [key, row] of rows) {
          if (row.scope === scope) rows.delete(key);
        }
      },
      purgeScopeFromStorage: async (scope: string) => {
        for (const [key, row] of rows) {
          if (row.scope === scope) rows.delete(key);
        }
      },
      purgeAllFromStorage: async () => {
        rows.clear();
      },
    };
  };
  return { rows, makeCache };
}

function makeFakeAuth(initial: { region: AuthRegion; userId: string }): BrowserAuthPort & {
  switchAccount(next: { region: AuthRegion; userId: string }): void;
} {
  let region: AuthRegion = initial.region;
  let userId: string | null = initial.userId;
  const listeners = new Set<(state: AuthState) => void>();
  const getState = (): AuthState => ({
    authenticated: userId !== null,
    region,
    deviceId: 'web-test-1',
    deviceName: 'Web Test',
    user: userId
      ? {
          id: userId,
          displayName: userId,
          avatarUrl: null,
          email: `${userId}@example.com`,
          kind: 'personal',
          orgId: null,
          orgName: null,
          role: 'owner',
        }
      : null,
    error: null,
  });
  const emit = () => {
    const snap = getState();
    for (const listener of listeners) listener(snap);
  };
  return {
    getState,
    getRegion: () => region,
    getPublicEndpoints: () => ({
      authApiBaseUrl: 'https://auth.example.com',
      agentNetApiBaseUrl: 'https://agent-net.example.com',
      deviceLinkApiBaseUrl: 'https://dl.example.com',
    }),
    getAccessToken: async () => (userId ? 'tok' : null),
    refreshAccessToken: async () => (userId ? 'tok' : null),
    hydratePersistedSession: () => getState(),
    hasPersistedSession: () => userId !== null,
    isSessionCachedOnly: () => false,
    getRefreshRetryAfterMs: () => 0,
    restoreSession: async () => getState(),
    setRegion: async (nextRegion) => {
      region = nextRegion;
      emit();
      return getState();
    },
    getProviders: async () => [],
    startSocialLogin: async () => ({ authUrl: '' }),
    requestVerificationCode: async () => undefined,
    verifyLoginCode: async () => ({ status: 'authenticated' as const, state: getState() }),
    discoverSso: async () => ({ found: false, providers: [] }),
    startSsoLogin: async () => ({
      loginId: 'l',
      mode: 'browser' as const,
      authUrl: '',
      expiresAt: Date.now() + 60_000,
    }),
    getSsoStatus: async () => ({ status: 'pending' as const }),
    requestSsoVerificationCode: async () => undefined,
    verifySsoCode: async () => ({ status: 'authenticated' as const, state: getState() }),
    selectAccount: async () => getState(),
    logout: async () => {
      userId = null;
      emit();
    },
    clearLocalSession: () => {
      const had = userId !== null;
      userId = null;
      if (had) emit();
      return had;
    },
    syncRegionFromStorage: () => undefined,
    waitForRefreshInFlight: async () => undefined,
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    switchAccount(next) {
      region = next.region;
      userId = next.userId;
      emit();
    },
  };
}

function makeFakeController(
  fetchRemoteMedia: BrowserControllerPort['fetchRemoteMedia'],
): BrowserControllerPort {
  return {
    checkSuspendWake: () => false,
    clearLogs: () => undefined,
    deleteDevice: async (deviceId) => ({ deviceId, deleted: true }),
    discardUploadedAttachment: async () => undefined,
    ensureLink: async () => undefined,
    fetchRemoteMedia,
    getLatestDirectorySnapshot: () => ({ runners: [], directoryConfirmed: true, directoryComplete: true }),
    getStatusSnapshot: () => ({
      status: 'online',
      deviceId: 'web-test-1',
      activeLinks: 1,
      knownRunners: 1,
      onlineRunners: 1,
      connectedRunners: 1,
      reconnectAttempts: 0,
      lastError: null,
      issue: null,
    }),
    hasNewerOnlinePresence: () => false,
    hasValidCachedAgentNetCertificate: () => true,
    invoke: async () => ({}),
    isCarrierEndToEndEncrypted: () => true,
    isPeerUsingCompatibilityRelay: () => false,
    listDevices: async () => [],
    loadRemoteDesktopIce: async () => ({ kind: 'stun' }),
    notifyForegroundResume: () => undefined,
    onEvent: () => () => undefined,
    peerSupportsCapability: () => true,
    reconcileDevicesWithLivePresence: (runners) => [...runners],
    recordLog: () => undefined,
    rejoinDevice: async () => ({
      rejoined: true,
      deviceId: 'web-test-1',
      previousDeviceId: null,
    }),
    renameDevice: async (deviceId, name) => ({ deviceId, name }),
    start: async () => undefined,
    stop: async () => undefined,
    subscribe: async () => undefined,
    unsubscribe: async () => undefined,
    uploadAttachment: async () => {
      throw new Error('not implemented');
    },
  };
}

describe('persistent buddy avatar caching across reloads and account boundaries', () => {
  const runtimes: BrowserNaraRuntime[] = [];

  function track(rt: BrowserNaraRuntime): BrowserNaraRuntime {
    runtimes.push(rt);
    return rt;
  }

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.dispose();
    }
    buddyAvatarCache.clear();
    remoteMediaCache.clear();
    resetAvatarCaptureWarningThrottleForTest();
    vi.restoreAllMocks();
  });

  it('persists on first fetch, hydrates synchronously on reload without remote re-fetch, and updates when avatar hash changes', async () => {
    const store = createPersistentStoreAdapter();
    const fetch1 = vi.fn(async (_deviceId: string, url: string) => ({
      url: url === AVATAR_V1 ? TINY_PNG_DATA_URL : TINY_WEBP_DATA_URL,
      mimeType: url === AVATAR_V1 ? 'image/png' : 'image/webp',
      size: 16,
    }));

    const rt1 = track(
      new BrowserNaraRuntime({
        auth: makeFakeAuth({ region: 'global', userId: 'u1' }),
        controller: makeFakeController(fetch1),
        localCache: store.makeCache(),
        tabLeader: new TabConnectionLeader({ channelName: 'av-test-1', storageKey: 'av-l-1' }),
        hubChannelName: 'av-hub-1',
      }),
    );
    await rt1.bootstrap();

    const first = await rt1.fetchRemoteMedia('exec-1', AVATAR_V1, {
      thumbnail: true,
      persistAvatar: true,
    });
    expect(first.url).toBe(TINY_PNG_DATA_URL);
    expect(fetch1).toHaveBeenCalledTimes(1);
    expect(store.rows.has(`global:u1::exec-1::${AVATAR_V1}`)).toBe(true);

    await rt1.fetchRemoteMedia('exec-1', AVATAR_V2, { thumbnail: true });
    expect(store.rows.has(`global:u1::exec-1::${AVATAR_V2}`)).toBe(false);

    rt1.dispose();
    buddyAvatarCache.clear();
    remoteMediaCache.clear();

    const fetch2 = vi.fn(async (_deviceId: string, url: string) => ({
      url: url === AVATAR_V2 ? TINY_WEBP_DATA_URL : TINY_PNG_DATA_URL,
      mimeType: 'image/webp',
      size: 18,
    }));
    const rt2 = track(
      new BrowserNaraRuntime({
        auth: makeFakeAuth({ region: 'global', userId: 'u1' }),
        controller: makeFakeController(fetch2),
        localCache: store.makeCache(),
        tabLeader: new TabConnectionLeader({ channelName: 'av-test-2', storageKey: 'av-l-2' }),
        hubChannelName: 'av-hub-2',
      }),
    );
    await rt2.bootstrap();

    const hydratedHit = buddyAvatarCache.peek('exec-1', AVATAR_V1);
    expect(hydratedHit).not.toBeNull();
    expect(hydratedHit?.mimeType).toBe('image/png');

    const reloaded = await rt2.fetchRemoteMedia('exec-1', AVATAR_V1, {
      thumbnail: true,
      persistAvatar: true,
    });
    expect(reloaded.url).toBe(hydratedHit!.url);
    expect(fetch2).not.toHaveBeenCalled();

    const changed = await rt2.fetchRemoteMedia('exec-1', AVATAR_V2, {
      thumbnail: true,
      persistAvatar: true,
    });
    expect(changed.url).toBe(TINY_WEBP_DATA_URL);
    expect(fetch2).toHaveBeenCalledTimes(1);
    expect(store.rows.has(`global:u1::exec-1::${AVATAR_V2}`)).toBe(true);
  });

  it('clears memory and persisted avatar cache on logout, account switch, and runner deletion', async () => {
    const store = createPersistentStoreAdapter();
    const auth = makeFakeAuth({ region: 'global', userId: 'u1' });
    const fetch = vi.fn(async () => ({
      url: TINY_PNG_DATA_URL,
      mimeType: 'image/png',
      size: 16,
    }));

    const rt = track(
      new BrowserNaraRuntime({
        auth,
        controller: makeFakeController(fetch),
        localCache: store.makeCache(),
        tabLeader: new TabConnectionLeader({ channelName: 'av-test-3', storageKey: 'av-l-3' }),
        hubChannelName: 'av-hub-3',
      }),
    );
    await rt.bootstrap();

    await rt.fetchRemoteMedia('exec-1', AVATAR_V1, { thumbnail: true, persistAvatar: true });
    await rt.fetchRemoteMedia('exec-2', AVATAR_V2, { thumbnail: true, persistAvatar: true });
    expect(buddyAvatarCache.peek('exec-1', AVATAR_V1)).not.toBeNull();
    expect(buddyAvatarCache.peek('exec-2', AVATAR_V2)).not.toBeNull();

    await rt.deleteRunner('exec-2');
    expect(buddyAvatarCache.peek('exec-2', AVATAR_V2)).toBeNull();
    expect(store.rows.has(`global:u1::exec-2::${AVATAR_V2}`)).toBe(false);
    expect(store.rows.has(`global:u1::exec-1::${AVATAR_V1}`)).toBe(true);

    auth.switchAccount({ region: 'cn', userId: 'u2' });
    await Promise.resolve();
    expect(buddyAvatarCache.peek('exec-1', AVATAR_V1)).toBeNull();
    expect(store.rows.has(`global:u1::exec-1::${AVATAR_V1}`)).toBe(true);

    await rt.fetchRemoteMedia('exec-1', AVATAR_V2, { thumbnail: true, persistAvatar: true });
    expect(buddyAvatarCache.peek('exec-1', AVATAR_V2)).not.toBeNull();
    expect(store.rows.has(`cn:u2::exec-1::${AVATAR_V2}`)).toBe(true);

    await rt.logout();
    expect(buddyAvatarCache.peek('exec-1', AVATAR_V2)).toBeNull();
    expect(store.rows.has(`cn:u2::exec-1::${AVATAR_V2}`)).toBe(false);
    expect(store.rows.has(`global:u1::exec-1::${AVATAR_V1}`)).toBe(true);
  });

  it('degrades gracefully when persistent storage is unavailable', async () => {
    const store = createPersistentStoreAdapter();
    const fetch = vi.fn(async () => ({
      url: TINY_PNG_DATA_URL,
      mimeType: 'image/png',
      size: 16,
    }));

    const rt = track(
      new BrowserNaraRuntime({
        auth: makeFakeAuth({ region: 'global', userId: 'u-incognito' }),
        controller: makeFakeController(fetch),
        localCache: store.makeCache({ disabled: true }),
        tabLeader: new TabConnectionLeader({ channelName: 'av-test-4', storageKey: 'av-l-4' }),
        hubChannelName: 'av-hub-4',
      }),
    );
    await rt.bootstrap();

    const fetched = await rt.fetchRemoteMedia('exec-1', AVATAR_V1, {
      thumbnail: true,
      persistAvatar: true,
    });
    expect(fetched.url).toBe(TINY_PNG_DATA_URL);
    expect(store.rows.size).toBe(0);
    expect(buddyAvatarCache.peek('exec-1', AVATAR_V1)).not.toBeNull();

    const decoded = decodeDataUrlToImageBytes('data:text/html;base64,PGgxPmhpPC9oMT4=');
    expect(decoded).toBeNull();
  });

  it('rejects stale avatar fetches on scope switch during cache lookup and ignores late results after runner deletion', async () => {
    const store = createPersistentStoreAdapter();
    const auth = makeFakeAuth({ region: 'global', userId: 'u1' });
    let resolveLookup!: (value: CachedAvatarBlobEntry | null) => void;
    const baseCache = store.makeCache();
    let deferLookup = false;
    const localCache = {
      ...baseCache,
      getAvatarBlob: (scope: string, deviceId: string, url: string) => {
        if (!deferLookup) return baseCache.getAvatarBlob(scope, deviceId, url);
        return new Promise<CachedAvatarBlobEntry | null>((resolve) => {
          resolveLookup = resolve;
        });
      },
    };
    let resolveRemote!: (value: { url: string; mimeType: string; size: number }) => void;
    const fetch = vi.fn(
      () =>
        new Promise<{ url: string; mimeType: string; size: number }>((resolve) => {
          resolveRemote = resolve;
        }),
    );

    const rt = track(
      new BrowserNaraRuntime({
        auth,
        controller: makeFakeController(fetch),
        localCache,
        tabLeader: new TabConnectionLeader({ channelName: 'av-test-5', storageKey: 'av-l-5' }),
        hubChannelName: 'av-hub-5',
      }),
    );
    await rt.bootstrap();

    deferLookup = true;
    const switchedPromise = rt.fetchRemoteMedia('exec-1', AVATAR_V1, {
      thumbnail: true,
      persistAvatar: true,
    });
    auth.switchAccount({ region: 'cn', userId: 'u2' });
    resolveLookup(null);
    await expect(switchedPromise).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    expect(fetch).not.toHaveBeenCalled();

    deferLookup = false;
    const inFlightDelete = rt.fetchRemoteMedia('exec-del', AVATAR_V2, {
      thumbnail: true,
      persistAvatar: true,
    });
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    await rt.deleteRunner('exec-del');
    resolveRemote({ url: TINY_WEBP_DATA_URL, mimeType: 'image/webp', size: 16 });
    await inFlightDelete;
    expect(buddyAvatarCache.peek('exec-del', AVATAR_V2)).toBeNull();
    expect(store.rows.has(`cn:u2::exec-del::${AVATAR_V2}`)).toBe(false);

    buddyAvatarCache.setScope('cn:u2');
    buddyAvatarCache.storeBytes(
      'cn:u2',
      'exec-follower',
      AVATAR_V1,
      new Uint8Array([1, 2, 3]).buffer,
      'image/png',
    );
    rt.state.handleRemoteHubEvent(
      { type: 'runner-removed', data: { deviceId: 'exec-follower' } },
      {
        fromLeaderTabId: rt.tabLeader.getLeaderTabId() ?? 'leader-tab',
        hasAccountScope: true,
        accountScope: 'cn:u2',
      },
    );
    expect(buddyAvatarCache.peek('exec-follower', AVATAR_V1)).toBeNull();
  });

  it('rejects oversized avatar payloads before buffering and defers revoking pinned evicted memory entries', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const skipped = await extractAvatarImageBytes({
      url: 'https://cdn.example.com/huge.png',
      mimeType: 'image/png',
      size: MAX_SINGLE_AVATAR_BYTES + 1,
    });
    expect(skipped).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    const cache = new BuddyAvatarMemoryCache();
    cache.setScope('global:u1');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const firstUrl = `cindy-media://blobs/${'0'.repeat(64)}.png`;
    cache.storeBytes('global:u1', 'exec-1', firstUrl, new Uint8Array([1, 2]).buffer, 'image/png');
    const lease = cache.acquire('exec-1', firstUrl);
    expect(lease?.isActive()).toBe(true);

    for (let i = 1; i <= 260; i += 1) {
      const hex = i.toString(16).padStart(64, '0');
      cache.storeBytes(
        'global:u1',
        'exec-1',
        `cindy-media://blobs/${hex}.png`,
        new Uint8Array([i & 255]).buffer,
        'image/png',
      );
    }

    expect(cache.peek('exec-1', firstUrl)).toBeNull();
    expect(lease?.isActive()).toBe(true);
    expect(revokeSpy).not.toHaveBeenCalledWith(lease!.url);

    lease?.release();
    expect(lease?.isActive()).toBe(false);
    expect(revokeSpy).toHaveBeenCalledWith(lease!.url);
    cache.clear();
  });

  it('logs throttled safe fallback warnings without URLs on capture errors and stays silent on abort', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const signedUrl = 'https://oss.example.com/avatar.png?X-Amz-Signature=secret123';
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));

    expect(await extractAvatarImageBytes({ url: signedUrl, mimeType: 'image/png' })).toBeNull();
    expect(await extractAvatarImageBytes({ url: signedUrl, mimeType: 'image/png' })).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('secret123');
    expect(warnSpy.mock.calls[0]?.[1]).toEqual({
      op: 'avatar_cache_capture',
      stage: 'http',
      code: 'HTTP_403',
    });

    const controller = new AbortController();
    controller.abort();
    expect(
      await extractAvatarImageBytes(
        { url: signedUrl, mimeType: 'image/png' },
        { signal: controller.signal },
      ),
    ).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
