import { describe, expect, it, vi } from 'vitest';
import {
  DIAGNOSTICS_ENABLED_KEY,
  DIAGNOSTICS_QUEUE_PREFIX,
  DiagnosticsReporter,
  bucketMediaSizeBytes,
  classifyMediaUploadErrorCode,
  classifySyncErrorCode,
  redactDiagnosticText,
  sanitizeDiagnosticRoute,
  sanitizeMediaUploadDiagnosticErrorCode,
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

  it('classifies attachment upload errors into bounded diagnostic codes and size buckets', () => {
    expect(classifyMediaUploadErrorCode(Object.assign(new Error('quota'), { code: 'MEDIA_QUOTA', status: 429 }))).toBe(
      'UPLOAD_MEDIA_QUOTA',
    );
    expect(classifyMediaUploadErrorCode(new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE'))).toBe(
      'UPLOAD_PEER_UNAVAILABLE',
    );
    expect(classifyMediaUploadErrorCode(Object.assign(new Error('large'), { status: 413 }))).toBe('UPLOAD_TOO_LARGE');
    expect(classifyMediaUploadErrorCode(Object.assign(new Error('unauth'), { status: 401 }))).toBe(
      'UPLOAD_UNAUTHORIZED',
    );
    expect(classifyMediaUploadErrorCode(Object.assign(new Error('busy'), { status: 429 }))).toBe(
      'UPLOAD_RATE_LIMITED',
    );
    expect(
      classifyMediaUploadErrorCode(Object.assign(new Error('timeout'), { code: 'OSS_PUT_TIMEOUT', status: 504 })),
    ).toBe('UPLOAD_TIMEOUT');
    expect(
      classifyMediaUploadErrorCode(Object.assign(new Error('token timeout'), { code: 'REQUEST_TIMEOUT' })),
    ).toBe('UPLOAD_TIMEOUT');
    expect(classifyMediaUploadErrorCode(new DOMException('timed out', 'AbortError'))).toBe('UPLOAD_TIMEOUT');
    expect(
      classifyMediaUploadErrorCode(Object.assign(new Error('rejected'), { code: 'OSS_PUT_REJECTED', status: 502 })),
    ).toBe('UPLOAD_STORAGE_REJECTED');
    expect(
      classifyMediaUploadErrorCode(Object.assign(new Error('direct 403'), { code: 'OSS_PUT_REJECTED', status: 403 })),
    ).toBe('UPLOAD_STORAGE_REJECTED');
    expect(classifyMediaUploadErrorCode(new TypeError('Load failed'))).toBe('UPLOAD_NETWORK_ERROR');
    expect(classifyMediaUploadErrorCode(new Error('mystery failure'))).toBe('UPLOAD_FAILED');

    expect(sanitizeMediaUploadDiagnosticErrorCode('OSS_PUT_REJECTED')).toBe('OSS_PUT_REJECTED');
    expect(sanitizeMediaUploadDiagnosticErrorCode(' http_503 ')).toBe('HTTP_503');
    expect(sanitizeMediaUploadDiagnosticErrorCode('CUSTOM_SECRET_CODE')).toBeNull();
    expect(sanitizeMediaUploadDiagnosticErrorCode('/Users/alice/secret.las')).toBeNull();
    expect(sanitizeMediaUploadDiagnosticErrorCode(123)).toBeNull();

    expect(bucketMediaSizeBytes(512)).toBe('<1MB');
    expect(bucketMediaSizeBytes(2 * 1024 * 1024)).toBe('1-10MB');
    expect(bucketMediaSizeBytes(25 * 1024 * 1024)).toBe('10-50MB');
    expect(bucketMediaSizeBytes(75 * 1024 * 1024)).toBe('50-100MB');
    expect(bucketMediaSizeBytes(150 * 1024 * 1024)).toBe('>100MB');
  });

  // Test value (§3.2):
  // - Entry & observable behavior: `classifySyncErrorCode(rawError, rawCode)` returns bounded `SYNC_*` codes.
  // - Bug basis: Production Nara diagnostics (`buildVersion: 73721b42c1`) misclassified Device-Link
  //   `INVOKE_TIMEOUT` ("no invoke-result within 12000ms after first socket write") and `BACKPRESSURE`
  //   ("request expired before socket write within 12000ms") as generic `SYNC_FAILED`.
  // - Coverage gap: Existing test only checked 4 raw strings with no structured `rawCode` or Device-Link wording.
  // - Minimal failing input: `classifySyncErrorCode('no invoke-result within 12000ms after first socket write', 'INVOKE_TIMEOUT')`.
  // - Tier: unit (pure function, <10ms).
  it.each<[string | undefined, string | undefined, string]>([
    // Structured error codes take precedence over wording and never leak arbitrary strings
    ['no invoke-result within 12000ms after first socket write', 'INVOKE_TIMEOUT', 'SYNC_TIMEOUT'],
    ['opaque failure', 'RPC_TIMEOUT', 'SYNC_TIMEOUT'],
    ['opaque failure', 'LEADER_TIMEOUT', 'SYNC_TIMEOUT'],
    ['opaque failure', 'AGENT_NET_REQUEST_TIMEOUT', 'SYNC_TIMEOUT'],
    ['opaque failure', 'TIMEOUT', 'SYNC_TIMEOUT'],
    ['opaque failure', 'REQUEST_TIMEOUT', 'SYNC_TIMEOUT'],
    ['opaque failure', 'ABORTED', 'SYNC_TIMEOUT'],
    ['opaque failure', '  invoke_timeout  ', 'SYNC_TIMEOUT'],
    ['relay authentication timed out before socket write', 'BACKPRESSURE', 'SYNC_BACKPRESSURE'],
    ['opaque failure', 'PEER_RESET', 'SYNC_PEER_RESET'],
    ['opaque failure', 'DEVICE_OFFLINE', 'SYNC_OFFLINE'],
    ['not online within 15000ms', 'NOT_CONNECTED', 'SYNC_NOT_CONNECTED'],
    ['control link is closed', 'LINK_NOT_OPEN', 'SYNC_LINK_CLOSED'],
    // Agent-Net recovery wrappers carrying explicit auth/backlog/protocol causes preserve them
    ['session UNAUTHORIZED', 'DEVICE_OFFLINE', 'SYNC_UNAUTHORIZED'],
    ['Agent-Net session lost: session UNAUTHORIZED', 'PEER_RESET', 'SYNC_UNAUTHORIZED'],
    ['Agent-Net session lost: ACCESS_REVOKED', 'LINK_NOT_OPEN', 'SYNC_UNAUTHORIZED'],
    ['session AGENT_NET_SESSION_BACKLOG', 'DEVICE_OFFLINE', 'SYNC_BACKPRESSURE'],
    ['Agent-Net session lost: session AGENT_NET_SESSION_BACKLOG', 'PEER_RESET', 'SYNC_BACKPRESSURE'],
    ['session AGENT_NET_SESSION_FRAME_INVALID', 'DEVICE_OFFLINE', 'SYNC_PROTOCOL_ERROR'],
    ['session AGENT_NET_SESSION_FRAME_TOO_LARGE', 'PEER_RESET', 'SYNC_PROTOCOL_ERROR'],
    // Device-Link abandonReliablePending() wraps per-runner/link failures in NOT_CONNECTED
    ['relay rejected reliable link (DEVICE_OFFLINE)', 'NOT_CONNECTED', 'SYNC_OFFLINE'],
    ['relay rejected reliable link (REMOTE_DISABLED)', 'NOT_CONNECTED', 'SYNC_REMOTE_DISABLED'],
    ['control link closed by peer', 'NOT_CONNECTED', 'SYNC_LINK_CLOSED'],
    ['control link closed locally (revoked)', 'NOT_CONNECTED', 'SYNC_UNAUTHORIZED'],
    ['reliable link stalled; pending abandoned', 'NOT_CONNECTED', 'SYNC_LINK_CLOSED'],
    ['opaque failure', 'DEVICE_LINK_UNAVAILABLE', 'SYNC_OFFLINE'],
    ['opaque failure', 'AGENT_NET_UNAVAILABLE', 'SYNC_OFFLINE'],
    ['remote control is disabled by the target', 'REMOTE_DISABLED', 'SYNC_REMOTE_DISABLED'],
    ['opaque failure', 'CHANNEL_NOT_ALLOWED', 'SYNC_CHANNEL_NOT_ALLOWED'],
    ['opaque failure', 'ACCESS_REVOKED', 'SYNC_UNAUTHORIZED'],
    ['opaque failure', 'UNAUTHORIZED', 'SYNC_UNAUTHORIZED'],
    ['opaque failure', 'FORBIDDEN', 'SYNC_UNAUTHORIZED'],
    ['opaque failure', 'HTTP_401', 'SYNC_UNAUTHORIZED'],
    ['opaque failure', 'HTTP_403', 'SYNC_UNAUTHORIZED'],
    ['opaque failure', 'RATE_LIMITED', 'SYNC_RATE_LIMITED'],
    ['opaque failure', 'HTTP_429', 'SYNC_RATE_LIMITED'],
    ['opaque failure', 'HTTP_502', 'SYNC_NETWORK_ERROR'],
    ['opaque failure', 'HTTP_503', 'SYNC_NETWORK_ERROR'],
    ['opaque failure', 'HTTP_504', 'SYNC_NETWORK_ERROR'],
    [undefined, 'INVOKE_TIMEOUT', 'SYNC_TIMEOUT'],
    // Unknown or prototype-like codes must fall back safely without leaking raw code text
    ['Request timed out on My MacBook', 'CUSTOM_DEVICE_ERR', 'SYNC_TIMEOUT'],
    ['Arbitrary failure on My MacBook', 'CUSTOM_DEVICE_ERR', 'SYNC_FAILED'],
    ['Arbitrary failure', '__proto__', 'SYNC_FAILED'],
    ['Arbitrary failure', 'constructor', 'SYNC_FAILED'],
    [undefined, 'CUSTOM_DEVICE_ERR', 'SYNC_FAILED'],
    // Device-Link raw message patterns when structured code is absent
    ['no invoke-result within 12000ms after first socket write', undefined, 'SYNC_TIMEOUT'],
    ['no link-accept within 12000ms after first socket write', undefined, 'SYNC_TIMEOUT'],
    ['request expired before socket write within 12000ms', undefined, 'SYNC_BACKPRESSURE'],
    ['control link is closed', undefined, 'SYNC_LINK_CLOSED'],
    ['not connected to relay', undefined, 'SYNC_NOT_CONNECTED'],
    ['peer_reset during sync', undefined, 'SYNC_PEER_RESET'],
    ['remote control is disabled by the target', undefined, 'SYNC_REMOTE_DISABLED'],
    ['access_revoked by host', undefined, 'SYNC_UNAUTHORIZED'],
    [undefined, undefined, 'SYNC_UNKNOWN'],
    ['   ', '   ', 'SYNC_UNKNOWN'],
  ])('classifies (%s, %s) -> %s', (rawError, rawCode, expected) => {
    expect(classifySyncErrorCode(rawError, rawCode)).toBe(expected);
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

  it('keeps sync errors from different leader builds or tab roles separate within the dedupe window', () => {
    const storage = createMemoryStorage();
    const reporter = new DiagnosticsReporter({
      storage,
      now: () => 1_700_000_000_000,
      getOnline: () => false,
      getBuildVersion: () => 'new-build',
    });
    reporter.setEnabled(true);
    const base = {
      level: 'error' as const,
      category: 'sync-error' as const,
      code: 'SYNC_TIMEOUT',
      runnerId: 'runner-1',
      message: 'Runner sync failed (SYNC_TIMEOUT)',
    };
    reporter.record({ ...base, ts: 1_000, meta: { tabRole: 'standby', leaderBuildVersion: 'old-build' } });
    reporter.record({ ...base, ts: 2_000, meta: { tabRole: 'standby', leaderBuildVersion: 'new-build' } });
    reporter.record({ ...base, ts: 3_000, meta: { tabRole: 'leader' } });
    reporter.record({ ...base, ts: 4_000, meta: { tabRole: 'leader' } });

    expect(reporter.getStatus().pendingCount).toBe(3);
    reporter.dispose();
  });

  it('records securitypolicyviolation directives without leaking blocked URI query strings', () => {
    const docListeners = new Map<string, Set<(ev: unknown) => void>>();
    const winListeners = new Map<string, Set<(ev: unknown) => void>>();
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      location: { pathname: '/status' },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        winListeners.get(type)?.delete(fn);
      },
    } as unknown as Window & typeof globalThis;
    globalThis.document = {
      visibilityState: 'visible',
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    } as unknown as Document;

    try {
      const storage = createMemoryStorage();
      const reporter = new DiagnosticsReporter({
        storage,
        now: () => 1_700_000_000_000,
        getOnline: () => false,
      });
      reporter.setEnabled(true);
      const cleanup = reporter.installGlobalListeners();
      for (const fn of docListeners.get('securitypolicyviolation') ?? []) {
        fn({
          effectiveDirective: 'connect-src',
          violatedDirective: 'connect-src',
          disposition: 'report',
          blockedURI: 'https://localhost/proxy/diagnostics',
        });
        fn({
          effectiveDirective: 'script-src',
          violatedDirective: 'script-src',
          disposition: 'enforce',
          blockedURI: 'https://localhost/proxy/diagnostics',
        });
        fn({
          effectiveDirective: 'connect-src',
          violatedDirective: 'connect-src',
          disposition: 'enforce',
          blockedURI: 'https://evil.example/secret?token=abc',
        });
      }
      expect(reporter.getStatus().pendingCount).toBe(2);
      let storedKey: string | null = null;
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(DIAGNOSTICS_QUEUE_PREFIX)) {
          storedKey = key;
          break;
        }
      }
      expect(storedKey).toBeTruthy();
      const rawStored = storage.getItem(storedKey!) ?? '';
      expect(rawStored).not.toContain('evil.example');
      expect(rawStored).not.toContain('token=abc');
      const persisted = JSON.parse(rawStored) as {
        entries: Array<{ event: { code?: string; meta?: Record<string, unknown> } }>;
      };
      expect(persisted.entries).toHaveLength(2);
      expect(persisted.entries[0]?.event.meta).toEqual({
        directive: 'script-src',
        disposition: 'enforce',
      });
      expect(persisted.entries[1]?.event.code).toBe('CSP_VIOLATION');
      expect(persisted.entries[1]?.event.meta).toEqual({
        directive: 'connect-src',
        disposition: 'enforce',
      });
      cleanup();
      expect(docListeners.get('securitypolicyviolation')?.size ?? 0).toBe(0);
      reporter.dispose();
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it('does not coalesce events that differ in service, close code, disposition, or region metadata', () => {
    const storage = createMemoryStorage();
    const reporter = new DiagnosticsReporter({
      storage,
      now: () => 1_700_000_000_000,
      getOnline: () => false,
    });
    reporter.setEnabled(true);
    reporter.record({
      ts: 1_000,
      level: 'warn',
      category: 'transport-issue',
      code: 'WS_TICKET_503',
      message: 'WebSocket ticket request failed (503)',
      meta: { service: 'agent-net', status: 503 },
    });
    reporter.record({
      ts: 2_000,
      level: 'warn',
      category: 'transport-issue',
      code: 'WS_TICKET_503',
      message: 'WebSocket ticket request failed (503)',
      meta: { service: 'device-link', status: 503 },
    });
    reporter.record({
      ts: 3_000,
      level: 'warn',
      category: 'transport-issue',
      code: 'WS_TICKET_503',
      message: 'WebSocket ticket request failed (503)',
      meta: { service: 'device-link', status: 503 },
    });
    reporter.record({
      ts: 4_000,
      level: 'warn',
      category: 'sync-error',
      code: 'DRAFT_WS_CLOSED',
      message: 'Draft sync WebSocket closed unexpectedly',
      meta: { code: 1006, wasOpen: true },
    });
    reporter.record({
      ts: 5_000,
      level: 'warn',
      category: 'sync-error',
      code: 'DRAFT_WS_CLOSED',
      message: 'Draft sync WebSocket closed unexpectedly',
      meta: { code: 1006, wasOpen: false },
    });
    reporter.record({
      ts: 6_000,
      level: 'warn',
      category: 'transport-issue',
      code: 'device-removed',
      message: 'Controller issue: device-removed',
      meta: { controllerStatus: 'online', issueDetail: 'missing-from-device-list' },
    });
    reporter.record({
      ts: 7_000,
      level: 'warn',
      category: 'transport-issue',
      code: 'device-removed',
      message: 'Controller issue: device-removed',
      meta: { controllerStatus: 'online', issueDetail: 'legacy-4410' },
    });
    expect(reporter.getStatus().pendingCount).toBe(6);
    reporter.dispose();
  });
});
