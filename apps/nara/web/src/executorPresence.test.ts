import { describe, expect, it } from 'vitest';
import {
  INITIAL_PRESENCE_CHECK,
  expirePresenceCheck,
  newerPresenceEvidence,
  noteDirectory,
  notePresence,
  resetPresenceCheck,
  resolveBuddyPresence,
  resolveExecutorPresence,
  restartPresenceCheck,
  type PresenceCheck,
} from './executorPresence';

const runner = (deviceId: string, online: boolean, remoteControlEnabled = true) => ({
  deviceId,
  online,
  remoteControlEnabled,
});

const presenceOf = (check: PresenceCheck, deviceId: string, executorOnline = false) =>
  resolveExecutorPresence(check, deviceId, executorOnline);

describe('executor presence check', () => {
  it('shows cached offline threads as checking until evidence arrives or the grace window ends', () => {
    const check = INITIAL_PRESENCE_CHECK;
    expect(presenceOf(check, 'mac')).toBe('checking');
    expect(presenceOf(check, 'mac', true)).toBe('online');

    const expired = expirePresenceCheck(check, check.epoch);
    expect(presenceOf(expired, 'mac')).toBe('offline');
    expect(presenceOf(expired, 'mac', true)).toBe('online');
  });

  it('keeps devices with positive evidence checking past the grace window until their threads catch up', () => {
    let check = notePresence(INITIAL_PRESENCE_CHECK, 'on', true);
    check = noteDirectory(check, [runner('listed', true)], false);
    check = expirePresenceCheck(check, check.epoch);
    expect(presenceOf(check, 'on')).toBe('checking');
    expect(presenceOf(check, 'listed')).toBe('checking');
    expect(presenceOf(check, 'unknown')).toBe('offline');
    expect(presenceOf(check, 'on', true)).toBe('online');

    check = restartPresenceCheck(check);
    check = expirePresenceCheck(check, check.epoch);
    expect(presenceOf(check, 'on')).toBe('offline');
  });

  it('ignores a grace expiry from an earlier epoch', () => {
    const reset = resetPresenceCheck(INITIAL_PRESENCE_CHECK);
    expect(expirePresenceCheck(reset, INITIAL_PRESENCE_CHECK.epoch)).toBe(reset);
  });

  it('confirms offline from presence and keeps an online presence checking until the thread catches up', () => {
    let check = notePresence(INITIAL_PRESENCE_CHECK, 'off', false);
    check = notePresence(check, 'on', true);
    expect(presenceOf(check, 'off')).toBe('offline');
    expect(presenceOf(check, 'on')).toBe('checking');
    expect(presenceOf(check, 'on', true)).toBe('online');
    expect(presenceOf(check, 'other')).toBe('checking');
  });

  it('treats remote control disabled as offline evidence', () => {
    const check = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('mac', true, false)], false);
    expect(presenceOf(check, 'mac')).toBe('offline');
  });

  it('settles devices missing from a complete directory as offline', () => {
    const check = noteDirectory(
      INITIAL_PRESENCE_CHECK,
      [runner('on', true), runner('off', false)],
      true,
    );
    expect(presenceOf(check, 'on')).toBe('checking');
    expect(presenceOf(check, 'off')).toBe('offline');
    expect(presenceOf(check, 'gone')).toBe('offline');
  });

  it('keeps devices missing from a partial directory checking', () => {
    const check = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('off', false)], false);
    expect(presenceOf(check, 'off')).toBe('offline');
    expect(presenceOf(check, 'unlisted')).toBe('checking');
  });

  it('lets the newer of directory and presence win when they disagree', () => {
    let check = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('mac', false)], true);
    expect(presenceOf(check, 'mac')).toBe('offline');
    check = notePresence(check, 'mac', true);
    expect(presenceOf(check, 'mac')).toBe('checking');

    check = notePresence(check, 'mac', false);
    expect(presenceOf(check, 'mac')).toBe('offline');
    check = noteDirectory(check, [runner('mac', true)], false);
    expect(presenceOf(check, 'mac')).toBe('checking');
  });

  it('extends a later partial directory onto an earlier complete one', () => {
    let check = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('a', true)], true);
    check = noteDirectory(check, [runner('b', true)], false);
    expect(presenceOf(check, 'b')).toBe('checking');
    check = noteDirectory(check, [runner('a', false)], false);
    expect(presenceOf(check, 'a')).toBe('offline');
    expect(presenceOf(check, 'c')).toBe('offline');
  });

  it('rechecks on reconnect without promoting devices already confirmed offline', () => {
    let check = noteDirectory(
      INITIAL_PRESENCE_CHECK,
      [runner('on', true), runner('off', false)],
      true,
    );
    check = restartPresenceCheck(check);
    expect(presenceOf(check, 'on')).toBe('checking');
    expect(presenceOf(check, 'off')).toBe('offline');
    expect(presenceOf(check, 'gone')).toBe('checking');

    check = notePresence(check, 'off', true);
    expect(presenceOf(check, 'off')).toBe('checking');
  });

  it('does not extend the grace window on repeated reconnects but starts a new one after it expired', () => {
    const first = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('a', true)], true);
    const restarted = restartPresenceCheck(first);
    expect(restarted.epoch).toBe(first.epoch);
    expect(restartPresenceCheck(restarted)).toBe(restarted);

    const expired = expirePresenceCheck(restarted, restarted.epoch);
    const afterExpiry = restartPresenceCheck(expired);
    expect(afterExpiry.epoch).toBe(expired.epoch + 1);
    expect(afterExpiry.expired).toBe(false);
    expect(presenceOf(afterExpiry, 'a')).toBe('checking');
  });

  it('forgets every confirmation when the account scope resets', () => {
    const check = resetPresenceCheck(notePresence(INITIAL_PRESENCE_CHECK, 'mac', false));
    expect(presenceOf(check, 'mac')).toBe('checking');
    expect(check.epoch).toBe(INITIAL_PRESENCE_CHECK.epoch + 1);
  });

  it('keeps collecting evidence after the grace window so the next reconnect starts from it', () => {
    let check = expirePresenceCheck(INITIAL_PRESENCE_CHECK, INITIAL_PRESENCE_CHECK.epoch);
    check = notePresence(check, 'late-off', false);
    check = noteDirectory(check, [runner('back', true)], false);
    check = restartPresenceCheck(check);
    expect(presenceOf(check, 'late-off')).toBe('offline');
    expect(presenceOf(check, 'back')).toBe('checking');
  });

  it('returns the same state for updates that change nothing', () => {
    const offline = notePresence(INITIAL_PRESENCE_CHECK, 'mac', false);
    expect(notePresence(offline, 'mac', false)).toBe(offline);
    const listed = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('a', true)], true);
    expect(noteDirectory(listed, [runner('a', true)], true)).toBe(listed);
  });

  it('keeps presence that arrived after a directory read ahead of that older directory', () => {
    const recent = new Map([
      ['old', { epoch: 3, online: false }],
      ['joined', { epoch: 7, online: true }],
      ['left', { epoch: 8, online: true, remoteControlEnabled: false }],
    ]);
    const evidence = newerPresenceEvidence(recent, 5);
    expect(evidence).toEqual([
      { deviceId: 'joined', online: true, remoteControlEnabled: true },
      { deviceId: 'left', online: true, remoteControlEnabled: false },
    ]);
    const check = noteDirectory(INITIAL_PRESENCE_CHECK, [runner('a', true), ...evidence], true);
    expect(presenceOf(check, 'joined')).toBe('checking');
    expect(presenceOf(check, 'left')).toBe('offline');
    expect(presenceOf(check, 'old')).toBe('offline');
  });

  it('keeps a buddy merged across devices checking while any member is still unconfirmed', () => {
    const merged = {
      executorId: 'a',
      executorOnline: false,
      memberKeys: [
        { executorId: 'a', botId: 'cindy' },
        { executorId: 'b', botId: 'cindy' },
      ],
    };
    const resolverFor = (check: PresenceCheck) => (id: string, online: boolean) =>
      resolveExecutorPresence(check, id, online);
    let check = notePresence(INITIAL_PRESENCE_CHECK, 'a', false);
    expect(resolveBuddyPresence(resolverFor(check), merged)).toBe('checking');
    check = notePresence(check, 'b', false);
    expect(resolveBuddyPresence(resolverFor(check), merged)).toBe('offline');
    expect(resolveBuddyPresence(resolverFor(check), { ...merged, executorOnline: true })).toBe('online');
    expect(resolveBuddyPresence(resolverFor(INITIAL_PRESENCE_CHECK), { executorId: 'a', executorOnline: false })).toBe('checking');
  });
});
