// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import * as creation from './net/buddyCreation';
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
