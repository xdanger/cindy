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

  it('confirms once the input is queued, steering, delivered or failed again under a new generation', () => {
    expect(isUnsentRetryConfirmed({ pendingQueue: [{ clientId: 'u-1', text: 'lost' }] }, retry, false)).toBe(true);
    expect(isUnsentRetryConfirmed({ pendingQueue: [], steeringQueueClientIds: ['u-1'] }, retry, false)).toBe(true);
    expect(isUnsentRetryConfirmed(null, retry, true)).toBe(true);
    expect(isUnsentRetryConfirmed(retained('gen-2'), retry, false)).toBe(true);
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

  it('confirms from history when the retried input already ran', () => {
    const tracker = createUnsentRetryTracker();
    const onConfirmed = vi.fn();
    tracker.begin('t-1', retry, onConfirmed);
    tracker.settle('t-1', { pendingQueue: [] }, (clientId) => clientId === 'u-1');
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });
});
