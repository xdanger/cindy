import { describe, expect, it, vi } from 'vitest';
import {
  DIAGNOSTICS_ENABLED_KEY,
  DIAGNOSTICS_QUEUE_PREFIX,
  DiagnosticsReporter,
  classifySyncErrorCode,
  redactDiagnosticText,
  sanitizeDiagnosticRoute,
} from './diagnosticsReporter';
import { INITIAL_SYNC_DIAGNOSTICS } from './syncDiagnostics';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function listQueueKeys(storage: Storage): string[] {
  const out: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (k && k.startsWith(DIAGNOSTICS_QUEUE_PREFIX)) out.push(k);
  }
  return out;
}

describe('diagnosticsReporter redaction & sanitization', () => {
  it('redacts auth schemes, quoted keys, JWTs, API keys, URL query secrets, emails, and user home paths', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.signature12345678';
    const raw = [
      'token=Bearer super-secret-token-value',
      'token=bare_opaque_tok auth=opaque_auth_val session_key=sess_opaque_999',
      'access_token="opaque_1234567890" password=\'my-secret-pw\' api_key="bare_quoted_key"',
      '{"x-api-key":"sk-live-secret-999999999999","refreshToken":"rt_abcdef123456","auth":"quoted_auth_secret"}',
      'Failed response: {\\"access_token\\":\\"escaped_opaque_1234567890\\",\\"x-api-key\\":\\"escaped_key_999\\"}',
      'Authorization: AgentNet signed-payload-1234567890',
      `jwt=${jwt}`,
      'https://runcindy.com/proxy/cn/device-link/ws?ws_ticket=abc12345&foo=bar',
      'user alice@example.com failed at /Users/xdanger/Work/secret/file.ts and C:\\Users\\alice\\docs\\a.txt',
    ].join('\n');

    const redacted = redactDiagnosticText(raw, 2000);
    expect(redacted).not.toContain('super-secret-token-value');
    expect(redacted).not.toContain('bare_opaque_tok');
    expect(redacted).not.toContain('opaque_auth_val');
    expect(redacted).not.toContain('sess_opaque_999');
    expect(redacted).not.toContain('opaque_1234567890');
    expect(redacted).not.toContain('my-secret-pw');
    expect(redacted).not.toContain('bare_quoted_key');
    expect(redacted).not.toContain('sk-live-secret-999999999999');
    expect(redacted).not.toContain('rt_abcdef123456');
    expect(redacted).not.toContain('quoted_auth_secret');
    expect(redacted).not.toContain('escaped_opaque_1234567890');
    expect(redacted).not.toContain('escaped_key_999');
    expect(redacted).not.toContain('signed-payload-1234567890');
    expect(redacted).not.toContain(jwt);
    expect(redacted).not.toContain('abc12345');
    expect(redacted).not.toContain('alice@example.com');
    expect(redacted).not.toContain('/Users/xdanger/');
    expect(redacted).not.toContain('C:\\Users\\alice\\');
    expect(redacted).toContain('foo=bar');
    expect(redacted).toContain('/Users/[REDACTED]/');
    expect(redacted).toContain('C:\\Users\\[REDACTED]\\');
  });

  it('sanitizes dynamic routes and classifies sync error strings into bounded codes', () => {
    expect(sanitizeDiagnosticRoute('/threads/ses_abc123?token=secret#top')).toBe('/threads/:id');
    expect(sanitizeDiagnosticRoute('/buddy/dev-123/chat')).toBe('/buddy/:id');
    expect(sanitizeDiagnosticRoute('/status/logs?filter=err')).toBe('/status/logs');
    expect(classifySyncErrorCode('Request timed out after 15000ms')).toBe('SYNC_TIMEOUT');
    expect(classifySyncErrorCode('CHANNEL_NOT_ALLOWED on My MacBook')).toBe('SYNC_CHANNEL_NOT_ALLOWED');
    expect(classifySyncErrorCode('Device offline')).toBe('SYNC_OFFLINE');
    expect(classifySyncErrorCode('Arbitrary user device error')).toBe('SYNC_FAILED');
  });
});

