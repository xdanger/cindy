import { describe, expect, it, vi } from 'vitest';
import { createUnsentRetryTracker, isUnsentRetryConfirmed } from './unsentRetryTracker';

const retry = { clientId: 'u-1', generation: 'gen-1' };
const retained = (generation: string) => ({
  pendingQueue: [],
  unsentInputs: [{ generation, item: { clientId: 'u-1', text: 'lost' } }],
});

describe('isUnsentRetryConfirmed', () => {
  it('waits while the same generation is still unsent or nothing is known', () => {
    expect(isUnsentRetryConfirmed(retained('gen-1'), retry, false)).toBe(false);
    expect(isUnsentRetryConfirmed(null, retry, false)).toBe(false);
    expect(isUnsentRetryConfirmed({ pendingQueue: [] }, retry, false)).toBe(false);
  });

  it('confirms once the input is queued, steering or delivered, not from a newer unsent generation', () => {
    expect(isUnsentRetryConfirmed({ pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, retry, false)).toBe(true);
    expect(isUnsentRetryConfirmed({ pendingQueue: [], steeringQueueClientIds: ['u-1'] }, retry, false)).toBe(true);
    expect(isUnsentRetryConfirmed(null, retry, true)).toBe(true);
    expect(isUnsentRetryConfirmed(retained('gen-2'), retry, false)).toBe(false);
  });
});

describe('createUnsentRetryTracker', () => {
  it('confirms a retry whose reply was lost once a later projection shows it took effect', () => {
    const tracker = createUnsentRetryTracker();
    const onConfirmed = vi.fn();
    tracker.begin('t-1', retry, onConfirmed);
    tracker.settle('t-1', retained('gen-1'), () => false);
    tracker.settle('t-2', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    expect(onConfirmed).not.toHaveBeenCalled();
    tracker.settle('t-1', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    tracker.settle('t-1', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it('waits for the retry to be saved before confirming it, and forgets a cancelled attempt', () => {
    expect(
      isUnsentRetryConfirmed(
        { pendingQueue: [{ clientId: 'u-1', text: 'lost' }], queueInteractionLocks: ['unsent-retry:gen-1'] },
        retry,
        false,
      ),
    ).toBe(false);
    const tracker = createUnsentRetryTracker();
    const first = vi.fn();
    const second = vi.fn();
    const firstAttempt = tracker.begin('t-1', retry, first);
    tracker.begin('t-1', retry, second);
    firstAttempt.cancel();
    const other = vi.fn();
    tracker.begin('t-2', retry, other).cancel();
    tracker.settle('t-2', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    expect(other).not.toHaveBeenCalled();
    tracker.settle('t-1', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('forgets an attempt once the input is unsent again under a newer generation', () => {
    const tracker = createUnsentRetryTracker();
    const onConfirmed = vi.fn();
    tracker.begin('t-1', retry, onConfirmed);
    tracker.settle('t-1', retained('gen-2'), () => false);
    tracker.settle('t-1', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    expect(onConfirmed).not.toHaveBeenCalled();
  });

  it('settles a reply only against the attempt it answers', () => {
    const tracker = createUnsentRetryTracker();
    const older = vi.fn();
    const newer = vi.fn();
    const olderAttempt = tracker.begin('t-1', retry, older);
    tracker.begin('t-1', { clientId: 'u-1', generation: 'gen-2' }, newer);
    olderAttempt.settle({ pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, false);
    expect(older).not.toHaveBeenCalled();
    expect(newer).not.toHaveBeenCalled();
    const staleConfirmed = vi.fn();
    tracker.begin('t-2', retry, staleConfirmed).settle(retained('gen-2'), false);
    tracker.settle('t-2', { pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, () => false);
    expect(staleConfirmed).not.toHaveBeenCalled();
  });

  it('confirms from history when the retried input already ran', () => {
    const tracker = createUnsentRetryTracker();
    const onConfirmed = vi.fn();
    tracker.begin('t-1', retry, onConfirmed);
    tracker.settle('t-1', { pendingQueue: [] }, (clientId) => clientId === 'u-1');
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });
});
