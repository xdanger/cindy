import { OPEN_CODE_GO_REGION_GUIDANCE } from '@cindy/maker-shared/agent-input-projection';
import { describe, expect, it, vi } from 'vitest';
import { SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import { unwrapInteractionRequest } from '../interactionQuestionModel';
import { decodeRemotePush } from './remoteEvents';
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

  it('carries the provider guidance of a Pi retry until output comes back', () => {
    const store = new ThreadLiveStateStore();
    const event = {
      type: 'error',
      source: 'pi',
      data: {
        message: JSON.stringify({ message: OPEN_CODE_GO_REGION_GUIDANCE }),
        errorStatus: 400,
        isTerminal: false,
        willRetry: true,
      },
    };
    expect(pushEvent(store, event)?.modelRetry).toEqual({
      recoveryAction: 'retry',
      providerGuidance: OPEN_CODE_GO_REGION_GUIDANCE,
    });
    expect(pushEvent(store, { ...event, source: 'codex' })?.modelRetry).toEqual({ recoveryAction: 'retry' });
    pushEvent(store, { ...event, data: { ...event.data, retryAttempt: 1, maxRetries: 3 } });
    expect(store.getSnapshot('device-1::session-1')?.modelRetry).toEqual({
      recoveryAction: 'retry',
      attempt: 1,
      maxAttempts: 3,
      providerGuidance: OPEN_CODE_GO_REGION_GUIDANCE,
    });
    expect(pushText(store, { text: 'Back', isFinal: false })?.modelRetry).toBeNull();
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

describe('ThreadLiveStateStore host turn identity', () => {
  function pushTurnResult(
    store: ThreadLiveStateStore,
    event: Record<string, unknown>,
    sessionId = 'session-1',
  ) {
    return store.applyRemotePushResult(
      decodeRemotePush('device-1', 'maker:event', { sessionId, event }),
    );
  }

  it('ignores stale status, done, and error events from an earlier host turn', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, outputTokens: 7, generationDurationMs: 300 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    pushText(store, { text: 'Current reply', isFinal: false });
    const seqBefore = store.getEventSeq('device-1::session-1');

    expect(
      pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, outputTokens: 120, generationDurationMs: 6_000 },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      }),
    ).toEqual({ snapshot: null, stale: true });
    expect(
      pushTurnResult(store, {
        type: 'status',
        data: { isRunning: false },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      }),
    ).toEqual({ snapshot: null, stale: true });
    expect(
      pushTurnResult(store, {
        type: 'done',
        data: {},
        hostTurn: { runtime: 'rt-1', seq: 1 },
      }),
    ).toEqual({ snapshot: null, stale: true });
    expect(
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'old failure', isTerminal: true },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      }),
    ).toEqual({ snapshot: null, stale: true });
    expect(
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'old retry', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      }),
    ).toEqual({ snapshot: null, stale: true });

    expect(store.getEventSeq('device-1::session-1')).toBe(seqBefore);
    expect(store.getSnapshot('device-1::session-1')).toMatchObject({
      inTurn: true,
      modelRetry: null,
      streaming: { text: 'Current reply' },
      generation: { outputTokens: 7, generationDurationMs: 300 },
    });

    const updated = pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, outputTokens: 30, generationDurationMs: 900 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(updated.stale).toBe(false);
    expect(updated.snapshot?.generation).toMatchObject({ outputTokens: 30, generationDurationMs: 900 });

    const done = pushTurnResult(store, {
      type: 'done',
      data: {},
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(done.stale).toBe(false);
    expect(done.snapshot?.inTurn).toBe(false);
  });

  it('switches runtime on a running status and discards events from the retired runtime', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, outputTokens: 50 },
      hostTurn: { runtime: 'rt-old', seq: 5 },
    });

    const unordered = pushTurnResult(store, {
      type: 'status',
      data: { isRunning: false },
      turnContinuationId: 1,
      hostTurn: { runtime: 'rt-new', seq: 1 },
    });
    expect(unordered.stale).toBe(false);

    const switched = pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, outputTokens: 2 },
      hostTurn: { runtime: 'rt-new', seq: 1 },
    });
    expect(switched.stale).toBe(false);
    expect(switched.snapshot).toMatchObject({ inTurn: true, generation: { outputTokens: 2 } });

    expect(
      pushTurnResult(store, {
        type: 'done',
        data: {},
        hostTurn: { runtime: 'rt-old', seq: 5 },
      }),
    ).toEqual({ snapshot: null, stale: true });
    expect(
      pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, outputTokens: 99 },
        hostTurn: { runtime: 'rt-old', seq: 9 },
      }),
    ).toEqual({ snapshot: null, stale: true });
    expect(store.getSnapshot('device-1::session-1')).toMatchObject({
      inTurn: true,
      generation: { outputTokens: 2 },
    });
  });

  it('resets generation and prior retry when a newer turn replaces one whose end was missed', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = new ThreadLiveStateStore();
      pushTurnResult(store, {
        type: 'status',
        data: {
          isRunning: true,
          tokenUsage: 900,
          outputTokens: 99,
          generationDurationMs: 5_000,
          generationActive: true,
          generationReliable: false,
          tokenSpeed: { rate: 42, tokens: 99, elapsedMs: 5_000, streaming: true },
        },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      });
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      });
      pushText(store, { text: 'New turn text', isFinal: false });
      pushEvent(store, { type: 'tool_use', data: { name: 'Read', toolUseId: 'tool-new' } });

      vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));
      const replaced = pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, status: 'Thinking' },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      });
      expect(replaced.stale).toBe(false);
      expect(replaced.snapshot?.inTurn).toBe(true);
      expect(replaced.snapshot?.modelRetry).toBeNull();
      expect(replaced.snapshot?.streaming.text).toBe('New turn text');
      expect(replaced.snapshot?.streaming.tools.map((tool) => tool.toolUseId)).toEqual(['tool-new']);
      expect(replaced.snapshot?.generation).toEqual({
        startedAt: Date.parse('2026-01-01T00:05:00.000Z'),
        receivedAt: Date.parse('2026-01-01T00:05:00.000Z'),
        tokenUsage: 0,
        outputTokens: 0,
        generationDurationMs: 0,
        generationReliable: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['status', { isRunning: false }],
    ['done', {}],
  ] as const)('clears prior generation and keeps the turn open when a continuation %s replaces it', (type, data) => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 800, outputTokens: 80 },
      hostTurn: { runtime: 'rt-1', seq: 1 },
    });
    const replaced = pushTurnResult(store, {
      type,
      data,
      turnContinuationId: 1,
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(replaced.stale).toBe(false);
    expect(replaced.snapshot?.inTurn).toBe(true);
    expect(replaced.snapshot?.generation).toBeUndefined();
  });

  it('handles retryable and non-retryable errors carrying a newer hostTurn', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = new ThreadLiveStateStore();
      pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, tokenUsage: 900, outputTokens: 99 },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      });
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });

      expect(
        pushTurnResult(store, {
          type: 'error',
          data: { message: 'late retry', isTerminal: false, willRetry: true },
          hostTurn: { runtime: 'rt-1', seq: 1 },
        }),
      ).toEqual({ snapshot: null, stale: false });

      const reopened = pushTurnResult(store, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 4 },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      });
      expect(reopened.snapshot).toMatchObject({
        inTurn: true,
        modelRetry: { recoveryAction: 'retry', attempt: 1, maxAttempts: 4 },
      });

      pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, tokenUsage: 500, outputTokens: 50 },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      });
      vi.setSystemTime(new Date('2026-01-01T00:03:00.000Z'));
      const replacedByRetry = pushTurnResult(store, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 2 },
        hostTurn: { runtime: 'rt-1', seq: 3 },
      });
      expect(replacedByRetry.snapshot?.inTurn).toBe(true);
      expect(replacedByRetry.snapshot?.generation).toBeUndefined();
      const nextStatus = pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true },
        hostTurn: { runtime: 'rt-1', seq: 3 },
      });
      expect(nextStatus.snapshot?.generation).toMatchObject({
        tokenUsage: 0,
        outputTokens: 0,
        startedAt: Date.parse('2026-01-01T00:03:00.000Z'),
      });

      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 3 } });
      expect(
        pushTurnResult(store, {
          type: 'error',
          data: { message: 'note', isTerminal: false },
          hostTurn: { runtime: 'rt-1', seq: 4 },
        }),
      ).toEqual({ snapshot: null, stale: false });
      expect(store.getSnapshot('device-1::session-1')?.inTurn).toBe(false);

      const retryAfterNote = pushTurnResult(store, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true },
        hostTurn: { runtime: 'rt-1', seq: 4 },
      });
      expect(retryAfterNote.snapshot?.inTurn).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps unstamped legacy events unchanged and ignores hostTurn on background events', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 900, outputTokens: 99 },
    });
    const next = pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, status: 'Thinking' },
    });
    expect(next.snapshot?.generation).toMatchObject({ tokenUsage: 900, outputTokens: 99 });

    pushTurnResult(store, {
      type: 'status',
      turnScope: 'background',
      data: { isRunning: true, tokenUsage: 10 },
      hostTurn: { runtime: 'rt-1', seq: 9 },
    });
    const stamped = pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 1200 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(stamped.stale).toBe(false);
    expect(stamped.snapshot?.generation?.tokenUsage).toBe(1200);
    expect(pushTurnResult(store, { type: 'done', data: {} }).snapshot?.inTurn).toBe(false);
  });

  it('forgets host turn state in clearThread and clear', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 3 } }, 'session-1');
    pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 3 } }, 'session-2');

    store.clearThread('device-1::session-1');
    expect(
      pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } }, 'session-1').stale,
    ).toBe(false);
    expect(
      pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } }, 'session-2').stale,
    ).toBe(true);

    store.clear();
    expect(
      pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } }, 'session-2').stale,
    ).toBe(false);
  });

  it('synchronizes active host turn and retired runtimes across hydrateAll and applySnapshot', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const leader = new ThreadLiveStateStore();
      pushTurnResult(leader, {
        type: 'status',
        data: { isRunning: true, tokenUsage: 100 },
        hostTurn: { runtime: 'rt-old', seq: 4 },
      });
      pushTurnResult(leader, {
        type: 'status',
        data: { isRunning: true, tokenUsage: 900, outputTokens: 99, generationDurationMs: 4_000 },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      });
      pushText(leader, { text: 'In flight', isFinal: false });

      const hydratedFollower = new ThreadLiveStateStore();
      hydratedFollower.hydrateAll(leader.exportAll());
      expect(
        pushTurnResult(hydratedFollower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
      ).toEqual({ snapshot: null, stale: true });
      expect(
        pushTurnResult(hydratedFollower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-old', seq: 4 } }),
      ).toEqual({ snapshot: null, stale: true });
      expect(hydratedFollower.getSnapshot('device-1::session-1')).toMatchObject({
        inTurn: true,
        streaming: { text: 'In flight' },
      });

      const snapshotFollower = new ThreadLiveStateStore();
      snapshotFollower.applySnapshot(leader.getSnapshot('device-1::session-1')!);

      vi.setSystemTime(new Date('2026-01-01T00:04:00.000Z'));
      const nextTurnEvent = {
        type: 'status',
        data: { isRunning: true, status: 'Thinking' },
        hostTurn: { runtime: 'rt-1', seq: 3 },
      };
      const leaderNext = pushTurnResult(leader, nextTurnEvent).snapshot;
      const hydratedNext = pushTurnResult(hydratedFollower, nextTurnEvent).snapshot;
      const snapshotNext = pushTurnResult(snapshotFollower, nextTurnEvent).snapshot;
      expect(hydratedNext?.generation).toEqual(leaderNext?.generation);
      expect(snapshotNext?.generation).toEqual(leaderNext?.generation);
      expect(hydratedNext?.generation).toMatchObject({
        tokenUsage: 0,
        outputTokens: 0,
        startedAt: Date.parse('2026-01-01T00:04:00.000Z'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('bumps eventSeq when a newer non-retry diagnostic clears turnSettled during an overlapping hydrateAll', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } });
    pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });
    const staleFullSync = store.exportAll();
    const baselineSeqs = store.snapshotEventSeqs();

    expect(
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'note', isTerminal: false },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }),
    ).toEqual({ snapshot: null, stale: false });

    store.hydrateAll(staleFullSync, { baselineSeqs });
    const retry = pushTurnResult(store, {
      type: 'error',
      data: { message: 'overloaded', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(retry.snapshot).toMatchObject({
      inTurn: true,
      modelRetry: { recoveryAction: 'retry', attempt: 1, maxAttempts: 3 },
    });
  });

  it('evicts host turn state created by stamped non-retry diagnostics past the tracked thread limit', () => {
    const store = new ThreadLiveStateStore();
    for (let i = 0; i <= 80; i += 1) {
      pushTurnResult(
        store,
        { type: 'error', data: { message: 'note', isTerminal: false }, hostTurn: { runtime: 'rt-1', seq: 5 } },
        `session-${i}`,
      );
    }
    expect(
      pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } }, 'session-0').stale,
    ).toBe(false);
    expect(
      pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } }, 'session-80').stale,
    ).toBe(true);
  });

  it('does not block an in-flight messages response after an identity-only non-retry diagnostic', () => {
    const store = new ThreadLiveStateStore();
    const startedAtSeq = store.getEventSeq('device-1::session-1');
    expect(
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'note', isTerminal: false },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }),
    ).toEqual({ snapshot: null, stale: false });

    const hydrated = store.applyMessagesResponse(
      'device-1::session-1',
      {
        messages: [],
        inTurn: true,
        pendingInteractions: [{ requestId: 'req-1' }],
      } as never,
      { startedAtSeq },
    );
    expect(hydrated.inTurn).toBe(true);
    expect(hydrated.pendingInteractions).toEqual([{ requestId: 'req-1' }]);
    expect(
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('preserves observed host turn state across legacy snapshots without hostTurn', () => {
    const store = new ThreadLiveStateStore();
    const current = pushTurnResult(store, {
      type: 'status',
      data: { isRunning: true, outputTokens: 12 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    }).snapshot!;
    const { hostTurn: _omitted, ...legacySnapshot } = current;

    store.applySnapshot(legacySnapshot);
    expect(
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
    ).toEqual({ snapshot: null, stale: true });

    store.hydrateAll([legacySnapshot]);
    expect(
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('protects a host turn installed via applySnapshot from an overlapping hydrateAll', () => {
    const leader = new ThreadLiveStateStore();
    const snap = pushTurnResult(leader, {
      type: 'status',
      data: { isRunning: true, outputTokens: 20 },
      hostTurn: { runtime: 'rt-1', seq: 3 },
    }).snapshot!;

    const follower = new ThreadLiveStateStore();
    const baselineSeqs = follower.snapshotEventSeqs();
    follower.applySnapshot(snap);
    follower.hydrateAll([], { baselineSeqs });

    expect(
      pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } }),
    ).toEqual({ snapshot: null, stale: true });
    expect(follower.getSnapshot('device-1::session-1')?.inTurn).toBe(true);
  });

  it('retains the host turn mark when the 81st thread starts running while 80 active threads exist', () => {
    const store = new ThreadLiveStateStore();
    for (let i = 0; i < 80; i += 1) {
      pushTurnResult(
        store,
        { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } },
        `active-${i}`,
      );
    }
    const overflow = pushTurnResult(
      store,
      { type: 'status', data: { isRunning: true, outputTokens: 9 }, hostTurn: { runtime: 'rt-1', seq: 3 } },
      'active-80',
    );
    expect(overflow.snapshot?.inTurn).toBe(true);
    expect(overflow.snapshot?.hostTurn).toEqual({ runtime: 'rt-1', seq: 3, ended: false });
    expect(
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } }, 'active-80'),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('rejects snapshots in applySnapshot and hydrateAll that rewind host turn or use a retired runtime', () => {
    const leader = new ThreadLiveStateStore();
    const oldRuntimeSnap = pushTurnResult(leader, {
      type: 'status',
      data: { isRunning: true, outputTokens: 5 },
      hostTurn: { runtime: 'rt-old', seq: 9 },
    }).snapshot!;
    const seq2Snap = pushTurnResult(leader, {
      type: 'status',
      data: { isRunning: true, outputTokens: 10 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    }).snapshot!;
    pushTurnResult(leader, {
      type: 'status',
      data: { isRunning: true, outputTokens: 30 },
      hostTurn: { runtime: 'rt-1', seq: 3 },
    });

    expect(leader.applySnapshot(seq2Snap)).toBe(false);
    expect(leader.applySnapshot(oldRuntimeSnap)).toBe(false);
    leader.hydrateAll([seq2Snap]);
    leader.hydrateAll([oldRuntimeSnap]);
    expect(leader.getSnapshot('device-1::session-1')).toMatchObject({
      inTurn: true,
      generation: { outputTokens: 30 },
      hostTurn: { runtime: 'rt-1', seq: 3, ended: false },
    });
    expect(
      pushTurnResult(leader, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('does not expose an idle snapshot on a first identity-only diagnostic and merges same-turn full sync state', () => {
    const leader = new ThreadLiveStateStore();
    pushTurnResult(leader, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 420, outputTokens: 40 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    pushText(leader, { text: 'Streaming reply', isFinal: false });
    const fullSync = leader.exportAll();

    const follower = new ThreadLiveStateStore();
    const baselineSeqs = follower.snapshotEventSeqs();
    expect(
      pushTurnResult(follower, {
        type: 'error',
        data: { message: 'note', isTerminal: false },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }),
    ).toEqual({ snapshot: null, stale: false });
    expect(follower.getSnapshot('device-1::session-1')).toBeNull();

    follower.hydrateAll(fullSync, { baselineSeqs });
    expect(follower.getSnapshot('device-1::session-1')).toMatchObject({
      inTurn: true,
      streaming: { text: 'Streaming reply' },
      generation: { tokenUsage: 420, outputTokens: 40 },
      hostTurn: { runtime: 'rt-1', seq: 2, ended: false },
    });
    expect(
      pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('preserves cleared turnSettled across an overlapping legacy full sync without hostTurn', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } });
    const settled = pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }).snapshot!;
    const { hostTurn: _omitted, ...legacySettled } = settled;
    const baselineSeqs = store.snapshotEventSeqs();

    expect(
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'note', isTerminal: false },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }),
    ).toEqual({ snapshot: null, stale: false });
    store.hydrateAll([legacySettled], { baselineSeqs });

    const retry = pushTurnResult(store, {
      type: 'error',
      data: { message: 'overloaded', isTerminal: false, willRetry: true },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(retry.snapshot?.inTurn).toBe(true);

    const subStore = new ThreadLiveStateStore();
    pushTurnResult(subStore, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } });
    pushTurnResult(subStore, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });
    pushTurnResult(subStore, {
      type: 'error',
      data: { message: 'note', isTerminal: false },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(subStore.applySnapshot(legacySettled)).toBe(true);
    expect(
      pushTurnResult(subStore, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }).snapshot?.inTurn,
    ).toBe(true);
  });

  it('merges locally known retired runtimes when hydrating a snapshot from a leader with partial history', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-a', seq: 1 } });
    pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-b', seq: 1 } });

    const newLeader = new ThreadLiveStateStore();
    const snap = pushTurnResult(newLeader, {
      type: 'status',
      data: { isRunning: true, outputTokens: 15 },
      hostTurn: { runtime: 'rt-b', seq: 2 },
    }).snapshot!;

    expect(follower.applySnapshot(snap)).toBe(true);
    expect(
      pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-a', seq: 1 } }),
    ).toEqual({ snapshot: null, stale: true });
    expect(follower.getSnapshot('device-1::session-1')?.inTurn).toBe(true);
  });

  it('replicates identity-only watermarks via exportHostTurns without exposing idle snapshots', () => {
    const leader = new ThreadLiveStateStore();
    pushTurnResult(leader, {
      type: 'error',
      data: { message: 'note', isTerminal: false },
      hostTurn: { runtime: 'rt-1', seq: 4 },
    });
    expect(leader.exportAll()).toEqual([]);

    const follower = new ThreadLiveStateStore();
    follower.hydrateAll(leader.exportAll(), { hostTurns: leader.exportHostTurns() });
    expect(follower.getSnapshot('device-1::session-1')).toBeNull();
    expect(
      pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('preserves an established start time while resetting readings on next after a confirmed end', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = new ThreadLiveStateStore();
      pushTurnResult(store, { type: 'status', data: { isRunning: true, outputTokens: 99 }, hostTurn: { runtime: 'rt-1', seq: 1 } });
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });

      vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
      pushTurnResult(store, { type: 'status', data: { isRunning: true, tokenUsage: 77, outputTokens: 12 } });

      vi.setSystemTime(new Date('2026-01-01T00:01:30.000Z'));
      const next = pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, outputTokens: 3 },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }).snapshot;
      expect(next?.generation).toMatchObject({
        tokenUsage: 0,
        outputTokens: 3,
        startedAt: Date.parse('2026-01-01T00:01:00.000Z'),
      });

      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } });
      vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));
      pushTurnResult(store, { type: 'status', data: { isRunning: true, tokenUsage: 88, outputTokens: 20 } });
      vi.setSystemTime(new Date('2026-01-01T00:02:20.000Z'));
      pushTurnResult(store, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true },
        hostTurn: { runtime: 'rt-1', seq: 3 },
      });
      vi.setSystemTime(new Date('2026-01-01T00:02:40.000Z'));
      const afterRetry = pushTurnResult(store, {
        type: 'status',
        data: { isRunning: true, outputTokens: 4 },
        hostTurn: { runtime: 'rt-1', seq: 3 },
      }).snapshot;
      expect(afterRetry?.generation).toMatchObject({
        tokenUsage: 0,
        outputTokens: 4,
        startedAt: Date.parse('2026-01-01T00:02:00.000Z'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retire the active runtime when hydrating an unordered snapshot from another runtime', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, {
      type: 'status',
      data: { isRunning: true, outputTokens: 11 },
      hostTurn: { runtime: 'rt-b', seq: 1 },
    });

    const staleLeader = new ThreadLiveStateStore();
    const unorderedSnap = pushTurnResult(staleLeader, {
      type: 'done',
      data: {},
      hostTurn: { runtime: 'rt-a', seq: 5 },
    }).snapshot!;

    expect(follower.applySnapshot(unorderedSnap)).toBe(false);
    const continued = pushTurnResult(follower, {
      type: 'status',
      data: { isRunning: true, outputTokens: 22 },
      hostTurn: { runtime: 'rt-b', seq: 2 },
    });
    expect(continued.stale).toBe(false);
    expect(continued.snapshot).toMatchObject({
      inTurn: true,
      generation: { outputTokens: 22 },
    });
  });

  it('keeps an open stamped turn when a legacy leader snapshot turns idle after a rejected stale end', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 300, outputTokens: 25 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    pushText(follower, { text: 'Active reply', isFinal: false });
    const overlappingBaseline = follower.snapshotEventSeqs();
    expect(
      pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
    ).toEqual({ snapshot: null, stale: true });

    const legacyLeader = new ThreadLiveStateStore();
    const legacyIdle = pushTurnResult(legacyLeader, { type: 'done', data: {} }).snapshot!;
    expect(follower.applySnapshot(legacyIdle)).toBe(true);
    expect(follower.getSnapshot('device-1::session-1')).toMatchObject({
      inTurn: true,
      streaming: { text: 'Active reply' },
      generation: { tokenUsage: 300, outputTokens: 25 },
      hostTurn: { runtime: 'rt-1', seq: 2, ended: false },
    });

    follower.hydrateAll([legacyIdle], { baselineSeqs: overlappingBaseline });
    expect(follower.getSnapshot('device-1::session-1')?.inTurn).toBe(true);

    const freshBaseline = follower.snapshotEventSeqs();
    follower.hydrateAll([legacyIdle], { baselineSeqs: freshBaseline });
    expect(follower.getSnapshot('device-1::session-1')?.inTurn).toBe(false);
  });

  it('retains a higher local watermark when hydrateAll drops the visible entry alongside a lower hostTurns entry', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, {
      type: 'done',
      data: {},
      hostTurn: { runtime: 'rt-1', seq: 5 },
    });

    follower.hydrateAll([], {
      hostTurns: [['device-1::session-1', { runtime: 'rt-1', seq: 4, ended: false }]],
    });
    expect(follower.getSnapshot('device-1::session-1')).toBeNull();
    expect(
      pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 4 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('adopts the leader hostTurn watermark when an overlapping full sync loses only to an unstamped push', () => {
    const leader = new ThreadLiveStateStore();
    pushTurnResult(leader, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 500, outputTokens: 50 },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    const fullSync = leader.exportAll();

    const follower = new ThreadLiveStateStore();
    const baselineSeqs = follower.snapshotEventSeqs();
    pushTurnResult(follower, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 600, outputTokens: 60 },
    });
    follower.hydrateAll(fullSync, { baselineSeqs, hostTurns: leader.exportHostTurns() });
    expect(follower.getSnapshot('device-1::session-1')?.generation).toMatchObject({
      tokenUsage: 600,
      outputTokens: 60,
    });

    const replaced = pushTurnResult(follower, {
      type: 'status',
      data: { isRunning: true, status: 'Thinking' },
      hostTurn: { runtime: 'rt-1', seq: 3 },
    }).snapshot;
    expect(replaced?.generation).toMatchObject({ tokenUsage: 0, outputTokens: 0 });
  });

  it('adopts an unfamiliar runtime on authoritative hydrateAll without retiring the prior runtime', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-a', seq: 2 } });

    const currentLeader = new ThreadLiveStateStore();
    pushTurnResult(currentLeader, { type: 'done', data: {}, hostTurn: { runtime: 'rt-b', seq: 1 } });

    follower.hydrateAll(currentLeader.exportAll(), { hostTurns: currentLeader.exportHostTurns() });
    expect(follower.getSnapshot('device-1::session-1')).toMatchObject({
      inTurn: false,
      hostTurn: { runtime: 'rt-b', seq: 1, ended: true },
    });
    expect(
      pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-a', seq: 3 } }).stale,
    ).toBe(false);
  });

  it('merges a strictly newer same-runtime watermark when an overlapping full sync loses to an unstamped chunk', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const follower = new ThreadLiveStateStore();
      pushTurnResult(follower, {
        type: 'status',
        data: { isRunning: true, tokenUsage: 900, outputTokens: 99, generationDurationMs: 4_000 },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      });
      pushTurnResult(follower, {
        type: 'error',
        data: { message: 'overloaded', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 },
        hostTurn: { runtime: 'rt-1', seq: 1 },
      });
      const baselineSeqs = follower.snapshotEventSeqs();

      const leader = new ThreadLiveStateStore();
      pushTurnResult(leader, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } });

      pushText(follower, { text: 'Turn 2 chunk', isFinal: false });
      pushTurnResult(
        follower,
        {
          type: 'status',
          data: { isRunning: true, tokenUsage: 400 },
          hostTurn: { runtime: 'rt-1', seq: 1 },
        },
        'session-2',
      );
      pushTurnResult(
        follower,
        {
          type: 'error',
          data: { message: 'overloaded', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 },
          hostTurn: { runtime: 'rt-1', seq: 1 },
        },
        'session-2',
      );
      pushTurnResult(leader, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } }, 'session-2');
      const combinedBaseline = follower.snapshotEventSeqs();
      combinedBaseline.set('device-1::session-1', baselineSeqs.get('device-1::session-1') ?? 0);
      follower.applyRemotePush('device-1', 'maker:interaction-request', {
        sessionId: 'session-2',
        request: { requestId: 'req-1' },
      });
      expect(follower.getSnapshot('device-1::session-2')?.modelRetry).toEqual({
        recoveryAction: 'retry',
        attempt: 1,
        maxAttempts: 3,
      });

      follower.hydrateAll(leader.exportAll(), { baselineSeqs: combinedBaseline, hostTurns: leader.exportHostTurns() });
      const merged = follower.getSnapshot('device-1::session-1');
      expect(merged).toMatchObject({
        streaming: { text: 'Turn 2 chunk' },
        modelRetry: null,
        hostTurn: { runtime: 'rt-1', seq: 2, ended: false },
      });
      expect(merged?.generation).toBeUndefined();
      expect(follower.getSnapshot('device-1::session-2')).toMatchObject({
        modelRetry: null,
        pendingInteractions: [{ request: { requestId: 'req-1' } }],
        hostTurn: { runtime: 'rt-1', seq: 2, ended: false },
      });
      expect(follower.getSnapshot('device-1::session-2')?.generation).toBeUndefined();
      expect(
        pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }),
      ).toEqual({ snapshot: null, stale: true });

      vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));
      expect(
        pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } }).snapshot?.generation,
      ).toMatchObject({
        tokenUsage: 0,
        outputTokens: 0,
        startedAt: Date.parse('2026-01-01T00:02:00.000Z'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves an unstamped start time while clearing counters when mergeWatermark advances past an ended turn', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const follower = new ThreadLiveStateStore();
      pushTurnResult(follower, { type: 'status', data: { isRunning: true, outputTokens: 50 }, hostTurn: { runtime: 'rt-1', seq: 1 } });
      pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });
      const baselineSeqs = follower.snapshotEventSeqs();

      const leader = new ThreadLiveStateStore();
      pushTurnResult(leader, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } });

      vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
      pushTurnResult(follower, { type: 'status', data: { isRunning: true, tokenUsage: 77, outputTokens: 12 } });
      follower.hydrateAll(leader.exportAll(), { baselineSeqs, hostTurns: leader.exportHostTurns() });
      expect(follower.getSnapshot('device-1::session-1')?.generation).toBeUndefined();

      vi.setSystemTime(new Date('2026-01-01T00:01:30.000Z'));
      expect(
        pushTurnResult(follower, { type: 'status', data: { isRunning: true, outputTokens: 4 }, hostTurn: { runtime: 'rt-1', seq: 2 } }).snapshot?.generation,
      ).toMatchObject({
        tokenUsage: 0,
        outputTokens: 4,
        startedAt: Date.parse('2026-01-01T00:01:00.000Z'),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts syncSeqs when idle entries and orphan hostTurn watermarks are pruned', () => {
    const store = new ThreadLiveStateStore();
    for (let i = 0; i <= 80; i += 1) {
      pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } }, `idle-${i}`);
    }
    const seqs = store.snapshotEventSeqs();
    expect(seqs.has('device-1::idle-0')).toBe(false);
    expect(seqs.has('device-1::idle-80')).toBe(true);
    expect(seqs.size).toBe(80);

    const priorBaseline = new Map(seqs);
    priorBaseline.set('device-1::idle-0', 5);
    pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } }, 'idle-0');
    expect(store.snapshotEventSeqs().get('device-1::idle-0') ?? 0).toBeGreaterThan(5);
    store.hydrateAll([], { baselineSeqs: priorBaseline });
    expect(store.getSnapshot('device-1::idle-0')?.inTurn).toBe(true);
  });

  it('keeps turnSettled when mergeWatermark advances an idle thread to an ended turn', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } });
    pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });
    const baselineSeqs = follower.snapshotEventSeqs();

    const leader = new ThreadLiveStateStore();
    pushTurnResult(leader, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } });

    follower.applyRemotePush('device-1', 'maker:interaction-request', {
      sessionId: 'session-1',
      request: { requestId: 'req-idle' },
    });
    follower.hydrateAll(leader.exportAll(), { baselineSeqs, hostTurns: leader.exportHostTurns() });
    expect(
      pushTurnResult(follower, {
        type: 'error',
        data: { message: 'late retry', isTerminal: false, willRetry: true, retryAttempt: 1, maxRetries: 3 },
        hostTurn: { runtime: 'rt-1', seq: 2 },
      }),
    ).toEqual({ snapshot: null, stale: false });
    expect(follower.getSnapshot('device-1::session-1')?.inTurn).toBe(false);
  });

  it('keeps an identity-only watermark advance when an older empty full sync removes the idle entry', () => {
    const follower = new ThreadLiveStateStore();
    pushTurnResult(follower, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });
    const baselineSeqs = follower.snapshotEventSeqs();
    pushTurnResult(follower, {
      type: 'error',
      data: { message: 'note', isTerminal: false },
      hostTurn: { runtime: 'rt-1', seq: 3 },
    });

    follower.hydrateAll([], { baselineSeqs });
    expect(
      pushTurnResult(follower, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } }),
    ).toEqual({ snapshot: null, stale: true });
  });

  it('reports deferred generation start times when dropGeneration or dropGenerations clears them', () => {
    const store = new ThreadLiveStateStore();
    pushTurnResult(store, { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } });
    pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } });
    pushTurnResult(store, { type: 'status', data: { isRunning: true } });
    pushTurnResult(store, {
      type: 'error',
      data: { message: 'overloaded', isTerminal: false, willRetry: true },
      hostTurn: { runtime: 'rt-1', seq: 2 },
    });
    expect(store.getSnapshot('device-1::session-1')?.generation).toBeUndefined();
    expect(store.dropGenerations('device-1')).toEqual(['device-1::session-1']);
    expect(store.dropGeneration('device-1::session-1')).toBe(false);

    pushTurnResult(store, { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } });
    pushTurnResult(store, { type: 'status', data: { isRunning: true } });
    pushTurnResult(store, {
      type: 'error',
      data: { message: 'overloaded', isTerminal: false, willRetry: true },
      hostTurn: { runtime: 'rt-1', seq: 3 },
    });
    expect(store.dropGeneration('device-1::session-1')).toBe(true);
    expect(store.dropGeneration('device-1::session-1')).toBe(false);
  });

  it('preserves immutable streaming references across 250ms status telemetry ticks and isolates external mutations', () => {
    const leader = new ThreadLiveStateStore();
    const afterText = pushText(leader, { text: 'Streaming reply', isFinal: false });
    expect(afterText).not.toBeNull();
    const afterTool = pushEvent(leader, {
      type: 'tool_use',
      data: { name: 'read_file', toolUseId: 'tu-1', input: { path: 'a.ts', lines: [1, 20] } },
      agentMeta: { source: 'local', tags: ['v1'] },
    });
    expect(afterTool).not.toBeNull();
    const streamingBeforeTicks = afterTool!.streaming;

    const tick1 = pushEvent(leader, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 400, outputTokens: 50, generationDurationMs: 1_000 },
    });
    const tick2 = pushEvent(leader, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 650, outputTokens: 90, generationDurationMs: 1_250 },
    });

    expect(tick1?.streaming).toBe(streamingBeforeTicks);
    expect(tick2?.streaming).toBe(streamingBeforeTicks);
    expect(tick1?.generation?.tokenUsage).toBe(400);
    expect(tick2?.generation?.tokenUsage).toBe(650);
    expect(Object.isFrozen(tick2!.streaming)).toBe(true);
    expect(Object.isFrozen(tick2!.streaming.tools)).toBe(true);
    expect(Object.isFrozen(tick2!.streaming.tools[0])).toBe(true);
    expect(Object.isFrozen(tick2!.streaming.tools[0]?.input)).toBe(true);
    expect(Object.isFrozen(tick2!.streaming.tools[0]?.agentMeta)).toBe(true);
    const toolEntry = tick2!.streaming.timeline?.find((entry) => entry.kind === 'tool_use');
    expect(Object.isFrozen(toolEntry)).toBe(true);
    expect(toolEntry?.kind === 'tool_use' && Object.isFrozen(toolEntry.tool.input)).toBe(true);
    expect(toolEntry?.kind === 'tool_use' && Object.isFrozen(toolEntry.tool.agentMeta)).toBe(true);

    const follower = new ThreadLiveStateStore();
    const externalSnap1 = structuredClone(tick1!);
    follower.applySnapshot(externalSnap1);
    const followerSnap1 = follower.getSnapshot('device-1::session-1')!;
    externalSnap1.streaming.text = 'mutated-externally';
    externalSnap1.streaming.tools.push({ name: 'injected' });
    (externalSnap1.streaming.tools[0]!.input as { path: string; lines: number[] }).path = 'mutated.ts';
    (externalSnap1.streaming.tools[0]!.input as { path: string; lines: number[] }).lines.push(99);
    (externalSnap1.streaming.tools[0]!.agentMeta as { source: string; tags: string[] }).source = 'mutated';
    (externalSnap1.streaming.tools[0]!.agentMeta as { source: string; tags: string[] }).tags.push('bad');
    const externalToolEntry = externalSnap1.streaming.timeline?.find((entry) => entry.kind === 'tool_use');
    if (externalToolEntry?.kind === 'tool_use') {
      (externalToolEntry.tool.input as { path: string }).path = 'mutated-timeline.ts';
      (externalToolEntry.tool.agentMeta as { source: string }).source = 'mutated-timeline';
    }
    const storedAfterMutation = follower.getSnapshot('device-1::session-1')!;
    expect(storedAfterMutation.streaming.text).toBe('Streaming reply');
    expect(storedAfterMutation.streaming.tools).toHaveLength(1);
    expect(storedAfterMutation.streaming.tools[0]?.input).toEqual({ path: 'a.ts', lines: [1, 20] });
    expect(storedAfterMutation.streaming.tools[0]?.agentMeta).toEqual({ source: 'local', tags: ['v1'] });
    const storedToolEntry = storedAfterMutation.streaming.timeline?.find((entry) => entry.kind === 'tool_use');
    expect(storedToolEntry?.kind === 'tool_use' ? storedToolEntry.tool.input : null).toEqual({
      path: 'a.ts',
      lines: [1, 20],
    });
    expect(storedToolEntry?.kind === 'tool_use' ? storedToolEntry.tool.agentMeta : null).toEqual({
      source: 'local',
      tags: ['v1'],
    });

    const externalSnap2 = structuredClone(tick2!);
    follower.applySnapshot(externalSnap2);
    const followerSnap2 = follower.getSnapshot('device-1::session-1')!;
    expect(followerSnap2.streaming).toBe(followerSnap1.streaming);
    expect(followerSnap2.generation?.tokenUsage).toBe(650);

    const afterDelta = pushText(leader, { text: ' more', isFinal: false });
    expect(afterDelta?.streaming).not.toBe(streamingBeforeTicks);
    expect(afterDelta?.streaming.text).toBe('Streaming reply more');
    expect(afterDelta?.streaming.tools).toBe(streamingBeforeTicks.tools);
    expect(afterDelta?.streaming.tools[0]).toBe(streamingBeforeTicks.tools[0]);
    const toolEntryAfterDelta = afterDelta?.streaming.timeline?.find((entry) => entry.kind === 'tool_use');
    expect(toolEntryAfterDelta).toBe(toolEntry);
  });

  it('preserves own __proto__ properties on frozen tool input without altering prototype and reuses references across identical snapshots', () => {
    const leader = new ThreadLiveStateStore();
    const rawInput = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>;
    const afterTool = pushEvent(leader, {
      type: 'tool_use',
      data: { name: 'json_tool', toolUseId: 'tu-proto', input: rawInput },
    });
    expect(afterTool).not.toBeNull();

    const frozenInput = afterTool!.streaming.tools[0]?.input as Record<string, unknown>;
    expect(Object.isFrozen(frozenInput)).toBe(true);
    expect(Object.getPrototypeOf(frozenInput)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(frozenInput, '__proto__')).toBe(true);
    expect(frozenInput['__proto__']).toEqual({ polluted: true });
    expect(Object.isFrozen(frozenInput['__proto__'])).toBe(true);
    expect(frozenInput.ok).toBe(1);

    const tick1 = pushEvent(leader, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 100, outputTokens: 20, generationDurationMs: 500 },
    });
    const tick2 = pushEvent(leader, {
      type: 'status',
      data: { isRunning: true, tokenUsage: 200, outputTokens: 40, generationDurationMs: 750 },
    });
    expect(tick1?.streaming).toBe(afterTool!.streaming);
    expect(tick2?.streaming).toBe(afterTool!.streaming);

    const follower = new ThreadLiveStateStore();
    follower.applySnapshot(structuredClone(tick1!));
    const followerSnap1 = follower.getSnapshot('device-1::session-1')!;
    const followerInput = followerSnap1.streaming.tools[0]?.input as Record<string, unknown>;
    expect(Object.getPrototypeOf(followerInput)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(followerInput, '__proto__')).toBe(true);
    expect(followerInput['__proto__']).toEqual({ polluted: true });

    follower.applySnapshot(structuredClone(tick2!));
    const followerSnap2 = follower.getSnapshot('device-1::session-1')!;
    expect(followerSnap2.streaming).toBe(followerSnap1.streaming);
  });

  it('hydrates and updates sessionUsage from messages response, status, compact_boundary, and usage pushes', () => {
    const store = new ThreadLiveStateStore();
    const threadId = 'device-1::session-1';
    const hydrated = store.applyMessagesResponse(threadId, {
      messages: [],
      inTurn: false,
      session: {
        contextTokens: 90_000,
        contextWindow: 200_000,
        totalTokenUsage: 150_000,
        totalMoney: { amount: 0.72, currency: 'USD', kind: 'actual-cost', approximate: false },
        totalCostUsd: 0.72,
      },
    } as never);
    expect(hydrated.sessionUsage).toEqual({
      contextTokens: 90_000,
      contextWindow: 200_000,
      totalTokenUsage: 150_000,
      totalMoney: { amount: 0.72, currency: 'USD', kind: 'actual-cost', approximate: false },
      totalCostUsd: 0.72,
      compacting: false,
    });

    const afterStatus = store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-1',
      event: {
        type: 'status',
        data: { contextTokens: 140_000, contextWindow: 200_000, manualCompact: true },
      },
    });
    expect(afterStatus?.sessionUsage?.contextTokens).toBe(140_000);
    expect(afterStatus?.sessionUsage?.compacting).toBe(true);

    const afterCompact = store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-1',
      event: { type: 'compact_boundary', data: { postTokens: 32_000 } },
    });
    expect(afterCompact?.sessionUsage?.contextTokens).toBe(32_000);
    expect(afterCompact?.sessionUsage?.compacting).toBe(false);

    const afterSpend = store.applyRemotePush('device-1', 'usage:session-spend-changed', {
      sessionId: 'session-1',
      totalMoney: { amount: 1.05, currency: 'USD', kind: 'actual-cost', approximate: false },
      totalCostUsd: 1.05,
    });
    expect(afterSpend?.sessionUsage?.totalMoney?.amount).toBe(1.05);

    const afterTokens = store.applyRemotePush('device-1', 'usage:session-tokens-changed', {
      sessionId: 'session-1',
      totalTokens: 210_000,
    });
    expect(afterTokens?.sessionUsage?.totalTokenUsage).toBe(210_000);

    const afterRoute = store.applyRemotePush('device-1', 'maker:claude-session-route-changed', {
      sessionId: 'session-1',
      route: 'subscription',
    });
    expect(afterRoute?.sessionUsage?.claudeRoute).toBe('subscription');

    const afterClear = store.applyRemotePush('device-1', 'local-db:sessions:patched', {
      sessionId: 'session-1',
      patch: { clearedAt: Date.now() },
    });
    expect(afterClear?.sessionUsage?.contextTokens).toBe(0);
    expect(afterClear?.sessionUsage?.claudeRoute).toBeUndefined();
  });

  it('keeps usage pushes independent from turn-state reconciliation and merges per-field freshness', () => {
    const store = new ThreadLiveStateStore();
    const threadId = 'device-1::session-usage-race';
    const startedAtSeq = store.getEventSeq(threadId);
    const startedAtUsageSeq = store.getUsageSeq(threadId);

    store.applyRemotePush('device-1', 'usage:session-tokens-changed', {
      sessionId: 'session-usage-race',
      totalTokens: 250_000,
    });
    expect(store.getEventSeq(threadId)).toBe(startedAtSeq);
    expect(store.getUsageSeq(threadId)).toBeGreaterThan(startedAtUsageSeq);

    const hydrated = store.applyMessagesResponse(
      threadId,
      {
        messages: [],
        inTurn: true,
        pendingInteractions: [{ requestId: 'req-1', kind: 'permission' }],
        session: {
          contextTokens: 120_000,
          contextWindow: 200_000,
          totalTokenUsage: 180_000,
          totalMoney: { amount: 1.5, currency: 'USD', kind: 'actual-cost', approximate: false },
          totalCostUsd: 1.5,
        },
      } as never,
      { startedAtSeq, startedAtUsageSeq },
    );

    expect(hydrated.inTurn).toBe(true);
    expect(hydrated.pendingInteractions).toHaveLength(1);
    expect(hydrated.sessionUsage?.totalTokenUsage).toBe(250_000);
    expect(hydrated.sessionUsage?.contextTokens).toBe(120_000);
    expect(hydrated.sessionUsage?.contextWindow).toBe(200_000);
    expect(hydrated.sessionUsage?.totalMoney?.amount).toBe(1.5);
  });

  it('ignores placeholder zero-token status events and recovers stale compacting on idle history reads', () => {
    const store = new ThreadLiveStateStore();
    const threadId = 'device-1::session-zero-status';
    store.applyMessagesResponse(threadId, {
      messages: [],
      inTurn: false,
      session: { contextTokens: 165_000, contextWindow: 200_000 },
    } as never);

    const afterPlaceholder = store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-zero-status',
      event: {
        type: 'status',
        data: { status: 'Thinking...', contextTokens: 0, contextWindow: 0, isRunning: true },
      },
    });
    expect(afterPlaceholder?.sessionUsage?.contextTokens).toBe(165_000);

    const afterAuthoritativeZero = store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-zero-status',
      event: {
        type: 'status',
        data: {
          contextTokens: 0,
          contextWindow: 200_000,
          contextSnapshotAuthoritative: true,
        },
      },
    });
    expect(afterAuthoritativeZero?.sessionUsage?.contextTokens).toBe(0);

    store.markThreadCompacting(threadId, true);
    expect(store.getSnapshot(threadId)?.sessionUsage?.compacting).toBe(true);
    const afterReconnectSeq = store.getEventSeq(threadId);
    const afterReconnectUsageSeq = store.getUsageSeq(threadId);
    const reconciled = store.applyMessagesResponse(
      threadId,
      {
        messages: [],
        inTurn: false,
        session: { contextTokens: 30_000, contextWindow: 200_000 },
      } as never,
      { startedAtSeq: afterReconnectSeq, startedAtUsageSeq: afterReconnectUsageSeq },
    );
    expect(reconciled.sessionUsage?.compacting).toBe(false);
    expect(reconciled.sessionUsage?.contextTokens).toBe(30_000);
  });

  it('preserves live usage when a messages response has sessionKnown false and bumps claudeRouteSeq on route pushes', () => {
    const store = new ThreadLiveStateStore();
    const threadId = 'device-1::session-non-auth';
    store.applyRemotePush('device-1', 'usage:session-tokens-changed', {
      sessionId: 'session-non-auth',
      totalTokens: 320_000,
    });
    const firstRoute = store.applyRemotePush('device-1', 'maker:claude-session-route-changed', {
      sessionId: 'session-non-auth',
      route: 'subscription',
    });
    const secondRoute = store.applyRemotePush('device-1', 'maker:claude-session-route-changed', {
      sessionId: 'session-non-auth',
      route: 'subscription',
    });
    expect(secondRoute?.sessionUsage?.claudeRouteSeq).toBeGreaterThan(
      firstRoute?.sessionUsage?.claudeRouteSeq ?? 0,
    );

    const afterFailedSessionRead = store.applyMessagesResponse(threadId, {
      messages: [],
      inTurn: false,
      sessionKnown: false,
      session: {
        contextTokens: 10_000,
        contextWindow: 200_000,
        totalTokenUsage: 50_000,
        totalMoney: { amount: 0.1, currency: 'USD', kind: 'actual-cost', approximate: false },
        totalCostUsd: 0.1,
      },
    } as never);
    expect(afterFailedSessionRead.sessionUsage?.totalTokenUsage).toBe(320_000);
    expect(afterFailedSessionRead.sessionUsage?.claudeRoute).toBe('subscription');
  });

  it('advances usage freshness on repeated live context observations during an in-flight history read', () => {
    const store = new ThreadLiveStateStore();
    const threadId = 'device-1::session-repeat-ctx';
    store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-repeat-ctx',
      event: {
        type: 'status',
        data: { contextTokens: 140_000, contextWindow: 200_000 },
      },
    });
    const startedAtSeq = store.getEventSeq(threadId);
    const startedAtUsageSeq = store.getUsageSeq(threadId);

    const repeated = store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-repeat-ctx',
      event: {
        type: 'status',
        data: { contextTokens: 140_000, contextWindow: 200_000 },
      },
    });
    expect(repeated).toBeNull();
    expect(store.getUsageSeq(threadId)).toBeGreaterThan(startedAtUsageSeq);

    const reconciled = store.applyMessagesResponse(
      threadId,
      {
        messages: [],
        inTurn: false,
        session: { contextTokens: 80_000, contextWindow: 200_000 },
      } as never,
      { startedAtSeq, startedAtUsageSeq },
    );
    expect(reconciled.sessionUsage?.contextTokens).toBe(140_000);

    const windowOnlyThread = 'device-1::session-window-only';
    const wStartSeq = store.getEventSeq(windowOnlyThread);
    const wStartUsage = store.getUsageSeq(windowOnlyThread);
    store.applyRemotePush('device-1', 'maker:event', {
      sessionId: 'session-window-only',
      event: {
        type: 'status',
        data: { contextTokens: 0, contextWindow: 200_000, isRunning: true },
      },
    });
    const afterWindowOnly = store.applyMessagesResponse(
      windowOnlyThread,
      {
        messages: [],
        inTurn: true,
        session: { contextTokens: 95_000, contextWindow: 128_000 },
      } as never,
      { startedAtSeq: wStartSeq, startedAtUsageSeq: wStartUsage },
    );
    expect(afterWindowOnly.sessionUsage?.contextWindow).toBe(200_000);
    expect(afterWindowOnly.sessionUsage?.contextTokens).toBe(95_000);
  });
});

