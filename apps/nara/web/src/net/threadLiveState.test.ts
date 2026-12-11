import { describe, expect, it } from 'vitest';
import { SESSION_SYNC_CHANNEL } from '@cindy/device-link';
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

function pushEvent(store: ThreadLiveStateStore, event: Record<string, unknown>) {
  return store.applyRemotePush('device-1', 'maker:event', { sessionId: 'session-1', event });
}

const retryError = {
  type: 'error',
  data: { message: 'Upstream 503', isTerminal: false, willRetry: true, retryAttempt: 2, maxRetries: 5 },
};

describe('ThreadLiveStateStore model retry errors', () => {
  it('keeps the turn and its streamed text running while the host retries', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    const snap = pushEvent(store, retryError);

    expect(snap?.inTurn).toBe(true);
    expect(snap?.streaming.text).toBe('Partial');
    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('treats a legacy willRetry error without isTerminal as non-terminal', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    const snap = pushEvent(store, { type: 'error', data: { message: 'busy', willRetry: true } });

    expect(snap?.inTurn).toBe(true);
    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry' });
  });

  it('ends the turn on a terminal error and drops the retry state', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, { type: 'error', data: { message: 'Gave up', isTerminal: true } });

    expect(snap?.inTurn).toBe(false);
    expect(snap?.streaming.text).toBe('');
    expect(snap?.modelRetry).toBeNull();
  });

  it('ends the turn on an error without retry hints', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    const snap = pushEvent(store, { type: 'error', data: { message: 'boom' } });

    expect(snap?.inTurn).toBe(false);
  });

  it('clears the retry state once the next model output arrives', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushText(store, { text: ' recovered', isFinal: false });

    expect(snap?.inTurn).toBe(true);
    expect(snap?.modelRetry).toBeNull();
  });

  it('clears the retry state on a compact boundary', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, { type: 'compact_boundary', data: {} });

    expect(snap?.modelRetry).toBeNull();
  });

  it('keeps the retry state across background output', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, { type: 'text', turnScope: 'background', data: { text: 'aside' } });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('does not reopen a settled turn for a late retry notice', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Done', isFinal: false });
    pushEvent(store, { type: 'done', data: {} });

    expect(pushEvent(store, retryError)).toBeNull();
    expect(store.getSnapshot('device-1::session-1')?.inTurn).toBe(false);
  });

  it('ignores a background retry notice', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });

    expect(pushEvent(store, { ...retryError, turnScope: 'background' })).toBeNull();
  });

  it('drops retry progress for an account error the host keeps retrying', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, {
      type: 'error',
      data: { message: 'invalid api key', errorStatus: 401, isTerminal: false, willRetry: true },
    });

    expect(snap?.inTurn).toBe(true);
    expect(snap?.modelRetry).toBeNull();
  });

  it('reads a route recovery from the host input projection', () => {
    const store = new ThreadLiveStateStore();
    const snap = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      autoResumePending: { recoveryAction: 'switch-source', attempt: 1, maxAttempts: 3, sessionTotal: 1 },
    });

    expect(snap?.inputProjection?.autoResumeRecovery).toEqual({ recoveryAction: 'switch-source' });
  });

  it('accepts a retry notice when only the projection has reported the running turn', () => {
    const store = new ThreadLiveStateStore();
    store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      turnInProgress: true,
    });
    const snap = pushEvent(store, retryError);

    expect(snap?.inTurn).toBe(true);
    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('keeps the foreground retry when background work reports idle', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, { type: 'status', turnScope: 'background', data: { isRunning: false } });

    expect(snap).toBeNull();
    const kept = store.getSnapshot('device-1::session-1');
    expect(kept?.inTurn).toBe(true);
    expect(kept?.streaming.text).toBe('Partial');
    expect(kept?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('clears the retry state when a session sync snapshot carries new output', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      persistId: 'reply-1',
      event: { type: 'text', data: { text: 'Partial and more', isFinal: false } },
    });

    expect(snap?.modelRetry).toBeNull();
  });

  it('keeps the retry state when a session sync snapshot replays the same text', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      persistId: 'reply-1',
      event: { type: 'text', data: { text: 'Partial', isFinal: false } },
    });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('reads the attempt counter from a takeover retry message', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    const snap = pushEvent(store, {
      type: 'error',
      data: { message: 'Model overloaded (auto-retry 3/4)', isTerminal: false, willRetry: true },
    });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 3, maxAttempts: 4 });
  });

  it.each([
    [{ groupSwitchPending: { cause: 'overload' }, attempt: 1, maxAttempts: 1 }, { recoveryAction: 'switch-source' }],
    [
      { reason: 'codex_reconnect_stalled', attempt: 2, maxAttempts: 3 },
      { recoveryAction: 'retry', attempt: 2, maxAttempts: 3 },
    ],
  ])('reads a host recovery without an explicit action from %j', (autoResumePending, expected) => {
    const store = new ThreadLiveStateStore();
    const snap = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      autoResumePending,
    });

    expect(snap?.inputProjection?.autoResumeRecovery).toEqual(expected);
  });

  it('ignores an unrelated pending auto resume', () => {
    const store = new ThreadLiveStateStore();
    const snap = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      autoResumePending: { reason: 'usage-limit-reset', attempt: 1, maxAttempts: 1 },
    });

    expect(snap?.inputProjection?.autoResumeRecovery).toBeUndefined();
  });

  it('keeps a retry notice that arrives before the thread is hydrated', () => {
    const store = new ThreadLiveStateStore();
    const snap = pushEvent(store, retryError);

    expect(snap?.inTurn).toBe(true);
    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('keeps the turn and retry across a continuation boundary', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    pushEvent(store, { type: 'status', turnContinuationId: 1, data: { isRunning: false } });
    pushEvent(store, { type: 'done', turnContinuationId: 1, data: {} });

    const kept = store.getSnapshot('device-1::session-1');
    expect(kept?.inTurn).toBe(true);
    expect(kept?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('keeps the retry state when a final event only confirms the streamed text', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushText(store, { text: 'Partial', isFinal: true });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('clears the retry state when new thinking streams in', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, { type: 'thinking', data: { text: 'Reconsidering' } });

    expect(snap?.modelRetry).toBeNull();
  });

  it('ignores a non-retry diagnostic notice', () => {
    const store = new ThreadLiveStateStore();
    expect(pushEvent(store, { type: 'error', data: { message: 'note', isTerminal: false } })).toBeNull();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    expect(pushEvent(store, { type: 'error', data: { message: 'note', isTerminal: false } })).toBeNull();
    expect(store.getSnapshot('device-1::session-1')?.modelRetry).toEqual({
      recoveryAction: 'retry',
      attempt: 2,
      maxAttempts: 5,
    });
  });

  it('does not start a foreground turn from background output', () => {
    const store = new ThreadLiveStateStore();
    const snap = pushEvent(store, { type: 'text', turnScope: 'background', data: { text: 'aside' } });

    expect(snap?.inTurn).toBe(false);
  });

  it('carries the settled marker to follower tabs', () => {
    const leader = new ThreadLiveStateStore();
    pushText(leader, { text: 'Done', isFinal: false });
    pushEvent(leader, { type: 'done', data: {} });
    const follower = new ThreadLiveStateStore();
    follower.hydrateAll(leader.exportAll());

    expect(pushEvent(follower, retryError)).toBeNull();
  });

  it('clears the retry state when a new block repeats the same text', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Same', isFinal: false }, 'reply-1');
    pushEvent(store, retryError);
    const snap = pushText(store, { text: 'Same', isFinal: false }, 'reply-2');

    expect(snap?.modelRetry).toBeNull();
  });

  it('clears background output on an idle thread once background work is done', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, { type: 'text', turnScope: 'background', data: { text: 'aside' } });
    const snap = pushEvent(store, { type: 'done', turnScope: 'background', data: {} });

    expect(snap?.inTurn).toBe(false);
    expect(snap?.streaming.text).toBe('');
  });

  it('keeps the retry state when the first session sync snapshot only restores earlier text', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, retryError);
    const snap = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      persistId: 'reply-1',
      event: { type: 'text', data: { text: 'Partial', isFinal: false } },
    });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('keeps the retry state when a session sync snapshot carries child agent text', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      persistId: 'child-reply-1',
      event: {
        type: 'text',
        agentMeta: { parentUuid: 'parent-1' },
        data: { text: 'Child agent output', isFinal: false },
      },
    });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });

  it('keeps the retry state while a child agent keeps working', () => {
    const store = new ThreadLiveStateStore();
    pushText(store, { text: 'Partial', isFinal: false });
    pushEvent(store, retryError);
    const snap = pushEvent(store, {
      type: 'tool_use',
      agentMeta: { parentUuid: 'parent-1' },
      data: { toolName: 'Read', toolUseId: 'child-tool' },
    });

    expect(snap?.modelRetry).toEqual({ recoveryAction: 'retry', attempt: 2, maxAttempts: 5 });
  });
});

