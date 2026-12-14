import { sharedTaskHostPeer } from '@cindy/device-link';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { describe, expect, it } from 'vitest';
import {
  BoundedActivityJournal,
  canApplyLocalMarkReadClear,
  canMarkThreadRead,
  canMarkThreadUnread,
  isClearableUnreadActivity,
  isEmptyDraftThread,
  isMarkUnreadConfirmationCurrent,
  LiveInteractionIds,
  markReadSupportKey,
  nextActivityCompletionToken,
  nextUnreadAttention,
  pruneUnsupportedKeysForDevice,
  type MarkUnreadThreadInput,
} from './threadMarkRead';

const runners = [{ deviceId: 'mac-1', appVersion: '1.2.0' }];

describe('canMarkThreadRead', () => {
  it('offers mark as read only for unread attention the device can clear', () => {
    expect(canMarkThreadRead({ executorId: 'mac-1', unreadAttention: true }, runners, new Set())).toBe(true);
    expect(canMarkThreadRead({ executorId: 'mac-1', unreadAttention: false }, runners, new Set())).toBe(false);
    expect(canMarkThreadRead({ executorId: 'mac-1' }, runners, new Set())).toBe(false);
  });

  it('hides it on a device version that rejected the channel, and offers it again after that device updates', () => {
    const thread = { executorId: 'mac-1', unreadAttention: true };
    const unsupported = new Set([markReadSupportKey(thread, runners)]);
    expect(canMarkThreadRead(thread, runners, unsupported)).toBe(false);
    expect(canMarkThreadRead({ executorId: 'mac-2', unreadAttention: true }, runners, unsupported)).toBe(true);
    expect(
      canMarkThreadRead(thread, [{ deviceId: 'mac-1', appVersion: '1.3.0' }], unsupported),
    ).toBe(true);
  });

  it('keys a device whose version is not known yet apart from any known version', () => {
    const thread = { executorId: 'mac-1', unreadAttention: true };
    const unknown = new Set([markReadSupportKey(thread, [])]);
    expect(canMarkThreadRead(thread, [], unknown)).toBe(false);
    expect(canMarkThreadRead(thread, runners, unknown)).toBe(true);
  });
});

describe('unread attention', () => {
  it('treats only finished results without a pending question as clearable', () => {
    expect(isClearableUnreadActivity('completed', true, false)).toBe(true);
    expect(isClearableUnreadActivity('', true, false)).toBe(true);
    expect(isClearableUnreadActivity('completed', true, true)).toBe(false);
    expect(isClearableUnreadActivity('needs-interaction', true, false)).toBe(false);
    expect(isClearableUnreadActivity('running', true, false)).toBe(false);
    expect(isClearableUnreadActivity('completed', false, false)).toBe(false);
  });

  it('follows live activity and keeps the last known state when a push says nothing about it', () => {
    expect(nextUnreadAttention(undefined, 'completed', true)).toBe(true);
    expect(nextUnreadAttention(undefined, 'error', true)).toBe(true);
    expect(nextUnreadAttention(true, 'completed', false)).toBe(false);
    expect(nextUnreadAttention(true, 'running', undefined)).toBe(false);
    expect(nextUnreadAttention(true, 'waiting_approval', true)).toBe(false);
    expect(nextUnreadAttention(true, 'completed', undefined)).toBe(true);
    expect(nextUnreadAttention(undefined, 'completed', undefined)).toBeUndefined();
  });
});

