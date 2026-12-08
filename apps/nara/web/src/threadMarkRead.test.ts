import { describe, expect, it } from 'vitest';
import {
  canMarkThreadRead,
  isClearableUnreadActivity,
  LiveInteractionIds,
  markReadSupportKey,
  nextUnreadAttention,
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
    live.add('t-1', 'r-1');
    live.add('t-1', 'r-2');
    live.add('t-2', 'r-3');
    live.dismiss('r-1');
    expect(live.has('t-1')).toBe(true);
    live.dismiss('r-2');
    expect(live.has('t-1')).toBe(false);
    expect(live.has('t-2')).toBe(true);
    live.clear('t-2');
    expect(live.has('t-2')).toBe(false);
  });

  it('only lets a request without an id clear when the turn runs again', () => {
    const live = new LiveInteractionIds();
    live.add('t-1', null);
    live.dismiss('r-1');
    expect(live.has('t-1')).toBe(true);
    live.clear('t-1');
    expect(live.has('t-1')).toBe(false);
  });
});