describe('DiagnosticsReporter lifecycle, batching & concurrency', () => {
  it('stays disabled by default and ignores events until enabled', () => {
    const storage = createMemoryStorage();
    const fetchMock = vi.fn();
    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getRoute: () => '/status/logs',
    });

    expect(reporter.isEnabled()).toBe(false);
    reporter.record({ level: 'error', category: 'runtime-error', message: 'Boom' });
    expect(reporter.getStatus().pendingCount).toBe(0);
    expect(listQueueKeys(storage)).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    reporter.dispose();
  });

  it('deduplicates burst errors, flushes authenticated batches, and purges queue when disabled', async () => {
    let clock = 1_700_000_000_000;
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');

    const sentPayloads: unknown[] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer tok-user-1');
      sentPayloads.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, batchId: 'b-1', stored: 1 }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });

    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
      getBuildVersion: () => '20261201-abc1234',
      getRoute: () => '/threads/thread-secret-999',
      getLocale: () => 'zh-CN',
      getUserAgent: () => 'TestAgent/1.0',
      getOnline: () => true,
    });

    reporter.setAuthProvider(async () => ({ token: 'tok-user-1', region: 'cn' }));

    reporter.record({ level: 'error', category: 'sync-error', code: 'SYNC_TIMEOUT', message: 'Runner timeout Bearer secret12345' });
    clock += 2_000;
    reporter.record({ level: 'error', category: 'sync-error', code: 'SYNC_TIMEOUT', message: 'Runner timeout Bearer secret12345' });
    expect(reporter.getStatus().pendingCount).toBe(1);

    const outcome = await reporter.flush({ force: true });
    expect(outcome).toEqual({ ok: true, stored: 1, batchId: 'b-1' });
    expect(reporter.getStatus().pendingCount).toBe(0);
    expect(sentPayloads).toHaveLength(1);
    const batch = sentPayloads[0] as { region: string; buildVersion: string; events: Array<{ message: string; route: string; meta?: { repeatCount?: number } }> };
    expect(batch.region).toBe('cn');
    expect(batch.buildVersion).toBe('20261201-abc1234');
    expect(batch.events).toHaveLength(1);
    expect(batch.events[0]!.message).not.toContain('secret12345');
    expect(batch.events[0]!.route).toBe('/threads/:id');
    expect(batch.events[0]!.meta?.repeatCount).toBe(2);

    // Turning the switch off purges any buffered events from memory and storage.
    reporter.record({ level: 'warn', category: 'transport-issue', code: 'OFFLINE', message: 'Controller issue: OFFLINE' });
    expect(reporter.getStatus().pendingCount).toBe(1);
    expect(listQueueKeys(storage)).toHaveLength(1);

    reporter.setEnabled(false);
    expect(reporter.getStatus().pendingCount).toBe(0);
    expect(storage.getItem(DIAGNOSTICS_ENABLED_KEY)).toBeNull();
    expect(listQueueKeys(storage)).toHaveLength(0);
    reporter.dispose();
  });

  it('bounds batch payload below 28 KiB UTF-8 so large error bursts split cleanly without 413', async () => {
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    const bodySizes: number[] = [];

    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const bytes = new TextEncoder().encode(body).byteLength;
      bodySizes.push(bytes);
      expect(bytes).toBeLessThanOrEqual(28 * 1024);
      const parsed = JSON.parse(body) as { events: unknown[] };
      return new Response(JSON.stringify({ ok: true, batchId: `b-${bodySizes.length}`, stored: parsed.events.length }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });

    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getBuildVersion: () => '20261201-bytecap',
      getOnline: () => true,
    });
    reporter.setAuthProvider(async () => ({ token: 'tok', region: 'cn' }));

    // 20 distinct large events (~2.4 KiB each = ~48 KiB total) must split into multiple <= 28 KiB batches.
    for (let i = 0; i < 20; i += 1) {
      reporter.record({
        level: 'error',
        category: 'runtime-error',
        code: `ERR_${i}`,
        message: `Error #${i} ${'m'.repeat(550)}`,
        stack: `Stack #${i}\n${'at fn (app.js:1:1)\n'.repeat(90)}`,
      });
    }

    while (reporter.getStatus().pendingCount > 0) {
      const res = await reporter.flush({ force: true });
      expect(res.ok).toBe(true);
    }
    expect(bodySizes.length).toBeGreaterThanOrEqual(2);
    expect(reporter.getStatus().pendingCount).toBe(0);
    reporter.dispose();
  });

  it('prevents concurrent overlapping flush calls while auth resolves and removes only acknowledged IDs', async () => {
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');

    let resolveAuth!: (val: { token: string; region: 'cn' }) => void;
    let resolvePost!: (val: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvePost = resolve;
        }),
    );

    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getOnline: () => true,
    });
    reporter.setAuthProvider(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        }),
    );

    reporter.record({ level: 'error', category: 'runtime-error', message: 'First crash' });

    const p1 = reporter.flush({ force: true });
    const p2 = reporter.flush({ force: true });
    expect(await p2).toEqual({ ok: false, stored: 0, error: 'Upload already in flight' });

    resolveAuth({ token: 'tok-concurrent', region: 'cn' });
    await Promise.resolve();
    await Promise.resolve();

    // Clear queue mid-flight and add a brand-new event: the old 202 must NOT delete the new event.
    reporter.clearPendingQueue();
    reporter.record({ level: 'error', category: 'runtime-error', message: 'Second crash after clear' });

    resolvePost(new Response(JSON.stringify({ ok: true, batchId: 'old', stored: 1 }), { status: 202 }));
    await p1;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reporter.getStatus().pendingCount).toBe(1);
    reporter.dispose();
  });

  it('honors Retry-After deadlines, preserves provenance across orphaned reload adoption, and avoids live-tab duplication', async () => {
    let clock = 1_700_000_000_000;
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');

    const sentBatches: Array<{ buildVersion: string; clientSessionId: string; events: unknown[] }> = [];
    let nextStatus = 429;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (nextStatus === 429) {
        return new Response(JSON.stringify({ error: 'limited' }), {
          status: 429,
          headers: { 'retry-after': '60' },
        });
      }
      sentBatches.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, batchId: 'ok-1', stored: 1 }), { status: 202 });
    });

    const tabA = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
      getBuildVersion: () => 'build-old-v1',
      getOnline: () => true,
    });
    tabA.setAuthProvider(async () => ({ token: 'tok', region: 'global' }));
    tabA.record({ level: 'error', category: 'runtime-error', message: 'Old build crash' });

    // 429 with Retry-After: 60s must prevent BOTH automatic and forced retries at +30s
    const rateLimited = await tabA.flush({ force: true });
    expect(rateLimited.ok).toBe(false);
    clock += 30_000;
    const stillBackedOff = await tabA.flush();
    expect(stillBackedOff.error).toBe('Rate limited');
    const forcedStillLimited = await tabA.flush({ force: true });
    expect(forcedStillLimited.error).toBe('Rate limited');

    // A live sibling tab opened while tabA is active does NOT steal tabA's active queue.
    const liveSibling = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
      getBuildVersion: () => 'build-new-v2',
      getOnline: () => true,
    });
    expect(liveSibling.getStatus().pendingCount).toBe(0);
    liveSibling.dispose();

    // After tabA becomes stale (> 60s without heartbeat), a reloaded tab on build-new-v2 adopts
    // tabA's queue once and preserves `build-old-v1` provenance in the uploaded envelope.
    clock += 70_000;
    nextStatus = 202;
    const reloadedTab = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
      getBuildVersion: () => 'build-new-v2',
      getOnline: () => true,
    });
    reloadedTab.setAuthProvider(async () => ({ token: 'tok', region: 'global' }));
    expect(reloadedTab.getStatus().pendingCount).toBe(1);

    const adoptedRes = await reloadedTab.flush({ force: true });
    expect(adoptedRes.ok).toBe(true);
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0]!.buildVersion).toBe('build-old-v1');

    // Manual snapshot works cleanly with structured status only
    const snapOutcome = await reloadedTab.sendSnapshot({
      controller: {
        status: 'online',
        primaryEncrypted: true,
        agentNetActive: true,
        issue: null,
        linkedDeviceIds: ['dev-1'],
        recentLogs: [],
      },
      syncDiag: INITIAL_SYNC_DIAGNOSTICS,
      onlineRunners: 1,
      totalRunners: 2,
    });
    expect(snapOutcome.ok).toBe(true);

    tabA.dispose();
    reloadedTab.dispose();
  });

  it('preserves repeated errors recorded while an upload is in flight and purges sibling queues on sign-out', async () => {
    let clock = 1_700_000_000_000;
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    // Seed an orphaned sibling tab queue from account A
    storage.setItem(
      `${DIAGNOSTICS_QUEUE_PREFIX}dead-sibling`,
      JSON.stringify({
        updatedAt: clock - 120_000,
        orphaned: true,
        entries: [
          {
            buildVersion: 'v1',
            clientSessionId: 'dead-sibling',
            accountScope: 'cn:account-A',
            event: { ts: clock - 10_000, level: 'error', category: 'runtime-error', message: 'Account A error' },
          },
        ],
      }),
    );

    let resolveFirstPost!: (res: Response) => void;
    const postedCounts: number[] = [];
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { events: Array<{ meta?: { repeatCount?: number } }> };
      postedCounts.push(parsed.events.length);
      if (postedCounts.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstPost = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, batchId: 'b2', stored: 1 }), { status: 202 }));
    });

    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
      getOnline: () => true,
    });
    // Account B signs in -> adopted account-A entry must be dropped, not uploaded under account B.
    reporter.setAuthProvider(async () => ({ token: 'tok-B', region: 'cn', accountScope: 'cn:account-B' }));
    const dropRes = await reporter.flush({ force: true });
    expect(dropRes).toEqual({ ok: true, stored: 0 });
    expect(fetchMock).not.toHaveBeenCalled();

    // Record an error, start upload, then record an identical error 1s later while POST is in flight.
    reporter.record({ level: 'error', category: 'runtime-error', code: 'E1', message: 'Same crash' });
    const inFlight = reporter.flush({ force: true });
    await Promise.resolve();
    await Promise.resolve();

    clock += 1_000;
    reporter.record({ level: 'error', category: 'runtime-error', code: 'E1', message: 'Same crash' });
    resolveFirstPost(new Response(JSON.stringify({ ok: true, batchId: 'b1', stored: 1 }), { status: 202 }));
    await inFlight;

    // Second occurrence must remain queued instead of being swallowed by the in-flight entry.
    expect(reporter.getStatus().pendingCount).toBe(1);

    // Seed another orphaned sibling queue and sign out -> ALL persisted queues must be purged.
    storage.setItem(
      `${DIAGNOSTICS_QUEUE_PREFIX}another-closed-tab`,
      JSON.stringify({ updatedAt: clock, orphaned: true, entries: [] }),
    );
    reporter.clearPendingQueue();
    expect(listQueueKeys(storage)).toHaveLength(0);
    reporter.dispose();
  });

  it('refreshes token once on 401 for the same account scope and backs off when auth provider throws', async () => {
    let clock = 1_700_000_000_000;
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');

    const seenTokens: string[] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenTokens.push(auth);
      if (auth === 'Bearer expired-tok') {
        return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, batchId: 'b-refreshed', stored: 1 }), { status: 202 });
    });

    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => clock,
      getOnline: () => true,
    });
    reporter.setAuthProvider(async (opts) => ({
      token: opts?.forceRefresh ? 'fresh-tok' : 'expired-tok',
      region: 'cn',
      accountScope: 'cn:acc-1',
    }));

    reporter.record({ level: 'error', category: 'runtime-error', message: 'Needs refresh' });
    const res = await reporter.flush({ force: true });
    expect(res.ok).toBe(true);
    expect(seenTokens).toEqual(['Bearer expired-tok', 'Bearer fresh-tok']);
    expect(reporter.getStatus().pendingCount).toBe(0);

    // When authProvider throws, backoff prevents immediate automatic retry.
    reporter.setAuthProvider(async () => {
      throw new Error('Auth service down');
    });
    reporter.record({ level: 'error', category: 'runtime-error', message: 'Auth down' });
    const failed = await reporter.flush({ force: true });
    expect(failed.ok).toBe(false);
    const backedOff = await reporter.flush();
    expect(backedOff.error).toBe('Backed off');
    reporter.dispose();
  });

  it('still uploads in-memory events when localStorage quota is full, and drops already-adopted persisted events', async () => {
    const baseStorage = createMemoryStorage();
    baseStorage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    const quotaFullStorage: Storage = {
      ...baseStorage,
      get length() {
        return baseStorage.length;
      },
      getItem: (k) => baseStorage.getItem(k),
      key: (i) => baseStorage.key(i),
      removeItem: (k) => baseStorage.removeItem(k),
      clear: () => baseStorage.clear(),
      setItem: (k, v) => {
        if (k.startsWith(DIAGNOSTICS_QUEUE_PREFIX)) {
          throw new Error('QuotaExceededError');
        }
        baseStorage.setItem(k, v);
      },
    };

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, batchId: 'b-mem', stored: 1 }), { status: 202 }));
    const memReporter = new DiagnosticsReporter({
      storage: quotaFullStorage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getOnline: () => true,
    });
    memReporter.setAuthProvider(async () => ({ token: 'tok', region: 'cn', accountScope: 'cn:u1' }));
    memReporter.record({ level: 'error', category: 'runtime-error', message: 'In-memory crash under full storage' });
    const res = await memReporter.flush({ force: true });
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    memReporter.dispose();

    // When persisted entries WERE stored and later adopted (key removed) by another tab, flush drops them.
    const sharedStorage = createMemoryStorage();
    sharedStorage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    const suspendedFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, stored: 1 }), { status: 202 }));
    const suspendedTab = new DiagnosticsReporter({
      storage: sharedStorage,
      fetchImpl: suspendedFetch as unknown as typeof fetch,
      getOnline: () => true,
    });
    suspendedTab.setAuthProvider(async () => ({ token: 'tok', region: 'cn', accountScope: 'cn:u1' }));
    suspendedTab.record({ level: 'error', category: 'runtime-error', message: 'Persisted before suspend' });
    expect(listQueueKeys(sharedStorage)).toHaveLength(1);
    // Simulate another tab adopting and deleting the key while this tab was suspended, then recording a new error.
    for (const k of listQueueKeys(sharedStorage)) sharedStorage.removeItem(k);
    suspendedTab.record({ level: 'error', category: 'runtime-error', message: 'New error after resume' });

    expect(suspendedTab.getStatus().pendingCount).toBe(1);
    const resumedFlush = await suspendedTab.flush({ force: true });
    expect(resumedFlush).toEqual({ ok: true, stored: 1, batchId: undefined });
    expect(suspendedFetch).toHaveBeenCalledTimes(1);
    const uploadedBody = JSON.parse(String((suspendedFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as {
      events: Array<{ message: string }>;
    };
    expect(uploadedBody.events.map((e) => e.message)).toEqual(['New error after resume']);
    suspendedTab.dispose();
  });

  it('reclaims its own orphaned queue on BFCache restore when not adopted by another tab', async () => {
    const storage = createMemoryStorage();
    storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, batchId: 'bf-1', stored: 1 }), { status: 202 }));

    const reporter = new DiagnosticsReporter({
      storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      getOnline: () => true,
    });
    reporter.setAuthProvider(async () => ({ token: 'tok', region: 'cn', accountScope: 'cn:u1' }));

    reporter.record({ level: 'error', category: 'runtime-error', message: 'Offline crash before bfcache' });
    const [ownKey] = listQueueKeys(storage);
    expect(ownKey).toBeTruthy();

    // Simulate pagehide handoff (orphaned=true in storage, cleared in-memory) followed by BFCache pageshow.
    const raw = JSON.parse(storage.getItem(ownKey!)!) as { updatedAt: number; orphaned: boolean; entries: unknown[] };
    storage.setItem(ownKey!, JSON.stringify({ ...raw, orphaned: true }));
    // Clear in-memory queue only (simulating pagehide without wiping storage)
    (reporter as unknown as { queue: unknown[]; persistedEntryIds: Set<number> }).queue = [];
    (reporter as unknown as { persistedEntryIds: Set<number> }).persistedEntryIds.clear();

    const reclaimed = reporter.reclaimOwnOrphanedQueue();
    expect(reclaimed).toBe(1);
    expect(reporter.getStatus().pendingCount).toBe(1);

    const res = await reporter.flush({ force: true });
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    reporter.dispose();
  });

  it('adopts a departed in-flight tab queue once its 60s lease expires on periodic tick', async () => {
    vi.useFakeTimers();
    try {
      let clock = 1_700_000_000_000;
      const storage = createMemoryStorage();
      storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
      // Seed a departed tab queue that was still non-orphaned (in-flight when old tab closed).
      storage.setItem(
        `${DIAGNOSTICS_QUEUE_PREFIX}departed-tab`,
        JSON.stringify({
          updatedAt: clock,
          orphaned: false,
          entries: [
            {
              buildVersion: 'v1',
              clientSessionId: 'departed-tab',
              accountScope: 'cn:u1',
              event: { ts: clock, level: 'error', category: 'runtime-error', message: 'Stranded in-flight error' },
            },
          ],
        }),
      );

      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, batchId: 'b-adopted', stored: 1 }), { status: 202 }));
      const reporter = new DiagnosticsReporter({
        storage,
        fetchImpl: fetchMock as unknown as typeof fetch,
        now: () => clock,
        getOnline: () => true,
      });
      reporter.setAuthProvider(async () => ({ token: 'tok', region: 'cn', accountScope: 'cn:u1' }));
      // Immediately on startup, queue is fresh (< 60s), so it is not prematurely stolen.
      expect(reporter.getStatus().pendingCount).toBe(0);

      // Start periodic timer via enable transition or global listeners; advance past 60s lease.
      (reporter as unknown as { ensurePeriodicTimer(): void }).ensurePeriodicTimer();
      clock += 65_000;
      await vi.advanceTimersByTimeAsync(30_000);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(reporter.getStatus().pendingCount).toBe(0);
      reporter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