describe('LiveInteractionIds', () => {
  it('keeps a thread blocked until every outstanding request is dismissed or the turn runs again', () => {
    const live = new LiveInteractionIds();
    live.add('dev-1::t-1', 'r-1');
    live.add('dev-1::t-1', 'r-2');
    live.add('dev-1::t-2', 'r-3');
    live.dismiss('dev-1', 'r-1');
    expect(live.has('dev-1::t-1')).toBe(true);
    live.dismiss('dev-1', 'r-2');
    expect(live.has('dev-1::t-1')).toBe(false);
    expect(live.has('dev-1::t-2')).toBe(true);
    live.clear('dev-1::t-2');
    expect(live.has('dev-1::t-2')).toBe(false);
  });

  it('only lets a request without an id clear when the turn runs again', () => {
    const live = new LiveInteractionIds();
    live.add('dev-1::t-1', null);
    live.dismiss('dev-1', 'r-1');
    expect(live.has('dev-1::t-1')).toBe(true);
    live.clear('dev-1::t-1');
    expect(live.has('dev-1::t-1')).toBe(false);
  });

  it('only dismisses requests from the computer that sent the event', () => {
    const live = new LiveInteractionIds();
    live.add('dev-1::t-1', 'same');
    live.add('dev-2::t-1', 'same');
    live.dismiss('dev-2', 'same');
    expect([live.has('dev-1::t-1'), live.has('dev-2::t-1')]).toEqual([true, false]);
  });
});

describe('nextActivityCompletionToken', () => {
  it('tracks incoming tokens, preserves on partial updates, and clears on read or busy transitions', () => {
    expect(nextActivityCompletionToken(undefined, 'completed', true, 'tok-1')).toBe('tok-1');
    expect(nextActivityCompletionToken('tok-1', 'completed', true, undefined)).toBe('tok-1');
    expect(nextActivityCompletionToken('tok-1', 'completed', undefined, undefined)).toBe('tok-1');
    expect(nextActivityCompletionToken('tok-1', 'completed', true, 'manual:2')).toBe('manual:2');
    expect(nextActivityCompletionToken('tok-1', 'completed', false, 'tok-1')).toBeNull();
    expect(nextActivityCompletionToken('tok-1', 'running', undefined, undefined)).toBeNull();
    expect(nextActivityCompletionToken('tok-1', 'needs-interaction', true, 'tok-1')).toBeNull();
    expect(nextActivityCompletionToken('tok-1', 'error', true, undefined)).toBeNull();
  });
});

describe('pruneUnsupportedKeysForDevice', () => {
  it('removes only keys belonging to the reconnected device', () => {
    const keys = new Set(['mac-1\u00000.19.0', 'mac-1\u0000', 'mac-2\u00000.19.0']);
    expect([...pruneUnsupportedKeysForDevice(keys, 'mac-1')]).toEqual(['mac-2\u00000.19.0']);
    expect(pruneUnsupportedKeysForDevice(keys, 'mac-3')).toBe(keys);
  });
});

function makeEligibleThread(overrides: Partial<MarkUnreadThreadInput> = {}): MarkUnreadThreadInput {
  return {
    executorId: 'mac-1',
    executorOnline: true,
    status: 'active',
    title: 'Fix OAuth retry',
    preview: 'Done',
    userSendAt: '2026-12-13T00:00:00.000Z',
    messageCount: 4,
    source: 'desktop',
    pluginSession: undefined,
    running: false,
    needsYou: false,
    unreadAttention: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    orcaLeadOwn: undefined,
    orcaWorkerState: null,
    orcaWorkers: undefined,
    ...overrides,
  };
}

