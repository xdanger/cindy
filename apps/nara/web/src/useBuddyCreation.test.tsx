// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import * as creation from './net/buddyCreation';
import * as settings from './net/buddySettings';
import { useBuddyCreation } from './useBuddyCreation';
import type { BuddyProfile } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('recovers after interrupted status reads and marks the greeting until its thread is viewed', async () => {
  vi.useFakeTimers();
  const stage = vi
    .spyOn(creation, 'invitationStage')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null)
    .mockResolvedValue('failed');
  const root = createRoot(document.createElement('div'));
  let value!: ReturnType<typeof useBuddyCreation>;
  const sync = vi.fn();
  function Harness({ rows, viewing = null }: { rows: BuddyProfile[]; viewing?: string | null }) {
    value = useBuddyCreation('scope', 'en', [], rows, viewing, sync);
    return null;
  }
  try {
    await act(async () => root.render(<Harness rows={[]} />));
    let buddy!: BuddyProfile;
    await act(async () => {
      buddy = value.register({ kind: 'buddy', deviceId: 'studio', id: 'new', name: 'Nara' });
    });
    await act(async () => vi.advanceTimersByTimeAsync(30000).then(() => undefined));
    expect(stage).toHaveBeenCalledTimes(4);
    expect(value.stages[buddy.id]).toBe('failed');
    const rows = [{ ...buddy, canonicalThreadId: 'studio::main', canonicalSessionId: 'main' }];
    await act(async () => root.render(<Harness rows={rows} />));
    expect(value.roster).toHaveLength(1);
    expect(value.stages[buddy.id]).toBe('failed');
    expect(value.roster[0]?.needsYou).toBe(false);
    const reads = stage.mock.calls.length;
    await act(async () => root.render(<Harness rows={[{ ...rows[0]!, executorOnline: false }]} />));
    expect(value.stages[buddy.id]).toBe('failed');
    expect(stage).toHaveBeenCalledTimes(reads);
    await act(async () => root.render(<Harness rows={rows} viewing="studio::main" />));
    expect(value.stages[buddy.id]).toBe('failed');
    const retry = vi.spyOn(settings, 'retryBuddyInvitation').mockResolvedValue(undefined);
    stage.mockResolvedValueOnce('failed').mockResolvedValue('preparing');
    await act(async () => value.retry(rows[0]!));
    expect(retry).toHaveBeenCalledWith('studio', 'new', 'en');
    expect(value.stages[buddy.id]).toBe('preparing');
    const queuedReads = stage.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(stage).toHaveBeenCalledTimes(queuedReads + 1);
    expect(value.stages[buddy.id]).toBe('preparing');
    await act(async () => root.render(<Harness rows={rows} />));
    stage.mockResolvedValue('ready');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(value.stages[buddy.id]).toBeUndefined();
    expect(value.roster[0]?.needsYou).toBe(true);
    await act(async () => root.render(<Harness rows={rows} viewing="studio::main" />));
    await act(async () => root.render(<Harness rows={rows} />));
    expect(value.roster[0]?.needsYou).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it('pauses pending checks and capability retries while hidden, then reads immediately on return', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const stage = vi.spyOn(creation, 'invitationStage').mockResolvedValue('preparing');
  const probe = vi.spyOn(creation, 'creationTarget').mockRejectedValue(new Error('offline'));
  const root = createRoot(document.createElement('div'));
  const runners = [{ deviceId: 'studio', online: true, remoteControlEnabled: true }] as Parameters<
    typeof useBuddyCreation
  >[2];
  let value!: ReturnType<typeof useBuddyCreation>;
  function Harness() {
    value = useBuddyCreation('scope', 'en', runners, [], null, vi.fn());
    return null;
  }
  const setHidden = async (next: boolean) => {
    await act(async () => {
      hidden.mockReturnValue(next);
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => {
      value.register({ kind: 'buddy', deviceId: 'studio', id: 'new', name: 'Nara' });
    });
    expect(probe).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    await setHidden(false);
    expect(probe).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenCalledOnce();
    await setHidden(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(probe).toHaveBeenCalledOnce();
    expect(stage).toHaveBeenCalledOnce();
    stage.mockResolvedValue('failed');
    await setHidden(false);
    expect(value.stages['studio::new']).toBe('failed');
    expect(stage).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