describe('ThreadLiveStateStore background tool wait status', () => {
  it('parses single, multiple, and generic background tool wait statuses, propagates across tabs, and clears on activity or settle', () => {
    const store = new ThreadLiveStateStore();
    const first = pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool: Bash' },
    });
    expect(first?.inTurn).toBe(true);
    expect(first?.backgroundToolWait).toEqual({ count: 1, tool: 'Bash' });

    const multi = pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for 3 background tools: Bash' },
    });
    expect(multi?.backgroundToolWait).toEqual({ count: 3, tool: 'Bash' });

    const follower = new ThreadLiveStateStore();
    follower.hydrateAll(store.exportAll());
    expect(follower.getSnapshot('device-1::session-1')?.backgroundToolWait).toEqual({
      count: 3,
      tool: 'Bash',
    });

    const generic = pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool' },
    });
    expect(generic?.backgroundToolWait).toEqual({ count: 1, tool: null });

    const ignoredBg = pushEvent(store, {
      type: 'status',
      turnScope: 'background',
      data: { isRunning: false, status: 'Idle' },
    });
    expect(ignoredBg).toBeNull();
    expect(store.getSnapshot('device-1::session-1')?.backgroundToolWait).toEqual({
      count: 1,
      tool: null,
    });

    const clearedByText = pushText(store, { text: 'Resumed output', isFinal: false });
    expect(clearedByText?.backgroundToolWait).toBeNull();

    pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool: Grep' },
    });
    const clearedByStatus = pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Generating...' },
    });
    expect(clearedByStatus?.backgroundToolWait).toBeNull();

    pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool: Grep' },
    });
    const clearedByDone = pushEvent(store, { type: 'done', data: {} });
    expect(clearedByDone?.inTurn).toBe(false);
    expect(clearedByDone?.backgroundToolWait).toBeNull();

    pushText(store, { text: 'Initial', isFinal: false }, 'reply-sync');
    pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool: Bash' },
    });
    const replayedSync = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      persistId: 'reply-sync',
      event: { type: 'text', data: { text: 'Initial', isFinal: false } },
    });
    expect(replayedSync?.backgroundToolWait).toEqual({ count: 1, tool: 'Bash' });

    const resumedSync = store.applyRemotePush('device-1', SESSION_SYNC_CHANNEL, {
      sessionId: 'session-1',
      persistId: 'reply-sync',
      event: { type: 'text', data: { text: 'Initial and resumed', isFinal: false } },
    });
    expect(resumedSync?.backgroundToolWait).toBeNull();

    pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool: Grep' },
    });
    const stopped = store.applyRemotePush('device-1', 'maker:running-status-changed', {
      sessionId: 'session-1',
      isRunning: false,
    });
    expect(stopped?.inTurn).toBe(false);
    expect(stopped?.backgroundToolWait).toBeNull();
    const restarted = store.applyRemotePush('device-1', 'maker:running-status-changed', {
      sessionId: 'session-1',
      isRunning: true,
    });
    expect(restarted?.inTurn).toBe(true);
    expect(restarted?.backgroundToolWait).toBeNull();

    pushEvent(store, {
      type: 'status',
      data: { isRunning: true, status: 'Waiting for background tool: Bash' },
    });
    const patchedTool = pushEvent(store, {
      type: 'tool_use',
      data: {
        toolUseId: 'bg-1',
        name: 'Bash',
        input: { command: 'pnpm build' },
        acpInputPatch: true,
      },
    });
    expect(patchedTool?.backgroundToolWait).toEqual({ count: 1, tool: 'Bash' });

    const newTool = pushEvent(store, {
      type: 'tool_use',
      data: {
        toolUseId: 'bg-2',
        name: 'Read',
        input: { file_path: 'README.md' },
      },
    });
    expect(newTool?.backgroundToolWait).toBeNull();
  });
});

