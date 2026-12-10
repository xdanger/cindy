import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeDoWebSocket, createFakeDoHarness } from './draftSyncTestHarness';
import {
  handleProxyRequest,
  createDiagnosticsIngestLimiter,
  type DraftSyncHubNamespace,
} from './index';

describe('DraftSyncHub Durable Object & Worker live draft sync routes', () => {
  const origWebSocketPair = (globalThis as { WebSocketPair?: unknown }).WebSocketPair;
  const origResponse = globalThis.Response;

  afterEach(() => {
    (globalThis as { WebSocketPair?: unknown }).WebSocketPair = origWebSocketPair;
    globalThis.Response = origResponse;
  });

  function installFakeWebSocketPair() {
    const createdPairs: Array<{ client: FakeDoWebSocket; server: FakeDoWebSocket }> = [];
    (globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {
      0: FakeDoWebSocket;
      1: FakeDoWebSocket;
      constructor() {
        const client = new FakeDoWebSocket();
        const server = new FakeDoWebSocket();
        client.peer = server;
        server.peer = client;
        this[0] = client;
        this[1] = server;
        createdPairs.push({ client, server });
      }
    };
    // Node's undici Response rejects status 101; allow 101 with attached webSocket for DO tests.
    globalThis.Response = class PatchedResponse extends origResponse {
      readonly webSocket?: unknown;
      constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
        if (init?.status === 101) {
          super(null, { ...init, status: 200 });
          Object.defineProperty(this, 'status', { value: 101 });
          this.webSocket = init.webSocket;
          return;
        }
        super(body, init);
      }
    } as typeof Response;
    return createdPairs;
  }

  // Basis: Per-membership SQLite DO must broadcast live new-thread and per-thread composer updates
  //        across concurrent browsers, reconcile per-field timestamps, evict LRU threads beyond 50,
  //        clean up removed/expired R2 blobs, and gate WS upgrade via HttpOnly draft-sync ticket.
  // Coverage gap: New DraftSyncHub DO, /proxy/drafts/ws ticket auth, /proxy/drafts/threads, and
  //               7-day DO alarm expiration had no tests.
  // Minimal failing input: Two connected browsers editing new-thread + thread composers concurrently,
  //                        55 distinct threads triggering LRU eviction, and advancing clock past 7d alarm.
  // Tier: unit (real DraftSyncHub + handleProxyRequest with in-memory SQL + R2 harness).
  it('authenticates WS via HttpOnly draft-sync ticket, broadcasts live new-thread & thread updates, enforces LRU, and expires via alarm', async () => {
    const pairs = installFakeWebSocketPair();
    let now = 1_765_300_000_000;
    const harness = createFakeDoHarness({ now: () => now });

    const namespace: DraftSyncHubNamespace = {
      idFromName(name) {
        return name;
      },
      get() {
        return {
          fetch: (req) => harness.hub.fetch(req),
        };
      },
    };
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const upstream = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer tok-alice') {
        return new Response(
          JSON.stringify({ passportId: 'p-1', membership: { id: 'u-alice' } }),
          { status: 200 },
        );
      }
      return new Response('Unauthorized', { status: 401 });
    });

    const callWorker = (req: Request) =>
      handleProxyRequest(
        req,
        { DRAFTS_BUCKET: harness.bucket, DRAFT_SYNC_HUB: namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );

    // 1. Rejects non-Bearer scheme for draft-sync ws-ticket; accepts Bearer and mints HttpOnly cookie
    const badTicket = await callWorker(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', 'content-type': 'application/json' },
        body: JSON.stringify({ authorization: 'AgentNet tok', service: 'draft-sync' }),
      }),
    );
    expect(badTicket.status).toBe(400);

    const ticketRes = await callWorker(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', 'content-type': 'application/json' },
        body: JSON.stringify({ authorization: 'Bearer tok-alice', service: 'draft-sync' }),
      }),
    );
    expect(ticketRes.status).toBe(200);
    const cookieHeader = ticketRes.headers.get('set-cookie')!;
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('SameSite=Strict');
    const ticketPair = cookieHeader.split(';', 1)[0]!;
    const { ticketId } = (await ticketRes.json()) as { ok: boolean; ticketId: string };

    // 2. Connect Browser A and Browser B over /proxy/drafts/ws using the HttpOnly ticket cookie
    const wsResA = await callWorker(
      new Request(
        `https://runcindy.com/proxy/drafts/ws?region=cn&ws_ticket=${ticketId}&clientId=browser-a`,
        {
          method: 'GET',
          headers: {
            origin: 'https://runcindy.com',
            upgrade: 'websocket',
            cookie: ticketPair,
          },
        },
      ),
    );
    expect(wsResA.status).toBe(101);
    const serverWsA = pairs[0]!.server;
    expect(JSON.parse(serverWsA.sent[0]!)).toMatchObject({
      type: 'snapshot',
      serverSeq: 0,
      newThread: null,
      threads: {},
    });

    const wsResB = await callWorker(
      new Request(
        `https://runcindy.com/proxy/drafts/ws?region=cn&ws_ticket=${ticketId}&clientId=browser-b`,
        {
          method: 'GET',
          headers: {
            origin: 'https://runcindy.com',
            upgrade: 'websocket',
            cookie: ticketPair,
          },
        },
      ),
    );
    expect(wsResB.status).toBe(101);
    const serverWsB = pairs[1]!.server;

    // 3. Upload an attachment blob to R2 via /proxy/drafts/blobs/:blobId and upsert new-thread draft via WS
    const blobPut = await callWorker(
      new Request('https://runcindy.com/proxy/drafts/blobs/nd_blob_live_1?region=cn', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'image/png',
        },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
    );
    expect(blobPut.status).toBe(200);
    expect(harness.r2Store.has('v1/cn/u-alice/blobs/nd_blob_live_1')).toBe(true);

    await harness.hub.webSocketMessage(
      serverWsA,
      JSON.stringify({
        type: 'upsert-new-thread',
        clientMutationId: 'mut-1',
        draft: {
          schemaVersion: 1,
          prompt: 'Live from Browser A',
          executorId: 'exec-1',
          workingDir: '/repo/cindy',
          modelSelection: null,
          attachments: [
            {
              blobId: 'nd_blob_live_1',
              name: 'shot.png',
              size: 4,
              mimeType: 'image/png',
              category: 'image',
              cloudStored: true,
            },
          ],
          updatedAt: now,
          expectedServerRev: 0,
        },
      }),
    );

    const ackA = JSON.parse(serverWsA.sent.at(-1)!);
    expect(ackA).toMatchObject({
      type: 'ack',
      clientMutationId: 'mut-1',
      kind: 'new_thread',
      draft: { prompt: 'Live from Browser A', serverRev: 1 },
    });
    const pushedB = JSON.parse(serverWsB.sent.at(-1)!);
    expect(pushedB).toMatchObject({
      type: 'new-thread-updated',
      senderClientId: 'browser-a',
      draft: { prompt: 'Live from Browser A', serverRev: 1 },
    });

    // 4. Browser A edits a per-thread composer via WS -> Browser B immediately receives thread-updated
    now += 500;
    await harness.hub.webSocketMessage(
      serverWsA,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'tm-1',
        threadId: 'thread-42',
        draft: {
          threadId: 'thread-42',
          text: 'Hello from A',
          attachments: [],
          stashedDrafts: [{ id: 'st-1', text: 'failed send', attachments: [], createdAt: now, sendClientId: 'send-1' }],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now,
          fields: {
            text: { rev: 1, updatedAt: now, senderTabId: 'tab-a' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 1, updatedAt: now, senderTabId: 'tab-a' },
          },
        },
      }),
    );
    const threadPushB = JSON.parse(serverWsB.sent.at(-1)!);
    expect(threadPushB).toMatchObject({
      type: 'thread-updated',
      senderClientId: 'browser-a',
      threadId: 'thread-42',
      draft: { text: 'Hello from A', stashedDrafts: [{ id: 'st-1', sendClientId: 'send-1' }] },
    });

    // 5. Browser B concurrently adds an attachment on thread-42 while keeping text older -> per-field merge preserves A's text + B's attachment!
    now += 200;
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'tm-2',
        threadId: 'thread-42',
        draft: {
          threadId: 'thread-42',
          text: '',
          attachments: [
            {
              id: 'att-1',
              name: 'notes.txt',
              path: '/tmp/notes.txt',
              ext: '.txt',
              size: 12,
              sha256: 'abc',
              category: 'text',
              mimeType: 'text/plain',
              originalName: 'notes.txt',
            },
          ],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now,
          fields: {
            text: { rev: 0, updatedAt: 0, senderTabId: '' },
            attachments: { rev: 1, updatedAt: now, senderTabId: 'tab-b' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        },
      }),
    );
    const mergedPushA = JSON.parse(serverWsA.sent.at(-1)!);
    expect(mergedPushA.draft.text).toBe('Hello from A');
    expect(mergedPushA.draft.attachments).toHaveLength(1);
    expect(mergedPushA.draft.attachments[0].name).toBe('notes.txt');

    // 6. HTTP PUT /proxy/drafts/threads (keepalive unload fallback) writes into the same DO and broadcasts to live WS
    now += 200;
    const httpThreadRes = await callWorker(
      new Request('https://runcindy.com/proxy/drafts/threads?region=cn&clientId=unload-tab', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          threadId: 'thread-42',
          text: 'Flushed on unload',
          attachments: [],
          stashedDrafts: [],
          rev: 5,
          baseServerSeq: mergedPushA.serverSeq,
          updatedAt: now,
          fields: {
            text: { rev: 5, updatedAt: now, senderTabId: 'unload-tab' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        }),
      }),
    );
    expect(httpThreadRes.status).toBe(200);
    expect(JSON.parse(serverWsB.sent.at(-1)!).draft.text).toBe('Flushed on unload');

    // 7. LRU eviction caps stored thread drafts at 50
    for (let i = 0; i < 55; i += 1) {
      now += 10;
      await harness.hub.webSocketMessage(
        serverWsA,
        JSON.stringify({
          type: 'upsert-thread',
          threadId: `lru-thread-${i}`,
          draft: {
            threadId: `lru-thread-${i}`,
            text: `Draft ${i}`,
            attachments: [],
            stashedDrafts: [],
            rev: 1,
            baseServerSeq: 0,
            updatedAt: now,
          },
        }),
      );
    }
    const snapRes = await callWorker(
      new Request('https://runcindy.com/proxy/drafts/snapshot?region=cn', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as { threads: Record<string, unknown> };
    expect(Object.keys(snapBody.threads).length).toBe(50);
    expect(snapBody.threads['lru-thread-54']).toBeDefined();
    expect(snapBody.threads['lru-thread-0']).toBeUndefined();

    // 7b. Clock-behind browser writing a brand-new thread at the 50-thread cap is NOT immediately LRU-evicted
    now += 100;
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'lag-lru',
        threadId: 'lru-lagging-client',
        draft: {
          threadId: 'lru-lagging-client',
          text: 'Written by lagging clock at 50-thread cap',
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now - 60_000,
        },
      }),
    );
    const snapAfterLag = (await (
      await callWorker(
        new Request('https://runcindy.com/proxy/drafts/snapshot?region=cn', {
          method: 'GET',
          headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
        }),
      )
    ).json()) as { threads: Record<string, { text: string }> };
    expect(Object.keys(snapAfterLag.threads).length).toBe(50);
    expect(snapAfterLag.threads['lru-lagging-client']?.text).toBe(
      'Written by lagging clock at 50-thread cap',
    );

    // 8. 7-day alarm expires all old rows and deletes the orphaned R2 attachment blob
    await harness.drainWaitUntil();
    expect(harness.getAlarmAt()).not.toBeNull();
    now += 8 * 24 * 60 * 60 * 1000;
    await harness.hub.alarm();
    await harness.drainWaitUntil();
    expect(harness.r2Store.has('v1/cn/u-alice/blobs/nd_blob_live_1')).toBe(false);

    const postAlarmSnap = await callWorker(
      new Request('https://runcindy.com/proxy/drafts/snapshot?region=cn', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-alice' },
      }),
    );
    const postAlarmBody = (await postAlarmSnap.json()) as {
      newThread: unknown;
      threads: Record<string, unknown>;
    };
    expect(postAlarmBody.newThread).toBeNull();
    expect(Object.keys(postAlarmBody.threads)).toHaveLength(0);
  });

  // Basis: Regression checks for migration continuity, token expiry enforcement on WS + ticket,
  //        R2 blob head() verification, clock-skew-safe thread edits / conflict reply, and
  //        single-row GET /new-thread reads.
  // Coverage gap: Legacy R2 import, expired socket closing on receive/broadcast, missing R2 blob
  //               sanitization in DO, and clock-skew vs stale thread writes were uncovered.
  // Minimal failing input: Pre-existing R2 new-thread.json, expired JWT & authExpiresAt, missing
  //                        blobId with cloudStored: true, skewed-clock caught-up edit, stale write.
  // Tier: unit (real DraftSyncHub + handleProxyRequest with in-memory SQL + R2 harness).
  it('imports legacy R2 draft once, enforces WS auth expiry, verifies R2 blobs, handles clock-skew & conflicts, and avoids full scans on GET /new-thread', async () => {
    const pairs = installFakeWebSocketPair();
    let now = Date.now();
    const harness = createFakeDoHarness({ now: () => now });
    const execSpy = vi.spyOn(harness.state.storage.sql, 'exec');

    // Seed legacy R2 new-thread.json from pre-DO release
    await harness.bucket.put(
      'v1/cn/u-alice/new-thread.json',
      JSON.stringify({
        schemaVersion: 1,
        incarnationId: 'legacy-inc-1',
        prompt: 'Legacy draft from R2',
        executorId: 'exec-legacy',
        workingDir: '/legacy',
        modelSelection: null,
        attachments: [],
        serverRev: 3,
        updatedAt: now - 5_000,
        cleared: false,
      }),
    );

    const makeJwt = (expSec: number) => {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: 'u-alice', exp: expSec })).toString('base64url');
      return `${header}.${payload}.sig`;
    };
    const expiredJwt = makeJwt(Math.floor((Date.now() - 60_000) / 1000));
    const shortLivedJwt = makeJwt(Math.floor((now + 60_000) / 1000));

    const namespace: DraftSyncHubNamespace = {
      idFromName: (name) => name,
      get: () => ({ fetch: (req) => harness.hub.fetch(req) }),
    };
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const upstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p-1', membership: { id: 'u-alice' } }), { status: 200 }),
    );
    const callWorker = (req: Request) =>
      handleProxyRequest(
        req,
        { DRAFTS_BUCKET: harness.bucket, DRAFT_SYNC_HUB: namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );

    // 1. /proxy/ws-ticket rejects an expired JWT for draft-sync
    const expiredTicketRes = await callWorker(
      new Request('https://runcindy.com/proxy/ws-ticket', {
        method: 'POST',
        headers: { origin: 'https://runcindy.com', 'content-type': 'application/json' },
        body: JSON.stringify({ authorization: `Bearer ${expiredJwt}`, service: 'draft-sync' }),
      }),
    );
    expect(expiredTicketRes.status).toBe(401);

    // 2. First GET /new-thread imports the legacy R2 draft and does NOT full-scan all thread rows
    execSpy.mockClear();
    const getRes = await callWorker(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=cn', {
        method: 'GET',
        headers: { origin: 'https://runcindy.com', authorization: `Bearer ${shortLivedJwt}` },
      }),
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      draft: { prompt: string; serverRev: number; incarnationId: string } | null;
    };
    expect(getBody.draft).toMatchObject({
      prompt: 'Legacy draft from R2',
      serverRev: 3,
      incarnationId: 'legacy-inc-1',
    });
    const fullScanCalls = execSpy.mock.calls.filter(([q]) =>
      String(q).includes('ORDER BY updated_at DESC'),
    );
    expect(fullScanCalls).toHaveLength(0);

    // 3. R2 head() verification clears cloudStored: true for missing blobs in DO upsertNewThread
    const putMissingBlob = await callWorker(
      new Request('https://runcindy.com/proxy/drafts/new-thread?region=cn', {
        method: 'PUT',
        headers: {
          origin: 'https://runcindy.com',
          authorization: `Bearer ${shortLivedJwt}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'With missing blob',
          executorId: 'exec-1',
          workingDir: '/repo',
          modelSelection: null,
          attachments: [
            {
              blobId: 'nd_missing_blob_1',
              name: 'gone.png',
              size: 128,
              mimeType: 'image/png',
              category: 'image',
              cloudStored: true,
            },
          ],
          updatedAt: now,
          expectedServerRev: 3,
        }),
      }),
    );
    expect(putMissingBlob.status).toBe(200);
    const putBody = (await putMissingBlob.json()) as {
      draft: { attachments: Array<{ cloudStored: boolean }> };
    };
    expect(putBody.draft.attachments[0]?.cloudStored).toBe(false);

    // 4. Connect WS A (short-lived auth exp) & WS B (long-lived auth exp) directly to DO
    const wsARes = await harness.hub.fetch(
      new Request('https://draft-sync.internal/ws', {
        method: 'GET',
        headers: {
          upgrade: 'websocket',
          'x-nara-region': 'cn',
          'x-nara-account': 'u-alice',
          'x-nara-client-id': 'client-short',
          'x-nara-auth-exp': String(now + 10_000),
        },
      }),
    );
    expect(wsARes.status).toBe(101);
    const wsBRes = await harness.hub.fetch(
      new Request('https://draft-sync.internal/ws', {
        method: 'GET',
        headers: {
          upgrade: 'websocket',
          'x-nara-region': 'cn',
          'x-nara-account': 'u-alice',
          'x-nara-client-id': 'client-long',
          'x-nara-auth-exp': String(now + 300_000),
        },
      }),
    );
    expect(wsBRes.status).toBe(101);
    const serverWsA = pairs[0]!.server;
    const serverWsB = pairs[1]!.server;

    // 5. Clock-skewed caught-up writer wins; genuinely stale writer gets conflict with server draft
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'm1',
        threadId: 't-skew',
        draft: {
          threadId: 't-skew',
          text: 'From fast clock',
          attachments: [],
          stashedDrafts: [],
          rev: 2,
          baseServerSeq: 0,
          updatedAt: now + 5_000,
          fields: {
            text: { rev: 2, updatedAt: now + 5_000, senderTabId: 'tab-b' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        },
      }),
    );
    const m1Ack = JSON.parse(serverWsB.sent.at(-1)!);
    expect(m1Ack.type).toBe('ack');

    // Caught-up writer with clock 30s behind still succeeds because baseServerSeq >= serverSeq & rev > existing
    await harness.hub.webSocketMessage(
      serverWsA,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'm2',
        threadId: 't-skew',
        draft: {
          threadId: 't-skew',
          text: 'Edited from lagging clock',
          attachments: [],
          stashedDrafts: [],
          rev: m1Ack.draft.rev + 1,
          baseServerSeq: m1Ack.serverSeq,
          updatedAt: now - 25_000,
          fields: {
            text: { rev: m1Ack.draft.fields.text.rev + 1, updatedAt: now - 25_000, senderTabId: 'tab-a' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        },
      }),
    );
    const m2Ack = JSON.parse(serverWsA.sent.at(-1)!);
    expect(m2Ack.type).toBe('ack');
    expect(m2Ack.draft.text).toBe('Edited from lagging clock');
    // Clamped timestamp ensures peers with faster clocks accept the broadcast
    expect(m2Ack.draft.fields.text.updatedAt).toBeGreaterThanOrEqual(now + 5_000);

    // Genuinely stale concurrent writer (baseServerSeq: 0, older timestamp) receives `conflict`
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'm3-stale',
        threadId: 't-skew',
        draft: {
          threadId: 't-skew',
          text: 'Stale overwrite attempt',
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now - 50_000,
          fields: {
            text: { rev: 1, updatedAt: now - 50_000, senderTabId: 'tab-b' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        },
      }),
    );
    const m3Conflict = JSON.parse(serverWsB.sent.at(-1)!);
    expect(m3Conflict).toMatchObject({
      type: 'conflict',
      clientMutationId: 'm3-stale',
      kind: 'thread',
      threadId: 't-skew',
      draft: { text: 'Edited from lagging clock' },
    });

    // 6. Advance clock past wsA's authExpiresAt: broadcast closes wsA with 4401 without delivering payload
    now += 15_000;
    const wsASentBefore = serverWsA.sent.length;
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'm4-after-exp',
        threadId: 't-skew',
        draft: {
          threadId: 't-skew',
          text: 'Secret after A expired',
          attachments: [],
          stashedDrafts: [],
          rev: m2Ack.draft.rev + 1,
          baseServerSeq: m2Ack.serverSeq,
          updatedAt: now,
          fields: {
            text: { rev: m2Ack.draft.fields.text.rev + 1, updatedAt: now, senderTabId: 'tab-b' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        },
      }),
    );
    expect(serverWsA.closed).toBe(true);
    expect(serverWsA.closeCode).toBe(4401);
    expect(serverWsA.sent.length).toBe(wsASentBefore);

    // Connect wsC, expire it, and verify incoming webSocketMessage closes with 4401 immediately
    const wsCRes = await harness.hub.fetch(
      new Request('https://draft-sync.internal/ws', {
        method: 'GET',
        headers: {
          upgrade: 'websocket',
          'x-nara-region': 'cn',
          'x-nara-account': 'u-alice',
          'x-nara-client-id': 'client-c',
          'x-nara-auth-exp': String(now + 5_000),
        },
      }),
    );
    expect(wsCRes.status).toBe(101);
    const serverWsC = pairs[2]!.server;
    now += 6_000;
    await harness.hub.webSocketMessage(serverWsC, JSON.stringify({ type: 'request-snapshot' }));
    expect(serverWsC.closed).toBe(true);
    expect(serverWsC.closeCode).toBe(4401);

    // 7. Preserves >10 stashed drafts intact and explicitly rejects >100 stashed drafts instead of silently truncating
    const fifteenStashed = Array.from({ length: 15 }, (_, idx) => ({
      id: `stash-${idx + 1}`,
      text: `Stashed note ${idx + 1}`,
      attachments: [],
      createdAt: now + idx,
    }));
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'stash-15',
        threadId: 't-stash',
        draft: {
          threadId: 't-stash',
          text: '',
          attachments: [],
          stashedDrafts: fifteenStashed,
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now,
        },
      }),
    );
    const stashAck = JSON.parse(serverWsB.sent.at(-1)!);
    expect(stashAck.type).toBe('ack');
    expect(stashAck.draft.stashedDrafts).toHaveLength(15);
    expect(stashAck.draft.stashedDrafts[14].id).toBe('stash-15');

    const tooManyStashed = Array.from({ length: 101 }, (_, idx) => ({
      id: `stash-over-${idx + 1}`,
      text: `x`,
      attachments: [],
      createdAt: now + idx,
    }));
    await harness.hub.webSocketMessage(
      serverWsB,
      JSON.stringify({
        type: 'upsert-thread',
        clientMutationId: 'stash-101',
        threadId: 't-stash',
        draft: {
          threadId: 't-stash',
          text: '',
          attachments: [],
          stashedDrafts: tooManyStashed,
          rev: 2,
          baseServerSeq: stashAck.serverSeq,
          updatedAt: now + 10,
        },
      }),
    );
    const stashErr = JSON.parse(serverWsB.sent.at(-1)!);
    expect(stashErr.type).toBe('error');
    expect(stashErr.clientMutationId).toBe('stash-101');

    // 8. Transient R2 error during initial legacy migration fails closed (503) and retries cleanly once R2 recovers
    let r2ShouldFail = true;
    const flakyHarness = createFakeDoHarness({ now: () => now });
    await flakyHarness.bucket.put(
      'v1/cn/u-bob/new-thread.json',
      JSON.stringify({
        schemaVersion: 1,
        incarnationId: 'bob-legacy-1',
        prompt: 'Must not be masked by failed migration',
        executorId: '',
        workingDir: '',
        modelSelection: null,
        attachments: [],
        serverRev: 2,
        updatedAt: now - 1_000,
        cleared: false,
      }),
    );
    const origGet = flakyHarness.bucket.get.bind(flakyHarness.bucket);
    flakyHarness.bucket.get = async (key) => {
      if (r2ShouldFail) throw new Error('R2 transient 503');
      return origGet(key);
    };
    const failedGet = await flakyHarness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'GET',
        headers: { 'x-nara-region': 'cn', 'x-nara-account': 'u-bob' },
      }),
    );
    expect(failedGet.status).toBe(503);
    const failedPut = await flakyHarness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers: {
          'x-nara-region': 'cn',
          'x-nara-account': 'u-bob',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Should not overwrite legacy draft while R2 is down',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [],
          updatedAt: now,
          expectedServerRev: 0,
        }),
      }),
    );
    expect(failedPut.status).toBe(503);

    r2ShouldFail = false;
    const recoveredGet = await flakyHarness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'GET',
        headers: { 'x-nara-region': 'cn', 'x-nara-account': 'u-bob' },
      }),
    );
    expect(recoveredGet.status).toBe(200);
    expect(((await recoveredGet.json()) as { draft: { prompt: string } }).draft.prompt).toBe(
      'Must not be masked by failed migration',
    );

    // 9. HTTP DELETE /new-thread honors client updatedAt query param (normalized & monotonic) instead of stamping arrival time
    const deleteHarness = createFakeDoHarness({ now: () => now });
    const putDraftRes = await deleteHarness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers: {
          'x-nara-region': 'cn',
          'x-nara-account': 'u-del',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'To clear',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [],
          updatedAt: now - 5_000,
          expectedServerRev: 0,
        }),
      }),
    );
    expect(putDraftRes.status).toBe(200);
    const delRes = await deleteHarness.hub.fetch(
      new Request(
        `https://draft-sync.internal/new-thread?expectedServerRev=1&updatedAt=${now - 2_000}`,
        {
          method: 'DELETE',
          headers: { 'x-nara-region': 'cn', 'x-nara-account': 'u-del' },
        },
      ),
    );
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { draft: { cleared: boolean; updatedAt: number } };
    expect(delBody.draft.cleared).toBe(true);
    expect(delBody.draft.updatedAt).toBe(now - 2_000);

    // 10. DELETE /blobs/:blobId refuses with 409 while referenced by committed DO draft and deletes once unreferenced
    const refBlobId = 'nd_blob_ref_1';
    const refBlobKey = `v1/cn/u-del/blobs/${refBlobId}`;
    await deleteHarness.bucket.put(refBlobKey, new Uint8Array([9, 8, 7]));
    const putWithBlobRes = await deleteHarness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers: {
          'x-nara-region': 'cn',
          'x-nara-account': 'u-del',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Has committed blob',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [
            {
              blobId: refBlobId,
              name: 'doc.bin',
              size: 3,
              mimeType: 'application/octet-stream',
              category: 'file',
              cloudStored: true,
            },
          ],
          updatedAt: now,
          expectedServerRev: 2,
        }),
      }),
    );
    expect(putWithBlobRes.status).toBe(200);
    const blockedDelBlob = await deleteHarness.hub.fetch(
      new Request(`https://draft-sync.internal/blobs/${refBlobId}`, {
        method: 'DELETE',
        headers: { 'x-nara-region': 'cn', 'x-nara-account': 'u-del' },
      }),
    );
    expect(blockedDelBlob.status).toBe(409);
    expect(deleteHarness.r2Store.has(refBlobKey)).toBe(true);
    const orphanBlobId = 'nd_blob_orphan_1';
    const orphanBlobKey = `v1/cn/u-del/blobs/${orphanBlobId}`;
    await deleteHarness.bucket.put(orphanBlobKey, new Uint8Array([1, 2, 3]));
    const allowedDelBlob = await deleteHarness.hub.fetch(
      new Request(`https://draft-sync.internal/blobs/${orphanBlobId}`, {
        method: 'DELETE',
        headers: { 'x-nara-region': 'cn', 'x-nara-account': 'u-del' },
      }),
    );
    expect(allowedDelBlob.status).toBe(200);
    expect(deleteHarness.r2Store.has(orphanBlobKey)).toBe(false);

    // 11. Caught-up thread upsert with identical rev/updatedAt breaks tie by senderTabId > existing.senderTabId
    const tieHarness = createFakeDoHarness({ now: () => now });
    const tiePutA = await tieHarness.hub.fetch(
      new Request('https://draft-sync.internal/thread', {
        method: 'PUT',
        headers: {
          'x-nara-region': 'cn',
          'x-nara-account': 'u-tie',
          'x-nara-client-id': 'client-a',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          threadId: 't-tie',
          text: 'from-a',
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now,
          fields: {
            text: { rev: 1, updatedAt: now, senderTabId: 'tab-a' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        }),
      }),
    );
    expect(tiePutA.status).toBe(200);
    const tiePutABody = (await tiePutA.json()) as { serverSeq: number; draft: { text: string } };
    expect(tiePutABody.draft.text).toBe('from-a');
    // Caught-up sender (baseServerSeq === serverSeq) with higher senderTabId wins the exact tie
    const tiePutB = await tieHarness.hub.fetch(
      new Request('https://draft-sync.internal/thread', {
        method: 'PUT',
        headers: {
          'x-nara-region': 'cn',
          'x-nara-account': 'u-tie',
          'x-nara-client-id': 'client-b',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          threadId: 't-tie',
          text: 'from-b',
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: tiePutABody.serverSeq,
          updatedAt: now,
          fields: {
            text: { rev: 1, updatedAt: now, senderTabId: 'tab-b' },
            attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
            stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
          },
        }),
      }),
    );
    expect(tiePutB.status).toBe(200);
    const tiePutBBody = (await tiePutB.json()) as { serverSeq: number; draft: { text: string } };
    expect(tiePutBBody.draft.text).toBe('from-b');
    expect(tiePutBBody.serverSeq).toBeGreaterThan(tiePutABody.serverSeq);
  });

  it('fails closed when internal identity headers or socket attachments are missing or invalid', async () => {
    const harness = createFakeDoHarness();
    const missingRegion = await harness.hub.fetch(
      new Request('https://draft-sync.internal/snapshot', {
        headers: { 'x-nara-account': 'u-alice' },
      }),
    );
    expect(missingRegion.status).toBe(400);

    const invalidRegion = await harness.hub.fetch(
      new Request('https://draft-sync.internal/snapshot', {
        headers: { 'x-nara-region': 'eu', 'x-nara-account': 'u-alice' },
      }),
    );
    expect(invalidRegion.status).toBe(400);

    const missingAccount = await harness.hub.fetch(
      new Request('https://draft-sync.internal/snapshot', {
        headers: { 'x-nara-region': 'cn' },
      }),
    );
    expect(missingAccount.status).toBe(400);

    const traversalAccount = await harness.hub.fetch(
      new Request('https://draft-sync.internal/snapshot', {
        headers: { 'x-nara-region': 'cn', 'x-nara-account': '../evil' },
      }),
    );
    expect(traversalAccount.status).toBe(400);

    const ws = new FakeDoWebSocket();
    ws.serializeAttachment({ clientId: 'c-1', connectedAt: 1, authExpiresAt: Date.now() + 60_000 });
    await harness.hub.webSocketMessage(ws, JSON.stringify({ type: 'request-snapshot' }));
    expect(ws.closed).toBe(true);
    expect(ws.closeCode).toBe(4401);
  });

  it('cleans expired blobs and alarms on 409 conflicts, blob-less snapshots, and DELETE /blobs/:blobId', async () => {
    let now = 1_765_400_000_000;
    const harness = createFakeDoHarness({ now: () => now });
    const headers = {
      'x-nara-region': 'cn',
      'x-nara-account': 'u-exp',
      'content-type': 'application/json',
    };
    const expiredBlobKey = 'v1/cn/u-exp/blobs/nd_exp_blob1';
    await harness.bucket.put(expiredBlobKey, new Uint8Array([1, 2, 3]));
    await harness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Expiring draft',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [
            {
              blobId: 'nd_exp_blob1',
              name: 'a.bin',
              size: 3,
              mimeType: 'application/octet-stream',
              category: 'file',
              cloudStored: true,
            },
          ],
          updatedAt: now,
          expectedServerRev: 0,
        }),
      }),
    );
    await harness.drainWaitUntil();
    expect(harness.getAlarmAt()).not.toBeNull();

    now += 8 * 24 * 60 * 60 * 1000;
    const conflictPut = await harness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Stale write after expiry',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [],
          updatedAt: now,
          expectedServerRev: 1,
        }),
      }),
    );
    expect(conflictPut.status).toBe(409);
    await harness.drainWaitUntil();
    expect(harness.r2Store.has(expiredBlobKey)).toBe(false);
    expect(harness.getAlarmAt()).toBeNull();

    await harness.hub.fetch(
      new Request('https://draft-sync.internal/thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          threadId: 't-noblob',
          text: 'Temporary text',
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now,
        }),
      }),
    );
    await harness.drainWaitUntil();
    expect(harness.getAlarmAt()).not.toBeNull();

    now += 8 * 24 * 60 * 60 * 1000;
    const snapRes = await harness.hub.fetch(new Request('https://draft-sync.internal/snapshot', { headers }));
    expect(snapRes.status).toBe(200);
    await harness.drainWaitUntil();
    expect(harness.getAlarmAt()).toBeNull();

    const expiredBlobKey2 = 'v1/cn/u-exp/blobs/nd_exp_blob2';
    await harness.bucket.put(expiredBlobKey2, new Uint8Array([4, 5, 6]));
    await harness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Expiring before blob delete',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [
            {
              blobId: 'nd_exp_blob2',
              name: 'b.bin',
              size: 3,
              mimeType: 'application/octet-stream',
              category: 'file',
              cloudStored: true,
            },
          ],
          updatedAt: now,
          expectedServerRev: 0,
        }),
      }),
    );
    await harness.drainWaitUntil();
    now += 8 * 24 * 60 * 60 * 1000;

    const delExpiredBlob = await harness.hub.fetch(
      new Request('https://draft-sync.internal/blobs/nd_exp_blob2', {
        method: 'DELETE',
        headers,
      }),
    );
    expect(delExpiredBlob.status).toBe(200);
    await harness.drainWaitUntil();
    expect(harness.r2Store.has(expiredBlobKey2)).toBe(false);
    expect(harness.getAlarmAt()).toBeNull();

    const dayMs = 24 * 60 * 60 * 1000;
    await harness.hub.fetch(
      new Request('https://draft-sync.internal/thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          threadId: 't-expires-first',
          text: 'Older thread',
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now,
        }),
      }),
    );
    await harness.drainWaitUntil();
    const earlierAlarm = harness.getAlarmAt()!;

    now += 2 * dayMs;
    await harness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          schemaVersion: 1,
          prompt: 'Still fresh new-thread',
          executorId: '',
          workingDir: '',
          modelSelection: null,
          attachments: [],
          updatedAt: now,
          expectedServerRev: 0,
        }),
      }),
    );
    await harness.drainWaitUntil();
    const expectedLaterAlarm = now + 7 * dayMs;
    expect(harness.getAlarmAt()).toBe(earlierAlarm);

    now += 5 * dayMs + 1_000;
    const conflictDelete = await harness.hub.fetch(
      new Request('https://draft-sync.internal/new-thread?expectedServerRev=99', {
        method: 'DELETE',
        headers,
      }),
    );
    expect(conflictDelete.status).toBe(409);
    await harness.drainWaitUntil();
    expect(harness.getAlarmAt()).toBe(expectedLaterAlarm);
  });

  it('rejects oversized binary WebSocket frames before decoding, splits large snapshots, and closes on send failure', async () => {
    const pairs = installFakeWebSocketPair();
    const now = 1_765_500_000_000;
    const maxSnapshotBytes = 720;
    const harness = createFakeDoHarness({ now: () => now, maxSnapshotBytes });
    const headers = {
      'x-nara-region': 'global',
      'x-nara-account': 'u-snap',
      'content-type': 'application/json',
    };

    for (let i = 0; i < 3; i += 1) {
      await harness.hub.fetch(
        new Request('https://draft-sync.internal/thread', {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            threadId: `thread-big-${i}`,
            text: `payload-${i}-${'z'.repeat(160)}`,
            attachments: [],
            stashedDrafts: [],
            rev: 1,
            baseServerSeq: 0,
            updatedAt: now + i,
          }),
        }),
      );
    }
    await harness.hub.fetch(
      new Request('https://draft-sync.internal/thread', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          threadId: 'thread-huge',
          text: 'h'.repeat(700),
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: now + 10,
        }),
      }),
    );

    const legacyWsRes = await harness.hub.fetch(
      new Request('https://draft-sync.internal/ws', {
        headers: {
          upgrade: 'websocket',
          'x-nara-region': 'global',
          'x-nara-account': 'u-snap',
          'x-nara-client-id': 'client-legacy',
          'x-nara-auth-exp': String(now + 60_000),
        },
      }),
    );
    expect(legacyWsRes.status).toBe(101);
    const legacyWs = pairs[0]!.server;
    expect(legacyWs.sent).toHaveLength(1);
    const legacySnapshot = JSON.parse(legacyWs.sent[0]!) as {
      type: string;
      threads: Record<string, unknown>;
      overflowThreadUpdatedAt?: unknown;
    };
    expect(legacySnapshot.type).toBe('snapshot');
    expect(legacySnapshot.overflowThreadUpdatedAt).toBeUndefined();
    expect(Object.keys(legacySnapshot.threads).sort()).toEqual([
      'thread-big-0',
      'thread-big-1',
      'thread-big-2',
      'thread-huge',
    ]);

    const wsRes = await harness.hub.fetch(
      new Request('https://draft-sync.internal/ws', {
        headers: {
          upgrade: 'websocket',
          'x-nara-region': 'global',
          'x-nara-account': 'u-snap',
          'x-nara-client-id': 'client-snap',
          'x-nara-auth-exp': String(now + 60_000),
          'x-nara-snapshot-version': '2',
        },
      }),
    );
    expect(wsRes.status).toBe(101);
    const serverWs = pairs[1]!.server;
    for (const raw of serverWs.sent) {
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(maxSnapshotBytes);
    }
    const frames = serverWs.sent.map(
      (raw) =>
        JSON.parse(raw) as {
          type: string;
          senderClientId?: string;
          threadId?: string;
          threads?: Record<string, unknown>;
          overflowThreadUpdatedAt?: Record<string, number>;
          snapshotTruncated?: boolean;
          truncatedThreadIds?: string[];
        },
    );
    expect(frames.length).toBeGreaterThan(1);
    const headFrame = frames.at(-1)!;
    expect(headFrame.type).toBe('snapshot');
    expect(headFrame.snapshotTruncated).toBe(true);
    expect(headFrame.truncatedThreadIds).toEqual(['thread-huge']);
    expect(headFrame.overflowThreadUpdatedAt?.['thread-huge']).toBe(now + 10);
    const deliveredIds = new Set<string>(Object.keys(headFrame.threads ?? {}));
    for (const frame of frames.slice(0, -1)) {
      expect(frame.type).toBe('thread-updated');
      expect(frame.senderClientId).toBe('snapshot:sync');
      if (frame.threadId) {
        deliveredIds.add(frame.threadId);
        expect(headFrame.overflowThreadUpdatedAt?.[frame.threadId]).toBeTypeOf('number');
      }
    }
    expect(deliveredIds).toEqual(new Set(['thread-big-0', 'thread-big-1', 'thread-big-2']));

    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      const oversized = new ArrayBuffer(192 * 1024 + 1);
      await harness.hub.webSocketMessage(serverWs, oversized);
      expect(decodeSpy).not.toHaveBeenCalled();
      expect(JSON.parse(serverWs.sent.at(-1)!)).toMatchObject({
        type: 'error',
        code: 'payload_too_large',
      });
    } finally {
      decodeSpy.mockRestore();
    }

    serverWs.throwOnSend = true;
    await harness.hub.webSocketMessage(serverWs, JSON.stringify({ type: 'request-snapshot' }));
    expect(serverWs.closed).toBe(true);
    expect(serverWs.closeCode).toBe(1011);

    const OrigPair = (globalThis as { WebSocketPair: new () => { 0: FakeDoWebSocket; 1: FakeDoWebSocket } }).WebSocketPair;
    (globalThis as { WebSocketPair: unknown }).WebSocketPair = class extends OrigPair {
      constructor() {
        super();
        this[1].throwOnSend = true;
      }
    };
    const failedUpgrade = await harness.hub.fetch(
      new Request('https://draft-sync.internal/ws', {
        headers: {
          upgrade: 'websocket',
          'x-nara-region': 'global',
          'x-nara-account': 'u-snap',
          'x-nara-client-id': 'client-fail',
          'x-nara-auth-exp': String(now + 60_000),
        },
      }),
    );
    expect(failedUpgrade.status).toBe(503);
  });
});
