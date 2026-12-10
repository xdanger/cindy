import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_NET_UPLOAD_REUSE_TTL_MS,
  NewThreadDraftStore,
  isUploadedRefReusable,
  makeDraftBlobId,
  matchesDraftAuthScope,
  type NewThreadDraft,
  type NewThreadDraftAttachment,
} from './newThreadDraftStore';
import { createFakeDoNamespace } from '../../worker/draftSyncTestHarness';
import {
  createDiagnosticsIngestLimiter,
  handleProxyRequest,
  type DraftsR2Bucket,
  type DraftsR2Object,
} from '../../worker/index';
import type { NaraSerializedAttachment } from './attachments';

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private closed = false;

  constructor(name: string) {
    this.name = name;
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown): void {
    if (this.closed) return;
    const set = FakeBroadcastChannel.channels.get(this.name);
    if (!set) return;
    const cloned = structuredClone(data);
    for (const peer of [...set]) {
      if (peer === this || peer.closed) continue;
      peer.onmessage?.({ data: cloned } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }

  static reset(): void {
    FakeBroadcastChannel.channels.clear();
  }
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function createMemoryR2Bucket(): { bucket: DraftsR2Bucket; store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  const meta = new Map<
    string,
    { etag: string; httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
  >();
  let etagSeq = 1;
  const bucket: DraftsR2Bucket = {
    async get(key: string): Promise<DraftsR2Object | null> {
      const bytes = store.get(key);
      if (!bytes) return null;
      const copy = new Uint8Array(bytes);
      const m = meta.get(key);
      return {
        size: copy.byteLength,
        etag: m?.etag,
        httpMetadata: m?.httpMetadata,
        customMetadata: m?.customMetadata,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        async text() {
          return new TextDecoder().decode(copy);
        },
      };
    },
    async head(key: string) {
      const bytes = store.get(key);
      if (!bytes) return null;
      return { size: bytes.byteLength, etag: meta.get(key)?.etag };
    },
    async put(key, value, options) {
      const existing = meta.get(key);
      if (options?.onlyIf?.etagMatches !== undefined) {
        if (!existing || existing.etag !== options.onlyIf.etagMatches) return null;
      }
      if (options?.onlyIf?.etagDoesNotMatch === '*') {
        if (existing) return null;
      }
      let bytes: Uint8Array;
      if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        bytes = new Uint8Array(await new Response(value).arrayBuffer());
      }
      const etag = `etag-${etagSeq++}`;
      store.set(key, bytes);
      meta.set(key, {
        etag,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      });
      return { etag };
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        store.delete(k);
        meta.delete(k);
      }
    },
  };
  return { bucket, store };
}

const sampleUploaded: NaraSerializedAttachment = {
  id: 'nara-upload:k1',
  name: 'diagram.png',
  originalName: 'diagram.png',
  path: 'xdt-oss-attach://m/k1',
  url: 'xdt-oss-attach://m/k1',
  ext: '.png',
  size: 4,
  sha256: 'a'.repeat(64),
  category: 'image',
  mimeType: 'image/png',
  pathOrigin: 'desktop-host',
};

describe('NewThreadDraftStore', () => {
  const origBroadcastChannel = globalThis.BroadcastChannel;
  const origLocalStorage = globalThis.localStorage;
  const storesToDispose: NewThreadDraftStore[] = [];

  beforeEach(() => {
    FakeBroadcastChannel.reset();
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  afterEach(() => {
    for (const s of storesToDispose.splice(0)) {
      s.dispose();
    }
    vi.unstubAllGlobals();
    if (origBroadcastChannel !== undefined) {
      globalThis.BroadcastChannel = origBroadcastChannel;
    }
    if (origLocalStorage !== undefined) {
      globalThis.localStorage = origLocalStorage;
    }
  });

  // Basis: Cross-tab and reload persistence for NewThreadModal (prompt, executorId, workingDir, modelSelection, attachments).
  // Coverage gap: NewThreadModal previously lost all fields on reload and discarded attachments on modal close.
  // Minimal failing input: updating a draft in Tab A, verifying Tab B receives live updates and a reloaded Tab C restores it.
  // Tier: unit (in-memory localStorage + FakeBroadcastChannel).
  it('syncs new-thread draft fields and attachments across sibling tabs and persists across reloads', () => {
    const tabA = new NewThreadDraftStore({
      tabId: 'tab-a',
      channelName: 'nt_local_1',
      localPersistDebounceMs: 10,
      disableIndexedDb: true,
    });
    const tabB = new NewThreadDraftStore({
      tabId: 'tab-b',
      channelName: 'nt_local_1',
      localPersistDebounceMs: 10,
      disableIndexedDb: true,
    });
    storesToDispose.push(tabA, tabB);

    const receivedB: NewThreadDraft[] = [];
    tabB.subscribe('global:u1', (d) => receivedB.push(d));

    const blobId = makeDraftBlobId();
    const att: NewThreadDraftAttachment = {
      blobId,
      name: 'diagram.png',
      size: 4,
      mimeType: 'image/png',
      category: 'image',
      cloudStored: false,
      uploaded: sampleUploaded,
      uploadedTargetDeviceId: 'dev-1',
      uploadedAt: 1_700_000_000_000,
    };

    tabA.updateDraft(
      'global:u1',
      {
        prompt: 'Investigate latency',
        executorId: 'dev-1',
        workingDir: '/Users/me/work/cindy',
        modelSelection: { itemId: 'claude-sonnet', harness: 'claude-code', effort: 'high', speed: false },
        attachments: [att],
      },
      { immediatePersist: true, skipCloudPush: true },
    );

    expect(receivedB.length).toBe(1);
    expect(receivedB[0]!.prompt).toBe('Investigate latency');
    expect(receivedB[0]!.workingDir).toBe('/Users/me/work/cindy');
    expect(receivedB[0]!.modelSelection?.itemId).toBe('claude-sonnet');
    expect(receivedB[0]!.attachments).toHaveLength(1);

    // Reloaded tab restores everything from localStorage
    const tabC = new NewThreadDraftStore({
      tabId: 'tab-c',
      channelName: 'nt_local_1',
      disableIndexedDb: true,
    });
    storesToDispose.push(tabC);
    const restored = tabC.getDraft('global:u1');
    expect(restored.prompt).toBe('Investigate latency');
    expect(restored.executorId).toBe('dev-1');
    expect(restored.workingDir).toBe('/Users/me/work/cindy');
    expect(restored.modelSelection?.effort).toBe('high');
    expect(restored.attachments[0]?.blobId).toBe(blobId);
  });

  // Basis: End-to-end cross-browser draft + attachment sync through the real Nara Cloudflare Worker R2 handler.
  // Coverage gap: Cross-browser persistence (Chrome -> Safari -> send/clear tombstone -> Chrome sync) had no coverage.
  // Minimal failing input: Browser A writes prompt + image attachment, flushes to R2; Browser B pulls draft + image bytes,
  //                        then clears on send; Browser A pulls tombstone and clears its local draft.
  // Tier: unit (real handleProxyRequest + in-memory DraftsR2Bucket).
  it('syncs prompt, settings, attachment binaries, and send-clear tombstones across distinct browsers via Worker R2', async () => {
    let now = 1_765_000_000_000;
    const { bucket, store } = createMemoryR2Bucket();
    const doEnv = createFakeDoNamespace(bucket, { now: () => now });
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const upstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'u1' }), { status: 200 }),
    );
    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      const headers = new Headers(init?.headers);
      headers.set('origin', 'https://runcindy.com');
      const res = await handleProxyRequest(
        new Request(url, { ...init, headers }),
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: doEnv.namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      await doEnv.drainAll();
      return res;
    };
    const authProvider = async () => ({
      token: 'tok-u1',
      region: 'global' as const,
      accountScope: 'global:u1',
    });

    const browserA = new NewThreadDraftStore({
      tabId: 'chrome-a',
      channelName: 'chrome_only_channel',
      fetchFn: workerFetch,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    storesToDispose.push(browserA);

    const blobId = makeDraftBlobId();
    const rawImageBytes = new Uint8Array([137, 80, 78, 71]);
    const file = new File([rawImageBytes], 'diagram.png', { type: 'image/png' });
    await browserA.putLocalBlob('global:u1', blobId, file);
    browserA.updateDraft(
      'global:u1',
      {
        prompt: 'Cross-browser draft',
        executorId: 'dev-mac',
        workingDir: '/Users/me/app',
        modelSelection: { itemId: 'gpt-5', harness: 'codex', effort: 'medium', speed: 'ultrafast' },
        attachments: [
          {
            blobId,
            name: 'diagram.png',
            size: rawImageBytes.byteLength,
            mimeType: 'image/png',
            category: 'image',
            cloudStored: false,
            uploaded: sampleUploaded,
            uploadedTargetDeviceId: 'dev-mac',
            uploadedAt: now,
          },
        ],
      },
      { immediatePersist: true },
    );

    await browserA.flushCloudSync('global:u1');
    expect(store.has(`v1/global/u1/blobs/${blobId}`)).toBe(true);
    expect(browserA.getDraft('global:u1').serverRev).toBe(1);
    expect(browserA.getDraft('global:u1').attachments[0]?.cloudStored).toBe(true);

    // Simulate a completely separate browser (isolated localStorage & BroadcastChannel)
    vi.stubGlobal('localStorage', new MemoryStorage());
    const browserB = new NewThreadDraftStore({
      tabId: 'safari-b',
      channelName: 'safari_only_channel',
      fetchFn: workerFetch,
      authProvider,
      now: () => now + 5_000,
      disableIndexedDb: true,
    });
    storesToDispose.push(browserB);

    const pulledB = await browserB.pullFromCloud('global:u1', { force: true });
    expect(pulledB?.prompt).toBe('Cross-browser draft');
    expect(pulledB?.executorId).toBe('dev-mac');
    expect(pulledB?.workingDir).toBe('/Users/me/app');
    expect(pulledB?.modelSelection).toEqual({
      itemId: 'gpt-5',
      harness: 'codex',
      effort: 'medium',
      speed: 'ultrafast',
    });
    expect(pulledB?.attachments).toHaveLength(1);
    expect(pulledB?.attachments[0]?.cloudStored).toBe(true);

    // Browser B downloads the exact original image binary from R2 for preview / re-upload
    const downloadedFile = await browserB.ensureAttachmentFile('global:u1', pulledB!.attachments[0]!);
    expect(downloadedFile).not.toBeNull();
    expect(downloadedFile!.name).toBe('diagram.png');
    expect(new Uint8Array(await downloadedFile!.arrayBuffer())).toEqual(rawImageBytes);

    // Browser B submits the thread -> clears local & cloud draft + deletes R2 blobs
    now += 10_000;
    browserB.clearDraft('global:u1', { keepExecutorAndModel: true });
    await vi.waitFor(() => {
      expect(store.has(`v1/global/u1/blobs/${blobId}`)).toBe(false);
    });

    // Browser A returns and pulls -> receives cleared tombstone and clears its local draft
    now += 20_000;
    const syncedA: NewThreadDraft[] = [];
    browserA.subscribe('global:u1', (d) => syncedA.push(d));
    const pulledA = await browserA.pullFromCloud('global:u1', { force: true });
    expect(pulledA?.cleared).toBe(true);
    expect(pulledA?.prompt).toBe('');
    expect(pulledA?.attachments).toEqual([]);
    expect(syncedA.at(-1)?.cleared).toBe(true);
  });

  // Basis: Sign-out scope isolation must clear local browser drafts without wiping another account or cloud R2 draft.
  // Coverage gap: Signing out on one browser must not destroy the user's cloud draft for other browsers.
  // Minimal failing input: calling clearScope('global:u1') after syncing to R2 while global:u2 also has a local draft.
  // Tier: unit.
  it('clears local drafts on sign-out without affecting other accounts or deleting the cloud draft', async () => {
    const { bucket } = createMemoryR2Bucket();
    const doEnv = createFakeDoNamespace(bucket);
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const upstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'u1' }), { status: 200 }),
    );
    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      const headers = new Headers(init?.headers);
      headers.set('origin', 'https://runcindy.com');
      return handleProxyRequest(
        new Request(url, { ...init, headers }),
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: doEnv.namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
    };
    const s = new NewThreadDraftStore({
      tabId: 'signout-tab',
      channelName: 'nt_signout',
      fetchFn: workerFetch,
      authProvider: async () => ({ token: 'tok', region: 'global', accountScope: 'global:u1' }),
      disableIndexedDb: true,
    });
    storesToDispose.push(s);

    s.updateDraft('global:u1', { prompt: 'Private draft' }, { immediatePersist: true });
    s.updateDraft('global:u2', { prompt: 'Other user draft' }, { immediatePersist: true, skipCloudPush: true });
    const readCloudPrompt = async () => {
      const res = await workerFetch('/proxy/drafts/new-thread?region=global', {
        headers: { authorization: 'Bearer tok' },
      });
      const data = (await res.json()) as { draft: { prompt: string } | null };
      return data.draft?.prompt ?? null;
    };
    await s.flushCloudSync('global:u1');
    expect(await readCloudPrompt()).toBe('Private draft');

    s.clearScope('global:u1');
    expect(s.getDraft('global:u1').prompt).toBe('');
    expect(s.getDraft('global:u2').prompt).toBe('Other user draft');
    expect(await readCloudPrompt()).toBe('Private draft');
  });

  // Basis: Agent-Net uploaded attachment refs expire after 24h and are encrypted strictly for the target Runner.
  // Coverage gap: Reusing an expired or cross-device Agent-Net attachment ref would fail on Send.
  // Minimal failing input: checking reuse across same-device fresh, different-device, and >20h expired uploads.
  // Tier: unit.
  it('reuses uploaded attachment refs only when fresh and matching the target Runner device', () => {
    const now = 1_765_000_000_000;
    const base = {
      uploaded: sampleUploaded,
      uploadedTargetDeviceId: 'dev-1',
      uploadedAt: now - 1000,
    };
    expect(isUploadedRefReusable(base, 'dev-1', now)).toBe(true);
    expect(isUploadedRefReusable(base, 'dev-2', now)).toBe(false);
    expect(isUploadedRefReusable({ ...base, uploadedAt: now - AGENT_NET_UPLOAD_REUSE_TTL_MS }, 'dev-1', now)).toBe(
      false,
    );
    expect(isUploadedRefReusable({ ...base, uploaded: null }, 'dev-1', now)).toBe(false);
  });

  // Basis: Production App.tsx passes `region:userId:orgId` (including trailing colon for personal accounts)
  //        while getDiagnosticsAuthContext() returns `region:userId`; also guards send-clear vs in-flight save,
  //        failed clear retry, and sibling server-ack not clobbering newer edits.
  // Coverage gap: Review caught scope mismatch blocking all cloud sync, concurrent PUT/DELETE 409 restoring
  //               sent prompts, dropped failed DELETEs, and sibling server-ack clobbering newer tab edits.
  // Minimal failing input: App scope `global:u1:` with authScope `global:u1`, clearDraft during in-flight PUT,
  //                        503 on DELETE then flush retry, and Tab B edit while Tab A PUT is in flight.
  // Tier: unit.
  it('supports App scope format, serializes send-clear after in-flight save, retries failed clears, and preserves newer sibling edits on ack', async () => {
    expect(matchesDraftAuthScope('global:u1', 'global:u1:')).toBe(true);
    expect(matchesDraftAuthScope('global:u1', 'global:u1:org-9')).toBe(true);
    expect(matchesDraftAuthScope('global:u1', 'global:u2:')).toBe(false);

    const { bucket } = createMemoryR2Bucket();
    const doEnv = createFakeDoNamespace(bucket);
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const upstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p1', membership: { id: 'u1' } }), { status: 200 }),
    );
    let releaseFirstPut: (() => void) | null = null;
    let failNextDelete = false;
    let putCount = 0;

    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT' && url.includes('/proxy/drafts/new-thread?') && putCount === 0) {
        putCount += 1;
        await new Promise<void>((resolve) => {
          releaseFirstPut = resolve;
        });
      }
      if (method === 'DELETE' && failNextDelete) {
        failNextDelete = false;
        return new Response(JSON.stringify({ error: 'Temporary outage' }), { status: 503 });
      }
      const headers = new Headers(init?.headers);
      headers.set('origin', 'https://runcindy.com');
      const res = await handleProxyRequest(
        new Request(url, { ...init, headers }),
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: doEnv.namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      await doEnv.drainAll();
      return res;
    };
    const authProvider = async () => ({
      token: 'tok-u1',
      region: 'global' as const,
      accountScope: 'global:u1', // matches App.tsx's `global:u1:`
    });

    let now = 1_765_100_000_000;
    const tabA = new NewThreadDraftStore({
      tabId: 'tab-a',
      channelName: 'nt_race_sync',
      fetchFn: workerFetch,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    const tabB = new NewThreadDraftStore({
      tabId: 'tab-b',
      channelName: 'nt_race_sync',
      fetchFn: workerFetch,
      authProvider,
      now: () => now + 100,
      disableIndexedDb: true,
    });
    storesToDispose.push(tabA, tabB);

    // 1. Tab A starts saving `Draft 1` using App.tsx's `global:u1:` scope; while PUT is in flight, Tab B types `Draft 2`
    tabA.updateDraft('global:u1:', { prompt: 'Draft 1' }, { immediatePersist: true, immediateCloudPush: true });
    await vi.waitFor(() => expect(releaseFirstPut).not.toBeNull());
    now += 200;
    tabB.updateDraft('global:u1:', { prompt: 'Draft 2 (newer)' }, { immediatePersist: true, skipCloudPush: true });

    // Release Tab A's older PUT -> server-ack must advance serverRev on Tab B WITHOUT clobbering `Draft 2 (newer)`
    releaseFirstPut!();
    await vi.waitFor(() => expect(tabB.getDraft('global:u1:').serverRev).toBe(1));
    expect(tabB.getDraft('global:u1:').prompt).toBe('Draft 2 (newer)');
    expect(tabB.getDraft('global:u1:').dirty).toBe(true);

    // Flush Tab B's newer edit -> commits cleanly as serverRev 2
    await tabB.flushCloudSync('global:u1:');
    expect(tabB.getDraft('global:u1:').serverRev).toBe(2);

    // 2. Simulate failed DELETE (503) -> local tombstone stays dirty and retries on flushCloudSync
    failNextDelete = true;
    now += 500;
    tabB.clearDraft('global:u1:');
    await vi.waitFor(() => expect(failNextDelete).toBe(false));
    await vi.waitFor(() => expect(tabB.getDraft('global:u1:').cleared).toBe(true));
    expect(tabB.getDraft('global:u1:').dirty).toBe(true);

    await tabB.flushCloudSync('global:u1:');
    expect(tabB.getDraft('global:u1:').dirty).toBe(false);
    expect(tabB.getDraft('global:u1:').serverRev).toBe(3);

    // 3. Send-clear queued while an autosave PUT is in flight must serialize cleanly without restoring the sent prompt
    putCount = 0;
    releaseFirstPut = null;
    now += 1000;
    tabA.updateDraft('global:u1:', { prompt: 'Will be sent mid-save' }, { immediatePersist: true, immediateCloudPush: true });
    await vi.waitFor(() => expect(releaseFirstPut).not.toBeNull());
    now += 100;
    tabA.clearDraft('global:u1:');
    releaseFirstPut!();
    await vi.waitFor(() => {
      const d = tabA.getDraft('global:u1:');
      expect(d.cleared).toBe(true);
      expect(d.dirty).toBe(false);
    });
    expect(tabA.getDraft('global:u1:').prompt).toBe('');
  });

  // Basis: Review findings on clear conflicts, stale tombstone GETs, failed attachment backoff retry, and 429 retry scheduling.
  // Coverage gap: Older cloud saves conflicting with a newer clear, stale tombstone GETs cancelling a newer clear,
  //               session-long attachment upload cutoffs, and stranded 429-backed-off drafts had no regression tests.
  // Minimal failing input: (1) Browser A clears at T2 while Browser B saved rev 2 at T1; (2) stale tombstone GET rev 1
  //                        arriving during pending clear rev 2; (3) 429 Retry-After scheduling automatic retry.
  // Tier: unit (vi.useFakeTimers for deterministic backoff/retry verification).
  it('advances newer clears past older conflicting saves, ignores stale tombstones, and retries after 429 backoff', async () => {
    vi.useFakeTimers();
    try {
      let now = 1_765_200_000_000;
      const { bucket } = createMemoryR2Bucket();
      const doEnv = createFakeDoNamespace(bucket, { now: () => now });
      const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
      const upstream = vi.fn(async () =>
        new Response(JSON.stringify({ passportId: 'p1', membership: { id: 'u1' } }), { status: 200 }),
      );
      let return429Once = false;
      const workerFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
        if (return429Once && (init?.method ?? 'GET').toUpperCase() === 'PUT') {
          return429Once = false;
          return new Response(JSON.stringify({ error: 'Rate limited' }), {
            status: 429,
            headers: { 'retry-after': '2' },
          });
        }
        const headers = new Headers(init?.headers);
        headers.set('origin', 'https://runcindy.com');
        const res = await handleProxyRequest(
          new Request(url, { ...init, headers }),
          { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: doEnv.namespace },
          upstream as typeof fetch,
          undefined,
          undefined,
          limiter,
        );
        await doEnv.drainAll();
        return res;
      };
      const authProvider = async () => ({
        token: 'tok-u1',
        region: 'global' as const,
        accountScope: 'global:u1',
      });

      const browserA = new NewThreadDraftStore({
        tabId: 'a',
        channelName: 'nt_greptile_a',
        fetchFn: workerFetch,
        authProvider,
        cloudPushDebounceMs: 50,
        now: () => now,
        disableIndexedDb: true,
      });
      const browserB = new NewThreadDraftStore({
        tabId: 'b',
        channelName: 'nt_greptile_b',
        fetchFn: workerFetch,
        authProvider,
        cloudPushDebounceMs: 50,
        now: () => now,
        disableIndexedDb: true,
      });
      storesToDispose.push(browserA, browserB);

      // 1. Both browsers sync rev 1; Browser B saves rev 2 at T+1000; Browser A clears at T+5000 (newer than B)
      browserA.updateDraft('global:u1:', { prompt: 'v1' }, { immediatePersist: true });
      await browserA.flushCloudSync('global:u1:');
      expect(browserA.getDraft('global:u1:').serverRev).toBe(1);

      now += 1_000;
      await browserB.pullFromCloud('global:u1:', { force: true });
      browserB.updateDraft('global:u1:', { prompt: 'v2' }, { immediatePersist: true });
      await browserB.flushCloudSync('global:u1:');
      expect(browserB.getDraft('global:u1:').serverRev).toBe(2);

      // Browser A still has serverRev=1, clears at T+5000 -> first DELETE gets 409 with rev 2 (updatedAt T+1000),
      // advances serverRev to 2 and schedules retry which commits tombstone rev 3!
      now += 4_000;
      browserA.clearDraft('global:u1:');
      await vi.waitFor(() => expect(browserA.getDraft('global:u1:').serverRev).toBe(2));
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() => {
        expect(browserA.getDraft('global:u1:').cleared).toBe(true);
        expect(browserA.getDraft('global:u1:').dirty).toBe(false);
        expect(browserA.getDraft('global:u1:').serverRev).toBe(3);
      });

      // 2. Rate-limited PUT (429 Retry-After: 2) automatically retries once the backoff window ends
      return429Once = true;
      now += 1_000;
      browserA.updateDraft('global:u1:', { prompt: 'After 429' }, { immediatePersist: true, immediateCloudPush: true });
      await vi.waitFor(() => expect(return429Once).toBe(false));
      expect(browserA.getDraft('global:u1:').dirty).toBe(true);

      now += 2_500;
      await vi.advanceTimersByTimeAsync(2_500);
      await vi.waitFor(() => {
        expect(browserA.getDraft('global:u1:').dirty).toBe(false);
        expect(browserA.getDraft('global:u1:').serverRev).toBe(4);
      });

      // 3. R2 7-day lifecycle expiration: server object disappears and Browser B creates a fresh draft at serverRev=1;
      //    Browser A (clean at serverRev=4) must adopt the strictly newer cloud draft even though 1 < 4!
      now += 8 * 24 * 60 * 60 * 1000;
      browserB.updateDraft('global:u1:', { prompt: 'Fresh draft after 7d expiry' }, { immediatePersist: true });
      await browserB.flushCloudSync('global:u1:');
      expect(browserB.getDraft('global:u1:').serverRev).toBe(1);

      const adoptedAfterExpiry = await browserA.pullFromCloud('global:u1:', { force: true });
      expect(adoptedAfterExpiry?.prompt).toBe('Fresh draft after 7d expiry');
      expect(adoptedAfterExpiry?.serverRev).toBe(1);

      // 4. R2 7-day expiry followed by a newer clear tombstone at a lower serverRev must clear a
      //    clean non-cleared local draft (incarnationId change).
      // First advance browserA cleanly to serverRev=2 in incarnation 2
      now += 1_000;
      browserA.updateDraft('global:u1:', { prompt: 'Clean rev 2 before expiry' }, { immediatePersist: true });
      await browserA.flushCloudSync('global:u1:');
      expect(browserA.getDraft('global:u1:').dirty).toBe(false);
      expect(browserA.getDraft('global:u1:').serverRev).toBe(2);

      // Now expire R2 and have browserB write + clear a new incarnation ending at serverRev=1 (direct tombstone)
      now += 8 * 24 * 60 * 60 * 1000;
      browserB.clearDraft('global:u1:');
      await browserB.flushCloudSync('global:u1:');
      expect(browserB.getDraft('global:u1:').serverRev).toBe(1);

      const clearedAfterExpiry = await browserA.pullFromCloud('global:u1:', { force: true });
      expect(clearedAfterExpiry?.cleared).toBe(true);
      expect(clearedAfterExpiry?.prompt).toBe('');
      expect(clearedAfterExpiry?.serverRev).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: Review findings on uncached child-scope sign-out race, equal-rev sibling mutationId collisions,
  //        and re-uploading removed blobs under fresh IDs on 409 rebase.
  // Coverage gap: Parent clearScope during uncached child pull, distinct sibling rev-1 server-ack collisions,
  //               and rebase over remote blob removal had no regression coverage.
  // Minimal failing input: (1) pullFromCloud('global:u1:') pending when clearScope('global:u1') runs;
  //                        (2) two tabs each at rev=1 with different prompts while tabA acks;
  //                        (3) tabA deletes blob X then tabB rebases newer edit retaining X.
  // Tier: unit.
  it('invalidates uncached child-scope in-flight pulls on parent sign-out and isolates concurrent equal-rev sibling mutations', async () => {
    // 1. Parent clearScope('global:u1') cancels an in-flight pull for uncached 'global:u1:'
    let releaseFetch!: (res: Response) => void;
    const delayedFetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          releaseFetch = resolve;
        }),
    ) as unknown as typeof fetch;

    const freshBrowser = new NewThreadDraftStore({
      channelName: 'test-parent-signout-race',
      fetchFn: delayedFetch,
      authProvider: async () => ({ token: 'tok', region: 'global', accountScope: 'global:u1' }),
      disableIndexedDb: true,
    });
    storesToDispose.push(freshBrowser);

    const pendingPull = freshBrowser.pullFromCloud('global:u1:', { force: true });
    await vi.waitFor(() => expect(delayedFetch).toHaveBeenCalledTimes(1));

    // Sign out parent scope BEFORE the response resolves (child scope has no cache entry yet)
    freshBrowser.clearScope('global:u1');

    releaseFetch(
      new Response(
        JSON.stringify({
          draft: {
            schemaVersion: 1,
            incarnationId: 'inc-1',
            prompt: 'Private draft that must not leak',
            executorId: 'exec-1',
            workingDir: '/secret',
            modelSelection: null,
            attachments: [],
            serverRev: 3,
            updatedAt: Date.now(),
            cleared: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const pullResult = await pendingPull;
    expect(pullResult).toBeNull();
    expect(freshBrowser.getDraft('global:u1:').prompt).toBe('');
    expect(localStorage.getItem('nara_new_thread_draft_v1::global%3Au1%3A')).toBeNull();

    // 2. Two tabs independently produce different rev-1 edits; Tab A's server-ack must NOT mark
    //    Tab B's distinct rev-1 edit clean.
    const { bucket } = createMemoryR2Bucket();
    const baseNow = Date.now() - 5_000;
    let now = baseNow;
    const doEnv = createFakeDoNamespace(bucket, { now: () => now });
    const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const upstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p1', membership: { id: 'u1' } }), { status: 200 }),
    );
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      const headers = new Headers(init?.headers);
      headers.set('origin', 'https://runcindy.com');
      const res = await handleProxyRequest(
        new Request(url, { ...init, headers }),
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: doEnv.namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      await doEnv.drainAll();
      return res;
    };
    const authProvider = async () => ({ token: 'tok-u1', region: 'global' as const, accountScope: 'global:u1' });
    const tabA = new NewThreadDraftStore({
      tabId: 'tab-a-mut',
      channelName: 'test-mut-id-collision',
      fetchFn,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    const tabB = new NewThreadDraftStore({
      tabId: 'tab-b-mut',
      channelName: 'test-mut-id-collision',
      fetchFn,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    storesToDispose.push(tabA, tabB);

    // Tab B edits at T+500 (rev=1), Tab A edits at T (rev=1) with an older timestamp so Tab B keeps its own rev=1 edit
    now = baseNow + 500;
    tabB.updateDraft('global:u1:', { prompt: 'Tab B newer edit' }, { immediatePersist: true, skipCloudPush: true });
    now = baseNow;
    tabA.updateDraft('global:u1:', { prompt: 'Tab A older edit' }, { immediatePersist: true, skipCloudPush: true });
    await tabA.flushCloudSync('global:u1:');

    // Tab B still has its distinct rev=1 edit and MUST remain dirty so its edit is not lost
    expect(tabB.getDraft('global:u1:').prompt).toBe('Tab B newer edit');
    expect(tabB.getDraft('global:u1:').dirty).toBe(true);

    // 3. Rebase over a remote draft that removed a blob re-uploads retained local bytes under a fresh blobId
    now = baseNow + 1_000;
    const origBlobId = makeDraftBlobId();
    const file = new File([new Uint8Array([9, 8, 7, 6])], 'keep.bin', { type: 'application/octet-stream' });
    await tabB.putLocalBlob('global:u1:', origBlobId, file);
    tabB.updateDraft(
      'global:u1:',
      {
        prompt: 'Keep file',
        attachments: [
          {
            blobId: origBlobId,
            name: 'keep.bin',
            size: file.size,
            mimeType: file.type,
            category: 'file',
            cloudStored: false,
          },
        ],
      },
      { immediatePersist: true, skipCloudPush: true },
    );
    await tabB.flushCloudSync('global:u1:');
    const syncedRev = tabB.getDraft('global:u1:').serverRev;
    expect(tabB.getDraft('global:u1:').attachments[0]?.cloudStored).toBe(true);

    // Browser A removes the attachment and commits syncedRev + 1 (deleting origBlobId from R2)
    const otherBrowser = new NewThreadDraftStore({
      tabId: 'other-browser',
      channelName: 'test-other-browser-rebase',
      fetchFn,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    storesToDispose.push(otherBrowser);
    await otherBrowser.pullFromCloud('global:u1:', { force: true });
    now = baseNow + 2_000;
    otherBrowser.updateDraft(
      'global:u1:',
      { prompt: 'Removed file', attachments: [] },
      { immediatePersist: true, skipCloudPush: true },
    );
    await otherBrowser.flushCloudSync('global:u1:');
    expect(await bucket.get(`v1/global/u1/blobs/${origBlobId}`)).toBeNull();

    // Tab B makes a newer edit while still at syncedRev retaining the attachment; on 409 rebase
    // it must re-upload under a fresh blobId so R2 holds a valid blob for the committed metadata!
    now = baseNow + 3_000;
    tabB.updateDraft('global:u1:', { prompt: 'Keep file + newer edit' }, { immediatePersist: true, skipCloudPush: true });
    await tabB.flushCloudSync('global:u1:');
    const finalDraft = tabB.getDraft('global:u1:');
    expect(finalDraft.serverRev).toBe(syncedRev + 2);
    expect(finalDraft.attachments).toHaveLength(1);
    const finalBlobId = finalDraft.attachments[0]!.blobId;
    expect(finalBlobId).not.toBe(origBlobId);
    expect(finalDraft.attachments[0]!.cloudStored).toBe(true);
    expect(await bucket.get(`v1/global/u1/blobs/${finalBlobId}`)).not.toBeNull();

    // 4. Removing an attachment while its FIRST R2 upload is in flight deletes the orphaned blob from R2
    let holdFirstBlobPut = true;
    let releaseFirstBlobPut!: () => void;
    const gatedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      if (holdFirstBlobPut && (init?.method ?? 'GET').toUpperCase() === 'PUT' && url.includes('/blobs/')) {
        holdFirstBlobPut = false;
        const res = await fetchFn(input, init);
        await new Promise<void>((resolve) => {
          releaseFirstBlobPut = resolve;
        });
        return res;
      }
      return fetchFn(input, init);
    };
    const orphanTab = new NewThreadDraftStore({
      tabId: 'orphan-tab',
      channelName: 'test-orphan-mid-upload',
      fetchFn: gatedFetch,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    storesToDispose.push(orphanTab);
    await orphanTab.pullFromCloud('global:u1:', { force: true });
    now = baseNow + 4_000;
    const doomedBlobId = makeDraftBlobId();
    const doomedFile = new File([new Uint8Array([1, 2, 3, 4, 5])], 'doomed.bin', {
      type: 'application/octet-stream',
    });
    await orphanTab.putLocalBlob('global:u1:', doomedBlobId, doomedFile);
    orphanTab.updateDraft(
      'global:u1:',
      {
        prompt: 'Keep prompt text',
        attachments: [
          {
            blobId: doomedBlobId,
            name: 'doomed.bin',
            size: doomedFile.size,
            mimeType: doomedFile.type,
            category: 'file',
            cloudStored: false,
          },
        ],
      },
      { immediatePersist: true, skipCloudPush: true },
    );
    const flushPromise = orphanTab.flushCloudSync('global:u1:');
    await vi.waitFor(async () => {
      expect(await bucket.get(`v1/global/u1/blobs/${doomedBlobId}`)).not.toBeNull();
    });
    // User removes the attachment while its first R2 upload is still in flight, keeping prompt text
    now = baseNow + 4_500;
    orphanTab.updateDraft(
      'global:u1:',
      { prompt: 'Keep prompt text', attachments: [] },
      { immediatePersist: true, skipCloudPush: true },
    );
    releaseFirstBlobPut();
    await flushPromise;
    expect(await bucket.get(`v1/global/u1/blobs/${doomedBlobId}`)).toBeNull();
    expect(orphanTab.getDraft('global:u1:').attachments).toHaveLength(0);

    // 5. Newly uploaded blob is deleted from R2 if metadata PUT gets 409 and adopts a newer conflicting draft
    now = baseNow + 5_000;
    const conflictBlobId = makeDraftBlobId();
    const conflictFile = new File([new Uint8Array([4, 3, 2, 1])], 'conflict.bin', {
      type: 'application/octet-stream',
    });
    // browserA has a newer draft committed on the server (updatedAt = baseNow + 6_000)
    now = baseNow + 6_000;
    otherBrowser.updateDraft(
      'global:u1:',
      { prompt: 'Newer remote winner', attachments: [] },
      { immediatePersist: true, skipCloudPush: true },
    );
    await otherBrowser.flushCloudSync('global:u1:');

    // orphanTab (still at older serverRev, updatedAt = baseNow + 5_000) uploads conflictBlobId, then gets 409 and adopts remote
    now = baseNow + 5_000;
    await orphanTab.putLocalBlob('global:u1:', conflictBlobId, conflictFile);
    orphanTab.updateDraft(
      'global:u1:',
      {
        prompt: 'Older local loser',
        attachments: [
          {
            blobId: conflictBlobId,
            name: 'conflict.bin',
            size: conflictFile.size,
            mimeType: conflictFile.type,
            category: 'file',
            cloudStored: false,
          },
        ],
      },
      { immediatePersist: true, skipCloudPush: true },
    );
    await orphanTab.flushCloudSync('global:u1:');
    expect(orphanTab.getDraft('global:u1:').prompt).toBe('Newer remote winner');
    expect(await bucket.get(`v1/global/u1/blobs/${conflictBlobId}`)).toBeNull();

    // 6. Earlier empty GET arriving after an autosave PUT + clear MUST NOT mark the pending clear clean
    const { bucket: raceBucket } = createMemoryR2Bucket();
    const raceDoEnv = createFakeDoNamespace(raceBucket);
    const raceLimiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 60 });
    const raceUpstream = vi.fn(async () =>
      new Response(JSON.stringify({ passportId: 'p2', membership: { id: 'u2' } }), { status: 200 }),
    );
    let releaseInitialGet!: () => void;
    let releasePut!: () => void;
    let holdGet = true;
    let holdPut = true;
    const raceFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      headers.set('origin', 'https://runcindy.com');
      const res = await handleProxyRequest(
        new Request(url, { ...init, headers }),
        { DRAFTS_BUCKET: raceBucket, DRAFT_SYNC_HUB: raceDoEnv.namespace },
        raceUpstream as typeof fetch,
        undefined,
        undefined,
        raceLimiter,
      );
      await raceDoEnv.drainAll();
      if (holdGet && method === 'GET') {
        holdGet = false;
        await new Promise<void>((resolve) => {
          releaseInitialGet = resolve;
        });
      } else if (holdPut && method === 'PUT') {
        holdPut = false;
        await new Promise<void>((resolve) => {
          releasePut = resolve;
        });
      }
      return res;
    };
    const raceStore = new NewThreadDraftStore({
      tabId: 'race-empty-get',
      channelName: 'test-empty-get-vs-clear',
      fetchFn: raceFetch,
      authProvider: async () => ({ token: 'tok-u2', region: 'global' as const, accountScope: 'global:u2' }),
      disableIndexedDb: true,
    });
    storesToDispose.push(raceStore);

    const initialGetPromise = raceStore.pullFromCloud('global:u2:', { force: true });
    await vi.waitFor(() => expect(holdGet).toBe(false));

    // User types a draft and autosave PUT starts while initial empty GET is still in flight
    raceStore.updateDraft('global:u2:', { prompt: 'Sent draft' }, { immediatePersist: true, immediateCloudPush: true });
    await vi.waitFor(() => expect(holdPut).toBe(false));

    // User sends/clears the draft while both initial empty GET and autosave PUT are still in flight
    raceStore.clearDraft('global:u2:');

    // Initial empty GET resolves first — must NOT mark the pending clear clean!
    releaseInitialGet();
    await initialGetPromise;
    expect(raceStore.getDraft('global:u2:').cleared).toBe(true);
    expect(raceStore.getDraft('global:u2:').dirty).toBe(true);

    // Now the in-flight PUT finishes -> serialized clear MUST follow up and commit a tombstone!
    releasePut();
    await vi.waitFor(async () => {
      const snapRes = await handleProxyRequest(
        new Request('https://runcindy.com/proxy/drafts/new-thread?region=global', {
          headers: { origin: 'https://runcindy.com', authorization: 'Bearer tok-u2' },
        }),
        { DRAFTS_BUCKET: raceBucket, DRAFT_SYNC_HUB: raceDoEnv.namespace },
        raceUpstream as typeof fetch,
        undefined,
        undefined,
        raceLimiter,
      );
      const data = (await snapRes.json()) as { draft: { cleared: boolean; prompt: string } | null };
      expect(data.draft).not.toBeNull();
      expect(data.draft!.cleared).toBe(true);
      expect(data.draft!.prompt).toBe('');
      expect(raceStore.getDraft('global:u2:').dirty).toBe(false);
    });

    // 7. Legacy local draft without incarnationId (high serverRev) reconciles downward against a fresh DO incarnation
    //    and a same-millisecond cloud tombstone never wipes an active dirty local draft with content.
    let legacyNow = Date.UTC(2026, 11, 1, 15, 0, 0);
    const legacyScope = 'global:u-legacy:';
    localStorage.setItem(
      `nara_new_thread_draft_v1::${encodeURIComponent(legacyScope)}`,
      JSON.stringify({
        prompt: 'Active legacy draft',
        executorId: '',
        workingDir: '',
        modelSelection: null,
        attachments: [],
        rev: 12,
        serverRev: 10,
        cleared: false,
        updatedAt: legacyNow,
        dirty: true,
      }),
    );
    const legacyStore = new NewThreadDraftStore({
      tabId: 'legacy-incarnation-tab',
      channelName: 'test-legacy-incarnation',
      now: () => legacyNow,
      disableIndexedDb: true,
    });
    storesToDispose.push(legacyStore);

    // Same-millisecond tombstone from a fresh incarnation (serverRev: 1 < local serverRev: 10, local has no incarnationId)
    legacyStore.applyCloudDraft(legacyScope, {
      schemaVersion: 1,
      incarnationId: 'fresh-do-inc',
      prompt: '',
      executorId: '',
      workingDir: '',
      modelSelection: null,
      attachments: [],
      serverRev: 1,
      updatedAt: legacyNow,
      cleared: true,
    });
    const afterReconcile = legacyStore.getDraft(legacyScope);
    expect(afterReconcile.prompt).toBe('Active legacy draft');
    expect(afterReconcile.cleared).toBe(false);
    expect(afterReconcile.serverRev).toBe(1);
    expect(afterReconcile.incarnationId).toBe('fresh-do-inc');

    // Successive edits on a slower clock after a clock-ahead synced draft advance `updatedAt`
    // strictly (`T+1` -> `T+2`), so an earlier in-flight HTTP PUT echo at `T+1` cannot overwrite
    // newer typing at `T+2` and instead rebases `serverRev`.
    const futurePeerTs = legacyNow + 60_000;
    legacyStore.applyCloudDraft(legacyScope, {
      schemaVersion: 1,
      incarnationId: 'fresh-do-inc',
      prompt: 'From fast peer',
      executorId: '',
      workingDir: '',
      modelSelection: null,
      attachments: [],
      serverRev: 2,
      updatedAt: futurePeerTs,
      cleared: false,
    });
    const firstEdit = legacyStore.updateDraft(
      legacyScope,
      { prompt: 'h' },
      { immediatePersist: true, skipCloudPush: true },
    );
    const secondEdit = legacyStore.updateDraft(
      legacyScope,
      { prompt: 'hello' },
      { immediatePersist: true, skipCloudPush: true },
    );
    expect(secondEdit.updatedAt).toBeGreaterThan(firstEdit.updatedAt);

    legacyStore.applyCloudDraft(legacyScope, {
      schemaVersion: 1,
      incarnationId: 'fresh-do-inc',
      prompt: firstEdit.prompt,
      executorId: '',
      workingDir: '',
      modelSelection: null,
      attachments: [],
      serverRev: 3,
      updatedAt: firstEdit.updatedAt,
      cleared: false,
    });
    const afterEarlierPutEcho = legacyStore.getDraft(legacyScope);
    expect(afterEarlierPutEcho.prompt).toBe('hello');
    expect(afterEarlierPutEcho.serverRev).toBe(3);
    expect(afterEarlierPutEcho.dirty).toBe(true);
  });
});
