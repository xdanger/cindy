import { describe, expect, it } from 'vitest';
import { ThreadLiveStateStore } from './threadLiveState';

function pushText(store: ThreadLiveStateStore, data: Record<string, unknown>, persistId = 'reply-1') {
  return store.applyRemotePush('device-1', 'maker:event', {
    sessionId: 'session-1',
    persistId,
    event: { type: 'text', data },
  });
}

describe('ThreadLiveStateStore text events', () => {
  it('treats a final event without isFullText as confirming the streamed text', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Hello ', isFinal: false });
    pushText(store, { text: 'world', isFinal: false });
    const snap = pushText(store, { text: 'Hello world', isFinal: true });

    expect(snap?.streaming.text).toBe('Hello world');
    expect(snap?.streaming.timeline?.map((e) => (e.kind === 'text' ? e.text : e.kind))).toEqual([
      'Hello world',
    ]);
  });

  it('keeps the streamed text when a final event repeats only its tail block', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'First block. ', isFinal: false });
    pushText(store, { text: 'Second block.', isFinal: false });
    const snap = pushText(store, { text: 'Second block.', isFinal: true });

    expect(snap?.streaming.text).toBe('First block. Second block.');
  });

  it('keeps the streamed text when each of several blocks is confirmed separately', () => {
    const store = new ThreadLiveStateStore();
    for (const chunk of ['First. ', 'Middle. ', 'Last.']) pushText(store, { text: chunk, isFinal: false });
    let snap = null;
    for (const chunk of ['First. ', 'Middle. ', 'Last.']) snap = pushText(store, { text: chunk, isFinal: true });

    expect(snap?.streaming.text).toBe('First. Middle. Last.');
  });

  it('lets a final event fill in a tail whose deltas were lost', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Hello', isFinal: false });
    const snap = pushText(store, { text: 'Hello world', isFinal: true });

    expect(snap?.streaming.text).toBe('Hello world');
  });

  it('shows a final event that arrives without prior deltas', () => {
    const store = new ThreadLiveStateStore();
    const snap = pushText(store, { text: 'Done.', isFinal: true });

    expect(snap?.streaming.text).toBe('Done.');
  });

  it('still lets a full-text final replace the streamed prefix', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Draft', isFinal: false });
    const snap = pushText(store, { text: 'Final answer', isFinal: true, isFullText: true });

    expect(snap?.streaming.text).toBe('Final answer');
  });
});

describe('ThreadLiveStateStore input projection', () => {
  it('carries queue interaction locks from a projection push', () => {
    const store = new ThreadLiveStateStore();
    const snap = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [{ clientId: 'q-1', text: 'Held follow-up' }],
      queuePaused: false,
      queueInteractionLocks: [' execution-pause ', '', 7],
      error: null,
      errorRetryText: null,
    });

    expect(snap?.inputProjection).toMatchObject({
      queuePaused: false,
      queueInteractionLocks: ['execution-pause'],
    });
  });
});