describe('canMarkThreadUnread', () => {
  it('allows active, online, non-empty read threads and blocks unsupported hosts until upgraded', () => {
    const thread = makeEligibleThread();
    expect(canMarkThreadUnread(thread, runners, new Set())).toBe(true);
    const unsupported = new Set([markReadSupportKey(thread, runners)]);
    expect(canMarkThreadUnread(thread, runners, unsupported)).toBe(false);
    expect(
      canMarkThreadUnread(thread, [{ deviceId: 'mac-1', appVersion: '1.3.0' }], unsupported),
    ).toBe(true);
  });

  it('rejects archived, offline, shared-task, plugin-page, empty draft, unread, busy, interaction, and error threads', () => {
    expect(canMarkThreadUnread(makeEligibleThread({ status: 'archived' }), runners, new Set())).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ executorOnline: false }), runners, new Set())).toBe(false);
    expect(
      canMarkThreadUnread(
        makeEligibleThread({ executorId: sharedTaskHostPeer('st-1', 'mac-1') }),
        runners,
        new Set(),
      ),
    ).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ source: 'plugin-page' }), runners, new Set())).toBe(false);
    expect(
      canMarkThreadUnread(
        makeEligibleThread({ pluginSession: { pluginId: 'pl-1', name: 'Radar' } }),
        runners,
        new Set(),
      ),
    ).toBe(false);
    expect(
      canMarkThreadUnread(
        makeEligibleThread({
          title: DEFAULT_DRAFT_SESSION_TITLE,
          preview: null,
          userSendAt: null,
          messageCount: 0,
        }),
        runners,
        new Set(),
      ),
    ).toBe(false);
    expect(
      canMarkThreadUnread(
        makeEligibleThread({
          title: '',
          preview: null,
          userSendAt: null,
          messageCount: undefined,
        }),
        runners,
        new Set(),
      ),
    ).toBe(false);
    expect(
      isEmptyDraftThread({
        title: DEFAULT_DRAFT_SESSION_TITLE,
        preview: null,
        userSendAt: null,
        messageCount: 2,
      }),
    ).toBe(false);
    expect(
      isEmptyDraftThread({
        title: 'Custom title',
        preview: null,
        userSendAt: null,
        messageCount: undefined,
      }),
    ).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ unreadAttention: true }), runners, new Set())).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ running: true }), runners, new Set())).toBe(false);
    expect(
      canMarkThreadUnread(makeEligibleThread({ orcaLeadOwn: { running: true } }), runners, new Set()),
    ).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ needsYou: true }), runners, new Set())).toBe(false);
    expect(
      canMarkThreadUnread(makeEligibleThread({ pendingInteractionCount: 1 }), runners, new Set()),
    ).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ waitingOn: 'user' }), runners, new Set())).toBe(false);
    expect(canMarkThreadUnread(makeEligibleThread({ orcaWorkerState: 'error' }), runners, new Set())).toBe(false);
    expect(
      canMarkThreadUnread(
        makeEligibleThread({
          orcaWorkers: [
            {
              id: 'mac-1::w-1',
              sessionId: 'w-1',
              executorId: 'mac-1',
              executorName: 'Mac',
              executorOnline: true,
              title: 'Worker',
              preview: null,
              workingDir: null,
              projectDir: null,
              projectName: null,
              agentKind: 'codex',
              model: null,
              status: 'active',
              pinned: false,
              running: false,
              needsYou: true,
              waitingOn: 'user',
              pendingInteractionCount: 0,
              createdAt: 1,
              updatedAt: 2,
            },
          ],
        }),
        runners,
        new Set(),
      ),
    ).toBe(false);
    expect(
      canMarkThreadUnread(makeEligibleThread(), runners, new Set(), { isBusyOrError: true }),
    ).toBe(false);
  });
});