describe('ThreadLiveStateStore questions that change while a read is in flight', () => {
  const threadId = 'device-1::session-1';
  const ask = (store: ThreadLiveStateStore, requestId: string) =>
    store.applyRemotePush('device-1', 'maker:interaction-request', {
      sessionId: 'session-1',
      request: { kind: 'ask_user_question', requestId, questions: [] },
    });
  const dismiss = (store: ThreadLiveStateStore, payload: Record<string, unknown>) =>
    store.applyRemotePush('device-1', 'maker:interaction-dismissed', payload);
  const finishRead = (
    store: ThreadLiveStateStore,
    listed: string[],
    started: { startedAtSeq: number; startedAtInteractionSeq: number },
    extra: Record<string, unknown> = {},
  ) =>
    store
      .applyMessagesResponse(
        threadId,
        { messages: [], inTurn: true, pendingInteractions: listed.map((requestId) => ({ requestId })), ...extra } as never,
        started,
      )
      .pendingInteractions.map((item) => item.request?.requestId ?? item.requestId);
  const startRead = (store: ThreadLiveStateStore) => ({
    startedAtSeq: store.getEventSeq(threadId),
    startedAtInteractionSeq: store.getInteractionSeq(),
  });

  it('keeps a question asked during the read in front and adds the ones only the host listed', () => {
    const store = new ThreadLiveStateStore();
    const started = startRead(store);
    ask(store, 'new');
    expect(finishRead(store, ['earlier', 'new'], started)).toEqual(['new', 'earlier']);
  });

  it.each([
    ['with its thread', { sessionId: 'session-1', requestId: 'answered' }],
    ['without its thread', { requestId: 'answered' }],
  ])('does not bring back a question dismissed %s during the read', (_case, payload) => {
    for (const known of [true, false]) {
      const store = new ThreadLiveStateStore();
      if (known) ask(store, 'answered');
      const started = startRead(store);
      dismiss(store, payload);
      expect(finishRead(store, ['answered', 'open'], started)).toEqual(['open']);
    }
  });

  it('updates a revised question in place and keeps whichever revision is newer', () => {
    for (const [listedRevision, expected, flat] of [[1, 2, false], [3, 3, false], [1, 2, true], [3, 3, true]] as const) {
      const store = new ThreadLiveStateStore();
      const started = startRead(store);
      store.applyRemotePush('device-1', 'maker:interaction-request', {
        sessionId: 'session-1',
        request: { kind: 'plugin_setup', requestId: 'setup', revision: 2 },
      });
      const { pendingInteractions } = store.applyMessagesResponse(
        threadId,
        {
          messages: [],
          inTurn: true,
          pendingInteractions: [
            flat
              ? { requestId: 'setup', revision: listedRevision }
              : { request: { requestId: 'setup', revision: listedRevision } },
            { requestId: 'later' },
          ],
        } as never,
        started,
      );
      expect(
        pendingInteractions.map(unwrapInteractionRequest).map((item) => item?.revision ?? item?.requestId),
      ).toEqual([expected, 'later']);
    }
  });

  it('keeps the questions on screen in order when the host lists them differently', () => {
    const store = new ThreadLiveStateStore();
    ask(store, 'a');
    ask(store, 'b');
    expect(finishRead(store, ['c', 'b', 'a'], startRead(store))).toEqual(['a', 'b', 'c']);
  });

  it('does not let an older push replace a newer listed question', () => {
    const store = new ThreadLiveStateStore();
    store.applyMessagesResponse(
      threadId,
      { messages: [], inTurn: true, pendingInteractions: [{ requestId: 'setup', revision: 3 }] } as never,
      startRead(store),
    );
    store.applyRemotePush('device-1', 'maker:interaction-request', {
      sessionId: 'session-1',
      request: { kind: 'plugin_setup', requestId: 'setup', revision: 2 },
    });
    expect(store.getSnapshot(threadId)?.pendingInteractions).toEqual([{ requestId: 'setup', revision: 3 }]);
  });

  it('ignores a question with the same id on another computer', () => {
    const store = new ThreadLiveStateStore();
    const started = startRead(store);
    store.applyRemotePush('device-2', 'maker:interaction-dismissed', { requestId: 'same' });
    store.applyRemotePush('device-2', 'maker:interaction-request', {
      sessionId: 'session-9',
      request: { kind: 'ask_user_question', requestId: 'same', questions: [] },
    });
    expect(finishRead(store, ['same'], started)).toEqual(['same']);
  });

  it('dismisses a question without its thread only on the computer that sent it', () => {
    const store = new ThreadLiveStateStore();
    store.applyRemotePush('device-2', 'maker:interaction-request', {
      sessionId: 'session-9',
      request: { kind: 'ask_user_question', requestId: 'same', questions: [] },
    });
    ask(store, 'same');
    const started = startRead(store);
    dismiss(store, { requestId: 'same' });
    expect(finishRead(store, ['same'], started)).toEqual([]);
    expect(store.getSnapshot('device-2::session-9')?.pendingInteractions).toHaveLength(1);
  });

  it('lets the next read clear a question the host no longer lists', () => {
    const store = new ThreadLiveStateStore();
    ask(store, 'stale');
    expect(finishRead(store, [], startRead(store))).toEqual([]);
  });

  it('keeps known questions when the host list could not be read', () => {
    const store = new ThreadLiveStateStore();
    ask(store, 'open');
    expect(finishRead(store, [], startRead(store), { pendingInteractionsKnown: false })).toEqual(['open']);
  });
});
