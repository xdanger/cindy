import { describe, expect, it } from 'vitest';
import { resolveQueuePauseState, withoutHiddenQueueItems } from './queuePauseState';

const queued = [{ clientId: 'q-1', text: 'Follow-up' }];

describe('resolveQueuePauseState', () => {
  it('reports nothing without a projection', () => {
    expect(resolveQueuePauseState(null)).toEqual({
      paused: false,
      showPausedStrip: false,
      executionPaused: false,
      rowsLocked: false,
    });
  });

  it('keeps the legacy queue-paused strip even with an empty queue', () => {
    expect(resolveQueuePauseState({ pendingQueue: [], queuePaused: true })).toEqual({
      paused: true,
      showPausedStrip: true,
      executionPaused: false,
      rowsLocked: false,
    });
  });

  it('treats an execution pause as paused while leaving rows actionable', () => {
    expect(
      resolveQueuePauseState({
        pendingQueue: queued,
        queuePaused: false,
        queueInteractionLocks: ['execution-pause'],
      }),
    ).toEqual({ paused: true, showPausedStrip: true, executionPaused: true, rowsLocked: false });
  });

  it('shows the paused strip for an execution pause with only hidden queued work', () => {
    expect(
      resolveQueuePauseState({
        pendingQueue: [],
        hasHiddenQueuedInput: true,
        queuePaused: false,
        queueInteractionLocks: ['execution-pause'],
      }),
    ).toMatchObject({ showPausedStrip: true, executionPaused: true });
    expect(
      resolveQueuePauseState({ pendingQueue: [], hasHiddenQueuedInput: true, queuePaused: false }),
    ).toMatchObject({ paused: false, showPausedStrip: false });
  });

  it('hides the paused strip for an execution pause with nothing queued', () => {
    expect(
      resolveQueuePauseState({
        pendingQueue: [],
        queuePaused: false,
        queueInteractionLocks: ['execution-pause'],
      }),
    ).toMatchObject({ paused: true, showPausedStrip: false, executionPaused: true });
  });

  it('locks rows and resume when another interaction lock coexists', () => {
    expect(
      resolveQueuePauseState({
        pendingQueue: queued,
        queuePaused: false,
        queueInteractionLocks: ['execution-pause', 'profile-coexistence'],
      }),
    ).toEqual({ paused: true, showPausedStrip: true, executionPaused: true, rowsLocked: true });
  });

  it('does not treat a non-pause lock as paused', () => {
    expect(
      resolveQueuePauseState({
        pendingQueue: queued,
        queuePaused: false,
        queueInteractionLocks: ['session-rewind'],
      }),
    ).toEqual({ paused: false, showPausedStrip: false, executionPaused: false, rowsLocked: true });
  });
});

describe('withoutHiddenQueueItems', () => {
  it('hides wake-ups that arrive already normalized and remembers that work is waiting', () => {
    const projection = {
      pendingQueue: [{ clientId: 'remote-exec-bg:job', text: '' }, ...queued],
      queuePaused: false,
    };
    expect(withoutHiddenQueueItems(projection)).toEqual({
      pendingQueue: queued,
      queuePaused: false,
      hasHiddenQueuedInput: true,
    });
    const plain = { pendingQueue: queued, queuePaused: false };
    expect(withoutHiddenQueueItems(plain)).toBe(plain);
    expect(withoutHiddenQueueItems(null)).toBeNull();
  });
});
