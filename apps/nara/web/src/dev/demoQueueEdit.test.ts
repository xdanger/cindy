import { describe, expect, it } from 'vitest';
import { buildDemoQueueProjection } from './demoQueue';
import { removeDemoQueuedInput, setDemoQueueEditLock } from './demoQueueEdit';

const ids = (projection: Record<string, unknown>) =>
  (projection.pendingQueue as { clientId: string }[]).map((item) => item.clientId);

describe('editing a queued message in the demo', () => {
  it('locks the row, then takes it out of the queue', () => {
    const start = buildDemoQueueProjection(0);
    const locked = setDemoQueueEditLock(start, 'demo-queued-readme', true);
    expect(locked.queueEditLocks).toEqual(['demo-queued-readme']);
    const taken = removeDemoQueuedInput(locked, 'demo-queued-readme');
    expect(taken.removed).toBe(true);
    expect(ids(taken.projection)).not.toContain('demo-queued-readme');
    expect(taken.projection.queueEditLocks).toEqual([]);
  });

  it('reports a message that already left the queue', () => {
    const start = buildDemoQueueProjection(0);
    expect(removeDemoQueuedInput(start, 'gone')).toEqual({ projection: start, removed: false });
  });
});
