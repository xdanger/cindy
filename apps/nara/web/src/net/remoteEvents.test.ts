import { describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import { HISTORY_VIEW_CHANGED_CHANNEL, HISTORY_VIEW_VERSION, HISTORY_WORK_PATCH_CHANNEL } from '../historyView';
import { bumpsThreadLiveVersion, decodeRemotePush, isRunnerMetaInvalidation, readRemotePush, resolveRemotePush } from './remoteEvents';

describe('remoteEvents', () => {
  it('caches decoded envelope via non-enumerable symbol without affecting cloning or serialization', () => {
    const envelope = {
      deviceId: 'dev-1',
      channel: 'maker:event',
      payload: { sessionId: 's-1', persistId: ' p-1 ', event: { type: 'text', data: { text: 'hi' } } },
    };
    const first = readRemotePush(envelope);
    const second = readRemotePush(envelope);

    expect(first).toBe(second);
    expect(readRemotePush(first)).toBe(first);
    expect(first).toEqual({
      kind: 'maker-event',
      deviceId: 'dev-1',
      channel: 'maker:event',
      sessionId: 's-1',
      threadId: 'dev-1::s-1',
      persistId: 'p-1',
      event: { type: 'text', data: { text: 'hi' } },
    });
    expect(Object.keys(envelope)).toEqual(['deviceId', 'channel', 'payload']);
    expect(structuredClone(envelope)).toEqual(envelope);
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
  });

  it('handles frozen envelopes, invalid envelopes, and resolveRemotePush pass-through', () => {
    const frozen = Object.freeze({
      deviceId: 'dev-1',
      channel: 'maker:running-status-changed',
      payload: { sessionId: 's-2', status: 'busy' },
    });
    const decoded = readRemotePush(frozen);
    expect(decoded).toMatchObject({ kind: 'running-status-changed', threadId: 'dev-1::s-2', running: true });
    expect(resolveRemotePush(decoded!)).toBe(decoded);
    expect(resolveRemotePush('dev-1', 'maker:running-status-changed', { sessionId: 's-2', isRunning: false, status: 'running' }))
      .toMatchObject({ kind: 'running-status-changed', running: false });
    expect(readRemotePush(null)).toBeNull();
    expect(readRemotePush({ deviceId: '', channel: 'maker:event', payload: {} })).toBeNull();
    expect(readRemotePush({ deviceId: 'dev-1', channel: '', payload: {} })).toBeNull();
    expect(readRemotePush({ kind: 'maker-event', threadId: 'dev-1::s-1' })).toBeNull();
  });

  it('decodes message-created preview and suppresses structured JSON bodies', () => {
    const text = decodeRemotePush('dev-1', 'local-db:messages:created', {
      message: { id: 'm-1', sessionId: 's-1', role: 'assistant', content: '  hello\n  world  ' },
    });
    expect(text).toMatchObject({ kind: 'message-created', threadId: 'dev-1::s-1', preview: 'hello world' });

    const json = decodeRemotePush('dev-1', 'local-db:messages:created', {
      sessionId: 's-1',
      message: { id: 'm-2', role: 'assistant', content: '{"type":"tool"}' },
    });
    expect(json).toMatchObject({ kind: 'message-created', preview: null });
  });

  it('decodes messages-deleted without mistaking deleted message id for sessionId', () => {
    const missingSession = decodeRemotePush('dev-1', 'local-db:messages:deleted', { id: 'msg-1' });
    expect(missingSession.kind).toBe('unknown');

    const valid = decodeRemotePush('dev-1', 'local-db:messages:deleted', {
      sessionId: 's-1',
      id: 'msg-1',
      clientIds: ['c-1', 'c-2'],
    });
    expect(valid.kind).toBe('messages-deleted');
    if (valid.kind === 'messages-deleted') {
      expect(valid.threadId).toBe('dev-1::s-1');
      expect([...valid.deletedIds]).toEqual(['msg-1', 'c-1', 'c-2']);
    }
  });

  it('decodes session-patched including clearedAt presence and missing patch payloads', () => {
    const cleared = decodeRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-1',
      patch: { status: 'archived', clearedAt: 1_700_000_000_000 },
    });
    expect(cleared).toMatchObject({
      kind: 'session-patched',
      threadId: 'dev-1::s-1',
      status: 'archived',
      hasClearedAt: true,
      clearedAt: 1_700_000_000_000,
    });

    const reset = decodeRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-1',
      patch: { clearedAt: null },
    });
    expect(reset).toMatchObject({ kind: 'session-patched', hasClearedAt: true, clearedAt: null, status: null });

    const globalPatch = decodeRemotePush('dev-1', 'local-db:sessions:patched', {});
    expect(globalPatch).toMatchObject({ kind: 'session-patched', sessionId: null, threadId: null, patch: null });
  });

  it('decodes session-activity, session-sync, interactions, and input projections', () => {
    const activity = readRemotePush({
      deviceId: 'dev-1',
      channel: 'local-db:sessions:activity',
      payload: {
        sessionId: 's-1',
        phase: 'waiting_approval',
        attention: true,
        workingPhase: ' tool ',
        compactDetail: ' Approve ',
        completionToken: ' tok ',
      },
      orcaWorkerActivityHost: true,
    });
    expect(activity).toMatchObject({
      kind: 'session-activity',
      classified: 'interaction',
      attention: true,
      workingPhase: 'tool',
      compactDetail: 'Approve',
      completionToken: 'tok',
      lastActivityAtMs: undefined,
      orcaWorkerActivityHost: true,
    });

    expect(
      decodeRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-1',
        phase: 'error',
        attention: true,
        lastActivityAtMs: 1_700_000_000_000,
      }),
    ).toMatchObject({
      kind: 'session-activity',
      classified: 'error',
      attention: true,
      workingPhase: '',
      lastActivityAtMs: 1_700_000_000_000,
    });

    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '123', null]) {
      expect(
        decodeRemotePush('dev-1', 'local-db:sessions:activity', {
          sessionId: 's-1',
          phase: 'error',
          attention: true,
          lastActivityAtMs: invalid,
        }),
      ).toMatchObject({
        kind: 'session-activity',
        lastActivityAtMs: undefined,
      });
    }

    const sync = decodeRemotePush('dev-1', SESSION_SYNC_CHANNEL, {
      session: { id: 's-3' },
      persistId: ' p-3 ',
      resyncRequired: true,
      event: { type: 'text', data: { text: 'snap', isFinal: true } },
    });
    expect(sync).toMatchObject({
      kind: 'session-sync',
      threadId: 'dev-1::s-3',
      persistId: 'p-3',
      resyncRequired: true,
      textEvent: { text: 'snap', isFinal: true },
    });

    expect(
      decodeRemotePush('dev-1', 'maker:interaction-request', { request: { requestId: 'r-1', sessionId: 's-4' } }),
    ).toMatchObject({ kind: 'interaction-request', threadId: 'dev-1::s-4', requestId: 'r-1' });
    expect(decodeRemotePush('dev-1', 'maker:interaction-request', { sessionId: 's-4' }).kind).toBe('unknown');
    expect(
      decodeRemotePush('dev-1', 'maker:interaction-dismissed', {
        sessionId: 's-1',
        requestId: 'r-1',
        reason: 'question_withdrawn',
        withdrawalReason: 'Found it',
      }),
    ).toMatchObject({ reason: 'question_withdrawn', withdrawalReason: 'Found it' });
    expect(decodeRemotePush('dev-1', 'maker:interaction-dismissed', { requestId: 'r-1' })).toMatchObject({
      kind: 'interaction-dismissed',
      sessionId: null,
      threadId: null,
      requestId: 'r-1',
    });
    expect(
      decodeRemotePush('dev-1', 'maker:input:projection', { sessionId: 's-5', pendingQueue: [], queuePaused: true }),
    ).toMatchObject({ kind: 'input-projection', threadId: 'dev-1::s-5', projection: { queuePaused: true } });
  });

  it('decodes history, turn cost, orca, schedule, and config invalidation channels', () => {
    const workPatch = {
      version: HISTORY_VIEW_VERSION,
      sessionId: 's-1',
      baseRevision: 'rev-1',
      item: { type: 'work', key: 'w-1', summary: { firstMessageId: 'm-1', lastMessageId: 'm-2', revision: 'rev-2' } },
    };
    expect(decodeRemotePush('dev-1', HISTORY_WORK_PATCH_CHANNEL, workPatch)).toMatchObject({
      kind: 'history-work-patch',
      threadId: 'dev-1::s-1',
      patch: workPatch,
    });
    expect(decodeRemotePush('dev-1', HISTORY_VIEW_CHANGED_CHANNEL, { sessionId: 's-1' })).toMatchObject({
      kind: 'history-view-changed',
      threadId: 'dev-1::s-1',
    });
    expect(
      decodeRemotePush('dev-1', 'usage:message-turn-cost', { sessionId: 's-1', clientId: 'c-1', turnCostUsd: 0.12 }),
    ).toMatchObject({ kind: 'message-turn-cost', threadId: 'dev-1::s-1', clientId: 'c-1' });
    expect(decodeRemotePush('dev-1', 'maker:orca:worker-changed', { sessionId: 'lead-1' })).toMatchObject({
      kind: 'orca-worker-changed',
      leadSessionId: 'lead-1',
      leadThreadId: 'dev-1::lead-1',
    });
    expect(decodeRemotePush('dev-1', 'maker:schedule:event', { type: 'run-finished', scheduleId: 'sch-1' })).toMatchObject({
      kind: 'schedule-event',
      eventType: 'run-finished',
      scheduleId: 'sch-1',
    });
    expect(isRunnerMetaInvalidation(decodeRemotePush('dev-1', REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'teammates' }))).toBe(true);
    expect(isRunnerMetaInvalidation(decodeRemotePush('dev-1', REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'plugins' }))).toBe(false);
    expect(
      decodeRemotePush('dev-1', REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: 'plugin-results',
        revision: 'rev-42',
        resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: '["s-1","call-1"]' }],
      }),
    ).toMatchObject({
      kind: 'remote-resources-changed',
      collectionId: 'plugin-results',
      revision: 'rev-42',
      resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: '["s-1","call-1"]' }],
    });
    expect(
      decodeRemotePush('dev-1', REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: 'plugin-results',
        resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: '' }],
      }),
    ).toMatchObject({
      kind: 'remote-resources-changed',
      collectionId: 'plugin-results',
      revision: undefined,
      resourceRefs: undefined,
    });
    expect(isRunnerMetaInvalidation(decodeRemotePush('dev-1', 'local-db:bots:updated', {}))).toBe(true);
    expect(isRunnerMetaInvalidation(decodeRemotePush('dev-1', 'local-db:sessions:created', {}))).toBe(true);
    expect(isRunnerMetaInvalidation(decodeRemotePush('dev-1', 'local-db:sessions:created', { sessionId: 's-1' }))).toBe(false);
    expect(isRunnerMetaInvalidation(decodeRemotePush('dev-1', 'local-db:sessions:created', { session: { id: 's-1' } }))).toBe(false);
    expect(decodeRemotePush('dev-1', 'future:channel', { sessionId: 's-9' })).toMatchObject({
      kind: 'unknown',
      channel: 'future:channel',
      sessionId: 's-9',
    });
    expect(decodeRemotePush('dev-1', 'constructor', {})).toMatchObject({ kind: 'unknown', channel: 'constructor' });
    const idOnlyMessage = decodeRemotePush('dev-1', 'local-db:messages:created', { sessionId: 's-9', id: 'm-9' });
    expect(idOnlyMessage.kind).toBe('unknown');
    expect(bumpsThreadLiveVersion(idOnlyMessage)).toBe(true);
    expect(
      bumpsThreadLiveVersion(decodeRemotePush('dev-1', 'maker:event', { sessionId: 's-9', event: { type: 'text' } })),
    ).toBe(false);
  });

  it('preserves hostTurn on decoded maker:event envelopes', () => {
    const envelope = {
      deviceId: 'dev-1',
      channel: 'maker:event',
      payload: {
        sessionId: 's-1',
        event: { type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 3 } },
      },
    };
    const decoded = readRemotePush(envelope);
    expect(decoded).toMatchObject({
      kind: 'maker-event',
      event: { type: 'status', hostTurn: { runtime: 'rt-1', seq: 3 } },
    });
    expect(structuredClone(envelope)).toEqual(envelope);
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
  });

  it('shares the accepted hostTurn marker across distinct module instances via Symbol.for', async () => {
    vi.resetModules();
    const shellModule = await import('./remoteEvents');
    vi.resetModules();
    const uiModule = await import('./remoteEvents');
    expect(shellModule).not.toBe(uiModule);

    const envelope = {
      deviceId: 'dev-1',
      channel: 'maker:event',
      payload: {
        sessionId: 's-1',
        event: { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } },
      },
    };
    const shellPush = shellModule.readRemotePush(envelope)!;
    shellModule.markHostTurnPushAccepted(shellPush);
    shellModule.markHostTurnPushAccepted(shellPush);
    const uiPush = uiModule.readRemotePush(envelope)!;
    expect(uiPush).toBe(shellPush);
    expect(uiModule.isHostTurnPushAccepted(uiPush)).toBe(true);
    expect(structuredClone(envelope)).toEqual(envelope);
  });

  it('decodes session spend, session tokens, model mismatch, and claude route pushes', () => {
    expect(
      decodeRemotePush('dev-1', 'usage:session-spend-changed', {
        sessionId: 's-1',
        totalMoney: { amount: 1.45, currency: 'USD', kind: 'actual-cost', approximate: false },
        totalCostUsd: 1.45,
      }),
    ).toMatchObject({
      kind: 'session-spend-changed',
      threadId: 'dev-1::s-1',
      totalMoney: { amount: 1.45, currency: 'USD', kind: 'actual-cost', approximate: false },
      totalCostUsd: 1.45,
    });
    expect(
      decodeRemotePush('dev-1', 'usage:session-tokens-changed', {
        sessionId: 's-1',
        totalTokens: 128_400,
      }),
    ).toMatchObject({
      kind: 'session-tokens-changed',
      threadId: 'dev-1::s-1',
      totalTokens: 128_400,
    });
    expect(
      decodeRemotePush('dev-1', 'usage:message-model-mismatch', {
        sessionId: 's-1',
        clientId: 'c-2',
        modelMismatch: { selected: 'claude-opus-5', actual: 'claude-sonnet-4-5' },
      }),
    ).toMatchObject({
      kind: 'message-model-mismatch',
      threadId: 'dev-1::s-1',
      clientId: 'c-2',
      patch: { modelMismatch: { selected: 'claude-opus-5', actual: 'claude-sonnet-4-5' } },
    });
    expect(
      decodeRemotePush('dev-1', 'maker:claude-session-route-changed', {
        sessionId: 's-1',
        route: 'gateway',
      }),
    ).toMatchObject({
      kind: 'claude-session-route-changed',
      threadId: 'dev-1::s-1',
      route: 'gateway',
    });
  });
});