describe('mark-read and mark-unread confirmation currency guards', () => {
  it('blocks local mark-read clear across token/null transitions and intervening attention pushes', () => {
    expect(
      canApplyLocalMarkReadClear(
        [],
        { running: false, unreadAttention: true, needsYou: true, activityCompletionToken: 'tok-a' },
        'tok-a',
      ),
    ).toBe(true);
    expect(
      canApplyLocalMarkReadClear(
        [],
        { running: false, unreadAttention: true, needsYou: true, activityCompletionToken: null },
        'tok-a',
      ),
    ).toBe(false);
    expect(
      canApplyLocalMarkReadClear(
        [],
        { running: false, unreadAttention: true, needsYou: true, activityCompletionToken: 'tok-b' },
        null,
      ),
    ).toBe(false);
    expect(
      canApplyLocalMarkReadClear(
        [{ seq: 1, kind: 'session-activity', classified: 'error', attention: true, completionToken: undefined }],
        { running: false, unreadAttention: true, needsYou: true, activityCompletionToken: null },
        null,
      ),
    ).toBe(false);
    expect(
      canApplyLocalMarkReadClear(
        [{ seq: 1, kind: 'session-activity', classified: 'completed', attention: false, completionToken: undefined }],
        { running: false, unreadAttention: false, needsYou: false, activityCompletionToken: null },
        'tok-a',
      ),
    ).toBe(true);
  });

  it('rejects delayed mark-unread confirmations superseded by newer activity or cross-device clear', () => {
    const idle = {
      running: false,
      status: 'active' as const,
      pendingInteractionCount: 0,
      activityCompletionToken: null,
    };
    expect(isMarkUnreadConfirmationCurrent([], idle, 'manual:1')).toBe(true);
    expect(
      isMarkUnreadConfirmationCurrent(
        [{ seq: 1, kind: 'session-activity', classified: 'completed', attention: true, completionToken: 'manual:1' }],
        { ...idle, activityCompletionToken: 'manual:1' },
        'manual:1',
      ),
    ).toBe(true);
    expect(
      isMarkUnreadConfirmationCurrent(
        [
          { seq: 1, kind: 'session-activity', classified: 'completed', attention: true, completionToken: 'manual:1' },
          { seq: 2, kind: 'session-activity', classified: 'completed', attention: false, completionToken: undefined },
        ],
        idle,
        'manual:1',
      ),
    ).toBe(false);
    expect(
      isMarkUnreadConfirmationCurrent(
        [{ seq: 1, kind: 'session-activity', classified: 'completed', attention: true, completionToken: 'turn:2' }],
        { ...idle, activityCompletionToken: 'turn:2' },
        'manual:1',
      ),
    ).toBe(false);
    expect(
      isMarkUnreadConfirmationCurrent(
        [],
        { ...idle, activityCompletionToken: 'turn:2' },
        'manual:1',
      ),
    ).toBe(false);
    expect(
      isMarkUnreadConfirmationCurrent(
        [{ seq: 1, kind: 'interaction-request' }],
        idle,
        'manual:1',
      ),
    ).toBe(false);
    expect(
      isMarkUnreadConfirmationCurrent(
        [
          { seq: 1, kind: 'session-activity', classified: 'completed', attention: false, completionToken: undefined },
          { seq: 2, kind: 'session-activity', classified: 'completed', attention: true, completionToken: 'manual:1' },
        ],
        { ...idle, unreadAttention: true, pendingInteractionCount: 1, activityCompletionToken: 'manual:1' },
        'manual:1',
      ),
    ).toBe(true);
    expect(
      isMarkUnreadConfirmationCurrent(
        [],
        { ...idle, unreadAttention: false, pendingInteractionCount: 1 },
        'manual:1',
      ),
    ).toBe(false);
  });
});

describe('BoundedActivityJournal', () => {
  it('ignores unwatched threads, cleans up when ref-counted watches end, and caps concurrent thread storage', () => {
    const journal = new BoundedActivityJournal(3, 2);
    for (let i = 0; i < 50; i += 1) {
      journal.append(`unwatched-${i}`, {
        kind: 'session-activity',
        classified: 'completed',
        attention: true,
        completionToken: `tok-${i}`,
      });
    }
    expect(journal.size).toBe(0);
    expect(journal.watchedSize).toBe(0);

    journal.beginWatch('t-1');
    journal.beginWatch('t-1');
    const seq0 = journal.currentSeq();
    journal.append('t-1', {
      kind: 'session-activity',
      classified: 'completed',
      attention: false,
      completionToken: undefined,
    });
    journal.append('t-1', { kind: 'interaction-request' });
    journal.append('t-1', { kind: 'error-expired' });
    expect(journal.size).toBe(1);
    expect(journal.readSince('t-1', seq0)).toHaveLength(2);
    expect(journal.readSince('t-1', seq0).map((entry) => entry.kind)).toEqual([
      'interaction-request',
      'error-expired',
    ]);

    journal.endWatch('t-1');
    expect(journal.size).toBe(1);
    expect(journal.watchedSize).toBe(1);
    journal.endWatch('t-1');
    expect(journal.size).toBe(0);
    expect(journal.watchedSize).toBe(0);

    for (const id of ['a', 'b', 'c', 'd']) {
      journal.beginWatch(id);
      journal.append(id, { kind: 'error-expired' });
    }
    expect(journal.size).toBe(3);
    expect(journal.readSince('a', 0)).toEqual([]);
    expect(journal.readSince('d', 0)).toHaveLength(1);
    journal.clear();
    expect(journal.size).toBe(0);
    expect(journal.watchedSize).toBe(0);
  });
});
