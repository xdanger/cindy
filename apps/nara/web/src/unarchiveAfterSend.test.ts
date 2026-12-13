import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { ThreadSessionLookupResult } from './net/channelErrors';
import {
  createUnarchiveAfterSend,
  type ConfirmedActivePatch,
  type UnarchiveCandidate,
} from './unarchiveAfterSend';

function thread(patch: Partial<UnarchiveCandidate> = {}): UnarchiveCandidate {
  return {
    id: 'dev-1::s1',
    executorId: 'dev-1',
    status: 'archived',
    archivedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: 1_000,
    orcaRole: null,
    source: 'user',
    ...patch,
  };
}

function activeLookup(
  patch: Record<string, unknown> = {},
): Extract<ThreadSessionLookupResult, { status: 'found' }> {
  return {
    status: 'found',
    session: {
      id: 's1',
      status: 'active',
      archivedAt: null,
      updatedAt: 2_500,
      orcaRole: null,
      source: 'user',
      ...patch,
    },
  };
}

function setup(initial: UnarchiveCandidate | null = thread()) {
  const rows = new Map<string, UnarchiveCandidate>();
  if (initial) rows.set(initial.id, initial);
  const readRemoteSession = vi.fn(
    async (_threadId: string): Promise<ThreadSessionLookupResult> => activeLookup(),
  );
  const onActive = vi.fn((threadId: string, patch: ConfirmedActivePatch) => {
    const row = rows.get(threadId);
    if (row) {
      rows.set(threadId, {
        ...row,
        status: patch.status,
        archivedAt: patch.archivedAt,
        ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
      });
    }
  });
  const onDeleted = vi.fn((target: UnarchiveCandidate) => {
    rows.delete(target.id);
  });
  const onReseed = vi.fn();
  const unarchiver = createUnarchiveAfterSend({
    readThread: (threadId) => rows.get(threadId) ?? null,
    readRemoteSession,
    onActive,
    onDeleted,
    onReseed,
  });
  return { rows, readRemoteSession, onActive, onDeleted, onReseed, unarchiver };
}

