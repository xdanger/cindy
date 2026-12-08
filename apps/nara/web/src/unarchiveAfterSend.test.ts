import { describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { createUnarchiveAfterSend, type UnarchiveCandidate } from './unarchiveAfterSend';

function thread(patch: Partial<UnarchiveCandidate> = {}): UnarchiveCandidate {
  return { id: 'dev-1::s1', executorId: 'dev-1', status: 'archived', orcaRole: null, source: 'user', ...patch };
}

function setup(initial: UnarchiveCandidate | null = thread()) {
  const rows = new Map<string, UnarchiveCandidate>();
  if (initial) rows.set(initial.id, initial);
  const writeActive = vi.fn(async (_threadId: string) => undefined);
  const onActive = vi.fn((threadId: string) => {
    const row = rows.get(threadId);
    if (row) rows.set(threadId, { ...row, status: 'active' });
  });
  const onSettled = vi.fn();
  const unarchiver = createUnarchiveAfterSend({
    readThread: (threadId) => rows.get(threadId) ?? null,
    writeActive,
    onActive,
    onSettled,
  });
  return { rows, writeActive, onActive, onSettled, unarchiver };
}

describe('createUnarchiveAfterSend', () => {
  it('restores an archived thread once a message is accepted', async () => {
    const { writeActive, onActive, onSettled, unarchiver, rows } = setup();
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(writeActive).toHaveBeenCalledWith('dev-1::s1');
    expect(onActive).toHaveBeenCalledWith('dev-1::s1');
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(rows.get('dev-1::s1')?.status).toBe('active');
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
  ])('leaves %s alone', async (_name, row) => {
    const { writeActive, onSettled, unarchiver } = setup(row);
    await unarchiver.afterSendAccepted(row, 0);
    expect(writeActive).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('falls back to the send-time snapshot when the list has not loaded the thread', async () => {
    const { writeActive, unarchiver } = setup(null);
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(writeActive).toHaveBeenCalledTimes(1);
  });

  it('trusts the current list over a stale send-time snapshot', async () => {
    const { writeActive, unarchiver } = setup(thread({ status: 'active' }));
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(writeActive).not.toHaveBeenCalled();
  });

  it('keeps the thread archived and still reconciles when the device is offline', async () => {
    const { writeActive, onActive, onSettled, unarchiver, rows } = setup();
    writeActive.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    await expect(unarchiver.afterSendAccepted(thread(), 0)).resolves.toBeUndefined();
    expect(onActive).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(rows.get('dev-1::s1')?.status).toBe('archived');
  });

  it('retries on the next accepted message after the device comes back', async () => {
    const { writeActive, unarchiver, rows } = setup();
    writeActive.mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    await unarchiver.afterSendAccepted(thread(), 0);
    await unarchiver.afterSendAccepted(thread(), 0);
    expect(writeActive).toHaveBeenCalledTimes(2);
    expect(rows.get('dev-1::s1')?.status).toBe('active');
  });

  it('runs one write per thread at a time and skips the follow-up once restored', async () => {
    const { writeActive, unarchiver } = setup();
    let release!: () => void;
    writeActive.mockImplementationOnce(() => new Promise<undefined>((resolve) => (release = () => resolve(undefined))));
    const first = unarchiver.afterSendAccepted(thread(), 0);
    const second = unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(writeActive).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([first, second]);
    expect(writeActive).toHaveBeenCalledTimes(1);
  });

  it('gives way to an archive the user made after sending', async () => {
    const { writeActive, unarchiver } = setup();
    let release!: () => void;
    writeActive.mockImplementationOnce(() => new Promise<undefined>((resolve) => (release = () => resolve(undefined))));
    const blocker = unarchiver.afterSendAccepted(thread(), 0);
    const queued = unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(writeActive).toHaveBeenCalledTimes(1));
    unarchiver.noteUserArchiveChange('dev-1::s1');
    release();
    await Promise.all([blocker, queued]);
    expect(writeActive).toHaveBeenCalledTimes(1);
  });

  it('does not mark the thread active when the user archives it while the write is in flight', async () => {
    const { writeActive, onActive, onSettled, unarchiver } = setup();
    let release!: () => void;
    writeActive.mockImplementationOnce(() => new Promise<undefined>((resolve) => (release = () => resolve(undefined))));
    const run = unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(writeActive).toHaveBeenCalledTimes(1));
    unarchiver.noteUserArchiveChange('dev-1::s1');
    release();
    await run;
    expect(onActive).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('gives way to an archive the user made while the send was still pending', async () => {
    const { writeActive, unarchiver } = setup();
    const revisionAtSend = unarchiver.revisionOf('dev-1::s1');
    void unarchiver.noteUserArchiveChange('dev-1::s1');
    await unarchiver.afterSendAccepted(thread(), revisionAtSend);
    expect(writeActive).not.toHaveBeenCalled();
  });

  it('lets a user archive wait for an in-flight restore so the user write lands last', async () => {
    const { writeActive, unarchiver } = setup();
    let release!: () => void;
    writeActive.mockImplementationOnce(() => new Promise<undefined>((resolve) => (release = () => resolve(undefined))));
    void unarchiver.afterSendAccepted(thread(), 0);
    await vi.waitFor(() => expect(writeActive).toHaveBeenCalledTimes(1));
    let userWriteMayStart = false;
    const waiting = unarchiver.noteUserArchiveChange('dev-1::s1').then(() => {
      userWriteMayStart = true;
    });
    await Promise.resolve();
    expect(userWriteMayStart).toBe(false);
    release();
    await waiting;
    expect(userWriteMayStart).toBe(true);
  });

  it('leaves a released cross-device worker to the host’s explicit restore', async () => {
    const row = thread({ orcaRemoteLead: { leadDeviceId: 'dev-2', leadSessionId: 'lead-1', releasedAt: 1 } });
    const { writeActive, unarchiver } = setup(row);
    await unarchiver.afterSendAccepted(row, 0);
    expect(writeActive).not.toHaveBeenCalled();
  });

  it('never restores a thread that was active when sent to but archived elsewhere since', async () => {
    const { writeActive, unarchiver } = setup(thread({ status: 'archived' }));
    await unarchiver.afterSendAccepted(thread({ status: 'active' }), 0);
    expect(writeActive).not.toHaveBeenCalled();
  });

  it('drops a restore that belongs to an account the user has since left', async () => {
    const { writeActive, onActive, unarchiver } = setup();
    let current = false;
    await unarchiver.afterSendAccepted(thread(), 0, () => current);
    expect(writeActive).not.toHaveBeenCalled();
    current = true;
    let release!: () => void;
    writeActive.mockImplementationOnce(() => new Promise<undefined>((resolve) => (release = () => resolve(undefined))));
    const run = unarchiver.afterSendAccepted(thread(), 0, () => current);
    await vi.waitFor(() => expect(writeActive).toHaveBeenCalledTimes(1));
    current = false;
    release();
    await run;
    expect(onActive).not.toHaveBeenCalled();
  });
});
