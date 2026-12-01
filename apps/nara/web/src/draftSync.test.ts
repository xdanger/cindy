import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadDraftSyncStore, type SyncedThreadDraft } from './draftSync';
import type { NaraSerializedAttachment } from './attachments';

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  onmessage: ((ev: MessageEvent) => void) | null = null;

  constructor(readonly name: string) {
    let set = MockBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      MockBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown): void {
    const peers = MockBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this) {
        peer.onmessage?.({ data } as MessageEvent);
      }
    }
  }

  close(): void {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

const sampleAttachment: NaraSerializedAttachment = {
  id: 'att-1',
  name: 'spec.md',
  path: 'xdt-oss-attach://m/abc/spec.md',
  ext: '.md',
  size: 512,
  sha256: 'deadbeef',
  category: 'text',
  mimeType: 'text/markdown',
  originalName: 'spec.md',
};

describe('ThreadDraftSyncStore', () => {
  const origLocalStorage = globalThis.localStorage;
  const origBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    vi.useFakeTimers();
    MockBroadcastChannel.channels.clear();
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
  });

  afterEach(() => {
    vi.useRealTimers();
    MockBroadcastChannel.channels.clear();
    vi.unstubAllGlobals();
    if (origLocalStorage) globalThis.localStorage = origLocalStorage;
    if (origBroadcastChannel) globalThis.BroadcastChannel = origBroadcastChannel;
  });

  // Basis: Real-time composer draft sync across windows — typing text, attaching files, or
  // clearing on send in Window A immediately mirrors into Window B for the same thread while
  // keeping other threads independent and persisting across reloads.
  // Coverage gap: `ThreadDraftSyncStore` is a new module with no prior test coverage.
  // Minimal failing input: two stores on the same channel updating `cn:u1` / `dev-1::s1`.
  // Tier: unit
  it('syncs draft text, ready attachments, and clear-on-send across windows in real time and persists to localStorage', () => {
    let now = 10_000;
    const winA = new ThreadDraftSyncStore({
      tabId: 'win-a',
      channelName: 'draft_test_1',
      persistDebounceMs: 100,
      now: () => now,
    });
    const winB = new ThreadDraftSyncStore({
      tabId: 'win-b',
      channelName: 'draft_test_1',
      persistDebounceMs: 100,
      now: () => now,
    });

    const receivedB: SyncedThreadDraft[] = [];
    const receivedOtherThread: SyncedThreadDraft[] = [];
    winB.subscribe('cn:u1', 'dev-1::s1', (d) => receivedB.push(d));
    winB.subscribe('cn:u1', 'dev-1::s2', (d) => receivedOtherThread.push(d));

    // Typing in Window A immediately broadcasts to Window B on the same thread
    now = 10_100;
    winA.updateDraft('cn:u1', 'dev-1::s1', { text: 'Hello from A' });
    expect(receivedB).toHaveLength(1);
    expect(receivedB[0]?.text).toBe('Hello from A');
    expect(receivedOtherThread).toHaveLength(0);

    // Attaching a ready file in Window B syncs back to Window A with bumped revision
    const receivedA: SyncedThreadDraft[] = [];
    winA.subscribe('cn:u1', 'dev-1::s1', (d) => receivedA.push(d));
    now = 10_200;
    winB.updateDraft('cn:u1', 'dev-1::s1', { attachments: [sampleAttachment] });
    expect(receivedA).toHaveLength(1);
    expect(receivedA[0]?.text).toBe('Hello from A');
    expect(receivedA[0]?.attachments).toHaveLength(1);
    expect(receivedA[0]?.attachments[0]?.path).toBe(sampleAttachment.path);

    // Debounced persistence writes to localStorage so a freshly opened Window C restores it
    vi.advanceTimersByTime(150);
    const winC = new ThreadDraftSyncStore({
      tabId: 'win-c',
      channelName: 'draft_test_1',
      now: () => now,
    });
    const restoredC = winC.getDraft('cn:u1', 'dev-1::s1');
    expect(restoredC.text).toBe('Hello from A');
    expect(restoredC.attachments[0]?.name).toBe('spec.md');

    // Sending clears draft immediately across all windows while keeping a version tombstone
    // so a freshly opened Window D starts above the cleared revision and syncs cleanly back to A/B.
    now = 10_300;
    const cleared = winA.updateDraft(
      'cn:u1',
      'dev-1::s1',
      { text: '', attachments: [], stashedDrafts: [] },
      { immediatePersist: true },
    );
    expect(winB.getDraft('cn:u1', 'dev-1::s1').text).toBe('');
    expect(winB.getDraft('cn:u1', 'dev-1::s1').attachments).toEqual([]);

    const winD = new ThreadDraftSyncStore({
      tabId: 'win-d',
      channelName: 'draft_test_1',
      now: () => now,
    });
    now = 10_400;
    const nextFromD = winD.updateDraft('cn:u1', 'dev-1::s1', { text: 'Fresh after send' });
    expect(nextFromD.rev).toBeGreaterThan(cleared.rev);
    expect(winA.getDraft('cn:u1', 'dev-1::s1').text).toBe('Fresh after send');
    expect(winB.getDraft('cn:u1', 'dev-1::s1').text).toBe('Fresh after send');

    winA.dispose();
    winB.dispose();
    winC.dispose();
    winD.dispose();
  });

  // Basis: Sign-out scope isolation — `clearScope` purges all stored drafts for that account
  // across sibling windows without touching another account's drafts.
  // Coverage gap: cross-tab draft cleanup on sign-out had no test coverage.
  // Minimal failing input: calling `clearScope('cn:u1')` while both `cn:u1` and `global:u2` have drafts.
  // Tier: unit
  it('clears all drafts for a signed-out scope across windows without affecting other accounts', () => {
    const winA = new ThreadDraftSyncStore({ tabId: 'win-a', channelName: 'draft_test_2', persistDebounceMs: 10 });
    const winB = new ThreadDraftSyncStore({ tabId: 'win-b', channelName: 'draft_test_2', persistDebounceMs: 10 });

    const clearedInB: string[] = [];
    winB.subscribe('cn:u1', 'dev-1::s1', (d) => clearedInB.push(d.text));

    winA.updateDraft('cn:u1', 'dev-1::s1', { text: 'Secret draft' }, { immediatePersist: true });
    winA.updateDraft('cn:u1:org-9', 'dev-1::s1', { text: 'Org draft' }, { immediatePersist: true });
    winA.updateDraft('global:u2', 'dev-1::s1', { text: 'Other account' }, { immediatePersist: true });

    winA.clearScope('cn:u1');
    expect(winB.getDraft('cn:u1', 'dev-1::s1').text).toBe('');
    expect(winB.getDraft('cn:u1:org-9', 'dev-1::s1').text).toBe('');
    expect(clearedInB.at(-1)).toBe('');
    expect(winB.getDraft('global:u2', 'dev-1::s1').text).toBe('Other account');

    winA.dispose();
    winB.dispose();
  });

  // Basis: Revision-guarded send clear — if Window B types a follow-up while Window A's send is
  // in flight, Window A's completion clear must NOT wipe Window B's newer edit.
  // Coverage gap: `updateDraftIfRevisionMatches` was added to guard send clear/restore races.
  // Minimal failing input: Window B updates draft before Window A clears with stale `expectedRev`.
  // Tier: unit
  it('preserves newer sibling-window edits when updateDraftIfRevisionMatches sees a newer revision', () => {
    const winA = new ThreadDraftSyncStore({ tabId: 'win-a', channelName: 'draft_test_3', persistDebounceMs: 10 });
    const winB = new ThreadDraftSyncStore({ tabId: 'win-b', channelName: 'draft_test_3', persistDebounceMs: 10 });

    // Both windows have the thread open (subscribed)
    winA.subscribe('cn:u1', 'dev-1::s1', () => undefined);
    winB.subscribe('cn:u1', 'dev-1::s1', () => undefined);

    const submitted = winA.updateDraft('cn:u1', 'dev-1::s1', { text: 'First prompt' });
    // Sibling starts typing a follow-up before Window A's send resolves
    winB.updateDraft('cn:u1', 'dev-1::s1', { text: 'Follow-up prompt' });

    const cleared = winA.updateDraftIfRevisionMatches(
      'cn:u1',
      'dev-1::s1',
      submitted.rev,
      { text: '', attachments: [] },
      { immediatePersist: true },
    );
    expect(cleared.applied).toBe(false);
    expect(winA.getDraft('cn:u1', 'dev-1::s1').text).toBe('Follow-up prompt');
    expect(winB.getDraft('cn:u1', 'dev-1::s1').text).toBe('Follow-up prompt');

    winA.dispose();
    winB.dispose();
  });

  // Basis: Cross-window in-flight attachment guard — while Window A is submitting an attachment,
  // Window B sees it as in-flight and will not discard the remote object until Window A releases it.
  // Coverage gap: Pass-2 review fix protecting shared uploaded attachments across tabs during send.
  // Minimal failing input: Window A retains `att.path`, Window B checks `isAttachmentInFlight`.
  // Tier: unit
  it('tracks in-flight submitted attachment paths across windows until released', () => {
    const winA = new ThreadDraftSyncStore({ tabId: 'win-a', channelName: 'draft_test_4' });
    const winB = new ThreadDraftSyncStore({ tabId: 'win-b', channelName: 'draft_test_4' });

    winA.retainInFlightAttachments([sampleAttachment.path]);
    winB.getDraft('cn:u1', 'dev-1::s1'); // triggers ensureStarted() + query
    expect(winB.isAttachmentInFlight(sampleAttachment.path)).toBe(true);

    winA.releaseInFlightAttachments([sampleAttachment.path]);
    expect(winB.isAttachmentInFlight(sampleAttachment.path)).toBe(false);

    winA.dispose();
    winB.dispose();
  });

  // Basis: Per-field LWW merge — typing text in Window A concurrently with an attachment finishing
  // upload in Window B from the same starting revision must keep BOTH the new text and attachment.
  // Coverage gap: Pass-3 review P1 caught whole-draft overwrite on concurrent field updates.
  // Minimal failing input: Window A updates `text` and Window B updates `attachments` before exchanging.
  // Tier: unit
  it('merges concurrent edits to different draft fields without erasing either window', () => {
    let now = 20_000;
    // Use isolated channel names during the concurrent writes, then deliver each other's messages
    const winA = new ThreadDraftSyncStore({ tabId: 'win-a', channelName: 'draft_merge_a', now: () => now });
    const winB = new ThreadDraftSyncStore({ tabId: 'win-b', channelName: 'draft_merge_b', now: () => now });

    const draftFromA = winA.updateDraft('cn:u1', 'dev-1::s1', { text: 'Typed in A' });
    const draftFromB = winB.updateDraft('cn:u1', 'dev-1::s1', { attachments: [sampleAttachment] });

    // Deliver B's message to A and A's message to B
    (winA as unknown as { handleMessage: (m: unknown) => void }).handleMessage({
      type: 'draft-update',
      senderTabId: 'win-b',
      scope: 'cn:u1',
      threadId: 'dev-1::s1',
      draft: draftFromB,
    });
    (winB as unknown as { handleMessage: (m: unknown) => void }).handleMessage({
      type: 'draft-update',
      senderTabId: 'win-a',
      scope: 'cn:u1',
      threadId: 'dev-1::s1',
      draft: draftFromA,
    });

    expect(winA.getDraft('cn:u1', 'dev-1::s1').text).toBe('Typed in A');
    expect(winA.getDraft('cn:u1', 'dev-1::s1').attachments[0]?.path).toBe(sampleAttachment.path);
    expect(winB.getDraft('cn:u1', 'dev-1::s1').text).toBe('Typed in A');
    expect(winB.getDraft('cn:u1', 'dev-1::s1').attachments[0]?.path).toBe(sampleAttachment.path);

    // Closing both windows within the debounce window must flush and persist the merged draft
    winA.dispose();
    winB.dispose();
    const winC = new ThreadDraftSyncStore({ tabId: 'win-c', channelName: 'draft_merge_c', now: () => now });
    const reopened = winC.getDraft('cn:u1', 'dev-1::s1');
    expect(reopened.text).toBe('Typed in A');
    expect(reopened.attachments[0]?.path).toBe(sampleAttachment.path);
    winC.dispose();
  });

  // Basis: Revision monotonicity after LRU storage eviction — when quota evicts a thread from
  // localStorage, a newly opened window must still advance past the scope revision floor so
  // existing windows accept its edits.
  // Coverage gap: Pass-3 review P2 caught revision reset to 1 after LRU eviction.
  // Minimal failing input: `maxStoredPerScope: 1`, evict thread s1 by writing s2, then edit s1 in Window B.
  // Tier: unit
  it('keeps draft revisions valid after localStorage LRU eviction', () => {
    let now = 30_000;
    const winA = new ThreadDraftSyncStore({
      tabId: 'win-a',
      channelName: 'draft_evict',
      maxStoredPerScope: 1,
      now: () => now,
    });
    winA.updateDraft('cn:u1', 'dev-1::s1', { text: 'v1' }, { immediatePersist: true });
    now = 30_100;
    winA.updateDraft('cn:u1', 'dev-1::s1', { text: 'v2' }, { immediatePersist: true });
    now = 30_200;
    // Writing s2 evicts s1 from localStorage (maxStoredPerScope = 1)
    winA.updateDraft('cn:u1', 'dev-1::s2', { text: 'other' }, { immediatePersist: true });

    const winB = new ThreadDraftSyncStore({
      tabId: 'win-b',
      channelName: 'draft_evict',
      maxStoredPerScope: 1,
      now: () => now,
    });
    now = 30_300;
    winB.updateDraft('cn:u1', 'dev-1::s1', { text: 'v3 from fresh window' }, { immediatePersist: true });
    expect(winA.getDraft('cn:u1', 'dev-1::s1').text).toBe('v3 from fresh window');

    winA.dispose();
    winB.dispose();
  });
});