describe('ThreadLiveStateStore auto-continue waits', () => {
  it('carries the usage limit and network recovery waits from a projection push', () => {
    const store = new ThreadLiveStateStore();
    const snap = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      error: 'fetch failed',
      usageLimitWait: { resumeAt: 5_000 },
      networkRecoveryWait: { expiresAt: 9_000, reason: 'network' },
    });

    expect(snap?.inputProjection?.usageLimitWait).toEqual({ resumeAt: 5_000 });
    expect(snap?.inputProjection?.networkRecoveryWait).toEqual({ expiresAt: 9_000, reason: 'network' });
  });

  it('drops a cleared wait on the next push', () => {
    const store = new ThreadLiveStateStore();
    store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      error: 'fetch failed',
      networkRecoveryWait: { expiresAt: 9_000 },
    });
    const snap = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      error: 'fetch failed',
      networkRecoveryWait: null,
    });

    expect(snap?.inputProjection).not.toHaveProperty('networkRecoveryWait');
  });
});

describe('ThreadLiveStateStore live generation', () => {
  const usage = (data: Record<string, unknown>) => ({ type: 'status', data: { status: 'Generating...', isRunning: true, ...data } });

  it('tracks token usage reported while the turn runs', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 0 }));
    const snap = pushEvent(store, usage({ tokenUsage: 1_500, outputTokens: 400, generationDurationMs: 8_000 }));
    expect(snap?.generation).toMatchObject({ tokenUsage: 1_500, outputTokens: 400, generationDurationMs: 8_000 });
  });

  it('keeps one turn start across status updates of the same turn', () => {
    const store = new ThreadLiveStateStore();
    const first = pushEvent(store, usage({ tokenUsage: 10 }));
    const later = pushEvent(store, usage({ tokenUsage: 20 }));
    expect(later?.generation?.startedAt).toBe(first?.generation?.startedAt);
  });

  it('clears the reading when the turn settles and starts over for the next turn', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 900 }));
    const settled = pushEvent(store, { type: 'status', data: { status: 'Done', isRunning: false, tokenUsage: 900 } });
    expect(settled?.generation).toBeUndefined();
    const next = pushEvent(store, usage({ tokenUsage: 0 }));
    expect(next?.generation?.tokenUsage).toBe(0);
  });

  it('ignores background status updates', () => {
    const store = new ThreadLiveStateStore();
    expect(pushEvent(store, { ...usage({ tokenUsage: 50 }), turnScope: 'background' })).toBeNull();
    expect(store.getSnapshot('device-1::session-1')?.generation).toBeUndefined();
  });

  it('clears the reading when a reload, projection or running flag says the turn is over', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 10 }));
    expect(store.applyMessagesResponse('device-1::session-1', { messages: [], inTurn: false } as never).generation).toBeUndefined();

    pushEvent(store, usage({ tokenUsage: 10 }));
    const projected = store.applyRemotePush('device-1', 'maker:input:projection', {
      sessionId: 'session-1',
      pendingQueue: [],
      turnInProgress: false,
    });
    expect(projected?.generation).toBeUndefined();

    pushEvent(store, usage({ tokenUsage: 10 }));
    const stopped = store.applyRemotePush('device-1', 'maker:running-status-changed', {
      sessionId: 'session-1',
      isRunning: false,
    });
    expect(stopped?.generation).toBeUndefined();
  });

  it('keeps the reading through a reload that still reports the turn running', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 10 }));
    const reloaded = store.applyMessagesResponse('device-1::session-1', { messages: [], inTurn: true } as never);
    expect(reloaded.generation?.tokenUsage).toBe(10);
  });

  it('carries the reading to another tab through a snapshot', () => {
    const leader = new ThreadLiveStateStore();
    const snap = pushEvent(leader, usage({ tokenUsage: 77 }))!;
    const follower = new ThreadLiveStateStore();
    follower.applySnapshot(snap);
    expect(follower.getSnapshot('device-1::session-1')?.generation?.tokenUsage).toBe(77);
  });

  it('keeps the same reading object through unrelated streaming updates', () => {
    const store = new ThreadLiveStateStore();
    const before = pushEvent(store, usage({ tokenUsage: 10 }))?.generation;
    const after = pushText(store, { text: 'more', isFinal: false })?.generation;
    expect(after).toBe(before);
  });

  it('drops readings for a computer that disconnects and keeps the others', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 10 }));
    store.applyRemotePush('device-2', 'maker:event', { sessionId: 'session-2', event: usage({ tokenUsage: 20 }) });
    const dropped = store.dropGenerations('device-1');
    expect(dropped).toEqual(['device-1::session-1']);
    expect(store.getSnapshot('device-1::session-1')?.generation).toBeUndefined();
    expect(store.getSnapshot('device-1::session-1')?.inTurn).toBe(true);
    expect(store.getSnapshot('device-2::session-2')?.generation?.tokenUsage).toBe(20);
    expect(store.dropGenerations('device-1')).toEqual([]);
  });

  it('starts a fresh reading after the computer comes back mid-turn', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 900, outputTokens: 300 }));
    store.dropGenerations();
    const resumed = pushEvent(store, usage({ status: 'Thinking' }));
    expect(resumed?.generation).toMatchObject({ tokenUsage: 0, outputTokens: 0 });
    expect(store.dropGenerations().length).toBe(1);
  });

  it('drops readings without making an in-flight reload look superseded', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 10 }));
    const startedAtSeq = store.getEventSeq('device-1::session-1');
    store.dropGenerations('device-1');
    expect(store.dropGeneration('device-1::session-1')).toBe(false);
    const reloaded = store.applyMessagesResponse(
      'device-1::session-1',
      { messages: [], inTurn: false, pendingInteractions: [] } as never,
      { startedAtSeq },
    );
    expect(reloaded.inTurn).toBe(false);
  });

  it('drops the reading when session sync reports a gap', () => {
    const store = new ThreadLiveStateStore();
    pushEvent(store, usage({ tokenUsage: 10 }));
    const repaired = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      resyncRequired: true,
      event: { type: 'text', data: { text: 'snapshot', isFinal: false } },
    });
    expect(repaired?.generation).toBeUndefined();
    expect(repaired?.inTurn).toBe(true);
  });

  it('only advances turnVersion from applyMessagesResponse when the host reports an active turn', () => {
    const threadId = 'device-1::session-1';
    const busyProjection = {
      pendingQueue: [{ clientId: 'b', text: 'b' }],
      queuePaused: false,
      turnInProgress: true,
      error: null,
      errorRetryText: null,
    };

    const idleRead = new ThreadLiveStateStore();
    idleRead.applyRemotePush({ kind: 'running-status-changed', threadId, running: true });
    const baseIdle = idleRead.getTurnVersion(threadId);
    idleRead.applyMessagesResponse(threadId, { messages: [], inTurn: false, pendingInteractions: [] } as never);
    expect(idleRead.getTurnVersion(threadId)).toBe(baseIdle);
    const preservedBusy = idleRead.applyInputProjection(threadId, busyProjection, { preserveTurnState: false });
    expect(preservedBusy?.inputProjection?.turnInProgress).toBe(true);

    const explicitlySettled = new ThreadLiveStateStore();
    explicitlySettled.applyRemotePush({ kind: 'running-status-changed', threadId, running: true });
    explicitlySettled.applyRemotePush({ kind: 'running-status-changed', threadId, running: false });
    const clearedWithStaleSteer = explicitlySettled.applyInputProjection(
      threadId,
      { ...busyProjection, steeringQueueClientIds: ['s-1'] },
      { preserveTurnState: true },
    );
    expect(clearedWithStaleSteer?.inputProjection?.turnInProgress).toBe(false);

    const restarted = new ThreadLiveStateStore();
    restarted.applyRemotePush({ kind: 'running-status-changed', threadId, running: false });
    const baseRestarted = restarted.getTurnVersion(threadId);
    restarted.applyMessagesResponse(threadId, { messages: [], inTurn: true, pendingInteractions: [] } as never);
    expect(restarted.getTurnVersion(threadId)).toBeGreaterThan(baseRestarted);
    const keptActive = restarted.applyInputProjection(
      threadId,
      { ...busyProjection, turnInProgress: false },
      { preserveTurnState: true },
    );
    expect(keptActive?.inputProjection?.turnInProgress).toBe(true);
    expect(keptActive?.inTurn).toBe(true);
  });
});