describe('createUnarchiveAfterSend', () => {
  it('adopts host-confirmed active state, archivedAt, and updatedAt via sessions:get', async () => {
    const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver, rows } = setup();
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(readRemoteSession).toHaveBeenCalledWith('dev-1::s1');
    expect(onActive).toHaveBeenCalledWith('dev-1::s1', {
      status: 'active',
      archivedAt: null,
      updatedAt: 2_500,
    });
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).not.toHaveBeenCalled();
    expect(rows.get('dev-1::s1')).toMatchObject({
      status: 'active',
      archivedAt: null,
      updatedAt: 2_500,
    });
  });

  it.each([
    ['an active thread', thread({ status: 'active' })],
    ['a collaboration worker', thread({ orcaRole: 'worker' })],
    ['a bot-managed thread', thread({ source: 'bot' })],
    ['a shared-task peer thread', thread({ executorId: sharedTaskHostPeer('share-1', 'dev-1') })],
    [
      'a worker running for a lead on another device',
      thread({ orcaRemoteLead: { leadDeviceId: 'dev-2', leadSessionId: 'lead-1', releasedAt: null } }),
    ],
    [
      'a released cross-device worker',
      thread({ orcaRemoteLead: { leadDeviceId: 'dev-2', leadSessionId: 'lead-1', releasedAt: 1 } }),
    ],
  ])('leaves %s alone', async (_name, row) => {
    const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver } = setup(row);
    await unarchiver.afterSendAccepted(row, 0);
    expect(readRemoteSession).not.toHaveBeenCalled();
    expect(onActive).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).not.toHaveBeenCalled();
  });

  it('reconciles and requests reseed when the list has not loaded the thread yet', async () => {
    const { readRemoteSession, onActive, onReseed, unarchiver } = setup(null);
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(readRemoteSession).toHaveBeenCalledTimes(1);
    expect(onActive).toHaveBeenCalledWith('dev-1::s1', {
      status: 'active',
      archivedAt: null,
      updatedAt: 2_500,
    });
    expect(onReseed).toHaveBeenCalledTimes(1);
  });

  it('trusts the current list over a stale send-time snapshot', async () => {
    const { readRemoteSession, unarchiver } = setup(thread({ status: 'active' }));
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(readRemoteSession).not.toHaveBeenCalled();
  });

  it.each([
    ['still archived', activeLookup({ status: 'archived' })],
    ['mismatched session id', activeLookup({ id: 'other-session' })],
    ['host-confirmed worker role', activeLookup({ orcaRole: 'worker' })],
    ['host-confirmed bot source', activeLookup({ source: 'bot' })],
    [
      'host-confirmed remote lead',
      activeLookup({
        orcaRemoteLead: { leadDeviceId: 'dev-2', leadSessionId: 'lead-1', releasedAt: null },
      }),
    ],
  ])('requests reseed without activating when host reports %s', async (_label, lookup) => {
    const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver, rows } = setup();
    readRemoteSession.mockResolvedValueOnce(lookup);
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(onActive).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).toHaveBeenCalledTimes(1);
    expect(rows.get('dev-1::s1')?.status).toBe('archived');
  });

  it('marks deleted and requests reseed on missing, deleted, or explicit NOT_FOUND', async () => {
    for (const scenario of [
      { kind: 'resolve' as const, value: { status: 'missing' } as ThreadSessionLookupResult },
      {
        kind: 'resolve' as const,
        value: { status: 'deleted', session: { id: 's1', status: 'deleted' } } as ThreadSessionLookupResult,
      },
      { kind: 'reject' as const, error: Object.assign(new Error('[NOT_FOUND] Session 不存在'), { code: 'NOT_FOUND' }) },
    ]) {
      const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver, rows } = setup();
      if (scenario.kind === 'resolve') {
        readRemoteSession.mockResolvedValueOnce(scenario.value);
      } else {
        readRemoteSession.mockRejectedValueOnce(scenario.error);
      }
      await unarchiver.afterSendAccepted(thread(), 0);
      expect(onActive).not.toHaveBeenCalled();
      expect(onDeleted).toHaveBeenCalledTimes(1);
      expect(onReseed).toHaveBeenCalledTimes(1);
      expect(rows.has('dev-1::s1')).toBe(false);
    }
  });

  it('keeps the thread archived and requests reseed when lookup is unknown or device is offline', async () => {
    const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver, rows } = setup();
    readRemoteSession.mockResolvedValueOnce({ status: 'unknown' });
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(onActive).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).toHaveBeenCalledTimes(1);
    expect(rows.get('dev-1::s1')?.status).toBe('archived');

    readRemoteSession.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    await expect(unarchiver.afterSendAccepted(thread(), 0)).resolves.toBeUndefined();
    expect(onActive).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).toHaveBeenCalledTimes(2);
    expect(rows.get('dev-1::s1')?.status).toBe('archived');
  });

  it('retries on the next accepted message after the device comes back', async () => {
    const { readRemoteSession, unarchiver, rows } = setup();
    readRemoteSession.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    await unarchiver.afterSendAccepted(thread(), 0);
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(readRemoteSession).toHaveBeenCalledTimes(2);
    expect(rows.get('dev-1::s1')?.status).toBe('active');
  });

  it('runs one reconciliation per thread at a time and skips the follow-up once restored', async () => {
    const { readRemoteSession, unarchiver } = setup();
    let release!: () => void;
    readRemoteSession.mockImplementationOnce(
      () => new Promise<ThreadSessionLookupResult>((resolve) => (release = () => resolve(activeLookup()))),
    );
    const first = unarchiver.afterSendAccepted(thread(), 0);
    const second = unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(readRemoteSession).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([first, second]);
    expect(readRemoteSession).toHaveBeenCalledTimes(1);
  });

  it('fences user archive or delete during in-flight reconciliation without blocking the user action', async () => {
    const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver } = setup();
    let release!: () => void;
    readRemoteSession.mockImplementationOnce(
      () => new Promise<ThreadSessionLookupResult>((resolve) => (release = () => resolve(activeLookup()))),
    );
    const inFlight = unarchiver.afterSendAccepted(thread(), 0);
    const queued = unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(readRemoteSession).toHaveBeenCalledTimes(1));
    let userActionMayProceed = false;
    await unarchiver.noteUserArchiveChange('dev-1::s1').then(() => {
      userActionMayProceed = true;
    });
    expect(userActionMayProceed).toBe(true);
    release();
    await Promise.all([inFlight, queued]);
    expect(readRemoteSession).toHaveBeenCalledTimes(1);
    expect(onActive).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).not.toHaveBeenCalled();
  });

  it('gives way to an archive or delete made while the send was still pending', async () => {
    const { readRemoteSession, unarchiver } = setup();
    const revisionAtSend = unarchiver.revisionOf('dev-1::s1');
    await unarchiver.noteUserArchiveChange('dev-1::s1');
    await unarchiver.afterSendAccepted(thread(), revisionAtSend);
    expect(readRemoteSession).not.toHaveBeenCalled();
  });

  it('never reconciles a thread that was active when sent to but archived elsewhere since', async () => {
    const { readRemoteSession, unarchiver } = setup(thread({ status: 'archived' }));
    await unarchiver.afterSendAccepted(thread({ status: 'active' }), 0);
    expect(readRemoteSession).not.toHaveBeenCalled();
  });

  it('skips patching if another push already transitioned the row to active while reading', async () => {
    const { readRemoteSession, onActive, onReseed, unarchiver, rows } = setup();
    let release!: () => void;
    readRemoteSession.mockImplementationOnce(
      () => new Promise<ThreadSessionLookupResult>((resolve) => (release = () => resolve(activeLookup()))),
    );
    const run = unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(readRemoteSession).toHaveBeenCalledTimes(1));
    rows.set('dev-1::s1', thread({ status: 'active', updatedAt: 9_000 }));
    release();
    await run;
    expect(onActive).not.toHaveBeenCalled();
    expect(onReseed).not.toHaveBeenCalled();
  });

  it('drops reconciliation that belongs to an account the user has since left', async () => {
    const { readRemoteSession, onActive, onDeleted, onReseed, unarchiver } = setup();
    let current = false;
    await unarchiver.afterSendAccepted(thread(), 0, () => current);
    expect(readRemoteSession).not.toHaveBeenCalled();
    current = true;
    let release!: () => void;
    readRemoteSession.mockImplementationOnce(
      () => new Promise<ThreadSessionLookupResult>((resolve) => (release = () => resolve(activeLookup()))),
    );
    const run = unarchiver.afterSendAccepted(thread(), 0, () => current);
    await vi.waitFor(() => expect(readRemoteSession).toHaveBeenCalledTimes(1));
    current = false;
    release();
    await run;
    expect(onActive).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(onReseed).not.toHaveBeenCalled();
  });
});
